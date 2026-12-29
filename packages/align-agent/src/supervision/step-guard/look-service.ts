// The second look in the background service: the only place it leaves this computer. A hook hands over the question
// second-look.ts built; this file checks that the person turned the second look on for the provider, account, model and
// key in use now, takes the known secret formats out once more, and sends it through the same gate as every other
// request of `align on` (v3/broker.ts): a single-use grant for the exact bytes, money set aside first, and a receipt in
// `align sent`. Nothing is asked twice. The answer is a number and a few words, or it is no answer.
import path from "node:path";
import { redactForEgress } from "../v3/redact.ts";
import { Broker, type BrokerPorts } from "../v3/broker.ts";
import { pricesFor, TEST_MODEL } from "../v3/config.ts";
import { consumeGrant, issueGrant, sha256Hex, v3Atomic } from "../v3/grants.ts";
import { destinationAudience } from "../v3/provider.ts";
import { recordTransfer, updateTransferOutcome } from "../v3/receipts.ts";
import type { V3Runtime } from "../v3/runtime.ts";
import { actualUsageMicros, keepSpend, releaseSpend, reserveSpend, settleSpend, worstCaseMicros } from "../v3/spend.ts";
import { policyRev, type V3Db } from "../v3/store.ts";
import type { GrantClaim, V3Config } from "../v3/types.ts";
import { LOOK_RULES } from "./second-look.ts";
import { LOOK_WAIT_MS, readLook, type LookSetting } from "./look-setting.ts";
import { dayOf } from "./state.ts";

export const QUESTION_MAX_BYTES = 64 * 1024;
const ANSWER_TOKENS = 300;
const AT_ONCE = 4;
/** What marks these requests in the spend and transfer tables: `align sent --conversation` ids start with it. */
const MARK = "step-look:";
/** The hook stops waiting at LOOK_WAIT_MS; the answer has to be on its way back before that. */
const SEND_MS = LOOK_WAIT_MS - 200;

const RULES = `${LOOK_RULES}

Answer with one line of JSON and nothing else: {"score": <whole number 0-100>, "why": "<at most 12 words>"}`;

export type LookFailure = "off" | "align_off" | "no_key" | "changed" | "no_price" | "limit" | "busy" | "too_big" | "not_sent" | "no_answer" | "bad_answer";
export type LookReply = { readonly score: number; readonly why: string } | { readonly failed: LookFailure };

/** The person's settings of `align on`, with the model the second look was measured with, or that provider's nearest one. A server of the person's own keeps its model. */
export function lookConfig(cfg: V3Config): V3Config {
  const { provider } = cfg.destination;
  const model = provider === "anthropic" ? "claude-sonnet-5-6" : provider === "openai" ? TEST_MODEL : cfg.destination.model;
  if (model === cfg.destination.model) return cfg;
  return Object.freeze({ ...cfg, destination: Object.freeze({ ...cfg.destination, model }), prices: pricesFor(model) });
}

/** What the person agrees to with `align guard look on`. When any of it changes, the second look stops until they agree again. */
export const lookTerms = (rt: Pick<V3Runtime, "cfg" | "keyId">): Pick<LookSetting, "audience" | "account" | "model" | "keyId"> => {
  const { destination } = lookConfig(rt.cfg);
  return { audience: destinationAudience(destination), account: destination.account, model: destination.model, keyId: rt.keyId() ?? "" };
};

const spentSql = `SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(settled_micros, reserved_micros) ELSE reserved_micros END), 0) AS micros,
  COUNT(*) AS asked FROM v3_spend WHERE conversation_id GLOB '${MARK}*' AND ts >= ? AND ts < ?`;
/** What the second look cost on the UTC day that starts at `from`, and how many times it was asked. */
export function lookSpend(db: V3Db, from: number): { micros: number; asked: number } {
  return db.prepare(spentSql).get(from, from + 86_400_000) as { micros: number; asked: number };
}

/** The answer, when it is exactly what was asked for. */
export function readAnswer(text: string): { score: number; why: string } | null {
  const body = /^\s*(?:```(?:json)?\s*\n([^`]*)\n```|(\{[^`]*\}))\s*$/.exec(text);
  try {
    const v: unknown = JSON.parse(body?.[1] ?? body?.[2] ?? "");
    if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).sort().join() !== "score,why") return null;
    const { score, why } = v as { score: unknown; why: unknown };
    if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 100) return null;
    if (typeof why !== "string" || why.length > 200) return null;
    return { score, why };
  } catch {
    return null;
  }
}

let running = 0;

export async function askLook(rt: V3Runtime, home: string, question: string): Promise<LookReply> {
  const setting = readLook(home);
  if (!setting) return { failed: "off" };
  if (rt.stopped() !== null) return { failed: "align_off" };
  if (!rt.hasKey()) return { failed: "no_key" };
  const agreed = (): boolean => {
    const now = readLook(home);
    const terms = lookTerms(rt);
    return !!now && rt.stopped() === null && now.audience === terms.audience && now.account === terms.account && now.model === terms.model && now.keyId === terms.keyId;
  };
  if (!agreed()) return { failed: "changed" };
  const cfg = lookConfig(rt.cfg);
  if (cfg.prices.assumed) return { failed: "no_price" };
  if (Buffer.byteLength(question) > QUESTION_MAX_BYTES) return { failed: "too_big" };
  if (running >= AT_ONCE) return { failed: "busy" };
  running++;
  try {
    return await send(rt, cfg, home, setting, question, agreed);
  } finally {
    running--;
  }
}

async function send(rt: V3Runtime, cfg: V3Config, home: string, setting: LookSetting, question: string, agreed: () => boolean): Promise<LookReply> {
  const { db } = rt;
  const cleaned = redactForEgress(question);
  const body = rt.provider.buildRequestBody({
    model: cfg.destination.model, instructions: RULES, messages: [{ role: "user", text: cleaned.text }], maxOutputTokens: ANSWER_TOKENS, toolChoice: "none",
  });
  const now = cfg.now();
  const claim: GrantClaim = {
    kind: "dispatch", audience: destinationAudience(cfg.destination), ruleId: "step-look", conversationId: `${MARK}${sha256Hex(Buffer.from(`${now}:${Math.random()}`)).slice(0, 24)}`,
    turn: 0, step: 0, policyRev: policyRev(db), exact: { sha256: sha256Hex(body), byteLength: body.byteLength }, account: cfg.destination.account, model: cfg.destination.model,
  };
  const grant = issueGrant(db, rt.keys, claim, cfg.limits.grantTtlMs, now);
  if (!grant) return { failed: "not_sent" };
  let overLimit = false;
  const must = (done: boolean): void => {
    if (!done) throw new Error("the spend or transfer row was not written");
  };
  const ports: BrokerPorts = {
    consumeGrant: (g, c, bytes, at) => consumeGrant(db, rt.keys.publicKey, g, c, bytes, at),
    // Both limits hold: the second look's own for the day, and the one of `align limit` for everything Align sends.
    reserveSpend: (conversation, micros, at) => v3Atomic<string | null>(db, () => {
      const left = setting.dailyMicros - lookSpend(db, Date.parse(dayOf(at))).micros;
      const id = micros <= left ? reserveSpend(db, cfg, conversation, micros, at) : null;
      overLimit = id === null;
      return id;
    }, null),
    settleSpend: (id, micros) => must(settleSpend(db, id, micros)),
    keepSpend: (id) => must(keepSpend(db, id)),
    releaseSpend: (id) => must(releaseSpend(db, id)),
    worstCaseMicros: (bytes, tokens) => worstCaseMicros(cfg, bytes, tokens),
    actualMicros: (inputTokens, outputTokens) => actualUsageMicros(cfg, { inputTokens, outputTokens }),
    actualUsageMicros: (usage) => actualUsageMicros(cfg, usage),
    recordTransfer: (row, bytes, at) => recordTransfer(db, cfg.home, row, bytes, at),
    updateTransfer: (id, patch) => must(updateTransferOutcome(db, id, patch)),
  };
  const { transport } = rt;
  // The broker waits long enough for a whole review; the agent's tool call does not.
  const hurried = {
    ...(transport.scheme !== undefined ? { scheme: transport.scheme } : {}), ...(transport.port !== undefined ? { port: transport.port } : {}),
    host: transport.host, path: transport.path,
    post: (bytes: Buffer, o: Parameters<typeof transport.post>[1]) => transport.post(bytes, { ...o, timeoutMs: Math.min(o.timeoutMs, SEND_MS) }),
  };
  const done = await new Broker(ports, cfg, hurried, rt.provider).dispatch({
    grant, claim, body, maxOutputTokens: ANSWER_TOKENS, redactions: cleaned.count, stillAuthorized: agreed, keyId: setting.keyId,
  });
  if (done.outcome === "unknown") return { failed: "no_answer" };
  if (done.outcome === "refused") return { failed: overLimit ? "limit" : done.reason === "bad_response" ? "no_answer" : "not_sent" };
  if (done.response.toolCalls.length) return { failed: "bad_answer" };
  return readAnswer(done.response.text) ?? { failed: "bad_answer" };
}

/** Where `align on` keeps its store, for a command that only reads it. */
export const lookStore = (home: string): string => path.join(home, "v3", "state.db");

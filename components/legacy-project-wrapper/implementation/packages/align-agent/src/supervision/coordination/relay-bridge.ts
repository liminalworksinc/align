import { createHash } from "node:crypto";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

/** Opt-in loopback rehearsal with fixed source bytes. Claude Web origin authorization and redaction remain open. */
const SESSIONS = "/api/v2/v3/sessions";
const ID = /^[A-Za-z0-9_-]{1,96}$/;
const DEVICE_TOKEN = /^alnd_[A-Za-z0-9_-]{43}$/;
const APP_TOKEN = /^alm\.[A-Za-z0-9_-]{1,3000}\.[A-Za-z0-9_-]{1,128}$/;
const MAX_RESPONSE_BYTES = 8192;
const FIXTURES = Object.freeze({ message: "hello", plan: "docs_review" } as const);
const STATUSES = ["pending_consent", "accepted_awaiting_payload", "queued", "delivered", "acknowledged", "completed",
  "denied", "cancelled", "withdrawn", "expired"] as const;
const CONSENT = [null, "explicit_accept", "standing_rule", "same_owner"] as const;

type Kind = keyof typeof FIXTURES;
type Harness = "agy" | "codex" | "claude";
type Fixture = (typeof FIXTURES)[Kind];
type Status = (typeof STATUSES)[number];
type Consent = (typeof CONSENT)[number];

export type SyntheticRelayConfig = {
  readonly enabled: true;
  readonly origin: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly deviceAccessToken: string;
  readonly requestTimeoutMs?: number;
};
export type SyntheticRelayTarget = Readonly<{ workspaceId: string; ownerId: string; id: string; epoch: number }>;
export type SyntheticRelayReceipt<S extends Status = Status> = Readonly<{
  id: string; sender: string; recipient: string; kind: Kind; status: S; target_session_id: string; target_epoch: number;
  task_id: string; round: number; expires_at: number; consent_source: Consent;
}>;
export type SyntheticRelayOffer = Readonly<{
  workspaceId: string; digest: string; bytes: number; receipt: SyntheticRelayReceipt<"queued">;
}>;
export type SyntheticRelayReview = Readonly<{
  receipt: SyntheticRelayReceipt<"delivered">; fixture: Fixture; digest: string; bytes: number;
}>;

function check(condition: unknown, message = "Invalid synthetic relay metadata"): asserts condition {
  if (!condition) throw new Error(message);
}
function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function shape(value: unknown, fields: string): Record<string, unknown> {
  const r = record(value);
  const names = fields.split(" ");
  check(Object.keys(r).length === names.length && names.every((k) => Object.hasOwn(r, k)));
  return r;
}
function identifier(value: unknown): string {
  check(typeof value === "string" && ID.test(value));
  return value;
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}
function isKind(value: unknown): value is Kind {
  return typeof value === "string" && Object.hasOwn(FIXTURES, value);
}
function fixtureData(fixture: Fixture) {
  const payload = JSON.stringify({ fixture });
  return { payload, digest: createHash("sha256").update(payload).digest("hex"), bytes: Buffer.byteLength(payload) };
}
function target(value: unknown): SyntheticRelayTarget {
  const r = shape(value, "workspaceId ownerId id epoch");
  return Object.freeze({ workspaceId: identifier(r.workspaceId), ownerId: identifier(r.ownerId), id: identifier(r.id), epoch: integer(r.epoch, 1) });
}
function receipt(raw: Record<string, unknown>): SyntheticRelayReceipt {
  check(isKind(raw.kind) && (STATUSES as readonly unknown[]).includes(raw.status) && (CONSENT as readonly unknown[]).includes(raw.consent_source));
  const expires_at = integer(raw.expires_at, 1);
  check(expires_at > Date.now(), "Synthetic relay receipt expired");
  return Object.freeze({ id: identifier(raw.id), sender: identifier(raw.sender), recipient: identifier(raw.recipient), kind: raw.kind,
    status: raw.status as Status, target_session_id: identifier(raw.target_session_id), target_epoch: integer(raw.target_epoch, 1),
    task_id: identifier(raw.task_id), round: integer(raw.round, 1, 100), expires_at, consent_source: raw.consent_source as Consent });
}
const RECEIPT_FIELDS = "id sender recipient kind status target_session_id target_epoch task_id round expires_at consent_source";
function expectStatus<S extends Status>(r: SyntheticRelayReceipt, status: S): SyntheticRelayReceipt<S> {
  check(r.status === status, "Unexpected synthetic relay status");
  return r as SyntheticRelayReceipt<S>;
}
function exact(received: SyntheticRelayReceipt, expected: SyntheticRelayReceipt): void {
  check(received.id === expected.id && received.sender === expected.sender && received.recipient === expected.recipient &&
    received.kind === expected.kind && received.target_session_id === expected.target_session_id && received.target_epoch === expected.target_epoch &&
    received.task_id === expected.task_id && received.round === expected.round && received.expires_at === expected.expires_at,
  "Synthetic relay receipt binding changed");
}
function atTarget(r: SyntheticRelayReceipt, t: SyntheticRelayTarget): void {
  check(r.recipient === t.ownerId && r.target_session_id === t.id && r.target_epoch === t.epoch, "Synthetic relay target binding changed");
}
function explicit(r: SyntheticRelayReceipt): void {
  check(r.sender !== r.recipient && r.consent_source === "explicit_accept", "This rehearsal requires explicit cross-owner consent");
}

function decode(data: Buffer, contentType: string | undefined): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (contentType?.split(";", 1)[0].trim().toLowerCase() === "application/json") return JSON.parse(text);
    if (contentType?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream") {
      const events = text.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/)
        .filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n")).filter(Boolean);
      if (events.length === 1) return JSON.parse(events[0]);
    }
  } catch { /* Never expose response text or parser exceptions. */ }
  throw new Error("Invalid synthetic relay response");
}

function connection(config: SyntheticRelayConfig) {
  check(config.enabled === true, "Synthetic relay is not opted in");
  const workspaceId = identifier(config.workspaceId);
  const ownerId = identifier(config.ownerId);
  const deviceToken = config.deviceAccessToken;
  check(typeof deviceToken === "string" && DEVICE_TOKEN.test(deviceToken), "Invalid paired-device credential");
  let origin: URL;
  try { origin = new URL(config.origin); } catch { throw new Error("Synthetic relay requires an explicit loopback HTTP origin"); }
  check(config.origin === origin.origin && origin.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(origin.hostname),
    "Synthetic relay requires an explicit loopback HTTP origin");
  const hostname = origin.hostname === "[::1]" ? "::1" : origin.hostname;
  const requestMs = integer(config.requestTimeoutMs ?? 3000, 10, 5000);
  function post(path: string, bearer: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const bytes = Buffer.from(JSON.stringify(body));
    const deadline = AbortSignal.timeout(requestMs);
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Synthetic relay request did not complete; do not replay a state change automatically"));
      // A direct socket to the configured literal loopback address. No redirect, proxy, or shared HTTP agent.
      const req = request({ hostname, port: origin.port || 80, path, method: "POST", agent: false,
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
        headers: { "authorization": `Bearer ${bearer}`, "accept": "application/json, text/event-stream",
          "content-type": "application/json", "content-length": bytes.length },
      }, (res) => {
        res.on("error", fail);
        if (res.statusCode !== 200) {
          reject(new Error(`Synthetic relay request refused (HTTP ${res.statusCode ?? 0})`));
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            reject(new Error("Synthetic relay response is too large"));
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on("end", () => {
          try { resolve(decode(Buffer.concat(chunks), res.headers["content-type"])); } catch (err) { reject(err); }
        });
      });
      req.on("error", fail);
      req.end(bytes);
    });
  }
  return { workspaceId, ownerId, post, paired: (path: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    post(path, deviceToken, { ...body, workspace_id: workspaceId }, signal) };
}

/** Uses a scoped app bearer for metadata only and a separate paired credential for one fixture upload. */
export function createSyntheticRelaySender(config: SyntheticRelayConfig & {
  readonly appAccessToken: string;
  readonly pollAttempts?: number;
  readonly pollIntervalMs?: number;
}) {
  const { workspaceId, ownerId, post, paired } = connection(config);
  const appToken = config.appAccessToken;
  check(typeof appToken === "string" && APP_TOKEN.test(appToken), "Invalid scoped app credential");
  const attempts = integer(config.pollAttempts ?? 10, 1, 20);
  const interval = integer(config.pollIntervalMs ?? 500, 10, 2000);
  const proposals = new WeakSet<SyntheticRelayReceipt>();
  const redeeming = new WeakSet<SyntheticRelayReceipt>();
  let sequence = 0;
  async function tool(name: "align_send" | "align_dispatch_plan" | "align_poll", args: Record<string, unknown>, signal?: AbortSignal) {
    const id = ++sequence;
    const raw = shape(await post("/api/mcp", appToken, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, signal), "jsonrpc id result");
    check(raw.jsonrpc === "2.0" && raw.id === id);
    const result = record(raw.result);
    check((result.isError === undefined || result.isError === false) && Object.hasOwn(result, "structuredContent"), "Synthetic relay tool refused");
    return record(result.structuredContent);
  }
  return Object.freeze({
    async propose(kind: Kind, destination: SyntheticRelayTarget, idempotencyKey: string, signal?: AbortSignal) {
      check(isKind(kind), "Only a known synthetic relay fixture can be proposed");
      const t = target(destination);
      check(t.workspaceId === workspaceId && t.ownerId !== ownerId, "Rehearsal requires a cross-owner target in the configured workspace");
      const { digest, bytes } = fixtureData(FIXTURES[kind]);
      const raw = await tool(kind === "message" ? "align_send" : "align_dispatch_plan",
        { target_id: t.id, digest, bytes, idempotency_key: identifier(idempotencyKey) }, signal);
      const r = expectStatus(receipt(shape(raw, RECEIPT_FIELDS)), "pending_consent");
      check(r.sender === ownerId && r.kind === kind && r.round === 1);
      atTarget(r, t);
      proposals.add(r);
      return r;
    },
    /** A pending result may be polled again explicitly; an upload attempt is never retried. */
    async redeemAfterConsent(proposal: SyntheticRelayReceipt<"pending_consent">, signal?: AbortSignal): Promise<
      { status: "queued"; offer: SyntheticRelayOffer } | { status: "pending_consent" | "denied" | "cancelled" | "withdrawn" | "expired" }
    > {
      check(proposals.has(proposal) && !redeeming.has(proposal), "Use the exact locally proposed receipt once at a time");
      redeeming.add(proposal);
      try {
        for (let i = 0; i < attempts; i++) {
          if (Date.now() >= proposal.expires_at) return { status: "expired" };
          const raw = await tool("align_poll", { id: proposal.id }, signal);
          const accepted = raw.status === "accepted_awaiting_payload";
          const r = receipt(shape(raw, RECEIPT_FIELDS + (accepted ? " grant_id" : "")));
          exact(r, proposal);
          if (r.status === "denied" || r.status === "cancelled" || r.status === "withdrawn" || r.status === "expired") {
            proposals.delete(proposal);
            return { status: r.status };
          }
          if (accepted) {
            explicit(r);
            const grantId = identifier(raw.grant_id);
            proposals.delete(proposal);
            const { payload, digest, bytes } = fixtureData(FIXTURES[r.kind]);
            const redeemed = expectStatus(receipt(shape(await paired(`/api/v2/v3/grants/${grantId}/redeem`,
              { request_id: r.id, payload, digest, bytes }, signal), RECEIPT_FIELDS)), "queued");
            exact(redeemed, r);
            explicit(redeemed);
            return { status: "queued", offer: Object.freeze({ workspaceId, digest, bytes, receipt: redeemed }) };
          }
          check(r.status === "pending_consent", "Unexpected consent status in synthetic relay poll");
          if (i + 1 < attempts) await delay(interval, undefined, { signal });
        }
        return { status: "pending_consent" };
      } finally { redeeming.delete(proposal); }
    },
  });
}

function mockConsumer(fixture: Fixture): "mock_hello_observed" | "mock_docs_review_observed" {
  return fixture === "hello" ? "mock_hello_observed" : "mock_docs_review_observed";
}

/** Registration/heartbeat are explicit calls; there is no inbox scan, worker, timer, or process launch. */
export function createSyntheticRelayRecipient(config: SyntheticRelayConfig & { readonly harness: Harness }) {
  const { workspaceId, ownerId, paired } = connection(config);
  const harness = config.harness;
  check(harness === "agy" || harness === "codex" || harness === "claude", "Invalid synthetic relay harness label");
  let active: SyntheticRelayTarget | undefined;
  let registering = false;
  const reviews = new WeakMap<SyntheticRelayReview, SyntheticRelayTarget>();
  async function setRegistration(mode: "register" | "heartbeat" | "withdraw", signal?: AbortSignal) {
    check(!registering, "Synthetic relay registration is already in progress");
    const before = active;
    if (mode === "heartbeat") check(before, "Register the opted-in synthetic relay recipient first");
    registering = true;
    active = undefined;
    try {
      const opted = mode !== "withdraw";
      const r = shape(await paired(SESSIONS, { action: "register", harness, opted_in: opted }, signal), "id harness opted_in epoch");
      check(r.harness === harness && r.opted_in === Number(opted));
      const current = target({ workspaceId, ownerId, id: r.id, epoch: r.epoch });
      if (mode === "heartbeat") {
        check(before && before.id === current.id && before.epoch === current.epoch, "Synthetic relay target epoch changed; register explicitly for a new rehearsal");
        active = before;
      } else if (opted) active = current;
      return current;
    } finally { registering = false; }
  }
  async function transition(r: SyntheticRelayReceipt, action: "claim" | "acknowledge" | "handback", t: SyntheticRelayTarget, signal?: AbortSignal) {
    check(active === t, "Synthetic relay recipient registration changed");
    check(Date.now() < r.expires_at, "Synthetic relay receipt expired");
    const raw = shape(await paired(SESSIONS,
      { action, id: r.id, target_session_id: t.id, target_epoch: t.epoch }, signal),
    RECEIPT_FIELDS + (action === "claim" ? " fixture" : ""));
    check(active === t, "Synthetic relay recipient registration changed");
    const next = receipt(raw);
    exact(next, r);
    explicit(next);
    return { next, fixture: raw.fixture };
  }
  return Object.freeze({
    register: (signal?: AbortSignal) => setRegistration("register", signal),
    heartbeat: (signal?: AbortSignal) => setRegistration("heartbeat", signal),
    async withdrawOptIn(signal?: AbortSignal) { await setRegistration("withdraw", signal); },
    async claimForReview(offer: SyntheticRelayOffer, signal?: AbortSignal): Promise<SyntheticRelayReview> {
      const t = active;
      check(t, "Register the opted-in synthetic relay recipient first");
      const envelope = shape(offer, "workspaceId digest bytes receipt");
      check(envelope.workspaceId === workspaceId, "Synthetic relay workspace binding changed");
      const queued = expectStatus(receipt(shape(envelope.receipt, RECEIPT_FIELDS)), "queued");
      explicit(queued);
      atTarget(queued, t);
      const offerDigest = envelope.digest;
      const offerBytes = envelope.bytes;
      const name = FIXTURES[queued.kind];
      const { digest, bytes } = fixtureData(name);
      check(offerDigest === digest && offerBytes === bytes, "Synthetic relay offer does not match the known fixture");
      const { next, fixture } = await transition(queued, "claim", t, signal);
      const delivered = expectStatus(next, "delivered");
      check(fixture === name, "Claimed relay data does not match the known fixture");
      // The claim exposes only an enum. Equality to the built-in name pins the same canonical digest and bytes above.
      const review = Object.freeze({ receipt: delivered, fixture: name, digest, bytes });
      reviews.set(review, t);
      return review;
    },
    /** The caller must explicitly present this review to the local operator before passing a decision. */
    async finishReview(review: SyntheticRelayReview, decision: "approve_fixture" | "decline", signal?: AbortSignal) {
      const t = reviews.get(review);
      check(t && active === t, "Use the exact outstanding local fixture review");
      check(decision === "approve_fixture" || decision === "decline", "An explicit local review decision is required");
      reviews.delete(review);
      if (decision === "decline") return { status: "declined" } as const;
      const { next } = await transition(review.receipt, "acknowledge", t, signal);
      const acknowledged = expectStatus(next, "acknowledged");
      const observation = mockConsumer(review.fixture);
      const handback = expectStatus((await transition(acknowledged, "handback", t, signal)).next, "completed");
      return { status: "completed", receipt: handback, observation } as const;
    },
  });
}

// Provider errors (spec 5.2.3, PLAN PR 5 task 6): transcript lines to provider_error events (spend/claude.ts,
// spend/codex.ts), the tailer's one `control` row per failure (workers/tailer.ts), and the quota_or_overload detector
// (engine/detectors.ts). Every transcript line, session, id, folder and reset time in this file is SYNTHETIC: the lines
// are built here from field names only, and no real transcript, home folder, network or outside program is touched.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../src/supervision/db/open.ts";
import { ingestEvent, markIdle } from "../../src/supervision/engine/ingest.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { addWatch } from "../../src/supervision/engine/watches.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import {
  OVERLOAD_MIN_FAILURES, QUOTA_COLLAPSE_MS, QUOTA_WINDOW_MS, USAGE_LIMIT_MIN_FAILURES, classifyProviderError, detectorConfig, quotaCandidateSessions, quotaOrOverload, quotaOrOverloadItems,
} from "../../src/supervision/engine/detectors.ts";
import { initClaudeState, parseClaudeLine, resetMs } from "../../src/supervision/spend/claude.ts";
import { initCodexState, parseCodexLine } from "../../src/supervision/spend/codex.ts";
import { PROVIDER_ERROR_TOOL, providerCode, providerErrorText, providerRef, type ParsedEvent } from "../../src/supervision/spend/events.ts";
import { Tailer } from "../../src/supervision/workers/tailer.ts";
import { newWatchdogState, watchdogPass } from "../../src/supervision/workers/watchdog.ts";
import { fakeDaemon, fakePorts } from "./mc-support/fake-ports.ts";
import { MC_T0, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb, tmpHome } from "./helpers.ts";

const MIN = 60_000;
const RESETS_S = 1_900_000_000;

/** The API error line of pr5.md, built from field names only. */
function claudeError(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "assistant", isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429,
    quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt: RESETS_S },
    uuid: "u-1", sessionId: "s-1", timestamp: "2026-12-09T10:00:00Z",
    message: { model: "<synthetic>", content: [{ type: "text", text: "synthetic" }] },
    ...over,
  };
}
const without = (o: Record<string, unknown>, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const claude = (row: unknown, file = "/synthetic/.claude/projects/-synthetic/s-1.jsonl"): ParsedEvent[] => parseClaudeLine(JSON.stringify(row), initClaudeState(file));
const kinds = (evs: ParsedEvent[]): string[] => evs.map((e) => e.kind);

// ---- Claude Code transcript lines ----

test("claude: an API error line gives one provider_error and no request", () => {
  const out = claude(claudeError());
  assert.deepEqual(out, [{
    kind: "provider_error", harness: "claude-code", native_session_id: "s-1", ts: "2026-12-09T10:00:00.000Z",
    code: "rate_limit", http_status: 429, quota: true, resets_at: RESETS_S * 1000, ref: "u-1",
  }]);
});

test("claude: status 529 with no quotaLimits is a transient failure", () => {
  const [ev, ...rest] = claude(without(claudeError({ apiErrorStatus: 529, error: "overloaded" }), "quotaLimits"));
  assert.equal(rest.length, 0);
  assert.equal(ev.kind, "provider_error");
  if (ev.kind !== "provider_error") return;
  assert.equal(ev.quota, false);
  assert.equal(ev.http_status, 529);
  assert.equal(ev.code, "overloaded");
  assert.equal(ev.resets_at, null);
});

test("claude: a line shaped like a real one (zero usage, a request id, a folder) gives the session and the error only", () => {
  const row = claudeError({
    cwd: "/synthetic/relay-refactor", requestId: "req_synthetic_1", apiErrorType: "rate_limit_error",
    message: { id: "msg_synthetic", model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "synthetic text that is long enough to be a reply" }] },
  });
  const out = claude(row);
  assert.deepEqual(kinds(out), ["session", "provider_error"]);
  assert.ok(!JSON.stringify(out).includes("synthetic text"), "no text of the line is kept");
  assert.ok(!JSON.stringify(out).includes("rate_limit_error"), "apiErrorType is not kept");
});

test("claude: the line is read after the session's folder is known, and in a subagent file it belongs to the parent session", () => {
  const st = initClaudeState("/synthetic/.claude/projects/-synthetic/s-1.jsonl");
  parseClaudeLine(JSON.stringify({ type: "user", sessionId: "s-1", cwd: "/synthetic/relay-refactor", timestamp: "2026-12-09T09:59:00Z", message: { role: "user", content: "synthetic prompt" } }), st);
  assert.equal(st.cwd, "/synthetic/relay-refactor");
  // No "usage" in the line: the cheap pre-filter must still let it through.
  assert.deepEqual(kinds(parseClaudeLine(JSON.stringify(claudeError()), st)), ["provider_error"]);

  const sub = claude(claudeError({ sessionId: "agent-synthetic", uuid: "u-sub" }), "/synthetic/.claude/projects/-synthetic/s-parent/subagents/agent-1.jsonl");
  assert.equal(sub.length, 1);
  assert.equal(sub[0].kind === "provider_error" && sub[0].native_session_id, "s-parent");
});

test("claude: odd values are stored as unknown or null, never as text from the line", () => {
  const one = (over: Record<string, unknown>, drop: string[] = []) => {
    const [ev] = claude(without(claudeError(over), ...drop));
    assert.ok(ev && ev.kind === "provider_error");
    return ev.kind === "provider_error" ? ev : null;
  };
  assert.equal(one({ error: "Rate_Limit" })?.code, "rate_limit");
  assert.equal(one({ error: "a sentence with spaces; rm -rf" })?.code, "unknown");
  assert.equal(one({ error: "x".repeat(41) })?.code, "unknown");
  assert.equal(one({ error: 42 })?.code, "unknown");
  assert.equal(one({}, ["error"])?.code, "unknown");
  for (const bad of [99, 600, 429.5, "429", null]) assert.equal(one({ apiErrorStatus: bad })?.http_status, null, String(bad));
  assert.equal(one({ apiErrorStatus: 100 })?.http_status, 100);
  assert.equal(one({ quotaLimits: { status: "allowed", resetsAt: RESETS_S } })?.quota, false);
  assert.equal(one({ quotaLimits: "rejected" })?.quota, false);
  for (const bad of [1.5, "1900000000", -1, 0, null]) assert.equal(one({ quotaLimits: { status: "rejected", resetsAt: bad } })?.resets_at, null, String(bad));
  // The ref: uuid, else the request id, else the line's time; a line with none of them gives nothing.
  assert.equal(one({ requestId: "req_synthetic_9" }, ["uuid"])?.ref, "req_synthetic_9");
  assert.equal(one({ uuid: "has spaces and ; marks" , requestId: "req_synthetic_9" })?.ref, "req_synthetic_9");
  assert.equal(one({}, ["uuid"])?.ref, `t:${Date.parse("2026-12-09T10:00:00Z")}`);
  assert.deepEqual(claude(without(claudeError(), "uuid", "timestamp")), []);
});

test("claude: only an assistant line flagged true is an API error", () => {
  assert.deepEqual(kinds(claude(claudeError({ isApiErrorMessage: false }))), []);
  assert.deepEqual(kinds(claude(claudeError({ isApiErrorMessage: "true" }))), []);
  // A replayed request blob carrying the flag is not new activity.
  assert.deepEqual(kinds(claude(claudeError({ type: "api-request-blob" }))), []);
  // An ordinary reply still gives its request.
  const reply = { type: "assistant", sessionId: "s-1", timestamp: "2026-12-09T10:00:00Z", requestId: "req_synthetic_2", message: { id: "m1", model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 }, content: [] } };
  assert.deepEqual(kinds(claude(reply)), ["turn_end", "request"]);
});

/** What Claude Code writes for a call that never got an answer: field names and codes only, the text is synthetic. */
const offlineLine = (uuid: string, timestamp: string, sessionId = "s-1"): Record<string, unknown> => ({
  type: "assistant", sessionId, uuid, timestamp, isApiErrorMessage: true, error: "server_error", apiError: "connection_failed",
  message: { id: `m-${uuid}`, model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "synthetic connection failure" }] },
});

test("claude: a call that failed because the connection did is stored as connection_failed, and that is never the provider's load", () => {
  const [ev, ...rest] = claude(offlineLine("u-off-1", "2026-12-09T10:00:00Z"));
  assert.equal(rest.length, 0);
  assert.ok(ev && ev.kind === "provider_error");
  if (ev.kind !== "provider_error") return;
  assert.deepEqual([ev.code, ev.http_status, ev.quota, ev.resets_at], ["connection_failed", null, false, null]);
  assert.equal(providerErrorText(ev), "connection_failed - transient");
  assert.equal(classifyProviderError(PROVIDER_ERROR_TOOL, providerErrorText(ev)), null, "no other coding app cures a machine that is offline");
  // apiError is read for this alone. Any other value leaves the code as `error` gives it, and nothing of it is kept.
  for (const apiError of ["rate_limit_error", "a sentence with spaces; rm -rf", "x".repeat(41), 42, null]) {
    const [other] = claude({ ...offlineLine("u-off-2", "2026-12-09T10:00:00Z"), apiError });
    assert.equal(other.kind === "provider_error" && other.code, "server_error", String(apiError));
    assert.ok(!JSON.stringify(other).includes("rm -rf"));
  }
  // A real overload keeps its name whatever apiError says beside it.
  const [busy] = claude({ ...claudeError({ error: "overloaded", apiErrorStatus: 529 }), apiError: "overloaded_error" });
  assert.equal(busy.kind === "provider_error" && busy.code, "overloaded");
});

test("the shared helpers: reset times, codes, refs and the stored text", () => {
  assert.equal(resetMs(RESETS_S), RESETS_S * 1000);
  assert.equal(resetMs(RESETS_S * 1000), RESETS_S * 1000, "a value already in ms is kept");
  for (const bad of [0, -5, 1.5, "1", null, undefined, Number.MAX_SAFE_INTEGER]) assert.equal(resetMs(bad), null, String(bad));
  assert.equal(providerCode(" Overloaded_Error "), "overloaded_error");
  assert.equal(providerCode("429"), "unknown");
  assert.equal(providerRef("u-1"), "u-1");
  assert.equal(providerRef("x".repeat(81)), null);
  assert.equal(providerRef("a b"), null);
  assert.equal(providerRef(""), null);
  assert.equal(providerErrorText({ code: "rate_limit", http_status: 429, quota: true }), "rate_limit 429 quota");
  assert.equal(providerErrorText({ code: "overloaded_error", http_status: 529, quota: false }), "overloaded_error 529 transient");
  assert.equal(providerErrorText({ code: "usage_limit", http_status: null, quota: true }), "usage_limit - quota");
  assert.equal(providerErrorText({ code: "not a code!", http_status: null, quota: false }), "unknown - transient");
  assert.equal(PROVIDER_ERROR_TOOL, "ProviderError");
});

// ---- Codex rollout lines ----

const CODEX_TS = "2026-12-09T10:00:00.000Z";
const meta = (id = "cx-1"): string => JSON.stringify({ type: "session_meta", timestamp: CODEX_TS, payload: { id, session_id: id, cwd: "/synthetic/relay-refactor", thread_source: "user" } });
function tokenCount(rate_limits: unknown, info: unknown = null, where: "payload" | "info" = "payload"): string {
  const payload: Record<string, unknown> = { type: "token_count", info: where === "info" ? { ...(info as object ?? {}), rate_limits } : info };
  if (where === "payload") payload.rate_limits = rate_limits;
  return JSON.stringify({ type: "event_msg", timestamp: CODEX_TS, payload });
}
const limits = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  limit_id: "synthetic", primary: { used_percent: 42, window_minutes: 300, resets_at: RESETS_S }, secondary: null, plan_type: "synthetic", rate_limit_reached_type: null, ...over,
});
function codexState(id = "cx-1") {
  const st = initCodexState("synthetic-group");
  parseCodexLine(meta(id), st);
  return st;
}

test("codex: a snapshot that names a reached limit gives one event; the same snapshot again gives none", () => {
  const st = codexState();
  const first = parseCodexLine(tokenCount(limits({ rate_limit_reached_type: "primary" })), st);
  assert.deepEqual(first, [{
    kind: "provider_error", harness: "codex", native_session_id: "cx-1", ts: CODEX_TS,
    code: "usage_limit", http_status: null, quota: true, resets_at: RESETS_S * 1000, ref: `rl:${RESETS_S * 1000}`,
  }]);
  assert.deepEqual(parseCodexLine(tokenCount(limits({ rate_limit_reached_type: "primary" })), st), []);
  assert.equal(st.limit_reported_resets_at, RESETS_S * 1000);
  // The next window's limit is a new event.
  const later = parseCodexLine(tokenCount(limits({ rate_limit_reached_type: "primary", primary: { used_percent: 100, window_minutes: 300, resets_at: RESETS_S + 18_000 } })), st);
  assert.equal(later.length, 1);
  assert.equal(later[0].kind === "provider_error" && later[0].ref, `rl:${(RESETS_S + 18_000) * 1000}`);
});

test("codex: a window below 100 percent gives nothing; at 100 percent it gives the event", () => {
  const st = codexState();
  assert.deepEqual(parseCodexLine(tokenCount(limits()), st), []);
  assert.deepEqual(parseCodexLine(tokenCount(limits({ primary: { used_percent: 99.9, window_minutes: 300, resets_at: RESETS_S } })), st), []);
  assert.deepEqual(parseCodexLine(tokenCount(limits({ rate_limit_reached_type: "" })), st), []);
  const full = parseCodexLine(tokenCount(limits({ primary: { used_percent: 100, window_minutes: 300, resets_at: RESETS_S } })), st);
  assert.deepEqual(kinds(full), ["provider_error"]);
});

test("codex: the reset time is the reached window's", () => {
  const weekly = { used_percent: 100, window_minutes: 10_080, resets_at: RESETS_S + 500_000 };
  const five = { used_percent: 100, window_minutes: 300, resets_at: RESETS_S };
  const reset = (rl: Record<string, unknown>): number | null => {
    const [ev] = parseCodexLine(tokenCount(rl), codexState());
    return ev && ev.kind === "provider_error" ? ev.resets_at : -1;
  };
  assert.equal(reset(limits({ primary: five, secondary: weekly })), (RESETS_S + 500_000) * 1000, "both full: the later reset");
  assert.equal(reset(limits({ primary: { ...five, used_percent: 10 }, secondary: weekly })), (RESETS_S + 500_000) * 1000);
  assert.equal(reset(limits({ primary: five, secondary: { ...weekly, used_percent: 100 }, rate_limit_reached_type: "primary" })), RESETS_S * 1000, "the named window wins");
  assert.equal(reset(limits({ primary: { ...five, used_percent: 10 }, secondary: weekly, rate_limit_reached_type: "secondary_window" })), (RESETS_S + 500_000) * 1000);
  // A type that names no window, and no window at 100 percent: whichever window gives a time.
  assert.equal(reset(limits({ rate_limit_reached_type: "workspace_limit" })), RESETS_S * 1000);
  // No usable time at all: the event still comes, once, with no reset time.
  const st = codexState();
  const none = limits({ rate_limit_reached_type: "primary", primary: { used_percent: 100, window_minutes: 300, resets_at: "soon" } });
  const [ev] = parseCodexLine(tokenCount(none), st);
  assert.ok(ev && ev.kind === "provider_error" && ev.resets_at === null && ev.ref === "rl:0");
  assert.deepEqual(parseCodexLine(tokenCount(none), st), []);
});

test("codex: the snapshot is read with no usage in the line, after a usage record, and under info; never before session_meta", () => {
  const reached = limits({ rate_limit_reached_type: "primary" });
  assert.deepEqual(kinds(parseCodexLine(tokenCount(reached, null), codexState())), ["provider_error"]);
  const st = codexState();
  st.has_tur = true;
  assert.deepEqual(kinds(parseCodexLine(tokenCount(reached, { total_token_usage: { input_tokens: 5, output_tokens: 1 } }), st)), ["provider_error"], "usage comes from the usage records, the limit still counts");
  assert.deepEqual(kinds(parseCodexLine(tokenCount(reached, {}, "info"), codexState())), ["provider_error"]);
  assert.deepEqual(parseCodexLine(tokenCount(reached), initCodexState("synthetic-group")), []);
  // With usage in the same line both come out, the limit first.
  const both = parseCodexLine(tokenCount(reached, { total_token_usage: { input_tokens: 5, output_tokens: 1 }, last_token_usage: { input_tokens: 5, output_tokens: 1 } }), codexState());
  assert.deepEqual(kinds(both), ["provider_error", "request"]);
  // A line with no limit reached gives its usage exactly as before.
  const plain = parseCodexLine(tokenCount(limits(), { total_token_usage: { input_tokens: 5, output_tokens: 1 }, last_token_usage: { input_tokens: 5, output_tokens: 1 } }), codexState());
  assert.deepEqual(kinds(plain), ["request"]);
});

// ---- the tailer ----

const roots = (base: string) => ({ claudeDir: path.join(base, ".claude"), codexHome: path.join(base, ".codex"), geminiDir: path.join(base, ".gemini"), manifests: new Map() });
function claudeFile(base: string, session: string, lines: unknown[]): string {
  const f = path.join(base, ".claude", "projects", "-synthetic", `${session}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return f;
}
interface ControlRow { session_id: string; kind: string; tool_name: string; target: string; status: string; error_summary: string; call_id: string; args_redacted: string | null; ts: number; harness: string }
const control = (db: Db): ControlRow[] =>
  db.prepare("SELECT session_id, kind, tool_name, target, status, error_summary, call_id, args_redacted, ts, harness FROM exec_events WHERE kind = 'control' AND status = 'error' ORDER BY event_id").all() as unknown as ControlRow[];

test("tailer: the Claude file read twice gives one control row", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const at = new Date(Date.now() - 2 * MIN).toISOString();
  const lines = [
    { type: "user", sessionId: "s-1", cwd: "/synthetic/relay-refactor", timestamp: at, message: { role: "user", content: "synthetic prompt" } },
    claudeError({ timestamp: at }),
  ];
  const f = claudeFile(base, "s-1", lines);
  new Tailer(db, roots(base)).poll();
  const [row, ...more] = control(db);
  assert.equal(more.length, 0);
  assert.deepEqual(
    { ...row, ts: new Date(row.ts).toISOString() },
    { session_id: "s-1", kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error_summary: "rate_limit 429 quota", call_id: "perr:u-1", args_redacted: JSON.stringify({ resets_at: RESETS_S * 1000 }), ts: at, harness: "claude-code" },
  );
  // Read again from the start: the saved offsets are gone, then the file is rewritten under a new inode.
  db.exec("DELETE FROM tail_files");
  new Tailer(db, roots(base)).poll();
  assert.equal(control(db).length, 1);
  fs.rmSync(f);
  claudeFile(base, "s-1", lines);
  new Tailer(db, roots(base)).poll();
  assert.equal(control(db).length, 1);
  // A second failure of the same session is a second row.
  fs.appendFileSync(f, JSON.stringify(claudeError({ timestamp: new Date().toISOString(), uuid: "u-2" })) + "\n");
  new Tailer(db, roots(base)).poll();
  assert.deepEqual(control(db).map((r) => r.call_id), ["perr:u-1", "perr:u-2"]);
});

test("tailer: a session captured through hooks still gets the row, and so does a tool call its hooks did not deliver", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  const at = new Date(now - 2 * MIN).toISOString();
  ingestEvent(db, { ts: now - 3 * MIN, session_id: "s-native", harness: "claude-code", capture_tier: "native", kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, now);
  assert.equal((db.prepare("SELECT capture_tier FROM sessions WHERE session_id = 's-native'").get() as { capture_tier: string }).capture_tier, "native");
  claudeFile(base, "s-native", [
    { type: "user", sessionId: "s-native", cwd: "/synthetic/relay-refactor", timestamp: at, message: { role: "user", content: "synthetic prompt" } },
    { type: "assistant", sessionId: "s-native", timestamp: at, requestId: "req_synthetic_3", message: { id: "m3", model: "claude-sonnet-5-5", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "tool_use", id: "toolu_synthetic_1", name: "Bash", input: { command: "npm test" } }] } },
    claudeError({ sessionId: "s-native", uuid: "u-native", timestamp: at }),
  ]);
  new Tailer(db, roots(base)).poll(now);
  assert.deepEqual(control(db).map((r) => [r.session_id, r.call_id, r.error_summary]), [["s-native", "perr:u-native", "rate_limit 429 quota"]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE call_id = 'toolu_synthetic_1'").get()!.n, 1, "the transcript fills in the call no hook reported");
  assert.equal((db.prepare("SELECT capture_tier FROM sessions WHERE session_id = 's-native'").get() as { capture_tier: string }).capture_tier, "native", "the session keeps its capture tier");
});

test("tailer: spend is the same with and without the error line", () => {
  const at = new Date(Date.now() - 2 * MIN).toISOString();
  const reply = (id: string) => ({ type: "assistant", sessionId: "s-1", timestamp: at, requestId: id, message: { id: `m-${id}`, model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 50 }, content: [] } });
  const head = { type: "user", sessionId: "s-1", cwd: "/synthetic/relay-refactor", timestamp: at, message: { role: "user", content: "synthetic prompt" } };
  const spend = (lines: unknown[]): unknown[] => {
    const { db } = tmpDb();
    const base = tmpHome();
    claudeFile(base, "s-1", lines);
    new Tailer(db, roots(base)).poll();
    return db.prepare("SELECT request_key, ts, model, input_tokens, output_tokens, cache_read_tokens, cost_micros, pricing_basis FROM spend_events ORDER BY request_key").all();
  };
  const realShaped = claudeError({ timestamp: at, requestId: "req_synthetic_err", message: { id: "m-err", model: "<synthetic>", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "synthetic" }] } });
  const plain = spend([head, reply("req_a"), reply("req_b")]);
  assert.equal(plain.length, 2);
  assert.deepEqual(spend([head, reply("req_a"), claudeError({ timestamp: at }), reply("req_b")]), plain);
  assert.deepEqual(spend([head, reply("req_a"), realShaped, reply("req_b")]), plain);
});

test("tailer: a Codex usage limit is one row for the session, whichever of its files reports it", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const ts = new Date(Date.now() - 2 * MIN).toISOString();
  const day = path.join(base, ".codex", "sessions", "2026", "12", "09");
  fs.mkdirSync(day, { recursive: true });
  const line = (o: unknown) => JSON.stringify(o);
  const reached = { type: "event_msg", timestamp: ts, payload: { type: "token_count", info: null, rate_limits: limits({ rate_limit_reached_type: "primary" }) } };
  fs.writeFileSync(path.join(day, "rollout-synthetic-main.jsonl"), [
    line({ type: "session_meta", timestamp: ts, payload: { id: "cx-1", session_id: "cx-1", cwd: "/synthetic/relay-refactor", thread_source: "user" } }),
    line(reached), line(reached),
  ].join("\n") + "\n");
  // A subagent thread of the same session reports the same limit.
  fs.writeFileSync(path.join(day, "rollout-synthetic-sub.jsonl"), [
    line({ type: "session_meta", timestamp: ts, payload: { id: "cx-sub", session_id: "cx-1", parent_thread_id: "cx-1", cwd: "/synthetic/relay-refactor", thread_source: "subagent" } }),
    line(reached),
  ].join("\n") + "\n");
  new Tailer(db, roots(base)).poll();
  assert.deepEqual(control(db).map((r) => [r.session_id, r.harness, r.tool_name, r.call_id, r.error_summary, r.args_redacted]), [
    ["cx-1", "codex", "ProviderError", `perr:rl:${RESETS_S * 1000}`, "usage_limit - quota", JSON.stringify({ resets_at: RESETS_S * 1000 })],
  ]);
  // D44: that one row is enough for the detector, from the line in the file to the item, with no second failure.
  const item = quotaOrOverload(db, "cx-1", Date.now());
  assert.deepEqual(item?.detail, { harness: "codex", reason: "usage_limit", resets_at: new Date(RESETS_S * 1000).toISOString(), failures: 1 });
});

// ---- the detector ----

function sessionDb(): { db: Db; session: string } {
  const { db } = tmpDb();
  ingestEvent(db, { ts: MC_T0 - 30 * MIN, session_id: "ses_synthetic_q", harness: "claude-code", kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, MC_T0 - 30 * MIN);
  return { db, session: "ses_synthetic_q" };
}
/** A ProviderError row as the tailer stores it. */
function perr(db: Db, session_id: string, at: number, text: string, ref: string, resets_at: number | null = null, harness = "claude-code"): void {
  ingestEvent(db, { ts: at, session_id, harness, capture_tier: "watcher", call_id: `perr:${ref}`, kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error: text, args: resets_at == null ? null : { resets_at } }, at);
}
/** A StopFailure row as the Claude Code hook stores it (hooks/handler.ts). */
function stopFailure(db: Db, session_id: string, at: number, error: string): void {
  ingestEvent(db, { ts: at, session_id, harness: "claude-code", kind: "control", tool_name: "StopFailure", target: "turn", status: "error", error }, at);
}

test("classify: usage limits and overloads count; sign-in, billing and bad requests never do", () => {
  const table: readonly (readonly [string, string, string | null])[] = [
    ["ProviderError", "rate_limit 429 quota", "usage_limit"],
    ["ProviderError", "usage_limit - quota", "usage_limit"],
    ["ProviderError", "unknown - quota", "usage_limit"],
    ["ProviderError", "rate_limit 429 transient", "overload"],
    ["ProviderError", "unknown 429 transient", "overload"],
    ["ProviderError", "unknown 502 transient", "overload"],
    ["ProviderError", "overloaded 529 transient", "overload"],
    ["ProviderError", "overloaded_error - transient", "overload"],
    ["ProviderError", "server_error 500 transient", "overload"],
    // "server_error" with no status is what a call that never got an answer looks like: the name alone is not enough.
    ["ProviderError", "server_error - transient", null],
    ["ProviderError", "server_error 503 transient", "overload"],
    ["ProviderError", "too_many_requests - transient", "overload"],
    ["ProviderError", "connection_failed - transient", null],
    ["ProviderError", "connection_failed 503 transient", null],
    ["ProviderError", "network_error - transient", null],
    ["ProviderError", "authentication_failed 401 transient", null],
    ["ProviderError", "oauth_org_not_allowed 403 transient", null],
    ["ProviderError", "billing_error 402 quota", null],
    ["ProviderError", "invalid_request 400 transient", null],
    ["ProviderError", "unknown 401 quota", null],
    ["ProviderError", "unknown - transient", null],
    ["ProviderError", "unknown 418 transient", null],
    ["ProviderError", "rate_limit 429 quota and more words", null],
    ["ProviderError", "", null],
    ["StopFailure", "rate_limit", "overload"],
    ["StopFailure", "server_error", "overload"],
    ["StopFailure", "API Error: 529 Overloaded", "overload"],
    ["StopFailure", "upstream answered 502", "overload"],
    ["StopFailure", "You have reached your usage limit", "usage_limit"],
    ["StopFailure", "usage_limit", "usage_limit"],
    ["StopFailure", "authentication_failed", null],
    ["StopFailure", "billing_error", null],
    ["StopFailure", "invalid_request", null],
    ["StopFailure", "max_output_tokens", null],
    ["StopFailure", "unknown", null],
    ["StopFailure", "authentication_failed after a rate_limit", null],
    ["StopFailure", "connection_failed", null],
    ["StopFailure", "Connection error after a server_error", null],
    ["StopFailure", "network unreachable", null],
    ["align_checkin", "rate_limit 429 quota", null],
    ["Bash", "exit 429", null],
  ];
  for (const [tool, text, want] of table) assert.equal(classifyProviderError(tool, text), want, `${tool}: ${text}`);
  assert.equal(classifyProviderError(null, null), null);
});

test("detector: one usage-limit failure fires (D44); a second one is counted", () => {
  assert.equal(USAGE_LIMIT_MIN_FAILURES, 1, "D44: waiting does not cure a usage limit, so one failure is enough");
  assert.equal(OVERLOAD_MIN_FAILURES, 2);
  assert.equal(QUOTA_WINDOW_MS, 10 * MIN);
  assert.equal(QUOTA_COLLAPSE_MS, 30_000);
  const { db, session } = sessionDb();
  assert.equal(quotaOrOverload(db, session, MC_T0), null);
  perr(db, session, MC_T0 - 3 * MIN, "rate_limit 429 quota", "u-1", RESETS_S * 1000);
  const first = quotaOrOverload(db, session, MC_T0);
  assert.ok(first, "one Claude Code usage-limit failure");
  assert.equal(first.type, "quota_or_overload");
  assert.equal(first.severity, "high");
  assert.equal(first.session_id, session);
  assert.equal(first.ts, new Date(MC_T0 - 3 * MIN).toISOString());
  assert.deepEqual(first.detail, { harness: "claude-code", reason: "usage_limit", resets_at: new Date(RESETS_S * 1000).toISOString(), failures: 1 });
  perr(db, session, MC_T0 - MIN, "rate_limit 429 quota", "u-2", RESETS_S * 1000);
  const item = quotaOrOverload(db, session, MC_T0);
  assert.ok(item);
  assert.equal(item.ts, new Date(MC_T0 - MIN).toISOString());
  assert.deepEqual(item.detail, { harness: "claude-code", reason: "usage_limit", resets_at: new Date(RESETS_S * 1000).toISOString(), failures: 2 });
  // Eight minutes on, the first failure has left the window; the one that is left still fires.
  assert.equal(quotaOrOverload(db, session, MC_T0 + 8 * MIN)?.detail.failures, 1);
  // Ten minutes after the last failure nothing is left.
  assert.equal(quotaOrOverload(db, session, MC_T0 + 9 * MIN + 1), null);
  assert.equal(quotaOrOverload(db, "ses_synthetic_other", MC_T0), null);
  assert.equal(quotaOrOverload(db, "", MC_T0), null);
  assert.equal(quotaOrOverload(db, session, Number.NaN), null);
});

test("detector: a single Codex usage-limit line fires (D44), since Codex reports a limit once per reset time", () => {
  const { db } = tmpDb();
  ingestEvent(db, { ts: MC_T0 - 30 * MIN, session_id: "cx-synthetic-1", harness: "codex", kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, MC_T0 - 30 * MIN);
  assert.equal(quotaOrOverload(db, "cx-synthetic-1", MC_T0), null);
  // The row the tailer stores for a Codex rate_limits line that says the limit is reached.
  perr(db, "cx-synthetic-1", MC_T0 - 2 * MIN, "usage_limit - quota", `rl:${RESETS_S * 1000}`, RESETS_S * 1000, "codex");
  const item = quotaOrOverload(db, "cx-synthetic-1", MC_T0);
  assert.deepEqual(item?.detail, { harness: "codex", reason: "usage_limit", resets_at: new Date(RESETS_S * 1000).toISOString(), failures: 1 });
  assert.deepEqual(quotaOrOverloadItems(db, MC_T0, undefined, detectorConfig()).map((a) => a.session_id), ["cx-synthetic-1"]);
});

test("detector: one overload is not enough; overloads fire at two, and the reason is overload", () => {
  const { db, session } = sessionDb();
  perr(db, session, MC_T0 - 4 * MIN, "overloaded 529 transient", "u-1");
  assert.equal(quotaOrOverload(db, session, MC_T0), null, "one 529 is often gone on the next try");
  // A plain rate-limit error is an overload too: one is not enough either.
  const { db: one, session: s1 } = sessionDb();
  perr(one, s1, MC_T0 - MIN, "rate_limit 429 transient", "u-1");
  assert.equal(quotaOrOverload(one, s1, MC_T0), null);
  stopFailure(one, s1, MC_T0 - MIN + 5_000, "rate_limit");
  assert.equal(quotaOrOverload(one, s1, MC_T0), null, "its hook row is the same failure");
  perr(db, session, MC_T0 - 2 * MIN, "unknown 502 transient", "u-2");
  const item = quotaOrOverload(db, session, MC_T0);
  assert.deepEqual(item?.detail, { harness: "claude-code", reason: "overload", resets_at: null, failures: 2 });
  // A usage limit among them names the reason.
  perr(db, session, MC_T0 - MIN, "rate_limit 429 quota", "u-3", RESETS_S * 1000);
  assert.equal(quotaOrOverload(db, session, MC_T0)?.detail.reason, "usage_limit");
});

test("detector: the hook row and the transcript row of one failure count once", () => {
  const { db, session } = sessionDb();
  stopFailure(db, session, MC_T0 - 2 * MIN, "rate_limit");
  assert.equal(quotaOrOverload(db, session, MC_T0), null, "the hook row alone reads as one overload");
  perr(db, session, MC_T0 - 2 * MIN + 5_000, "rate_limit 429 quota", "u-1", RESETS_S * 1000);
  const once = quotaOrOverload(db, session, MC_T0);
  assert.equal(once?.detail.failures, 1, "5 s apart: one failure");
  assert.equal(once?.detail.reason, "usage_limit", "which the transcript row says was a usage limit, so it fires (D44)");
  assert.deepEqual(quotaCandidateSessions(db, MC_T0), [session]);
  // A second failure a minute later, again seen twice, makes two.
  perr(db, session, MC_T0 - MIN, "rate_limit 429 quota", "u-2", RESETS_S * 1000);
  stopFailure(db, session, MC_T0 - MIN + 4_000, "rate_limit");
  const item = quotaOrOverload(db, session, MC_T0);
  assert.equal(item?.detail.failures, 2);
  assert.equal(item?.detail.reason, "usage_limit", "the transcript row says it was a usage limit");
  // Rows 30 s or more after the first row of a failure are a new failure.
  const { db: db2, session: s2 } = sessionDb();
  stopFailure(db2, s2, MC_T0 - 2 * MIN, "server_error");
  stopFailure(db2, s2, MC_T0 - 2 * MIN + QUOTA_COLLAPSE_MS - 1, "server_error");
  assert.equal(quotaOrOverload(db2, s2, MC_T0), null);
  stopFailure(db2, s2, MC_T0 - 2 * MIN + QUOTA_COLLAPSE_MS, "server_error");
  assert.equal(quotaOrOverload(db2, s2, MC_T0)?.detail.failures, 2);
});

test("detector and failover: turns that failed while the machine was offline count nothing and open no failover, with their hook rows; real overloads in the same shape do", async () => {
  // Two failed turns four minutes apart (the person tried again), each stored twice: the StopFailure hook row, which
  // says only "server_error", and the transcript row a few seconds before or after it.
  const run = async (transcript: string): Promise<{ failures: unknown; failovers: unknown[]; notices: number }> => {
    clearMissionCaches();
    const { db, home } = tmpDb();
    const mission = String(seedMission(db).mission_id);
    const session = String(seedSession(db, { harness: "claude-code", status: "active", mission_id: mission, started_at: MC_T0 - 60 * MIN, last_active_at: MC_T0 - 6 * MIN }).session_id);
    stopFailure(db, session, MC_T0 - 5 * MIN, "server_error");
    perr(db, session, MC_T0 - 5 * MIN + 3_000, transcript, "u-1");
    perr(db, session, MC_T0 - MIN, transcript, "u-2");
    stopFailure(db, session, MC_T0 - MIN + 3_000, "server_error");
    const item = quotaOrOverload(db, session, MC_T0);
    await watchdogPass(fakeDaemon(db, home).ctx, fakePorts(), newWatchdogState(), MC_T0);
    return {
      failures: item?.detail ?? null,
      failovers: db.prepare("SELECT from_harness, reason FROM failovers").all().map((x) => ({ ...x })),
      notices: Number((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE source_type = 'failover'").get() as { n: number }).n),
    };
  };
  assert.deepEqual(await run("connection_failed - transient"), { failures: null, failovers: [], notices: 0 });
  // The same rows for a provider that really is overloaded: the rig can open a failover, so the empty result above is
  // the connection rule and not a rig that never opens one.
  const overloaded = await run("overloaded 529 transient");
  assert.deepEqual(overloaded.failures, { harness: "claude-code", reason: "overload", resets_at: null, failures: 2 });
  assert.deepEqual(overloaded.failovers, [{ from_harness: "claude-code", reason: "overload" }]);
  assert.ok(overloaded.notices >= 1);

  // A hook row with no connection row near it still counts: only the failure the transcript explains is dropped.
  const { db, session } = sessionDb();
  perr(db, session, MC_T0 - 5 * MIN, "connection_failed - transient", "u-1");
  stopFailure(db, session, MC_T0 - 5 * MIN + QUOTA_COLLAPSE_MS - 1, "server_error");
  stopFailure(db, session, MC_T0 - 3 * MIN, "server_error");
  assert.equal(quotaOrOverload(db, session, MC_T0), null, "one counted failure");
  stopFailure(db, session, MC_T0 - MIN, "server_error");
  assert.equal(quotaOrOverload(db, session, MC_T0)?.detail.failures, 2);
});

// ---- a report about a turn is not activity ----

const liveness = (db: Db, session_id: string): Record<string, unknown> =>
  ({ ...(db.prepare("SELECT status, idle_since, last_active_at FROM sessions WHERE session_id = ?").get(session_id) as Record<string, unknown>) });

test("tailer: a usage limit line read after the Stop hook marked the session idle is stored, and the session stays idle", () => {
  const { db } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  ingestEvent(db, { ts: now - 2 * MIN, session_id: "cx-1", harness: "codex", capture_tier: "native", kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, now - 2 * MIN);
  const day = path.join(base, ".codex", "sessions", "2026", "12", "09");
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, "rollout-synthetic-main.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session_meta", timestamp: new Date(now - 2 * MIN).toISOString(), payload: { id: "cx-1", session_id: "cx-1", cwd: "/synthetic/relay-refactor", thread_source: "user" } }) + "\n");
  const tailer = new Tailer(db, roots(base));
  tailer.poll(now - MIN); // the first line is read while the session works
  markIdle(db, "cx-1", now - 10_000); // its Stop hook: the turn ended on the limit
  const before = liveness(db, "cx-1");
  assert.deepEqual([before.status, before.idle_since], ["idle", now - 10_000]);
  // The limit was reported on the last answer of the turn, 20 seconds ago; the tailer reads the line now.
  const reached = { type: "event_msg", timestamp: new Date(now - 20_000).toISOString(), payload: { type: "token_count", info: null, rate_limits: limits({ rate_limit_reached_type: "primary" }) } };
  fs.appendFileSync(file, JSON.stringify(reached) + "\n");
  tailer.poll(now);
  assert.deepEqual(control(db).map((r) => [r.session_id, r.tool_name, r.error_summary]), [["cx-1", "ProviderError", "usage_limit - quota"]]);
  assert.deepEqual(liveness(db, "cx-1"), before, "the session that just stopped on its limit does not read as working again");
  assert.equal(quotaOrOverload(db, "cx-1", now)?.detail.reason, "usage_limit", "and the failover prompt still has its item (D44)");
  // The same row stored as activity (what the tailer did before) would have put the session back to active.
  ingestEvent(db, { ts: now - 5_000, session_id: "cx-1", harness: "codex", capture_tier: "watcher", call_id: "perr:synthetic-activity", kind: "control", tool_name: "ProviderError", target: "turn", status: "error", error: "usage_limit - quota" }, now);
  assert.equal(liveness(db, "cx-1").status, "active", "an ordinary event of the last 30 minutes wakes the row: the report flag is what kept it idle");
});

test("hook: a turn that ends in an API error leaves the session idle with no open call, its transcript row changes nothing, and a session_done watch fires", async () => {
  clearMissionCaches();
  const { db, home } = tmpDb();
  const base = tmpHome();
  const now = Date.now();
  const cwd = "/synthetic/relay-refactor";
  const hook = (event: string, body: Record<string, unknown>, at: number) => handleHook(db, home, parseHookInput("claude", event, { session_id: "s-limit", cwd, ...body }, new Map())!, at, true);
  hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "toolu_synthetic_last" }, now - MIN);
  assert.equal(liveness(db, "s-limit").status, "active");
  const watch = addWatch(db, { kind: "session_done", target: { session_id: "s-limit" }, created_by: "human_cli" }, now - 30_000);
  // The next model call is refused: Claude Code runs StopFailure where it would have run Stop.
  hook("StopFailure", { error: "rate_limit" }, now - 5_000);
  assert.deepEqual(liveness(db, "s-limit"), { status: "idle", idle_since: now - 5_000, last_active_at: now - 5_000 });
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM open_calls WHERE session_id = 's-limit'").get() as { n: number }).n), 0, "the turn is over, so is its call");
  // Two seconds later the tailer reads the error line of that call from the transcript.
  claudeFile(base, "s-limit", [claudeError({ sessionId: "s-limit", uuid: "u-limit", timestamp: new Date(now - 6_000).toISOString() })]);
  new Tailer(db, roots(base)).poll(now - 3_000);
  assert.deepEqual(control(db).map((r) => [r.tool_name, r.error_summary]), [["StopFailure", "rate_limit"], ["ProviderError", "rate_limit 429 quota"]]);
  assert.deepEqual(liveness(db, "s-limit"), { status: "idle", idle_since: now - 5_000, last_active_at: now - 5_000 });
  await watchdogPass(fakeDaemon(db, home).ctx, fakePorts(), newWatchdogState(), now);
  const row = db.prepare("SELECT status, trigger_reason FROM watches WHERE watch_id = ?").get(watch.watch_id) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { status: "triggered", trigger_reason: "The session finished its turn." });
  // A subagent's failure does not end its parent's turn.
  hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "toolu_synthetic_next" }, now + MIN);
  hook("StopFailure", { error: "server_error", agent_id: "agent-synthetic-1" }, now + MIN + 1_000);
  assert.equal(liveness(db, "s-limit").status, "active");
});

test("detector: authentication, billing and invalid-request errors never count", () => {
  const { db, session } = sessionDb();
  for (let i = 0; i < 6; i++) {
    perr(db, session, MC_T0 - 9 * MIN + i * MIN, "authentication_failed 401 transient", `u-auth-${i}`);
    stopFailure(db, session, MC_T0 - 9 * MIN + i * MIN + 40_000, i % 2 ? "billing_error" : "invalid_request");
  }
  assert.equal(quotaOrOverload(db, session, MC_T0), null);
  assert.deepEqual(quotaCandidateSessions(db, MC_T0), [session], "listed as a candidate, then judged not to be one");
});

test("detector: candidates are the sessions with a control error in the window, newest first, through ev_control_err", () => {
  const { db } = tmpDb();
  assert.deepEqual(quotaCandidateSessions(db, MC_T0), []);
  for (const [id, harness] of [["ses_synthetic_a", "claude-code"], ["ses_synthetic_b", "codex"], ["ses_synthetic_c", "claude-code"]] as const) {
    ingestEvent(db, { ts: MC_T0 - 20 * MIN, session_id: id, harness, kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, MC_T0 - 20 * MIN);
  }
  // Ordinary failures are not control errors.
  ingestEvent(db, { ts: MC_T0 - MIN, session_id: "ses_synthetic_c", harness: "claude-code", kind: "shell", target: "npm test", status: "error", exit_code: 1 }, MC_T0 - MIN);
  assert.deepEqual(quotaCandidateSessions(db, MC_T0), []);
  perr(db, "ses_synthetic_a", MC_T0 - 5 * MIN, "rate_limit 429 quota", "u-1");
  perr(db, "ses_synthetic_b", MC_T0 - 2 * MIN, "usage_limit - quota", "rl:1", null, "codex");
  perr(db, "ses_synthetic_c", MC_T0 - 11 * MIN, "rate_limit 429 quota", "u-old");
  assert.deepEqual(quotaCandidateSessions(db, MC_T0), ["ses_synthetic_b", "ses_synthetic_a"]);
  assert.deepEqual(quotaCandidateSessions(db, MC_T0, { harness: "codex" }), ["ses_synthetic_b"]);
  assert.deepEqual(quotaCandidateSessions(db, MC_T0, undefined, 1), ["ses_synthetic_b"]);
  assert.deepEqual(quotaCandidateSessions(db, Number.NaN), []);
  const plan = (sql: string, ...args: (string | number)[]): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join("\n");
  assert.match(
    plan("SELECT ts FROM exec_events INDEXED BY ev_control_err WHERE kind = 'control' AND status = 'error' AND ts >= ? AND ts <= ? AND session_id = ? AND tool_name IN (?, ?) ORDER BY ts, event_id LIMIT ?", 0, 1, "x", "ProviderError", "StopFailure", 1),
    /ev_control_err/,
  );
});

/** A failed tool call Align does not classify: stored as kind `control`, status `error`, so it shares ev_control_err. */
function failedTool(db: Db, session_id: string, at: number, tool_name: string, harness = "codex"): void {
  ingestEvent(db, { ts: at, session_id, harness, kind: "control", tool_name, target: "turn", status: "error", error: "rate_limit 429 quota" }, at);
}

test("detector: failed tool calls of other names never crowd a usage limit out of the capped reads (rows and sessions)", () => {
  // (a) More failed Skill calls than the per-session row cap (200), all older than one real usage limit. Each says the
  // words of a usage limit, so only the tool name tells them apart.
  const { db, session } = sessionDb();
  for (let i = 0; i < 210; i++) failedTool(db, session, MC_T0 - 9 * MIN + i * 2_000, "Skill", "claude-code");
  assert.equal(quotaOrOverload(db, session, MC_T0), null, "failed tool calls alone are not a provider error");
  perr(db, session, MC_T0 - MIN, "usage_limit_reached 429 quota", "u-crowd", RESETS_S * 1000);
  assert.deepEqual(quotaOrOverload(db, session, MC_T0)?.detail, { harness: "claude-code", reason: "usage_limit", resets_at: new Date(RESETS_S * 1000).toISOString(), failures: 1 });
  assert.deepEqual(quotaCandidateSessions(db, MC_T0), [session]);
  // (b) A usage-limited session and more sessions than the candidate cap (50), each with one newer failed update_plan.
  const { db: db2 } = tmpDb();
  ingestEvent(db2, { ts: MC_T0 - 30 * MIN, session_id: "cx-synthetic-limited", harness: "codex", kind: "file_read", target: "/synthetic/relay-refactor/a.ts", status: "ok", cwd: "/synthetic/relay-refactor" }, MC_T0 - 30 * MIN);
  perr(db2, "cx-synthetic-limited", MC_T0 - 2 * MIN, "usage_limit - quota", `rl:${RESETS_S * 1000}`, RESETS_S * 1000, "codex");
  for (let i = 0; i < 60; i++) failedTool(db2, `cx-synthetic-noise-${String(i).padStart(2, "0")}`, MC_T0 - 30_000 + i, "update_plan");
  assert.deepEqual(quotaCandidateSessions(db2, MC_T0), ["cx-synthetic-limited"], "only sessions with a provider error row are candidates");
  assert.deepEqual(quotaOrOverloadItems(db2, MC_T0, undefined, detectorConfig()).map((a) => a.session_id), ["cx-synthetic-limited"]);
});

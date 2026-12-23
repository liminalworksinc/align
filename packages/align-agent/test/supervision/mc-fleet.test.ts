// On a Call and fleet pauses (engine/fleet.ts), the pause origins of mailbox.ts control(), and the call-pause text the
// hook clients read from latch files (pause.ts). Every session, command, host and folder here is SYNTHETIC
// (example.test hosts, /synthetic/... repositories, made-up session ids); nothing runs a real command or reaches a host.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import {
  CALL_DONE_TEXT, CALL_PAUSE_TEXT, FLEET_RESUMED_TEXT, NETWORK_WINDOW_MS, PAUSE_IDLE_WINDOW_MS, callOff, callOn, callResumeIds, isBrowserMcp, isNetworkHeavyCall,
  isNetworkHeavyCommand, joinCall, networkHeavySessions, pauseAll, pauseMission, readFleet, resumeAll, resumeMission,
} from "../../src/supervision/engine/fleet.ts";
import { CALL_PAUSE_RESUME_TEXT, FLEET_PAUSE_RESUME_TEXT, SteerError, control, latchFile, openEscalation } from "../../src/supervision/engine/mailbox.ts";
import { markIdle } from "../../src/supervision/engine/ingest.ts";
import type { OutboundCall } from "../../src/supervision/engine/outbound.ts";
import { callTool } from "../../src/supervision/mcp/server.ts";
import { supervise } from "../../src/supervision/cli.ts";
import { CALL_PAUSE_TEXT as PAUSE_TS_TEXT, localPauseReason, pauseFile } from "../../src/supervision/pause.ts";
import { RELAX_FRESH_MS, recordConfirmation, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { applyRelaxAction, pausedAllSha256, relaxRequestFor } from "../../src/supervision/engine/relax.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, seedEvent, seedSession } from "./mc-support/fixtures.ts";
import { handleHook, parseHookInput, type HookInput } from "../../src/supervision/hooks/handler.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const posixOnly = { skip: process.platform === "win32" ? "latch file modes need a POSIX file system" : false };
const NOW = MC_T0;
const MIN = 60_000;

interface SessionState { status: string; pause_origin: string | null; paused_by: string | null }
const stateOf = (db: Db, id: string): SessionState =>
  ({ ...(db.prepare("SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?").get(id) as unknown as SessionState) });
const latchJson = (home: string, id: string): Record<string, unknown> | null => {
  const f = latchFile(home, id);
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>) : null;
};
const callDoneRows = (db: Db) =>
  db.prepare("SELECT to_session_id, mode, origin, body FROM mailbox_messages WHERE body = ? ORDER BY to_session_id").all(CALL_DONE_TEXT) as unknown as
    { to_session_id: string; mode: string; origin: string | null; body: string }[];

/** One active session with one recent command (kind shell unless the command is git). */
function sessionWith(db: Db, id: string, cmd: string | null, over: Record<string, unknown> = {}, at = NOW - MIN): void {
  seedSession(db, { session_id: id, last_active_at: at, ...over });
  if (cmd) seedEvent(db, { session_id: id, ts: at, kind: cmd.startsWith("git ") ? "git" : "shell", target: cmd, cmd_prefix: null, is_test: 0, is_verify: 0 });
}

/** Sessions A to D ran network-heavy work in the last 5 minutes; E ran only tests; F was quiet at the start. */
function fleetFixture() {
  const { db, home } = tmpDb();
  sessionWith(db, "ses_call_a", "git fetch origin");
  sessionWith(db, "ses_call_b", "npm install");
  sessionWith(db, "ses_call_c", "curl -sS https://example.test/data.json -o /tmp/synthetic.json");
  sessionWith(db, "ses_call_d", "pip install synthetic-package");
  sessionWith(db, "ses_call_e", "npm test");
  // E also pushed 6 minutes ago: outside the window, so it does not count.
  seedEvent(db, { session_id: "ses_call_e", ts: NOW - 6 * MIN, kind: "git", target: "git push origin main", cmd_prefix: null, is_test: 0, is_verify: 0 });
  sessionWith(db, "ses_call_f", null);
  return { db, home };
}

test("callOn pauses only the active sessions with network-heavy work in the last 5 minutes and records the call", posixOnly, () => {
  const { db, home } = fleetFixture();
  const r = callOn(db, home, NOW, "human_cli");
  const heavy = ["ses_call_a", "ses_call_b", "ses_call_c", "ses_call_d"];
  assert.deepEqual([...r.paused].sort(), heavy);
  assert.equal(r.since, NOW);
  for (const id of heavy) {
    assert.deepEqual(stateOf(db, id), { status: "paused", pause_origin: "on_a_call", paused_by: "human_cli" }, id);
    const latch = latchJson(home, id)!;
    assert.equal(latch.origin, "on_a_call", id);
    assert.equal(latch.local_supervision, true, id);
    assert.equal(fs.statSync(latchFile(home, id)).mode & 0o777, 0o600, id);
    assert.equal(localPauseReason(home, id), CALL_PAUSE_TEXT, id);
  }
  for (const id of ["ses_call_e", "ses_call_f"]) {
    assert.deepEqual(stateOf(db, id), { status: "active", pause_origin: null, paused_by: null }, id);
    assert.equal(latchJson(home, id), null, id);
    assert.equal(localPauseReason(home, id), null, id);
  }
  const fleet = readFleet(db);
  assert.equal(fleet.on_a_call, true);
  assert.equal(fleet.since, NOW);
  assert.deepEqual([...fleet.paused].sort(), heavy);
  const row = db.prepare("SELECT on_a_call, on_a_call_since, paused_by_call_json, updated_at FROM fleet_state WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row.on_a_call, 1);
  assert.equal(row.on_a_call_since, NOW);
  assert.deepEqual(JSON.parse(String(row.paused_by_call_json)).sort(), heavy);
  assert.equal(row.updated_at, NOW);
  // The text pause.ts gives hook clients is the B7 sentence, and fleet.ts exports the same one.
  assert.equal(CALL_PAUSE_TEXT, "Align: paused while on a call. Wait for resume.");
  assert.equal(PAUSE_TS_TEXT, CALL_PAUSE_TEXT);
});

test("a call pause cannot be resumed by control(), align_control or align supervise control; only call off ends it", posixOnly, async () => {
  const base = fs.realpathSync(tmpDir("align-mc-fleet-"));
  const sup = path.join(base, "sup");
  const db = openDb(path.join(sup, "align.db"));
  sessionWith(db, "ses_call_a", "git fetch origin", {}, Date.now() - MIN);
  sessionWith(db, "ses_quiet", null, {}, Date.now() - MIN);
  const now = Date.now();
  callOn(db, sup, now, "human_cli");
  assert.equal(stateOf(db, "ses_call_a").pause_origin, "on_a_call");

  // The engine.
  assert.throws(() => control(db, sup, { session_id: "ses_call_a", action: "resume", reason: "synthetic" }, now, true), (err: unknown) => {
    assert.ok(err instanceof SteerError);
    assert.equal(err.code, "call_pause");
    assert.equal(err.message, CALL_PAUSE_RESUME_TEXT);
    assert.equal(err.message, "This session was paused for a call. The person ends the call with align fleet call off.");
    return true;
  });
  // MCP align_control.
  const mcp = await callTool({ db, home: sup, mcp_session_id: null, now }, "align_control", { session_id: "ses_call_a", action: "resume", reason: "synthetic" });
  assert.equal(mcp.isError, true);
  assert.deepEqual(JSON.parse(mcp.content[0].text), { error: "call_pause", message: CALL_PAUSE_RESUME_TEXT });
  // align supervise control, in process (stderr captured).
  // AI_AGENT marks the shell as an agent's, so the actor is agent_cli even when the tests run at a terminal.
  const env = { ...process.env, HOME: path.join(base, "home"), ALIGN_HOME: path.join(base, "home", ".align"), ALIGN_SUPERVISION_HOME: sup, AI_AGENT: "synthetic-agent" };
  const run = async (args: object): Promise<{ code: number; out: string; err: string }> => {
    const out: string[] = [];
    const err: string[] = [];
    const o = process.stdout.write.bind(process.stdout);
    const e = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((s: string | Uint8Array) => typeof s === "string" ? (out.push(s), true) : o(s)) as typeof process.stdout.write;
    process.stderr.write = ((s: string | Uint8Array) => (err.push(String(s)), true)) as typeof process.stderr.write;
    try {
      return { code: await supervise(["control", JSON.stringify(args)], env), out: out.join(""), err: err.join("") };
    } finally {
      process.stdout.write = o;
      process.stderr.write = e;
    }
  };
  const cli = await run({ session_id: "ses_call_a", action: "resume", reason: "synthetic" });
  assert.equal(cli.code, 1);
  assert.match(cli.err, /paused for a call/);
  assert.match(cli.err, /"error":"call_pause"/);
  assert.deepEqual(stateOf(db, "ses_call_a"), { status: "paused", pause_origin: "on_a_call", paused_by: "human_cli" }, "nothing changed");
  assert.equal(localPauseReason(sup, "ses_call_a"), CALL_PAUSE_TEXT);

  // A pause from the CLI without a terminal is labeled as an agent's; one over MCP as agent_mcp.
  const paused = await run({ session_id: "ses_quiet", action: "pause", reason: "synthetic hold" });
  assert.equal(paused.code, 0, paused.err);
  assert.deepEqual(stateOf(db, "ses_quiet"), { status: "paused", pause_origin: "manual", paused_by: "agent_cli" });
  assert.equal(latchJson(sup, "ses_quiet")!.origin, "manual");
  const resumed = await run({ session_id: "ses_quiet", action: "resume", reason: "synthetic" });
  assert.equal(resumed.code, 0, resumed.err);
  assert.deepEqual(stateOf(db, "ses_quiet"), { status: "active", pause_origin: null, paused_by: null });
  const viaMcp = await callTool({ db, home: sup, mcp_session_id: null, now }, "align_control", { session_id: "ses_quiet", action: "pause", reason: "synthetic" });
  assert.equal(viaMcp.isError, undefined, viaMcp.content[0].text);
  assert.deepEqual(stateOf(db, "ses_quiet"), { status: "paused", pause_origin: "manual", paused_by: "agent_mcp" });

  // Call off is the way out.
  const off = callOff(db, sup, now + MIN);
  assert.deepEqual(off.resumed, ["ses_call_a"]);
  assert.deepEqual(stateOf(db, "ses_call_a"), { status: "active", pause_origin: null, paused_by: null });
  assert.equal(localPauseReason(sup, "ses_call_a"), null);
  db.close();
});

test("a session joins the call, a hand pause made during the call survives call off, and the resumed sessions get CALL_DONE_TEXT", posixOnly, () => {
  const { db, home } = fleetFixture();
  callOn(db, home, NOW, "human_cli");
  // F starts network-heavy work during the call and is paused by Align (the hook path).
  assert.equal(joinCall(db, home, "ses_call_f", NOW + MIN), true);
  assert.deepEqual(stateOf(db, "ses_call_f"), { status: "paused", pause_origin: "on_a_call", paused_by: "auto_policy" });
  assert.equal(localPauseReason(home, "ses_call_f"), CALL_PAUSE_TEXT);
  assert.ok(readFleet(db).paused.includes("ses_call_f"));
  assert.equal(readFleet(db).since, NOW, "joining keeps the call's start");
  assert.equal(joinCall(db, home, "ses_call_f", NOW + MIN), false, "already paused");
  assert.equal(joinCall(db, home, "ses_unknown", NOW + MIN), false, "unknown session");

  // The person pauses D by hand while it is paused for the call.
  control(db, home, { session_id: "ses_call_d", action: "pause", reason: "person's own hold" }, NOW + 2 * MIN, true, { by: "human_cli" });
  assert.deepEqual(stateOf(db, "ses_call_d"), { status: "paused", pause_origin: "manual", paused_by: "human_cli" });
  assert.equal(latchJson(home, "ses_call_d")!.origin, "manual");
  // Pausing then resuming by hand does not lift a call pause before the call ends.
  assert.throws(() => control(db, home, { session_id: "ses_call_d", action: "resume" }, NOW + 2 * MIN), /paused for a call/);
  assert.equal(stateOf(db, "ses_call_d").status, "paused");

  const off = callOff(db, home, NOW + 10 * MIN);
  assert.deepEqual([...off.resumed].sort(), ["ses_call_a", "ses_call_b", "ses_call_c", "ses_call_f"]);
  assert.deepEqual(off.kept, ["ses_call_d"]);
  for (const id of off.resumed) {
    assert.deepEqual(stateOf(db, id), { status: "active", pause_origin: null, paused_by: null }, id);
    assert.equal(latchJson(home, id), null, id);
  }
  assert.deepEqual(stateOf(db, "ses_call_d"), { status: "paused", pause_origin: "manual", paused_by: "human_cli" });
  assert.match(localPauseReason(home, "ses_call_d") ?? "", /person's own hold/);
  assert.deepEqual(readFleet(db), { on_a_call: false, since: null, paused: [] });
  // One Align message per resumed session: next_turn, Align's own (origin NULL), the B7 text.
  const rows = callDoneRows(db);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.to_session_id), ["ses_call_a", "ses_call_b", "ses_call_c", "ses_call_f"]);
  for (const r of rows) {
    assert.equal(r.mode, "next_turn");
    assert.equal(r.origin, null);
  }
  assert.equal(CALL_DONE_TEXT, "Call finished; resume cleanly from your last step.");
  assert.deepEqual(off.messages.map((m) => m.session_id).sort(), [...off.resumed].sort());
  for (const m of off.messages) assert.match(m.message_id, /^m_[0-9a-f]{16}$/);
  // Once the call is over, the hand pause is an ordinary pause.
  control(db, home, { session_id: "ses_call_d", action: "resume" }, NOW + 11 * MIN);
  assert.equal(stateOf(db, "ses_call_d").status, "active");
  // A second call off finds nothing to do.
  assert.deepEqual(callOff(db, home, NOW + 12 * MIN), { resumed: [], kept: [], messages: [] });
});

test("callOn during a call pauses newcomers and keeps the start; a session paused before the call is left alone", posixOnly, () => {
  const { db, home } = fleetFixture();
  control(db, home, { session_id: "ses_call_b", action: "pause", reason: "earlier hold" }, NOW - 30_000, true, { by: "human_cli" });
  const first = callOn(db, home, NOW, "human_cli");
  assert.deepEqual([...first.paused].sort(), ["ses_call_a", "ses_call_c", "ses_call_d"]);
  assert.ok(!readFleet(db).paused.includes("ses_call_b"));
  assert.equal(stateOf(db, "ses_call_b").pause_origin, "manual", "the earlier pause keeps its origin");
  sessionWith(db, "ses_call_g", "docker pull example.test/synthetic:latest", {}, NOW + 30_000);
  const again = callOn(db, home, NOW + MIN, "human_ui");
  assert.deepEqual(again.paused, ["ses_call_g"]);
  assert.equal(again.since, NOW);
  assert.deepEqual(stateOf(db, "ses_call_g"), { status: "paused", pause_origin: "on_a_call", paused_by: "human_ui" });
  const off = callOff(db, home, NOW + 2 * MIN);
  assert.ok(!off.resumed.includes("ses_call_b"));
  assert.equal(stateOf(db, "ses_call_b").status, "paused", "a pause made before the call is not the call's to end");
});

test("pause-all then a person's own pause: resume-all ends only the pause-all pauses", posixOnly, () => {
  const { db, home } = tmpDb();
  for (const id of ["ses_all_1", "ses_all_2", "ses_all_3"]) sessionWith(db, id, "npm test");
  seedSession(db, { session_id: "ses_all_waiting", status: "waiting_for_input", last_active_at: NOW - MIN });
  seedSession(db, { session_id: "ses_all_idle_recent", status: "idle", last_active_at: NOW - 2 * 3_600_000 });
  seedSession(db, { session_id: "ses_all_idle_old", status: "idle", last_active_at: NOW - PAUSE_IDLE_WINDOW_MS - MIN });
  // A call pause and a breaker pause exist before pause-all.
  sessionWith(db, "ses_all_call", "git pull --rebase");
  sessionWith(db, "ses_all_breaker", "npm test");
  control(db, home, { session_id: "ses_all_breaker", action: "pause", reason: "synthetic budget" }, NOW - 10_000, true, { origin: "breaker", by: "auto_policy" });
  // ses_all_call is the only network-heavy session: the call pauses it alone.
  assert.deepEqual(callOn(db, home, NOW, "human_cli").paused, ["ses_all_call"]);

  const paused = pauseAll(db, home, NOW + MIN, "human_cli");
  assert.deepEqual([...paused].sort(), ["ses_all_1", "ses_all_2", "ses_all_3", "ses_all_idle_recent", "ses_all_waiting"]);
  for (const id of paused) {
    assert.deepEqual(stateOf(db, id), { status: "paused", pause_origin: "fleet_all", paused_by: "human_cli" }, id);
    assert.equal(latchJson(home, id)!.origin, "fleet_all", id);
    assert.match(localPauseReason(home, id) ?? "", /^Align: this session is paused locally/, "a fleet_all latch reads the default text");
  }
  assert.equal(stateOf(db, "ses_all_idle_old").status, "idle", "an idle session older than a day is left");
  assert.equal(stateOf(db, "ses_all_call").pause_origin, "on_a_call");
  assert.equal(stateOf(db, "ses_all_breaker").pause_origin, "breaker");

  // A session that starts after pause-all, paused by the person themselves.
  sessionWith(db, "ses_all_own", "npm test", {}, NOW + 2 * MIN);
  control(db, home, { session_id: "ses_all_own", action: "pause", reason: "my own hold" }, NOW + 3 * MIN, true, { by: "human_cli" });

  const r = resumeAll(db, home, NOW + 4 * MIN);
  assert.deepEqual([...r.resumed].sort(), [...paused].sort());
  for (const id of paused) assert.deepEqual(stateOf(db, id), { status: "active", pause_origin: null, paused_by: null }, id);
  assert.deepEqual(stateOf(db, "ses_all_own"), { status: "paused", pause_origin: "manual", paused_by: "human_cli" });
  assert.deepEqual(stateOf(db, "ses_all_call"), { status: "paused", pause_origin: "on_a_call", paused_by: "human_cli" });
  assert.deepEqual(stateOf(db, "ses_all_breaker"), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
  assert.equal(readFleet(db).on_a_call, true, "resume-all does not end a call");
  const bodies = db.prepare("SELECT to_session_id FROM mailbox_messages WHERE body = ? ORDER BY to_session_id").all(FLEET_RESUMED_TEXT) as { to_session_id: string }[];
  assert.deepEqual(bodies.map((b) => b.to_session_id), [...paused].sort());
  assert.deepEqual(r.messages.map((m) => m.session_id).sort(), [...paused].sort());
  assert.deepEqual(resumeAll(db, home, NOW + 5 * MIN), { resumed: [], messages: [] });
});

test("a pause-all pause is not lifted one session at a time: control(), align_control, align supervise control and a pause-then-resume are refused; resume-all ends it", posixOnly, async () => {
  const base = fs.realpathSync(tmpDir("align-mc-fleet-all-"));
  const sup = path.join(base, "sup");
  const db = openDb(path.join(sup, "align.db"));
  const now = Date.now();
  for (const id of ["ses_all_a", "ses_all_b"]) sessionWith(db, id, "npm test", {}, now - MIN);
  assert.deepEqual([...pauseAll(db, sup, now, "human_cli")].sort(), ["ses_all_a", "ses_all_b"]);
  const held = { status: "paused", pause_origin: "fleet_all", paused_by: "human_cli" };

  // The engine, with and without a local terminal.
  for (const local of [false, true]) {
    assert.throws(() => control(db, sup, { session_id: "ses_all_a", action: "resume", reason: "synthetic" }, now + 1, local), (err: unknown) => {
      assert.ok(err instanceof SteerError);
      assert.equal(err.code, "fleet_pause");
      assert.equal(err.message, FLEET_PAUSE_RESUME_TEXT);
      assert.equal(err.message, "This session was paused by pause-all. The person resumes every session with align fleet resume-all.");
      return true;
    });
  }
  // MCP align_control from an agent.
  const mcp = await callTool({ db, home: sup, mcp_session_id: null, now }, "align_control", { session_id: "ses_all_a", action: "resume", reason: "synthetic" });
  assert.equal(mcp.isError, true);
  assert.deepEqual(JSON.parse(mcp.content[0].text), { error: "fleet_pause", message: FLEET_PAUSE_RESUME_TEXT });
  // align supervise control from an agent's shell.
  const env = { ...process.env, HOME: path.join(base, "home"), ALIGN_HOME: path.join(base, "home", ".align"), ALIGN_SUPERVISION_HOME: sup, AI_AGENT: "synthetic-agent" };
  const err: string[] = [];
  const e = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((t: string | Uint8Array) => (err.push(String(t)), true)) as typeof process.stderr.write;
  let code: number;
  try {
    code = await supervise(["control", JSON.stringify({ session_id: "ses_all_a", action: "resume", reason: "synthetic" })], env);
  } finally {
    process.stderr.write = e;
  }
  assert.equal(code, 1);
  assert.match(err.join(""), /"error":"fleet_pause"/);
  // A pause then a resume keeps the pause-all origin, so it cannot lift it either.
  control(db, sup, { session_id: "ses_all_b", action: "pause", reason: "synthetic again" }, now + 2, false, { by: "agent_mcp" });
  assert.equal(stateOf(db, "ses_all_b").pause_origin, "fleet_all");
  assert.equal(latchJson(sup, "ses_all_b")!.origin, "fleet_all");
  assert.throws(() => control(db, sup, { session_id: "ses_all_b", action: "resume" }, now + 3), { message: FLEET_PAUSE_RESUME_TEXT });
  assert.deepEqual(stateOf(db, "ses_all_a"), held, "nothing changed");
  assert.equal(stateOf(db, "ses_all_b").status, "paused");
  assert.ok(fs.existsSync(latchFile(sup, "ses_all_a")), "the latch file stays");

  // resume-all is the way out.
  assert.deepEqual([...resumeAll(db, sup, now + MIN).resumed].sort(), ["ses_all_a", "ses_all_b"]);
  for (const id of ["ses_all_a", "ses_all_b"]) assert.deepEqual(stateOf(db, id), { status: "active", pause_origin: null, paused_by: null }, id);
  db.close();
});

/** The person's confirmation for `req`, decided at `now`, as confirmCli records it (fake port and verifier). */
async function confirmed(db: Db, req: RelaxRequest, now: number): Promise<string> {
  const proof = await fakeApprovalPort({ now: () => now }).confirm(req);
  assert.ok(!("refused" in proof));
  return recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), now);
}

test("call off and resume-all through applyRelaxAction need the person's fleet_resume confirmation; without one nothing resumes", posixOnly, async () => {
  const { db, home } = fleetFixture();
  const V = fakeVerifier();
  const by = (confirmation_id: string) => ({ confirmation_id, actor: "human_cli" as const, via: null });
  const off = { kind: "fleet_resume" as const, scope: "call_off" as const };
  // No call on: nothing to confirm.
  assert.throws(() => relaxRequestFor(db, off, NOW), /No call is on/);
  const heavy = callOn(db, home, NOW, "human_cli").paused;
  assert.equal(heavy.length, 4);

  // No confirmation, an unknown one, one for another change, and a forged one are all refused, and nothing resumes.
  const wrongKind = await confirmed(db, relaxRequestFor(db, { kind: "fleet_resume", scope: "resume_all" }, NOW + MIN), NOW + MIN);
  for (const id of ["", "hc_0000000000000000", wrongKind]) {
    const r = applyRelaxAction(db, home, V, off, by(id), NOW + MIN);
    assert.equal(r.ok, false, id);
  }
  const req = relaxRequestFor(db, off, NOW + MIN);
  assert.equal(req.statement, "End the call and resume the 4 sessions it paused?");
  const hc = await confirmed(db, req, NOW + MIN);
  const unverified = applyRelaxAction(db, home, fakeVerifier({ deviceId: null }), off, by(hc), NOW + MIN);
  assert.deepEqual(unverified, { ok: false, status: 403, error: "The approval did not verify for this change, so nothing changed." });
  assert.equal(readFleet(db).on_a_call, true);
  for (const id of heavy) assert.equal(stateOf(db, id).pause_origin, "on_a_call", id);
  assert.equal(db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(hc)!.bound_to, null, "a refusal binds nothing");

  // With it the call ends and every call pause resumes; the wake list names the CALL_DONE_TEXT messages.
  const ok = applyRelaxAction(db, home, V, off, by(hc), NOW + 2 * MIN);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(readFleet(db).on_a_call, false);
  for (const id of heavy) assert.equal(stateOf(db, id).status, "active", id);
  assert.equal(ok.ok && ok.wake_message_ids.length, 4);
  assert.equal(callDoneRows(db).length, 4);
  // The confirmation was spent on the call it ended.
  const bound = (id: string) => db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(id)!.bound_to;
  assert.equal(bound(hc), "fleet:call_off");
  // Single use, proven against the identical change: a call that starts again with the same start time asks for the
  // same signed `what`, still inside the fresh window, and the spent approval is refused as used.
  callOn(db, home, NOW, "human_cli");
  assert.equal(readFleet(db).since, NOW);
  assert.equal(relaxRequestFor(db, off, NOW + 2 * MIN + 1).what, req.what, "the same change as the spent approval");
  assert.deepEqual(applyRelaxAction(db, home, V, off, by(hc), NOW + 2 * MIN + 1), { ok: false, status: 409, error: "That approval was already used." });
  assert.equal(readFleet(db).on_a_call, true, "the call stays on");
  assert.equal(bound(hc), "fleet:call_off");
  // A second call later cannot reuse it either (its start time differs, so its `what` does).
  assert.equal(applyRelaxAction(db, home, V, off, by(await confirmed(db, relaxRequestFor(db, off, NOW + 3 * MIN), NOW + 3 * MIN)), NOW + 3 * MIN).ok, true);
  callOn(db, home, NOW + 3 * MIN, "human_cli");
  assert.equal(applyRelaxAction(db, home, V, off, by(hc), NOW + 3 * MIN).ok, false);

  // resume-all: the confirmation names the exact set of pause-all pauses; a set that changed since needs a new one.
  const all = pauseAll(db, home, NOW + 4 * MIN, "human_cli");
  assert.ok(all.length > 0);
  const resume = { kind: "fleet_resume" as const, scope: "resume_all" as const };
  const before = pausedAllSha256(db);
  const hcAll = await confirmed(db, relaxRequestFor(db, resume, NOW + 4 * MIN), NOW + 4 * MIN);
  seedSession(db, { session_id: "ses_call_late", last_active_at: NOW + 4 * MIN });
  pauseAll(db, home, NOW + 4 * MIN + 1, "human_cli");
  assert.notEqual(pausedAllSha256(db), before);
  assert.deepEqual(applyRelaxAction(db, home, V, resume, by(hcAll), NOW + 5 * MIN), {
    ok: false, status: 409, error: "The sessions this would resume changed since you approved. Approve again.",
  });
  assert.equal(stateOf(db, "ses_call_late").pause_origin, "fleet_all");
  const hcAll2 = await confirmed(db, relaxRequestFor(db, resume, NOW + 5 * MIN), NOW + 5 * MIN);
  const resumed = applyRelaxAction(db, home, V, resume, by(hcAll2), NOW + 5 * MIN);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(stateOf(db, "ses_call_late").status, "active");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE pause_origin = 'fleet_all'").get()!.n, 0);
  assert.equal(readFleet(db).on_a_call, true, "resume-all never ends the call");
  // Single use for resume-all too: pause-all again on the same sessions inside the fresh window gives the same signed
  // set, and the spent approval does not resume them a second time.
  const again = pauseAll(db, home, NOW + 5 * MIN + 1, "human_cli");
  assert.ok(again.length > 0);
  assert.equal(relaxRequestFor(db, resume, NOW + 5 * MIN + 2).what, db.prepare("SELECT what FROM human_confirmations WHERE confirmation_id = ?").get(hcAll2)!.what);
  assert.deepEqual(applyRelaxAction(db, home, V, resume, by(hcAll2), NOW + 5 * MIN + 2), { ok: false, status: 409, error: "That approval was already used." });
  for (const id of again) assert.equal(stateOf(db, id).pause_origin, "fleet_all", id);
});

test("a fleet_resume approval older than RELAX_FRESH_MS ends no call and resumes nothing, for call off and resume-all (R1-41)", posixOnly, async () => {
  const { db, home } = fleetFixture();
  const V = fakeVerifier();
  const by = (confirmation_id: string) => ({ confirmation_id, actor: "human_cli" as const, via: null });
  const off = { kind: "fleet_resume" as const, scope: "call_off" as const };
  const heavy = callOn(db, home, NOW, "human_cli").paused;
  assert.ok(heavy.length > 0);
  const hc = await confirmed(db, relaxRequestFor(db, off, NOW + MIN), NOW + MIN);
  const TOO_OLD = { ok: false, status: 409, error: "That approval is too old to use. Approve again." };
  assert.deepEqual(applyRelaxAction(db, home, V, off, by(hc), NOW + MIN + RELAX_FRESH_MS + 1), TOO_OLD);
  assert.equal(readFleet(db).on_a_call, true, "the call stays on");
  for (const id of heavy) assert.equal(stateOf(db, id).pause_origin, "on_a_call", id);
  assert.equal(db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(hc)!.bound_to, null, "the old approval is not spent");
  // At the edge of the window it still works.
  assert.equal(applyRelaxAction(db, home, V, off, by(hc), NOW + MIN + RELAX_FRESH_MS).ok, true);

  const all = pauseAll(db, home, NOW + 10 * MIN, "human_cli");
  assert.ok(all.length > 0);
  const resume = { kind: "fleet_resume" as const, scope: "resume_all" as const };
  const hcAll = await confirmed(db, relaxRequestFor(db, resume, NOW + 10 * MIN), NOW + 10 * MIN);
  assert.deepEqual(applyRelaxAction(db, home, V, resume, by(hcAll), NOW + 10 * MIN + RELAX_FRESH_MS + 1), TOO_OLD);
  for (const id of all) assert.equal(stateOf(db, id).pause_origin, "fleet_all", id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE pause_origin = 'fleet_all'").get()!.n, all.length, "nothing resumed");
});

test("the call-off statement counts the sessions call off resumes: a session paused again by hand during the call is not counted", posixOnly, async () => {
  const { db, home } = fleetFixture();
  const V = fakeVerifier();
  const off = { kind: "fleet_resume" as const, scope: "call_off" as const };
  assert.equal(callOn(db, home, NOW, "human_cli").paused.length, 4);
  // The person pauses D by hand during the call: D stays in the call's list, but call off keeps it paused.
  control(db, home, { session_id: "ses_call_d", action: "pause", reason: "person's own hold" }, NOW + MIN, true, { by: "human_cli" });
  assert.equal(readFleet(db).paused.length, 4, "D is still in the call's list");
  const ids = callResumeIds(db);
  assert.deepEqual([...ids.resume].sort(), ["ses_call_a", "ses_call_b", "ses_call_c"]);
  assert.deepEqual(ids.keep, ["ses_call_d"]);
  const req = relaxRequestFor(db, off, NOW + 2 * MIN);
  assert.equal(req.statement, "End the call and resume the 3 sessions it paused?");
  const hc = await confirmed(db, req, NOW + 2 * MIN);
  const r = applyRelaxAction(db, home, V, off, { confirmation_id: hc, actor: "human_cli", via: null }, NOW + 2 * MIN);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ok && r.summary, "Call ended; resumed 3 sessions, 1 kept paused.");
  assert.equal(r.ok && r.wake_message_ids.length, 3, "the statement's count is the number resumed");
  assert.deepEqual(stateOf(db, "ses_call_d"), { status: "paused", pause_origin: "manual", paused_by: "human_cli" });
  db.close();
});

test("pauseMission pauses the live sessions of one mission with an ordinary pause", posixOnly, () => {
  const { db, home } = tmpDb();
  const mission = "ms_00000000000000aa";
  sessionWith(db, "ses_m_1", "npm test", { mission_id: mission });
  sessionWith(db, "ses_m_2", "npm test", { mission_id: mission, status: "idle" });
  sessionWith(db, "ses_m_other", "npm test", { mission_id: "ms_00000000000000bb" });
  const ids = pauseMission(db, home, mission, NOW, "human_ui");
  assert.deepEqual([...ids].sort(), ["ses_m_1", "ses_m_2"]);
  for (const id of ids) assert.deepEqual(stateOf(db, id), { status: "paused", pause_origin: "manual", paused_by: "human_ui" });
  assert.equal(stateOf(db, "ses_m_other").status, "active");
  assert.deepEqual(pauseMission(db, home, "", NOW, "human_ui"), []);
  // An ordinary pause resumes with control().
  control(db, home, { session_id: "ses_m_1", action: "resume" }, NOW + MIN);
  assert.equal(stateOf(db, "ses_m_1").status, "active");
});

test("pauseMission leaves a session alone that a pause does not stop, and is told what the session is", posixOnly, () => {
  const { db, home } = tmpDb();
  const mission = "ms_00000000000000aa";
  seedSession(db, { session_id: "ses_hooked", mission_id: mission, last_active_at: NOW });
  seedSession(db, { session_id: "ses_log", mission_id: mission, harness: "codex", capture_tier: "watcher", last_active_at: NOW - MIN });
  const asked: unknown[] = [];
  const paused = pauseMission(db, home, mission, NOW, "agent_cli", "synthetic", (s) => {
    asked.push({ ...s });
    return s.capture_tier !== "watcher";
  });
  assert.deepEqual(asked, [{ session_id: "ses_hooked", harness: "claude-code", capture_tier: "native" }, { session_id: "ses_log", harness: "codex", capture_tier: "watcher" }]);
  assert.deepEqual(paused, ["ses_hooked"]);
  assert.equal(stateOf(db, "ses_log").status, "active");
  assert.equal(latchJson(home, "ses_log"), null, "and no hook would ever find a pause file for it");
});

test("Resume knows which turns had ended: those sessions wait at their prompt, and one that had finished before the pause is not told to go on", posixOnly, () => {
  for (const [name, stop, go] of [
    ["a mission", (db: Db, home: string) => pauseMission(db, home, "ms_00000000000000aa", NOW, "agent_cli"), (db: Db, home: string) => resumeMission(db, home, "ms_00000000000000aa", NOW + 5 * MIN)],
    ["every session", (db: Db, home: string) => pauseAll(db, home, NOW, "human_cli"), (db: Db, home: string) => resumeAll(db, home, NOW + 5 * MIN)],
  ] as const) {
    const { db, home } = tmpDb();
    for (const id of ["ses_finished", "ses_ends", "ses_works", "ses_in_call"]) seedSession(db, { session_id: id, mission_id: "ms_00000000000000aa", last_active_at: NOW - 40 * MIN });
    markIdle(db, "ses_finished", NOW - 2 * MIN);
    // Housekeeping marked it idle after 30 quiet minutes; its call is still running.
    const call = seedEvent(db, { session_id: "ses_in_call", ts: NOW - 40 * MIN, status: "started", exit_code: null });
    db.prepare("INSERT INTO open_calls (session_id, call_id, event_id, ts) VALUES ('ses_in_call', 'toolu_synthetic', ?, ?)").run(call, NOW - 40 * MIN);
    db.prepare("UPDATE sessions SET status = 'idle', idle_since = ? WHERE session_id = 'ses_in_call'").run(NOW - 5 * MIN);

    assert.equal(stop(db, home).length, 4, name);
    // The next tool call of ses_ends is refused, and the agent ends its turn.
    markIdle(db, "ses_ends", NOW + MIN);
    assert.equal(stateOf(db, "ses_ends").status, "paused", "the end of a turn ends no pause");
    const r = go(db, home);
    assert.deepEqual([...r.resumed].sort(), ["ses_ends", "ses_finished", "ses_in_call", "ses_works"], name);
    if ("waiting" in r) assert.deepEqual([...r.waiting].sort(), ["ses_ends", "ses_finished"]);
    const told = db.prepare("SELECT to_session_id FROM mailbox_messages WHERE body = ? ORDER BY to_session_id").all(FLEET_RESUMED_TEXT) as { to_session_id: string }[];
    assert.deepEqual(told.map((m) => m.to_session_id), ["ses_ends", "ses_in_call", "ses_works"], name);
    db.close();
  }
});

test("a prompt typed into a paused session is refused and starts no turn: after Resume the session still waits, and a question it asked stays open", posixOnly, () => {
  for (const observeOnly of [true, false]) {
    const { db, home } = tmpDb();
    for (const id of ["ses_finished", "ses_ends"]) seedSession(db, { session_id: id, mission_id: "ms_00000000000000aa", last_active_at: NOW - 5 * MIN });
    markIdle(db, "ses_finished", NOW - 2 * MIN);
    openEscalation(db, { session_id: "ses_finished", harness: "claude-code", workstream_id: "synthetic@main", kind: "clarification", question: "Synthetic question?" }, NOW - 2 * MIN);
    pauseMission(db, home, "ms_00000000000000aa", NOW, "agent_cli");
    markIdle(db, "ses_ends", NOW + MIN);
    const prompt = (id: string, at: number) =>
      handleHook(db, null, parseHookInput("claude", "UserPromptSubmit", { session_id: id, cwd: "/synthetic/repo", prompt: "Synthetic: go on" }, new Map())!, at, observeOnly);
    for (const id of ["ses_finished", "ses_ends"]) prompt(id, NOW + 2 * MIN);
    const asked = () => (db.prepare("SELECT status FROM escalations").get() as { status: string }).status;
    assert.equal(asked(), "open");
    const r = resumeMission(db, home, "ms_00000000000000aa", NOW + 5 * MIN);
    assert.deepEqual([...r.waiting].sort(), ["ses_ends", "ses_finished"], `observeOnly ${observeOnly}`);
    assert.deepEqual(r.messages.map((m) => m.session_id), ["ses_ends"], "one that had finished before the pause is not told to go on");
    prompt("ses_finished", NOW + 6 * MIN);
    const { works } = db.prepare("SELECT last_active_at > idle_since AS works FROM sessions WHERE session_id = 'ses_finished'").get() as { works: number };
    assert.deepEqual([asked(), works], ["dismissed", 1], "the next prompt does start one");
    db.close();
  }
});

test("control() without options keeps today's behavior: a manual pause with no actor, cleared on resume", posixOnly, () => {
  const { db, home } = tmpDb();
  seedSession(db, { session_id: "ses_plain" });
  const p = control(db, home, { session_id: "ses_plain", action: "pause", reason: "synthetic" }, NOW, true);
  assert.deepEqual(p, { session_id: "ses_plain", action: "pause", paused: true, reason: "synthetic" });
  assert.deepEqual(stateOf(db, "ses_plain"), { status: "paused", pause_origin: "manual", paused_by: null });
  assert.equal(latchJson(home, "ses_plain")!.origin, "manual");
  const r = control(db, home, { session_id: "ses_plain", action: "resume" }, NOW + 1);
  assert.equal(r.paused, false);
  assert.deepEqual(stateOf(db, "ses_plain"), { status: "active", pause_origin: null, paused_by: null });
  assert.throws(() => control(db, home, { session_id: "ses_plain", action: "pause" }, NOW, false, { origin: "everything" as never }), /invalid pause origin/);
  assert.throws(() => control(db, home, { session_id: "ses_plain", action: "pause" }, NOW, false, { by: "someone" as never }), /invalid actor/);
  assert.equal(stateOf(db, "ses_plain").status, "active", "a refused option changes nothing");
});

test("a latches folder that is not private stops callOn before any session or file changes", posixOnly, () => {
  const { db, home } = fleetFixture();
  const dir = path.dirname(latchFile(home, "ses_call_a"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o755);
  assert.throws(() => callOn(db, home, NOW, "human_cli"), /Pause directory must be private/);
  for (const id of ["ses_call_a", "ses_call_b", "ses_call_c", "ses_call_d"]) {
    assert.equal(stateOf(db, id).status, "active", id);
    assert.equal(fs.existsSync(latchFile(home, id)), false, id);
  }
  assert.equal(readFleet(db).on_a_call, false);
});

test("a win32 latch file written 0666 is honored; the same file is refused on POSIX", posixOnly, () => {
  const home = tmpDir("align-mc-fleet-win-");
  const write = (id: string, body: Record<string, unknown>) => {
    const f = pauseFile(home, id);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(body));
    fs.chmodSync(f, 0o666);
  };
  write("ses_win_call", { session_id: "ses_win_call", reason: "on a call", origin: "on_a_call", local_supervision: true });
  write("ses_win_plain", { session_id: "ses_win_plain", reason: "synthetic hold", origin: "manual", local_supervision: true });
  write("ses_win_old", { session_id: "ses_win_old", reason: "written before origins", local_supervision: true });
  assert.equal(localPauseReason(home, "ses_win_call", "win32"), CALL_PAUSE_TEXT);
  assert.equal(localPauseReason(home, "ses_win_plain", "win32"), "Align: this session is paused locally (synthetic hold). The person can resume it from Mission Control (`align open`).");
  assert.equal(localPauseReason(home, "ses_win_old", "win32"), "Align: this session is paused locally (written before origins). The person can resume it from Mission Control (`align open`).");
  for (const id of ["ses_win_call", "ses_win_plain", "ses_win_old"]) {
    assert.equal(localPauseReason(home, id, "darwin"), null, `${id}: 0666 is not private on POSIX`);
    assert.equal(localPauseReason(home, id, "linux"), null, id);
  }
  // A file of another session's name, or past the size cap, is never honored.
  write("ses_win_other", { session_id: "someone-else", origin: "on_a_call", local_supervision: true });
  assert.equal(localPauseReason(home, "ses_win_other", "win32"), null);
  write("ses_win_big", { session_id: "ses_win_big", origin: "on_a_call", local_supervision: true, pad: "x".repeat(9000) });
  assert.equal(localPauseReason(home, "ses_win_big", "win32"), null);
});

test("readFleet reads a missing or broken call list as empty", () => {
  const { db } = tmpDb();
  assert.deepEqual(readFleet(db), { on_a_call: false, since: null, paused: [] });
  db.prepare("UPDATE fleet_state SET on_a_call = 1, on_a_call_since = ?, paused_by_call_json = ? WHERE id = 1").run(NOW, "{not json");
  assert.deepEqual(readFleet(db), { on_a_call: true, since: NOW, paused: [] });
  db.prepare("UPDATE fleet_state SET paused_by_call_json = ? WHERE id = 1").run(JSON.stringify(["a", 3, "a", "", "b"]));
  assert.deepEqual(readFleet(db).paused, ["a", "b"]);
});

test("isNetworkHeavyCommand: pushes, fetches, installs, downloads and remote shells, also behind wrappers", () => {
  const heavy = [
    "git fetch origin", "git -C /synthetic/repo push origin main", "git pull --rebase", "git clone https://example.test/synthetic.git",
    "git lfs pull", "npm install", "npm i", "npm ci", "npm --prefix app install", "pnpm add synthetic-lib", "yarn", "yarn add synthetic-lib",
    "bun install", "npm publish", "pip install synthetic-package", "pip3 install -r requirements.txt", "python3 -m pip install synthetic-package",
    "uv sync", "uv add synthetic-lib", "uv pip install synthetic-package", "poetry install", "docker pull example.test/img:1", "docker build .",
    "docker buildx build .", "podman push example.test/img:1", "curl https://example.test", "wget https://example.test/file", "gcloud compute ssh vm-1",
    "gsutil cp gs://synthetic-bucket/x .", "aws s3 cp s3://synthetic-bucket/x .", "ssh dev.example.test", "scp a dev.example.test:/tmp",
    "rsync -a ./ dev.example.test:/srv", "huggingface-cli download synthetic/model", "cd /synthetic/repo && npm install",
    "sleep 1 & npm install", "while true; do git fetch; sleep 5; done", "bash -c \"git fetch origin\"", "timeout 60 git push origin main",
    "script -q /dev/null npm install", "FOO=1 sudo -E curl https://example.test", "/usr/bin/curl -s https://example.test",
  ];
  for (const cmd of heavy) assert.equal(isNetworkHeavyCommand(cmd), true, cmd);
  const light = [
    "npm test", "npm run build", "git status", "git commit -m \"curl and wget\"", "echo curl https://example.test", "pip list", "docker ps",
    "aws ec2 describe-instances", "ls -la", "pnpm run add", "uv run pytest", "poetry run pytest", "cat ssh_notes.txt", "", "   ",
  ];
  for (const cmd of light) assert.equal(isNetworkHeavyCommand(cmd), false, cmd);
  assert.equal(isNetworkHeavyCommand(null), false);
  assert.equal(isNetworkHeavyCommand("x".repeat(200_000)), false, "a huge line is read up to the cap and does not throw");
});

test("isNetworkHeavyCommand on Windows: backslash paths, quoted paths with spaces, the & call operator, and .exe, .cmd, .bat and .ps1 programs", () => {
  const heavy = [
    "C:\\Python312\\Scripts\\pip.exe install torch", "C:/Python312/Scripts/pip.exe install torch", "npm.cmd install", "pnpm.cmd install", "yarn.cmd",
    "yarn.bat add synthetic-lib", "pip.ps1 install synthetic-package", "\"C:\\Program Files\\Docker\\docker.exe\" pull ubuntu",
    "& \"C:\\Program Files\\Docker\\docker.exe\" pull ubuntu", "C:\\Windows\\System32\\curl.exe https://example.test", "CURL.EXE https://example.test",
    "\"C:\\Program Files\\Git\\cmd\\git.exe\" push origin main", "git.bat push", "C:\\tools\\GIT.EXE fetch origin",
  ];
  for (const cmd of heavy) assert.equal(isNetworkHeavyCommand(cmd), true, cmd);
  assert.equal(isNetworkHeavyCall([{ kind: "shell", target: "C:\\Python312\\Scripts\\pip.exe install torch" }]), true);
  const light = ["npm.cmd test", "\"C:\\Program Files\\Docker\\docker.exe\" ps", "C:\\tools\\pip.exe list", "C:\\tools\\curl-notes.txt.cmd x", "git.exe status"];
  for (const cmd of light) assert.equal(isNetworkHeavyCommand(cmd), false, cmd);
});

test("isNetworkHeavyCall: shell items, browser MCP calls, and pushes or deploys the outbound reader found", () => {
  assert.equal(isNetworkHeavyCall([{ kind: "shell", target: "npm install" }]), true);
  assert.equal(isNetworkHeavyCall([{ kind: "git", target: "git push origin main" }]), true);
  assert.equal(isNetworkHeavyCall([{ kind: "shell", target: "npm test" }, { kind: "file_edit", target: "/synthetic/repo/a.ts" }]), false);
  assert.equal(isNetworkHeavyCall([{ kind: "mcp", target: "chrome-devtools/navigate_page" }]), true);
  assert.equal(isNetworkHeavyCall([{ kind: "mcp", target: "playwright/browser_click" }]), true);
  assert.equal(isNetworkHeavyCall([{ kind: "mcp", target: "synthetic-notes/read_note" }]), false);
  assert.equal(isBrowserMcp("claude-in-chrome/navigate"), true);
  assert.equal(isBrowserMcp("puppeteer"), true);
  assert.equal(isBrowserMcp("gmail/send_message"), false);
  const call = (over: Partial<OutboundCall>): OutboundCall => ({
    class: "send", channel: "email", operation: "send_email", source: "mcp", server: "gmail", tool: "send_message", recipient_or_target: "person@example.test",
    subject_or_summary: null, texts: [], args: {}, payload_sha256: "0".repeat(64), confidence: "high", force: false, remote: null, branch: null, ...over,
  });
  assert.equal(isNetworkHeavyCall([], [call({})]), false, "an email send is a small API call");
  assert.equal(isNetworkHeavyCall([], [call({ class: "public_push", channel: "deploy", operation: "deploy", source: "shell" })]), true);
  assert.equal(isNetworkHeavyCall([], [call({ channel: "cloud_vm", operation: "vm_create", source: "shell" })]), true);
  assert.equal(isNetworkHeavyCall([], [call({ channel: "form", operation: "form_submit", source: "web" })]), true);
  assert.equal(isNetworkHeavyCall([], [call({ channel: "other", operation: "wrapped_command", source: "shell" })]), false, "an unread command is not judged heavy");
});

test("networkHeavySessions reads only active sessions, only the last 5 minutes, and at most 200 rows in all", () => {
  const { db } = tmpDb();
  sessionWith(db, "ses_scan_idle", "npm install", { status: "idle" });
  sessionWith(db, "ses_scan_old", null);
  seedEvent(db, { session_id: "ses_scan_old", ts: NOW - NETWORK_WINDOW_MS - 1, kind: "shell", target: "npm install", cmd_prefix: null, is_test: 0, is_verify: 0 });
  sessionWith(db, "ses_scan_denied", null);
  seedEvent(db, { session_id: "ses_scan_denied", ts: NOW - MIN, kind: "shell", target: "curl https://example.test", status: "denied", cmd_prefix: null, is_test: 0, is_verify: 0 });
  sessionWith(db, "ses_scan_browser", null);
  seedEvent(db, { session_id: "ses_scan_browser", ts: NOW - MIN, kind: "mcp", tool_name: "mcp__playwright__browser_navigate", target: "playwright/browser_navigate", cmd_prefix: null, is_test: 0, is_verify: 0 });
  // A busy session with 300 light commands after its heavy one: its share of the 200-row budget misses the heavy row.
  sessionWith(db, "ses_scan_busy", "git fetch origin", {}, NOW - 4 * MIN);
  for (let i = 0; i < 300; i++) seedEvent(db, { session_id: "ses_scan_busy", ts: NOW - 3 * MIN + i, kind: "shell", target: "npm test", cmd_prefix: null, is_test: 1, is_verify: 1 });
  assert.deepEqual(networkHeavySessions(db, NOW), ["ses_scan_browser"]);
  // With fewer sessions sharing the budget, the same heavy row is within reach.
  db.prepare("UPDATE sessions SET status = 'idle' WHERE session_id IN ('ses_scan_old', 'ses_scan_denied', 'ses_scan_browser')").run();
  db.prepare("DELETE FROM exec_events WHERE session_id = 'ses_scan_busy' AND target = 'npm test' AND event_id IN (SELECT event_id FROM exec_events WHERE session_id = 'ses_scan_busy' AND target = 'npm test' ORDER BY ts DESC LIMIT 150)").run();
  assert.deepEqual(networkHeavySessions(db, NOW), ["ses_scan_busy"]);
});

// ---- Through handleHook (PLAN PR 3 task 13): the mission guard's call step and the DB latch text --------------------

function hookBash(session_id: string, command: string, call = "call_synthetic_fleet"): HookInput {
  return parseHookInput("claude", "PreToolUse", { session_id, cwd: "/synthetic/relay-refactor", tool_name: "Bash", tool_input: { command }, tool_use_id: call }, new Map())!;
}

const reasonOf = (out: { exit_code: number; stdout: string }): string | null =>
  out.exit_code === 2 ? (JSON.parse(out.stdout).hookSpecificOutput?.permissionDecisionReason ?? null) : null;

test("handleHook during a call: a late joiner's git push is denied with the call text and joins the call's list; its next call reads the same text", posixOnly, () => {
  const { db, home } = tmpDb();
  sessionWith(db, "ses_synthetic_early", "git push origin feature-x");
  callOn(db, home, NOW, "human_cli");
  assert.deepEqual(readFleet(db).paused, ["ses_synthetic_early"]);

  // A session that starts after the call began runs local work freely, then tries a push.
  let out = handleHook(db, home, hookBash("ses_synthetic_late", "npm test", "call_synthetic_local"), NOW + MIN, true, null, false, true, true);
  assert.equal(out.exit_code, 0, out.stderr);
  out = handleHook(db, home, hookBash("ses_synthetic_late", "git push origin feature-x", "call_synthetic_push"), NOW + 2 * MIN, true, null, false, true, true);
  assert.equal(reasonOf(out), CALL_PAUSE_TEXT);
  assert.deepEqual(stateOf(db, "ses_synthetic_late"), { status: "paused", pause_origin: "on_a_call", paused_by: "auto_policy" });
  assert.deepEqual(readFleet(db).paused, ["ses_synthetic_early", "ses_synthetic_late"]);
  const recorded = db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = ? ORDER BY event_id").all("ses_synthetic_late").map((r) => ({ ...r }));
  assert.deepEqual(recorded.at(-1), { status: "denied", error_summary: "on a call" });
  // The guard rewrote the lock mirror with the call on, so the hook clients deny network-heavy work offline too.
  const mirror = JSON.parse(fs.readFileSync(path.join(home, "mission-locks.json"), "utf8")) as { call: { on_a_call: boolean; since: number } };
  assert.deepEqual(mirror.call, { on_a_call: true, since: NOW });
  assert.equal(localPauseReason(home, "ses_synthetic_late"), CALL_PAUSE_TEXT);

  // The session is now paused for the call. The private-socket align-d leaves the pause to the client's latch file
  // (read above); a daemon that applies the DB latch itself (not observe-only) answers with the call text too, not the
  // supervisor's generic pause text.
  out = handleHook(db, home, hookBash("ses_synthetic_late", "npm test", "call_synthetic_after"), NOW + 3 * MIN, false, null, false, true, true);
  assert.equal(reasonOf(out), CALL_PAUSE_TEXT);
  assert.equal(reasonOf(handleHook(db, home, hookBash("ses_synthetic_early", "ls", "call_synthetic_early"), NOW + 3 * MIN, false, null, false, true, true)), CALL_PAUSE_TEXT);
  // A hand pause keeps the supervisor's wording.
  sessionWith(db, "ses_synthetic_hand", null);
  control(db, home, { session_id: "ses_synthetic_hand", action: "pause", reason: "synthetic hold" }, NOW + 3 * MIN, true, { by: "human_cli" });
  assert.match(reasonOf(handleHook(db, home, hookBash("ses_synthetic_hand", "ls", "call_synthetic_hand"), NOW + 3 * MIN, false, null, false, true, true)) ?? "", /^Align: this session is paused by the supervisor/);
});

// Mission Control's /ui surface (PLAN PR 6 tasks 6 and 7). This file holds the confirmation unit (ui/confirm.ts): the
// confirmation mode of each platform, the port align-d asks, and the command a person runs in their terminal; and the
// routes of ui/routes.ts over align-d's private socket (a real align-d on a Unix socket under /tmp/align-mc-*), with
// the Windows answers through the same handler on a fake context. No approval window opens and no real key is read:
// the Touch ID key is the P-256 software double of v3-support/software-helper.ts in a temporary supervision home, and
// the Slack settings are the synthetic ones of mc-support/fake-slack.ts. Every align-d here gets its confirmation port
// from the test, so none could reach the real Touch ID helper. Every mission, session, boundary, watch, path and token
// in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { daemon, request, tmpDb } from "./helpers.ts";
import { MC_T0, fakeApprovalPort, fakeClock, fakeVerifier, seedEvent } from "./mc-support/fixtures.ts";
import { HANDOFF_HEADER } from "../../src/supervision/engine/handoff.ts";
import { markIdle } from "../../src/supervision/engine/ingest.ts";
import { slackConfig } from "./mc-support/fake-slack.ts";
import { fakeConfirm, fakeRun, seedEscalation, seedMission, seedNotification, seedPausedSession, seedPendingSend, seedSession } from "./mc-support/ui-fixtures.ts";
import { startDaemon, type DaemonContext, type DaemonOptions } from "../../src/supervision/daemon.ts";
import { AGENT_CALL_TITLE, callHoldsAlerts, callOn, FLEET_RESUMED_TEXT, FLEET_WIN32_TEXT, readFleet, UI_CALL_BODY, UI_CALL_TITLE } from "../../src/supervision/engine/fleet.ts";
import { AGENT_MODE_ROWS_MAX, AGENT_MODE_TTL_DEFAULT_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import { readLockMirror } from "../../src/supervision/mission-lock.ts";
import { pauseFile } from "../../src/supervision/pause.ts";
import { permsFor } from "../../src/supervision/platform/perms.ts";
import { approvedSteerText } from "../../src/supervision/remote/remote-text.ts";
import {
  createUiRuntime, handleUi, stopUi, UI_BODY_MAX, UI_CALL_NOT_HELD_TEXT, UI_COOLDOWN_MS, UI_COOLDOWN_TEXT, UI_STOPPED_TEXT, UI_TIGHTEN_ACTOR,
  type UiRuntime,
} from "../../src/supervision/ui/routes.ts";
import type { UiConfirmPort } from "../../src/supervision/ui/confirm.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";
import {
  HELPER_OUTDATED_TEXT, OVERRIDE_LABELS, recordConfirmation, relaxWhat, v3ApprovalPort, v3ProofVerifier, WINDOWS_RELAX_TEXT,
  type ApprovalPort, type ConfirmRefusal, type ModeDraft, type RelaxRequest,
} from "../../src/supervision/engine/confirm.ts";
import { LOCK_OWN, lockOwnCommand } from "../../src/supervision/engine/own-args.ts";
import { writeSlackConfig } from "../../src/supervision/remote/config.ts";
import { toolsFor } from "../../src/supervision/mcp/server.ts";
import {
  confirmModeFor, confirmModeText, daemonConfirmPort, MODE_CACHE_MS, remoteApprovalsConfigured, terminalCommand, touchIdEnrolled, UI_CONFIRM_BUSY_TEXT,
  UI_MAC_TERMINAL_TEXT, UI_NO_KEY_CONFIRM_TEXT, UI_TERMINAL_TEXT, UI_TOUCH_ID_TEXT, UI_WINDOWS_CONFIRM_TEXT,
} from "../../src/supervision/ui/confirm.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const MISSION = "ms_0000aaaa0000bbbb";
const ACTION = "ea_00aa00bb00cc";
const WATCH = "wt_00000000000000ab";

function passRequest(until = MC_T0 + 24 * HOUR, mission_id = MISSION): RelaxRequest {
  return { kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id, until }), statement: "Let agents work on relay-refactor without asking for 24 hours?" };
}

function homeWithLedger(): { home: string; env: NodeJS.ProcessEnv; close(): void } {
  const { db, home } = tmpDb();
  return { home, env: { HOME: path.dirname(home), ALIGN_HOME: home }, close: () => db.close() };
}

/** Set up an approval key in <home>/approvals the way a Mac does (the software double stands in for Touch ID). */
async function enrollTouchId(home: string, env: NodeJS.ProcessEnv, o: { assurance?: "software-key" } = {}): Promise<{ port: ApprovalPort; helper: ReturnType<typeof softwareHelper>; clock: ReturnType<typeof fakeClock> }> {
  const clock = fakeClock();
  const helper = softwareHelper(clock.now, o);
  const port = v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin", io: { err: () => {} } });
  const first = await port.confirm(passRequest());
  assert.ok(!("refused" in first), `setup refused: ${JSON.stringify(first)}`);
  return { port, helper, clock };
}

const ctxOf = (home: string) => ({ layout: { home } }) as Parameters<typeof daemonConfirmPort>[0];

// ---- Confirmation modes ---------------------------------------------------------------------------------------------

test("confirmation mode per platform: touch_id with a Touch ID key, terminal on Linux and on a Mac without one, remote_only on Windows with Slack, else none", async () => {
  const h = homeWithLedger();
  try {
    assert.equal(touchIdEnrolled(h.home), false, "no approvals folder yet");
    assert.equal(confirmModeFor(h.home, "darwin"), "terminal");
    assert.equal(confirmModeFor(h.home, "linux"), "terminal");
    assert.equal(confirmModeFor(h.home, "win32"), "none");
    assert.equal(confirmModeFor(h.home, "freebsd"), "none");
    assert.equal(confirmModeFor(h.home, "aix"), "none");
    assert.equal(fs.existsSync(path.join(h.home, "approvals")), false, "reading the mode creates nothing");

    await enrollTouchId(h.home, h.env);
    assert.equal(touchIdEnrolled(h.home), true);
    assert.equal(confirmModeFor(h.home, "darwin"), "touch_id");
    assert.equal(confirmModeFor(h.home, "linux"), "terminal", "Linux has no Touch ID whatever the store says");
    assert.equal(confirmModeFor(h.home, "win32"), "none", "Windows has no approval key (D21)");
  } finally {
    h.close();
  }
});

test("confirmation mode: a software approval key on a Mac is the terminal mode", async () => {
  const h = homeWithLedger();
  try {
    await enrollTouchId(h.home, h.env, { assurance: "software-key" });
    assert.equal(touchIdEnrolled(h.home), false);
    assert.equal(confirmModeFor(h.home, "darwin"), "terminal");
  } finally {
    h.close();
  }
});

test("confirmation mode on Windows: remote_only only with turned-on Slack settings that name an approver", () => {
  const h = homeWithLedger();
  try {
    assert.equal(remoteApprovalsConfigured(h.home, "win32"), false);
    writeSlackConfig(h.home, slackConfig());
    assert.equal(remoteApprovalsConfigured(h.home, "win32"), true);
    assert.equal(confirmModeFor(h.home, "win32"), "remote_only");
    writeSlackConfig(h.home, slackConfig({ enabled: false }));
    assert.equal(confirmModeFor(h.home, "win32"), "none", "Slack turned off");
    writeSlackConfig(h.home, slackConfig({ allowed_user_ids: [] }));
    assert.equal(confirmModeFor(h.home, "win32"), "none", "alerts only: nobody can approve from Slack");
    writeSlackConfig(h.home, slackConfig());
    assert.equal(confirmModeFor(h.home, "darwin"), "terminal", "Slack settings do not change a Mac's mode");
    fs.writeFileSync(path.join(h.home, "remote", "slack.json"), "{ not json", { mode: 0o600 });
    assert.equal(confirmModeFor(h.home, "win32"), "none", "unreadable settings");
  } finally {
    h.close();
  }
});

test("confirmation mode: probes that throw read as the safe side", () => {
  const boom = () => {
    throw new Error("synthetic probe failure");
  };
  assert.equal(confirmModeFor("/synthetic/home", "darwin", { touchId: boom }), "terminal");
  assert.equal(confirmModeFor("/synthetic/home", "win32", { remote: boom }), "none");
  assert.equal(confirmModeText("touch_id", "darwin"), UI_TOUCH_ID_TEXT);
  assert.equal(confirmModeText("terminal", "darwin"), UI_MAC_TERMINAL_TEXT);
  assert.equal(confirmModeText("terminal", "linux"), UI_TERMINAL_TEXT);
  assert.equal(confirmModeText("remote_only", "win32"), UI_WINDOWS_CONFIRM_TEXT);
  assert.equal(confirmModeText("none", "win32"), UI_WINDOWS_CONFIRM_TEXT);
  // B7: /ui and the CLI say the same thing on Windows, and neither promises a phone or another machine.
  assert.equal(UI_WINDOWS_CONFIRM_TEXT, WINDOWS_RELAX_TEXT);
  assert.equal(UI_WINDOWS_CONFIRM_TEXT, "Loosening a lock needs an approval key, and Align has none for Windows yet. Every lock on Windows ends on its own at its end time; align mode status shows it.");
  for (const mode of ["none", "remote_only"] as const) {
    for (const platform of ["win32", "freebsd"] as const) assert.doesNotMatch(confirmModeText(mode, platform), /phone|align remote|Mac or Linux/, `${mode} ${platform}`);
  }
  // Another platform with no key is not told it is Windows.
  assert.equal(confirmModeText("none", "freebsd"), UI_NO_KEY_CONFIRM_TEXT);
  assert.doesNotMatch(UI_NO_KEY_CONFIRM_TEXT, /Windows/);
});

// ---- daemonConfirmPort ----------------------------------------------------------------------------------------------

test("daemonConfirmPort in touch_id mode: one approval window, and its answer is a proof that records with actor human_ui", async () => {
  const { db, home } = tmpDb();
  const env = { HOME: path.dirname(home), ALIGN_HOME: home };
  try {
    const { port, helper, clock } = await enrollTouchId(home, env);
    const ui = daemonConfirmPort(ctxOf(home), "darwin", { approval: port, now: clock.now });
    assert.equal(ui.mode(), "touch_id");
    const req = passRequest(MC_T0 + 4 * HOUR);
    const answer = await ui.confirm(req);
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.equal(helper.calls.length, 2, "one window for the setup pass, one for this request");
    assert.equal(helper.enrollments.length, 1, "no new key");
    const verifier = v3ProofVerifier(home, { now: clock.now });
    try {
      assert.equal(verifier.covers(req.what, answer.proof), true);
      const id = recordConfirmation(db, req, answer.proof, "human_ui", null, verifier, clock.now());
      const row = db.prepare("SELECT actor, method FROM human_confirmations WHERE confirmation_id = ?").get(id) as { actor: string; method: string };
      assert.deepEqual({ ...row }, { actor: "human_ui", method: "touch_id" });
    } finally {
      verifier.close();
    }
  } finally {
    db.close();
  }
});

test("daemonConfirmPort maps each refusal: cancelled is declined, expired, no key or an old window program is unavailable, a bad answer failed", async () => {
  const cases: [ConfirmRefusal, string, string][] = [
    ["cancelled", "declined", "You declined, so nothing changed."],
    ["expired", "expired", "The approval window closed before you answered, so nothing changed."],
    ["helper_outdated", "unavailable", HELPER_OUTDATED_TEXT],
    ["not_enrolled", "unavailable", UI_MAC_TERMINAL_TEXT],
    ["unsupported_platform", "unavailable", UI_WINDOWS_CONFIRM_TEXT],
    ["invalid", "failed", "The approval did not verify, so nothing changed."],
  ];
  for (const [refuse, reason, message] of cases) {
    const port = fakeApprovalPort({ refuse });
    const ui = daemonConfirmPort(ctxOf("/synthetic/home"), "darwin", { approval: port, touchId: () => true });
    assert.deepEqual(await ui.confirm(passRequest()), { ok: false, reason, message }, refuse);
    assert.equal(port.requests.length, 1);
  }
  const throwing: ApprovalPort = { platform: "darwin", confirm: async () => Promise.reject(new Error("synthetic port failure")) };
  const junk = { platform: "darwin", confirm: async () => ({ method: "touch_id" }) } as unknown as ApprovalPort;
  for (const approval of [throwing, junk]) {
    const r = await daemonConfirmPort(ctxOf("/synthetic/home"), "darwin", { approval, touchId: () => true }).confirm(passRequest());
    assert.deepEqual(r, { ok: false, reason: "failed", message: "The approval did not verify, so nothing changed." });
  }
});

test("daemonConfirmPort outside touch_id mode asks nothing and says how to approve instead", async () => {
  const h = homeWithLedger();
  try {
    const cases: [NodeJS.Platform, string, string][] = [
      ["darwin", "terminal", UI_MAC_TERMINAL_TEXT],
      ["linux", "terminal", UI_TERMINAL_TEXT],
      ["win32", "none", UI_WINDOWS_CONFIRM_TEXT],
      ["freebsd", "none", UI_NO_KEY_CONFIRM_TEXT],
    ];
    for (const [platform, mode, message] of cases) {
      const port = fakeApprovalPort({ platform });
      const ui = daemonConfirmPort(ctxOf(h.home), platform, { approval: port });
      assert.equal(ui.mode(), mode, platform);
      assert.deepEqual(await ui.confirm(passRequest()), { ok: false, reason: "unavailable", message });
      assert.equal(port.requests.length, 0, `${platform}: no window`);
    }
    writeSlackConfig(h.home, slackConfig());
    const port = fakeApprovalPort({ platform: "win32" });
    const ui = daemonConfirmPort(ctxOf(h.home), "win32", { approval: port });
    assert.equal(ui.mode(), "remote_only");
    assert.deepEqual(await ui.confirm(passRequest()), { ok: false, reason: "unavailable", message: UI_WINDOWS_CONFIRM_TEXT });
    assert.equal(port.requests.length, 0);
    assert.equal(fs.existsSync(path.join(h.home, "approvals")), false, "align-d never sets up a key");
  } finally {
    h.close();
  }
});

test("daemonConfirmPort shows one window at a time", async () => {
  let open: (() => void) | null = null;
  let asked = 0;
  const approval: ApprovalPort = {
    platform: "darwin",
    confirm: (req) => {
      asked++;
      return new Promise((resolve) => {
        open = () => resolve(fakeApprovalPort().confirm(req));
      });
    },
  };
  const ui = daemonConfirmPort(ctxOf("/synthetic/home"), "darwin", { approval, touchId: () => true });
  const first = ui.confirm(passRequest());
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await ui.confirm(passRequest(MC_T0 + HOUR)), { ok: false, reason: "unavailable", message: UI_CONFIRM_BUSY_TEXT });
  assert.equal(asked, 1);
  open!();
  assert.equal((await first).ok, true);
  const third = ui.confirm(passRequest(MC_T0 + 2 * HOUR));
  await new Promise((r) => setImmediate(r));
  open!();
  assert.equal((await third).ok, true, "the next one may open once the first closed");
});

test("daemonConfirmPort keeps the mode for 5 s, and confirm() reads it fresh", async () => {
  const clock = fakeClock();
  let enrolled = true;
  let probes = 0;
  const port = fakeApprovalPort();
  const ui = daemonConfirmPort(ctxOf("/synthetic/home"), "darwin", { approval: port, now: clock.now, touchId: () => (probes++, enrolled) });
  assert.equal(ui.mode(), "touch_id");
  enrolled = false;
  clock.advance(MODE_CACHE_MS - 1);
  assert.equal(ui.mode(), "touch_id", "cached");
  assert.equal(probes, 1);
  clock.advance(1);
  assert.equal(ui.mode(), "terminal");
  assert.equal(probes, 2);
  enrolled = true;
  assert.equal(ui.mode(), "terminal", "cached again");
  enrolled = false;
  const r = await ui.confirm(passRequest());
  assert.equal(r.ok, false, "the key went away: confirm reads the mode itself");
  assert.equal(port.requests.length, 0);
});

test("ui/confirm.ts never asks whether a person is at a terminal: align-d trusts only the signed answer", () => {
  const src = fs.readFileSync(new URL("../../src/supervision/ui/confirm.ts", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join("\n");
  for (const name of ["agentMayRead", "requirePersonFor", "personPresent", "confirmCli", "child_process"]) {
    assert.equal(code.includes(name), false, `${name} in ui/confirm.ts`);
  }
});

// ---- terminalCommand ------------------------------------------------------------------------------------------------

function modeRequest(insert: Partial<ModeDraft> | null, end: string[] = ["sm_synthetic_1"]): RelaxRequest {
  const draft = insert === null ? null : {
    mode_id: "sm_synthetic_new", scope: "mission", target_id: MISSION, mode: "unrestricted", allow_docs: 0, protect_main: 1, expires_at: null, ...insert,
  } as ModeDraft;
  return { kind: "mode_relax", what: relaxWhat("mode_relax", { end, insert: draft }), statement: "synthetic" };
}

test("terminalCommand builds the exact align command for each relax request", () => {
  const now = MC_T0;
  const cmd = (req: RelaxRequest) => terminalCommand(req, now);
  assert.deepEqual(cmd(passRequest(now + 24 * HOUR)), { command: `align mission pass ${MISSION} 24h`, argv: ["mission", "pass", MISSION, "24h"] });
  assert.equal(cmd(passRequest(now + 90 * MINUTE))?.command, `align mission pass ${MISSION} 2h`, "rounded up to whole hours");
  assert.equal(cmd(passRequest(now + 30 * HOUR))?.command, `align mission pass ${MISSION} 24h`, "at most 24h");
  assert.equal(cmd(passRequest(now - HOUR))?.command, `align mission pass ${MISSION} 1h`, "at least 1h");
  assert.deepEqual(cmd({ kind: "fleet_resume", what: relaxWhat("fleet_resume", { scope: "call_off", since: now - HOUR }), statement: "s" }),
    { command: "align fleet call off", argv: ["fleet", "call", "off"] });
  assert.deepEqual(cmd({ kind: "fleet_resume", what: relaxWhat("fleet_resume", { scope: "resume_all", paused_sha256: "a".repeat(64) }), statement: "s" }),
    { command: "align fleet resume-all", argv: ["fleet", "resume-all"] });
  assert.deepEqual(cmd({ kind: "action_approve", what: relaxWhat("action_approve", { action_id: ACTION, payload_sha256: "b".repeat(64) }), statement: "s" }),
    { command: `align approve-action ${ACTION}`, argv: ["approve-action", ACTION] });
  assert.deepEqual(cmd({ kind: "boundary_remove", what: relaxWhat("boundary_remove", { boundary_id: "pb_synthetic_1" }), statement: "s" }),
    { command: "align boundary remove pb_synthetic_1", argv: ["boundary", "remove", "pb_synthetic_1"] });
  assert.deepEqual(cmd(modeRequest({})), {
    command: `align mode unrestricted --scope mission --target ${MISSION}`, argv: ["mode", "unrestricted", "--scope", "mission", "--target", MISSION],
  });
  assert.deepEqual(cmd(modeRequest({ mode: "gated", expires_at: now + 2 * HOUR, allow_docs: 1, protect_main: 0 }))?.argv,
    ["mode", "gated", "--scope", "mission", "--target", MISSION, "--ttl", "2h", "--allow-docs", "--no-protect-main"]);
  assert.deepEqual(cmd(modeRequest({ mode: "draft_only", scope: "session", target_id: "ses_synthetic_9", expires_at: now + 90 * MINUTE }))?.argv,
    ["mode", "draft-only", "--scope", "session", "--target", "ses_synthetic_9", "--ttl", "90m"]);
  assert.equal(cmd(modeRequest({ mode: "gated", expires_at: now + 3 * 24 * HOUR }))?.argv.at(-1), "3d");
  assert.equal(cmd(modeRequest({ scope: "repo", target_id: "/synthetic/relay refactor/.git" }))?.command,
    "align mode unrestricted --scope repo --target '/synthetic/relay refactor/.git'", "a folder with a space is quoted");
  assert.equal(cmd(modeRequest({ scope: "repo", target_id: "/synthetic/it's/.git" }))?.command, `align mode unrestricted --scope repo --target '/synthetic/it'\\''s/.git'`);
  assert.deepEqual(cmd({ kind: "cli_override", what: relaxWhat("cli_override", { command: "failover_auto_on", target: MISSION, sha256: "c".repeat(64) }), statement: "s" })?.argv,
    ["mission", "failover", MISSION, "--auto", "on"]);
  assert.deepEqual(cmd({ kind: "cli_override", what: relaxWhat("cli_override", { command: "watch_cancel", target: WATCH, sha256: "d".repeat(64) }), statement: "s" })?.argv,
    ["watch", "cancel", WATCH]);
});

test("terminalCommand gives null when no command expresses the request", () => {
  const now = MC_T0;
  assert.equal(terminalCommand(modeRequest(null), now), null, "align mode off: the request names rows, not the place");
  assert.equal(terminalCommand(modeRequest({ scope: "workstream", target_id: "relay-refactor@main" }), now), null, "no CLI scope for a workstream");
  assert.equal(terminalCommand(modeRequest({ mode: "gated", expires_at: now - MINUTE }), now), null, "already past its end");
  assert.equal(terminalCommand(modeRequest({ scope: "mission", target_id: "not-a-mission" }), now), null);
  for (const command of ["remote_setup", "budget_resume", "mission_enable", "lane_land_unverified", "update_post_pr"] as const) {
    assert.equal(terminalCommand({ kind: "cli_override", what: relaxWhat("cli_override", { command, target: "x", sha256: "e".repeat(64) }), statement: "s" }, now), null, command);
  }
  assert.equal(terminalCommand({ kind: "cli_override", what: relaxWhat("cli_override", { command: "watch_cancel", target: "wt_bad", sha256: "e".repeat(64) }), statement: "s" }, now), null);
  assert.equal(terminalCommand({ kind: "mission_pass", what: "{\"kind\":\"mission_pass\"}", statement: "s" }, now), null, "not canonical");
  assert.equal(terminalCommand({ kind: "mission_pass", what: relaxWhat("boundary_remove", { boundary_id: "pb_1" }), statement: "s" }, now), null, "another kind");
  assert.equal(terminalCommand({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_short", until: now + HOUR }), statement: "s" }, now), null);
  assert.equal(terminalCommand({ kind: "action_approve", what: relaxWhat("action_approve", { action_id: "ea_; rm -rf ~", payload_sha256: "b".repeat(64) }), statement: "s" }, now), null);
  assert.equal(terminalCommand({ kind: "boundary_remove", what: relaxWhat("boundary_remove", { boundary_id: "$(touch x)" }), statement: "s" }, now), null);
  assert.equal(terminalCommand(null as unknown as RelaxRequest, now), null);
});

test("terminalCommand's loosening commands are the ones the CLI's own matcher reads as loosening (LOCK_OWN, OVERRIDE_LABELS)", () => {
  const now = MC_T0;
  const reqs: [RelaxRequest, string][] = [
    [passRequest(now + 24 * HOUR), "mission pass"],
    [{ kind: "fleet_resume", what: relaxWhat("fleet_resume", { scope: "call_off", since: now }), statement: "s" }, "fleet call off"],
    [{ kind: "fleet_resume", what: relaxWhat("fleet_resume", { scope: "resume_all", paused_sha256: "a".repeat(64) }), statement: "s" }, "fleet resume-all"],
    [{ kind: "action_approve", what: relaxWhat("action_approve", { action_id: ACTION, payload_sha256: "b".repeat(64) }), statement: "s" }, "approve-action"],
    [{ kind: "boundary_remove", what: relaxWhat("boundary_remove", { boundary_id: "pb_synthetic_1" }), statement: "s" }, "boundary remove"],
    [modeRequest({}), "mode unrestricted"],
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "failover_auto_on", target: MISSION, sha256: "c".repeat(64) }), statement: "s" }, "mission failover --auto on"],
  ];
  for (const [req, own] of reqs) {
    const t = terminalCommand(req, now)!;
    assert.ok((LOCK_OWN as readonly string[]).includes(own));
    assert.equal(lockOwnCommand(t.argv), own, t.command);
  }
  // The override's words are the label's, so the person types what the approval window names.
  const watch = terminalCommand({ kind: "cli_override", what: relaxWhat("cli_override", { command: "watch_cancel", target: WATCH, sha256: "d".repeat(64) }), statement: "s" }, now)!;
  assert.equal(watch.command, `${OVERRIDE_LABELS.watch_cancel} ${WATCH}`);
});

test("ui-fixtures fakes: fakeConfirm answers by mode, fakeRun records argv", async () => {
  const c = fakeConfirm({ mode: "terminal" });
  assert.equal(c.mode(), "terminal");
  assert.equal((await c.confirm(passRequest())).ok, false);
  c.setMode("touch_id");
  const ok = await c.confirm(passRequest());
  assert.ok(ok.ok && JSON.parse(ok.proof.payload).what === passRequest().what);
  assert.equal(c.requests.length, 2);
  const run = fakeRun(3);
  assert.equal(await run.run(["mission", "pass", MISSION, "24h"]), 3);
  assert.deepEqual(run.calls, [["mission", "pass", MISSION, "24h"]]);
});

// ---- The routes (ui/routes.ts) ---------------------------------------------------------------------------------------

const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

/** One request to align-d over its private socket (a body is sent as JSON unless it is a string). */
function onSocket(socketPath: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({ socketPath, path: p, method, headers: { "content-type": "application/json", ...(data ? { "content-length": data.length } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

/**
 * A real align-d on a private socket in a fresh /tmp/align-mc-* home (short socket paths on a Mac). `over` may be a
 * function: it runs first, with the supervision home made, and gives the options.
 */
async function uiDaemon(t: test.TestContext, over: DaemonOptions | ((sup: string, base: string) => Promise<DaemonOptions>) = {}) {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const opts = typeof over === "function" ? await over(sup, base) : over;
  const d = await startDaemon({ home: sup, workers: false, privateSocket: true, wake: null, env: { HOME: base, PATH: process.env.PATH }, ...opts });
  t.after(async () => {
    await d.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const call = (method: string, p: string, body?: unknown, headers?: Record<string, string>) => onSocket(d.socketPath!, method, p, body, headers);
  return { d, sup, base, db: d.ctx.db, call };
}

/** Ask GET /ui/confirm/:id until the confirmation is no longer waiting. */
async function settled(call: (m: string, p: string) => Promise<Reply>, id: string): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const r = await call("GET", `/ui/confirm/${id}`);
    assert.equal(r.status, 200, r.text);
    if (r.json.status !== "waiting") return r.json;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error(`confirmation ${id} still waiting`);
}

test("align-d serves /ui on its private socket only: not the page or the code trade there, no browser Origin, and never on the TCP daemon", posixOnly, async (t) => {
  const { d, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }) } });
  const state = await call("GET", "/ui/state");
  assert.equal(state.status, 200, state.text);
  assert.equal(state.json.v, 1);
  assert.equal(state.json.host.confirm, "terminal");
  assert.equal(state.json.offline, false);
  // The page and the code trade are the browser listener's; the socket does not serve them.
  assert.equal((await call("GET", "/ui")).status, 404);
  assert.equal((await call("POST", "/ui/session", { code: "0".repeat(32) })).status, 404);
  assert.equal((await call("GET", "/ui/nothing")).status, 404);
  // A request that carries a browser Origin is refused before any route.
  const browser = await call("GET", "/ui/state", undefined, { origin: "http://127.0.0.1:43210" });
  assert.equal(browser.status, 403);
  // /health says whether the browser listener is open, and nothing else about it.
  const health = (await call("GET", "/health")).json;
  assert.deepEqual(health.ui, { listening: false, port: null });

  const off = await uiDaemon(t, { ui: false });
  assert.equal(off.d.ctx.ui, null);
  assert.equal((await off.call("GET", "/ui/state")).status, 404);
  assert.equal("ui" in (await off.call("GET", "/health")).json, false);

  const tcp = await daemon();
  t.after(() => tcp.close());
  assert.equal(tcp.ctx.ui, null, "the TCP test daemon never gets /ui");
  assert.equal((await request(tcp.port, "GET", "/ui/state")).status, 404);
  assert.equal((await request(tcp.port, "POST", "/ui/open", {})).status, 404);
  assert.equal("ui" in (await request(tcp.port, "GET", "/health")).json, false);
  assert.equal(d.ctx.platform, process.platform);
});

test("tightening from /ui runs at once with 200: call on, pass off, pause, a stricter mode, deny; the lock mirror is rewritten", posixOnly, async (t) => {
  const clock = fakeClock();
  const { db, sup, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const m = seedMission(db, { title: "relay-refactor-ui" });
  const id = String(m.mission_id);
  const held = seedPendingSend(db, { mission_id: id });
  // The clock holds at MC_T0, so every /ui/state read below falls inside the 250 ms cache: a read after an action shows
  // the change only because the action dropped the cached state (routes.ts changed).
  const state = async () => (await call("GET", "/ui/state")).json;
  const first = await state();
  assert.equal(first.fleet.on_a_call, false);
  assert.equal(first.missions.find((x: any) => x.id === id)?.mode, null);
  assert.deepEqual(first.needs_call.map((n: any) => n.id), [held.action_id]);

  const on = await call("POST", "/ui/fleet/call", { on: true });
  assert.equal(on.status, 200, on.text);
  assert.deepEqual(on.json, { summary: `On a call. Paused 0 sessions doing network-heavy work. ${UI_CALL_NOT_HELD_TEXT}`, paused: 0, since: MC_T0, holds_alerts: false });
  assert.equal((await state()).fleet.on_a_call, true, "the next read shows the call, at the same instant");
  assert.equal(readFleet(db).on_a_call, true);
  assert.equal(readLockMirror(sup, MC_T0)?.call.on_a_call, true, "the hooks' offline check sees the call");
  assert.equal((await call("POST", "/ui/fleet/call", { on: true })).status, 200, "a second call on is fine");

  const pass = await call("POST", `/ui/mission/${id}/pass`, { hours: 0 });
  assert.deepEqual([pass.status, pass.json], [200, { summary: "No Mission Pass was on.", ended: false }]);

  const pause = await call("POST", `/ui/mission/${id}/pause`, {});
  assert.deepEqual([pause.status, pause.json], [200, { summary: "No running session of this mission to pause.", paused: 0 }]);

  const mode = await call("POST", `/ui/mission/${id}/mode`, { mode: "design_only" });
  assert.equal(mode.status, 200, mode.text);
  assert.equal(mode.json.summary, `This mission is set to design only for 2 hours. For a lock that stays until you end it, run align mode design-only --scope mission --target ${id} in your own terminal.`);
  assert.deepEqual(mode.json.argv, ["mode", "design-only", "--scope", "mission", "--target", id]);
  // A program's lock, not a person's: it ends after the agent time (no lock from here is permanent).
  const row = db.prepare("SELECT scope, target_id, mode, set_by, expires_at FROM scope_modes WHERE mode_id = ?").get(mode.json.mode_id) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { scope: "mission", target_id: id, mode: "design_only", set_by: "agent_cli", expires_at: MC_T0 + AGENT_MODE_TTL_DEFAULT_MS });
  assert.equal(readLockMirror(sup, MC_T0)?.modes.some((r) => r.mode_id === mode.json.mode_id), true);
  assert.equal((await state()).missions.find((x: any) => x.id === id)?.mode?.mode, "design_only", "the next read shows the lock");

  const deny = await call("POST", `/ui/action/${held.action_id}/decision`, { decision: "deny" });
  assert.deepEqual([deny.status, deny.json], [200, { summary: `Denied ${held.action_id}: it will not run.` }]);
  assert.equal((db.prepare("SELECT status FROM external_actions WHERE action_id = ?").get(held.action_id) as { status: string }).status, "denied");
  assert.deepEqual((await state()).needs_call.filter((n: any) => n.kind === "send_approval"), [], "the next read no longer asks about the denied send");
  const again = await call("POST", `/ui/action/${held.action_id}/decision`, { decision: "deny" });
  assert.equal(again.status, 409, "it is no longer waiting");
  // A mission or a held send that does not exist.
  assert.equal((await call("POST", "/ui/mission/ms_00000000000000ff/pause", {})).status, 404);
  assert.equal((await call("POST", "/ui/action/ea_00000000ffff/decision", { decision: "deny" })).status, 404);
  // The state the surfaces read shows the call.
  assert.equal((await call("GET", "/ui/state")).json.fleet.on_a_call, true);
});

test("a tightening from /ui is a program's, not a person's: a call holds no alert and says so, a lock ends and counts toward the agents' cap, a pause is an agent's", posixOnly, async (t) => {
  // Any program running as the person can reach the socket (and the loopback listener), so align-d cannot tell the
  // person from an agent there. A person actor would make the call hold every alert and the lock permanent.
  assert.equal(UI_TIGHTEN_ACTOR, "agent_cli");
  const clock = fakeClock();
  const { db, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "touch_id" }), now: clock.now } });
  const id = String(seedMission(db, { title: "relay-refactor-actor" }).mission_id);
  const live = seedSession(db, { mission_id: id, last_active_at: MC_T0 });
  const on = await call("POST", "/ui/fleet/call", { on: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.holds_alerts, false);
  const by = db.prepare("SELECT on_a_call, on_a_call_by FROM fleet_state WHERE id = 1").get() as { on_a_call: number; on_a_call_by: string };
  assert.deepEqual({ ...by }, { on_a_call: 1, on_a_call_by: "agent_cli" });
  assert.equal(callHoldsAlerts(db), false, "a socket call holds no alert");
  // The person is told, once, on the desktop and the terminal, in words for where it came from.
  const notices = db.prepare("SELECT channel, title, body FROM notifications WHERE dedupe_key = ? ORDER BY channel").all(`fleet:agent_call:${MC_T0}`).map((r) => ({ ...r }));
  assert.deepEqual(notices, [
    { channel: "desktop", title: UI_CALL_TITLE, body: UI_CALL_BODY },
    { channel: "terminal", title: UI_CALL_TITLE, body: UI_CALL_BODY },
  ]);
  assert.notEqual(UI_CALL_TITLE, AGENT_CALL_TITLE);
  // A call the person turned on in their terminal keeps holding alerts when the page turns it on again.
  db.prepare("UPDATE fleet_state SET on_a_call = 0, on_a_call_by = NULL WHERE id = 1").run();
  callOn(db, null, MC_T0, "human_cli");
  const joined = await call("POST", "/ui/fleet/call", { on: true });
  assert.deepEqual([joined.json.holds_alerts, joined.json.summary], [true, "On a call. Paused 0 sessions doing network-heavy work."]);
  assert.equal(callHoldsAlerts(db), true);

  // A pause from here is recorded as an agent's, with the place it was pressed: what every view says of it.
  const pause = await call("POST", `/ui/mission/${id}/pause`, {});
  assert.equal(pause.status, 200, pause.text);
  assert.equal(pause.json.summary, "Paused 1 session. Align blocks its next tool call.");
  assert.equal((db.prepare("SELECT paused_by FROM sessions WHERE session_id = ?").get(live.session_id) as { paused_by: string }).paused_by, "agent_cli");
  const card = (await call("GET", "/ui/state")).json.missions.find((x: any) => x.id === id);
  assert.deepEqual(card.paused.map((p: any) => [p.paused_by_label, p.at, p.resume]), [["paused in align top", MC_T0, null]]);

  // Locks from here end, and a loop of them stops at the agents' row cap: none is the person's permanent lock.
  // (Each row gets a reason after it is made, so the next request is not the same lock set again.)
  let last = await call("POST", `/ui/mission/${id}/mode`, { mode: "gated" });
  for (let i = 1; i < AGENT_MODE_ROWS_MAX; i++) {
    db.prepare("UPDATE scope_modes SET reason = ? WHERE mode_id = ?").run(`synthetic ${i}`, last.json.mode_id);
    last = await call("POST", `/ui/mission/${id}/mode`, { mode: "gated" });
    assert.equal(last.status, 200, `${i}: ${last.text}`);
  }
  db.prepare("UPDATE scope_modes SET reason = ? WHERE mode_id = ?").run("synthetic last", last.json.mode_id);
  const capped = await call("POST", `/ui/mission/${id}/mode`, { mode: "gated" });
  assert.equal(capped.status, 409, capped.text);
  assert.match(capped.json.error, new RegExp(`Agents already hold ${AGENT_MODE_ROWS_MAX} locks here`));
  const rows = db.prepare("SELECT set_by, expires_at FROM scope_modes WHERE target_id = ?").all(id) as { set_by: string; expires_at: number | null }[];
  assert.equal(rows.length, AGENT_MODE_ROWS_MAX);
  assert.ok(rows.every((r) => r.set_by === "agent_cli" && r.expires_at !== null), JSON.stringify(rows));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM scope_modes WHERE set_by LIKE 'human%'").get() as { n: number }).n, 0);
});

test("Resume ends the ordinary pauses of a mission and tells its sessions; a call's, pause-all's and a budget's pause stay, with their commands", posixOnly, async (t) => {
  const clock = fakeClock();
  const { db, sup, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const id = String(seedMission(db, { title: "relay-refactor-resume" }).mission_id);
  const card = async () => (await call("GET", "/ui/state")).json.missions.find((x: any) => x.id === id);
  const live = String(seedSession(db, { mission_id: id, last_active_at: MC_T0 }).session_id);
  assert.deepEqual((await card()).actions.map((a: any) => a.id).slice(0, 2), ["handoff", "pause"]);
  assert.equal((await call("POST", `/ui/mission/${id}/pause`, {})).json.paused, 1);
  assert.equal(fs.existsSync(pauseFile(sup, live)), true, "the hooks see the pause");
  assert.deepEqual((await card()).actions.map((a: any) => a.id).slice(0, 2), ["handoff", "resume"], "Resume stands where Pause was");
  // Pauses of other kinds beside it: each has its own way out, which its line names.
  const others = [["on_a_call", "human_cli", "on a call"], ["fleet_all", "human_cli", "paused with every session"], ["breaker", "auto_policy", "Reached its $5.00 task budget (dispatch dp_synthetic)."]] as const;
  const rows = others.map(([origin, by, reason], i) => String(seedPausedSession(db, { mission_id: id, origin, by, reason, at: MC_T0 - (i + 1) * MINUTE }).session_id));
  clock.advance(MINUTE);
  assert.deepEqual((await card()).paused.map((p: any) => p.resume), [
    null, "align fleet call off", "align fleet resume-all", `align supervise control '{"session_id":"${rows[2]}","action":"resume","reason":"go on past the budget"}'`,
  ]);
  const r = await call("POST", `/ui/mission/${id}/resume`, {});
  assert.deepEqual([r.status, r.json], [200, { summary: "Resumed 1 session. 3 stay paused; the command that resumes each is listed next to it.", resumed: 1, kept: 3 }], r.text);
  const status = (s: string) => (db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(s) as { status: string }).status;
  assert.deepEqual([status(live), ...rows.map(status)], ["active", "paused", "paused", "paused"]);
  assert.equal(fs.existsSync(pauseFile(sup, live)), false, "and see that it is over");
  // The session is told at its next turn that it may go on.
  const told = db.prepare("SELECT body FROM mailbox_messages WHERE to_session_id = ?").all(live) as { body: string }[];
  assert.deepEqual(told.map((m) => m.body), [FLEET_RESUMED_TEXT]);
  // Nothing left that Resume ends, and a mission nobody knows.
  assert.equal((await call("POST", `/ui/mission/${id}/resume`, {})).json.summary, "No session of this mission was resumed. 3 stay paused; the command that resumes each is listed next to it.");
  assert.equal((await card()).actions.some((a: any) => a.id === "resume"), false);
  assert.equal((await call("POST", "/ui/mission/ms_00000000000000ff/resume", {})).status, 404);
});

test("Pause names the sessions it does not stop, Resume the ones whose turn had ended; a session is paused once one of its hooks reached align-d", posixOnly, async (t) => {
  const clock = fakeClock();
  const { db, sup, base, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const id = String(seedMission(db, { title: "relay-codex" }).mission_id);
  const press = async (what: "pause" | "resume") => {
    const r = await call("POST", `/ui/mission/${id}/${what}`, {});
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  assert.deepEqual(await press("pause"), { summary: "No running session of this mission to pause.", paused: 0 });
  // Align's hooks do not run in this one: its log is all Align has of it.
  const log = String(seedSession(db, { session_id: "ses_synthetic_codex", mission_id: id, harness: "codex", capture_tier: "watcher", last_active_at: MC_T0 }).session_id);
  assert.deepEqual(await press("pause"), { summary: "Nothing was paused. 1 session goes on: Align only reads its log and cannot stop it.", paused: 0 });
  assert.equal(fs.existsSync(pauseFile(sup, log)), false);
  const hooked = String(seedSession(db, { mission_id: id, last_active_at: MC_T0 }).session_id);
  assert.deepEqual(await press("pause"), { summary: "Paused 1 session. Align blocks its next tool call. 1 session goes on: Align only reads its log and cannot stop it.", paused: 1 });

  // The agent's next call was refused and it ended its turn: no pause holds it any more, and nothing makes it go on.
  clock.advance(MINUTE);
  markIdle(db, hooked, clock.now());
  clock.advance(MINUTE);
  assert.deepEqual(await press("resume"), { summary: "Resumed 1 session. Its turn had ended: write to it in its own window to go on.", resumed: 1, kept: 0 });
  assert.equal((await call("GET", "/ui/state")).json.missions.find((x: any) => x.id === id).now.word, "working", "the other session is at work");

  // A hook of the Codex session reaches align-d. Its ledger row still says `watcher`: those hooks report no results.
  const hook = await call("POST", "/hook/codex/PreToolUse?legacy=1", { session_id: log, cwd: base, tool_name: "shell", tool_input: { command: "ls" } });
  assert.equal(hook.status, 200, hook.text);
  assert.equal((db.prepare("SELECT capture_tier FROM sessions WHERE session_id = ?").get(log) as { capture_tier: string }).capture_tier, "watcher");
  assert.deepEqual(await press("pause"), { summary: "Paused 2 sessions. Align blocks their next tool call.", paused: 2 });
  assert.equal(fs.existsSync(pauseFile(sup, log)), true);
  // Of the two, one had finished before this pause.
  assert.deepEqual(await press("resume"), { summary: "Resumed 2 sessions. The turn of 1 of them had ended: write to it in its own window to go on.", resumed: 2, kept: 0 });
});

test("with active push on, Resume does not say an agent has to be written to; On a Call says which sessions go on", posixOnly, async (t) => {
  const clock = fakeClock();
  const wake = {
    env: { PATH: "/nowhere" }, run: async () => ({ code: 1, stdout: "", stderr: "synthetic" }), start: async () => ({ ok: false, note: "synthetic" }), post: async () => ({ status: 404 }),
  } as unknown as NonNullable<DaemonOptions["wake"]>;
  const { db, call } = await uiDaemon(t, { wake, enableWake: true, ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const id = String(seedMission(db, { title: "relay-wake" }).mission_id);
  const live = String(seedSession(db, { mission_id: id, last_active_at: MC_T0 }).session_id);
  await call("POST", `/ui/mission/${id}/pause`, {});
  clock.advance(MINUTE);
  markIdle(db, live, clock.now());
  assert.equal((await call("POST", `/ui/mission/${id}/resume`, {})).json.summary, "Resumed 1 session. Its turn had ended. If it does not go on, write to it in its own window.");

  // Network-heavy work in a session Align only reads the log of: the call counts it, and says that it goes on.
  const log = String(seedSession(db, { harness: "codex", capture_tier: "watcher", last_active_at: clock.now() }).session_id);
  seedEvent(db, { session_id: log, harness: "codex", kind: "git", target: "git fetch origin", ts: clock.now(), cmd_prefix: null, is_test: 0, is_verify: 0 });
  assert.match((await call("POST", "/ui/fleet/call", { on: true })).json.summary, /^On a call\. Paused 1 session doing network-heavy work\. It goes on: Align only reads its log and cannot stop it\. /);
});

test("Dismiss takes an alert, or a question left for days, off the list for good; a held send and an open question stay", posixOnly, async (t) => {
  const clock = fakeClock();
  const { db, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const alert = seedNotification(db, { dedupe_key: "wt:wt_00000000000000ab:1", created_at: MC_T0 - 2 * MINUTE });
  const newer = seedNotification(db, { dedupe_key: "wt:wt_00000000000000ab:2", created_at: MC_T0 - MINUTE });
  const other = seedNotification(db, { dedupe_key: "synthetic:other", created_at: MC_T0 - 3 * MINUTE });
  const held = seedPendingSend(db, { ts: MC_T0 - MINUTE });
  const open = seedEscalation(db, { session_id: "ses_synthetic_asks", created_at: MC_T0 - MINUTE });
  const old = seedEscalation(db, { session_id: "ses_synthetic_left", created_at: MC_T0 - 80 * HOUR });
  seedSession(db, { session_id: "ses_synthetic_asks", status: "waiting_for_input", last_active_at: MC_T0 - MINUTE });
  seedSession(db, { session_id: "ses_synthetic_left", status: "waiting_for_input", last_active_at: MC_T0 - 80 * HOUR });
  const listed = async () => {
    const s = (await call("GET", "/ui/state")).json;
    return [s.needs_call.map((n: any) => [n.kind, n.id, n.actions.some((a: any) => a.id === "dismiss")]), s.badge];
  };
  assert.deepEqual(await listed(), [[
    ["question", open.escalation_id, false], ["send_approval", held.action_id, false], ["alert", newer.notif_id, true], ["alert", other.notif_id, true], ["question", old.escalation_id, true],
  ], { needs_call: 2, high: 2 }]);
  const dismiss = (kind: string, id: unknown) => call("POST", "/ui/dismiss", { kind, id });
  const gone = await dismiss("alert", newer.notif_id);
  assert.deepEqual([gone.status, gone.json], [200, { summary: "Dismissed. A new alert shows up here again." }]);
  assert.deepEqual((await dismiss("question", old.escalation_id)).json, { summary: "Dismissed." });
  assert.deepEqual(await listed(), [[["question", open.escalation_id, false], ["send_approval", held.action_id, false], ["alert", other.notif_id, true]], { needs_call: 2, high: 1 }], "the next read, at the same instant");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE notif_id IN (?, ?) AND acked_at IS NOT NULL").get(alert.notif_id as string, newer.notif_id as string) as { n: number }).n, 2, "the older notice about the same watch goes with it");
  // What waits for an answer is answered, never dismissed; an id that is not on the list says so.
  for (const [kind, id] of [["question", open.escalation_id], ["alert", held.action_id], ["question", held.action_id], ["alert", "nt_unknown"]] as const) {
    const r = await dismiss(kind, id);
    assert.deepEqual([r.status, r.json], [404, { error: "That is not on the list any more, or it waits for an answer and cannot be dismissed." }], `${kind} ${id}`);
  }
  assert.equal((await listed())[1].needs_call, 2);
  for (const bad of [{ kind: "send", id: held.action_id }, { kind: "alert" }, { kind: "alert", id: "" }, { kind: "alert", id: 7 }, { kind: "alert", id: "x".repeat(201) }, { kind: "alert", id: "nt_x", by: "human_cli" }]) {
    assert.equal((await call("POST", "/ui/dismiss", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call("GET", "/ui/dismiss")).status, 405);
});

test("GET /ui/mission/:id/handoff on the socket: 200 with the packet for a mission with work, 404 for an unknown mission", posixOnly, async (t) => {
  const clock = fakeClock();
  const { db, call } = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }), now: clock.now } });
  const id = String(seedMission(db, { title: "relay-refactor-handoff" }).mission_id);
  const s = seedSession(db, { mission_id: id, last_active_at: MC_T0 - 60_000 });
  seedEvent(db, { session_id: s.session_id, ts: MC_T0 - 60_000 });
  const r = await call("GET", `/ui/mission/${id}/handoff`);
  assert.equal(r.status, 200, r.text);
  assert.equal(typeof r.json.md, "string");
  assert.ok(r.json.md.startsWith(`${HANDOFF_HEADER} `), r.json.md);
  assert.ok(r.json.md.startsWith(`${HANDOFF_HEADER} Mission ${id}, `), "the packet is this mission's");
  assert.equal(typeof r.json.updated_at, "number");
  assert.deepEqual(Object.keys(r.json).sort(), ["md", "updated_at"]);
  const unknown = await call("GET", "/ui/mission/ms_00000000000000ff/handoff");
  assert.deepEqual([unknown.status, unknown.json], [404, { error: "No mission with that id." }]);
});

test("loosening from /ui in terminal, remote_only and none modes: 409 person_confirmation_needed with the command (none: without one), nothing changed", posixOnly, async (t) => {
  for (const mode of ["terminal", "remote_only", "none"] as const) {
    const clock = fakeClock();
    const confirm = fakeConfirm({ mode });
    const { db, call } = await uiDaemon(t, { ui: { confirm, now: clock.now } });
    const id = String(seedMission(db, { title: `relay-refactor-${mode}` }).mission_id);
    const held = seedPendingSend(db, { mission_id: id });
    const text = confirmModeText(mode, process.platform);
    const cases: [string, unknown, string, string[]][] = [
      [`/ui/mission/${id}/pass`, { hours: 24 }, `align mission pass ${id} 24h`, ["mission", "pass", id, "24h"]],
      [`/ui/action/${held.action_id}/decision`, { decision: "approve" }, `align approve-action ${held.action_id}`, ["approve-action", String(held.action_id)]],
      [`/ui/mission/${id}/mode`, { mode: "unrestricted" }, "", []],
    ];
    // A stricter lock first, so unrestricted loosens it.
    assert.equal((await call("POST", `/ui/mission/${id}/mode`, { mode: "draft_only" })).status, 200);
    for (const [p, body, command, argv] of cases) {
      const r = await call("POST", p, body);
      assert.equal(r.status, 409, `${mode} ${p}: ${r.text}`);
      assert.equal(r.json.error, "person_confirmation_needed");
      assert.equal(r.json.confirm, mode);
      assert.equal(r.json.message, text, `${mode} ${p}`);
      if (mode === "none") {
        assert.equal(r.json.command, null);
        assert.equal(r.json.argv, null);
      } else if (command) {
        assert.equal(r.json.command, command);
        assert.deepEqual(r.json.argv, argv);
      } else {
        assert.match(r.json.command, new RegExp(`^align mode unrestricted --scope mission --target ${id}$`));
      }
    }
    // Ending a call: there is none yet, then one.
    assert.deepEqual((await call("POST", "/ui/fleet/call", { on: false })).json, { error: "No call is on." });
    assert.equal((await call("POST", "/ui/fleet/call", { on: true })).status, 200);
    const off = await call("POST", "/ui/fleet/call", { on: false });
    assert.equal(off.status, 409);
    assert.equal(off.json.command, mode === "none" ? null : "align fleet call off");
    // Nothing was loosened and no window was asked for.
    assert.equal(confirm.requests.length, 0, mode);
    assert.equal(readFleet(db).on_a_call, true);
    assert.equal((db.prepare("SELECT mission_pass_until FROM missions WHERE mission_id = ?").get(id) as { mission_pass_until: number | null }).mission_pass_until, null);
    assert.equal((db.prepare("SELECT status FROM external_actions WHERE action_id = ?").get(held.action_id) as { status: string }).status, "pending_approval");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM human_confirmations").get() as { n: number }).n, 0);
  }
});

test("loosening from /ui with Touch ID: 202 with a pending id, then the approval is recorded by human_ui and applied; an approved send tells its session", posixOnly, async (t) => {
  const helper = softwareHelper(Date.now);
  // The approval key is set up before align-d starts, so align-d pins it (D33); align-d asks it through the software
  // double, never the real helper.
  const { d, db, sup, call } = await uiDaemon(t, async (sup, base) => {
    const approval = v3ApprovalPort({ HOME: base, ALIGN_HOME: sup }, { helper, now: Date.now, platform: "darwin", io: { err: () => {} } });
    const first = await approval.confirm(passRequest(Date.now() + HOUR));
    assert.ok(!("refused" in first), JSON.stringify(first));
    return { ui: { confirm: daemonConfirmPort(ctxOf(sup), "darwin", { approval, touchId: () => true }) } };
  });
  const id = String(seedMission(db, { title: "relay-refactor-touch" }).mission_id);
  // A state read now is cached (250 ms). An approval that applies drops that cache (routes.ts changed), so the surfaces'
  // next read shows the pass however soon it comes.
  assert.equal((await call("GET", "/ui/state")).json.missions.find((x: any) => x.id === id)?.pass_until, null);
  assert.notEqual(d.ctx.ui!.cache, null, "the state is cached");
  const before = Date.now();
  const r = await call("POST", `/ui/mission/${id}/pass`, { hours: 2 });
  assert.equal(r.status, 202, r.text);
  assert.match(r.json.pending, /^cf_[0-9a-f]{16}$/);
  assert.equal(r.json.message, UI_TOUCH_ID_TEXT);
  const done = await settled(call, r.json.pending);
  assert.equal(done.status, "approved", JSON.stringify(done));
  assert.equal(done.kind, "mission_pass");
  assert.equal(d.ctx.ui!.cache, null, "the approved change dropped the cached state");
  assert.equal(typeof (await call("GET", "/ui/state")).json.missions.find((x: any) => x.id === id)?.pass_until, "number");
  assert.equal(typeof done.statement, "string");
  assert.equal("what" in done || "proof" in done, false, "never what it signs or the proof");
  const pass = db.prepare("SELECT mission_pass_until, mission_pass_set_by, mission_pass_proof_id FROM missions WHERE mission_id = ?").get(id) as Record<string, any>;
  assert.equal(pass.mission_pass_set_by, "human_ui");
  assert.ok(pass.mission_pass_until >= before + 2 * HOUR && pass.mission_pass_until <= Date.now() + 2 * HOUR);
  const proof = db.prepare("SELECT actor, method, via FROM human_confirmations WHERE confirmation_id = ?").get(pass.mission_pass_proof_id) as Record<string, unknown>;
  assert.deepEqual({ ...proof }, { actor: "human_ui", method: "touch_id", via: null });
  assert.equal(helper.calls.length, 2, "the setup window and this one");
  // The mirror lists passes while a gated lock is live (engine/lock-mirror.ts): a stricter mode from /ui is tightening.
  assert.equal((await call("POST", `/ui/mission/${id}/mode`, { mode: "gated" })).status, 200);
  assert.equal(readLockMirror(sup, Date.now())?.passes.some((p) => p.mission_id === id), true, "the hooks' offline check sees the pass");

  // Ending the pass is tightening: {hours: 0} ends it at once with 200, no window, and the lock mirror drops it.
  const end = await call("POST", `/ui/mission/${id}/pass`, { hours: 0 });
  assert.deepEqual([end.status, end.json], [200, { summary: "Mission Pass ended.", ended: true }]);
  const after = db.prepare("SELECT mission_pass_until, mission_pass_set_by, mission_pass_proof_id FROM missions WHERE mission_id = ?").get(id) as Record<string, unknown>;
  assert.deepEqual({ ...after }, { mission_pass_until: null, mission_pass_set_by: null, mission_pass_proof_id: null });
  assert.equal(readLockMirror(sup, Date.now())?.passes.some((p) => p.mission_id === id), false, "the mirror no longer lists the pass");
  assert.equal(helper.calls.length, 2, "no approval window for ending it");
  const again = await call("POST", `/ui/mission/${id}/pass`, { hours: 0 });
  assert.deepEqual([again.status, again.json], [200, { summary: "No Mission Pass was on.", ended: false }]);

  // A held send: approved, and its session is told to make the same call again.
  seedSession(db, { session_id: "ses_synthetic_touch", started_at: Date.now() - HOUR, last_active_at: Date.now() - MINUTE });
  const held = seedPendingSend(db, { session_id: "ses_synthetic_touch", ts: Date.now(), updated_at: Date.now(), approval_expires_at: Date.now() + HOUR });
  const a = await call("POST", `/ui/action/${held.action_id}/decision`, { decision: "approve" });
  assert.equal(a.status, 202, a.text);
  assert.equal((await settled(call, a.json.pending)).status, "approved");
  assert.equal((db.prepare("SELECT status FROM external_actions WHERE action_id = ?").get(held.action_id) as { status: string }).status, "approved");
  const told = db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE body = ?").get(approvedSteerText(String(held.action_id))) as { n: number } | undefined;
  assert.equal(told?.n, 1);
  assert.equal(d.ctx.ui!.pending.size, 2);
});

test("one confirmation at a time (409 busy), 30 s of cooldown after a decline or an expiry (429), none after a failure", posixOnly, async (t) => {
  for (const answer of ["decline", "expire", "fail"] as const) {
    const clock = fakeClock();
    const confirm = fakeConfirm({ mode: "touch_id", answer, hold: true });
    const { db, call } = await uiDaemon(t, { ui: { confirm, now: clock.now } });
    const id = String(seedMission(db, { title: `relay-refactor-${answer}` }).mission_id);
    const first = await call("POST", `/ui/mission/${id}/pass`, { hours: 4 });
    assert.equal(first.status, 202, first.text);
    const busy = await call("POST", `/ui/mission/${id}/pass`, { hours: 8 });
    assert.deepEqual([busy.status, busy.json], [409, { error: "busy", message: UI_CONFIRM_BUSY_TEXT }]);
    assert.equal((await call("POST", "/ui/fleet/call", { on: true })).status, 200, "tightening does not wait");
    confirm.release();
    const done = await settled(call, first.json.pending);
    assert.equal(done.status, answer === "decline" ? "declined" : answer === "expire" ? "expired" : "failed");
    const next = await call("POST", `/ui/mission/${id}/pass`, { hours: 4 });
    if (answer === "fail") {
      assert.equal(next.status, 202, "a failed answer is no reason to wait");
    } else {
      assert.equal(next.status, 429, next.text);
      assert.equal(next.json.error, "cooldown");
      assert.equal(next.json.message, UI_COOLDOWN_TEXT);
      assert.equal(next.json.retry_after_ms, UI_COOLDOWN_MS);
      clock.advance(UI_COOLDOWN_MS - 1);
      assert.equal((await call("POST", `/ui/mission/${id}/pass`, { hours: 4 })).status, 429);
      clock.advance(1);
      const later = await call("POST", `/ui/mission/${id}/pass`, { hours: 4 });
      assert.equal(later.status, 202, later.text);
      await settled(call, later.json.pending);
    }
    if (next.status === 202) await settled(call, next.json.pending);
    assert.equal((db.prepare("SELECT mission_pass_until FROM missions WHERE mission_id = ?").get(id) as { mission_pass_until: number | null }).mission_pass_until, null);
  }
});

test("a body that names who decided or when a pass ends, an hours value out of range, or anything but the schema is 400; bad ids 404; wrong methods 405", posixOnly, async (t) => {
  const clock = fakeClock();
  const confirm = fakeConfirm({ mode: "touch_id" });
  const { db, call } = await uiDaemon(t, { ui: { confirm, now: clock.now } });
  const id = String(seedMission(db, { title: "relay-refactor-bodies" }).mission_id);
  const held = seedPendingSend(db, { mission_id: id });
  const bad: [string, unknown][] = [
    [`/ui/mission/${id}/pass`, { hours: 25 }],
    [`/ui/mission/${id}/pass`, { hours: -1 }],
    [`/ui/mission/${id}/pass`, { hours: 1.5 }],
    [`/ui/mission/${id}/pass`, { hours: "24" }],
    [`/ui/mission/${id}/pass`, {}],
    [`/ui/mission/${id}/pass`, { hours: 24, until: MC_T0 + 365 * 24 * HOUR }],
    [`/ui/mission/${id}/pass`, { hours: 24, set_by: "human_cli" }],
    [`/ui/mission/${id}/mode`, { mode: "gated", set_by: "human_cli" }],
    [`/ui/mission/${id}/mode`, { mode: "lenient" }],
    [`/ui/mission/${id}/mode`, { mode: "gated", expires_at: null }],
    [`/ui/mission/${id}/pause`, { actor: "human_cli" }],
    [`/ui/mission/${id}/resume`, { actor: "human_cli" }],
    [`/ui/action/${held.action_id}/decision`, { decision: "approve", approved_by: "human_cli" }],
    [`/ui/action/${held.action_id}/decision`, { decision: "maybe" }],
    ["/ui/fleet/call", { on: true, actor: "human_cli" }],
    ["/ui/fleet/call", { on: "yes" }],
    ["/ui/fleet/call", "{ not json"],
    ["/ui/fleet/call", "[]"],
  ];
  for (const [p, body] of bad) {
    const r = await call("POST", p, body);
    assert.equal(r.status, 400, `${p} ${JSON.stringify(body)}: ${r.text}`);
    assert.equal(typeof r.json.error, "string");
  }
  const big = await call("POST", "/ui/fleet/call", JSON.stringify({ on: true, pad: "x".repeat(UI_BODY_MAX) }));
  assert.equal(big.status, 413);
  for (const p of ["/ui/mission/ms_short/pass", "/ui/mission/MS_0000AAAA0000BBBB/pause", "/ui/action/ea_zz/decision", "/ui/confirm/cf_123", "/ui/confirm/cf_0000000000000000", "/ui/mission/ms_0000aaaa0000bbbb/other"]) {
    const r = await call(p.startsWith("/ui/confirm") ? "GET" : "POST", p, p.startsWith("/ui/confirm") ? undefined : {});
    assert.equal(r.status, 404, p);
  }
  for (const [method, p] of [["GET", "/ui/fleet/call"], ["POST", "/ui/state"], ["DELETE", `/ui/mission/${id}/pass`], ["PUT", "/ui/open"], ["POST", `/ui/mission/${id}/handoff`]] as const) {
    assert.equal((await call(method, p, method === "POST" ? {} : undefined)).status, 405, `${method} ${p}`);
  }
  // None of it changed anything or asked anyone.
  assert.equal(confirm.requests.length, 0);
  assert.equal(readFleet(db).on_a_call, false);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM scope_modes").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT mission_pass_until FROM missions WHERE mission_id = ?").get(id) as { mission_pass_until: number | null }).mission_pass_until, null);
});

/**
 * The /ui handler on a plain loopback server with a hand-made context: the Windows answers without a Windows align-d
 * (and, with `platform` and `confirm`, any other platform's).
 */
async function windowsUi(t: test.TestContext, o: { slack?: boolean; platform?: NodeJS.Platform; confirm?: UiConfirmPort } = {}) {
  const { db, home } = tmpDb();
  if (o.slack) writeSlackConfig(home, slackConfig());
  const clock = fakeClock();
  const platform = o.platform ?? "win32";
  const ctx = {
    db, layout: { home }, verifier: fakeVerifier(), platform, service: { guardrails: true, steering: true, wake: false },
    track: <T>(p: Promise<T>) => p, ui: null, missionOff: () => null,
  } as unknown as DaemonContext;
  ctx.ui = createUiRuntime({ confirm: o.confirm ?? daemonConfirmPort(ctx, platform, { now: clock.now }), home, perms: permsFor(process.platform), now: clock.now });
  const server = http.createServer((req, res) => void handleUi(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), ctx, "socket"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
  const port = (server.address() as net.AddressInfo).port;
  return { db, home, ctx, rt: ctx.ui as UiRuntime, call: (method: string, p: string, body?: unknown) => request(port, method, p, body) };
}

test("stopUi (the first step of align-d's close): a waiting confirmation fails at once and every later /ui request is 503", async (t) => {
  const confirm = fakeConfirm({ mode: "touch_id", hold: true });
  const w = await windowsUi(t, { platform: "darwin", confirm });
  const id = String(seedMission(w.db, { title: "relay-refactor-stop" }).mission_id);
  const waiting = await w.call("POST", `/ui/mission/${id}/pass`, { hours: 2 });
  assert.equal(waiting.status, 202, waiting.text);
  stopUi(w.rt);
  const p = w.rt.pending.get(waiting.json.pending)!;
  assert.deepEqual([p.status, p.message], ["failed", UI_STOPPED_TEXT]);
  for (const [method, path_, body] of [["GET", "/ui/state", undefined], ["POST", "/ui/fleet/call", { on: true }], ["GET", `/ui/confirm/${p.id}`, undefined]] as const) {
    const r = await w.call(method, path_, body);
    assert.deepEqual([r.status, r.json], [503, { error: "Supervisor is stopping." }], `${method} ${path_}`);
  }
  // The person's answer after that changes nothing.
  confirm.release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p.status, "failed");
  assert.equal(readFleet(w.db).on_a_call, false);
  assert.equal((w.db.prepare("SELECT mission_pass_until FROM missions WHERE mission_id = ?").get(id) as { mission_pass_until: number | null }).mission_pass_until, null);
});

test("on Windows /ui loosening is 409 with no command (none), or with the command and the same Windows text (remote_only); a call and an endless lock are refused", async (t) => {
  const w = await windowsUi(t);
  const id = String(seedMission(w.db, { title: "relay-refactor-win" }).mission_id);
  const state = await w.call("GET", "/ui/state");
  assert.deepEqual([state.json.host.platform, state.json.host.confirm], ["win32", "none"]);
  const pass = await w.call("POST", `/ui/mission/${id}/pass`, { hours: 4 });
  assert.deepEqual([pass.status, pass.json], [409, { error: "person_confirmation_needed", confirm: "none", command: null, argv: null, message: UI_WINDOWS_CONFIRM_TEXT }]);
  // Nothing could end a call on Windows (D21), so it is not started.
  assert.deepEqual([(await w.call("POST", "/ui/fleet/call", { on: true })).json], [{ error: FLEET_WIN32_TEXT }]);
  assert.equal(readFleet(w.db).on_a_call, false);
  // A lock from /ui is an agent's, which ends after the agent time on every platform, so it has the end time a Windows
  // lock needs (D21). The person's own lock there is the terminal command with --ttl.
  const mode = await w.call("POST", `/ui/mission/${id}/mode`, { mode: "design_only" });
  assert.equal(mode.status, 200, mode.text);
  assert.equal(mode.json.summary, `This mission is set to design only for 2 hours. For a lock of your own with the end time you choose, run align mode design-only --scope mission --target ${id} --ttl 8h in your own terminal.`);
  assert.deepEqual(mode.json.argv, ["mode", "design-only", "--scope", "mission", "--target", id, "--ttl", "8h"]);
  const row = w.db.prepare("SELECT mode, set_by, expires_at FROM scope_modes WHERE mode_id = ?").get(mode.json.mode_id) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { mode: "design_only", set_by: "agent_cli", expires_at: mode.json.expires_at });
  assert.ok(typeof row.expires_at === "number", "it ends");
  // Tightening that needs no end time still runs there.
  assert.equal((await w.call("POST", `/ui/mission/${id}/pass`, { hours: 0 })).status, 200);
  assert.equal((await w.call("POST", `/ui/mission/${id}/pause`, {})).status, 200);

  const r = await windowsUi(t, { slack: true });
  const rid = String(seedMission(r.db, { title: "relay-refactor-win-remote" }).mission_id);
  assert.equal((await r.call("GET", "/ui/state")).json.host.confirm, "remote_only");
  const remote = await r.call("POST", `/ui/mission/${rid}/pass`, { hours: 4 });
  assert.equal(remote.status, 409);
  assert.deepEqual(remote.json, { error: "person_confirmation_needed", confirm: "remote_only", command: `align mission pass ${rid} 4h`, argv: ["mission", "pass", rid, "4h"], message: UI_WINDOWS_CONFIRM_TEXT });
});

test("the MCP tool, resource and prompt listings are byte-equal with /ui on and off", posixOnly, async (t) => {
  const on = await uiDaemon(t, { ui: { confirm: fakeConfirm({ mode: "terminal" }) } });
  const off = await uiDaemon(t, { ui: false });
  // What each listing must hold, so two identical failures can never pass: the private socket serves observation
  // mode, and mission mode is off here (no mission-mode.json), so the mission profile has the default tools only.
  const tools: Record<string, string[]> = { "": toolsFor("supervisor", true, false), "?profile=mission": toolsFor("mission", true, false), "?role=worker": toolsFor("worker", true, false) };
  assert.ok(tools[""].length > 0 && tools["?profile=mission"].length === tools[""].length, "the expected listings are not empty");
  for (const method of ["tools/list", "resources/list", "prompts/list"]) {
    for (const q of ["", "?profile=mission", "?role=worker"]) {
      const body = { jsonrpc: "2.0", id: 1, method };
      const a = await on.call("POST", `/mcp${q}`, body);
      const b = await off.call("POST", `/mcp${q}`, body);
      assert.equal(a.status, 200, `${method}${q}: ${a.text}`);
      assert.equal(a.status, b.status, `${method}${q}`);
      assert.equal(a.text, b.text, `${method}${q}`);
      assert.doesNotMatch(a.text, /\/ui\b|ui_state|launch/, `${method}${q}`);
      const json = JSON.parse(a.text) as { result?: { tools?: { name: string }[] }; error?: { code: number } };
      if (method === "tools/list") {
        assert.ok(json.result && Array.isArray(json.result.tools), `${method}${q}: ${a.text.slice(0, 200)}`);
        assert.deepEqual(json.result.tools.map((x) => x.name), tools[q], `${method}${q}`);
      } else {
        // This server lists no resources or prompts: both daemons must give the same JSON-RPC "method not found".
        assert.equal(json.error?.code, -32601, `${method}${q}: ${a.text.slice(0, 200)}`);
      }
    }
  }
});

test("GET /ui/state reads ctx.remoteUrls.lookup contract, validates URLs, and rejects untrusted origins", async (t) => {
  const w = await windowsUi(t, { platform: "darwin", confirm: fakeConfirm({ mode: "terminal" }) });
  const id = String(seedMission(w.db, { title: "remote-contract-mission" }).mission_id);
  const badId = String(seedMission(w.db, { title: "remote-untrusted-mission" }).mission_id);
  (w.ctx as { remoteUrls?: { lookup(missionId: string, launchId?: string | null): string | null } }).remoteUrls = {
    lookup(missionId) {
      if (missionId === id) return "https://claude.ai/code/session_syn_contract";
      if (missionId === badId) return "https://evil.example.test/phish";
      return null;
    },
  };
  const r = await w.call("GET", "/ui/state");
  assert.equal(r.status, 200, r.text);
  const mGood = r.json.missions.find((x: any) => x.id === id);
  const mBad = r.json.missions.find((x: any) => x.id === badId);
  assert.equal(mGood?.remote_url, "https://claude.ai/code/session_syn_contract");
  assert.equal(mBad?.remote_url, undefined);
});

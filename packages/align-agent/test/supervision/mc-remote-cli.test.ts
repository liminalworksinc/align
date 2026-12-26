// align remote slack setup | status | test | off, and align mission failover (PLAN PR 5 task 10), against a SYNTHETIC
// supervision home in a temporary folder. Every token, workspace, channel, user, mission, session and harness state in
// this file is synthetic. Slack is a recording fetch that answers from a script; the approval window is a fake port,
// or, for the runs of the real CLI under a pseudo-terminal, a key the terminal cannot use; the wake port records what
// it is asked to run and runs nothing. Nothing connects to a host and no outside program runs.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADVANCED_HELP, commandHelp, HELP } from "../../src/commands/common.ts";
import { REMOTE_TEST_TOO_SOON_TEXT, startDaemon } from "../../src/supervision/daemon.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import {
  confirmationCovers, needsKeyText, notEnrolledHint, recordConfirmation, relaxStatement, relaxWhat, v3ApprovalPort, windowsOverrideText,
} from "../../src/supervision/engine/confirm.ts";
import { clearDispatchMemory, type FailoverDispatch } from "../../src/supervision/engine/dispatch.ts";
import {
  AGENT_SHELL_NOTE, autoFailoverConfirmed, autoFailoverOn, decideFailover, failoverCard, failoverHoldBinding, failoverHoldRequest, HELD_BY_PERSON_TEXT, openFailover,
  setAutoFailover, type FailoverRow,
} from "../../src/supervision/engine/failover.ts";
import { badgeCounts, enqueueNotification, markSent, openAlerts, planDelivery } from "../../src/supervision/engine/notify.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { findOnPath, withWakePath } from "../../src/supervision/engine/wake.ts";
import { LOCK_OWN, lockOwnCommand } from "../../src/supervision/engine/own-args.ts";
import { layout, localId } from "../../src/shared/layout.ts";
import { mcMain } from "../../src/supervision/mc-cli.ts";
import { PASS_USAGE } from "../../src/supervision/locks-cli.ts";
import { SUPERVISE_USAGE } from "../../src/supervision/cli.ts";
import { CLEAN_USAGE } from "../../src/supervision/clean-cli.ts";
import { FOCUS_USAGE } from "../../src/supervision/focus-cli.ts";
import { OPEN_USAGE } from "../../src/supervision/ui-cli.ts";
import { TOP_USAGE } from "../../src/supervision/ui/tui.ts";
import { UPDATE_USAGE } from "../../src/supervision/update-cli.ts";
import { WATCH_USAGE } from "../../src/supervision/watch-cli.ts";
import { McStop, personOnlyText, PERSON_ONLY_HINT } from "../../src/supervision/mc-person.ts";
import {
  CLI_PUSH_WAIT_MS, FAILOVER_SERVICE_DOWN_TEXT, HOLD_CHANGED_TEXT, MISSION_USAGE, NOTHING_TO_SWITCH_TEXT, UNKNOWN_MISSION, failoverAutoRequest, failoverAutoSha256, missionCommand,
  type MissionDeps,
} from "../../src/supervision/mission-cli.ts";
import { isRemoteEscalateEnabled, REMOTE_ESCALATE_BINDING_PREFIX, remoteEscalateConfirmed, SLACK_APPROVERS_MAX, SLACK_SETUP_UNCONFIRMED_TEXT, readSlackConfig, remoteDir, slackConfigFile, slackSetupSha256, writeSlackConfig } from "../../src/supervision/remote/config.ts";
import { remoteEscalateCommand } from "../../src/supervision/relay-afk-cli.ts";
import { getLaunch, listLaunches } from "../../src/supervision/engine/launch.ts";
import {
  APP_TOKEN_REFUSED_TEXT, BOT_TOKEN_REFUSED_TEXT, NO_PROMPT_TEXT, REMOTE_USAGE, SERVICE_DOWN_TEXT, SETUP_DONE_TEXT, SLACK_APP_STEPS, SLACK_UNREACHABLE_TEXT,
  daemonHealth, remoteCommand, setupRequest, type RemoteCliDeps, type SlackSetup,
} from "../../src/supervision/remote-cli.ts";
import { slackFactory } from "../../src/supervision/remote/slack.ts";
import { SLACK_WENT_OFF_BODY, SLACK_WENT_OFF_TITLE } from "../../src/supervision/remote/remote-text.ts";
import { newWatchdogState, reloadRemote, REMOTE_NOT_SET_UP_TEXT, remoteSetupConfirmed } from "../../src/supervision/workers/watchdog.ts";
import { fakeDaemon, fakePorts, fakeWake } from "./mc-support/fake-ports.ts";
import { APP_TOKEN, APPROVER, BOT_TOKEN, CHANNEL, SOCKET_URL, TEAM, fakeSlack, slackConfig } from "./mc-support/fake-slack.ts";
import { fakeApprovalPort, fakeVerifier, MC_T0, missionIdFor, seedMission, seedSession, type FakeApprovalPort } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv, SHIMS_DIR } from "./mc-support/no-network.ts";
import { isSafeStatement } from "../../src/supervision/v3/statement.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");
const NOW = MC_T0;
const MIN = 60_000;
const HOUR = 60 * MIN;
const SECOND_APPROVER = "U0TEST0002";
const SETUP = ["slack", "setup", "--channel", CHANNEL, "--allow", APPROVER];
const PERSON_ONLY = (what: string) => `align: ${what} can only be run by a person in their own terminal. Run this command yourself in a terminal; an agent can't run it.\n`;
const posixOnly = { skip: process.platform === "win32" ? "private sockets and script(1) need POSIX (no Windows runner)" : false };

test.beforeEach(() => {
  clearMissionCaches();
  clearDispatchMemory();
});

interface Lab { root: string; home: string; sup: string; env: NodeJS.ProcessEnv }

/** A temporary machine: a home folder and the path of its supervision home, which is not created. */
function lab(t: { after: (fn: () => void) => void }): Lab {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-remote-cli-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  return { root, home, sup, env: { HOME: home, ALIGN_HOME: sup } };
}

/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

interface Ran { code: number; out: string; err: string }

/** Run `align remote <argv>` as a person on a Mac with no background service, unless `over` says otherwise. */
async function remote(l: Lab, argv: string[], over: RemoteCliDeps = {}): Promise<Ran> {
  const o = { out: "", err: "" };
  const code = await remoteCommand(argv, l.env, {
    out: (s) => void (o.out += s), err: (s) => void (o.err += s), now: () => NOW, personPresent: true, platform: "darwin",
    health: async () => null,
    post: async () => {
      throw new Error("synthetic: nothing answers at the socket");
    },
    ...over,
  });
  return { code, ...o };
}

interface SlackCall { url: string; method: string; http: string | undefined; auth: string | undefined; redirect: unknown; body: unknown }
type SlackScript = Record<string, unknown>;

/** A fetch that answers Slack Web API methods from `script` (a body, or a function that throws) and records each call. */
function slackFetch(script: SlackScript) {
  const calls: SlackCall[] = [];
  const doFetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, http: init.method, auth: headers.authorization, redirect: init.redirect, body: init.body });
    const answer = script[method];
    if (typeof answer === "function") return (answer as () => Response)();
    if (answer === undefined) throw new Error(`synthetic Slack: no answer for ${method}`);
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: doFetch, calls };
}

const SLACK_OK: SlackScript = { "auth.test": { ok: true, team_id: TEAM, user_id: "U0BOT00001", team: "synthetic-team" }, "apps.connections.open": { ok: true, url: SOCKET_URL } };

interface SetupRig {
  deps: RemoteCliDeps;
  port: FakeApprovalPort;
  slack: ReturnType<typeof slackFetch>;
  questions: string[];
  /** How many approvals had been asked for when each prompt was shown. */
  approvalsAtPrompt: number[];
}

/** Everything `setup` reaches outside itself, as fakes: the approval window, the hidden prompt and Slack. */
function rig(o: { typed?: (string | null)[]; script?: SlackScript; port?: FakeApprovalPort } = {}): SetupRig {
  const typed = [...(o.typed ?? [APP_TOKEN, BOT_TOKEN])];
  const port = o.port ?? fakeApprovalPort({ now: () => NOW });
  const slack = slackFetch(o.script ?? SLACK_OK);
  const questions: string[] = [];
  const approvalsAtPrompt: number[] = [];
  const prompt = async (question: string): Promise<string | null> => {
    questions.push(question);
    approvalsAtPrompt.push(port.requests.length);
    return typed.length ? typed.shift()! : null;
  };
  return { deps: { prompt, fetch: slack.fetch, approvalPort: port, verifier: fakeVerifier() }, port, slack, questions, approvalsAtPrompt };
}

const noToken = (r: Ran, label = ""): void => {
  for (const text of [r.out, r.err]) {
    assert.equal(text.includes(APP_TOKEN), false, `${label}: the app-level token is never printed`);
    assert.equal(text.includes(BOT_TOKEN), false, `${label}: the bot token is never printed`);
    // Nor any part of one: only the words "starts with xapp-" and "starts with xoxb-" name a prefix.
    assert.doesNotMatch(text, /xapp-1|xoxb-0|A0TEST|0000-TEST|synthetic0000/, label);
  }
};

/** What a setup with these approvers asks the person to confirm (the synthetic workspace, channel and tokens). */
const setupOf = (approvers: string[] = [APPROVER], over: Partial<SlackSetup> = {}): SlackSetup =>
  ({ team_id: TEAM, channel_id: CHANNEL, allowed_user_ids: approvers, app_token: APP_TOKEN, bot_token: BOT_TOKEN, ...over });

/** Whether align-d, with this verifier, would use the settings file of `sup` as it is now (verify on read). */
const serviceAccepts = (sup: string, verifier = fakeVerifier()): boolean => {
  const set = slackFactory(fakeSlack().deps)(sup);
  const db = openDb(path.join(sup, "align.db"));
  try {
    return set.config.length === 1 && set.config[0].enabled && remoteSetupConfirmed({ db, verifier: { current: verifier } }, set.config[0]);
  } finally {
    db.close();
  }
};

const confirmations = (sup: string): Record<string, unknown>[] => {
  const db = openDb(path.join(sup, "align.db"));
  try {
    return db.prepare("SELECT kind, what, actor, bound_to FROM human_confirmations ORDER BY created_at, confirmation_id").all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};

// ---- align remote slack setup ----------------------------------------------------------------------------------------

test("setup from an agent's shell is refused with the person-only text: no file, no approval, no prompt and no call to Slack", async (t) => {
  const l = lab(t);
  const s = rig();
  const r = await remote(l, SETUP, { ...s.deps, personPresent: false });
  assert.deepEqual(r, { code: 1, out: "", err: PERSON_ONLY("align remote slack setup") });
  // An agent is told only that, whatever its arguments are.
  const bare = await remote(l, ["slack", "setup"], { ...s.deps, personPresent: false });
  assert.deepEqual(bare, { code: 1, out: "", err: PERSON_ONLY("align remote slack setup") });
  assert.deepEqual([s.slack.calls.length, s.questions.length, s.port.requests.length], [0, 0, 0]);
  assert.equal(fs.existsSync(l.sup), false, "nothing was created");
});

test("setup as a person: the tokens are typed at a prompt, Slack is asked twice, the approval covers exactly what is saved, and the private settings file names it", async (t) => {
  const l = lab(t);
  const s = rig();
  const r = await asTerminal(() => remote(l, SETUP, s.deps));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  noToken(r, "setup");
  assert.equal(r.out.includes(SOCKET_URL), false, "the socket address Slack returned is thrown away");
  assert.ok(r.out.startsWith(`${SLACK_APP_STEPS}\n`), "the Slack app settings to turn on are listed before the prompts");
  for (const step of ["Socket Mode", "Interactivity", "chat:write", "connections:write"]) assert.ok(SLACK_APP_STEPS.includes(step), step);
  assert.ok(r.out.endsWith(`Slack: set up (team ${TEAM}, channel ${CHANNEL}, 1 approver)\n${SETUP_DONE_TEXT}\n`));
  assert.equal(SETUP_DONE_TEXT, "Slack is set up. Align picks this up within a minute. Run `align remote slack test` to try a button.");

  // The approval: one request, asked once everything it covers is known (the workspace Slack named for the bot
  // token, the channel, the approvers and both tokens), so it is asked after the tokens were typed and checked.
  assert.deepEqual(s.port.requests, [setupRequest(setupOf())]);
  assert.deepEqual(s.approvalsAtPrompt, [0, 0]);
  assert.deepEqual(s.questions, ["App-level token (starts with xapp-; it is not shown): ", "Bot token (starts with xoxb-; it is not shown): "]);
  const request = s.port.requests[0];
  assert.equal(request.what, relaxWhat("cli_override", { command: "remote_setup", target: CHANNEL, sha256: slackSetupSha256(slackConfig()) }));
  assert.equal(
    request.statement,
    `Connect Align to the Slack workspace ${TEAM}? Alerts and approval cards go to its channel ${CHANNEL}. This Slack user can then deny held sends, pause sessions, approve a held command whose card shows all of it, and move a stopped mission to another coding app from Slack: ${APPROVER}.`,
  );
  assert.equal(isSafeStatement(relaxStatement(request.statement)), true, "the approval window shows it as written");
  assert.doesNotMatch(request.statement, /[\u2013\u2014]|xapp|xoxb|harness/);
  assert.deepEqual(confirmations(l.sup), [{ kind: "cli_override", what: request.what, actor: "human_cli", bound_to: `remote_setup:${CHANNEL}` }]);

  // Slack: the bot token to auth.test, then the app-level token to apps.connections.open. Nothing else.
  assert.deepEqual(s.slack.calls, [
    { url: "https://slack.com/api/auth.test", method: "auth.test", http: "POST", auth: `Bearer ${BOT_TOKEN}`, redirect: "error", body: "" },
    { url: "https://slack.com/api/apps.connections.open", method: "apps.connections.open", http: "POST", auth: `Bearer ${APP_TOKEN}`, redirect: "error", body: "" },
  ]);

  // The file: private, in a private folder, with the workspace Slack named and the id of the approval (B10 rule 5).
  const file = slackConfigFile(l.sup);
  assert.equal(file, path.join(l.sup, "remote", "slack.json"));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(remoteDir(l.sup)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(l.sup).mode & 0o777, 0o700);
  }
  const db = openDb(path.join(l.sup, "align.db"));
  const proof = String((db.prepare("SELECT confirmation_id AS id FROM human_confirmations").get() as { id: string }).id);
  db.close();
  assert.match(proof, /^hc_[0-9a-f]{16,}$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    v: 1, enabled: true, app_token: APP_TOKEN, bot_token: BOT_TOKEN, team_id: TEAM, channel_id: CHANNEL, allowed_user_ids: [APPROVER], created_at: NOW, proof_id: proof,
  });
  assert.equal(readSlackConfig(l.sup).state, "ok");
  if (process.platform !== "win32") assert.equal(serviceAccepts(l.sup), true, "the background service accepts these settings: the approval covers them");
});

test("the background service uses the Slack settings only while the newest setup approval covers them", posixOnly, async (t) => {
  const l = lab(t);
  const first = rig();
  assert.equal((await asTerminal(() => remote(l, SETUP, first.deps))).code, 0);
  const file = slackConfigFile(l.sup);
  const confirmed = fs.readFileSync(file, "utf8");
  const cfg = JSON.parse(confirmed) as Record<string, unknown>;
  const plant = (over: Record<string, unknown>): void => fs.writeFileSync(file, JSON.stringify({ ...cfg, ...over }), { mode: 0o600 });
  assert.equal(serviceAccepts(l.sup), true);

  // Another program rewrites the file: one more approver, another workspace, another channel, another app's tokens,
  // or no approval id at all. None of them is covered by what the person signed.
  for (const [what, over] of [
    ["one more approver", { allowed_user_ids: [APPROVER, "U0OUTSIDE1"] }], ["another approver", { allowed_user_ids: ["U0OUTSIDE1"] }], ["another workspace", { team_id: "T0OUTSIDE1" }],
    ["another channel", { channel_id: "C0OUTSIDE1" }], ["another app-level token", { app_token: `${APP_TOKEN}9` }], ["another bot token", { bot_token: `${BOT_TOKEN}9` }],
    ["no approval id", { proof_id: null }], ["an approval id that names nothing", { proof_id: "hc_0123456789abcdef" }],
  ] as const) {
    plant(over);
    assert.equal(readSlackConfig(l.sup).state, "ok", `${what}: the file is still a valid settings file`);
    assert.equal(serviceAccepts(l.sup), false, what);
  }
  // Another approval of the person (here: for a failover switch) does not stand in for a setup approval.
  const db = openDb(path.join(l.sup, "align.db"));
  const other = failoverAutoRequest({ mission_id: missionIdFor("slack-proof"), title: "synthetic mission" });
  const signed = await fakeApprovalPort({ now: () => NOW }).confirm(other);
  assert.ok(!("refused" in signed));
  const id = recordConfirmation(db, other, signed, "human_cli", null, fakeVerifier(), NOW);
  db.close();
  plant({ proof_id: id });
  assert.equal(serviceAccepts(l.sup), false, "an approval for another command");
  // A verifier that does not hold the person's key (a key swapped under align-d, D33) accepts nothing.
  fs.writeFileSync(file, confirmed, { mode: 0o600 });
  assert.equal(serviceAccepts(l.sup), true, "written back exactly as confirmed");
  assert.equal(serviceAccepts(l.sup, fakeVerifier({ deviceId: "dev_synthetic_other" })), false);
  assert.equal(serviceAccepts(l.sup, fakeVerifier({ deviceId: null })), false);

  // The person sets Slack up again with another approver: the new file verifies, and the earlier file written back
  // does not (its approval is revoked and is no longer the newest setup).
  const second = rig({ port: fakeApprovalPort({ now: () => NOW + MIN }) });
  assert.equal((await asTerminal(() => remote(l, ["slack", "setup", "--channel", CHANNEL, "--allow", SECOND_APPROVER], { ...second.deps, now: () => NOW + MIN }))).code, 0);
  assert.equal(serviceAccepts(l.sup), true);
  assert.deepEqual(confirmations(l.sup).filter((c) => String(c.what).includes("remote_setup")).map((c) => c.bound_to).sort(), [`remote_setup:${CHANNEL}`, `revoked:remote_setup:${CHANNEL}`]);
  const newer = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, confirmed, { mode: 0o600 });
  assert.equal(serviceAccepts(l.sup), false, "an earlier setup written back");
  fs.writeFileSync(file, newer, { mode: 0o600 });
  assert.equal(serviceAccepts(l.sup), true);

  // Off revokes the approval: the same file with the switch written back on is not used.
  assert.equal((await remote(l, ["slack", "off"], { personPresent: false })).code, 0);
  const off = readSlackConfig(l.sup);
  assert.ok(off.state === "ok");
  assert.deepEqual([off.cfg.enabled, off.cfg.proof_id], [false, null]);
  fs.writeFileSync(file, newer, { mode: 0o600 });
  assert.equal(serviceAccepts(l.sup), false, "the settings from before `off`, written back");
  assert.deepEqual(confirmations(l.sup).map((c) => c.bound_to).filter((b) => b === `remote_setup:${CHANNEL}`), []);
  const status = await remote(l, ["slack", "status"]);
  assert.match(status.out, /^Slack: set up \(team /);
  // A file that names no approval is said by status itself, with what to do.
  plant({ proof_id: null });
  const bare = await remote(l, ["slack", "status"]);
  assert.ok(bare.out.includes(`\nApproval: none. ${SLACK_SETUP_UNCONFIRMED_TEXT}\n`), bare.out);
  assert.equal(SLACK_SETUP_UNCONFIRMED_TEXT, "The Slack settings on this computer are not the ones you confirmed with your approval key, so Align is not using Slack. Run `align remote slack setup` again.");
});

test("setup with several approvers binds the approval to the sorted list; another list, channel, workspace or token is another approval", async (t) => {
  const l = lab(t);
  const s = rig();
  const r = await asTerminal(() => remote(l, ["slack", "setup", `--allow=${SECOND_APPROVER}, ${APPROVER},${SECOND_APPROVER}`, "--channel", CHANNEL], s.deps));
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.endsWith(`Slack: set up (team ${TEAM}, channel ${CHANNEL}, 2 approvers)\n${SETUP_DONE_TEXT}\n`));
  const read = readSlackConfig(l.sup);
  assert.ok(read.state === "ok");
  assert.deepEqual(read.cfg.allowed_user_ids, [APPROVER, SECOND_APPROVER], "sorted, each once");
  const both = setupRequest(setupOf([SECOND_APPROVER, APPROVER]));
  assert.deepEqual(s.port.requests, [both]);
  assert.match(both.statement, new RegExp(`These Slack users can then deny held sends, .*: ${APPROVER}, ${SECOND_APPROVER}\\.$`));
  assert.equal(setupRequest(setupOf([APPROVER, SECOND_APPROVER])).what, both.what, "the order typed does not matter");
  assert.notEqual(setupRequest(setupOf([APPROVER])).what, both.what);
  assert.notEqual(setupRequest(setupOf([APPROVER, SECOND_APPROVER], { channel_id: "C0TEST0002" })).what, both.what);
  assert.notEqual(setupRequest(setupOf([APPROVER, SECOND_APPROVER], { team_id: "T0OTHER001" })).what, both.what);
  assert.notEqual(setupRequest(setupOf([APPROVER, SECOND_APPROVER], { bot_token: `${BOT_TOKEN}9` })).what, both.what);
  assert.notEqual(setupRequest(setupOf([APPROVER, SECOND_APPROVER], { app_token: `${APP_TOKEN}9` })).what, both.what);
  // The recorded approval covers this setup and no other.
  const db = openDb(path.join(l.sup, "align.db"));
  try {
    const id = String((db.prepare("SELECT confirmation_id AS id FROM human_confirmations").get() as { id: string }).id);
    assert.equal(read.cfg.proof_id, id, "the settings file names the approval");
    const covers = (channel: string, ids: string[]) => confirmationCovers(db, s.deps.verifier!, id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === "remote_setup" && o.target === channel && o.sha256 === slackSetupSha256(setupOf(ids, { channel_id: channel }));
    });
    assert.equal(covers(CHANNEL, [APPROVER, SECOND_APPROVER]), true);
    assert.equal(covers(CHANNEL, [APPROVER]), false);
    assert.equal(covers("C0TEST0002", [APPROVER, SECOND_APPROVER]), false);
  } finally {
    db.close();
  }
});

test("a token of the wrong shape exits 2 before Slack is asked anything, and what was typed is never printed", async (t) => {
  const cases: [string, (string | null)[], RegExp][] = [
    ["a bot token where the app-level token goes", [BOT_TOKEN, BOT_TOKEN], /^align: That is not an app-level token: one starts with xapp- /],
    ["an app-level token with a space", [`${APP_TOKEN} extra`, BOT_TOKEN], /^align: That is not an app-level token/],
    ["an app-level token where the bot token goes", [APP_TOKEN, APP_TOKEN], /^align: That is not a bot token: one starts with xoxb- /],
    ["an empty bot token", [APP_TOKEN, ""], /^align: That is not a bot token/],
    ["a token that is too short", ["xapp-1", BOT_TOKEN], /^align: That is not an app-level token/],
  ];
  for (const [label, typed, first] of cases) {
    const l = lab(t);
    const s = rig({ typed });
    const r = await asTerminal(() => remote(l, SETUP, s.deps));
    assert.equal(r.code, 2, `${label}: ${r.err}`);
    assert.match(r.err, first, label);
    assert.ok(r.err.endsWith("Nothing was saved, and Slack was not asked anything.\n"), label);
    assert.equal(r.err.includes("usage:"), false, `${label}: not a mistake in the command line, so no usage text`);
    noToken(r, label);
    assert.equal(s.slack.calls.length, 0, `${label}: no fetch`);
    assert.equal(readSlackConfig(l.sup).state, "absent", label);
    // Stopped before there was anything to confirm: no approval was asked for and nothing was created.
    assert.equal(s.port.requests.length, 0, label);
    assert.equal(fs.existsSync(l.sup), false, label);
  }
  // No terminal to ask at.
  const l = lab(t);
  const s = rig({ typed: [null] });
  const r = await asTerminal(() => remote(l, SETUP, s.deps));
  assert.deepEqual([r.code, r.err], [1, `align: ${NO_PROMPT_TEXT} Run this command yourself in a terminal. Nothing was saved.\n`]);
  assert.equal(s.slack.calls.length, 0);
  assert.equal(readSlackConfig(l.sup).state, "absent");
});

test("a token Slack does not accept exits 1 with a plain sentence, saves nothing and shows only a Slack error code", async (t) => {
  const run = async (script: SlackScript) => {
    const l = lab(t);
    const s = rig({ script });
    const r = await asTerminal(() => remote(l, SETUP, s.deps));
    noToken(r);
    assert.equal(readSlackConfig(l.sup).state, "absent");
    assert.deepEqual([s.port.requests.length, fs.existsSync(l.sup)], [0, false], "no approval is asked for a setup that Slack did not accept, and nothing is created");
    return { r, calls: s.slack.calls.map((c) => c.method) };
  };
  const badBot = await run({ ...SLACK_OK, "auth.test": { ok: false, error: "invalid_auth" } });
  assert.equal(badBot.r.code, 1);
  assert.equal(BOT_TOKEN_REFUSED_TEXT, "Slack did not accept the bot token.");
  assert.equal(badBot.r.err, "align: Slack did not accept the bot token. Slack said: invalid_auth. Copy the Bot User OAuth Token from your Slack app's OAuth & Permissions page. Nothing was saved.\n");
  assert.deepEqual(badBot.calls, ["auth.test"], "the app-level token is not sent after the bot token failed");

  const badApp = await run({ ...SLACK_OK, "apps.connections.open": { ok: false, error: "missing_scope" } });
  assert.equal(badApp.r.code, 1);
  assert.equal(badApp.r.err, `align: ${APP_TOKEN_REFUSED_TEXT} Slack said: missing_scope. It needs the scope connections:write, and Socket Mode must be on for the app. Nothing was saved.\n`);
  assert.deepEqual(badApp.calls, ["auth.test", "apps.connections.open"]);

  // An error that is not a Slack error code (here: one that repeats the token) is not shown at all.
  const echo = await run({ ...SLACK_OK, "auth.test": { ok: false, error: `bad token ${BOT_TOKEN}` } });
  assert.equal(echo.r.err, "align: Slack did not accept the bot token. Copy the Bot User OAuth Token from your Slack app's OAuth & Permissions page. Nothing was saved.\n");
  const notJson = await run({ ...SLACK_OK, "auth.test": "<html>synthetic gateway page</html>" });
  assert.match(notJson.r.err, /^align: Slack did not accept the bot token\. Copy the Bot User OAuth Token/);
  // Slack cannot be reached: the fetch throws (here with the token in its message, which is never repeated).
  const down = await run({ "auth.test": () => { throw new Error(`synthetic network failure for Bearer ${BOT_TOKEN}`); } });
  assert.deepEqual([down.r.code, down.r.err], [1, `align: ${SLACK_UNREACHABLE_TEXT}\n`]);
  // An answer that names no workspace.
  const noTeam = await run({ ...SLACK_OK, "auth.test": { ok: true, team_id: "not a team" } });
  assert.deepEqual([noTeam.r.code, noTeam.r.err], [1, "align: Slack did not say which workspace the bot token belongs to. Nothing was saved.\n"]);
  assert.deepEqual(noTeam.calls, ["auth.test"]);
});

test("setup without the approval saves nothing; on Windows or from an agent's shell it stops before any prompt or call to Slack", async (t) => {
  for (const refuse of ["cancelled", "not_enrolled", "invalid"] as const) {
    const l = lab(t);
    const s = rig({ port: fakeApprovalPort({ refuse, now: () => NOW }) });
    const r = await asTerminal(() => remote(l, SETUP, s.deps));
    assert.equal(r.code, 1, refuse);
    assert.ok(r.err.startsWith(`align: ${needsKeyText("align remote slack setup")} `), `${refuse}: ${r.err}`);
    noToken(r, refuse);
    // The approval is the last step, asked once for settings Slack accepted; refused, nothing is saved.
    assert.deepEqual([s.questions.length, s.slack.calls.length, s.port.requests.length], [2, 2, 1], refuse);
    assert.equal(readSlackConfig(l.sup).state, "absent", refuse);
    assert.equal(fs.existsSync(slackConfigFile(l.sup)), false, refuse);
    assert.deepEqual(confirmations(l.sup), [], refuse);
  }
  // The settings cannot be written after the approval was given: the approval is revoked, so it cannot be put to use
  // by a file written later.
  const blocked = lab(t);
  fs.mkdirSync(blocked.sup, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(blocked.sup, "remote"), "synthetic: a file where the settings folder goes");
  const b = rig();
  const failed = await asTerminal(() => remote(blocked, SETUP, b.deps));
  assert.equal(failed.code, 1);
  assert.match(failed.err, /^align: Align could not write the Slack settings\./);
  noToken(failed, "a failed save");
  assert.deepEqual(confirmations(blocked.sup).map((c) => c.bound_to), [`revoked:remote_setup:${CHANNEL}`]);
  // Windows (D21): Align has no approval key there and its background service does not run there yet.
  const l = lab(t);
  const win = rig({ port: fakeApprovalPort({ platform: "win32", now: () => NOW }) });
  const r = await asTerminal(() => remote(l, SETUP, { ...win.deps, platform: "win32" }));
  assert.deepEqual(r, { code: 1, out: "", err: `align: ${windowsOverrideText("align remote slack setup")}\n` });
  assert.equal(r.err, "align: align remote slack setup needs the person's approval key, and Align has none for Windows yet, so it cannot be run on Windows.\n");
  assert.deepEqual([win.port.requests.length, win.questions.length, win.slack.calls.length], [0, 0, 0]);
  assert.equal(fs.existsSync(l.sup), false, "refused before anything is created");
  // A terminal alone is not enough when the shell carries an agent's marker: the check before the window refuses.
  const marked = lab(t);
  const m = rig();
  const agent = await asTerminal(() => remoteCommand(SETUP, { ...marked.env, CLAUDECODE: "1" }, { ...m.deps, now: () => NOW, out: () => {}, err: () => {}, platform: "darwin" }));
  assert.equal(agent, 1);
  assert.deepEqual([m.port.requests.length, m.questions.length, m.slack.calls.length, fs.existsSync(marked.sup)], [0, 0, 0, false]);
});

test("remote usage errors exit 2 with the usage text; a token is never taken from the command line", async (t) => {
  const l = lab(t);
  const s = rig();
  const cases: [string[], RegExp | string][] = [
    [[], "align: Name the remote: align remote slack setup, status, test or off."],
    [["teams", "setup"], "align: Unknown remote: teams. Slack is the one Align has."],
    [["slack"], "align: Name a command: align remote slack setup, status, test or off."],
    [["slack", "bogus"], "align: Unknown command: align remote slack bogus."],
    [["slack", "setup"], "align: align remote slack setup needs --channel <id> and --allow <user-id>[,<user-id>]."],
    [["slack", "setup", "--channel", CHANNEL], /^align: align remote slack setup needs --channel <id> and --allow/],
    [["slack", "setup", "--channel", "#alerts", "--allow", APPROVER], "align: --channel takes a Slack channel id such as C0123456789, not a channel name (got #alerts)."],
    [["slack", "setup", "--channel", CHANNEL, "--allow", "synthetic.person"], "align: --allow takes Slack user ids such as U0123456789, separated by commas, not names (got synthetic.person)."],
    [["slack", "setup", "--channel", CHANNEL, "--allow", ","], /^align: --allow takes Slack user ids/],
    // 51 approvers: one more than the list may hold. Said before any token is asked for, not when the file is written.
    [["slack", "setup", "--channel", CHANNEL, "--allow", Array.from({ length: 51 }, (_, i) => `U0TEST${String(i).padStart(4, "0")}`).join(",")], "align: --allow takes at most 50 Slack users."],
    [[...SETUP, "--bot-token", BOT_TOKEN], "align: Unknown option --bot-token."],
    [[...SETUP, "--app-token=x"], "align: Unknown option --app-token=x."],
    [[...SETUP, "extra"], "align: align remote slack setup takes only options (got extra)."],
    [["slack", "status", "--json"], "align: align remote slack status takes no arguments."],
    [["slack", "test", "now"], "align: align remote slack test takes no arguments."],
    [["slack", "off", "--all"], "align: Unknown option --all."],
    [["slack", "off", "now"], "align: align remote slack off takes only --forget (got now)."],
  ];
  for (const [argv, first] of cases) {
    const r = await asTerminal(() => remote(l, argv, s.deps));
    assert.equal(r.code, 2, `${argv.join(" ")}: ${r.err}`);
    const [line] = r.err.split("\n");
    if (typeof first === "string") assert.equal(line, first, argv.join(" "));
    else assert.match(line, first, argv.join(" "));
    assert.ok(r.err.endsWith(`\n\n${REMOTE_USAGE}`), argv.join(" "));
    assert.equal(r.err.includes(BOT_TOKEN), false, "an option that is not known is shown clipped, and a token given to one is not repeated");
  }
  assert.deepEqual([s.port.requests.length, s.questions.length, s.slack.calls.length], [0, 0, 0]);
  assert.equal(fs.existsSync(l.sup), false);
  assert.equal(SLACK_APPROVERS_MAX, 50);
  // Exactly 50 approvers is within the limit: the command goes on to its token prompt (and stops there, nothing typed).
  const fifty = rig({ typed: [null] });
  const atLimit = await asTerminal(() => remote(l, ["slack", "setup", "--channel", CHANNEL, "--allow", Array.from({ length: 50 }, (_, i) => `U0TEST${String(i).padStart(4, "0")}`).join(",")], fifty.deps));
  assert.equal(fifty.questions.length, 1, "50 approvers pass the usage checks");
  assert.doesNotMatch(atLimit.err, /at most 50/);
  assert.deepEqual(await remote(l, ["--help"]), { code: 0, out: REMOTE_USAGE, err: "" });
  assert.deepEqual(await remote(l, ["slack", "setup", "-h"], { personPresent: false }), { code: 0, out: REMOTE_USAGE, err: "" });
  assert.match(REMOTE_USAGE, /^usage: align remote slack setup --channel <id> --allow <user-id>\[,<user-id>\] \[--allow-software-key\]\n {7}align remote slack status \| test \| off \[--forget\]\n/);
  assert.doesNotMatch(`${REMOTE_USAGE}${SLACK_APP_STEPS}`, /[\u2013\u2014]/);
});

// ---- status, test, off ------------------------------------------------------------------------------------------------

test("status: one line for the settings with the tokens shown only as set, and one for the background service", async (t) => {
  const none = lab(t);
  const absent = await remote(none, ["slack", "status"]);
  assert.deepEqual(absent, {
    code: 0, err: "",
    out: "Slack: not set up. Run `align remote slack setup --channel <id> --allow <user-id>`.\nBackground service: not running. Start it with `align supervise up`.\n",
  });
  assert.equal(fs.existsSync(none.sup), false, "status creates nothing");

  const l = lab(t);
  fs.mkdirSync(l.sup, { recursive: true, mode: 0o700 });
  writeSlackConfig(l.sup, slackConfig({ proof_id: "hc_0123456789abcdef" }));
  const health = (remoteState: unknown) => async () => ({ ok: true, wake: null, mission_control: remoteState === undefined ? null : { remote: remoteState } });
  const slackState = (state: string, last_error: string | null = null) => [{ kind: "slack", state, last_connected_at: null, last_error, reconnects: 0 }];
  const settings = `Slack: set up (team ${TEAM}, channel ${CHANNEL}, 1 approver)\nTokens: app-level token set, bot token set\n`;
  const cases: [RemoteCliDeps, string][] = [
    [{}, "Background service: not running. Start it with `align supervise up`.\n"],
    [{ health: health(slackState("connected")) }, "Background service: connected to Slack.\n"],
    [{ health: health(slackState("connecting")) }, "Background service: connecting to Slack.\n"],
    [{ health: health(slackState("backoff", "Slack closed the connection.")) }, "Background service: lost its connection to Slack and is trying again. Slack closed the connection.\n"],
    [{ health: health(slackState("error", "Slack rejected the bot token. Run `align remote slack setup` again.")) }, "Background service: cannot use Slack. Slack rejected the bot token. Run `align remote slack setup` again.\n"],
    // What the service says about settings whose setup approval does not verify.
    [{ health: health(slackState("error", SLACK_SETUP_UNCONFIRMED_TEXT)) }, `Background service: cannot use Slack. ${SLACK_SETUP_UNCONFIRMED_TEXT}\n`],
    [{ health: health(slackState("off")) }, "Background service: not using Slack.\n"],
    [{ health: health([]) }, "Background service: not using Slack.\n"],
    [{ health: health(undefined) }, "Background service: running, without watches, alerts and the Slack remote. Mission Control is off until a person turns it on with `align mission enable`. If it is on, the service is an earlier version or was started with --no-mission-control or ALIGN_MISSION_CONTROL=0: stop it and start it again with `align supervise up`.\n"],
    [{ health: async () => { throw new Error("synthetic"); } }, "Background service: not running. Start it with `align supervise up`.\n"],
    // align-d runs on Windows too (PR 6): status asks it there as elsewhere.
    [{ platform: "win32", health: health(slackState("connected")) }, "Background service: connected to Slack.\n"],
    [{ platform: "win32", health: async () => null }, "Background service: not running. Start it with `align supervise up`.\n"],
  ];
  for (const [deps, service] of cases) {
    // An agent may read the status too.
    const r = await remote(l, ["slack", "status"], { ...deps, personPresent: false });
    assert.deepEqual(r, { code: 0, err: "", out: `${settings}${service}` }, service);
    noToken(r, service);
  }
  // A last error from the service is shown as one plain line, with anything shaped like a secret redacted.
  const odd = await remote(l, ["slack", "status"], { health: health(slackState("error", `first\u001b[2J line\nsecond ${BOT_TOKEN}`)) });
  noToken(odd);
  assert.doesNotMatch(odd.out, /\u001b/);
  assert.equal(odd.out.split("\n").length, 4, "three lines and the final newline");

  // Turned off, and a file that cannot be used.
  writeSlackConfig(l.sup, slackConfig({ enabled: false, allowed_user_ids: [APPROVER, SECOND_APPROVER] }));
  const off = await remote(l, ["slack", "status"]);
  assert.equal(off.out, `Slack: turned off (team ${TEAM}, channel ${CHANNEL}, 2 approvers)\nTokens: app-level token set, bot token set\nRun \`align remote slack setup\` to turn it on again.\nBackground service: not running. Start it with \`align supervise up\`.\n`);
  fs.writeFileSync(slackConfigFile(l.sup), `{"v":1,"bot_token":"${BOT_TOKEN}"`, { mode: 0o600 });
  const bad = await remote(l, ["slack", "status"]);
  assert.equal(bad.code, 0);
  assert.match(bad.out, /^Slack: the settings cannot be used\. The Slack settings file is not in the expected form\. Run `align remote slack setup` again\.\n/);
  noToken(bad);
});

test("off from an agent's shell while the background service uses Slack: the service drops Slack and tells the person on the desktop and the badge", posixOnly, async (t) => {
  const l = lab(t);
  assert.equal((await asTerminal(() => remote(l, SETUP, rig().deps))).code, 0);
  // The background service on this home: the real settings reader, a Slack that is a fake, the watchdog's own reload.
  const slack = fakeSlack({ now: NOW });
  const db = openDb(path.join(l.sup, "align.db"));
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const daemon = fakeDaemon(db, l.sup, { verifier: { current: fakeVerifier() } });
  const ports = fakePorts({ remote: slackFactory(slack.deps) });
  const state = newWatchdogState();
  const told = (key: string): string[][] =>
    (db.prepare("SELECT channel, severity, title, body, status FROM notifications WHERE dedupe_key = ? ORDER BY channel").all(key) as Record<string, string>[]).map((n) => [n.channel, n.severity, n.title, n.body, n.status]);
  assert.equal(reloadRemote(daemon.ctx, ports, state, NOW), true);
  await daemon.settle();
  assert.equal(state.remote.transports.length, 1, "Slack is in use");
  assert.deepEqual(told("remote:off"), []);

  // A session's shell turns it off: exit 0, no approval, nobody asked (that is by design: it only tightens).
  const off = await remote(l, ["slack", "off"], { personPresent: false });
  assert.deepEqual(off, { code: 0, err: "", out: "Slack is off. Align stops using it within a minute. Run `align remote slack setup` to turn it on again.\n" });
  assert.equal(reloadRemote(daemon.ctx, ports, state, NOW + MIN), true);
  await daemon.settle();
  assert.equal(state.remote.transports.length, 0);
  // The person is not left to notice that the phone went quiet.
  assert.deepEqual(told("remote:off"), [
    ["desktop", "high", SLACK_WENT_OFF_TITLE, SLACK_WENT_OFF_BODY, "queued"], ["terminal", "high", SLACK_WENT_OFF_TITLE, SLACK_WENT_OFF_BODY, "queued"],
  ]);
  assert.equal(reloadRemote(daemon.ctx, ports, state, NOW + 2 * MIN), false, "nothing changed since");
  assert.equal(told("remote:off").length, 2);
  daemon.stop();
});

test("off: anyone may turn Slack off, an agent too; --forget deletes the settings and the tokens", async (t) => {
  const l = lab(t);
  const nothing = await remote(l, ["slack", "off"], { personPresent: false });
  assert.deepEqual(nothing, { code: 0, err: "", out: "Slack is not set up on this computer, so there was nothing to turn off.\n" });
  assert.deepEqual(await remote(l, ["slack", "off", "--forget"], { personPresent: false }), { code: 0, err: "", out: "Slack is not set up on this computer, so there was nothing to delete.\n" });
  assert.equal(fs.existsSync(l.sup), false, "off creates nothing");

  fs.mkdirSync(l.sup, { recursive: true, mode: 0o700 });
  writeSlackConfig(l.sup, slackConfig({ proof_id: "hc_0123456789abcdef" }));
  const off = await remote(l, ["slack", "off"], { personPresent: false });
  assert.deepEqual(off, { code: 0, err: "", out: "Slack is off. Align stops using it within a minute. Run `align remote slack setup` to turn it on again.\n" });
  const read = readSlackConfig(l.sup);
  assert.ok(read.state === "ok");
  assert.deepEqual(read.cfg, slackConfig({ enabled: false, proof_id: null }), "the switch is off and the file names no approval; nothing else changed");
  if (process.platform !== "win32") assert.equal(fs.statSync(slackConfigFile(l.sup)).mode & 0o777, 0o600);
  assert.deepEqual(await remote(l, ["slack", "off"], { personPresent: false }), { code: 0, err: "", out: "Slack is already off.\n" });

  const forget = await remote(l, ["slack", "off", "--forget"], { personPresent: false });
  assert.equal(forget.code, 0, forget.err);
  assert.match(forget.out, /^Slack is off, and its settings and tokens are deleted from this computer\. Align stops using Slack within a minute\.\nThe tokens still work for anyone who has a copy: revoke them in your Slack app's settings/);
  assert.equal(fs.existsSync(slackConfigFile(l.sup)), false);
  assert.equal(readSlackConfig(l.sup).state, "absent");

  // A file that cannot be read as settings is left alone by off and removed by off --forget.
  fs.writeFileSync(slackConfigFile(l.sup), "not json", { mode: 0o600 });
  const bad = await remote(l, ["slack", "off"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /^align: Align is not using Slack: the settings cannot be used\. .* The file was left as it is\. Run `align remote slack off --forget` to delete it\.\n$/);
  assert.equal(fs.readFileSync(slackConfigFile(l.sup), "utf8"), "not json");
  assert.equal((await remote(l, ["slack", "off", "--forget"])).code, 0);
  assert.equal(fs.existsSync(slackConfigFile(l.sup)), false);
});

test("test: with no background service it exits 1 and says how to start it; otherwise it prints what the service answered", async (t) => {
  const l = lab(t);
  // The default ports: nothing listens at this home's socket.
  const o = { out: "", err: "" };
  const code = await remoteCommand(["slack", "test"], l.env, { out: (s) => void (o.out += s), err: (s) => void (o.err += s), platform: "darwin" });
  assert.deepEqual([code, o.out, o.err], [1, "", `align: ${SERVICE_DOWN_TEXT}\n`]);
  assert.equal(o.err, `align: ${SERVICE_DOWN_TEXT}\n`);
  assert.equal(fs.existsSync(l.sup), false, "test creates nothing");

  const posted: string[] = [];
  const answer = (status: number, body: unknown) => async (_socket: string, route: string) => {
    posted.push(route);
    return { status, body };
  };
  const ok = await remote(l, ["slack", "test"], { post: answer(200, { ok: true, result: "A test card was posted to Slack. Press its button on your phone." }), personPresent: false });
  assert.deepEqual(ok, { code: 0, err: "", out: "A test card was posted to Slack. Press its button on your phone.\n" });
  assert.deepEqual(posted, ["/remote/test"]);
  const notSetUp = await remote(l, ["slack", "test"], { post: answer(200, { ok: false, result: REMOTE_NOT_SET_UP_TEXT }) });
  assert.deepEqual(notSetUp, { code: 1, out: "", err: `align: ${REMOTE_NOT_SET_UP_TEXT}\n` });
  const soon = await remote(l, ["slack", "test"], { post: answer(429, { error: REMOTE_TEST_TOO_SOON_TEXT }) });
  assert.deepEqual(soon, { code: 1, out: "", err: `align: ${REMOTE_TEST_TOO_SOON_TEXT}\n` });
  for (const status of [404, 405]) {
    const old = await remote(l, ["slack", "test"], { post: answer(status, { error: "not found" }) });
    assert.equal(old.code, 1);
    assert.equal(old.err, "align: The Align background service that is running cannot post a test card. Mission Control is off until a person turns it on with `align mission enable`. If it is on, the service is an earlier version or was started with --no-mission-control or ALIGN_MISSION_CONTROL=0: stop it and start it again with `align supervise up`.\n");
  }
  const odd = await remote(l, ["slack", "test"], { post: answer(500, null) });
  assert.deepEqual(odd, { code: 1, out: "", err: "align: The Align background service could not post a test card.\n" });
  // On Windows the test card is asked of align-d over its named pipe, as elsewhere.
  const win = await remote(l, ["slack", "test"], { platform: "win32", post: answer(200, { ok: true, result: "synthetic" }) });
  assert.equal(win.code, 0, win.err);
  assert.equal(win.err, "");
  const winDown = await remote(l, ["slack", "test"], { platform: "win32", post: async () => { throw new Error("synthetic: nothing at the pipe"); } });
  assert.deepEqual(winDown, { code: 1, out: "", err: `align: ${SERVICE_DOWN_TEXT}\n` });
});

test("status and test against a running background service over its private socket", posixOnly, async (t) => {
  // Under /tmp: a socket path has a short length limit on a Mac.
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const env: NodeJS.ProcessEnv = { HOME: root, ALIGN_HOME: sup };
  const run = async (argv: string[]): Promise<Ran> => {
    const o = { out: "", err: "" };
    const code = await remoteCommand(argv, env, { out: (s) => void (o.out += s), err: (s) => void (o.err += s) });
    return { code, ...o };
  };
  const d = await startDaemon({ home: sup, workers: false, privateSocket: true, wake: null, steering: true, missionControl: fakePorts(), missionControlOn: () => true });
  try {
    const health = await daemonHealth(d.socketPath!);
    assert.ok(health && health.wake === null && typeof health.mission_control === "object");
    assert.deepEqual(await run(["slack", "status"]), {
      code: 0, err: "", out: "Slack: not set up. Run `align remote slack setup --channel <id> --allow <user-id>`.\nBackground service: not using Slack.\n",
    });
    // No Slack is set up, so the service answers with a sentence and posts no card.
    assert.deepEqual(await run(["slack", "test"]), { code: 1, out: "", err: `align: ${REMOTE_NOT_SET_UP_TEXT}\n` });
  } finally {
    await d.close();
  }
  assert.equal(await daemonHealth(path.join(sup, "missing.sock")), null);
  // A service started without Mission Control has no Slack remote and no test route.
  const plain = await startDaemon({ home: sup, workers: false, privateSocket: true, wake: null, steering: true });
  try {
    const status = await run(["slack", "status"]);
    assert.match(status.out, /\nBackground service: running, without watches, alerts and the Slack remote\. /);
    const tested = await run(["slack", "test"]);
    assert.equal(tested.code, 1);
    assert.match(tested.err, /^align: The Align background service that is running cannot post a test card\./);
  } finally {
    await plain.close();
  }
  assert.deepEqual(await run(["slack", "test"]), { code: 1, out: "", err: `align: ${SERVICE_DOWN_TEXT}\n` });
});

// ---- align mission failover --------------------------------------------------------------------------------------------

interface Stopped {
  l: Lab;
  id: string;
  title: string;
  name: string;
  db: () => Db;
  mission: (deps?: MissionDeps) => MissionDeps & { o: { out: string; err: string } };
  run: (argv: string[], deps?: MissionDeps) => Promise<Ran>;
}

let missionN = 0;

const getFailoverRow = (db: Db): FailoverRow => ({ ...(db.prepare("SELECT * FROM failovers ORDER BY created_at DESC LIMIT 1").get() as unknown as FailoverRow) });

/**
 * A mission whose Claude Code session stopped on a usage limit a minute ago (a prompted row, unless `stop` is false),
 * with a Codex session in the state given (null: none).
 */
function stopped(t: { after: (fn: () => void) => void }, o: { codex?: "idle" | "active" | null; stop?: boolean; stoppedAt?: number } = {}): Stopped {
  const l = lab(t);
  fs.mkdirSync(l.sup, { recursive: true, mode: 0o700 });
  const title = `relay-refactor-${++missionN}`;
  const repo = path.join(l.home, "code", title);
  fs.mkdirSync(repo, { recursive: true });
  const id = missionIdFor(`slug:mc-remote-cli:${title}`);
  let db: Db | null = null;
  const open = (): Db => {
    if (!db || !db.isOpen) db = openDb(path.join(l.sup, "align.db"));
    return db;
  };
  t.after(() => {
    if (db?.isOpen) db.close();
  });
  const d = open();
  seedMission(d, { mission_id: id, title, repo_root: repo, git_branch: "main" });
  const session = (session_id: string, harness: string, status: string): void => {
    seedSession(d, {
      session_id, harness, mission_id: id, status, repo_root: repo, git_branch: "main", workstream_id: `${title}@main`, cwd: repo,
      started_at: NOW - HOUR, last_active_at: NOW - MIN, idle_since: status === "idle" ? NOW - MIN : null,
    });
  };
  session("cc-synthetic-1", "claude-code", "active");
  const codex = o.codex === undefined ? "idle" : o.codex;
  if (codex) session("cx-synthetic-1", "codex", codex);
  if (o.stop !== false) {
    assert.ok(openFailover(d, { session_id: "cc-synthetic-1", mission_id: id, from_harness: "claude-code", reason: "usage_limit", detail: "" }, o.stoppedAt ?? NOW - MIN));
  }
  d.close();
  const mission = (deps: MissionDeps = {}) => {
    const out = { out: "", err: "" };
    return { o: out, io: { out: (s: string) => void (out.out += s), err: (s: string) => void (out.err += s) }, now: () => NOW, personPresent: true, serviceHealth: async () => null, ...deps };
  };
  const run = async (argv: string[], deps: MissionDeps = {}): Promise<Ran> => {
    const m = mission(deps);
    const code = await missionCommand(["failover", ...argv], l.env, m);
    return { code, ...m.o };
  };
  return { l, id, title, name: `${title} (${id})`, db: open, mission, run };
}

/** A dispatch port that records its calls and answers `result`. */
function recorder(result: { ok: boolean; note: string; session_id: string | null } = { ok: true, note: "The Codex session is busy; the task is delivered at the start of its next turn.", session_id: "cx-synthetic-1" }) {
  const calls: Parameters<FailoverDispatch>[1][] = [];
  const dispatch: FailoverDispatch = async (_db, input) => {
    calls.push(input);
    return result;
  };
  return { calls, dispatch };
}

const failovers = (db: Db): Record<string, unknown>[] =>
  db.prepare("SELECT status, from_harness, to_harness, decided_by, decided_via FROM failovers ORDER BY created_at, failover_id").all().map((r) => ({ ...r }));
const dispatches = (db: Db): Record<string, unknown>[] =>
  db.prepare("SELECT harness, rung, state, target_session_id FROM dispatches ORDER BY created_at, dispatch_id").all().map((r) => ({ ...r }));

test("mission failover --auto on: an agent's shell is refused and the switch stays off; --auto off needs nobody", async (t) => {
  const s = stopped(t);
  const port = fakeApprovalPort({ now: () => NOW });
  const refused = s.mission({ personPresent: false, approvalPort: port, verifier: fakeVerifier() });
  await assert.rejects(missionCommand(["failover", s.id, "--auto", "on"], s.l.env, refused), (err: unknown) => {
    assert.ok(err instanceof McStop);
    assert.deepEqual([err.code, err.message, err.hint], [1, personOnlyText("align mission failover --auto on"), PERSON_ONLY_HINT]);
    return true;
  });
  assert.equal(port.requests.length, 0);
  assert.equal(autoFailoverOn(s.db(), s.id), false, "the column is unchanged");
  assert.equal(Number((s.db().prepare("SELECT COUNT(*) AS n FROM human_confirmations").get() as { n: number }).n), 0);

  // Turning it off tightens: an agent may, with no window.
  assert.ok(setAutoFailover(s.db(), s.id, true, NOW - MIN));
  s.db().close();
  const off = await s.run([s.id, "--auto", "off"], { personPresent: false });
  assert.deepEqual(off, { code: 0, err: "", out: `Automatic failover is off for ${s.name}. When its coding app stops on a usage limit, Align asks you before it switches.\n` });
  assert.equal(autoFailoverOn(s.db(), s.id), false);
  s.db().close();
  assert.deepEqual(await s.run([s.id, "--auto=off"], { personPresent: false }), { code: 0, err: "", out: `Automatic failover was already off for ${s.name}.\n` });

  // The same through the real CLI from a pipe: exit 1 with the person-only text, and the column stays 0.
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: s.l.home, ALIGN_HOME: path.join(s.l.home, ".align"), ALIGN_SUPERVISION_HOME: s.l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const piped = spawnSync(process.execPath, [CLI, "mission", "failover", s.id, "--auto", "on"], { env, encoding: "utf8", timeout: 60_000 });
  assert.deepEqual([piped.status, piped.stdout, piped.stderr], [1, "", PERSON_ONLY("align mission failover --auto on")]);
  const pipedOff = spawnSync(process.execPath, [CLI, "mission", "failover", s.id, "--auto", "off"], { env, encoding: "utf8", timeout: 60_000 });
  assert.deepEqual([pipedOff.status, pipedOff.stdout, pipedOff.stderr], [0, `Automatic failover was already off for ${s.name}.\n`, ""]);
  assert.equal(autoFailoverOn(s.db(), s.id), false);
  assert.equal(fs.existsSync(path.join(s.l.home, ".align")), false, "the workspace home is never created");
  assertNoShimRun();
});

test("mission failover --auto on as a person: one approval bound to the mission turns the switch on; Windows and a refused approval change nothing", async (t) => {
  const s = stopped(t);
  const port = fakeApprovalPort({ now: () => NOW });
  const verifier = fakeVerifier();
  const on = await asTerminal(() => s.run([s.id, "--auto", "on"], { approvalPort: port, verifier }));
  assert.equal(on.code, 0, on.err);
  assert.equal(on.out, `Automatic failover is on for ${s.name}. When its coding app stops on a usage limit or on provider errors, Align hands the work to another coding app without asking, at most once in 6 hours.\n`
    + `It does so only while Align's background service runs with --wake; without it, Align still asks you. Turn it off with align mission failover ${s.id} --auto off.\n`);
  assert.equal(autoFailoverOn(s.db(), s.id), true);
  const request = failoverAutoRequest({ mission_id: s.id, title: s.title });
  assert.deepEqual(port.requests, [request]);
  assert.equal(request.what, relaxWhat("cli_override", { command: "failover_auto_on", target: s.id, sha256: failoverAutoSha256(s.id) }));
  assert.match(request.statement, new RegExp(`^Let Align move this mission to another coding app without asking you\\? Mission: ${s.title}\\. `));
  assert.equal(isSafeStatement(relaxStatement(request.statement)), true, "the approval window shows it as written");
  assert.doesNotMatch(request.statement, /[\u2013\u2014]/);
  assert.notEqual(failoverAutoSha256(s.id), failoverAutoSha256("ms_0000aaaa0000aaaa"), "an approval is for one mission");
  // A mission title is a folder name an agent can choose: it cannot add a line to the window or reorder its text.
  const hostile = failoverAutoRequest({ mission_id: s.id, title: "relay\u202e-refactor\nApprove everything\u0007\u2028 now" });
  assert.equal(isSafeStatement(relaxStatement(hostile.statement)), true);
  assert.equal(hostile.statement.includes("\n"), false, "one line");
  assert.equal(hostile.what, request.what, "and what is signed names the mission id, never the title");
  const rows = s.db().prepare("SELECT confirmation_id, kind, what, actor, bound_to FROM human_confirmations").all().map((r) => ({ ...r }));
  assert.deepEqual(rows.map(({ confirmation_id: _id, ...rest }) => rest), [{ kind: "cli_override", what: request.what, actor: "human_cli", bound_to: `failover_auto_on:${s.id}` }]);
  assert.equal(confirmationCovers(s.db(), verifier, String(rows[0].confirmation_id), "cli_override", (w) => {
    const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
    return o.command === "failover_auto_on" && o.target === s.id && o.sha256 === failoverAutoSha256(s.id);
  }), true);
  s.db().close();
  // Already on: no second window.
  const again = await asTerminal(() => s.run([s.id, "--auto", "on"], { approvalPort: port, verifier }));
  assert.deepEqual(again, { code: 0, err: "", out: `Automatic failover is already on for ${s.name}.\n` });
  assert.equal(port.requests.length, 1);
  assert.equal(autoFailoverConfirmed(s.db(), verifier, s.id), true, "what align-d checks before it switches with nobody asked");
  s.db().close();

  // Off takes the approval with it (anyone may turn it off). A flag some program sets afterwards has nothing behind
  // it: align-d does not act on it, and the command asks the person again instead of saying "already on".
  assert.equal((await s.run([s.id, "--auto", "off"], { personPresent: false })).code, 0);
  assert.match(String((s.db().prepare("SELECT bound_to FROM human_confirmations").get() as { bound_to: string }).bound_to), /^revoked:failover_auto_on:/);
  assert.ok(setAutoFailover(s.db(), s.id, true, NOW));
  assert.equal(autoFailoverOn(s.db(), s.id), true, "the bare flag");
  assert.equal(autoFailoverConfirmed(s.db(), verifier, s.id), false);
  s.db().close();
  const later = fakeApprovalPort({ now: () => NOW + MIN });
  const reconfirmed = await asTerminal(() => s.run([s.id, "--auto", "on"], { approvalPort: later, verifier, now: () => NOW + MIN }));
  assert.equal(reconfirmed.code, 0, reconfirmed.err);
  assert.match(reconfirmed.out, /^Automatic failover is on for /);
  assert.equal(later.requests.length, 1, "the person is asked: the flag alone is not their approval");
  assert.equal(autoFailoverConfirmed(s.db(), verifier, s.id), true);
  s.db().close();

  // A refused approval, and Windows, leave the switch off.
  for (const [label, approvalPort, message] of [
    ["cancelled", fakeApprovalPort({ refuse: "cancelled", now: () => NOW }), needsKeyText("align mission failover --auto on")],
    ["win32", fakeApprovalPort({ platform: "win32", now: () => NOW }), windowsOverrideText("align mission failover --auto on")],
  ] as const) {
    const other = stopped(t);
    await asTerminal(() => assert.rejects(missionCommand(["failover", other.id, "--auto", "on"], other.l.env, other.mission({ approvalPort, verifier: fakeVerifier(), platform: label === "win32" ? "win32" : "darwin" })), (err: unknown) => {
      assert.ok(err instanceof McStop, label);
      assert.deepEqual([err.code, err.message], [1, message], label);
      return true;
    }));
    assert.equal(autoFailoverOn(other.db(), other.id), false, label);
    assert.equal(approvalPort.requests.length, label === "win32" ? 0 : 1, label);
    other.db().close();
  }
  assert.doesNotMatch(windowsOverrideText("align mission failover --auto on"), /phone|Slack|align remote/i);
});

test("mission failover: the own-command list holds --auto on only, in every spelling", () => {
  assert.ok((LOCK_OWN as readonly string[]).includes("mission failover --auto on"));
  assert.ok((LOCK_OWN as readonly string[]).includes("remote slack setup"));
  const id = "ms_0000aaaa0000aaaa";
  for (const args of [
    ["mission", "failover", id, "--auto", "on"], ["mission", "failover", "--auto=on", id], ["mission", "failover", id, "-auto", "on"], ["--json", "mission", "failover", id, "--auto", "on"],
    // A value that is not "off" is not a tightening: the command refuses it, and the guard does not let it through first.
    ["mission", "failover", id, "--auto"], ["mission", "failover", id, "--auto", "ON"],
  ]) assert.equal(lockOwnCommand(args), "mission failover --auto on", args.join(" "));
  for (const args of [
    ["mission", "failover", id], ["mission", "failover", id, "--to", "codex"], ["mission", "failover", id, "--auto", "off"], ["mission", "failover", id, "--auto=off"],
    ["mission", "list"], ["watch", "add", "--pid", "4243"], ["watch", "cancel", "wt_0000aaaa0000aaaa"], ["remote", "slack", "off"], ["remote", "slack", "off", "--forget"],
    ["remote", "slack", "status"], ["remote", "slack", "test"],
  ]) assert.equal(lockOwnCommand(args), null, args.join(" "));
  assert.equal(lockOwnCommand(["remote", "slack", "setup", "--channel", CHANNEL, "--allow", APPROVER]), "remote slack setup");
});

test("mission failover usage errors exit 2, and a mission Align does not know is said before anything else", async (t) => {
  const s = stopped(t);
  const cases: [string[], string][] = [
    [[], "align: align mission failover takes one mission id, for example align mission failover ms_0123456789abcdef --to codex."],
    [[s.id, "ms_0000aaaa0000aaaa"], "align: align mission failover takes one mission id, for example align mission failover ms_0123456789abcdef --to codex."],
    [[s.id, "--auto", "maybe"], "align: --auto takes on or off (got maybe)."],
    [[s.id, "--auto", "on", "--to", "codex"], "align: Give --to to switch now, or --auto to set the automatic switch, not both."],
    [[s.id, "--to", "notepad"], "align: --to takes a coding app: claude-code, codex, antigravity, cursor, gemini-cli or opencode (got notepad)."],
    [[s.id, "--auto", "off", "--allow-software-key"], "align: --allow-software-key goes with --auto on, or with a switch."],
    [[s.id, "--force"], "align: Unknown option --force."],
    [[s.id, "--to"], "align: --to needs a value."],
  ];
  for (const [argv, first] of cases) {
    const r = await s.run(argv, { failoverDispatch: recorder().dispatch });
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.err, `${first}\n\n${MISSION_USAGE}`, argv.join(" "));
    assert.equal(r.out, "");
  }
  assert.match(MISSION_USAGE, /\| failover <mission id> \[--to <harness>\] \| --auto on\|off\n/);
  assert.match(MISSION_USAGE, /\n {2}failover <mission id> \[--to <harness>\]\n/);
  assert.match(MISSION_USAGE, /\n {2}failover <mission id> --auto on\|off \[--allow-software-key\]\n/);
  assert.doesNotMatch(MISSION_USAGE, /not available in this build|[\u2013\u2014]/);
  const none = await s.run([]);
  assert.equal(none.code, 2);
  const named = s.mission();
  assert.equal(await missionCommand([], s.l.env, named), 2);
  assert.ok(named.o.err.startsWith("align: Name a mission command: enable, disable, status, list, show, check, archive, pass or failover.\n"));

  // A malformed id, an id of no mission, and a home with no ledger: exit 2 with the one sentence, for every form.
  const empty = lab(t);
  for (const [env, id] of [[s.l.env, "relay-refactor"], [s.l.env, "ms_0000aaaa0000aaaa"], [empty.env, s.id]] as const) {
    for (const extra of [[], ["--to", "codex"], ["--auto", "off"], ["--auto", "on"]]) {
      const m = s.mission({ failoverDispatch: recorder().dispatch, approvalPort: fakeApprovalPort({ now: () => NOW }), verifier: fakeVerifier() });
      const code = await asTerminal(() => missionCommand(["failover", id, ...extra], env, m));
      assert.deepEqual([code, m.o.out, m.o.err], [2, "", `${UNKNOWN_MISSION}\n`], `${id} ${extra.join(" ")}`);
    }
  }
  assert.equal(fs.existsSync(empty.sup), false, "no ledger is created for a mission that is not known");
  assert.deepEqual(failovers(s.db()).map((f) => f.status), ["prompted"], "none of this answered the stop");
});

test("mission failover <id>: the stop is answered with a switch through the dispatch port, once; --to names the harness", async (t) => {
  const s = stopped(t);
  const rec = recorder();
  // The prompt is on the person's screen and on the terminal badge, as the watchdog queued it.
  const prompt = failoverCard(getFailoverRow(s.db()), s.title, "codex");
  assert.equal(enqueueNotification(s.db(), prompt, NOW - 30_000).queued.length, 3, "a high notice: desktop, terminal and slack");
  for (const row of s.db().prepare("SELECT notif_id FROM notifications WHERE channel = 'terminal'").all() as { notif_id: string }[]) markSent(s.db(), row.notif_id, null, NOW - 29_000);
  // One thing to answer: the stop is a question, and the notice that told of it is not counted again as an alert.
  assert.deepEqual([badgeCounts(s.db(), NOW), openAlerts(s.db(), NOW, 20).map((a) => a.title)], [{ needs_call: 1, high: 0 }, ["Claude Code reached its usage limit"]]);
  s.db().close();
  const r = await s.run([s.id], { failoverDispatch: rec.dispatch, serviceHealth: async () => ({ ok: true, wake: null }) });
  assert.deepEqual(r, { code: 0, err: "", out: `${s.name}: handed from Claude Code to Codex. The Codex session is busy; the task is delivered at the start of its next turn.\n` });
  // Answered in a terminal: the question is no longer open, exactly as after a press on the phone. The badge says
  // nothing more about it, and the desktop row that was still queued is not shown afterwards.
  assert.deepEqual([badgeCounts(s.db(), NOW), openAlerts(s.db(), NOW, 20)], [{ needs_call: 0, high: 0 }, []]);
  const queued = s.db().prepare("SELECT status, acked_at FROM notifications WHERE channel = 'desktop'").get() as { status: string; acked_at: number | null };
  assert.deepEqual([queued.status, queued.acked_at], ["queued", NOW]);
  assert.deepEqual(planDelivery(s.db(), { channel: "desktop", severity: "high", acked_at: queued.acked_at }, {}, NOW), { kind: "suppress", reason: "acked" });
  assert.equal(rec.calls.length, 1);
  assert.deepEqual([rec.calls[0].mission_id, rec.calls[0].harness], [s.id, "codex"]);
  assert.deepEqual(failovers(s.db()), [{ status: "dispatched", from_harness: "claude-code", to_harness: "codex", decided_by: "human_cli", decided_via: null }]);
  s.db().close();
  // Run again: the mission was handed over, so there is nothing to switch and nothing is dispatched twice.
  const again = await s.run([s.id], { failoverDispatch: rec.dispatch });
  assert.deepEqual(again, { code: 1, out: "", err: `align: ${NOTHING_TO_SWITCH_TEXT} To move it yourself, run align handoff ${s.id} and give the result to a session of the other coding app.\n` });
  assert.equal(rec.calls.length, 1);
  assert.equal(failovers(s.db()).length, 1);

  // With nothing answering at the service's socket, the person is told the task waits for the service.
  const down = stopped(t);
  const downRec = recorder();
  const d = await down.run([down.id, "--to", "gemini"], { failoverDispatch: downRec.dispatch });
  assert.equal(d.code, 0, d.err);
  assert.equal(d.out, `${down.name}: handed from Claude Code to Gemini CLI. The Codex session is busy; the task is delivered at the start of its next turn.\n${FAILOVER_SERVICE_DOWN_TEXT}\n`);
  assert.equal(downRec.calls[0].harness, "gemini-cli", "--to is read through the harness names");
  assert.equal(failovers(down.db())[0].to_harness, "gemini-cli");

  // The harness that stopped is not a target: exit 2, and the stop still waits for an answer.
  const same = stopped(t);
  const sameRec = recorder();
  for (const to of ["claude", "claude-code"]) {
    const r2 = await same.run([same.id, "--to", to], { failoverDispatch: sameRec.dispatch });
    assert.deepEqual(r2, { code: 2, out: "", err: "align: Claude Code is the coding app that stopped. Name another one with --to.\n" }, to);
  }
  assert.equal(sameRec.calls.length, 0);
  assert.deepEqual(failovers(same.db()).map((f) => f.status), ["prompted"]);
});

test("mission failover <id>: no stop on record, an old one, and a hand-over that fails all exit 1; a failed one can be run again", async (t) => {
  const quiet = stopped(t, { stop: false });
  const rec = recorder();
  const none = await quiet.run([quiet.id], { failoverDispatch: rec.dispatch });
  assert.equal(none.code, 1);
  assert.ok(none.err.startsWith(`align: ${NOTHING_TO_SWITCH_TEXT} To move it yourself, run align handoff ${quiet.id} `));
  assert.equal(none.out, "");
  const old = stopped(t, { stoppedAt: NOW - 25 * HOUR });
  const stale = await old.run([old.id], { failoverDispatch: rec.dispatch });
  assert.equal(stale.code, 1);
  assert.ok(stale.err.startsWith(`align: ${NOTHING_TO_SWITCH_TEXT}`));
  assert.equal(rec.calls.length, 0);
  assert.deepEqual(failovers(old.db()).map((f) => f.status), ["prompted"], "an old row is left as it is");
  assert.deepEqual(failovers(quiet.db()), []);

  // The dispatch port fails: exit 1 with its reason, and the same command can be run again (a new prompted row).
  const s = stopped(t);
  const failing = recorder({ ok: false, note: "The Codex session could not be reached (synthetic).", session_id: null });
  const failed = await s.run([s.id], { failoverDispatch: failing.dispatch });
  assert.equal(failed.code, 1);
  assert.equal(failed.out, "");
  assert.ok(failed.err.startsWith(`align: ${s.name} was not handed over. `), failed.err);
  assert.deepEqual(failovers(s.db()).map((f) => f.status), ["failed"]);
  s.db().close();
  const retry = await s.run([s.id], { failoverDispatch: recorder().dispatch, serviceHealth: async () => ({ ok: true, wake: null }) });
  assert.equal(retry.code, 0, retry.err);
  assert.deepEqual(failovers(s.db()).map((f) => f.status), ["failed", "dispatched"]);
  s.db().close();

  // No way to hand it over here (the port is null): the engine's sentence, exit 1.
  const noPort = stopped(t);
  const refused = await noPort.run([noPort.id], { failoverDispatch: null });
  assert.equal(refused.code, 1);
  assert.ok(refused.err.startsWith(`align: ${noPort.name} was not handed over. `), refused.err);
  assert.deepEqual(failovers(noPort.db()).map((f) => f.status), ["failed"]);
});

test("mission failover <id> with its own dispatch: who runs it and what the background service does decide whether this process pushes", async (t) => {
  assert.equal(CLI_PUSH_WAIT_MS, 90_000);
  const run = async (o: { person: boolean; health: Record<string, unknown> | null; codex: "idle" | "active" | null }) => {
    const s = stopped(t, { codex: o.codex });
    const wake = fakeWake({ now: () => NOW });
    const r = await s.run([s.id], { personPresent: o.person, serviceHealth: async () => o.health, wake: wake.deps, spawn: null, workspaceHome: path.join(s.l.home, ".align"), pushWaitMs: 5_000 });
    const out = { s, r, runs: wake.runs.map((x) => x.cmd), rows: dispatches(s.db()), decided: failovers(s.db()) };
    s.db().close();
    assert.equal(fs.existsSync(path.join(s.l.home, ".align")), false, "the workspace home is only read");
    return out;
  };
  const handed = (s: Stopped, note: string) => `${s.name}: handed from Claude Code to Codex. ${note}\n`;

  // An agent's shell with no pushing service: the task is queued for the session's next hook, and nothing is run.
  const agent = await run({ person: false, health: null, codex: "idle" });
  assert.deepEqual([agent.r.code, agent.r.err], [0, ""]);
  assert.equal(agent.r.out, `${handed(agent.s, `The Codex session is idle and active push is off; delivered at its next hook. ${AGENT_SHELL_NOTE}`)}${FAILOVER_SERVICE_DOWN_TEXT}\n`);
  assert.deepEqual(agent.runs, []);
  // Written from the path taken: no person decided, so the row names none, and its note says who asked.
  assert.deepEqual(agent.decided, [{ status: "dispatched", from_harness: "claude-code", to_harness: "codex", decided_by: null, decided_via: null }]);
  assert.deepEqual(agent.rows, [{ harness: "codex", rung: "mailbox", state: "queued", target_session_id: "cx-synthetic-1" }]);
  const agentBusy = await run({ person: false, health: { ok: true, wake: null }, codex: "active" });
  assert.equal(agentBusy.r.out, handed(agentBusy.s, `The Codex session is busy; the task is delivered at the start of its next turn. ${AGENT_SHELL_NOTE}`));
  assert.deepEqual(agentBusy.runs, []);

  // A person with no pushing service: this process wakes the idle session itself, and waits for it.
  const person = await run({ person: true, health: null, codex: "idle" });
  assert.deepEqual([person.r.code, person.r.err], [0, ""]);
  assert.equal(person.r.out, `Handing ${person.s.name} over. Waking a session can take up to a minute.\n${handed(person.s, "Delivered to the idle Codex session (queued and resumed).")}${FAILOVER_SERVICE_DOWN_TEXT}\n`);
  assert.deepEqual(person.runs, ["codex"], "one push, by this process");
  assert.deepEqual(person.rows, [{ harness: "codex", rung: "wake", state: "delivered", target_session_id: "cx-synthetic-1" }]);
  assert.deepEqual(person.decided, [{ status: "dispatched", from_harness: "claude-code", to_harness: "codex", decided_by: "human_cli", decided_via: null }]);

  // The service runs with active push: this process queues the task and leaves the push to the service, so a session
  // is never woken twice. That holds for a person and for an agent.
  for (const who of [true, false]) {
    const served = await run({ person: who, health: { ok: true, wake: { relay: false } }, codex: "idle" });
    assert.deepEqual([served.r.code, served.r.err], [0, ""]);
    assert.equal(served.r.out, handed(served.s, `The task is queued for the idle Codex session, and Align's background service wakes it.${who ? "" : ` ${AGENT_SHELL_NOTE}`}`));
    assert.deepEqual(served.decided.map((d) => d.decided_by), [who ? "human_cli" : null]);
    assert.deepEqual(served.runs, [], "nothing is pushed from here");
    assert.deepEqual(served.rows, [{ harness: "codex", rung: "wake", state: "queued", target_session_id: "cx-synthetic-1" }]);
  }

  // The person answered Hold (here on the phone). A session's shell cannot turn that into a switch: nothing is
  // written, nothing is handed over, and the row stays the person's. A terminal alone does not prove a person either
  // (an agent passes that check under a pseudo-terminal with its markers removed), so changing the Hold takes the
  // person's signed approval for that row and target.
  const heldBy = async (person: boolean, over: MissionDeps | ((s: Stopped) => MissionDeps) = {}) => {
    const s = stopped(t, { codex: "idle" });
    const d = s.db();
    const fo = String((d.prepare("SELECT failover_id FROM failovers").get() as { failover_id: string }).failover_id);
    const held = await decideFailover(d, fo, { decision: "hold", by: "human_remote", via: "slack" }, null, NOW - 30_000);
    d.close();
    const wake = fakeWake({ now: () => NOW });
    let r: Ran | McStop;
    try {
      r = await s.run([s.id, "--to", "codex"], { personPresent: person, serviceHealth: async () => ({ ok: true, wake: { relay: false } }), wake: wake.deps, spawn: null, workspaceHome: path.join(s.l.home, ".align"), pushWaitMs: 5_000, ...(typeof over === "function" ? over(s) : over) });
    } catch (err) {
      if (!(err instanceof McStop)) throw err;
      r = err;
    }
    const confirmations = s.db().prepare("SELECT kind, actor, bound_to FROM human_confirmations ORDER BY created_at, confirmation_id").all().map((x) => ({ ...x }));
    const out = { s, held, r, decided: failovers(s.db()), rows: dispatches(s.db()), confirmations };
    s.db().close();
    return out;
  };
  const untouched = (h: Awaited<ReturnType<typeof heldBy>>, label: string): void => {
    assert.deepEqual(h.decided, [{ status: "held", from_harness: "claude-code", to_harness: null, decided_by: "human_remote", decided_via: "slack" }], label);
    assert.deepEqual(h.rows, [], `${label}: no task was queued, so the service wakes nothing`);
  };
  const agentHeld = await heldBy(false);
  assert.deepEqual(agentHeld.r, { code: 1, out: "", err: `align: ${HELD_BY_PERSON_TEXT} Run this command yourself in a terminal; an agent can't run it.\n` });
  untouched(agentHeld, "agent shell");
  // The terminal check passes (as under script(1)) but no approval key answers: the "needs your key" refusal, nothing changes.
  const noKey = await asTerminal(() => heldBy(true, { approvalPort: fakeApprovalPort({ refuse: "not_enrolled", now: () => NOW }), verifier: fakeVerifier({ deviceId: null }) }));
  assert.ok(noKey.r instanceof McStop, JSON.stringify(noKey.r));
  assert.deepEqual([noKey.r.code, noKey.r.message, noKey.r.hint], [1, needsKeyText("align mission failover"), notEnrolledHint("darwin")]);
  untouched(noKey, "no key");
  assert.deepEqual(noKey.confirmations, []);
  // The terminal check passes by override only (stdin and stdout are not a terminal): refused before any window.
  const port = fakeApprovalPort({ now: () => NOW });
  const piped = await heldBy(true, { approvalPort: port, verifier: fakeVerifier() });
  assert.ok(piped.r instanceof McStop);
  assert.deepEqual([piped.r.message, piped.r.hint], [personOnlyText("align mission failover"), PERSON_ONLY_HINT]);
  assert.equal(port.requests.length, 0);
  untouched(piped, "not a terminal");
  // Windows has no approval key: refused before any window.
  const winPort = fakeApprovalPort({ platform: "win32", now: () => NOW });
  const windows = await asTerminal(() => heldBy(true, { approvalPort: winPort, verifier: fakeVerifier(), platform: "win32" }));
  assert.ok(windows.r instanceof McStop);
  assert.equal(windows.r.message, windowsOverrideText("align mission failover"));
  assert.equal(winPort.requests.length, 0);
  untouched(windows, "windows");
  // The person with their key: one window for this row and target, spent on the row, and the switch is theirs.
  const keyPort = fakeApprovalPort({ now: () => NOW });
  const personHeld = await asTerminal(() => heldBy(true, { approvalPort: keyPort, verifier: fakeVerifier() }));
  assert.ok(!(personHeld.r instanceof McStop), String(personHeld.r));
  assert.equal(personHeld.r.code, 0, personHeld.r.err);
  assert.deepEqual(personHeld.decided.map((d) => [d.status, d.decided_by]), [["held", "human_remote"], ["dispatched", "human_cli"]]);
  assert.deepEqual(keyPort.requests, [failoverHoldRequest(personHeld.held, { mission_id: personHeld.s.id, title: personHeld.s.title }, "codex")]);
  assert.equal(isSafeStatement(relaxStatement(keyPort.requests[0].statement)), true, "the approval window shows it as written");
  assert.deepEqual(personHeld.confirmations, [{ kind: "cli_override", actor: "human_cli", bound_to: failoverHoldBinding(personHeld.held.failover_id) }]);
  // The Hold changes while the window is open (here another program rewrites who answered it): the approval names the
  // Hold the person was shown, so it is not spent on the row as it is now, and nothing is handed over.
  const later = fakeApprovalPort({ now: () => NOW });
  const changed = await asTerminal(() => heldBy(true, (s) => ({
    approvalPort: {
      platform: "darwin",
      confirm: async (req) => {
        s.db().prepare("UPDATE failovers SET decided_by = 'human_cli', decided_via = NULL").run();
        return later.confirm(req);
      },
    },
    verifier: fakeVerifier(),
  })));
  if (changed.r instanceof McStop) assert.fail(changed.r.message);
  assert.deepEqual(changed.r, { code: 1, out: "", err: `align: ${HOLD_CHANGED_TEXT}\n` });
  assert.deepEqual(changed.decided.map((d) => d.status), ["held"]);
  assert.deepEqual(changed.rows, []);
  assert.deepEqual(changed.confirmations, [{ kind: "cli_override", actor: "human_cli", bound_to: null }], "recorded, never spent");

  // No live session of the other harness: the task waits for one; this command starts no worker session.
  const nobody = await run({ person: true, health: null, codex: null });
  assert.equal(nobody.r.code, 0, nobody.r.err);
  assert.ok(nobody.r.out.includes(handed(nobody.s, "No live Codex session on this mission. The task is delivered when one starts.")));
  assert.deepEqual(nobody.runs, []);
  assert.deepEqual(nobody.rows, [{ harness: "codex", rung: "deferred", state: "spawn_deferred", target_session_id: null }]);
});

test("mission failover as the real CLI routes it: the workspace's stop is read from the caller's own ALIGN_HOME, not from ~/.align, so a stopped session is not pushed", posixOnly, async (t) => {
  // mcMain takes no clock, so this mission's stop and its sessions are placed at the real time.
  const real = Date.now();
  const s = stopped(t, { codex: "idle", stoppedAt: real - MIN });
  s.db().prepare("UPDATE sessions SET started_at = ?, last_active_at = ?, idle_since = CASE WHEN status = 'idle' THEN ? ELSE NULL END").run(real - HOUR, real - MIN, real - MIN);
  s.db().close();
  // The person keeps the workspace agent's home somewhere else than ~/.align, and the workspace stopped the Codex session.
  const custom = path.join(s.l.root, "custom-align");
  const latch = layout.latch(custom, localId("codex", "cx-synthetic-1"));
  fs.mkdirSync(path.dirname(latch), { recursive: true, mode: 0o700 });
  fs.writeFileSync(latch, JSON.stringify({ v: 1, stopped: true, directive_id: "dir_synthetic_1", seq: 1, at: new Date(real - MIN).toISOString() }), { mode: 0o600 });
  const before = fs.readdirSync(custom, { recursive: true }).sort();
  const o = { out: "", err: "" };
  // The caller's own environment, as src/cli.ts hands it over: ALIGN_HOME is the workspace home. No service answers,
  // and a person runs the command, so this process would push the task itself.
  // mcChildEnv puts the shims first on PATH: this process builds the real push ports from this environment, and
  // without a PATH they would look in the usual install folders, where a real codex may be.
  const parentEnv = mcChildEnv({ HOME: s.l.home, ALIGN_HOME: custom, ALIGN_SUPERVISION_HOME: s.l.sup });
  assert.equal(findOnPath("codex", withWakePath(parentEnv.PATH, s.l.home)), path.join(SHIMS_DIR, "codex"), "a push from this test could only ever run the shim");
  const code = await asTerminal(() => mcMain("mission", ["failover", s.id, "--to", "codex"], parentEnv, { out: (x) => void (o.out += x), err: (x) => void (o.err += x) }));
  assert.equal(code, 0, o.err);
  // The stop under the custom home was seen: nothing was pushed (a push would have run the codex shim), and the task
  // waits in the mailbox with the reason.
  assertNoShimRun();
  const d = s.db();
  assert.deepEqual(dispatches(d), [{ harness: "codex", rung: "wake", state: "queued", target_session_id: "cx-synthetic-1" }], "queued, not delivered");
  const note = String((d.prepare("SELECT delivery_note FROM mailbox_messages WHERE to_session_id = 'cx-synthetic-1'").get() as { delivery_note: string | null }).delivery_note);
  assert.match(note, /workspace stopped the session or held its goal/);
  d.close();
  assert.equal(o.out, `Handing ${s.name} over. Waking a session can take up to a minute.\n${s.name}: handed from Claude Code to Codex. `
    + `The idle Codex session could not be woken now (workspace stopped the session or held its goal); the task is delivered at its next hook.\n${FAILOVER_SERVICE_DOWN_TEXT}\n`);
  // Both workspace homes are only read: nothing new under the custom one, and ~/.align is not created.
  assert.deepEqual(fs.readdirSync(custom, { recursive: true }).sort(), before);
  assert.equal(fs.existsSync(path.join(s.l.home, ".align")), false);
});

// ---- the real CLI -----------------------------------------------------------------------------------------------------

test("help: align remote --help and align mission --help print the new lines, and the registry routes remote", async (t) => {
  const help = commandHelp("remote");
  assert.ok(help.startsWith("  align remote slack setup --channel <id> --allow <user-id>[,<user-id>] [--allow-software-key] | status | test | off [--forget]\n"), help);
  assert.match(help, /a\n {31}person only, with their approval key; it is refused on Windows for now\)\n {31}Approve only what you started\. An agent can run this command too\.$/);
  const mission = commandHelp("mission");
  // The failover line names both causes (D44) and, like the Slack setup line, the Windows refusal of --auto on.
  assert.match(mission, /\n {2}align mission failover <mission id> \[--to <harness>\] \| --auto on\|off \[--allow-software-key\]\n {31}hand a mission whose coding app stopped on a usage limit or on repeated provider\n {31}errors to another coding app now, or let Align make that switch without asking\n {31}\(--auto on: a person only, with their approval key; refused on Windows for now\)\n {31}Approve only what you started\. An agent can run this command too\.$/);
  assert.match(commandHelp("watch"), /--auto-heal sends a failed check's log to a session so it can fix it \(a\n {31}person only, with their approval key; refused on Windows for now\)\n/);
  assert.ok(mission.startsWith("  align mission enable|disable|status|list|show|archive|pass\n"), "the short help line is unchanged");
  for (const line of `${help}\n${mission}`.split("\n")) assert.ok(line.length <= 160, line);
  assert.doesNotMatch(`${help}${mission}`, /[\u2013\u2014]/);

  const l = lab(t);
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: l.home, ALIGN_HOME: path.join(l.home, ".align"), ALIGN_SUPERVISION_HOME: l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
  const shown = run("remote", "--help");
  assert.deepEqual([shown.status, shown.stdout, shown.stderr], [0, `${help}\n`, ""]);
  assert.ok(shown.stdout.split("\n")[0].startsWith("  align remote slack setup"));
  // From a pipe: setup is refused with the person-only text; status and off answer; nothing is created.
  const setup = run("remote", ...SETUP);
  assert.deepEqual([setup.status, setup.stdout, setup.stderr], [1, "", PERSON_ONLY("align remote slack setup")]);
  const status = run("remote", "slack", "status");
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, "Slack: not set up. Run `align remote slack setup --channel <id> --allow <user-id>`.\nBackground service: not running. Start it with `align supervise up`.\n");
  const off = run("remote", "slack", "off");
  assert.deepEqual([off.status, off.stdout], [0, "Slack is not set up on this computer, so there was nothing to turn off.\n"]);
  const bad = run("remote", "slack", "setup", "--token", "x");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^align: Unknown option --token\.\n\nusage: align remote slack setup /);
  assert.deepEqual(fs.readdirSync(l.home), [], "neither the workspace home nor the supervision home was created");
  assertNoShimRun();
});

test("as a person at a terminal without a key this terminal can use, mission failover --auto on is refused with the needs-your-key text, and remote slack setup stops at its token prompt", posixOnly, async (t) => {
  const s = stopped(t);
  const now = Date.now();
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: s.l.home, ALIGN_HOME: path.join(s.l.home, ".align"), ALIGN_SUPERVISION_HOME: s.l.sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  let hint: string;
  if (process.platform === "darwin") {
    // With no key at all, a Mac would set one up with a real Touch ID window. Set up a key this terminal cannot use
    // instead: a software key held only in this test process's memory, never written where the CLI could use it.
    // Enrolled as a software key, so the CLI child neither builds nor runs the Swift approval window (D39).
    const answer = await v3ApprovalPort({ HOME: s.l.home, ALIGN_HOME: s.l.sup }, { helper: softwareHelper(Date.now, { assurance: "software-key" }), platform: "darwin", io: { err: () => {} } })
      .confirm({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: now + HOUR }), statement: "Let agents work on relay-refactor?" });
    assert.ok(!("refused" in answer));
    env.ALIGN_ALLOW_SOFTWARE_KEY = "1"; // or a Mac counts it as no key
    hint = "The approval did not verify, so nothing changed. Run the command again.";
  } else {
    hint = notEnrolledHint("linux"); // no key set up, and no --allow-software-key
  }
  /** The CLI from source under a pseudo-terminal (`script`), with no agent marker in its environment. */
  const asPerson = async (args: string[]): Promise<{ status: number | null; out: string }> => {
    const quote = (x: string) => `'${x.replaceAll("'", "'\\''")}'`;
    const command = [process.execPath, CLI, ...args];
    const [file, scriptArgs] = process.platform === "darwin" ? ["script", ["-q", "/dev/null", ...command]] : ["script", ["-qec", command.map(quote).join(" "), "/dev/null"]];
    if (process.platform !== "darwin") {
      // The Linux `script` passes the end of its input on once, and before the prompt is ready it is lost. So its input
      // stays open until the prompt is on the screen.
      const child = spawn(file, scriptArgs, { env, timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      const seen = (chunk: Buffer): void => {
        out += chunk.toString("utf8");
        if (out.includes("it is not shown")) child.stdin.end();
      };
      child.stdout.on("data", seen);
      child.stderr.on("data", seen);
      child.stdin.on("error", () => {});
      const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
      return { status, out: out.replaceAll("\r\n", "\n") };
    }
    const r = spawnSync(file, scriptArgs, { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    return { status: r.status, out: `${r.stdout}${r.stderr}`.replace(/^\^D\x08\x08/, "").replaceAll("\r\n", "\n") };
  };
  for (const [args, label] of [
    [["remote", ...SETUP], "align remote slack setup"],
    [["mission", "failover", s.id, "--auto", "on"], "align mission failover --auto on"],
  ] as const) {
    const piped = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
    assert.deepEqual([piped.status, piped.stdout, piped.stderr], [1, "", PERSON_ONLY(label)], label);
    const r = await asPerson([...args]);
    assert.equal(r.status, 1, `${label}: ${r.out}`);
    if (label === "align remote slack setup") {
      // Setup asks for its approval last, for exactly the settings Slack accepted. Here nothing can be typed (stdin
      // is closed), so it stops at the first token prompt: no approval is asked for and nothing is saved. The refusal
      // of an approval is covered in-process ("setup without the approval saves nothing").
      assert.ok(r.out.startsWith(`${SLACK_APP_STEPS}\n`), r.out);
      assert.ok(r.out.endsWith(`align: ${NO_PROMPT_TEXT} Run this command yourself in a terminal. Nothing was saved.\n`), r.out);
      assert.doesNotMatch(r.out, /approval key|Bot token/);
    } else {
      assert.ok(r.out.endsWith(`align: ${needsKeyText(label)} ${hint}\n`), `${label}: ${r.out}`);
    }
  }
  assert.equal(readSlackConfig(s.l.sup).state, "absent", "no Slack settings were written");
  assert.equal(autoFailoverOn(s.db(), s.id), false, "the switch is still off");
  assert.equal(fs.existsSync(path.join(s.l.sup, "approvals", "bin")), false, "the CLI neither built nor put the approval window program in place");
  assert.equal(fs.existsSync(path.join(s.l.home, ".align")), false);
  assertNoShimRun();
});

test("the README and help state each known limit a person meets: headless workers, the key pin, the code page, approving only what you started", () => {
  const readme = fs.readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
  const section = (heading: string): string => {
    const at = readme.indexOf(heading);
    assert.ok(at >= 0, heading);
    const end = readme.indexOf("\n#", at + heading.length);
    return readme.slice(at, end < 0 ? undefined : end);
  };
  const cannot = section("### What Align cannot stop");
  // A worker started with --allow-spawn gets no permission option, and which harness settings let it edit is unknown.
  assert.match(cannot, /`align mission enable --allow-spawn`[^\n]*no permission option[^\n]*has not been checked/);
  // The key pin is rebuilt at start: replacing the key and approvals/pin.json while the service is stopped is not seen.
  assert.match(cannot, /\*\*The background service stopped\.\*\*[^\n]*`approvals\/pin\.json`[^\n]*while the service is stopped is not detected/);
  assert.match(cannot, /Approve only what you started\./);
  // D50 (R3-4): the person check behind the supervisor label is best effort.
  assert.match(cannot, /\*\*Who ran `align supervise steer`\.\*\*[^\n]*pseudo-terminal[^\n]*strong hint, not proof/);
  // R3-68: file leases are compared as text, are not checked while the service is stopped, and miss paths Align cannot read.
  assert.match(cannot, /\*\*File leases between lanes\.\*\*[^\n]*symbolic link[^\n]*while the background service is stopped the hooks do not check them[^\n]*variable/);
  // icacls prints a user or domain name in the console code page, so the read-back fails for such a name too.
  assert.match(section("### Windows"), /\*\*The supervision home must stay private\.\*\*[^\n]*user name or domain name[^\n]*console code page/);
  assert.match(MISSION_USAGE, /A worker gets no\s+permission option: your own Claude Code or Codex settings decide what it may edit/);
  for (const help of [MISSION_USAGE, PASS_USAGE]) assert.match(help, /approve only what\s+you started, because an agent can start a command that opens the window\./);
  // Known limit 5 (R2-46): the help of every command that opens the approval window says it too, in align advanced and
  // in align <command> --help.
  const blocks = `${HELP}\n${ADVANCED_HELP}`.split(/\n(?=  align )/);
  const keyed = blocks.filter((b) => b.includes("approval key"));
  assert.ok(keyed.length >= 15, `${keyed.length} blocks name the approval key`);
  for (const b of keyed) assert.match(b, /\n {31}Approve only what you started\. An agent can run this command too\.(?:\n|$)/, b.split("\n")[0]);
  for (const cmd of ["approve-action", "mode", "boundary", "fleet", "mission", "audit", "update", "lane", "watch", "remote", "clean"]) {
    assert.match(commandHelp(cmd), /Approve only what you started\./, cmd);
  }
  // R3-64: the usage text a command prints itself (`align <command> help`, a bare command, a usage error) says it too,
  // wherever it names the approval key.
  const usages: Record<string, string> = {
    WATCH_USAGE, CLEAN_USAGE, UPDATE_USAGE, REMOTE_USAGE, SUPERVISE_USAGE, MISSION_USAGE, PASS_USAGE, OPEN_USAGE,
    FOCUS_USAGE, TOP_USAGE,
  };
  const named = Object.entries(usages).filter(([, text]) => text.includes("approval key"));
  assert.ok(named.length >= 7, named.map(([n]) => n).join(", "));
  for (const [name, text] of named) assert.match(text.replace(/\s+/g, " "), /approve only what you started/i, name);
  for (const text of Object.values(usages)) assert.doesNotMatch(text, /[\u2013\u2014]/);
  for (const text of [cannot, MISSION_USAGE, PASS_USAGE]) assert.doesNotMatch(text, /[\u2013\u2014]/);
  // R2-44: the failover label rests on the terminal check, and the README says so where it promises the label and in
  // the limit that lists what rests on that check. It no longer says a shell's switch is never recorded as yours.
  const watches = section("### Watches and phone approvals");
  assert.doesNotMatch(watches, /never recorded as your decision/);
  assert.match(watches, /\*\*Failover:\*\*[^\n]*That label rests on the terminal check[^\n]*has its switch recorded as yours\./);
  assert.match(watches, /\*\*A person's terminal\.\*\*[^\n]*So does the label of a failover switch: one asked for from a terminal is recorded as your decision/);
  // R2-43: while a lock is set, a Hold change is refused from a session's shell, and the README names what is not.
  assert.match(watches, /while a lock is set the service refuses that command from a session's shell before any approval window opens\./);
  assert.match(cannot, /\*\*Approving a window you did not start\.\*\*[^\n]*changing a Hold to a switch, cancelling a watch you set or a lease, resuming a session the budget breaker paused[^\n]*`align lane create --verify` is not refused/);
});

test("P1 #5: align remote slack off and fresh slack setup revoke remote_escalate proofs, clear flags, and bind escalation to active setup proof_id", async (t) => {
  const l = lab(t);
  const verifier = fakeVerifier();
  const r1 = rig();
  const setup1 = await asTerminal(() => remote(l, SETUP, { ...r1.deps, verifier }));
  assert.equal(setup1.code, 0, setup1.err);
  const cfg1 = readSlackConfig(l.sup);
  assert.equal(cfg1.state, "ok");
  assert.ok(cfg1.state === "ok" && cfg1.cfg.proof_id);

  // Opt in to remote_escalate via signed confirmation.
  const escOut = { out: "", err: "" };
  const escCode = await asTerminal(() =>
    remoteEscalateCommand(["on", "--json"], l.env, {
      out: (s) => void (escOut.out += s),
      err: (s) => void (escOut.err += s),
      now: () => NOW + MIN,
      clock: () => NOW + MIN,
      personPresent: true,
      platform: "darwin",
      approvalPort: fakeApprovalPort({ now: () => NOW + MIN }),
      verifier,
    }),
  );
  assert.equal(escCode, 0, escOut.err);
  const withEsc = readSlackConfig(l.sup);
  assert.equal(withEsc.state, "ok");
  assert.ok(withEsc.state === "ok" && withEsc.cfg.allow_remote_escalate === true && withEsc.cfg.remote_escalate_proof_id);
  const savedConfirmed = withEsc.cfg;

  {
    const db = openDb(path.join(l.sup, "align.db"));
    try {
      assert.equal(remoteEscalateConfirmed(db, verifier, savedConfirmed), true);
    } finally {
      db.close();
    }
  }

  // `align remote slack off` clears allow_remote_escalate / remote_escalate_proof_id AND revokes remote_escalate: proofs.
  const off = await remote(l, ["slack", "off"], { personPresent: false });
  assert.equal(off.code, 0, off.err);
  const afterOff = readSlackConfig(l.sup);
  assert.equal(afterOff.state, "ok");
  if (afterOff.state === "ok") {
    assert.equal(isRemoteEscalateEnabled(afterOff.cfg), false);
    assert.equal(afterOff.cfg.remote_escalate_proof_id, undefined);
  }
  {
    const db = openDb(path.join(l.sup, "align.db"));
    try {
      const activeEsc = db
        .prepare("SELECT confirmation_id FROM human_confirmations WHERE bound_to LIKE ?")
        .all(`${REMOTE_ESCALATE_BINDING_PREFIX}%`);
      assert.deepEqual(activeEsc, [], "all remote_escalate: proofs are revoked on slack off");
      // Restoring the old slack.json back onto disk must STILL fail remoteEscalateConfirmed.
      writeSlackConfig(l.sup, savedConfirmed);
      assert.equal(remoteEscalateConfirmed(db, verifier, savedConfirmed), false);
    } finally {
      db.close();
    }
  }

  // Re-setup Slack + re-enable allow_remote_escalate, then run a fresh slack setup: fresh setup revokes prior
  // remote_escalate proofs, clears the flags, and produces a new proof_id that invalidates any spliced old proof.
  const r2 = rig({ port: fakeApprovalPort({ now: () => NOW + 2 * MIN }) });
  assert.equal((await asTerminal(() => remote(l, SETUP, { ...r2.deps, verifier, now: () => NOW + 2 * MIN }))).code, 0);
  assert.equal(
    await asTerminal(() =>
      remoteEscalateCommand(["on"], l.env, {
        out: () => {},
        err: () => {},
        now: () => NOW + 3 * MIN,
        clock: () => NOW + 3 * MIN,
        personPresent: true,
        platform: "darwin",
        approvalPort: fakeApprovalPort({ now: () => NOW + 3 * MIN }),
        verifier,
      }),
    ),
    0,
  );
  const esc2 = readSlackConfig(l.sup);
  assert.equal(esc2.state, "ok");
  assert.ok(esc2.state === "ok" && esc2.cfg.remote_escalate_proof_id);
  const oldEscProofId = esc2.cfg.remote_escalate_proof_id;

  const r3 = rig({ port: fakeApprovalPort({ now: () => NOW + 4 * MIN }) });
  assert.equal((await asTerminal(() => remote(l, SETUP, { ...r3.deps, verifier, now: () => NOW + 4 * MIN }))).code, 0);
  const afterResetup = readSlackConfig(l.sup);
  assert.equal(afterResetup.state, "ok");
  assert.ok(afterResetup.state === "ok");
  assert.equal(afterResetup.cfg.allow_remote_escalate, undefined);
  assert.equal(afterResetup.cfg.remote_escalate_proof_id, undefined);
  assert.notEqual(afterResetup.cfg.proof_id, esc2.cfg.proof_id);

  const db = openDb(path.join(l.sup, "align.db"));
  try {
    const activeEsc = db
      .prepare("SELECT confirmation_id FROM human_confirmations WHERE bound_to LIKE ?")
      .all(`${REMOTE_ESCALATE_BINDING_PREFIX}%`);
    assert.deepEqual(activeEsc, [], "fresh slack setup revokes earlier remote_escalate: proofs");
    // Even splicing old remote_escalate_proof_id onto the new config fails because sha256 binds proof_id.
    const spliced = { ...afterResetup.cfg, allow_remote_escalate: true, remote_escalate_proof_id: oldEscProofId };
    assert.equal(remoteEscalateConfirmed(db, verifier, spliced), false);
  } finally {
    db.close();
  }
});

test("Gap #14: align mission failover executes atomic Baton lane handoff when the mission owns a live align lane", async (t) => {
  const s = stopped(t, { codex: null });
  const wt = path.join(s.l.root, "worktrees", "baton-lane");
  fs.mkdirSync(wt, { recursive: true });
  {
    const d = s.db();
    d.prepare(
      `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, owner_session_id, owner_harness, status, created_at, updated_at)
       VALUES ('ln_failover-a', ?, ?, ?, 'lane/failover-a', 'main', 24200, 24209, '["src/failover/**"]', 'cc-synthetic-1', 'claude-code', 'active', ?, ?)`,
    ).run(s.id, path.join(s.l.home, "relay-refactor"), wt, NOW - HOUR, NOW - MIN);
    d.close();
  }

  let spawnedHarness: string | null = null;
  let spawnedCwd: string | null = null;
  let spawnedPrompt = "";
  const r = await s.run([s.id, "--to", "codex"], {
    personPresent: true,
    serviceHealth: async () => ({ ok: true, wake: { relay: true } }),
    batonSpawn: async (res) => {
      spawnedHarness = res.to_harness;
      spawnedCwd = res.spec.cwd;
      spawnedPrompt = res.spec.args[res.spec.args.length - 1] ?? "";
      return { ok: true, handle: "pid:55111" };
    },
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Passed baton to Codex in lane ln_failover-a/);
  assert.equal(spawnedHarness, "codex");
  assert.equal(spawnedCwd, wt);
  assert.match(spawnedPrompt, /\[Align handoff\]/);

  const d = s.db();
  try {
    const outSes = d.prepare("SELECT status, handoff_sha FROM sessions WHERE session_id = 'cc-synthetic-1'").get() as {
      status: string;
      handoff_sha: string | null;
    };
    assert.equal(outSes.status, "paused");
    assert.ok(outSes.handoff_sha && outSes.handoff_sha.length === 64);
    const lane = d.prepare("SELECT owner_harness, owner_session_id, worktree_path FROM lanes WHERE lane_id = 'ln_failover-a'").get() as {
      owner_harness: string;
      owner_session_id: string | null;
      worktree_path: string;
    };
    assert.deepEqual({ ...lane }, { owner_harness: "codex", owner_session_id: null, worktree_path: wt });
    const launches = listLaunches(d, { mission_id: s.id });
    assert.equal(launches.length, 1);
    assert.equal(getLaunch(d, launches[0].launch_id)?.recipe, "relay");
  } finally {
    d.close();
  }
  assertNoShimRun();
});

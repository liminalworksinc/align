// `align remote slack setup | status | test | off` (PLAN PR 5 task 10, spec 3.3 and 6.1): the phone remote. Alerts and
// approval cards go to a Slack channel through a Slack app the person creates; Align's background service holds the
// connection (remote/slack.ts). This module only writes and reads the settings file (remote/config.ts) and asks the
// service two things over its private socket: how the connection is (GET /health) and to post a test card
// (POST /remote/test).
//
// Rules:
//   - setup decides who may approve from Slack, so it takes a person (mc-person.ts, D28) and a signed confirmation
//     from their approval key (confirmCli, kind cli_override, command remote_setup, D34). The confirmation covers
//     everything the background service will act on: the workspace, the channel, the approvers and both tokens
//     (remote/config.ts slackSetupSha256). Its id is written into the settings file, and the service uses the
//     settings only while that confirmation verifies for what the file holds (PLAN B10 rule 5). The workspace is
//     known only once Slack accepted the bot token, so the order is: the person check (an agent, or Windows, is
//     refused before anything is asked or written), the two tokens, the two Slack checks, then the approval window,
//     which names the workspace, the channel and the approvers. An approval is asked only for settings that are
//     ready to be saved; when the file then cannot be written, the approval is revoked. A new setup revokes every
//     earlier one. On Windows, where Align has no approval key, setup is refused (D21). status and test ask the
//     background service there as elsewhere, over its named pipe (PR 6).
//   - The two tokens are typed at a prompt that does not show them. They are never taken from the command line or
//     the environment, never printed, and never part of an error. Their shape is checked before Slack is asked
//     anything; then Slack is asked twice, each call with one token: auth.test (the bot token; gives the workspace)
//     and apps.connections.open (the app-level token; the address it returns is thrown away).
//   - off is a tightening: anyone may run it, an agent too. It also revokes the setup confirmation, so the file
//     cannot be switched back on by editing it. Turning Slack on again is setup, with its confirmation.
//   - status shows the tokens only as "set".
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home). Only setup creates
// anything there; status, test and off never do (off opens the ledger only when it exists).
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { openDb } from "./db/open.ts";
import { isPrivateSocket, requestOptions } from "./endpoint.ts";
import {
  bindConfirmation, confirmCli, confirmPreflight, relaxWhat, revokeBoundConfirmationsWithPrefix, revokeConfirmation, v3ApprovalPort, v3ProofVerifier,
  type ApprovalPort, type ProofVerifier, type RelaxRequest,
} from "./engine/confirm.ts";
import { redactSecrets, stripUnsafeText } from "./engine/text-checks.ts";
import { parseOptions } from "./mc-cli.ts";
import { McStop, requirePersonFor } from "./mc-person.ts";
import { layout } from "./paths.ts";
import {
  APP_TOKEN, BOT_TOKEN, CHANNEL_ID, readSlackConfig, REMOTE_ESCALATE_BINDING_PREFIX, SLACK_APPROVERS_MAX, SLACK_SETUP_COMMAND, SLACK_SETUP_UNCONFIRMED_TEXT, slackConfigFile, slackSetupBinding, slackSetupSha256, TEAM_ID, USER_ID, writeSlackConfig,
  type SlackConfig,
} from "./remote/config.ts";

export interface RemoteCliDeps {
  /** Where output goes, whole chunks with newlines (default process.stdout and process.stderr). */
  readonly out?: (t: string) => void;
  readonly err?: (t: string) => void;
  readonly now?: () => number;
  /** Whether a person runs this command (default: the terminal and agent marker check in mc-person.ts). */
  readonly personPresent?: boolean;
  /** Asks for one secret without showing it; null when there is no terminal to ask at (default promptSecret of v3/cli.ts). */
  readonly prompt?: (question: string) => Promise<string | null>;
  /** The fetch the two Slack checks of setup use (default the global fetch). */
  readonly fetch?: typeof fetch;
  /** GET /health of the service at this socket; null when nothing answers (default daemonHealth). */
  readonly health?: (socket: string) => Promise<unknown | null>;
  /** POST to the service at this socket; throws when nothing answers (default daemonPost). */
  readonly post?: (socket: string, path: string) => Promise<{ status: number; body: unknown }>;
  /** setup: the approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  readonly approvalPort?: ApprovalPort;
  /** setup: the verifier the confirmation is recorded with (default v3ProofVerifier of the home). */
  readonly verifier?: ProofVerifier;
  /** Wall clock for the time spent in the approval window (default Date.now). */
  readonly clock?: () => number;
  /** Default process.platform; tests pass win32. */
  readonly platform?: NodeJS.Platform;
}

export const REMOTE_USAGE = `usage: align remote slack setup --channel <id> --allow <user-id>[,<user-id>] [--allow-software-key]
       align remote slack status | test | off [--forget]
       align remote allow-escalate on | off | status [--allow-software-key] [--dry-run] [--json]

  setup     get alerts, deny held sends and pause sessions from Slack, using a Slack app you create, and approve a
            held command its card shows in full (a person only, confirmed with their approval key; on Linux with
            no key yet, --allow-software-key sets one up)
    --channel <id>          the Slack channel the cards go to, such as C0123456789
    --allow <user-id>,...   the Slack users whose button presses count, such as U0123456789
            You are asked for the app's two tokens at a prompt; they are never taken from the command line.
  status    whether Slack is set up, and whether Align's background service is connected to it
  test      post a test card to the channel
  off       stop using Slack; --forget also deletes the settings and the tokens from this computer

Approve only what you started. An agent can run this command too.
`;

/** What the person turns on in their Slack app before setup (printed by setup, before the token prompts). */
export const SLACK_APP_STEPS = `In your Slack app's settings (api.slack.com/apps), turn these on first:
  1. Socket Mode.
  2. Interactivity.
  3. The bot token scope chat:write. Then install the app to your workspace and invite it to the channel.
  4. An app-level token with the scope connections:write.
`;
export const SETUP_DONE_TEXT = "Slack is set up. Align picks this up within a minute. Run `align remote slack test` to try a button.";
/** Printed (exit 1) when nothing answers at the service's socket. */
export const SERVICE_DOWN_TEXT = "The Align background service is not running. Start it with `align open` (in the background) or `align supervise up` (in this terminal).";
/** Why a running service has no watches, alerts or Slack remote, and what to do. The causes cannot be told apart from outside. */
export const SERVICE_WITHOUT_MC_HINT =
  "Mission Control is off until a person turns it on with `align mission enable`. If it is on, the service is an earlier version or was started with --no-mission-control or ALIGN_MISSION_CONTROL=0: stop it and start it again with `align supervise up`.";
export const BOT_TOKEN_REFUSED_TEXT = "Slack did not accept the bot token.";
export const APP_TOKEN_REFUSED_TEXT = "Slack did not accept the app-level token.";
export const SLACK_UNREACHABLE_TEXT = "Align could not reach Slack, so nothing was saved. Check your connection and try again.";
export const NO_PROMPT_TEXT = "The Slack tokens are typed at a prompt, and there is no terminal to ask at.";

const SETUP_LABEL = "align remote slack setup";
const SLACK_API = "https://slack.com/api/";
const SLACK_TIMEOUT_MS = 10_000;
const SLACK_RESPONSE_MAX = 64 * 1024;
/** A Slack error code as Slack writes them (invalid_auth, missing_scope); anything else is not shown. */
const SLACK_ERROR = /^[a-z][a-z0-9_]{1,60}$/;

/** Text from a file or the service as one plain line: control characters removed, secrets redacted, clipped. */
function plain(s: unknown, n = 200): string {
  const t = stripUnsafeText(redactSecrets(stripUnsafeText(String(s ?? ""), false)), false).trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

/** A usage error: exit 2, the message, then the usage text. */
class Usage extends McStop {
  constructor(message: string) {
    super(message, 2);
    this.name = "Usage";
  }
}

function usage(message: string): never {
  throw new Usage(message);
}

/** What a setup confirmation covers: the settings the background service will act on. */
export type SlackSetup = Pick<SlackConfig, "team_id" | "channel_id" | "allowed_user_ids" | "app_token" | "bot_token">;

/**
 * The request `align remote slack setup` asks the person to confirm: this workspace, this channel, exactly these
 * approvers, and the two tokens that were just typed (remote/config.ts slackSetupSha256). The statement names no
 * token.
 */
export function setupRequest(setup: SlackSetup): RelaxRequest {
  const who = [...new Set(setup.allowed_user_ids)].sort();
  return {
    kind: "cli_override",
    what: relaxWhat("cli_override", { command: SLACK_SETUP_COMMAND, target: setup.channel_id, sha256: slackSetupSha256(setup) }),
    statement: `Connect Align to the Slack workspace ${setup.team_id}? Alerts and approval cards go to its channel ${setup.channel_id}. `
      + `${who.length === 1 ? "This Slack user" : "These Slack users"} can then deny held sends, pause sessions, approve a held command whose card shows all of it, and move a stopped mission to another coding app from Slack: ${who.join(", ")}.`,
  };
}

/** A request that only names the command, for the checks made before anything is asked (confirmPreflight reads the command). */
function preflightRequest(channel: string): RelaxRequest {
  return { kind: "cli_override", what: relaxWhat("cli_override", { command: SLACK_SETUP_COMMAND, target: channel, sha256: "0".repeat(64) }), statement: "" };
}

// ---- the service's private socket -------------------------------------------------------------------------------------

function socketRequest(socket: string, method: "GET" | "POST", route: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    // { socketPath } on macOS and Linux; on Windows the pipe agent that runs the D40 proof before this request is sent.
    const request = http.request({ ...requestOptions(socket), method, path: route, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > 256 * 1024) response.destroy(new Error("The answer was too large."));
      });
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("The answer was interrupted.")));
      response.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(raw);
        } catch {
          /* not JSON: the status alone is the answer */
        }
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.on("error", reject);
    request.end();
  });
}

/**
 * GET /health of the align-d at this socket, or null: the socket is not this user's private socket, nothing answers
 * within two seconds, or the answer is not a health report.
 */
export async function daemonHealth(socket: string): Promise<Record<string, unknown> | null> {
  try {
    if (!isPrivateSocket(socket)) return null;
    const r = await socketRequest(socket, "GET", "/health", 2_000);
    return r.status === 200 && r.body !== null && typeof r.body === "object" && !Array.isArray(r.body) ? (r.body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** POST with no body to the align-d at this socket. Throws when the socket is not this user's private socket or nothing answers. */
export async function daemonPost(socket: string, route: string): Promise<{ status: number; body: unknown }> {
  if (!isPrivateSocket(socket)) throw new Error("No private socket.");
  return socketRequest(socket, "POST", route, 30_000);
}

// ---- Slack ------------------------------------------------------------------------------------------------------------

type SlackAnswer = { ok: true; data: Record<string, unknown> } | { ok: false; error: string; reached: boolean };

/** One Slack Web API call with one token. Nothing of a failure is kept but a Slack error code: a message can hold a header. */
async function slackCall(doFetch: typeof fetch, method: string, token: string): Promise<SlackAnswer> {
  try {
    const res = await doFetch(`${SLACK_API}${method}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    const text = await res.text();
    if (text.length > SLACK_RESPONSE_MAX) return { ok: false, error: "bad_response", reached: true };
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: "bad_response", reached: true };
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "bad_response", reached: true };
    const o = data as Record<string, unknown>;
    if (o.ok === true) return { ok: true, data: o };
    return { ok: false, error: typeof o.error === "string" && SLACK_ERROR.test(o.error) ? o.error : "error", reached: true };
  } catch {
    return { ok: false, error: "network", reached: false };
  }
}

/** The refusal for a Slack call that did not answer ok. */
function slackRefused(answer: { error: string; reached: boolean }, text: string, hint: string): never {
  if (!answer.reached) throw new McStop(SLACK_UNREACHABLE_TEXT, 1);
  const said = answer.error === "error" || answer.error === "bad_response" ? "" : ` Slack said: ${answer.error}.`;
  throw new McStop(`${text}${said}`, 1, `${hint} Nothing was saved.`);
}

// ---- the commands -----------------------------------------------------------------------------------------------------

class Run {
  readonly env: NodeJS.ProcessEnv;
  readonly deps: RemoteCliDeps;
  readonly home: string;
  readonly now: number;
  readonly platform: NodeJS.Platform;

  constructor(env: NodeJS.ProcessEnv, deps: RemoteCliDeps) {
    this.env = env;
    this.deps = deps;
    this.home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
    this.now = (deps.now ?? Date.now)();
    this.platform = deps.platform ?? process.platform;
  }

  out(line: string): void {
    (this.deps.out ?? ((t: string) => void process.stdout.write(t)))(`${line}\n`);
  }

  err(text: string): void {
    (this.deps.err ?? ((t: string) => void process.stderr.write(t)))(text);
  }

  get socket(): string {
    return layout(this.home).socket;
  }
}

/** Write the settings file. A failure is one sentence that never holds a token: the reason is the file system's or config.ts's own. */
function save(r: Run, cfg: SlackConfig): void {
  try {
    writeSlackConfig(r.home, cfg);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const why = typeof code === "string" && /^E[A-Z]+$/.test(code) ? `The file system said ${code}.` : err instanceof TypeError ? "" : plain((err as Error)?.message, 200);
    throw new McStop(`Align could not write the Slack settings. ${why}`.trim(), 1, "Nothing was changed.");
  }
}

/** One token typed at the prompt, checked for its shape. The text typed is never part of a message. */
async function askToken(r: Run, question: string, shape: RegExp, name: string, starts: string): Promise<string> {
  const ask = r.deps.prompt ?? (await import("./v3/cli.ts")).promptSecret;
  const typed = await ask(question);
  if (typed === null) throw new McStop(NO_PROMPT_TEXT, 1, "Run this command yourself in a terminal. Nothing was saved.");
  const token = typed.trim();
  if (!shape.test(token)) throw new McStop(`That is not ${name}: one starts with ${starts} and has only letters, digits and dashes.`, 2, "Nothing was saved, and Slack was not asked anything.");
  return token;
}

async function setupCommand(r: Run, args: readonly string[]): Promise<number> {
  const p = parseOptions(args, { one: ["channel", "allow"], flags: ["allow-software-key"] }, usage);
  if (p.pos.length) usage(`align remote slack setup takes only options (got ${plain(p.pos[0], 40)}).`);
  // An agent is told only that this takes a person, before anything about its arguments.
  requirePersonFor(SETUP_LABEL, r.env, r.deps.personPresent);
  const channel = p.one.get("channel");
  const allow = p.one.get("allow");
  if (channel === undefined || allow === undefined) usage("align remote slack setup needs --channel <id> and --allow <user-id>[,<user-id>].");
  if (!CHANNEL_ID.test(channel)) usage(`--channel takes a Slack channel id such as C0123456789, not a channel name (got ${plain(channel, 30)}).`);
  const approvers = [...new Set(allow.split(",").map((id) => id.trim()).filter(Boolean))].sort();
  const bad = approvers.find((id) => !USER_ID.test(id));
  if (!approvers.length || bad !== undefined) usage(`--allow takes Slack user ids such as U0123456789, separated by commas, not names (got ${plain(bad ?? allow, 30)}).`);
  if (approvers.length > SLACK_APPROVERS_MAX) usage(`--allow takes at most ${SLACK_APPROVERS_MAX} Slack users.`);

  const ownVerifier = r.deps.verifier ? null : v3ProofVerifier(r.home, r.deps.now ? { now: r.deps.now } : {});
  const verifier = r.deps.verifier ?? ownVerifier!;
  try {
    const port = r.deps.approvalPort ?? v3ApprovalPort(r.env, { allowSoftwareKey: p.flags.has("allow-software-key"), platform: r.platform, ...(r.deps.now ? { now: r.deps.now } : {}) });
    // Refused (not a person, or Windows) before anything is written or asked.
    confirmPreflight(r.env, port, preflightRequest(channel));
    r.out(SLACK_APP_STEPS);
    const appToken = await askToken(r, "App-level token (starts with xapp-; it is not shown): ", APP_TOKEN, "an app-level token", "xapp-");
    const botToken = await askToken(r, "Bot token (starts with xoxb-; it is not shown): ", BOT_TOKEN, "a bot token", "xoxb-");
    const doFetch = r.deps.fetch ?? globalThis.fetch;
    const auth = await slackCall(doFetch, "auth.test", botToken);
    if (!auth.ok) slackRefused(auth, BOT_TOKEN_REFUSED_TEXT, "Copy the Bot User OAuth Token from your Slack app's OAuth & Permissions page.");
    const team = auth.data.team_id;
    if (typeof team !== "string" || !TEAM_ID.test(team)) throw new McStop("Slack did not say which workspace the bot token belongs to.", 1, "Nothing was saved.");
    // Only that Slack accepts the token for Socket Mode: the address it returns is not used here.
    const open = await slackCall(doFetch, "apps.connections.open", appToken);
    if (!open.ok) slackRefused(open, APP_TOKEN_REFUSED_TEXT, "It needs the scope connections:write, and Socket Mode must be on for the app.");

    // Everything is ready to be saved: now the person confirms exactly these settings with their approval key.
    const setup: SlackSetup = { team_id: team, channel_id: channel, allowed_user_ids: approvers, app_token: appToken, bot_token: botToken };
    const request = setupRequest(setup);
    // The ledger records the confirmation; the supervision home is created private when it does not exist yet.
    fs.mkdirSync(r.home, { recursive: true, mode: 0o700 });
    const db = openDb(layout(r.home).db);
    try {
      // Read again: typing the tokens may have taken minutes, and a confirmation is recorded only while it is fresh.
      const askedAt = (r.deps.now ?? Date.now)();
      const proof = await confirmCli(r.env, port, db, verifier, request, askedAt, r.deps.clock ?? Date.now);
      const bound = slackSetupBinding(channel);
      if (!bindConfirmation(db, proof, bound, askedAt)) throw new McStop("That approval was already used, so nothing was saved.", 1, "Run the command again.");
      try {
        save(r, { v: 1, enabled: true, app_token: appToken, bot_token: botToken, team_id: team, channel_id: channel, allowed_user_ids: approvers, created_at: r.now, proof_id: proof });
      } catch (err) {
        // An approval for settings that were never saved is not left usable.
        retire(r, () => revokeConfirmation(db, proof, bound));
        throw err;
      }
      // This setup replaces every earlier one and retires any earlier remote_escalate opt-in: an earlier file written
      // back no longer verifies for either setup or remote escalation.
      retire(r, () => {
        revokeBoundConfirmationsWithPrefix(db, "cli_override", `${SLACK_SETUP_COMMAND}:`, proof);
        revokeBoundConfirmationsWithPrefix(db, "cli_override", REMOTE_ESCALATE_BINDING_PREFIX);
      });
      r.out(`Slack: set up (team ${team}, channel ${channel}, ${approvers.length} approver${approvers.length === 1 ? "" : "s"})`);
      r.out(SETUP_DONE_TEXT);
      return 0;
    } finally {
      db.close();
    }
  } finally {
    ownVerifier?.close();
  }
}

/** Revoke approvals in the ledger. Best effort: a ledger that cannot be written is said in one line and changes no exit code. */
function retire(r: Run, revoke: () => unknown): void {
  try {
    revoke();
  } catch (err) {
    r.err(`align: Align could not retire an earlier Slack approval in its ledger (${plain((err as Error)?.message, 200)}). Run \`align remote slack off\` and set Slack up again to be sure.\n`);
  }
}

/** Revoke every setup and remote-escalation approval of this home (off and off --forget). Opens the ledger only when it exists. */
function retireSetupProofs(r: Run): void {
  const file = layout(r.home).db;
  if (!fs.existsSync(file)) return;
  retire(r, () => {
    const db = openDb(file);
    try {
      revokeBoundConfirmationsWithPrefix(db, "cli_override", `${SLACK_SETUP_COMMAND}:`);
      revokeBoundConfirmationsWithPrefix(db, "cli_override", REMOTE_ESCALATE_BINDING_PREFIX);
    } finally {
      db.close();
    }
  });
}

const STATE_WORDS: Readonly<Record<string, string>> = {
  connected: "connected to Slack",
  connecting: "connecting to Slack",
  backoff: "lost its connection to Slack and is trying again",
  error: "cannot use Slack",
  off: "not using Slack",
};

async function statusCommand(r: Run, args: readonly string[]): Promise<number> {
  if (args.length) usage("align remote slack status takes no arguments.");
  const read = readSlackConfig(r.home, r.platform);
  if (read.state === "absent") {
    r.out("Slack: not set up. Run `align remote slack setup --channel <id> --allow <user-id>`.");
  } else if (read.state === "bad") {
    r.out(`Slack: the settings cannot be used. ${plain(read.why, 300)}`);
  } else {
    const { cfg } = read;
    const n = cfg.allowed_user_ids.length;
    r.out(`Slack: ${cfg.enabled ? "set up" : "turned off"} (team ${cfg.team_id}, channel ${cfg.channel_id}, ${n} approver${n === 1 ? "" : "s"})`);
    r.out("Tokens: app-level token set, bot token set");
    if (!cfg.enabled) r.out("Run `align remote slack setup` to turn it on again.");
    // The background service checks the approval itself (its line below says so when the check fails); a file that
    // names none can be told apart here.
    else if (cfg.proof_id === null) r.out(`Approval: none. ${SLACK_SETUP_UNCONFIRMED_TEXT}`);
  }
  let health: unknown = null;
  try {
    health = await (r.deps.health ?? daemonHealth)(r.socket);
  } catch {
    health = null;
  }
  if (health === null || typeof health !== "object") {
    r.out("Background service: not running. Start it with `align supervise up`.");
    return 0;
  }
  const mc = (health as { mission_control?: unknown }).mission_control;
  const remote = mc !== null && typeof mc === "object" ? (mc as { remote?: unknown }).remote : null;
  if (!Array.isArray(remote)) {
    r.out(`Background service: running, without watches, alerts and the Slack remote. ${SERVICE_WITHOUT_MC_HINT}`);
    return 0;
  }
  const slack = remote.find((s) => s !== null && typeof s === "object" && (s as { kind?: unknown }).kind === "slack") as { state?: unknown; last_error?: unknown } | undefined;
  const state = typeof slack?.state === "string" ? slack.state : "off";
  const why = typeof slack?.last_error === "string" && slack.last_error ? ` ${plain(slack.last_error, 300)}` : "";
  r.out(`Background service: ${STATE_WORDS[state] ?? "not using Slack"}.${state === "connected" ? "" : why}`);
  return 0;
}

async function testCommand(r: Run, args: readonly string[]): Promise<number> {
  if (args.length) usage("align remote slack test takes no arguments.");
  let answer: { status: number; body: unknown };
  try {
    answer = await (r.deps.post ?? daemonPost)(r.socket, "/remote/test");
  } catch {
    throw new McStop(SERVICE_DOWN_TEXT, 1);
  }
  const body = answer?.body !== null && typeof answer?.body === "object" ? (answer.body as { ok?: unknown; result?: unknown; error?: unknown }) : {};
  if (answer?.status === 200 && typeof body.result === "string" && body.result) {
    if (body.ok === true) {
      r.out(plain(body.result, 300));
      return 0;
    }
    throw new McStop(plain(body.result, 300), 1);
  }
  if (answer?.status === 404 || answer?.status === 405) {
    throw new McStop("The Align background service that is running cannot post a test card.", 1, SERVICE_WITHOUT_MC_HINT);
  }
  throw new McStop(typeof body.error === "string" && body.error ? plain(body.error, 300) : "The Align background service could not post a test card.", 1);
}

function offCommand(r: Run, args: readonly string[]): number {
  const p = parseOptions(args, { flags: ["forget"] }, usage);
  if (p.pos.length) usage(`align remote slack off takes only --forget (got ${plain(p.pos[0], 40)}).`);
  const file = slackConfigFile(r.home);
  if (p.flags.has("forget")) {
    // The entry itself, whatever it is: a link is removed, never followed.
    const there = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!there) {
      r.out("Slack is not set up on this computer, so there was nothing to delete.");
      return 0;
    }
    if (there.isDirectory()) throw new McStop("The Slack settings are a folder, not a file, so Align did not delete them.", 1, `Look at ${plain(file, 300)} yourself.`);
    fs.rmSync(file, { force: true });
    retireSetupProofs(r);
    r.out("Slack is off, and its settings and tokens are deleted from this computer. Align stops using Slack within a minute.");
    r.out("The tokens still work for anyone who has a copy: revoke them in your Slack app's settings if you are done with them.");
    return 0;
  }
  const read = readSlackConfig(r.home, r.platform);
  if (read.state === "absent") {
    r.out("Slack is not set up on this computer, so there was nothing to turn off.");
    return 0;
  }
  if (read.state === "bad") {
    throw new McStop(`Align is not using Slack: the settings cannot be used. ${plain(read.why, 300)}`, 1, "The file was left as it is. Run `align remote slack off --forget` to delete it.");
  }
  const cleared: SlackConfig = { ...read.cfg, enabled: false, proof_id: null };
  delete cleared.allow_remote_escalate;
  delete cleared.remote_escalate_proof_id;
  if (!read.cfg.enabled) {
    // Clear any stale escalation fields and revoke approvals again: a file switched back on by hand must not find one that still counts.
    if (read.cfg.allow_remote_escalate !== undefined || read.cfg.remote_escalate_proof_id !== undefined) {
      save(r, cleared);
    }
    retireSetupProofs(r);
    r.out("Slack is already off.");
    return 0;
  }
  save(r, cleared);
  retireSetupProofs(r);
  r.out("Slack is off. Align stops using it within a minute. Run `align remote slack setup` to turn it on again.");
  return 0;
}

/**
 * Run `align remote <argv>`. Returns 0 on success, 1 for a refusal (not a person, no approval, Slack did not accept a
 * token, the background service is not running), 2 for a usage error or a token of the wrong shape.
 */
export async function remoteCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: RemoteCliDeps = {}): Promise<number> {
  const r = new Run(env, deps);
  try {
    const [transport, sub, ...rest] = argv;
    if (transport === "help" || argv.some((a) => a === "--help" || a === "-h")) {
      (deps.out ?? ((t: string) => void process.stdout.write(t)))(REMOTE_USAGE);
      return 0;
    }
    if (transport === undefined) usage("Name the remote: align remote slack setup, status, test or off.");
    if (transport === "allow-escalate") {
      const { remoteEscalateCommand } = await import("./relay-afk-cli.ts");
      const escArgs = sub === undefined ? [] : [sub, ...rest];
      return await remoteEscalateCommand(escArgs, env, {
        out: deps.out,
        err: deps.err,
        now: deps.now,
        clock: deps.clock,
        platform: deps.platform,
        personPresent: deps.personPresent,
        approvalPort: deps.approvalPort,
        verifier: deps.verifier,
      });
    }
    if (transport !== "slack") usage(`Unknown remote: ${plain(transport, 40)}. Slack is the one Align has.`);
    if (sub === undefined) usage("Name a command: align remote slack setup, status, test or off.");
    if (sub === "setup") return await setupCommand(r, rest);
    if (sub === "status") return await statusCommand(r, rest);
    if (sub === "test") return await testCommand(r, rest);
    if (sub === "off") return offCommand(r, rest);
    usage(`Unknown command: align remote slack ${plain(sub, 40)}.`);
  } catch (err) {
    if (!(err instanceof McStop)) throw err;
    r.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n${err instanceof Usage ? `\n${REMOTE_USAGE}` : ""}`);
    return err.code;
  }
}

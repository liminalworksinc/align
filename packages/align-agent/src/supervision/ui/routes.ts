// Mission Control's /ui routes (PLAN PR 6 task 7, pr6.md 2.3): the same table over align-d's private socket or pipe
// (`via: "socket"`, the CLI and `align top`) and over the loopback listener (`via: "web"`, the browser page, after
// ui/server.ts webGuard). align-d serves them on the private endpoint only, after /hook, and never on the TCP test
// daemon (daemon.ts). No route starts a worker or runs a program (D38).
//
//   GET  /ui                          web only   the page (ui/web-popover.ts); it holds no data
//   GET  /ui/state                    both       UiStateV1 (ui/state.ts), cached 250 ms
//   POST /ui/open {}                  socket     starts the loopback listener if needed; a new launch file (D43)
//   POST /ui/close {}                 socket     closes the listener; forgets its token and launch codes
//   POST /ui/session {code}           web        trades a launch code once for the listener's session token
//   GET  /ui/mission/:id/handoff      both       { md, updated_at } of the mission's handoff packet
//   POST /ui/fleet/call {on}          both       on: callOn (tightening); off: the confirmation path
//   POST /ui/mission/:id/pass {hours} both       0: revokePass (tightening); 1..24: the confirmation path
//   POST /ui/mission/:id/pause {}     both       pauseMission (pause_origin manual), by agent_cli, with where it was pressed;
//                                                a session without Align's hooks is left out, and the reply says so
//   POST /ui/mission/:id/resume {}    both       resumeMission: only pauses anybody may end (pause_origin manual)
//   POST /ui/mission/:id/mode {mode}  both       stricter: setMode by agent_cli (it ends); looser: the confirmation path
//   POST /ui/action/:id/decision      both       deny: denyAction; approve: the confirmation path
//   POST /ui/dismiss {kind, id}       both       an alert row, or a question left for 72 hours, leaves the list
//   GET  /ui/confirm/:id              both       a confirmation's status and message (never what it signs)
//
// Ids are checked by pattern before any read. A body is at most UI_BODY_MAX bytes of JSON and is checked with
// mcp/validate.ts with additionalProperties false, so a body that names who decided (set_by, approved_by, actor) or
// when a pass ends (until) is refused with 400 and never read: align-d decides those.
//
// Tightening needs no proof and runs the engine at once, recorded as UI_TIGHTEN_ACTOR (agent_cli), never as a person:
// any program running as the person can reach the socket and the loopback listener, so nothing here shows that a
// person asked. A call turned on here holds no alert (engine/fleet.ts callHoldsAlerts) and queues the Mission Control
// call notice; a stricter mode set here ends after the agent time (modes.ts setMode) and counts toward the agents' row
// cap; the reply says how to make either one a person's, in their own terminal. human_ui is recorded only with a
// signed approval (below). Loosening goes through relax(), the one confirmation path
// (PLAN D3, B10): 409 busy while a confirmation waits (one at a time), 429 within UI_COOLDOWN_MS of a declined or
// expired one (so a program cannot keep opening approval windows), then by the machine's confirmation mode
// (ui/confirm.ts): touch_id answers 202 { pending: cf_<16 hex> } and asks the person as tracked async work, then
// recordConfirmation (actor human_ui) and applyRelaxAction; terminal and remote_only answer 409
// person_confirmation_needed with the command the person runs in their own terminal; none (Windows without Slack
// settings, D21, or a platform with no approval key) answers 409 with command null and ui/confirm.ts confirmModeText
// (on Windows the CLI's own B7 sentence, engine/confirm.ts WINDOWS_RELAX_TEXT).
import { randomBytes } from "node:crypto";
import type http from "node:http";
import type { DaemonContext } from "../daemon.ts";
import { ledgerTrouble } from "../db/ledger-fault.ts";
import { denyAction, getAction } from "../engine/actions.ts";
import { recordConfirmation, type RelaxRequest } from "../engine/confirm.ts";
import { detectClaudeDevtools, isSafeLaneId } from "../engine/devtools.ts";
import { callHoldsAlerts, callOn, pauseMission, readFleet, resumeMission, UI_PAUSE_REASON, type LiveSession } from "../engine/fleet.ts";
import { materializeHandoff, readPacket } from "../engine/handoff.ts";
import { writeLockMirror } from "../engine/lock-mirror.ts";
import { steer } from "../engine/mailbox.ts";
import { getMission, MISSION_ID } from "../engine/missions.ts";
import { planModeRelax, revokePass, setMode, type ModeName } from "../engine/modes.ts";
import { dismissAlert, dismissQuestion } from "../engine/needs-you.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "../engine/relax.ts";
import { stripUnsafeText } from "../engine/text-checks.ts";
import { getLaneUiEvidence, readLaneEvidenceImage } from "../engine/ui-evidence.ts";
import { readBody, sendHtml, sendJson, UI_HEADERS } from "../http-io.ts";
import { validate, type Schema } from "../mcp/validate.ts";
import type { PermsPort } from "../platform/perms.ts";
import { approvedSteerText } from "../remote/remote-text.ts";
import { VERSION } from "../version.ts";
import { commandText, confirmModeText, terminalCommand, UI_CONFIRM_BUSY_TEXT, UI_TOUCH_ID_TEXT, type UiConfirmPort, type UiConfirmResult } from "./confirm.ts";
import { LAUNCH_CODE_TTL_MS, listenUi, newLaunch, redeemLaunchCode, UI_IDLE_MS, type LaunchCode, type UiListener } from "./server.ts";
import { cachedUiState, localDayStart, type UiStateCacheSlot, type UiStateV1 } from "./state.ts";
import { POPOVER_CSP, POPOVER_HTML } from "./web-popover.ts";
import { goesOnText, pauseStops, workspaceReader, type UiWorkspace } from "./workspace.ts";

export type UiVia = "socket" | "web";

/**
 * Who a tightening from /ui is recorded as: a program, not a person. Neither the socket nor the loopback listener can
 * tell the person from a program running as them, and a person actor would make a call hold every alert and a lock
 * permanent and uncapped (the same check `align fleet call on` makes with r.person(), locks-cli.ts).
 */
export const UI_TIGHTEN_ACTOR = "agent_cli";

/** The call reply's second sentence: a call from here holds no alert, and how the person makes one that does. */
export const UI_CALL_NOT_HELD_TEXT = "Your alerts are not held: only a call you turn on in your own terminal (align fleet call on) holds them.";

/** One confirmation the /ui routes asked for. `req` is what the person is asked to sign; it is never sent back. */
export interface PendingConfirm {
  readonly id: string;
  readonly req: RelaxRequest;
  status: "waiting" | "approved" | "declined" | "expired" | "failed";
  message: string;
  readonly created_at: number;
}

export interface UiRuntime {
  /** The loopback listener, while it is open. */
  listener: UiListener | null;
  /** The listener's session token, new each time it starts; memory only. */
  sessionToken: string | null;
  /** Live launch codes: code -> when it ends and its launch file (D43). Single use. */
  launchCodes: Map<string, LaunchCode>;
  /** Confirmations asked for, newest last: at most one waiting, and the latest finished ones for GET /ui/confirm. */
  pending: Map<string, PendingConfirm>;
  /** No new confirmation before this time: UI_COOLDOWN_MS after one was declined or expired. */
  cooldownUntil: number;
  /** The state cache (ui/state.ts cachedUiState, 250 ms). */
  cache: UiStateCacheSlot["cache"];
  idleMs: number;
  codeTtlMs: number;
  confirm: UiConfirmPort;
  random: (bytes: number) => Buffer;
  now: () => number;
  /** The supervision home: the ui-launch folder lives in it. */
  home: string;
  /** The person's home folder, written as ~ in the state; null leaves paths as they are. */
  userHome: string | null;
  /** Where handoff packets are built from (engine/handoff.ts packetHome). */
  packetHome: string;
  /** What the Align home next to this one knows (ui/workspace.ts). */
  workspace: UiWorkspace | null;
  /** align-d runs as the installed service (UiStateInput.installed). */
  installed: boolean;
  perms: PermsPort;
  /** Wake the sessions of messages a loosening queued (a call that ended, an approved send). */
  wakeMessages: (ids: readonly string[], now: number) => void;
  /** A listener being started, so two POST /ui/open at once share it. */
  opening: Promise<UiListener> | null;
  /** align-d is closing (stopUi): every /ui request is answered 503, so no new confirmation or write starts. */
  stopping: boolean;
  /** Ends the wait of each confirmation still waiting (set per confirmation, cleared when it settles). */
  readonly aborts: Map<string, () => void>;
  /** Optional cached/overridden result for local `claude-devtools` detection. */
  claudeDevtoolsInstalled?: boolean;
  /** Optional process environment for read-only `claude-devtools` detection. */
  devtoolsEnv?: NodeJS.ProcessEnv;
}

export interface UiRuntimeOptions {
  confirm: UiConfirmPort;
  home: string;
  perms: PermsPort;
  userHome?: string | null;
  packetHome?: string;
  /** The environment of the Align home (ALIGN_HOME is ~/.align); without it the state names no hook, plan or goal. */
  workspaceEnv?: NodeJS.ProcessEnv;
  installed?: boolean;
  idleMs?: number;
  codeTtlMs?: number;
  random?: (n: number) => Buffer;
  now?: () => number;
  wakeMessages?: (ids: readonly string[], now: number) => void;
  /** Optional explicit override for `claude-devtools` detection (tests). */
  claudeDevtoolsInstalled?: boolean;
}

/** Largest /ui request body. */
export const UI_BODY_MAX = 16 * 1024;
/** No new confirmation for this long after one was declined or expired. */
export const UI_COOLDOWN_MS = 30_000;
/** Finished confirmations kept for GET /ui/confirm. */
const PENDING_KEPT = 16;

export const UI_COOLDOWN_TEXT = "The last approval was declined or expired less than 30 seconds ago. Wait a moment, then try again.";
export const UI_STOPPED_TEXT = "Align's background service stopped before you answered, so nothing changed.";
export const UI_CONFIRM_FAILED_TEXT = "The approval did not verify, so nothing changed.";

const ACTION_ID = /^ea_[0-9a-f]{12}$/;
const CONFIRM_ID = /^cf_[0-9a-f]{16}$/;
const MODES: readonly ModeName[] = ["design_only", "draft_only", "gated", "unrestricted"];

const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: "object", properties, required, additionalProperties: false });
const SCHEMAS = {
  empty: object({}),
  session: object({ code: { type: "string", pattern: "^[a-f0-9]{32}$" } }, ["code"]),
  fleet: object({ on: { type: "boolean" } }, ["on"]),
  pass: object({ hours: { type: "integer", minimum: 0, maximum: 24 } }, ["hours"]),
  mode: object({ mode: { type: "string", enum: [...MODES] } }, ["mode"]),
  decision: object({ decision: { type: "string", enum: ["approve", "deny"] } }, ["decision"]),
  dismiss: object({ kind: { type: "string", enum: ["alert", "question"] }, id: { type: "string", minLength: 1, maxLength: 200 } }, ["kind", "id"]),
} as const;

export function createUiRuntime(o: UiRuntimeOptions): UiRuntime {
  return {
    listener: null,
    sessionToken: null,
    launchCodes: new Map(),
    pending: new Map(),
    cooldownUntil: 0,
    cache: null,
    idleMs: o.idleMs ?? UI_IDLE_MS,
    codeTtlMs: o.codeTtlMs ?? LAUNCH_CODE_TTL_MS,
    confirm: o.confirm,
    random: o.random ?? randomBytes,
    now: o.now ?? Date.now,
    home: o.home,
    userHome: o.userHome ?? null,
    packetHome: o.packetHome ?? o.home,
    workspace: o.workspaceEnv ? workspaceReader(o.workspaceEnv, o.home, o.now) : null,
    installed: o.installed ?? false,
    perms: o.perms,
    wakeMessages: o.wakeMessages ?? (() => {}),
    opening: null,
    stopping: false,
    aborts: new Map(),
    ...(o.claudeDevtoolsInstalled !== undefined ? { claudeDevtoolsInstalled: o.claudeDevtoolsInstalled } : {}),
    devtoolsEnv: o.workspaceEnv ?? process.env,
  };
}

interface RemoteUrlSource {
  lookup?: (missionId: string, launchId?: string | null, now?: number) => string | null;
  getByLaunch?: (launchId: string, now?: number) => { url: string } | null;
  getByMission?: (missionId: string, now?: number) => { url: string } | null;
}

/** The state the surfaces show, built at most every 250 ms (ui/state.ts cachedUiState). */
export function uiState(ctx: DaemonContext, now: number): UiStateV1 {
  const rt = ctx.ui;
  const slot: UiStateCacheSlot = rt ?? { cache: null };
  if (rt && rt.claudeDevtoolsInstalled === undefined) {
    rt.claudeDevtoolsInstalled = detectClaudeDevtools(rt.devtoolsEnv ?? process.env, ctx.platform).installed;
  }
  const remoteUrls = (ctx as { remoteUrls?: RemoteUrlSource | null }).remoteUrls ?? null;
  const remoteUrlFor = remoteUrls
    ? (missionId: string, launchId?: string | null): string | null => {
        if (typeof remoteUrls.lookup === "function") {
          return remoteUrls.lookup(missionId, launchId, now);
        }
        if (launchId && typeof remoteUrls.getByLaunch === "function") {
          const byLaunch = remoteUrls.getByLaunch(launchId, now);
          if (byLaunch?.url) return byLaunch.url;
        }
        if (typeof remoteUrls.getByMission === "function") {
          const byMission = remoteUrls.getByMission(missionId, now);
          if (byMission?.url) return byMission.url;
        }
        return null;
      }
    : undefined;
  return cachedUiState(slot, ctx.db, {
    now,
    dayStart: localDayStart(now),
    home: rt?.userHome ?? null,
    platform: ctx.platform,
    version: VERSION,
    service: ctx.service,
    confirm: rt ? rt.confirm.mode() : "none",
    gauges: null,
    verifier: ctx.verifier,
    workspace: rt?.workspace ?? null,
    installed: rt?.installed ?? false,
    mission_off: ctx.missionOff(now),
    ledger: ledgerTrouble(ctx.db, ctx.layout.db, now),
    claudeDevtoolsInstalled: rt?.claudeDevtoolsInstalled ?? false,
    env: rt?.devtoolsEnv ?? process.env,
    ...(remoteUrlFor ? { remoteUrlFor } : {}),
  });
}

/**
 * align-d is closing: answer every later /ui request 503 (on the socket and the browser listener alike), and fail the
 * confirmations still waiting (failWaitingConfirmations). The first step of align-d's close for /ui; then it waits for
 * its tracked work and closes the listener.
 */
export function stopUi(rt: UiRuntime): void {
  rt.stopping = true;
  failWaitingConfirmations(rt);
}

/** Mark every waiting confirmation failed (align-d is stopping) and stop waiting for its answer. */
export function failWaitingConfirmations(rt: UiRuntime, message: string = UI_STOPPED_TEXT): void {
  for (const p of rt.pending.values()) {
    if (p.status !== "waiting") continue;
    p.status = "failed";
    p.message = message;
    rt.aborts.get(p.id)?.();
  }
}

function reply(res: http.ServerResponse, via: UiVia, status: number, body: unknown): void {
  sendJson(res, status, body, via === "web" ? UI_HEADERS : undefined);
}

/** One plain line from an engine error, for the person. */
function plain(err: unknown): string {
  const t = stripUnsafeText(String((err as Error)?.message ?? err ?? ""), false).replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 297)}...` : t || "That did not work, so nothing changed.";
}

class BadRequest extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The JSON body of a POST, checked against its schema; a BadRequest (400 or 413) otherwise. */
async function body<T>(req: http.IncomingMessage, schema: Schema): Promise<T> {
  let raw: Buffer;
  try {
    raw = await readBody(req, UI_BODY_MAX);
  } catch (err) {
    throw new BadRequest((err as { status?: number }).status ?? 400, "request body too large");
  }
  let v: unknown;
  try {
    v = raw.length ? JSON.parse(raw.toString("utf8")) : {};
  } catch {
    throw new BadRequest(400, "The request body is not JSON.");
  }
  const errors = validate(schema, v);
  if (errors.length) throw new BadRequest(400, `The request body is not valid: ${errors.slice(0, 5).join("; ")}`);
  return v as T;
}

/** Rewrite the lock mirror the hook clients read, after a tightening wrote the ledger. */
function mirror(ctx: DaemonContext, now: number): void {
  try {
    writeLockMirror(ctx.db, ctx.layout.home, ctx.verifier, now);
  } catch (err) {
    process.stderr.write(`align-d: lock mirror after a /ui change failed: ${plain(err)}\n`);
  }
}

function changed(rt: UiRuntime): void {
  rt.cache = null;
}

/** Keep the newest finished confirmations, at most PENDING_KEPT, and every waiting one. */
function prunePending(rt: UiRuntime): void {
  const done = [...rt.pending.values()].filter((p) => p.status !== "waiting");
  for (const p of done.slice(0, Math.max(0, done.length - PENDING_KEPT))) rt.pending.delete(p.id);
}

/** After a loosening: wake the sessions whose messages it queued, and tell the session an approved send is allowed. */
function afterRelax(ctx: DaemonContext, rt: UiRuntime, action: RelaxAction, wakeIds: readonly string[], now: number): void {
  const ids = [...wakeIds];
  if (action.kind === "action_approve") {
    const row = getAction(ctx.db, action.action_id);
    if (row) {
      try {
        const m = steer(ctx.db, { target: { session_id: row.session_id }, mode: "next_turn", message: approvedSteerText(row.action_id), force: true }, now).messages[0];
        if (m) ids.push(m.message_id);
      } catch {
        /* the session is gone: the approval stays, the agent's next try of the same call goes out */
      }
    }
  }
  if (ids.length) {
    try {
      rt.wakeMessages(ids, now);
    } catch {
      /* the messages wait for the session's next turn */
    }
  }
}

/** Ask the person (touch_id), then record their answer and loosen. Runs as tracked work; never throws. */
async function confirmAndApply(ctx: DaemonContext, rt: UiRuntime, p: PendingConfirm, action: RelaxAction): Promise<void> {
  let stop: () => void = () => {};
  const stopped = new Promise<null>((resolve) => (stop = () => resolve(null)));
  rt.aborts.set(p.id, stop);
  let answer: UiConfirmResult | null;
  try {
    answer = await Promise.race([rt.confirm.confirm(p.req).catch((): UiConfirmResult => ({ ok: false, reason: "failed", message: UI_CONFIRM_FAILED_TEXT })), stopped]);
  } finally {
    rt.aborts.delete(p.id);
  }
  if (answer === null || p.status !== "waiting") return;
  const now = rt.now();
  if (!answer.ok) {
    p.status = answer.reason === "declined" ? "declined" : answer.reason === "expired" ? "expired" : "failed";
    p.message = answer.message;
    if (p.status === "declined" || p.status === "expired") rt.cooldownUntil = now + UI_COOLDOWN_MS;
    prunePending(rt);
    return;
  }
  try {
    const confirmation_id = recordConfirmation(ctx.db, p.req, answer.proof, "human_ui", null, ctx.verifier, now);
    const res = applyRelaxAction(ctx.db, ctx.layout.home, ctx.verifier, action, { confirmation_id, actor: "human_ui", via: null }, now);
    if (!res.ok) {
      p.status = "failed";
      p.message = res.error;
    } else {
      p.status = "approved";
      p.message = res.summary;
      changed(rt);
      afterRelax(ctx, rt, action, res.wake_message_ids, now);
    }
  } catch (err) {
    p.status = "failed";
    p.message = plain(err);
  }
  prunePending(rt);
}

/** The one confirmation path for every loosening from /ui (see the header). */
function relax(ctx: DaemonContext, rt: UiRuntime, via: UiVia, res: http.ServerResponse, action: RelaxAction, now: number): void {
  if ([...rt.pending.values()].some((p) => p.status === "waiting")) return reply(res, via, 409, { error: "busy", message: UI_CONFIRM_BUSY_TEXT });
  if (now < rt.cooldownUntil) return reply(res, via, 429, { error: "cooldown", message: UI_COOLDOWN_TEXT, retry_after_ms: rt.cooldownUntil - now });
  let req: RelaxRequest;
  try {
    req = relaxRequestFor(ctx.db, action, now);
  } catch (err) {
    return reply(res, via, 409, { error: plain(err) });
  }
  const mode = rt.confirm.mode();
  if (mode === "touch_id") {
    const id = `cf_${rt.random(8).toString("hex")}`;
    const p: PendingConfirm = { id, req, status: "waiting", message: UI_TOUCH_ID_TEXT, created_at: now };
    rt.pending.set(id, p);
    void ctx.track(confirmAndApply(ctx, rt, p, action));
    return reply(res, via, 202, { pending: id, message: UI_TOUCH_ID_TEXT });
  }
  if (mode === "none") {
    return reply(res, via, 409, { error: "person_confirmation_needed", confirm: mode, command: null, argv: null, message: confirmModeText(mode, ctx.platform) });
  }
  const t = terminalCommand(req, now);
  return reply(res, via, 409, { error: "person_confirmation_needed", confirm: mode, command: t?.command ?? null, argv: t ? [...t.argv] : null, message: confirmModeText(mode, ctx.platform) });
}

/** The path forms of the table, with their methods and where they are served. */
type Route =
  | { kind: "page" | "state" | "open" | "close" | "session" | "fleet" | "dismiss" }
  | { kind: "handoff" | "pass" | "pause" | "resume" | "mode"; mission: string }
  | { kind: "decision"; action: string }
  | { kind: "confirm"; id: string }
  | { kind: "evidence"; lane: string };

const METHOD: Record<Route["kind"], "GET" | "POST"> = {
  page: "GET", state: "GET", open: "POST", close: "POST", session: "POST", fleet: "POST", dismiss: "POST",
  handoff: "GET", pass: "POST", pause: "POST", resume: "POST", mode: "POST", decision: "POST", confirm: "GET",
  evidence: "GET",
};
const ONLY: Partial<Record<Route["kind"], UiVia>> = { page: "web", open: "socket", close: "socket", session: "web" };

function match(pathname: string, rawPath?: string): Route | "bad_id" | "bad_evidence" | null {
  const raw = rawPath ?? pathname;
  if (raw === "/ui/evidence" || raw.startsWith("/ui/evidence/") || pathname === "/ui/evidence" || pathname.startsWith("/ui/evidence/")) {
    const suffix = raw.startsWith("/ui/evidence/") ? raw.slice("/ui/evidence/".length) : "";
    if (!suffix || suffix.includes("/") || suffix.includes("\\") || suffix.includes("%") || suffix.includes("..") || !isSafeLaneId(suffix)) {
      return "bad_evidence";
    }
    if (pathname !== `/ui/evidence/${suffix}`) return "bad_evidence";
    return { kind: "evidence", lane: suffix };
  }
  const fixed: Record<string, Route["kind"]> = { "/ui": "page", "/ui/state": "state", "/ui/open": "open", "/ui/close": "close", "/ui/session": "session", "/ui/fleet/call": "fleet", "/ui/dismiss": "dismiss" };
  if (Object.hasOwn(fixed, pathname)) return { kind: fixed[pathname] } as Route;
  let m = /^\/ui\/mission\/([^/]+)\/(handoff|pass|pause|resume|mode)$/.exec(pathname);
  if (m) return MISSION_ID.test(m[1]) ? { kind: m[2] as "handoff" | "pass" | "pause" | "resume" | "mode", mission: m[1] } : "bad_id";
  m = /^\/ui\/action\/([^/]+)\/decision$/.exec(pathname);
  if (m) return ACTION_ID.test(m[1]) ? { kind: "decision", action: m[1] } : "bad_id";
  m = /^\/ui\/confirm\/([^/]+)$/.exec(pathname);
  if (m) return CONFIRM_ID.test(m[1]) ? { kind: "confirm", id: m[1] } : "bad_id";
  return null;
}

/** The mode's word in the align mode command. */
const MODE_WORD: Record<Exclude<ModeName, "unrestricted">, string> = { design_only: "design-only", draft_only: "draft-only", gated: "gated" };

/** Serve one /ui request (see the header). Errors a route throws on purpose carry their status; others are 500. */
export async function handleUi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: DaemonContext, via: UiVia): Promise<void> {
  const rt = ctx.ui;
  if (!rt) return reply(res, via, 404, { error: "not found" });
  if (rt.stopping) {
    req.resume();
    return reply(res, via, 503, { error: "Supervisor is stopping." });
  }
  const rawPath = (req.url ?? "/").split(/[?#]/)[0];
  const route = match(url.pathname, rawPath);
  if (route === null) return reply(res, via, 404, { error: "not found" });
  if (route === "bad_id") return reply(res, via, 404, { error: "No such id." });
  if (route === "bad_evidence") return reply(res, via, 400, { error: "Invalid lane id." });
  const only = ONLY[route.kind];
  if (only && only !== via) return reply(res, via, 404, { error: "not found" });
  if (req.method !== METHOD[route.kind]) return reply(res, via, 405, { error: `${METHOD[route.kind]} only` });
  try {
    await serve(req, res, route, ctx, rt, via);
  } catch (err) {
    if (err instanceof BadRequest) {
      if (!res.headersSent) reply(res, via, err.status, { error: err.message });
      return;
    }
    throw err;
  }
}

async function serve(req: http.IncomingMessage, res: http.ServerResponse, route: Route, ctx: DaemonContext, rt: UiRuntime, via: UiVia): Promise<void> {
  switch (route.kind) {
    case "page":
      return sendHtml(res, 200, POPOVER_HTML, POPOVER_CSP);
    case "state":
      return reply(res, via, 200, uiState(ctx, rt.now()));
    case "open": {
      await body(req, SCHEMAS.empty);
      if (!rt.listener) {
        rt.opening ??= listenUi(rt, (q, s, u, v) => handleUi(q, s, u, ctx, v)).finally(() => {
          rt.opening = null;
        });
        await rt.opening;
      }
      let launch: ReturnType<typeof newLaunch>;
      try {
        launch = newLaunch(rt, rt.now());
      } catch (err) {
        // newLaunch's refusals are plain sentences for the person who ran align open (this route is socket only).
        throw new BadRequest(500, (err as Error).message);
      }
      return reply(res, via, 200, launch);
    }
    case "close": {
      await body(req, SCHEMAS.empty);
      const open = rt.listener;
      if (open) await open.close();
      return reply(res, via, 200, { closed: open !== null });
    }
    case "session": {
      const b = await body<{ code: string }>(req, SCHEMAS.session);
      const token = redeemLaunchCode(rt, b.code, rt.now());
      if (!token) return reply(res, via, 401, { error: "This link was already used or has expired. Run align open for a new one." });
      if (rt.listener) rt.listener.lastSeen = rt.now();
      return reply(res, via, 200, { token });
    }
    case "confirm": {
      const p = rt.pending.get(route.id);
      if (!p) return reply(res, via, 404, { error: "No such confirmation." });
      return reply(res, via, 200, { id: p.id, kind: p.req.kind, statement: p.req.statement, status: p.status, message: p.message, created_at: p.created_at });
    }
    case "handoff": {
      const now = rt.now();
      if (!getMission(ctx.db, route.mission)) return reply(res, via, 404, { error: "No mission with that id." });
      let packet = readPacket(ctx.db, route.mission);
      if (!packet || packet.dirty) packet = materializeHandoff(ctx.db, route.mission, now, rt.packetHome, ctx.verifier) ?? packet;
      if (!packet) return reply(res, via, 404, { error: "This mission has no handoff notes yet." });
      return reply(res, via, 200, { md: packet.packet_md, updated_at: packet.updated_at });
    }
    case "evidence": {
      const row = getLaneUiEvidence(ctx.db, route.lane);
      const img = readLaneEvidenceImage(rt.home, route.lane, {
        platform: ctx.platform,
        preferredPath: row?.screenshot_path ?? null,
      });
      if (!img) return reply(res, via, 404, { error: "No UI evidence image for this lane." });
      res.writeHead(200, {
        "content-type": img.mime,
        "content-length": img.bytes.length,
        ...UI_HEADERS,
      });
      res.end(img.bytes);
      return;
    }
    case "fleet": {
      const b = await body<{ on: boolean }>(req, SCHEMAS.fleet);
      const now = rt.now();
      if (b.on) {
        let r: { paused: string[]; since: number };
        try {
          r = callOn(ctx.db, ctx.layout.home, now, UI_TIGHTEN_ACTOR, ctx.platform, "ui");
        } catch (err) {
          return reply(res, via, 409, { error: plain(err) });
        }
        mirror(ctx, now);
        changed(rt);
        const n = r.paused.length;
        // A person's call (from their terminal) keeps holding alerts when this one joins it (fleet.ts callOn).
        const held = callHoldsAlerts(ctx.db, now);
        const logs = r.paused.filter((id) => {
          const s = ctx.db.prepare("SELECT session_id, harness, capture_tier FROM sessions WHERE session_id = ?").get(id) as unknown as LiveSession;
          return !pauseStops(rt.workspace, s);
        }).length;
        const summary = [`On a call. Paused ${n} session${n === 1 ? "" : "s"} doing network-heavy work.`, logs && goesOnText(n === 1 ? "It" : `${logs} of them`, logs), !held && UI_CALL_NOT_HELD_TEXT].filter(Boolean).join(" ");
        return reply(res, via, 200, { summary, paused: n, since: r.since, holds_alerts: held });
      }
      if (!readFleet(ctx.db).on_a_call) return reply(res, via, 409, { error: "No call is on." });
      return relax(ctx, rt, via, res, { kind: "fleet_resume", scope: "call_off" }, now);
    }
    case "dismiss": {
      const b = await body<{ kind: "alert" | "question"; id: string }>(req, SCHEMAS.dismiss);
      const now = rt.now();
      const gone = b.kind === "alert" ? dismissAlert(ctx.db, b.id, now) > 0 : dismissQuestion(ctx.db, b.id, now);
      changed(rt);
      if (!gone) return reply(res, via, 404, { error: "That is not on the list any more, or it waits for an answer and cannot be dismissed." });
      return reply(res, via, 200, { summary: b.kind === "alert" ? "Dismissed. A new alert shows up here again." : "Dismissed." });
    }
    case "pass": {
      const b = await body<{ hours: number }>(req, SCHEMAS.pass);
      const now = rt.now();
      if (!getMission(ctx.db, route.mission)) return reply(res, via, 404, { error: "No mission with that id." });
      if (b.hours === 0) {
        const ended = revokePass(ctx.db, route.mission, now);
        if (ended) {
          mirror(ctx, now);
          changed(rt);
        }
        return reply(res, via, 200, { summary: ended ? "Mission Pass ended." : "No Mission Pass was on.", ended });
      }
      return relax(ctx, rt, via, res, { kind: "mission_pass", mission_id: route.mission, until: now + b.hours * 3_600_000 }, now);
    }
    case "pause": {
      await body(req, SCHEMAS.empty);
      const now = rt.now();
      if (!getMission(ctx.db, route.mission)) return reply(res, via, 404, { error: "No mission with that id." });
      let ids: string[];
      let logs = 0;
      const stops = (s: LiveSession): boolean => {
        const can = pauseStops(rt.workspace, s);
        if (!can) logs += 1;
        return can;
      };
      try {
        ids = pauseMission(ctx.db, ctx.layout.home, route.mission, now, UI_TIGHTEN_ACTOR, UI_PAUSE_REASON[via], stops);
      } catch (err) {
        return reply(res, via, 409, { error: plain(err) });
      }
      if (ids.length) {
        mirror(ctx, now);
        changed(rt);
      }
      const n = ids.length;
      const summary = [
        n ? `Paused ${n} session${n === 1 ? "" : "s"}. Align blocks ${n === 1 ? "its" : "their"} next tool call.` : logs ? "Nothing was paused." : "No running session of this mission to pause.",
        logs && goesOnText(`${logs} session${logs === 1 ? "" : "s"}`, logs),
      ].filter(Boolean).join(" ");
      return reply(res, via, 200, { summary, paused: n });
    }
    case "resume": {
      await body(req, SCHEMAS.empty);
      const now = rt.now();
      if (!getMission(ctx.db, route.mission)) return reply(res, via, 404, { error: "No mission with that id." });
      const r = resumeMission(ctx.db, ctx.layout.home, route.mission, now);
      const n = r.resumed.length;
      if (n) {
        mirror(ctx, now);
        changed(rt);
        try {
          rt.wakeMessages(r.messages.map((m) => m.message_id), now);
        } catch {
          /* the messages wait for the session's next turn */
        }
      }
      const ended = r.waiting.length;
      const whose = ended === n ? (n === 1 ? "Its turn" : "Their turns") : `The turn${ended === 1 ? "" : "s"} of ${ended} of them`;
      const at = ended === 1 ? "it in its own window" : "them in their own windows";
      // With active push on Align sends the message that lets an agent go on; it cannot reach every app.
      const turn = ended ? ` ${whose} had ended${ctx.service.wake ? `. If ${ended === 1 ? "it does" : "they do"} not go on, write to ${at}.` : `: write to ${at} to go on.`}` : "";
      const kept = r.kept ? ` ${r.kept} ${r.kept === 1 ? "stays" : "stay"} paused; the command that resumes ${r.kept === 1 ? "it is" : "each is"} listed next to it.` : "";
      return reply(res, via, 200, { summary: `${n ? `Resumed ${n} session${n === 1 ? "" : "s"}.` : "No session of this mission was resumed."}${turn}${kept}`, resumed: n, kept: r.kept });
    }
    case "mode": {
      const b = await body<{ mode: ModeName }>(req, SCHEMAS.mode);
      const now = rt.now();
      if (!getMission(ctx.db, route.mission)) return reply(res, via, 404, { error: "No mission with that id." });
      const at = { scope: "mission" as const, target_id: route.mission };
      let plan: ReturnType<typeof planModeRelax>;
      try {
        plan = planModeRelax(ctx.db, ctx.verifier, at, b.mode, { allow_docs: false, protect_main: true, expires_at: null }, now);
      } catch (err) {
        return reply(res, via, 409, { error: plain(err) });
      }
      if (plan) return relax(ctx, rt, via, res, { kind: "mode_relax", plan }, now);
      const mode = b.mode as Exclude<ModeName, "unrestricted">;
      let row: { mode_id: string; expires_at: number | null };
      try {
        // An agent's lock: setMode gives it the agent end time (on every platform, so a Windows lock has the end time
        // D21 needs) and counts it toward the agents' row cap.
        row = setMode(ctx.db, { ...at, mode, allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: UI_TIGHTEN_ACTOR }, now, ctx.platform);
      } catch (err) {
        return reply(res, via, 409, { error: plain(err) });
      }
      mirror(ctx, now);
      changed(rt);
      // Windows locks need an end time (D21): the person's own lock there names one.
      const win = ctx.platform === "win32";
      const argv = ["mode", MODE_WORD[mode], "--scope", "mission", "--target", route.mission, ...(win ? ["--ttl", "8h"] : [])];
      const hours = row.expires_at === null ? null : Math.round((row.expires_at - now) / 3_600_000);
      const ends = hours === null ? "" : ` for ${hours} hour${hours === 1 ? "" : "s"}`;
      const longer = win ? "For a lock of your own with the end time you choose" : "For a lock that stays until you end it";
      return reply(res, via, 200, {
        summary: `This mission is set to ${mode.replace(/_/g, " ")}${ends}. ${longer}, run ${commandText(argv)} in your own terminal.`,
        mode_id: row.mode_id, expires_at: row.expires_at, command: commandText(argv), argv,
      });
    }
    case "decision": {
      const b = await body<{ decision: "approve" | "deny" }>(req, SCHEMAS.decision);
      const now = rt.now();
      if (b.decision === "deny") {
        const r = denyAction(ctx.db, route.action, now);
        if (!r.ok) return reply(res, via, r.status, { error: r.error });
        mirror(ctx, now);
        changed(rt);
        return reply(res, via, 200, { summary: `Denied ${r.row.action_id}: it will not run.` });
      }
      const row = getAction(ctx.db, route.action);
      if (!row) return reply(res, via, 404, { error: "No held send with that id." });
      if (row.status !== "pending_approval") return reply(res, via, 409, { error: `That send is no longer waiting for approval (it is ${String(row.status).replace(/_/g, " ")}).` });
      return relax(ctx, rt, via, res, { kind: "action_approve", action_id: row.action_id, payload_sha256: row.payload_sha256 ?? "" }, now);
    }
  }
}

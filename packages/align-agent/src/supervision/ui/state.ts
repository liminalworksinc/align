// The one state contract Mission Control's surfaces read (PLAN PR 6 task 5, spec 3.1): `align top` and the browser
// popover both render a UiStateV1 that align-d builds from the ledger (`GET /ui/state`), and `align top --offline`
// builds the same from the ledger opened read-only (readOnlyState).
//
// buildUiState only reads: prepared statements over align.db (engine/* readers and stmt), never a write, never a disk
// scan or a program. Two reads touch files, both cached or small: a mission's repository lock is found by its git common
// dir (workstream.ts gitCommonDirFor, a cached stat walk), and the person proofs behind a lock or a Mission Pass are
// checked with the verifier the caller passes (align-d's pinned one; else the supervision home's, dbProofVerifier).
//
// Every string in the state is cleaned on the way out: control and bidi characters stripped (stripControls), the
// person's home written as `~` (homeRelative), white space folded and clipped (titles 80 characters, details 160).
// Text an agent wrote (mission titles from prompts, questions, alert bodies) is also made inert (plainAgentText:
// secrets redacted, Markdown links and HTML reduced to text). The whole state stays under UI_STATE_MAX_BYTES of JSON:
// missions are dropped from the end, and counted in more_missions, until it fits.
//
// Who paused a session (task 5, critic F10) is shown per paused session: each mission carries `paused`, at most
// UI_PAUSED_SHOWN_MAX of its paused sessions with `paused_by_label` (pausedByLabel), next to the `paused_sessions`
// count. The badge counts of engine/notify.ts (needs_call, high) ride along for a terminal bell in `align top`
// (PLAN Deferred item 24).
import { openDbReadOnly, stmt, type Db } from "../db/open.ts";
import { CHANNEL_LABELS, LIST_ACTIONS_MAX, listActions, RESULT_LOOKBACK_MS, resultAt, type ActionRow } from "../engine/actions.ts";
import type { ProofVerifier } from "../engine/confirm.ts";
import { readFleet } from "../engine/fleet.ts";
import { harnessLabel, homeRelative, maskRecipient, plainAgentText, stripControls } from "../engine/human-voice.ts";
import { PENDING_TTL_MS } from "../engine/mc-thresholds.ts";
import { MISSION_LIVE_WINDOW_MS } from "../engine/missions.ts";
import { dbProofVerifier, modeStatus } from "../engine/modes.ts";
import { badgeCounts, OPEN_ALERTS_WINDOW_MS } from "../engine/notify.ts";
import { latestResourcesSnapshot } from "../engine/resources.ts";
import { verificationFor } from "../engine/status.ts";
import { missionWhere, prCiFor } from "../engine/updates.ts";
import { clipText } from "../engine/watches.ts";
import { approvalCard } from "../remote/remote-text.ts";
import { displayModel } from "../spend/tiers.ts";
import { DAY } from "../time.ts";
import { commandText, ownCommand, type ConfirmMode } from "./confirm.ts";

// ---- The contract ---------------------------------------------------------------------------------------------------

export interface UiStateV1 {
  v: 1;
  generated_at: number;
  /** True when this state was read from the ledger with align-d not running (`align top --offline`): actions are off. */
  offline: boolean;
  host: {
    platform: "darwin" | "linux" | "win32";
    confirm: ConfirmMode;
    version: string;
    service: { guardrails: boolean; steering: boolean; wake: boolean };
  };
  /** Plain sentences about how the service runs, for example that guardrail rules are not enforced. */
  warnings: string[];
  /** The status badge's counts (engine/notify.ts badgeCounts, the same numbers status.json holds). */
  badge: { needs_call: number; high: number };
  fleet: { on_a_call: boolean; since: number | null; paused_by_call: number };
  /** Held sends, open questions and high alerts, newest first, at most UI_NEEDS_CALL_MAX. */
  needs_call: UiNeedsCall[];
  /** Missions that are not done or archived, most recently updated first, at most UI_MISSIONS_MAX. */
  missions: UiMission[];
  /** Missions not in `missions`: past the first UI_MISSIONS_MAX, or dropped to fit UI_STATE_MAX_BYTES. */
  more_missions: number;
  /** Sends, drafts and failed sends since local midnight, newest first, at most UI_RECEIPTS_MAX. */
  receipts: UiReceipt[];
  resources: UiResources | null;
}

export type UiActionId = "approve" | "deny" | "preview" | "handoff" | "pass" | "revoke_pass" | "mode" | "pause" | "resume" | "audit" | "clean" | "failover" | "logs";
/**
 * Something the person can do from a surface. `relaxing`: it loosens a lock, so it needs the person's confirmation.
 * `command`: the same thing as a command the person runs in their own terminal, or null when there is none.
 */
export interface UiAction { id: UiActionId; label: string; relaxing: boolean; command: string | null }

export interface UiNeedsCall {
  kind: "send_approval" | "question" | "alert";
  id: string;
  mission_id: string | null;
  mission_title: string | null;
  title: string;
  detail: string | null;
  /** What held it (a boundary or a lock), for a held send. */
  boundary: string | null;
  at: number;
  /** When a held send stops waiting (its time plus PENDING_TTL_MS); null for the others. */
  expires_at: number | null;
  actions: UiAction[];
}

/** One paused session of a mission and who paused it. */
export interface UiPausedSession { session: string; harness: string; paused_by_label: string; at: number }

export interface UiMission {
  id: string;
  title: string;
  repo: string | null;
  branch: string | null;
  status: "active" | "waiting_human" | "stalled" | "paused";
  harnesses: { harness: string; label: string; model: string | null; live: boolean }[];
  verification: { state: "verified" | "failing" | "stuck_loop" | "unverified" | "idle"; check: string | null; at: number | null; tally: string | null };
  pr: { number: number; ci: "passing" | "failing" | "running" | "unknown" } | null;
  spend_today_usd: number | null;
  unpriced_today: boolean;
  mode: { mode: string; human: boolean; expires_at: number | null } | null;
  pass_until: number | null;
  live_sessions: number;
  paused_sessions: number;
  /** At most UI_PAUSED_SHOWN_MAX of the paused sessions, newest first, each with who paused it. */
  paused: UiPausedSession[];
  attention: string[];
  actions: UiAction[];
}

export interface UiReceipt {
  id: string;
  at: number;
  channel: string;
  label: string;
  status: "sent" | "drafted" | "failed";
  target: string;
  url: string | null;
  mission_title: string | null;
}

export interface UiResources {
  spend_today_usd: number | null;
  savings_hint_usd: number | null;
  disk_free_bytes: number | null;
  disk_free_pct: number | null;
  disk_low: boolean;
  reclaimable_bytes: number | null;
  idle_vms: number;
  measured_at: number | null;
}

export interface UiStateInput {
  now: number;
  /** Local midnight of `now` (localDayStart): "today" for spend and receipts. */
  dayStart: number;
  /** The person's home folder, written as `~` in every string; null leaves paths as they are. */
  home: string | null;
  platform: NodeJS.Platform;
  version: string;
  service: UiStateV1["host"]["service"];
  confirm: ConfirmMode;
  /** Resources measured by the caller; null reads the newest stored resources snapshot. */
  gauges: UiResources | null;
  offline?: boolean;
  /** The verifier locks and Mission Passes are read with (align-d passes its pinned one, D33). Default dbProofVerifier. */
  verifier?: ProofVerifier;
}

export const UI_STATE_MAX_BYTES = 64 * 1024;
/** How long cachedUiState serves one build. */
export const UI_STATE_CACHE_MS = 250;
export const UI_TITLE_MAX = 80;
export const UI_DETAIL_MAX = 160;
export const UI_NEEDS_CALL_MAX = 10;
export const UI_MISSIONS_MAX = 12;
export const UI_RECEIPTS_MAX = 10;
export const UI_PAUSED_SHOWN_MAX = 5;
/** Harnesses listed per mission, at most. */
export const UI_HARNESSES_MAX = 6;
/** attention lines per mission, at most. */
export const UI_ATTENTION_MAX = 4;
/** The window a mission's verification is read over (its last check and edit). */
export const UI_VERIFY_WINDOW_MS = DAY;
/** Sessions of one mission read for its harness and paused lists (newest first); the counts cover every session. */
const SESSIONS_READ_MAX = 50;

/** Shown while align-d runs without --guardrails (daemon.ts: enforceGuardrails needs it; hooks/handler.ts afterGuard). */
export const GUARDRAILS_OFF_WARNING =
  "Guardrails are off, so your guardrail rules are not enforced on agents' tool calls. Locks, boundaries and held sends still apply. Turn the rules on with align supervise install --guardrails.";

const MISSION_STATUSES = ["active", "waiting_human", "stalled", "paused"] as const;
const LIVE_SESSION_STATUSES = "('active','waiting_for_input','idle')";

// ---- Small helpers --------------------------------------------------------------------------------------------------

interface Clean { readonly home: string | null; readonly platform: NodeJS.Platform }

/** Text Align or the person wrote: controls stripped, home as `~`, white space folded, clipped. */
function line(c: Clean, v: unknown, max: number): string {
  if (typeof v !== "string" || !v) return "";
  return clipText(homeRelative(stripControls(v), c.home, c.platform).replace(/\s+/g, " ").trim(), max);
}

/** Text an agent wrote: the same, and made inert first (secrets redacted, links and HTML reduced to text). */
function agentLine(c: Clean, v: unknown, max: number): string {
  if (typeof v !== "string" || !v) return "";
  return clipText(plainAgentText(homeRelative(stripControls(v), c.home, c.platform), Math.max(max * 4, 400)), max);
}

const orNull = (s: string): string | null => (s ? s : null);

/** A section that reads a table an older ledger lacks (readOnlyState on a v13 ledger) gives its fallback. */
function tolerant<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Local midnight of `now` in the process time zone. */
export function localDayStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function hostPlatform(p: NodeJS.Platform): UiStateV1["host"]["platform"] {
  return p === "darwin" || p === "win32" ? p : "linux";
}

const usd = (micros: number): number => Math.round(micros / 10_000) / 100;

// ---- Who paused a session -------------------------------------------------------------------------------------------

/** The breaker named in a breaker pause's latch reason (dispatch.ts checkBudgets writes "Reached its $N task budget ..."). */
function breakerName(reason: string | null): string {
  return typeof reason === "string" && /budget/i.test(reason) ? "task budget" : "a safety limit";
}

/**
 * Who paused a session, from sessions.pause_origin and paused_by (mailbox.ts control()) and, for a breaker pause, the
 * latch reason: "paused for your call" (On a Call), "paused by pause-all", "paused by Align: <breaker>", and for a
 * manual pause "paused by you" (a person: CLI or the phone), "paused by an agent" (MCP, an agent's shell, or /ui, which
 * cannot tell the person from a program, ui/routes.ts UI_TIGHTEN_ACTOR) or
 * "paused by Align". A pause with no record of who made it (a ledger from before the columns) says so.
 */
export function pausedByLabel(origin: string | null, by: string | null, latchReason: string | null = null): string {
  if (origin === "on_a_call") return "paused for your call";
  if (origin === "fleet_all") return "paused by pause-all";
  if (origin === "breaker") return `paused by Align: ${breakerName(latchReason)}`;
  if (by === "human_cli" || by === "human_ui" || by === "human_remote") return "paused by you";
  if (by === "agent_mcp" || by === "agent_cli") return "paused by an agent";
  if (by === "auto_policy") return "paused by Align";
  return "paused, by whom is not recorded";
}

// ---- Needs your call ------------------------------------------------------------------------------------------------

const ACTION_URL = /^https:\/\/[^\s"'<>\\^`{|}]+$/;

function missionTitleOf(db: Db, c: Clean, cache: Map<string, string | null>, id: string | null): string | null {
  if (!id) return null;
  if (cache.has(id)) return cache.get(id) ?? null;
  const r = tolerant(() => stmt(db, "SELECT title FROM missions WHERE mission_id = ?").get(id) as { title: string } | undefined, undefined);
  const t = r ? orNull(agentLine(c, r.title, UI_TITLE_MAX)) : null;
  cache.set(id, t);
  return t;
}

function sendActions(row: ActionRow): UiAction[] {
  return [
    { id: "approve", label: "Approve", relaxing: true, command: ownCommand("approve-action", row.action_id).command },
    { id: "deny", label: "Deny", relaxing: false, command: commandText(["deny-action", row.action_id]) },
    { id: "preview", label: "Preview", relaxing: false, command: commandText(["sent", "--pending"]) },
  ];
}

/** The card a phone shows for a held send (remote/remote-text.ts approvalCard): its title and its To/Subject lines. */
function sendTexts(c: Clean, row: ActionRow): { title: string; detail: string | null } {
  const card = approvalCard(row, "", []);
  const lines = card.summary.split("\n").filter((l) => /^(?:To|Subject|What|Held): /.test(l));
  return { title: line(c, card.title, UI_TITLE_MAX) || "Approval needed", detail: orNull(line(c, lines.join(". "), UI_DETAIL_MAX)) };
}

function heldBy(c: Clean, reason: string | null): string | null {
  if (!reason) return null;
  return orNull(line(c, reason.replace(/_/g, " "), UI_DETAIL_MAX));
}

const QUESTION_TITLES: Readonly<Record<string, string>> = Object.freeze({
  decision_fork: "A decision",
  permission_block: "A permission request",
  clarification: "A question",
});

function needsCall(db: Db, c: Clean, now: number, titles: Map<string, string | null>): UiNeedsCall[] {
  const out: UiNeedsCall[] = [];
  const sends = tolerant(() => listActions(db, { since: now - PENDING_TTL_MS + 1, status: ["pending_approval"], limit: UI_NEEDS_CALL_MAX }), [] as ActionRow[]);
  for (const row of sends) {
    if (row.ts + PENDING_TTL_MS <= now) continue;
    const t = sendTexts(c, row);
    out.push({
      kind: "send_approval", id: row.action_id, mission_id: row.mission_id, mission_title: missionTitleOf(db, c, titles, row.mission_id),
      title: t.title, detail: t.detail, boundary: heldBy(c, row.blocked_reason), at: row.ts, expires_at: row.ts + PENDING_TTL_MS, actions: sendActions(row),
    });
  }
  const questions = tolerant(() => stmt(db,
    `SELECT e.escalation_id, e.harness, e.kind, e.question_text, e.created_at, s.mission_id FROM escalations e LEFT JOIN sessions s ON s.session_id = e.session_id
     WHERE e.status = 'open' AND e.kind <> 'owner_question' ORDER BY e.created_at DESC, e.escalation_id DESC LIMIT ${UI_NEEDS_CALL_MAX}`,
  ).all() as { escalation_id: string; harness: string; kind: string; question_text: string; created_at: number; mission_id: string | null }[], []);
  for (const q of questions) {
    const head = Object.hasOwn(QUESTION_TITLES, q.kind) ? QUESTION_TITLES[q.kind] : QUESTION_TITLES.clarification;
    out.push({
      kind: "question", id: String(q.escalation_id), mission_id: q.mission_id ?? null, mission_title: missionTitleOf(db, c, titles, q.mission_id ?? null),
      title: line(c, `${head} from ${harnessLabel(q.harness)}`, UI_TITLE_MAX), detail: orNull(agentLine(c, q.question_text, UI_DETAIL_MAX)), boundary: null,
      at: Number(q.created_at), expires_at: null, actions: q.mission_id ? [{ id: "handoff", label: "Mission notes", relaxing: false, command: null }] : [],
    });
  }
  // High notices not acknowledged in the last 24 hours, one per notice (its channel rows share dedupe key and time),
  // read through notifications_open like engine/notify.ts openAlerts. Notices about a held send (an ea_ action id) are
  // left out: the live holds are listed above from the ledger itself, and an expired hold's notice asks for nothing.
  const alerts = tolerant(() => stmt(db,
    `SELECT x.notif_id, x.title, x.body, x.mission_id, x.action_id, x.created_at
       FROM (SELECT MIN(rowid) AS seq, created_at AS at FROM notifications INDEXED BY notifications_open
             WHERE acked_at IS NULL AND created_at > ? AND severity = 'high' GROUP BY dedupe_key, created_at
             ORDER BY created_at DESC, MIN(rowid) DESC LIMIT ${UI_NEEDS_CALL_MAX * 2}) g
       JOIN notifications x ON x.rowid = g.seq
      ORDER BY g.at DESC, g.seq DESC`,
  ).all(now - OPEN_ALERTS_WINDOW_MS) as { notif_id: string; title: string; body: string; mission_id: string | null; action_id: string | null; created_at: number }[], []);
  for (const a of alerts) {
    if (a.action_id && /^ea_/.test(a.action_id)) continue;
    out.push({
      kind: "alert", id: String(a.notif_id), mission_id: a.mission_id ?? null, mission_title: missionTitleOf(db, c, titles, a.mission_id ?? null),
      title: agentLine(c, a.title, UI_TITLE_MAX) || "Alert", detail: orNull(agentLine(c, a.body, UI_DETAIL_MAX)), boundary: null,
      at: Number(a.created_at), expires_at: null, actions: a.mission_id ? [{ id: "handoff", label: "Mission notes", relaxing: false, command: null }] : [],
    });
  }
  return out
    .sort((a, b) => b.at - a.at || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .slice(0, UI_NEEDS_CALL_MAX);
}

// ---- Missions -------------------------------------------------------------------------------------------------------

interface MissionDbRow { mission_id: string; title: string; repo_root: string | null; git_branch: string | null; status: string; pr_number: number | null; updated_at: number }
interface SessionDbRow { session_id: string; harness: string; model: string | null; status: string; pause_origin: string | null; paused_by: string | null; last_active_at: number }

const CI_WORDS: Readonly<Record<string, "passing" | "failing" | "running">> = Object.freeze({
  passing: "passing", failing: "failing", pending: "running",
});

function missionRows(db: Db): { rows: MissionDbRow[]; total: number } {
  const marks = MISSION_STATUSES.map(() => "?").join(", ");
  const rows = stmt(db,
    `SELECT mission_id, title, repo_root, git_branch, status, pr_number, updated_at FROM missions WHERE status IN (${marks})
     ORDER BY updated_at DESC, mission_id LIMIT ${UI_MISSIONS_MAX}`,
  ).all(...MISSION_STATUSES) as unknown as MissionDbRow[];
  const total = Number((stmt(db, `SELECT COUNT(*) AS n FROM missions WHERE status IN (${marks})`).get(...MISSION_STATUSES) as { n: number }).n);
  return { rows, total };
}

function missionPr(db: Db, m: MissionDbRow): UiMission["pr"] {
  let pr = typeof m.pr_number === "number" && Number.isSafeInteger(m.pr_number) && m.pr_number > 0 ? m.pr_number : null;
  if (pr === null) {
    const s = tolerant(() => stmt(db, "SELECT pr_number FROM sessions WHERE mission_id = ? AND pr_number IS NOT NULL ORDER BY last_active_at DESC, session_id LIMIT 1")
      .get(m.mission_id) as { pr_number: number } | undefined, undefined);
    const n = Number(s?.pr_number);
    pr = Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  if (pr === null) return null;
  const ci = tolerant(() => prCiFor(db, m.mission_id, pr), null);
  return { number: pr, ci: ci !== null && Object.hasOwn(CI_WORDS, ci) ? CI_WORDS[ci] : "unknown" };
}

function buildMission(db: Db, c: Clean, verifier: ProofVerifier, m: MissionDbRow, now: number, dayStart: number): UiMission {
  const id = m.mission_id;
  const sessions = tolerant(() => stmt(db,
    `SELECT session_id, harness, model, status, pause_origin, paused_by, last_active_at FROM sessions WHERE mission_id = ?
     ORDER BY last_active_at DESC, session_id LIMIT ${SESSIONS_READ_MAX}`,
  ).all(id) as unknown as SessionDbRow[], []);
  const counts = tolerant(() => stmt(db,
    `SELECT SUM(status = 'paused') AS paused, SUM(status IN ${LIVE_SESSION_STATUSES} AND last_active_at >= ?) AS live FROM sessions WHERE mission_id = ?`,
  ).get(now - MISSION_LIVE_WINDOW_MS, id) as { paused: number | null; live: number | null }, { paused: 0, live: 0 });
  const liveSince = now - MISSION_LIVE_WINDOW_MS;
  const isLive = (s: SessionDbRow): boolean => (s.status === "active" || s.status === "waiting_for_input" || s.status === "idle") && Number(s.last_active_at) >= liveSince;

  const byHarness = new Map<string, { model: string | null; live: boolean }>();
  for (const s of sessions) {
    const h = byHarness.get(s.harness);
    if (!h) byHarness.set(s.harness, { model: s.model || null, live: isLive(s) });
    else {
      h.live ||= isLive(s);
      h.model ??= s.model || null;
    }
  }
  const harnesses = [...byHarness.entries()]
    .sort((a, b) => Number(b[1].live) - Number(a[1].live))
    .slice(0, UI_HARNESSES_MAX)
    .map(([harness, h]) => ({
      harness: line(c, harness, 40), label: line(c, harnessLabel(harness), 40),
      model: h.model ? orNull(line(c, displayModel(h.model), 60)) : null, live: h.live,
    }));

  const paused: UiPausedSession[] = [];
  for (const s of sessions) {
    if (s.status !== "paused" || paused.length >= UI_PAUSED_SHOWN_MAX) continue;
    const reason = s.pause_origin === "breaker"
      ? tolerant(() => (stmt(db, "SELECT reason FROM latches WHERE session_id = ?").get(s.session_id) as { reason: string | null } | undefined)?.reason ?? null, null)
      : null;
    paused.push({ session: line(c, s.session_id, UI_TITLE_MAX), harness: line(c, harnessLabel(s.harness), 40), paused_by_label: pausedByLabel(s.pause_origin, s.paused_by, reason), at: Number(s.last_active_at) });
  }

  const win = { label: "24h", from: now - UI_VERIFY_WINDOW_MS, to: now + 1 };
  const where = missionWhere(id);
  const v = tolerant(() => verificationFor(db, where, win, now), null);
  const spans = tolerant(() => stmt(db, `SELECT SUM(commands_run) AS c, SUM(commands_failed) AS f FROM exec_spans WHERE ${where.sql} AND ended_at >= ? AND started_at < ?`)
    .get(...where.args, win.from, win.to) as { c: number | null; f: number | null }, { c: null, f: null });
  const ran = Number(spans.c) || 0;
  const failed = Number(spans.f) || 0;
  const verification: UiMission["verification"] = {
    state: v?.state ?? "idle",
    check: v?.last_check ? orNull(line(c, v.last_check.command ?? "", 60)) ?? "a check" : null,
    at: v?.last_check?.at ?? null,
    tally: ran > 0 ? `${ran} ${ran === 1 ? "command" : "commands"} run${failed ? `, ${failed} failed` : ""}` : null,
  };

  const sp = tolerant(() => stmt(db,
    `SELECT COUNT(*) AS n, SUM(CASE WHEN pricing_basis IN ('metered','estimated') THEN COALESCE(cost_micros, 0) ELSE 0 END) AS priced,
            SUM(pricing_basis = 'unpriced') AS unpriced
       FROM spend_events WHERE session_id IN (SELECT session_id FROM sessions WHERE mission_id = ?) AND ts >= ?`,
  ).get(id, dayStart) as { n: number; priced: number | null; unpriced: number | null }, { n: 0, priced: null, unpriced: null });
  const spendRows = Number(sp.n) || 0;

  const st = tolerant(() => modeStatus(db, verifier, { session_id: null, mission_id: id, workstream_id: null, repo_root: m.repo_root }, now), null);
  const top = st?.effective[0] ?? null;
  const pass_until = st?.pass_until ?? null;

  const pending = tolerant(() => Number((stmt(db, "SELECT COUNT(*) AS n FROM external_actions WHERE mission_id = ? AND status = 'pending_approval' AND ts > ?")
    .get(id, now - PENDING_TTL_MS) as { n: number }).n), 0);
  const questions = tolerant(() => Number((stmt(db, "SELECT COUNT(*) AS n FROM escalations WHERE status = 'open' AND kind <> 'owner_question' AND session_id IN (SELECT session_id FROM sessions WHERE mission_id = ?)")
    .get(id) as { n: number }).n), 0);
  const failover = tolerant(() => !!stmt(db, "SELECT 1 FROM failovers WHERE mission_id = ? AND status = 'prompted' AND created_at > ? LIMIT 1").get(id, now - PENDING_TTL_MS), false);
  const pr = missionPr(db, m);

  const attention: string[] = [];
  if (pending) attention.push(`${pending} held ${pending === 1 ? "send waits" : "sends wait"} for your approval`);
  if (questions) attention.push(`${questions} open ${questions === 1 ? "question" : "questions"} from agents`);
  if (failover) attention.push("A coding app hit its limit; choose where the work goes on");
  if (verification.state === "failing") attention.push(`The last check failed${verification.check ? `: ${verification.check}` : ""}`);
  else if (verification.state === "stuck_loop") attention.push("An agent is repeating a step that keeps failing");
  else if (verification.state === "unverified") attention.push("Code changed since the last passing check");
  if (pr?.ci === "failing") attention.push(`Checks are failing on pull request #${pr.number}`);
  if (m.status === "stalled") attention.push("No progress lately");

  const live = Number(counts.live) || 0;
  const actions: UiAction[] = [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }];
  if (pass_until === null) actions.push({ id: "pass", label: "Mission Pass for 24 hours", relaxing: true, command: ownCommand("mission pass", id, "24h").command });
  else actions.push({ id: "revoke_pass", label: "End Mission Pass", relaxing: false, command: commandText(["mission", "pass", id, "off"]) });
  if (live > 0) actions.push({ id: "pause", label: "Pause mission", relaxing: false, command: null });
  // Tightening (pr6.md choice 4): offered until a design-only lock holds here. From a surface it is an agent's lock that
  // ends after the agent time (ui/routes.ts); the command is the person's own, which stays until they end it. A Windows
  // lock needs an end time (D21, locks-cli.ts endTime), so there the command names one, as the /ui mode route's reply does.
  if (!(st?.effective ?? []).some((r) => r.mode === "design_only")) {
    const ttl = c.platform === "win32" ? ["--ttl", "8h"] : [];
    actions.push({ id: "mode", label: "Lock to design only", relaxing: false, command: commandText(["mode", "design-only", "--scope", "mission", "--target", id, ...ttl]) });
  }
  if (failover) actions.push({ id: "failover", label: "Choose where it goes on", relaxing: false, command: commandText(["mission", "failover", id]) });

  return {
    id,
    title: agentLine(c, m.title, UI_TITLE_MAX) || "Untitled mission",
    repo: m.repo_root ? orNull(line(c, m.repo_root, UI_TITLE_MAX)) : null,
    branch: m.git_branch ? orNull(line(c, m.git_branch, UI_TITLE_MAX)) : null,
    status: (MISSION_STATUSES as readonly string[]).includes(m.status) ? (m.status as UiMission["status"]) : "active",
    harnesses,
    verification,
    pr,
    spend_today_usd: spendRows > 0 ? usd(Math.max(0, Number(sp.priced) || 0)) : null,
    unpriced_today: (Number(sp.unpriced) || 0) > 0,
    mode: top ? { mode: top.mode, human: top.set_by.startsWith("human_"), expires_at: top.expires_at } : null,
    pass_until,
    live_sessions: live,
    paused_sessions: Number(counts.paused) || 0,
    paused,
    attention: attention.slice(0, UI_ATTENTION_MAX),
    actions,
  };
}

// ---- Receipts and resources -----------------------------------------------------------------------------------------

function receipts(db: Db, c: Clean, dayStart: number, titles: Map<string, string | null>): UiReceipt[] {
  // Dated by the result (resultAt): a send held yesterday and sent today is one of today's receipts, and shows the time
  // it was sent. Its row's ts is the hold time, so the read starts RESULT_LOOKBACK_MS before the day.
  const rows = tolerant(() => listActions(db, { since: dayStart - RESULT_LOOKBACK_MS, status: ["sent", "drafted", "failed"], limit: LIST_ACTIONS_MAX }), [] as ActionRow[])
    .filter((r) => resultAt(r) >= dayStart)
    .sort((a, b) => resultAt(b) - resultAt(a) || (a.action_id < b.action_id ? 1 : a.action_id > b.action_id ? -1 : 0))
    .slice(0, UI_RECEIPTS_MAX);
  return rows.map((r) => {
    const channel = Object.hasOwn(CHANNEL_LABELS, r.channel) ? CHANNEL_LABELS[r.channel] : CHANNEL_LABELS.other;
    const url = typeof r.receipt_url === "string" && r.receipt_url.length <= 400 && ACTION_URL.test(r.receipt_url) ? r.receipt_url : null;
    return {
      id: r.action_id,
      at: resultAt(r),
      channel: r.channel,
      label: line(c, `${channel} ${String(r.operation ?? "send").replace(/_/g, " ")}`, UI_TITLE_MAX),
      status: r.status as UiReceipt["status"],
      target: agentLine(c, maskRecipient(String(r.recipient_or_target ?? "")), UI_TITLE_MAX) || "an unknown recipient",
      url,
      mission_title: missionTitleOf(db, c, titles, r.mission_id),
    };
  });
}

/** Resources from the newest stored snapshot (engine/resources.ts) and today's spend; null when nothing was measured. */
function storedResources(db: Db, now: number, dayStart: number): UiResources | null {
  const snap = tolerant(() => latestResourcesSnapshot(db, undefined, now), null);
  const sp = tolerant(() => stmt(db,
    `SELECT COUNT(*) AS n, SUM(CASE WHEN pricing_basis IN ('metered','estimated') THEN COALESCE(cost_micros, 0) ELSE 0 END) AS priced FROM spend_events WHERE ts >= ?`,
  ).get(dayStart) as { n: number; priced: number | null }, { n: 0, priced: null });
  const idle = tolerant(() => Number((stmt(db, "SELECT COUNT(*) AS n FROM watches WHERE kind = 'cloud_vm_lease' AND status = 'active' AND last_state_hash = 'running'")
    .get() as { n: number }).n), 0);
  if (!snap && !(Number(sp.n) > 0) && !idle) return null;
  const burn = snap ? snap.temp_burn.reduce((n, b) => n + b.usd_24h, 0) : 0;
  return {
    spend_today_usd: Number(sp.n) > 0 ? usd(Math.max(0, Number(sp.priced) || 0)) : null,
    savings_hint_usd: snap && snap.temp_burn.length ? Math.round(burn * 100) / 100 : null,
    disk_free_bytes: snap?.disk?.free_bytes ?? null,
    disk_free_pct: snap?.disk?.free_pct ?? null,
    disk_low: snap?.disk?.low === true,
    reclaimable_bytes: snap?.caches ? snap.caches.total_bytes : null,
    idle_vms: idle,
    measured_at: snap?.at ?? null,
  };
}

/** Gauges a caller measured, kept to their shape: finite numbers not below zero, else null. */
function gaugesOf(g: UiResources): UiResources {
  const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  return {
    spend_today_usd: n(g.spend_today_usd), savings_hint_usd: n(g.savings_hint_usd), disk_free_bytes: n(g.disk_free_bytes),
    disk_free_pct: n(g.disk_free_pct), disk_low: g.disk_low === true, reclaimable_bytes: n(g.reclaimable_bytes),
    idle_vms: n(g.idle_vms) ?? 0, measured_at: n(g.measured_at),
  };
}

// ---- Building -------------------------------------------------------------------------------------------------------

/** The JSON size of a state, in UTF-8 bytes. */
export function uiStateBytes(state: UiStateV1): number {
  return Buffer.byteLength(JSON.stringify(state), "utf8");
}

/** Drop missions from the end, raising more_missions, until the state's JSON fits `maxBytes`. Changes `state`. */
export function capUiState(state: UiStateV1, maxBytes: number = UI_STATE_MAX_BYTES): UiStateV1 {
  while (state.missions.length && uiStateBytes(state) > maxBytes) {
    state.missions.pop();
    state.more_missions += 1;
  }
  return state;
}

/**
 * Mission Control's state at `input.now`, read from the ledger (see the top of this file). Sections a ledger cannot
 * answer (a table it lacks) come back empty. Never writes.
 */
export function buildUiState(db: Db, input: UiStateInput): UiStateV1 {
  const now = input.now;
  const c: Clean = { home: input.home, platform: input.platform };
  const verifier = input.verifier ?? dbProofVerifier(db);
  const titles = new Map<string, string | null>();
  const fleet = tolerant(() => readFleet(db), { on_a_call: false, since: null, paused: [] });
  const badge = tolerant(() => badgeCounts(db, now), { needs_call: 0, high: 0 });
  const ms = tolerant(() => missionRows(db), { rows: [] as MissionDbRow[], total: 0 });
  const missions = ms.rows.map((m) => buildMission(db, c, verifier, m, now, input.dayStart));
  for (const m of missions) titles.set(m.id, m.title);
  const warnings: string[] = [];
  if (!input.service.guardrails) warnings.push(GUARDRAILS_OFF_WARNING);
  const state: UiStateV1 = {
    v: 1,
    generated_at: now,
    offline: input.offline === true,
    host: {
      platform: hostPlatform(input.platform),
      confirm: input.confirm,
      version: line(c, input.version, 40),
      service: { guardrails: input.service.guardrails === true, steering: input.service.steering === true, wake: input.service.wake === true },
    },
    warnings,
    badge: { needs_call: badge.needs_call, high: badge.high },
    fleet: { on_a_call: fleet.on_a_call, since: fleet.since, paused_by_call: fleet.paused.length },
    needs_call: needsCall(db, c, now, titles),
    missions,
    more_missions: Math.max(0, ms.total - missions.length),
    receipts: receipts(db, c, input.dayStart, titles),
    resources: input.gauges ? gaugesOf(input.gauges) : storedResources(db, now, input.dayStart),
  };
  return capUiState(state);
}

/** Where a cached state is kept between calls (align-d's UiRuntime holds one). */
export interface UiStateCacheSlot { cache: { at: number; key: string; state: UiStateV1 } | null }

/**
 * buildUiState at most once per UI_STATE_CACHE_MS for the same host settings: a call within that time of the last build
 * (and not before it) returns the same object without reading the ledger.
 */
export function cachedUiState(slot: UiStateCacheSlot, db: Db, input: UiStateInput): UiStateV1 {
  const key = JSON.stringify([input.home, input.platform, input.version, input.service, input.confirm, input.offline === true, input.dayStart, input.gauges]);
  const hit = slot.cache;
  if (hit && hit.key === key && input.now >= hit.at && input.now - hit.at < UI_STATE_CACHE_MS) return hit.state;
  const state = buildUiState(db, input);
  slot.cache = { at: input.now, key, state };
  return state;
}

/**
 * The state from a ledger file opened read-only (openDbReadOnly: a database Align made, query_only), for `align top
 * --offline` while align-d is not running. Null when there is no ledger or it cannot be opened. Writes nothing.
 */
export function readOnlyState(file: string, input: Omit<UiStateInput, "gauges">): UiStateV1 | null {
  let db: Db | null = null;
  try {
    db = openDbReadOnly(file);
    if (!db) return null;
    return buildUiState(db, { ...input, gauges: null, offline: input.offline ?? true });
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

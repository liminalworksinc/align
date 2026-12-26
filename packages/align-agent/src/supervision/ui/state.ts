// The one state contract Mission Control's surfaces read (PLAN PR 6 task 5, spec 3.1): `align top` and the browser
// popover both render a UiStateV1 that align-d builds from the ledger (`GET /ui/state`), and `align top --offline`
// builds the same from the ledger opened read-only (readOnlyState).
//
// buildUiState only reads: prepared statements over align.db (engine/* readers and stmt), never a write, never a disk
// scan or a program. Three reads touch files, all cached or small: a mission's repository lock is found by its git common
// dir (workstream.ts gitCommonDirFor, a cached stat walk), the person proofs behind a lock or a Mission Pass are
// checked with the verifier the caller passes (align-d's pinned one; else the supervision home's, dbProofVerifier), and
// the hooks, the team plan's address and a shared session's goal come from the Align home (ui/workspace.ts).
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
import { ledgerFaultOf, ledgerFaultText, metDamage, tolerant } from "../db/ledger-fault.ts";
import { hasTable, openDbReadOnly, stmt, type Db } from "../db/open.ts";
import { getAction, LIST_ACTIONS_MAX, listActions, RESULT_LOOKBACK_MS, resultAt, sendScreenOf, type ActionRow } from "../engine/actions.ts";
import { computeAfkDelta } from "../engine/afk.ts";
import type { ProofVerifier } from "../engine/confirm.ts";
import { detectClaudeDevtools, isSafeLaneId } from "../engine/devtools.ts";
import { failoverCard, getFailover } from "../engine/failover.ts";
import { readFleet, UI_PAUSE_REASON } from "../engine/fleet.ts";
import { harnessLabel, homeRelative, maskRecipient, plainAgentText, stripControls } from "../engine/human-voice.ts";
import { PENDING_TTL_MS } from "../engine/mc-thresholds.ts";
import { MISSION_LIVE_WINDOW_MS } from "../engine/missions.ts";
import { dbProofVerifier, modeStatus } from "../engine/modes.ts";
import { needsYou, needsYouCounts, type NeedsYou, type WaitingQuestion } from "../engine/needs-you.ts";
import { validateRemoteControlUrl } from "../engine/remote-control.ts";
import { latestResourcesSnapshot } from "../engine/resources.ts";
import { activityFor, besideText, checkoutsText, STUCK_WINDOW_MS, verificationFor } from "../engine/status.ts";
import { formatUiEvidenceSummary, hasCodeEditAfterEvidence, listMissionUiEvidence } from "../engine/ui-evidence.ts";
import { missionWhere, prCiFor } from "../engine/updates.ts";
import { clipText } from "../engine/watches.ts";
import { knownWorkstreamId } from "../engine/workstream-name.ts";
import { approvalCard, sendLabel } from "../remote/remote-text.ts";
import { displayModel } from "../spend/tiers.ts";
import { DAY } from "../time.ts";
import { commandText, ownCommand, type ConfirmMode } from "./confirm.ts";
import { hooksMissingText, listed, pauseStops, type HookedApps, type SessionGoal, type UiWorkspace } from "./workspace.ts";

// ---- The contract ---------------------------------------------------------------------------------------------------

export interface UiAfkDelta {
  verified_lanes: number;
  ui_screenshots: number;
  held_actions: number;
  attention_sessions: number;
  spend_usd: number;
  unpriced_requests: number;
  summary: string;
}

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
  fleet: {
    on_a_call: boolean;
    since: number | null;
    paused_by_call: number;
    /** v15: epoch ms when AFK autopilot started; omitted when not AFK or when expired. */
    afk_since_ts?: number | null;
    /** v15: optional epoch ms when the AFK window ends; omitted when unset or not AFK. */
    afk_until_ts?: number | null;
    /** v15: optional mission id armed for Remote Control while AFK; omitted when unset. */
    afk_remote_mission_id?: string | null;
    /** Concise executive delta summary since `afk_since_ts`; omitted when not AFK. */
    afk_delta?: UiAfkDelta;
  };
  /** True when `claude-devtools` was detected locally (read-only PATH/app check). */
  claude_devtools_installed?: boolean;
  /**
   * What waits for the person, in the order of engine/needs-you.ts: every open question and permission prompt, then held
   * sends, then one alert row for each session, then questions asked long ago. At most UI_NEEDS_CALL_MAX.
   */
  needs_call: UiNeedsCall[];
  /** Rows not in `needs_call`: past UI_NEEDS_CALL_MAX, or dropped to fit UI_STATE_MAX_BYTES. */
  more_needs_call: number;
  /**
   * Missions that are not done or archived, at most UI_MISSIONS_MAX: first those that wait for the person, then those
   * where something is wrong, then the rest, each group by newest activity (missionRows).
   */
  missions: UiMission[];
  /** Missions not in `missions`: past the first UI_MISSIONS_MAX, or dropped to fit UI_STATE_MAX_BYTES. */
  more_missions: number;
  /** Sends, drafts and failed sends since local midnight, newest first, at most UI_RECEIPTS_MAX. */
  receipts: UiReceipt[];
  resources: UiResources | null;
  /** What to do next, in order, while Align has seen no agent on this computer; empty after that. */
  first_steps: UiStep[];
  /** The team's plan on the server this computer is signed in to, or null. */
  plan_url: string | null;
}

export interface UiStep { text: string; command: string | null }

/** A goal of the team's plan that sessions of a mission are shared toward. */
export interface UiGoal {
  /** The title in force. The title of an older version is not kept. */
  title: string;
  /** The version Align delivered to them; null when none was delivered yet. */
  version: number | null;
  /** The version in force, when it is not the one they have. */
  newer: number | null;
  /** The goal's page on the paired server; null when this computer is not signed in. */
  url: string | null;
}

export type UiActionId = "approve" | "deny" | "dismiss" | "preview" | "handoff" | "pass" | "revoke_pass" | "mode" | "pause" | "resume" | "audit" | "clean" | "failover" | "logs";
/**
 * Something the person can do from a surface. `relaxing`: it loosens a lock, so it needs the person's confirmation.
 * `command`: the same thing as a command the person runs in their own terminal, or null when there is none.
 */
export interface UiAction { id: UiActionId; label: string; relaxing: boolean; command: string | null }

/** What the person approves, in full: this state stays on their own computer (a phone gets remote-text.ts approvalCard). */
export interface UiSend {
  /** The recipient or target as Align holds it, a repository's address, branch and commit included. */
  to: string;
  subject: string | null;
  /** What would be sent, line by line, or null when Align holds no text for it. */
  text: string | null;
  /** Why `text` is not all of it; null when it is. */
  note: string | null;
  /** A held command or file edit on this computer, not a send. */
  local?: true;
}

export interface UiNeedsCall {
  kind: "send_approval" | "question" | "alert";
  id: string;
  mission_id: string | null;
  mission_title: string | null;
  title: string;
  detail: string | null;
  /** What held it (a boundary or a lock), for a held send: the words after "Held by". */
  boundary: string | null;
  /** For a held send: what the person approves. */
  send?: UiSend;
  at: number;
  /** When a held send stops waiting (its time plus PENDING_TTL_MS); null for the others. */
  expires_at: number | null;
  /** What this row also stands for: other alerts of the same session, or earlier attempts of the same send. */
  folded?: number;
  /** A question asked over 72 hours ago by a session that has done nothing since. */
  quiet?: true;
  actions: UiAction[];
}

/**
 * One paused session of a mission: who paused it and when. `resume`: the command that lets it go on, for a pause the
 * mission's Resume does not end (a call's, pause-all's, the task budget's); null when Resume ends it. `note`: said of a
 * session the pause does not stop.
 */
export interface UiPausedSession { session: string; harness: string; paused_by_label: string; at: number; resume: string | null; note?: string }

/**
 * What is known to go on in a mission (engine/status.ts activityFor). `at`: since when it waits, is paused, quiet or
 * stopped, or for "limit" when the limit ends, null when its log did not say. Null for "working".
 */
export interface UiMissionNow { word: "waiting" | "working" | "quiet" | "limit" | "paused" | "stopped"; at: number | null }

/** One governed launch associated with a mission (Schema 15 `launches` table). */
export interface UiMissionLaunch {
  launch_id: string;
  lane_id: string | null;
  harness: string;
  label: string;
  recipe: string | null;
  exec_mode: "interactive" | "bg" | "tmux" | "remote" | "headless";
  bg_handle: string | null;
  active: boolean;
  created_at: number;
  /** Terminal attach command for an active background/tmux launch, or null. */
  attach_command: string | null;
  /** Validated in-memory Remote Control URL for an active launch (never persisted to SQLite); omitted when absent. */
  remote_url?: string | null;
}

/** Passive UI check summary for a mission's lane (Schema 15 `lane_ui_evidence` table). Never exposes local file paths. */
export interface UiMissionEvidence {
  lane_id: string;
  /** Short lane name for `align lane land <name>`, derived from `lane_id`. */
  lane_name?: string;
  route: string | null;
  console_errors: number;
  network_5xx: number;
  observed_at: number;
  stale: boolean;
  /** Authenticated loopback path `/ui/evidence/<lane_id>` when a copied screenshot exists, else null. */
  screenshot_url: string | null;
  /** Honest observed summary (never claims UI is bug-free). */
  summary: string;
  /** Concise read-only lane edit/diff summary from ledger records when available; omitted when none. */
  diff_stat?: string | null;
}

export interface UiMission {
  id: string;
  /** Its name: the folder and branch it works in, or a few words where there is no repository. */
  title: string;
  /** The task: the first prompt of its newest session, cut to one line; null when Align holds none. */
  task: string | null;
  /** At most UI_GOALS_MAX; empty when no recent session of it is shared toward a goal. */
  goals: UiGoal[];
  repo: string | null;
  branch: string | null;
  status: "active" | "waiting_human" | "stalled" | "paused";
  now: UiMissionNow;
  harnesses: { harness: string; label: string; model: string | null; live: boolean }[];
  verification: { state: "check_passed" | "failing" | "stuck_loop" | "unverified" | "idle"; check: string | null; at: number | null; tally: string | null; /** Whether the last finished check passed; absent when none finished. */ passed?: boolean; /** What repeats, for stuck_loop. */ loop?: string; /** A check run since the last change that proves nothing. */ no_result?: string; /** Set when it did finish: it ran no tests, or exited 0 while its output reports failures. */ no_result_why?: "no_tests" | "failures_in_output"; /** Passes since the last change that do not count, in words. */ beside?: string; /** With several checkouts, how many are in each state; the rest is about the one that needs the person most. */ checkouts?: string };
  pr: { number: number; ci: "passing" | "failing" | "running" | "unknown" } | null;
  spend_today_usd: number | null;
  unpriced_today: boolean;
  mode: { mode: string; human: boolean; expires_at: number | null } | null;
  pass_until: number | null;
  live_sessions: number;
  paused_sessions: number;
  /** At most UI_PAUSED_SHOWN_MAX of the paused sessions, newest first, each with who paused it. */
  paused: UiPausedSession[];
  /** Said while Align's hooks do not run in a live session of it: a pause cannot stop that one. */
  log_only: string | null;
  /** Recent/active governed launches for this mission (from Schema 15 `launches`); omitted when none. */
  launches?: UiMissionLaunch[];
  /** Latest passive UI evidence for this mission's lane(s) (from Schema 15 `lane_ui_evidence`); omitted when none. */
  ui_evidence?: UiMissionEvidence[];
  /** Validated in-memory Remote Control URL for this mission (never persisted to SQLite); omitted when absent. */
  remote_url?: string | null;
  /** Newest recorded session id on this mission (for read-only inspection hints); omitted when none. */
  latest_session_id?: string | null;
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
  /** align-d runs as the installed service, not from `align supervise up` or `align open`. */
  installed?: boolean;
  confirm: ConfirmMode;
  /** Resources measured by the caller; null reads the newest stored resources snapshot. */
  gauges: UiResources | null;
  offline?: boolean;
  /** The verifier locks and Mission Passes are read with (align-d passes its pinned one, D33). Default dbProofVerifier. */
  verifier?: ProofVerifier;
  /** Said while the ledger is damaged or cannot be written (db/ledger-fault.ts ledgerTrouble). */
  ledger?: string | null;
  /** Said for as long as Mission Control is off where it was on (mission-mode.ts missionOffText). */
  mission_off?: string | null;
  /** What the Align home knows (ui/workspace.ts workspaceReader); without it no hook, plan or goal is named. */
  workspace?: UiWorkspace | null;
  /** Pre-computed read-only check for local `claude-devtools` installation. */
  claudeDevtoolsInstalled?: boolean;
  /** Optional process environment for read-only `claude-devtools` detection and configured Codex remote endpoints. */
  env?: NodeJS.ProcessEnv;
  /** Optional in-memory Remote Control URL lookup (re-validated via `validateRemoteControlUrl` before exposure). */
  remoteUrlFor?: (missionId: string, launchId?: string | null) => string | null;
}

/** Alias matching the daemon/UI Remote Control interface contract. */
export type BuildUiStateOptions = UiStateInput;

export const UI_STATE_MAX_BYTES = 64 * 1024;
/** How long cachedUiState serves one build. */
export const UI_STATE_CACHE_MS = 250;
export const UI_TITLE_MAX = 80;
export const UI_DETAIL_MAX = 160;
/** The words of a question or an alert: the advice of an alert comes last, so it is not cut to one line. */
export const UI_ASK_MAX = 600;
/** Rows of needs_call in one state; the surfaces show the first ones and offer the rest. */
export const UI_NEEDS_CALL_MAX = 40;
/** Rows a state over UI_STATE_MAX_BYTES keeps before it gives up missions (capUiState), and the page shows at first. */
export const UI_NEEDS_CALL_FIRST = 10;
export const UI_MISSIONS_MAX = 12;
export const UI_RECEIPTS_MAX = 10;
export const UI_PAUSED_SHOWN_MAX = 5;
export const UI_GOALS_MAX = 2;
/** Sessions of one mission whose goal is looked up, newest first. */
const GOAL_SESSIONS_MAX = 4;
/** Harnesses listed per mission, at most. */
export const UI_HARNESSES_MAX = 6;
/** attention lines per mission, at most. */
export const UI_ATTENTION_MAX = 4;
/** The window a mission's verification is read over (its last check and edit). */
export const UI_VERIFY_WINDOW_MS = DAY;
/** Sessions of one mission read for its harness and paused lists (newest first); the counts cover every session. */
const SESSIONS_READ_MAX = 50;
/** The longest text of a held send a state keeps when it is over UI_STATE_MAX_BYTES (capUiState). */
export const UI_SEND_TEXT_SHORT = 1_000;

/** Shown while the person has rules and align-d runs without --guardrails (daemon.ts: enforceGuardrails needs it). */
export const GUARDRAILS_OFF_WARNING =
  "Guardrails are off, so your guardrail rules are not enforced on agents' tool calls. Locks, boundaries and held sends still apply. To turn the rules on, run align supervise stop, then align supervise up --guardrails.";
/** The same for the installed service, whose options were set when it was installed. */
export const GUARDRAILS_OFF_INSTALLED_WARNING =
  "Guardrails are off, so your guardrail rules are not enforced on agents' tool calls. Locks, boundaries and held sends still apply. To turn the rules on, run align supervise uninstall (it keeps your rules and history), then align supervise install --guardrails --start.";

const MISSION_STATUSES = ["active", "waiting_human", "stalled", "paused"] as const;
const LIVE_SESSION_STATUSES = "('active','waiting_for_input','idle')";
const UI_LAUNCHES_PER_MISSION_MAX = 4;
const UI_EVIDENCE_PER_MISSION_MAX = 4;

interface SchemaCaps {
  readonly launches: boolean;
  readonly lanes: boolean;
  readonly meta: boolean;
  readonly uiEvidence: boolean;
  readonly afkSince: boolean;
  readonly afkRemote: boolean;
}

const SCHEMA_CAPS = new WeakMap<Db, SchemaCaps>();

/** Cached schema capability check so `--offline` on older v14 read-only ledgers never crashes on v15 tables/columns. */
function schemaCaps(db: Db): SchemaCaps {
  let caps = SCHEMA_CAPS.get(db);
  if (!caps) {
    let afkSince = false;
    let afkRemote = false;
    if (hasTable(db, "fleet_state")) {
      try {
        const cols = new Set((db.prepare("PRAGMA table_info(fleet_state)").all() as { name: string }[]).map((r) => r.name));
        afkSince = cols.has("afk_since_ts");
        afkRemote = cols.has("afk_remote_mission_id");
      } catch {
        /* older or unreadable schema */
      }
    }
    caps = {
      launches: hasTable(db, "launches"),
      lanes: hasTable(db, "lanes"),
      meta: hasTable(db, "meta"),
      uiEvidence: hasTable(db, "lane_ui_evidence"),
      afkSince,
      afkRemote,
    };
    SCHEMA_CAPS.set(db, caps);
  }
  return caps;
}

function readAfkState(db: Db, now: number): { afk_since_ts: number | null; afk_until_ts: number | null; afk_remote_mission_id: string | null } {
  const caps = schemaCaps(db);
  if (!caps.afkSince) return { afk_since_ts: null, afk_until_ts: null, afk_remote_mission_id: null };
  const sql = caps.afkRemote
    ? "SELECT afk_since_ts, afk_remote_mission_id FROM fleet_state WHERE id = 1"
    : "SELECT afk_since_ts FROM fleet_state WHERE id = 1";
  const r = tolerant(db, () => stmt(db, sql).get() as { afk_since_ts?: number | null; afk_remote_mission_id?: string | null } | undefined, undefined);
  const since = r?.afk_since_ts != null && Number.isFinite(Number(r.afk_since_ts)) ? Number(r.afk_since_ts) : null;
  if (since === null) return { afk_since_ts: null, afk_until_ts: null, afk_remote_mission_id: null };
  let until: number | null = null;
  if (caps.meta) {
    const uRow = tolerant(db, () => stmt(db, "SELECT value FROM meta WHERE key = ?").get("afk_until_ts") as { value?: string } | undefined, undefined);
    const uNum = uRow?.value != null ? Number(uRow.value) : Number.NaN;
    if (Number.isFinite(uNum)) until = uNum;
  }
  if (until !== null && until <= now) {
    return { afk_since_ts: null, afk_until_ts: null, afk_remote_mission_id: null };
  }
  const remote = typeof r?.afk_remote_mission_id === "string" && r.afk_remote_mission_id.trim() ? r.afk_remote_mission_id.trim() : null;
  return { afk_since_ts: since, afk_until_ts: until, afk_remote_mission_id: remote };
}

function buildAfkDelta(db: Db, c: Clean, since: number, now: number): UiAfkDelta | null {
  const d = tolerant(db, () => computeAfkDelta(db, since, now, c.home ?? ""), null);
  if (!d) return null;
  const verified_lanes = d.verified_lanes.length;
  const ui_screenshots = d.ui_evidence_lanes.length;
  const held_actions = d.held_outbound_actions.length;
  const attention_sessions = d.attention_sessions.length;
  const spend_usd = usd(Math.max(0, d.spend.total_micros));
  const unpriced_requests = d.spend.unpriced_count;
  const parts = [
    `${verified_lanes} ready to land`,
    `${ui_screenshots} UI ${ui_screenshots === 1 ? "screenshot" : "screenshots"}`,
    `${held_actions} held ${held_actions === 1 ? "send" : "sends"}`,
    `${attention_sessions} needing attention`,
    `USD ${spend_usd.toFixed(2)} spend${unpriced_requests > 0 ? ` (+${unpriced_requests} unpriced)` : ""}`,
  ];
  return {
    verified_lanes,
    ui_screenshots,
    held_actions,
    attention_sessions,
    spend_usd,
    unpriced_requests,
    summary: line(c, `Since AFK: ${parts.join(", ")}.`, UI_DETAIL_MAX),
  };
}

function safeRemoteUrl(raw: unknown, harness?: string | null, env?: NodeJS.ProcessEnv): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const v = validateRemoteControlUrl(raw, { ...(harness ? { harness } : {}), ...(env ? { env } : {}) });
  return v.ok ? v.url : null;
}

const VALID_EXEC_MODES: ReadonlySet<string> = new Set(["interactive", "bg", "tmux", "remote", "headless"]);

function missionLaunches(
  db: Db,
  c: Clean,
  mission_id: string,
  remoteUrlFor?: (missionId: string, launchId?: string | null) => string | null,
  env?: NodeJS.ProcessEnv,
): UiMissionLaunch[] {
  if (!schemaCaps(db).launches) return [];
  const rows = tolerant(
    db,
    () =>
      stmt(
        db,
        `SELECT launch_id, lane_id, harness, recipe, exec_mode, bg_handle, created_at, ended_at
           FROM launches WHERE mission_id = ?
           ORDER BY (ended_at IS NOT NULL) ASC, created_at DESC, launch_id DESC
           LIMIT ${UI_LAUNCHES_PER_MISSION_MAX}`,
      ).all(mission_id) as {
        launch_id: string;
        lane_id: string | null;
        harness: string;
        recipe: string | null;
        exec_mode: string;
        bg_handle: string | null;
        created_at: number;
        ended_at: number | null;
      }[],
    [],
  );
  const out: UiMissionLaunch[] = [];
  for (const r of rows) {
    const launch_id = line(c, r.launch_id, 40);
    if (!launch_id) continue;
    const exec_mode = VALID_EXEC_MODES.has(r.exec_mode) ? (r.exec_mode as UiMissionLaunch["exec_mode"]) : "interactive";
    const active = r.ended_at == null;
    const bg_handle = r.bg_handle ? orNull(line(c, r.bg_handle, 80)) : null;
    const attachable = active && (exec_mode === "bg" || exec_mode === "tmux" || bg_handle !== null);
    const remote_url = active && remoteUrlFor
      ? safeRemoteUrl(tolerant(null, () => remoteUrlFor(mission_id, launch_id), null), r.harness, env)
      : null;
    out.push({
      launch_id,
      lane_id: r.lane_id ? orNull(line(c, r.lane_id, 64)) : null,
      harness: line(c, r.harness, 40),
      label: line(c, harnessLabel(r.harness), 40),
      recipe: r.recipe ? orNull(line(c, r.recipe, 40)) : null,
      exec_mode,
      bg_handle,
      active,
      created_at: Number(r.created_at) || 0,
      attach_command: attachable ? commandText(["attach", launch_id]) : null,
      ...(remote_url ? { remote_url } : {}),
    });
  }
  return out;
}

function laneDiffStat(db: Db, c: Clean, laneId: string): { lane_name: string; diff_stat: string | null } {
  const lane_name = laneId.replace(/^ln_/, "").split(".")[0] || laneId;
  if (!schemaCaps(db).lanes) return { lane_name, diff_stat: null };
  const lane = tolerant(
    db,
    () =>
      stmt(db, "SELECT worktree_path, git_branch, base_branch, created_at FROM lanes WHERE lane_id = ?").get(laneId) as
        | { worktree_path: string; git_branch: string; base_branch: string; created_at: number }
        | undefined,
    undefined,
  );
  if (!lane) return { lane_name, diff_stat: null };
  const ws = tolerant(db, () => knownWorkstreamId(db, lane.worktree_path, lane.git_branch), null);
  if (!ws) return { lane_name, diff_stat: null };
  const since = Number.isFinite(Number(lane.created_at)) ? Number(lane.created_at) : 0;
  // Indexed by ev_ws_kind_ts (workstream_id, kind, ts): read-only ledger stat, never runs git hooks.
  const stats = tolerant(
    db,
    () =>
      stmt(
        db,
        "SELECT COUNT(DISTINCT target) AS files, COUNT(*) AS edits FROM exec_events WHERE workstream_id = ? AND kind = 'file_edit' AND ts >= ? AND status IN ('ok','unconfirmed')",
      ).get(ws, since) as { files: number | null; edits: number | null } | undefined,
    undefined,
  );
  const files = Number(stats?.files) || 0;
  const edits = Number(stats?.edits) || 0;
  const branch = line(c, lane.git_branch, 60);
  const base = line(c, lane.base_branch, 60);
  const branchPart = branch && base ? ` on ${branch} vs ${base}` : branch ? ` on ${branch}` : "";
  if (files > 0) {
    const fLabel = `${files} ${files === 1 ? "file" : "files"} changed`;
    const eLabel = edits > files ? ` (${edits} edits)` : "";
    return { lane_name, diff_stat: orNull(line(c, `${fLabel}${eLabel}${branchPart}`, UI_DETAIL_MAX)) };
  }
  if (branchPart) {
    return { lane_name, diff_stat: orNull(line(c, `0 files changed${branchPart}`, UI_DETAIL_MAX)) };
  }
  return { lane_name, diff_stat: null };
}

function missionUiEvidence(db: Db, c: Clean, mission_id: string): UiMissionEvidence[] {
  if (!schemaCaps(db).uiEvidence) return [];
  const rows = tolerant(db, () => listMissionUiEvidence(db, mission_id, UI_EVIDENCE_PER_MISSION_MAX), []);
  const out: UiMissionEvidence[] = [];
  for (const r of rows) {
    if (!isSafeLaneId(r.lane_id)) continue;
    const stale = r.stale === 1 || tolerant(db, () => hasCodeEditAfterEvidence(db, r), false);
    const hasScreenshot = typeof r.screenshot_path === "string" && r.screenshot_path.length > 0;
    const summary = line(c, formatUiEvidenceSummary({ ...r, stale: stale ? 1 : 0 }), UI_DETAIL_MAX);
    const { lane_name, diff_stat } = laneDiffStat(db, c, r.lane_id);
    out.push({
      lane_id: r.lane_id,
      lane_name,
      route: r.route ? orNull(line(c, r.route, 120)) : null,
      console_errors: r.console_errors,
      network_5xx: r.network_5xx,
      observed_at: r.observed_at,
      stale,
      screenshot_url: hasScreenshot ? `/ui/evidence/${r.lane_id}` : null,
      summary,
      ...(diff_stat ? { diff_stat } : {}),
    });
  }
  return out;
}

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
 * Who paused a session, from sessions.pause_origin and paused_by (mailbox.ts control()) and the latch reason: "paused
 * for your call" (On a Call), "paused by pause-all", "paused by Align: <breaker>", and for a manual pause "paused by
 * you" (a person: CLI or the phone), the button it came from (fleet.ts UI_PAUSE_REASON: /ui cannot tell the person from
 * a program, ui/routes.ts UI_TIGHTEN_ACTOR, so the record names the place), "paused by an agent" (MCP or an agent's
 * shell) or "paused by Align". A pause with no record of who made it (a ledger from before the columns) says so.
 */
export function pausedByLabel(origin: string | null, by: string | null, latchReason: string | null = null): string {
  if (origin === "on_a_call") return "paused for your call";
  if (origin === "fleet_all") return "paused by pause-all";
  if (origin === "breaker") return `paused by Align: ${breakerName(latchReason)}`;
  if (latchReason !== null && Object.values(UI_PAUSE_REASON).includes(latchReason)) return latchReason;
  if (by === "human_cli" || by === "human_ui" || by === "human_remote") return "paused by you";
  if (by === "agent_mcp" || by === "agent_cli") return "paused by an agent";
  if (by === "auto_policy") return "paused by Align";
  return "paused, by whom is not recorded";
}

/** What ends a pause the mission's Resume leaves alone (mailbox.ts control() refuses it), as the person types it. */
function resumeCommand(origin: string | null, session_id: string): string | null {
  if (origin === "on_a_call") return commandText(["fleet", "call", "off"]);
  if (origin === "fleet_all") return commandText(["fleet", "resume-all"]);
  if (origin === "breaker") return commandText(["supervise", "control", JSON.stringify({ session_id, action: "resume", reason: "go on past the budget" })]);
  return null;
}

// ---- Needs your call ------------------------------------------------------------------------------------------------

/** The longest recipient or subject shown: more than actions.ts stores, so nothing is cut here. */
const SEND_TO_MAX = 320;
const ACTION_URL = /^https:\/\/[^\s"'<>\\^`{|}]+$/;

function missionTitleOf(db: Db, c: Clean, cache: Map<string, string | null>, id: string | null): string | null {
  if (!id) return null;
  if (cache.has(id)) return cache.get(id) ?? null;
  const r = tolerant(db, () => stmt(db, "SELECT title FROM missions WHERE mission_id = ?").get(id) as { title: string } | undefined, undefined);
  const t = r ? orNull(agentLine(c, r.title, UI_TITLE_MAX)) : null;
  cache.set(id, t);
  return t;
}

function sendActions(row: ActionRow): UiAction[] {
  return [
    { id: "approve", label: "Approve", relaxing: true, command: ownCommand("approve-action", row.action_id).command },
    { id: "deny", label: "Deny", relaxing: false, command: commandText(["deny-action", row.action_id]) },
  ];
}

/** A held send's title and the line both surfaces list, and all of what the person approves. */
function sendTexts(c: Clean, row: ActionRow): { title: string; detail: string | null; send: UiSend } {
  const card = approvalCard(row, "", []);
  const local = card.summary.startsWith("Held: ");
  const to = line(c, row.recipient_or_target, SEND_TO_MAX) || "not given";
  const subject = orNull(line(c, row.subject_or_summary, SEND_TO_MAX));
  const screen = sendScreenOf(row);
  const text = (screen ?? row.preview ?? "").split("\n").map((l) => homeRelative(stripControls(l), c.home, c.platform)).join("\n").trim();
  return {
    title: line(c, local ? card.title : `Approval needed: ${sendLabel(row)}`, UI_TITLE_MAX) || "Approval needed",
    detail: orNull(line(c, [`${local ? "Where" : "To"}: ${to}`, ...(subject ? [`${local ? "What" : "Subject"}: ${subject}`] : [])].join(". "), UI_DETAIL_MAX)),
    send: { to, subject, text: orNull(text), note: screen === null && text.endsWith("...") ? "Align keeps only the first 300 characters of this text." : null, ...(local ? { local: true as const } : {}) },
  };
}

/** What held a send, as the words after "Held by": the row's reason starts with them (mission-guard.ts, boundaries.ts). */
function heldBy(c: Clean, reason: string | null): string | null {
  if (!reason) return null;
  return orNull(line(c, reason.replace(/_/g, " ").replace(/^held by /i, ""), UI_DETAIL_MAX));
}

const QUESTION_TITLES: Readonly<Record<string, string>> = Object.freeze({
  decision_fork: "A decision",
  permission_block: "A permission request",
});

const DISMISS: UiAction = { id: "dismiss", label: "Dismiss", relaxing: false, command: null };

/** The list of what waits for the person (engine/needs-you.ts), as rows both surfaces draw. */
function needsCall(db: Db, c: Clean, waiting: NeedsYou, titles: Map<string, string | null>): { rows: UiNeedsCall[]; more: number } {
  const notes = (mission: string | null): UiAction[] => (mission ? [{ id: "handoff", label: "Mission notes", relaxing: false, command: null }] : []);
  const question = (q: WaitingQuestion, quiet: boolean): UiNeedsCall => {
    const base = { kind: "question" as const, id: q.id, mission_id: q.mission_id, mission_title: missionTitleOf(db, c, titles, q.mission_id), boundary: null, at: q.at, expires_at: null };
    const stopped = q.kind === "failover" && q.mission_id ? getFailover(db, q.id) : null;
    if (stopped) {
      const card = failoverCard(stopped, null, null);
      return {
        ...base, title: line(c, card.title, UI_TITLE_MAX), detail: orNull(agentLine(c, card.body.split("\n")[0], UI_ASK_MAX)),
        actions: [{ id: "failover", label: "Choose where it goes on", relaxing: false, command: commandText(["mission", "failover", q.mission_id!]) }, ...notes(q.mission_id)],
      };
    }
    return {
      ...base, title: line(c, `${QUESTION_TITLES[q.kind] ?? "A question"} from ${harnessLabel(q.harness)}`, UI_TITLE_MAX),
      detail: orNull(agentLine(c, q.call ? `It waits to run ${q.call}` : q.text, UI_ASK_MAX)),
      ...(quiet ? { quiet: true as const } : {}),
      actions: [...notes(q.mission_id), ...(quiet ? [DISMISS] : [])],
    };
  };
  const rows: (() => UiNeedsCall | null)[] = [
    ...waiting.questions.map((q) => () => question(q, false)),
    ...waiting.sends.map((w) => () => {
      const row = getAction(db, w.action_id);
      if (!row) return null;
      const t = sendTexts(c, row);
      return {
        kind: "send_approval" as const, id: row.action_id, mission_id: row.mission_id, mission_title: missionTitleOf(db, c, titles, row.mission_id),
        title: t.title, detail: t.detail, boundary: heldBy(c, row.blocked_reason), send: t.send, at: row.ts, expires_at: row.ts + PENDING_TTL_MS,
        ...(w.earlier ? { folded: w.earlier } : {}), actions: sendActions(row),
      };
    }),
    ...waiting.alerts.map((a) => () => ({
      kind: "alert" as const, id: a.notif_id, mission_id: a.mission_id, mission_title: missionTitleOf(db, c, titles, a.mission_id),
      title: agentLine(c, a.title, UI_TITLE_MAX) || "Alert", detail: orNull(agentLine(c, a.body, UI_ASK_MAX)), boundary: null, at: a.at, expires_at: null,
      ...(a.others ? { folded: a.others } : {}), actions: [...notes(a.mission_id), DISMISS],
    })),
    ...waiting.quiet.map((q) => () => question(q, true)),
  ];
  const shown = rows.slice(0, UI_NEEDS_CALL_MAX).map((r) => tolerant(db, r, null)).filter((r) => r !== null);
  return { rows: shown, more: Math.max(0, rows.length - UI_NEEDS_CALL_MAX) };
}

// ---- Missions -------------------------------------------------------------------------------------------------------

interface MissionDbRow { mission_id: string; title: string; repo_root: string | null; git_branch: string | null; status: string; pr_number: number | null; updated_at: number }
interface SessionDbRow {
  session_id: string; harness: string; capture_tier: string; model: string | null; status: string; pause_origin: string | null; paused_by: string | null;
  last_active_at: number; session_goal: string | null;
}

const CI_WORDS: Readonly<Record<string, "passing" | "failing" | "running">> = Object.freeze({
  passing: "passing", failing: "failing", pending: "running",
});

/** Missions where something is wrong now: a live loop, the last check of the day failed, or a pull request's checks fail. */
function troubled(db: Db, now: number, open: readonly MissionDbRow[]): Set<string> {
  const out = new Set<string>();
  const loops = tolerant(db, () => stmt(db,
    `SELECT DISTINCT s.mission_id FROM exec_spans x JOIN sessions s ON s.session_id = x.session_id
      WHERE x.is_waste = 1 AND x.is_open = 1 AND x.ended_at >= ? AND s.mission_id IS NOT NULL`,
  ).all(now - STUCK_WINDOW_MS) as { mission_id: string }[], []);
  for (const l of loops) out.add(l.mission_id);
  // The newest finished check of each workstream a mission worked in, one index seek each (ev_ws_verify).
  const checks = tolerant(db, () => stmt(db,
    `SELECT w.mission_id, (SELECT e.ts || ' ' || e.status FROM exec_events e
        WHERE e.workstream_id = w.workstream_id AND e.is_verify = 1 AND e.status IN ('ok','error') AND e.ts >= ?
          AND e.session_id IN (SELECT session_id FROM sessions WHERE mission_id = w.mission_id) ORDER BY e.ts DESC, e.event_id DESC LIMIT 1) AS last
       FROM (SELECT DISTINCT mission_id, workstream_id FROM sessions WHERE mission_id IS NOT NULL AND last_active_at >= ?) w`,
  ).all(now - UI_VERIFY_WINDOW_MS, now - UI_VERIFY_WINDOW_MS) as { mission_id: string; last: string | null }[], []);
  const newest = new Map<string, { at: number; failed: boolean }>();
  for (const c of checks) {
    const m = /^(\d+) (ok|error)$/.exec(c.last ?? "");
    if (m && Number(m[1]) > (newest.get(c.mission_id)?.at ?? -1)) newest.set(c.mission_id, { at: Number(m[1]), failed: m[2] === "error" });
  }
  for (const [id, c] of newest) if (c.failed) out.add(id);
  const failing = new Set(tolerant(db, () => stmt(db, "SELECT DISTINCT mission_id FROM watches WHERE kind = 'github_pr' AND last_state_hash LIKE 'fail:%' AND mission_id IS NOT NULL")
    .all() as { mission_id: string }[], []).map((w) => w.mission_id));
  for (const m of open) if (failing.has(m.mission_id) && missionPr(db, m)?.ci === "failing") out.add(m.mission_id);
  return out;
}

/** The open missions to show, in the order of UiStateV1.missions, and how many there are. `waits`: missions with something on the person's list. */
function missionRows(db: Db, now: number, waits: ReadonlyMap<string, unknown>): { rows: MissionDbRow[]; total: number } {
  const open = stmt(db,
    `SELECT mission_id, title, repo_root, git_branch, status, pr_number, updated_at FROM missions WHERE status IN (${MISSION_STATUSES.map(() => "?").join(", ")})`,
  ).all(...MISSION_STATUSES) as unknown as MissionDbRow[];
  const active = new Map(tolerant(db, () => stmt(db, "SELECT mission_id, MAX(last_active_at) AS at FROM sessions WHERE mission_id IS NOT NULL GROUP BY mission_id")
    .all() as { mission_id: string; at: number }[], []).map((r) => [r.mission_id, Number(r.at)]));
  const wrong = troubled(db, now, open);
  const rank = (m: MissionDbRow): number => (waits.has(m.mission_id) || m.status === "waiting_human" ? 0 : wrong.has(m.mission_id) || m.status === "stalled" ? 1 : 2);
  const at = (m: MissionDbRow): number => active.get(m.mission_id) ?? Number(m.updated_at);
  const rows = open.map((m) => ({ m, rank: rank(m), at: at(m) }))
    .sort((a, b) => a.rank - b.rank || b.at - a.at || (a.m.mission_id < b.m.mission_id ? -1 : 1));
  return { rows: rows.slice(0, UI_MISSIONS_MAX).map((r) => r.m), total: open.length };
}

function missionPr(db: Db, m: MissionDbRow): UiMission["pr"] {
  let pr = typeof m.pr_number === "number" && Number.isSafeInteger(m.pr_number) && m.pr_number > 0 ? m.pr_number : null;
  if (pr === null) {
    const s = tolerant(db, () => stmt(db, "SELECT pr_number FROM sessions WHERE mission_id = ? AND pr_number IS NOT NULL ORDER BY last_active_at DESC, session_id LIMIT 1")
      .get(m.mission_id) as { pr_number: number } | undefined, undefined);
    const n = Number(s?.pr_number);
    pr = Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  if (pr === null) return null;
  const ci = tolerant(db, () => prCiFor(db, m.mission_id, pr), null);
  return { number: pr, ci: ci !== null && Object.hasOwn(CI_WORDS, ci) ? CI_WORDS[ci] : "unknown" };
}

/** What of a mission is on the person's list, and since when. */
interface Waits { readonly what: "question" | "failover" | "send"; readonly at: number }

/** The word for a mission, from the function the brief and `align mission` use; one without a session of the last day is stopped. */
function missionNow(db: Db, mission_id: string, newest: SessionDbRow | undefined, goOn: ReadonlySet<string>, waits: readonly Waits[], now: number): UiMissionNow {
  const asked = waits.filter((w) => w.what !== "failover").map((w) => w.at);
  const a = tolerant(db, () => activityFor(db, { sql: "mission_id = ?", args: [mission_id] }, now, { waits: asked.length ? Math.min(...asked) : null, goOn }), null);
  if (!a) return { word: "stopped", at: newest ? Number(newest.last_active_at) : null };
  return a.state === "limited" ? { word: "limit", at: a.until } : { word: a.state, at: a.since };
}

/** What a pause cannot do in a mission: Align's hooks do not run in `n` of its `of` live sessions. */
function logOnlyText(n: number, of: number): string | null {
  if (!n) return null;
  const who = n < of ? `${n} of its ${of} sessions` : n === 1 ? "its session" : `its ${n} sessions`;
  return `Align's hooks do not run in ${who}, so Align only reads ${n === 1 ? "its log and cannot pause it" : "their logs and cannot pause them"}. The hooks run in a session started after \`align install\`; Codex asks you to trust them first.`;
}

/** The goals the newest sessions of a mission are shared toward, one for each goal and version they have. */
function missionGoals(c: Clean, workspace: UiWorkspace | null | undefined, sessions: readonly SessionDbRow[], now: number): UiGoal[] {
  if (!workspace) return [];
  const goals = new Map<string, SessionGoal>();
  for (const s of sessions.filter((x) => x.status !== "ended").slice(0, GOAL_SESSIONS_MAX)) {
    const g = tolerant(null, () => workspace.goalOf(s.harness, s.session_id, now), null);
    if (g && !goals.has(`${g.id} ${g.version}`)) goals.set(`${g.id} ${g.version}`, g);
  }
  return [...goals.values()].slice(0, UI_GOALS_MAX)
    .map((g) => ({ title: line(c, g.title, UI_TITLE_MAX), version: g.version, newer: g.version === g.current ? null : g.current, url: g.url }));
}

function buildMission(
  db: Db,
  c: Clean,
  verifier: ProofVerifier,
  m: MissionDbRow,
  now: number,
  dayStart: number,
  waits: readonly Waits[],
  workspace: UiWorkspace | null | undefined,
  remoteUrlFor?: (missionId: string, launchId?: string | null) => string | null,
  env?: NodeJS.ProcessEnv,
): UiMission {
  const id = m.mission_id;
  const sessions = tolerant(db, () => stmt(db,
    `SELECT session_id, harness, capture_tier, model, status, pause_origin, paused_by, last_active_at, session_goal
       FROM sessions WHERE mission_id = ? ORDER BY last_active_at DESC, session_id LIMIT ${SESSIONS_READ_MAX}`,
  ).all(id) as unknown as SessionDbRow[], []);
  const counts = tolerant(db, () => stmt(db,
    `SELECT SUM(status = 'paused') AS paused, SUM(status IN ${LIVE_SESSION_STATUSES} AND last_active_at >= ?) AS live FROM sessions WHERE mission_id = ?`,
  ).get(now - MISSION_LIVE_WINDOW_MS, id) as { paused: number | null; live: number | null }, { paused: 0, live: 0 });
  const liveSince = now - MISSION_LIVE_WINDOW_MS;
  // A pause does not stop these: each counts as what it does, whatever its row says of a pause.
  const logOnly = new Set(sessions.filter((s) => s.status !== "ended" && !tolerant(null, () => pauseStops(workspace, s), true)).map((s) => s.session_id));
  const isLive = (s: SessionDbRow): boolean => s.status !== "ended" && (s.status !== "paused" || logOnly.has(s.session_id)) && Number(s.last_active_at) >= liveSince;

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
  let resumable = false;
  for (const s of sessions) {
    if (s.status !== "paused") continue;
    const latch = tolerant(db, () => stmt(db, "SELECT reason, updated_at FROM latches WHERE session_id = ?").get(s.session_id) as { reason: string | null; updated_at: number } | undefined, undefined);
    const at = Number(latch?.updated_at ?? s.last_active_at);
    const resume = resumeCommand(s.pause_origin, s.session_id);
    resumable ||= resume === null;
    if (paused.length >= UI_PAUSED_SHOWN_MAX) continue;
    paused.push({
      session: line(c, s.session_id, UI_TITLE_MAX), harness: line(c, harnessLabel(s.harness), 40), paused_by_label: pausedByLabel(s.pause_origin, s.paused_by, latch?.reason ?? null), at,
      ...(logOnly.has(s.session_id) ? { resume: null, note: "Align only reads its log, so the pause does not stop it" } : { resume }),
    });
  }

  const win = { label: "24h", from: now - UI_VERIFY_WINDOW_MS, to: now + 1 };
  const where = missionWhere(id);
  const v = tolerant(db, () => verificationFor(db, where, win, now), null);
  const spans = tolerant(db, () => stmt(db, `SELECT SUM(commands_run) AS c, SUM(commands_failed) AS f FROM exec_spans WHERE ${where.sql} AND ended_at >= ? AND started_at < ?`)
    .get(...where.args, win.from, win.to) as { c: number | null; f: number | null }, { c: null, f: null });
  const ran = Number(spans.c) || 0;
  const failed = Number(spans.f) || 0;
  const verification: UiMission["verification"] = {
    state: v?.state ?? "idle",
    check: v?.last_check ? orNull(line(c, v.last_check.command ?? "", 60)) ?? "a check" : null,
    at: v?.last_check?.at ?? null,
    ...(v?.last_check ? { passed: v.last_check.status === "ok" } : {}),
    ...(v?.state === "stuck_loop" ? { loop: agentLine(c, m.repo_root ? String(v.loop_reason ?? "").replaceAll(`${m.repo_root}${c.platform === "win32" ? "\\" : "/"}`, "") : v.loop_reason, UI_DETAIL_MAX) || "the same step" } : {}),
    tally: ran > 0 ? `${ran} ${ran === 1 ? "command" : "commands"} run${failed ? `, ${failed} failed` : ""}` : null,
    ...(v?.open_check ? { no_result: orNull(line(c, v.open_check.command ?? "", 60)) ?? "a check", ...(v.open_check.why !== "no_result" ? { no_result_why: v.open_check.why } : {}) } : {}),
    ...(v?.beside.length ? { beside: line(c, besideText(v, () => ""), UI_DETAIL_MAX) } : {}),
    ...(v?.checkouts ? { checkouts: checkoutsText(v.checkouts) } : {}),
  };

  const sp = tolerant(db, () => stmt(db,
    `SELECT COUNT(*) AS n, SUM(CASE WHEN pricing_basis IN ('metered','estimated') THEN COALESCE(cost_micros, 0) ELSE 0 END) AS priced,
            SUM(pricing_basis = 'unpriced') AS unpriced
       FROM spend_events WHERE session_id IN (SELECT session_id FROM sessions WHERE mission_id = ?) AND ts >= ?`,
  ).get(id, dayStart) as { n: number; priced: number | null; unpriced: number | null }, { n: 0, priced: null, unpriced: null });
  const spendRows = Number(sp.n) || 0;

  const st = tolerant(db, () => modeStatus(db, verifier, { session_id: null, mission_id: id, workstream_id: null, repo_root: m.repo_root }, now), null);
  const top = st?.effective[0] ?? null;
  const pass_until = st?.pass_until ?? null;

  const failover = waits.some((w) => w.what === "failover");
  const pr = missionPr(db, m);

  const attention: string[] = [];
  const count = (kind: Waits["what"]): number => waits.filter((w) => w.what === kind).length;
  const pending = count("send");
  const questions = count("question");
  if (questions) attention.push(`${questions} open ${questions === 1 ? "question" : "questions"} from agents`);
  if (pending) attention.push(`${pending} held ${pending === 1 ? "send waits" : "sends wait"} for your approval`);
  if (failover) attention.push("A coding app hit its limit; choose where the work goes on");
  if (pr?.ci === "failing") attention.push(`Checks are failing on pull request #${pr.number}`);
  if (m.status === "stalled") attention.push("No progress lately");

  const marked = sessions.filter((s) => s.status === "paused" && logOnly.has(s.session_id));
  const live = (Number(counts.live) || 0) + marked.filter(isLive).length;
  const unstopped = sessions.filter((s) => isLive(s) && logOnly.has(s.session_id)).length;
  const locks = new Set((st?.effective ?? []).map((r) => r.mode));
  const actions: UiAction[] = [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }];
  if (live > unstopped) actions.push({ id: "pause", label: "Pause mission", relaxing: false, command: null });
  if (resumable) actions.push({ id: "resume", label: "Resume mission", relaxing: false, command: null });
  // A pass changes only what a gated lock asks for (modes.ts checkModes), so without one there is nothing to offer.
  if (pass_until !== null) actions.push({ id: "revoke_pass", label: "End Mission Pass", relaxing: false, command: commandText(["mission", "pass", id, "off"]) });
  else if (locks.has("gated") && !locks.has("design_only") && !locks.has("draft_only")) {
    actions.push({ id: "pass", label: "Mission Pass for 24 hours", relaxing: true, command: ownCommand("mission pass", id, "24h").command });
  }
  // Tightening (pr6.md choice 4): offered until a design-only lock holds here. From a surface it is an agent's lock that
  // ends after the agent time (ui/routes.ts); the command is the person's own, which stays until they end it. A Windows
  // lock needs an end time (D21, locks-cli.ts endTime), so there the command names one, as the /ui mode route's reply does.
  if (!locks.has("design_only")) {
    const ttl = c.platform === "win32" ? ["--ttl", "8h"] : [];
    actions.push({ id: "mode", label: "Lock to design only", relaxing: false, command: commandText(["mode", "design-only", "--scope", "mission", "--target", id, ...ttl]) });
  }
  if (failover) actions.push({ id: "failover", label: "Choose where it goes on", relaxing: false, command: commandText(["mission", "failover", id]) });

  const launches = missionLaunches(db, c, id, remoteUrlFor, env);
  const ui_evidence = missionUiEvidence(db, c, id);
  const directRemote = remoteUrlFor
    ? safeRemoteUrl(tolerant(null, () => remoteUrlFor(id, null), null), null, env)
    : null;
  const remote_url = directRemote ?? launches.find((l) => l.active && l.remote_url)?.remote_url ?? null;
  const latest_session_id = sessions[0] ? orNull(line(c, sessions[0].session_id, 64)) : null;

  return {
    id,
    title: agentLine(c, m.title, UI_TITLE_MAX) || "Untitled mission",
    task: orNull(agentLine(c, sessions.find((s) => s.session_goal)?.session_goal, UI_DETAIL_MAX)),
    goals: missionGoals(c, workspace, sessions, now),
    repo: m.repo_root ? orNull(line(c, m.repo_root, UI_TITLE_MAX)) : null,
    branch: m.git_branch ? orNull(line(c, m.git_branch, UI_TITLE_MAX)) : null,
    status: (MISSION_STATUSES as readonly string[]).includes(m.status) ? (m.status as UiMission["status"]) : "active",
    now: missionNow(db, id, sessions[0], logOnly, waits, now),
    harnesses,
    verification,
    pr,
    spend_today_usd: spendRows > 0 ? usd(Math.max(0, Number(sp.priced) || 0)) : null,
    unpriced_today: (Number(sp.unpriced) || 0) > 0,
    mode: top ? { mode: top.mode, human: top.set_by.startsWith("human_"), expires_at: top.expires_at } : null,
    pass_until,
    live_sessions: live,
    paused_sessions: (Number(counts.paused) || 0) - marked.length,
    paused,
    log_only: logOnlyText(unstopped, live),
    ...(launches.length ? { launches } : {}),
    ...(ui_evidence.length ? { ui_evidence } : {}),
    ...(remote_url ? { remote_url } : {}),
    ...(latest_session_id ? { latest_session_id } : {}),
    attention: attention.slice(0, UI_ATTENTION_MAX),
    actions,
  };
}

// ---- Receipts and resources -----------------------------------------------------------------------------------------

function receipts(db: Db, c: Clean, dayStart: number, titles: Map<string, string | null>): UiReceipt[] {
  // Dated by the result (resultAt): a send held yesterday and sent today is one of today's receipts, and shows the time
  // it was sent. Its row's ts is the hold time, so the read starts RESULT_LOOKBACK_MS before the day.
  const rows = tolerant(db, () => listActions(db, { since: dayStart - RESULT_LOOKBACK_MS, status: ["sent", "drafted", "failed"], limit: LIST_ACTIONS_MAX }), [] as ActionRow[])
    .filter((r) => resultAt(r) >= dayStart)
    .sort((a, b) => resultAt(b) - resultAt(a) || (a.action_id < b.action_id ? 1 : a.action_id > b.action_id ? -1 : 0))
    .slice(0, UI_RECEIPTS_MAX);
  return rows.map((r) => {
    const url = typeof r.receipt_url === "string" && r.receipt_url.length <= 400 && ACTION_URL.test(r.receipt_url) ? r.receipt_url : null;
    return {
      id: r.action_id,
      at: resultAt(r),
      channel: r.channel,
      label: line(c, sendLabel(r), UI_TITLE_MAX),
      status: r.status as UiReceipt["status"],
      target: agentLine(c, maskRecipient(String(r.recipient_or_target ?? "")), UI_TITLE_MAX) || "an unknown recipient",
      url,
      mission_title: missionTitleOf(db, c, titles, r.mission_id),
    };
  });
}

/** Resources from the newest stored snapshot (engine/resources.ts) and today's spend; null when nothing was measured. */
function storedResources(db: Db, now: number, dayStart: number): UiResources | null {
  const snap = tolerant(db, () => latestResourcesSnapshot(db, undefined, now), null);
  const sp = tolerant(db, () => stmt(db,
    `SELECT COUNT(*) AS n, SUM(CASE WHEN pricing_basis IN ('metered','estimated') THEN COALESCE(cost_micros, 0) ELSE 0 END) AS priced FROM spend_events WHERE ts >= ?`,
  ).get(dayStart) as { n: number; priced: number | null }, { n: 0, priced: null });
  const idle = tolerant(db, () => Number((stmt(db, "SELECT COUNT(*) AS n FROM watches WHERE kind = 'cloud_vm_lease' AND status = 'active' AND last_state_hash = 'running'")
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

// ---- The first day --------------------------------------------------------------------------------------------------

const APPS = ["Claude Code", "Codex", "Cursor", "Gemini CLI", "Antigravity", "OpenCode"];

/** What to do next while no session was ever seen: hooks, a first session, and the team's plan. */
function firstSteps(apps: HookedApps | null, plan_url: string | null): UiStep[] {
  if (!apps) return [];
  const missing = hooksMissingText(apps) !== null;
  const steps: UiStep[] = [];
  if (missing) {
    const into = apps.unhooked.length ? listed(apps.unhooked) : `a coding app: ${listed(APPS, "or")}`;
    steps.push({ text: `Install Align's hooks in ${into}. Align uses them to pause an agent, hold a send and give it your team's plan.`, command: commandText(["install"]) });
  }
  const start = missing ? apps.unhooked : apps.hooked;
  steps.push({
    text: `Start ${listed(start, "or") || "your coding app"} in a git repository and give it a task. It shows here a few seconds later.${start.includes("Codex") ? " In Codex, first open /hooks and trust the Align hooks." : ""}`,
    command: null,
  });
  if (!plan_url) steps.push({ text: "To give your agents your team's plan, open the web app and sign this computer in.", command: commandText(["start"]) });
  return steps;
}

// ---- Building -------------------------------------------------------------------------------------------------------

/** The JSON size of a state, in UTF-8 bytes. */
export function uiStateBytes(state: UiStateV1): number {
  return Buffer.byteLength(JSON.stringify(state), "utf8");
}

/**
 * Make the state's JSON fit `maxBytes`: rows of needs_call past the first UI_NEEDS_CALL_FIRST go from the end, then the
 * long texts of held sends are cut (their card names the command that prints all of it), then missions go. What is left
 * out is counted in more_needs_call and more_missions. Changes `state`.
 */
export function capUiState(state: UiStateV1, maxBytes: number = UI_STATE_MAX_BYTES): UiStateV1 {
  while (uiStateBytes(state) > maxBytes) {
    const long = state.needs_call.findLast((n) => (n.send?.text?.length ?? 0) > UI_SEND_TEXT_SHORT);
    if (state.needs_call.length > UI_NEEDS_CALL_FIRST) {
      state.needs_call.pop();
      state.more_needs_call += 1;
    } else if (long?.send) {
      long.send = { ...long.send, text: clipText(long.send.text!, UI_SEND_TEXT_SHORT), note: `This is the start of it. ${commandText(["approve-action", long.id])} prints all of it before it asks you.` };
    } else if (state.missions.length) {
      state.missions.pop();
      state.more_missions += 1;
    } else break;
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
  const fleet = tolerant(db, () => readFleet(db), { on_a_call: false, since: null, paused: [] });
  const afk = readAfkState(db, now);
  const afk_delta = afk.afk_since_ts !== null ? buildAfkDelta(db, c, afk.afk_since_ts, now) : null;
  const claude_devtools_installed =
    input.claudeDevtoolsInstalled !== undefined
      ? input.claudeDevtoolsInstalled === true
      : input.env
        ? detectClaudeDevtools(input.env, input.platform).installed
        : false;
  const waiting = needsYou(db, now);
  const waits = new Map<string, Waits[]>();
  const wait = (id: string | null, w: Waits): void => void (id && waits.set(id, [...(waits.get(id) ?? []), w]));
  for (const q of waiting.questions) wait(q.mission_id, { what: q.kind === "failover" ? "failover" : "question", at: q.at });
  for (const w of waiting.sends) wait(w.mission_id, { what: "send", at: w.at });
  const ms = tolerant(db, () => missionRows(db, now, waits), { rows: [] as MissionDbRow[], total: 0 });
  const missions = ms.rows.map((m) =>
    buildMission(db, c, verifier, m, now, input.dayStart, waits.get(m.mission_id) ?? [], input.workspace, input.remoteUrlFor, input.env),
  );
  for (const m of missions) titles.set(m.id, m.title);
  const calls = needsCall(db, c, waiting, titles);
  const warnings: string[] = [];
  if (input.ledger) warnings.push(input.ledger);
  if (!input.service.guardrails && !input.offline && tolerant(db, () => !!stmt(db, "SELECT 1 FROM guardrails WHERE active = 1 LIMIT 1").get(), false)) {
    warnings.push(input.installed ? GUARDRAILS_OFF_INSTALLED_WARNING : GUARDRAILS_OFF_WARNING);
  }
  if (input.mission_off) warnings.push(input.mission_off);
  const apps = input.workspace ? tolerant(null, () => input.workspace!.apps(), null) : null;
  const plan_url = input.workspace ? tolerant(null, () => input.workspace!.planUrl(), null) : null;
  const seen = tolerant(db, () => !!stmt(db, "SELECT 1 FROM sessions LIMIT 1").get(), true);
  const unhooked = seen && apps ? hooksMissingText(apps) : null;
  if (unhooked) {
    warnings.push(unhooked);
    for (const m of missions) m.log_only = null; // the warning says it of all of them
  }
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
    badge: needsYouCounts(waiting),
    fleet: {
      on_a_call: fleet.on_a_call,
      since: fleet.since,
      paused_by_call: fleet.paused.length,
      ...(afk.afk_since_ts !== null ? { afk_since_ts: afk.afk_since_ts } : {}),
      ...(afk.afk_since_ts !== null && afk.afk_until_ts !== null ? { afk_until_ts: afk.afk_until_ts } : {}),
      ...(afk.afk_since_ts !== null && afk.afk_remote_mission_id !== null ? { afk_remote_mission_id: line(c, afk.afk_remote_mission_id, 40) } : {}),
      ...(afk_delta ? { afk_delta } : {}),
    },
    claude_devtools_installed,
    needs_call: calls.rows,
    more_needs_call: calls.more,
    missions,
    more_missions: Math.max(0, ms.total - missions.length),
    receipts: receipts(db, c, input.dayStart, titles),
    resources: input.gauges ? gaugesOf(input.gauges) : storedResources(db, now, input.dayStart),
    first_steps: seen ? [] : firstSteps(apps, plan_url),
    plan_url,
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
  const key = JSON.stringify([input.home, input.platform, input.version, input.service, input.confirm, input.offline === true, input.dayStart, input.gauges, input.claudeDevtoolsInstalled ?? null]);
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
    const state = buildUiState(db, { ...input, gauges: null, offline: input.offline ?? true });
    if (metDamage(db)) state.warnings.unshift(ledgerFaultText("damaged", file));
    return state;
  } catch (err) {
    if (ledgerFaultOf(err) === "damaged") throw new Error(ledgerFaultText("damaged", file));
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

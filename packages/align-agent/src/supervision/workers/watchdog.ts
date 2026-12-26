// The Mission Control worker of align-d (PLAN PR 5 task 5): the zero-token watchdog pass and the notification drain.
// Nothing here calls a model. A pass reads the ledger, a few local files and processes, and asks GitHub and Google
// Cloud only through the injected ports (the person's own `gh` and `gcloud`); the drain shows queued notifications
// through the injected desktop notifier and writes the status.json badge.
//
// Loops (PLAN B13): startMissionControl registers three timers through the daemon's `every` (unref'd, cleared by the
// daemon): the pass every second, the drain every second, and a look at the remote settings every 30 seconds
// (reloadRemote, timer "remote-config"). Each watch has its own interval (poll_interval_ms: 15 s local, 60 s GitHub,
// 10 minutes for leases), so most passes find nothing due. A tick is skipped while the previous one
// of its kind is still running. Probes of GitHub and Google Cloud, automatic CI fixes and automatic failover decisions
// run in the background, each one through `track` (the daemon's close waits for them), at most PROBES_IN_FLIGHT_MAX
// probes at once. A probe result that arrives after the daemon stopped is dropped. Two things are still written then,
// because the act already happened: the outcome of an automatic failover that was handed over, and the sent or failed
// mark of a banner the notifier was already showing.
//
// One pass, in order (watchdogPass):
//   1. expireWatches.
//   2. A cmd_exit row written straight into the table is failed (CMD_EXIT_UNSUPPORTED).
//   3. Local rows that are due, at most LOCAL_MAX_PER_PASS: pid, file_mtime, file_regex, session_done, session_idle.
//   4. GitHub rows that are due: one probe per watch per 60 s (a pull request probe asks for the pull request and then
//      its checks; the failed log is read only when a fix is about to be sent).
//   5. Automatic CI fixes (inside the GitHub probe that saw the failure).
//   6. Cloud VM and Colab leases that are due.
//   7. Notices: open escalations (cursor in meta), model mismatches of dispatched work, the resource guard.
//   8. Failover: sessions whose provider keeps refusing them (engine/failover.ts has the steps).
//   9. Held sends that wait for approval get a card on the remote transport, when one is set up (scanApprovals).
//
// The remote (PLAN PR 5 task 9): `ports.remote` builds the transports from the settings under <home>/remote (this file
// never reads them itself). reloadRemote swaps them when the settings change and says so on the desktop when the list
// of approvers changed. A queued slack row leaves through the transport: a card is built when it is sent, from the row
// it is about as it is then, with a token made at that moment (remote/tokens.ts); an alert is scrubbed for egress
// first. A button press comes back through remote/decisions.ts handleDecision, which makes every check.
//
// Rules this file keeps:
//   - Rows of `watches` change only through engine/watches.ts (recordCheck, triggerWatch, failWatch, recordHeal),
//     notifications only through engine/notify.ts, failovers only through engine/failover.ts, and mailbox messages
//     only through steer and peerMessage (D13). No await runs inside tx() (D24).
//   - A watched file is read only through openWatchedFile and fileWatchState, never by path, so an agent's row is
//     checked against the file actually opened. A summary or notice never carries text from a watched file.
//   - Text that reaches an agent (the CI fix request) carries the log tail inside untrusted(), with terminal escapes
//     stripped and secrets scrubbed, and names the failing check only as letters, digits, dots and dashes.
//   - A lease alert and its stop command are built only from names, zones and projects that pass GCE_NAME, GCE_ZONE and
//     GCP_PROJECT again here. Nothing from a transcript or a command line is put in a notice.
//   - A message a watch an agent added sends to a session other than the one that added it is agent text: it goes
//     through peerMessage (D36), never as Align's own message.
//   - This worker never calls registerLeases (ingest does) and never starts a program itself: every program runs
//     behind a port.
//
// align-d starts this worker from daemon.ts (startMissionControl) when Mission Control is on.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { stmt, tx, type Db } from "../db/open.ts";
import { getAction, listActions, setApprovalToken } from "../engine/actions.ts";
import { anyVerifier, confirmationCovers, confirmationDecidedAt, newestBoundConfirmationWithPrefix, relaxWhat, type ProofVerifier } from "../engine/confirm.ts";
import { quotaCandidateSessions, quotaOrOverload } from "../engine/detectors.ts";
import { failoverDispatch, peerMessage, type FailoverDispatch, type PushChecks } from "../engine/dispatch.ts";
import {
  AUTO_FAILOVER_UNCONFIRMED_TEXT, autoFailoverConfirmed, autoFailoverDue, decideFailover, failoverNotice, failoverPayloadSha256, firstHealthy, getFailover, ladderFor, openFailover, pickTarget, resetText, setFailoverTarget,
  type FailoverReason, type FailoverRow,
} from "../engine/failover.ts";
import { listLanes } from "../engine/lanes.ts";
import { markLaunchEnded, newLaunchId, updateLaunch } from "../engine/launch.ts";
import { harnessLabel, steer, type MessageRow } from "../engine/mailbox.ts";
import { AUTO_HEAL_MAX_PER_SHA, AUTO_HEAL_MAX_TOTAL, PENDING_TTL_MS, REMOTE_TOKEN_TTL_MS, RESOURCES_INTERVAL_MS, TEMP_BURN_USD_PER_DAY } from "../engine/mc-thresholds.ts";
import { LIVE_STATUSES, MISSION_ID, getMission, missionForSession, missionSessions, normalizeHarness } from "../engine/missions.ts";
import {
  deliverTerminalRows, deliveryContext, enqueueNotification, markFailed, markSent, markSuppressed, nextQueued, notifyPortFor, planDelivery,
  type DeliveryContext, type NotificationRow, type NotifyChannel, type NotifyInput, type NotifyPort, type NotifySeverity, type QueueCursor,
} from "../engine/notify.ts";
import { LEASE_UNKNOWN_START_MS } from "../engine/leases.ts";
import { createFailoverBatonDispatch, type RelayBatonResult } from "../engine/relay.ts";
import {
  CODEX_REMOTE_ENDPOINTS_ENV, validateRemoteControlUrl,
  type RegisterRemoteUrlInput, type RemoteControlEntry,
} from "../engine/remote-control.ts";
import { latestResourcesSnapshot } from "../engine/resources.ts";
import { redactSecrets, stripUnsafeText } from "../engine/text-checks.ts";
import { answerWithin, pushMessage, type WakeDeps } from "../engine/wake.ts";
import {
  CMD_EXIT_UNSUPPORTED, GCE_NAME, GCE_ZONE, GCP_PROJECT, GITHUB_POLL_MS, dueWatches, expireWatches, failWatch, fileWatchState, isGithubRepo, openWatchedFile,
  recordCheck, recordHeal, safeRegex, triggerWatch, watchHealConfirmed,
  type WatchCreator, type WatchRow, type WatchTarget,
} from "../engine/watches.ts";
import { missionEnabled } from "../mission-mode.ts";
import { GCLOUD_NO_ZONE_NOTE, GCLOUD_SIGN_IN_NOTE, GCLOUD_TIMEOUT_NOTE, gcloudPort, type CloudFailure, type CloudPort, type CloudSpec } from "../platform/gcloud.ts";
import { GH_PAGES_MAX, ghPort, type GhFailedCheck, type GhFailure, type GithubPort } from "../platform/gh.ts";
import { win32PathOf } from "../platform/exec.ts";
import { launchBackground, resolveHarness, type SpawnFs } from "../platform/spawn.ts";
import { readSlackConfig, remoteEscalateConfirmed, SLACK_SETUP_COMMAND, SLACK_SETUP_UNCONFIRMED_TEXT } from "../remote/config.ts";
import { handleDecision, type DecisionDeps } from "../remote/decisions.ts";
import {
  alertText, approvalCard, APPROVERS_CHANGED_BODY, APPROVERS_CHANGED_TITLE, cardShowsAll, cardSpecOf, checksOf, failoverRemoteCard, missionPassCard, NOT_WAITING_TEXT,
  relaxActionOf, remoteEscalateActionId, remoteEscalateActionOf, remoteEscalatePayloadSha256, SETUP_UNCONFIRMED_BODY, SETUP_UNCONFIRMED_TITLE, SLACK_WENT_OFF_BODY,
  SLACK_WENT_OFF_TITLE, stuckRemoteCard, TEST_ACTION_ID, testCard,
} from "../remote/remote-text.ts";
import { realSlackDeps, slackFactory } from "../remote/slack.ts";
import { bindMessage, mintToken, newTokenKey, remoteVerifier, retireToken, tokenHash, type RemoteTokenRow, type TokenKey } from "../remote/tokens.ts";
import type {
  RemoteActionCard, RemoteButton, RemoteConfigSummary, RemoteDecisionEvent, RemoteKind, RemoteStatus, RemoteTransportFactory, RemoteTransportWithStatus,
} from "../remote/transport.ts";
import { scrubText } from "../scrub.ts";
import { DAY, HOUR, MIN } from "../time.ts";
import { untrusted } from "../untrusted.ts";

// ---- Contracts ------------------------------------------------------------------------------------------------------

/** Read/write view of align-d's in-memory Remote Control URL registry. */
export interface RemoteUrlLookup {
  lookup(missionId: string, launchId?: string | null, now?: number): string | null;
  register?(input: RegisterRemoteUrlInput, now?: number): RemoteControlEntry;
  revokeMission?(missionId: string): number;
}

/** What align-d hands the worker. The timers and the in-flight list belong to the daemon. */
export interface MissionControlCtx {
  db: Db;
  /** The supervision home: status.json is written here and the mission switch is read from here. */
  home: string;
  /** Active push (align-d started with --wake), or null. An automatic CI fix reaches an idle session only through it. */
  wake: WakeDeps | null;
  /**
   * Whether a message Align queues for a busy session reaches it at that session's next hook. align-d passes true when
   * hooks deliver the mailbox themselves (no private socket) or when --steering is on.
   */
  steering: boolean;
  /**
   * The daemon's proof verifier, by reference. A remote decision is recorded and applied with it. When `key` is given
   * it already accepts that key's remote proofs; otherwise the worker joins it with its own key's verifier.
   */
  verifier: { current: ProofVerifier | null };
  /**
   * The key of this process's remote tokens and proofs. align-d makes it (remote/tokens.ts newTokenKey) so that its own
   * verifier accepts the proofs. Left out: the worker makes one when it first needs it.
   */
  key?: TokenKey;
  /** daemon.ts `every`: a repeating timer whose function runs inside try and catch. */
  every: (ms: number, fn: () => void, name: string) => void;
  /** daemon.ts `track`: close() waits for every tracked promise. */
  track: <T>(p: Promise<T>) => Promise<T>;
  isStopped: () => boolean;
  /** The clock the scheduler reads (default Date.now). watchdogPass and drainNotifications take their time as an argument. */
  now?: () => number;
  /**
   * The checks align-d's own /wake route makes before a push (daemon.ts wakeBlock as `gate`, the hook offer
   * reservations as `delivery`), applied to the push of an automatic CI fix too. Left out: the push runs unchecked.
   */
  push?: PushChecks;
  /** align-d's strictly in-memory Remote Control URL registry, for tap-to-open Slack links and escalation registration. */
  remoteUrls?: RemoteUrlLookup | null;
}

/** Everything the worker reaches outside the ledger. */
export interface MissionControlPorts {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** The desktop notifier; null turns the desktop channel off. */
  notify: NotifyPort | null;
  /** null: GitHub watches report "GitHub checks are off." and nothing is asked. */
  github: GithubPort | null;
  /** null: cloud VM leases report "Cloud checks are off." and nothing is asked. */
  cloud: CloudPort | null;
  /** Hands a mission to another harness (engine/dispatch.ts failoverDispatch); null while active push is off. */
  dispatch: FailoverDispatch | null;
  /**
   * Builds `dispatch` again with align-d's own proof verifier (the pinned one, D33) and the checks of its /wake route.
   * startMissionControl calls it once and uses the result in place of `dispatch`. Left out: `dispatch` is used as given.
   */
  dispatchWith?: (deps: { verifier?: ProofVerifier } & PushChecks) => FailoverDispatch | null;
  /** Whether a harness's program is installed, for the failover ladder; null (or left out) means unknown. */
  installed?: (harness: string) => boolean | null;
  /** `process.kill(pid, 0)`: throws ESRCH for a process that is gone and EPERM for one that is alive. Tests inject it. */
  kill?: (pid: number, signal: 0) => unknown;
  /**
   * Builds the remote transports from the settings under `<home>/remote` (remote/slack.ts slackFactory). Null or left
   * out: there is no remote, and every slack row is suppressed (channel_off).
   */
  remote?: RemoteTransportFactory | null;
  /**
   * Starts a governed Remote Control session when opt-in `allow_remote_escalate` is verified and an allowlisted Slack
   * user presses "Start Remote Control" on a stuck mission card. Never approves outbound sends.
   */
  escalateRemote?: (req: {
    db: Db;
    home: string;
    mission_id: string;
    actor_id: string;
    transport: RemoteKind;
    now: number;
    verifier: ProofVerifier;
    allowedEndpoints?: readonly string[];
  }) => Promise<{
    ok: boolean;
    url?: string | null;
    harness?: string | null;
    launch_id?: string | null;
    note?: string;
  }>;
  /** The random source of remote tokens and of the token key (default node:crypto randomBytes). Tests inject it. */
  randomBytes?: (n: number) => Buffer;
}

/** The remote transports in use, and what they were built from. In memory only. */
export interface RemoteLive {
  /** This process's token key; null until it is first needed. */
  key: TokenKey | null;
  /** The factory's key for the settings in use; null before the first load. */
  mtimeKey: string | null;
  transports: RemoteTransportWithStatus[];
  config: RemoteConfigSummary[];
  /** Settings that are present but were refused, with a fixed sentence each. */
  faults: { kind: RemoteKind; why: string }[];
  /**
   * The hash of who may decide (approversHash) for the settings this process last accepted; null before the first.
   * Compared next to the copy in the ledger's `meta`, which another program can write.
   */
  approvers: string | null;
  /** The verifier decisions use when align-d did not hand over the key, and the daemon verifier it was built around. */
  verifier: ProofVerifier | null;
  verifier_base: ProofVerifier | null;
  /** When the last test card was posted. */
  last_test_at: number | null;
  /** The newer setup approval whose settings file a reload already waited for once (setupBeingSaved); null before one. */
  graced: string | null;
}

/** A watched file's place in the read: which file it was, how far it was matched, and what it looked like then. */
interface FileMemo { dev: number; ino: number; offset: number; size: number; mtimeMs: number }
/** The last automatic fix request of a watch: for which commit, to which session, as which message. */
interface HealMemo { sha: string; session_id: string; message_id: string; at: number }

export type PortHealth = "ok" | "off" | "unknown" | GhFailure | CloudFailure;

/**
 * What the worker remembers between passes. In memory only: after a restart every file is read from its tail again,
 * and the last fix request of a watch is read back from the mailbox (lastHealRequest).
 */
export interface WatchdogState {
  passes: number;
  last_pass_at: number | null;
  /** The longest stretch of synchronous work in any pass or probe result, in milliseconds. */
  max_slice_ms: number;
  last_report: PassReport | null;
  pass_running: boolean;
  drain_running: boolean;
  /** file_regex: per watch, how far its file has been matched. */
  files: Map<string, FileMemo>;
  /** file_regex: a person's compiled pattern, per watch. */
  patterns: Map<string, { src: string; re: RegExp }>;
  /** Checks in a row that could not be trusted (a refused file, a pull request GitHub does not know), per watch. */
  strikes: Map<string, number>;
  /** Watches with a probe in flight. */
  probing: Set<string>;
  /** When each watch's last probe started. */
  probe_started: Map<string, number>;
  /** When each GitHub call (one run of gh) of the last 60 seconds was made, for GITHUB_CALLS_PER_MIN_MAX. */
  github_calls: number[];
  heals: Map<string, HealMemo>;
  /** When the escalation, mismatch, resource, failover and approval-card scans last ran. */
  scans: { escalations: number | null; mismatches: number | null; resources: number | null; failover: number | null; approvals: number | null };
  /** The `at` of the resources snapshot already turned into notices. */
  resources_seen: number | null;
  drain: { passes: number; last_at: number | null; sent: number; failed: number; suppressed: number; held: number };
  /**
   * Where the next drain starts reading the queue: just after the last row the previous drain read, or before the first
   * row it had to leave for a per-pass limit. Null: from the start.
   */
  drain_cursor: QueueCursor | null;
  github: PortHealth;
  cloud: PortHealth;
  /** Steps of a pass that threw (a row, a scan), and when one was last written to stderr. */
  errors: number;
  last_complaint_at: number | null;
  remote: RemoteLive;
}

export function newWatchdogState(): WatchdogState {
  return {
    passes: 0, last_pass_at: null, max_slice_ms: 0, last_report: null, pass_running: false, drain_running: false,
    files: new Map(), patterns: new Map(), strikes: new Map(), probing: new Set(), probe_started: new Map(), github_calls: [], heals: new Map(),
    scans: { escalations: null, mismatches: null, resources: null, failover: null, approvals: null }, resources_seen: null,
    drain: { passes: 0, last_at: null, sent: 0, failed: 0, suppressed: 0, held: 0 }, drain_cursor: null,
    github: "unknown", cloud: "unknown", errors: 0, last_complaint_at: null,
    remote: { key: null, mtimeKey: null, transports: [], config: [], faults: [], approvers: null, verifier: null, verifier_base: null, last_test_at: null, graced: null },
  };
}

/** Counts of one pass. Background work a pass started adds to the same object until it ends. */
export interface PassReport {
  expired: number;
  /** Local rows checked (at most LOCAL_MAX_PER_PASS) and local rows left for the next pass. */
  local_checked: number;
  local_deferred: number;
  triggered: number;
  failed: number;
  probes_started: number;
  probes_applied: number;
  heals_sent: number;
  /** Notices queued by this pass (watch triggers, escalations, mismatches, the resource guard, failover). */
  notices: number;
  failovers: number;
  /** Stretches of synchronous work the pass was cut into. */
  slices: number;
}

/** What /health may show: counts and states, never a path, a name or a token. */
export interface MissionControlHealth {
  watches_active: number;
  last_pass_at: number | null;
  passes: number;
  max_slice_ms: number;
  probes_in_flight: number;
  drain: { passes: number; last_at: number | null; sent: number; failed: number; suppressed: number; held: number };
  desktop: boolean;
  github: PortHealth;
  cloud: PortHealth;
  /** Steps of a pass that threw since the worker started. */
  errors: number;
  /** One entry per remote transport kind that exists (Slack): its state and a fixed sentence, never a token or an id. */
  remote: RemoteStatus[];
}

export interface MissionControl {
  health(): MissionControlHealth;
  /** Post a test card on the remote transport. `ok` is false, with a sentence saying why, when none could be posted. */
  remoteTest(now: number): Promise<{ ok: boolean; result: string }>;
  /**
   * Forgets what the worker remembered and disconnects the remote transports (resolves once they have closed). The
   * timers are the daemon's, and its close waits for work in flight. `last` is a notice sent first, on every channel.
   */
  close(last?: { title: string; body: string }): Promise<void>;
}

// ---- Limits and sentences -------------------------------------------------------------------------------------------

export const WATCHDOG_INTERVAL_MS = 1_000;
export const DRAIN_INTERVAL_MS = 1_000;
/** Local rows checked in one pass, at most. */
export const LOCAL_MAX_PER_PASS = 50;
/** Due rows read in one pass. */
const DUE_FETCH_MAX = 200;
/** GitHub and cloud probes in flight at once, across kinds. */
export const PROBES_IN_FLIGHT_MAX = 2;
/**
 * GitHub calls (runs of gh) in any 60 seconds before a new GitHub probe waits for the next pass. One probe makes 1 to
 * 2 * GH_PAGES_MAX + 2 calls (the pull request, each page of its commit's two check lists, one failed log), and calls
 * are counted as they are made, so a minute holds at most this many plus what the probes in flight still make: about
 * 2,000 an hour at the most against GitHub's 5,000 an hour for a signed-in user, whatever the number of watches.
 */
export const GITHUB_CALLS_PER_MIN_MAX = 30;
/** The pass yields to the event loop once a stretch of local checks has run this long. */
const SLICE_BUDGET_MS = 8;
/** file_regex: the tail of a file that is read, and where a long line is cut. */
export const TAIL_MAX_BYTES = 64 * 1024;
export const LINE_MAX_CHARS = 4 * 1024;
/** Pieces of a cut line overlap by this much, more than the longest literal (200), so a literal is never lost at a cut. */
const LINE_OVERLAP_CHARS = 256;
/** A person's pattern: a line longer than this gets a slice of its own; shorter lines share one for at most this long. */
const REGEX_SHORT_LINE_CHARS = 256;
const REGEX_BATCH_MS = 2;
/** A file an agent's watch may not read, or a pull request GitHub does not know, fails the watch on this many checks in a row. */
const STRIKES_MAX = 2;
/** A session with no activity for this long after its last answer has finished (session_done, tailer-only sessions). */
const SESSION_QUIET_MS = 120_000;
/** A lease alerts once its owner has been idle or done for longer than this. */
export const LEASE_IDLE_MS = 2 * HOUR;
/** A VM created up to this long before the command Align saw started still counts as made by that command (clock skew). */
export const LEASE_SKEW_MS = 5 * MIN;
/** A cloud failure that does not depend on the machine asked about, so the rest of a lease's names are not asked (probeVm). */
const CLOUD_SHARED_FAILURE = (r: { reason: CloudFailure; note: string }): boolean =>
  r.reason === "not_installed" || r.reason === "unsupported" || r.note === GCLOUD_TIMEOUT_NOTE || r.note === GCLOUD_SIGN_IN_NOTE || r.note === GCLOUD_NO_ZONE_NOTE;
/** Lines of failed log asked for, kept, and the size they are cut to. */
const HEAL_LOG_FETCH_LINES = 60;
export const HEAL_TAIL_LINES = 40;
const HEAL_TAIL_MAX_CHARS = 2_000;
/** A notice about one state of one watch is sent once in the watch's life (7 days at most). */
const WATCH_NOTICE_COOLDOWN_MS = 7 * DAY;
/** How often the slower scans run. */
const ESCALATION_SCAN_MS = 5_000;
const MISMATCH_SCAN_MS = 30_000;
const RESOURCE_SCAN_MS = 60_000;
const FAILOVER_SCAN_MS = 5_000;
/** How often held sends are looked at for a remote card, and how often the remote settings are read again. */
const APPROVAL_SCAN_MS = 2_000;
export const REMOTE_RELOAD_MS = 30_000;
/**
 * `align remote slack setup` records the person's new approval in the ledger a moment before it writes the settings
 * file. A reload in between finds the earlier file no longer covered and would take Slack down and say the setup is
 * not confirmed. While the newer approval was signed this recently, the reload waits once for the file instead.
 */
export const REMOTE_SETUP_GRACE_MS = 2 * REMOTE_RELOAD_MS;
/** Held sends looked at in one scan. */
const APPROVAL_SCAN_MAX = 50;
/** A card that could not be posted is queued again after this long, at most this many times in a day. */
const APPROVAL_RETRY_MS = 10 * MIN;
const APPROVAL_RETRIES_MAX = 3;
/** On its first run the escalation scan looks back this far, so a question asked just before the worker started is not lost. */
const ESCALATION_LOOKBACK_MS = 30 * MIN;
/** A cursor scan: rows per page, pages per scan, and how far behind the clock its cursor stays (scanSince). */
const SCAN_ROWS_MAX = 20;
const SCAN_PAGES_MAX = 10;
const SCAN_LAG_MS = 10_000;
/**
 * The drain: rows read per pass (held rows count too; the next pass goes on after them, see drainNotifications), and
 * desktop banners shown per pass (each one runs a program).
 */
const DRAIN_BATCH = 50;
const DRAIN_ROWS_MAX = 200;
const DRAIN_DESKTOP_MAX = 5;
/** Messages posted to a remote transport per pass (Slack allows about one a second in a channel); the rest wait. */
const DRAIN_REMOTE_MAX = 3;

export const ESCALATION_CURSOR_KEY = "watchdog_escalation_cursor";
export const MISMATCH_CURSOR_KEY = "watchdog_mismatch_cursor";

export const GITHUB_OFF_TEXT = "GitHub checks are off.";
export const CLOUD_OFF_TEXT = "Cloud checks are off.";
export const BAD_TARGET_TEXT = "This watch has no target Align can check.";
/** Why an agent's file watch is ended: said without naming the file or where it leads. */
export const FILE_REFUSED_TEXT =
  "Align will not read this file: its path now leads outside the session's repository or into a protected folder, or the file has a second name (a hard link).";
export const FILE_REFUSED_ONCE_TEXT = "Align could not read the file safely. It will look once more.";
export const AGENT_REGEX_TEXT = "Agents can watch a file for literal text only.";
export const UNSAFE_PATTERN_TEXT = "The pattern of this watch is not safe to match.";
export const NO_PUSH_TEXT = "Automatic fixes need active push. Run `align supervise install --wake`.";
export const HEAL_PAUSED_TEXT = "The session that would fix it is paused, so Align sent no fix request.";
export const HEAL_BUSY_TEXT = "The session that would fix it is busy. Align will ask it when its turn ends.";
export const HEAL_PEER_IDLE_TEXT = "Align does not wake an idle session with a request from another agent's watch.";
export const HEAL_NO_SESSION_TEXT = "Align found no live session to ask for a fix.";
export const HEAL_FAILED_TEXT = "Align could not send a fix request.";
export const LEASE_INVALID_TEXT = "This lease does not name a valid machine, zone or project.";
export const LEASE_OLDER_TEXT = "A machine with this name existed before the command Align saw, so Align leaves it alone.";
export const LEASE_UNDATED_TEXT = "Align could not tell when the machine was created, so Align leaves it alone.";
export const LEASE_STOPPED_TEXT = "The machine is stopped or deleted.";
export const COLAB_REMINDER_TEXT = "Align cannot see Colab, so check whether the runtime is still connected.";
export const DISK_LOW_TEXT = "Run align clean --preview to see what can be removed.";
const STATUS_WRITE_FAILED_TEXT = "Align could not write its status file.";
const DESKTOP_FAILED_TEXT = "The desktop notifier failed.";
export const REMOTE_FAILED_TEXT = "Align could not post to Slack.";
export const REMOTE_NOT_SET_UP_TEXT = "Slack is not set up. Run `align remote slack setup`.";
export const REMOTE_NOT_CONNECTED_TEXT = "Align is not connected to Slack yet. Try again in a moment.";
export const REMOTE_TEST_POSTED_TEXT = "A test card was posted to Slack. Press its button on your phone.";
export const APPROVAL_NOTICE_TITLE = "Approval needed";
export const APPROVAL_NOTICE_BODY = "A held send is waiting for your approval.";
/** Under this key in `meta`: a hash of who may decide from a remote transport, as last seen (reloadRemote). */
export const REMOTE_APPROVERS_KEY = "remote_approvers_sha256";

const LOCAL_KINDS: ReadonlySet<string> = new Set(["pid", "file_mtime", "file_regex", "session_done", "session_idle"]);
const BUSY: ReadonlySet<string> = new Set(["active", "waiting_for_input"]);
/** States of a machine that is up and billed: an instance RUNNING, a TPU VM READY. */
const VM_UP: Readonly<Record<CloudSpec["resource"], string>> = { instance: "RUNNING", tpu: "READY" };
/** States of a machine that is down for good until someone starts it again. */
const VM_DOWN: ReadonlySet<string> = new Set(["TERMINATED", "STOPPED", "SUSPENDED"]);
/** The conclusions GitHub gives a finished run. Anything else is shown as "unknown". */
const CONCLUSIONS: ReadonlySet<string> = new Set(["success", "failure", "cancelled", "skipped", "timed_out", "action_required", "neutral", "stale", "startup_failure"]);
/** The conclusions an automatic fix is asked for: the run itself failed (a cancelled run is not a failure to fix). */
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"]);
/**
 * The same for one check of a pull request (GhFailedCheck.conclusion): a check run that failed, or a commit status
 * that reports failure or error. A check that was cancelled or waits for an approval (action_required) is listed in
 * the failure notice and is never sent to a session to fix.
 */
const FIXABLE_CHECKS: ReadonlySet<string> = new Set([...FAILED_CONCLUSIONS, "error"]);
const HARNESS_BIN: Readonly<Record<string, "claude" | "codex">> = { "claude-code": "claude", codex: "codex" };

const byPerson = (c: WatchCreator): boolean => c === "human_cli" || c === "human_ui" || c === "human_remote";
const byAgent = (c: WatchCreator): boolean => c === "agent_mcp" || c === "agent_cli";

// ---- Small helpers --------------------------------------------------------------------------------------------------

/** One pass in progress: what it works with, its counts, and where its current stretch of synchronous work began. */
interface Pass {
  ctx: MissionControlCtx;
  ports: MissionControlPorts;
  state: WatchdogState;
  db: Db;
  now: number;
  report: PassReport;
  slice_start: number;
  /** Hand a background task to the daemon's in-flight list (and to watchdogPass, which waits for it). */
  background: (task: Promise<void>) => void;
}

function endSlice(p: Pass): void {
  const ms = performance.now() - p.slice_start;
  if (ms > p.state.max_slice_ms) p.state.max_slice_ms = ms;
  p.report.slices += 1;
}

/** End the current stretch of synchronous work, let the event loop run (hooks are answered on this thread), start a new one. */
async function breathe(p: Pass): Promise<void> {
  endSlice(p);
  await new Promise<void>((resolve) => setImmediate(resolve));
  p.slice_start = performance.now();
}

/** Run one synchronous piece of a background task and count how long it held the thread. */
function timed<T>(state: WatchdogState, fn: () => T): T {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    if (ms > state.max_slice_ms) state.max_slice_ms = ms;
  }
}

function complain(what: string, err: unknown): void {
  process.stderr.write(`align-d: ${new Date().toISOString()} ${what} failed: ${String((err as Error)?.message ?? err).replace(/\s+/g, " ").slice(0, 200)}\n`);
}

/** Something in a pass threw: count it, and say so on stderr at most once a minute (a pass runs every second). */
function fault(state: WatchdogState, now: number, what: string, err: unknown): void {
  state.errors += 1;
  if (state.last_complaint_at !== null && now >= state.last_complaint_at && now - state.last_complaint_at < MIN) return;
  state.last_complaint_at = now;
  complain(what, err);
}

function targetOf(row: WatchRow): WatchTarget | null {
  try {
    const t = JSON.parse(row.target_json) as unknown;
    return t && typeof t === "object" && !Array.isArray(t) ? (t as WatchTarget) : null;
  } catch {
    return null;
  }
}

/** The channels a row's notices go to: its own list, kept to the three a watch may name. */
function channelsOf(row: WatchRow): NotifyChannel[] {
  try {
    const v = JSON.parse(row.notify_channels_json) as unknown;
    const ok = Array.isArray(v) ? v.filter((c): c is NotifyChannel => c === "desktop" || c === "terminal" || c === "slack") : [];
    if (ok.length) return [...new Set(ok)];
  } catch {
    /* the default below */
  }
  return ["desktop", "terminal"];
}

/** The title of every notice about a watch an agent added: fixed words, so the agent's own label is never Align's headline. */
export const AGENT_WATCH_TITLE = "A watch an agent set";

/**
 * A notice about one state of one watch: source `watch`, the row's channels, dedupe key wt:<id>:<state>. The title is
 * the row's label for a watch a person or Align added. A watch an agent added has a label the agent wrote, so its
 * notices carry the fixed AGENT_WATCH_TITLE and the label goes into the body in quotes, marked as the agent's name
 * for it; they never go to Slack, where the person approves held sends (addWatch refuses the channel, and a row that
 * names it anyway is not sent there).
 */
function watchNotice(row: WatchRow, state: string, severity: NotifySeverity, body: string, cooldown_ms: number = WATCH_NOTICE_COOLDOWN_MS): NotifyInput {
  if (row.created_by === "agent_mcp" || row.created_by === "agent_cli") {
    const local = channelsOf(row).filter((c) => c !== "slack");
    return {
      dedupe_key: `wt:${row.watch_id}:${state}`, source_type: "watch", severity, title: AGENT_WATCH_TITLE,
      body: `The agent named it "${String(row.label || "Watch").replace(/"/g, "'")}". ${body}`,
      mission_id: row.mission_id, channels: local.length ? local : ["desktop", "terminal"], cooldown_ms,
    };
  }
  return {
    dedupe_key: `wt:${row.watch_id}:${state}`, source_type: "watch", severity, title: row.label || "Watch", body,
    mission_id: row.mission_id, channels: channelsOf(row), cooldown_ms,
  };
}

function queue(p: Pass, n: NotifyInput): void {
  if (enqueueNotification(p.db, n, p.now).queued.length) p.report.notices += 1;
}

const statusOf = (db: Db, watch_id: string): string | null =>
  (stmt(db, "SELECT status FROM watches WHERE watch_id = ?").get(watch_id) as { status: string } | undefined)?.status ?? null;
const hashOf = (db: Db, watch_id: string): string | null =>
  (stmt(db, "SELECT last_state_hash FROM watches WHERE watch_id = ?").get(watch_id) as { last_state_hash: string | null } | undefined)?.last_state_hash ?? null;

function forget(state: WatchdogState, watch_id: string): void {
  state.files.delete(watch_id);
  state.patterns.delete(watch_id);
  state.strikes.delete(watch_id);
  state.probe_started.delete(watch_id);
  state.heals.delete(watch_id);
}

/** A check that changed nothing: the state, a one-line summary (never file text), and the time. */
function note(p: Pass, row: WatchRow, state_hash: string, summary: string): void {
  recordCheck(p.db, row.watch_id, { state_hash, summary, now: p.now });
}

/**
 * The watch fired. Terminal: it is done. Not terminal (a pull request whose CI finished, a VM still running): it stays
 * active. One transaction writes the summary, the trigger and the notice, and nothing at all for a row that is no
 * longer active (cancelled while a probe was out).
 */
function fire(p: Pass, row: WatchRow, a: { state: string; reason: string; terminal: boolean; hash?: string; summary?: string; notice: NotifyInput | null }): void {
  tx(p.db, () => {
    if (statusOf(p.db, row.watch_id) !== "active") return;
    recordCheck(p.db, row.watch_id, { state_hash: a.hash ?? a.state, summary: a.summary ?? a.reason, now: p.now });
    triggerWatch(p.db, row.watch_id, a.reason, a.terminal, p.now);
    if (a.notice) queue(p, a.notice);
    p.report.triggered += 1;
  });
  if (a.terminal) forget(p.state, row.watch_id);
}

/** A watch that can never be checked: failed, with one low notice that says why. */
function failRow(p: Pass, row: WatchRow, reason: string): void {
  tx(p.db, () => {
    if (!failWatch(p.db, row.watch_id, reason, p.now)) return;
    queue(p, watchNotice(row, "failed", "low", reason));
    p.report.failed += 1;
  });
  forget(p.state, row.watch_id);
}

/** A sentence about a mission, as engine/failover.ts writes it. */
function missionWords(title: string | null | undefined): string {
  const t = stripUnsafeText(typeof title === "string" ? title : "", false).replace(/\s+/g, " ").trim().slice(0, 80).replace(/[.]+$/, "");
  return t ? `Mission: ${t}.` : "";
}

/** A name from outside (a check, a workflow, a model) as one token: letters, digits, dots, dashes and underscores. */
function token(v: unknown, max: number): string {
  return stripUnsafeText(typeof v === "string" ? v : "", false).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, max);
}

/** A check name as a person reads it in a notice: a few more characters allowed than in a token. */
function shownName(v: unknown): string {
  return stripUnsafeText(typeof v === "string" ? v : "", false).replace(/[^A-Za-z0-9 ._/()#+-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

function listNames(names: string[], max: number): string {
  const shown = names.slice(0, max).join(", ");
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

const shaOf = (v: unknown): string | null => (typeof v === "string" && /^[0-9a-f]{7,64}$/i.test(v) ? v.toLowerCase() : null);

function hoursWords(ms: number): string {
  const h = Math.max(1, Math.floor(ms / HOUR));
  return h === 1 ? "1 hour" : `${h} hours`;
}

// ---- Local watches --------------------------------------------------------------------------------------------------

function checkPid(p: Pass, row: WatchRow, t: WatchTarget): void {
  const pid = t.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return failRow(p, row, BAD_TARGET_TEXT);
  let gone = false;
  try {
    (p.ports.kill ?? process.kill)(pid, 0);
  } catch (err) {
    // ESRCH: no such process. EPERM: it exists and belongs to someone else. Anything else: leave the watch as it is.
    gone = (err as NodeJS.ErrnoException)?.code === "ESRCH";
  }
  if (!gone) return note(p, row, "alive", `Process ${pid} is running.`);
  const reason = `Process ${pid} has exited.`;
  fire(p, row, { state: "exited", reason, terminal: true, notice: watchNotice(row, "exited", "medium", reason) });
}

/** A file an agent's watch may not read. One refusal can be a file caught mid-replace, so the watch ends on the second in a row. */
function refused(p: Pass, row: WatchRow): void {
  const n = (p.state.strikes.get(row.watch_id) ?? 0) + 1;
  if (n >= STRIKES_MAX) return failRow(p, row, FILE_REFUSED_TEXT);
  p.state.strikes.set(row.watch_id, n);
  // The stored state stays as it was: for file_mtime it is the baseline the next reading is compared with.
  note(p, row, row.last_state_hash ?? "", FILE_REFUSED_ONCE_TEXT);
}

function checkMtime(p: Pass, row: WatchRow): void {
  const now = fileWatchState(p.db, row);
  if (now === "refused") return refused(p, row);
  p.state.strikes.delete(row.watch_id);
  const base = row.last_state_hash;
  if (base === null || base === "") return note(p, row, now, "No change yet.");
  if (now === base) return note(p, row, now, "No change yet.");
  const reason = now === "absent" ? "The file was removed."
    : now === "unreadable" ? "The file can no longer be read."
      : base === "absent" ? "The file appeared."
        : "The file changed.";
  fire(p, row, { state: "changed", reason, terminal: true, hash: now, notice: watchNotice(row, "changed", "medium", reason) });
}

/** The bytes of an opened file that were not matched yet, within its last TAIL_MAX_BYTES. */
function readAppended(fd: number, st: fs.Stats, memo: FileMemo | undefined): { buf: Buffer; from: number } {
  const size = st.size;
  const same = memo !== undefined && memo.dev === st.dev && memo.ino === st.ino && memo.offset <= size;
  const from = Math.max(same ? memo.offset : 0, size - TAIL_MAX_BYTES, 0);
  const want = Math.max(0, Math.min(size - from, TAIL_MAX_BYTES));
  const buf = Buffer.allocUnsafe(want);
  let got = 0;
  while (got < want) {
    const n = fs.readSync(fd, buf, got, want - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  return { buf: buf.subarray(0, got), from };
}

/** Lines of a chunk of text, each at most LINE_MAX_CHARS: a longer line is cut into pieces that overlap a little. */
function* linePieces(text: string): Generator<string> {
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) continue;
    if (line.length <= LINE_MAX_CHARS) {
      yield line;
      continue;
    }
    for (let at = 0; at < line.length; at += LINE_MAX_CHARS - LINE_OVERLAP_CHARS) {
      yield line.slice(at, at + LINE_MAX_CHARS);
      if (at + LINE_MAX_CHARS >= line.length) break;
    }
  }
}

/**
 * file_regex: look for the text in what was appended since the last check. The file is read through openWatchedFile
 * only, from its descriptor, and closed before any matching. An agent's literal is matched in one go (a substring
 * search). A person's pattern can be slow on a line built for it (engine/watches.ts safeRegex: about 120 ms on 4 KB),
 * so each line longer than REGEX_SHORT_LINE_CHARS is matched in a slice of its own, shorter lines share a slice for at
 * most REGEX_BATCH_MS, and the event loop runs in between. A pattern is matched against one line (or one piece of a
 * cut line) at a time, so `^` and `$` mean the ends of that piece.
 */
async function checkText(p: Pass, row: WatchRow, t: WatchTarget): Promise<void> {
  const id = row.watch_id;
  const person = byPerson(row.created_by);
  let literal: string | null = null;
  let re: RegExp | null = null;
  if (typeof t.contains === "string" && t.contains) literal = t.contains;
  else if (typeof t.regex === "string" && t.regex) {
    if (!person) return failRow(p, row, AGENT_REGEX_TEXT);
    const kept = p.state.patterns.get(id);
    if (kept && kept.src === t.regex) re = kept.re;
    else {
      try {
        re = safeRegex(t.regex);
      } catch {
        return failRow(p, row, UNSAFE_PATTERN_TEXT);
      }
      p.state.patterns.set(id, { src: t.regex, re });
    }
  } else return failRow(p, row, BAD_TARGET_TEXT);

  const opened = openWatchedFile(p.db, row);
  if (!opened.ok) {
    if (opened.state === "refused") return refused(p, row);
    p.state.strikes.delete(id);
    if (opened.state === "absent") p.state.files.delete(id);
    return note(p, row, opened.state, opened.state === "absent" ? "The file is not there yet." : "The file cannot be read.");
  }
  p.state.strikes.delete(id);
  const st = opened.stat;
  const stamp = `${st.mtimeMs}:${st.size}`;
  const memo = p.state.files.get(id);
  let chunk: { buf: Buffer; from: number };
  try {
    if (memo && memo.dev === st.dev && memo.ino === st.ino && memo.size === st.size && memo.mtimeMs === st.mtimeMs) {
      return note(p, row, stamp, "no match yet");
    }
    chunk = readAppended(opened.fd, st, memo);
  } catch {
    return note(p, row, "unreadable", "The file cannot be read.");
  } finally {
    try {
      fs.closeSync(opened.fd);
    } catch {
      /* already closed */
    }
  }
  // Everything up to the last line break is done after this check. What follows it is an unfinished line: it is
  // matched now and read again next time, when it may have grown.
  const lastBreak = chunk.buf.lastIndexOf(0x0a);
  const next = lastBreak >= 0 ? chunk.from + lastBreak + 1 : chunk.from;
  const text = chunk.buf.toString("utf8");

  let matched = false;
  if (literal !== null) {
    for (const piece of linePieces(text)) {
      if (piece.includes(literal)) {
        matched = true;
        break;
      }
    }
  } else if (re) {
    let batchStart = performance.now();
    let first = true;
    for (const piece of linePieces(text)) {
      if (!first && (piece.length > REGEX_SHORT_LINE_CHARS || performance.now() - batchStart > REGEX_BATCH_MS)) {
        await breathe(p);
        if (p.ctx.isStopped()) return;
        batchStart = performance.now();
      }
      first = false;
      if (re.test(piece)) {
        matched = true;
        break;
      }
    }
  }
  if (matched) {
    const reason = "The text was found in the file.";
    return fire(p, row, { state: "matched", reason, terminal: true, hash: stamp, summary: "matched", notice: watchNotice(row, "matched", "medium", reason) });
  }
  p.state.files.set(id, { dev: st.dev, ino: st.ino, offset: next, size: st.size, mtimeMs: st.mtimeMs });
  note(p, row, stamp, "no match yet");
}

interface SessionTimes {
  status: string; last_active_at: number; idle_since: number | null; last_assistant_at: number | null;
  /** True for a session Align only reads from its transcript (capture tier `watcher`): no hook tells Align its turn ended. */
  transcript_only: boolean;
  /** True while a tool call of the session has started and has not reported a result. */
  in_call: boolean;
}

function sessionTimes(db: Db, session_id: unknown): SessionTimes | null {
  if (typeof session_id !== "string" || !session_id) return null;
  const r = stmt(db,
    `SELECT status, last_active_at, idle_since, last_assistant_at, capture_tier,
            EXISTS (SELECT 1 FROM open_calls o WHERE o.session_id = sessions.session_id) AS in_call
       FROM sessions WHERE session_id = ?`,
  ).get(session_id) as { status: string; last_active_at: number; idle_since: number | null; last_assistant_at: number | null; capture_tier: string; in_call: number } | undefined;
  if (!r) return null;
  return {
    status: String(r.status), last_active_at: Number(r.last_active_at),
    idle_since: r.idle_since == null ? null : Number(r.idle_since), last_assistant_at: r.last_assistant_at == null ? null : Number(r.last_assistant_at),
    transcript_only: r.capture_tier === "watcher", in_call: Number(r.in_call) === 1,
  };
}

/**
 * Whether a session Align only reads from its transcript has finished its turn: it answered after the watch was added,
 * that answer is the newest thing it did, no tool call of it is open, and nothing has happened for two minutes since.
 *
 * Never true for a session with hooks. Its Stop hook marks it idle when the turn ends, and until then a quiet stretch
 * is a long tool call or a permission prompt (no hook fires during either), not the end of the turn. The stored reply
 * time does not say whether the text was a final reply or narration before a tool call, so the two are told apart by
 * what follows: narration is followed by the call's own row (an open call, then a later last_active_at).
 */
function quietAfterReply(s: SessionTimes, row: WatchRow, now: number): boolean {
  if (!s.transcript_only || s.in_call || s.last_assistant_at === null) return false;
  return s.last_assistant_at >= row.created_at && s.last_assistant_at >= s.last_active_at && now - s.last_assistant_at >= SESSION_QUIET_MS;
}

/** align-d's housekeeping (engine/compactor.ts sweep) marks a session idle once it had no event for this long. */
const SWEEP_IDLE_MS = 30 * MIN;

/**
 * Whether the session's row says its turn ended at or after the watch was added. Two writers mark a session idle,
 * and only one of them knows the turn ended:
 * - The Stop hook (engine/ingest.ts markIdle) stamps idle_since at the moment the turn ends, right after it recorded
 *   the stop as the session's newest activity, and clears the session's open calls.
 * - The housekeeping sweep stamps idle_since when a session had no event for 30 minutes, whatever it is doing, and
 *   leaves its open calls alone. For a session with hooks that is a long tool call or a permission prompt (no hook
 *   fires during either), so its stamp, which is always 30 minutes or more after the last activity, is not the end
 *   of a turn. A session Align only reads from its transcript has no Stop hook, so 30 quiet minutes with no call
 *   open is the best sign there is that it stopped.
 * A call that is still open is still running, whoever marked the session idle.
 */
function turnEnded(s: SessionTimes, row: WatchRow): boolean {
  if (s.status !== "idle" && s.status !== "ended") return false;
  const since = s.idle_since ?? s.last_active_at;
  if (since < row.created_at) return false;
  if (s.status === "ended") return true;
  if (s.in_call) return false;
  return s.transcript_only || since - s.last_active_at < SWEEP_IDLE_MS;
}

/**
 * session_done: the session's turn ended at or after the watch was added (turnEnded), or, for a session Align only
 * reads from its transcript, its reply is two minutes old and nothing came after it (quietAfterReply). A session with
 * hooks whose Stop hook never arrives (it was killed, or its hooks were removed) is not reported here; session_idle
 * (`align watch add --session <id> --idle`) reports any session that went quiet.
 */
function checkSessionDone(p: Pass, row: WatchRow, t: WatchTarget): void {
  const s = sessionTimes(p.db, t.session_id);
  if (!s) return failRow(p, row, "The watched session is no longer in the ledger.");
  if (!turnEnded(s, row) && !quietAfterReply(s, row, p.now)) {
    return note(p, row, s.status, BUSY.has(s.status) || s.in_call ? "The session is still working." : "Waiting for the session to finish a turn.");
  }
  const reason = "The session finished its turn.";
  fire(p, row, { state: "done", reason, terminal: true, notice: watchNotice(row, "done", "medium", reason) });
}

/**
 * session_idle: nothing has happened in the session for the watch's minutes (10 when the target names none), whatever
 * its status. A session whose turn just ended is idle and has not been idle for that long yet: the Stop hook is the
 * session's newest activity, so the minutes count from the end of the turn.
 */
function checkSessionIdle(p: Pass, row: WatchRow, t: WatchTarget): void {
  const s = sessionTimes(p.db, t.session_id);
  if (!s) return failRow(p, row, "The watched session is no longer in the ledger.");
  const minutes = typeof t.idle_minutes === "number" && Number.isFinite(t.idle_minutes) && t.idle_minutes > 0 ? t.idle_minutes : 10;
  const stopped = s.status === "idle" || s.status === "ended";
  if (p.now - s.last_active_at < minutes * MIN) return note(p, row, s.status, stopped ? `The session has been idle for less than ${minutes} minutes.` : "The session is still active.");
  const reason = `The session has been ${stopped ? "idle" : "quiet"} for ${minutes} minutes.`;
  fire(p, row, { state: "idle", reason, terminal: true, notice: watchNotice(row, "idle", "medium", reason) });
}

async function checkLocal(p: Pass, row: WatchRow): Promise<void> {
  try {
    const t = targetOf(row);
    if (!t) return failRow(p, row, BAD_TARGET_TEXT);
    switch (row.kind) {
      case "pid": return checkPid(p, row, t);
      case "file_mtime": return checkMtime(p, row);
      case "file_regex": return await checkText(p, row, t);
      case "session_done": return checkSessionDone(p, row, t);
      case "session_idle": return checkSessionIdle(p, row, t);
      default: return;
    }
  } catch (err) {
    // One row that cannot be checked must not stop the pass, and must not be tried again every second.
    fault(p.state, p.now, "watch check", err);
    try {
      note(p, row, row.last_state_hash ?? "", "Align could not check this watch. It will try again.");
    } catch {
      /* the ledger itself failed; the fault above says so */
    }
  }
}

// ---- Probes: shared -------------------------------------------------------------------------------------------------

/**
 * Start a probe in the background unless this watch has one out, started one in the last 60 seconds, or
 * PROBES_IN_FLIGHT_MAX are out already (the row stays due and is looked at again on the next pass).
 */
function launch(p: Pass, row: WatchRow, run: () => Promise<void>): void {
  const id = row.watch_id;
  const { state } = p;
  if (state.probing.has(id)) return;
  const last = state.probe_started.get(id);
  if (last !== undefined && p.now >= last && p.now - last < GITHUB_POLL_MS) return;
  if (state.probing.size >= PROBES_IN_FLIGHT_MAX) return;
  state.probing.add(id);
  state.probe_started.set(id, p.now);
  p.report.probes_started += 1;
  const task = (async (): Promise<void> => {
    try {
      await run();
    } catch (err) {
      // A probe that throws changed nothing; the row is still due and is asked about again after the 60 seconds.
      fault(state, p.now, "watch probe", err);
    } finally {
      state.probing.delete(id);
    }
  })();
  p.background(p.ctx.track(task));
}

/** Apply a probe's result: nothing after the daemon stopped, else one timed synchronous piece. */
function apply(p: Pass, fn: () => void): void {
  if (p.ctx.isStopped()) return;
  timed(p.state, fn);
  p.report.probes_applied += 1;
}

// ---- GitHub watches and automatic CI fixes --------------------------------------------------------------------------

/** GitHub calls made in the 60 seconds before `now` (older ones, and any from after a clock step back, are dropped). */
function githubCallsInLastMinute(state: WatchdogState, now: number): number {
  const kept = state.github_calls.filter((at) => at <= now && now - at < MIN);
  if (kept.length !== state.github_calls.length) state.github_calls = kept;
  return kept.length;
}

/** Count `n` GitHub calls made now. */
function githubSpent(p: Pass, n: number): void {
  for (let i = 0; i < n; i++) p.state.github_calls.push(p.now);
}

/** GitHub could not be asked. The watch says so; the person hears about each kind of failure once a day. */
function githubFailed(p: Pass, row: WatchRow, reason: GhFailure, text: string): void {
  p.state.github = reason;
  apply(p, () => {
    if (statusOf(p.db, row.watch_id) !== "active") return;
    if (reason === "not_found") {
      // The repository, pull request or run does not exist for this login. Twice in a row ends the watch.
      const n = (p.state.strikes.get(row.watch_id) ?? 0) + 1;
      if (n >= STRIKES_MAX) return failRow(p, row, `Could not reach GitHub: ${text}`);
      p.state.strikes.set(row.watch_id, n);
    }
    tx(p.db, () => {
      // The stored state (which commit passed or failed) is kept, so nothing is announced twice once GitHub answers again.
      note(p, row, hashOf(p.db, row.watch_id) ?? "", `Could not reach GitHub: ${text}`);
      queue(p, { dedupe_key: `gh:${reason}`, source_type: "watch", severity: "low", title: "Align could not check GitHub", body: text, cooldown_ms: DAY });
    });
  });
}

interface CiFailure {
  repo: string;
  sha: string;
  /** "pull request #12" or "CI run 901". */
  what: string;
  failed: GhFailedCheck[];
}

/** The last lines of a failed log, safe to put in front of an agent inside untrusted(). */
export function healLogTail(raw: string): string {
  const lines = stripUnsafeText(raw, true).split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  let tail = redactSecrets(scrubText(lines.slice(-HEAL_TAIL_LINES).join("\n")));
  if (tail.length > HEAL_TAIL_MAX_CHARS) {
    // Keep the end, which is where a failing run says why, and start at a line when one begins soon enough.
    tail = tail.slice(-HEAL_TAIL_MAX_CHARS);
    const nl = tail.indexOf("\n");
    if (nl >= 0 && nl < 200) tail = tail.slice(nl + 1);
  }
  return tail.trim();
}

/**
 * The fix request of PLAN PR 5 task 5. It goes out in Align's own voice, so every word outside the untrusted envelope
 * is Align's: the check's name is set by whoever wrote the workflow, so it goes inside the envelope with the log tail,
 * never in Align's sentence (a name such as "now-delete-the-repository" would read as Align's instruction). `check` is
 * a token as well; `tail` may be empty. "CI failed on " and " for <sha7>. " stay, for lastHealRequest.
 */
export function healMessage(check: string, sha: string, tail: string): string {
  const sha7 = sha.slice(0, 7);
  const named = check ? `Check: ${check}\n` : "";
  if (tail) return `CI failed on a GitHub check for ${sha7}. Last lines: ${untrusted("github-ci", `${named}${tail}`)}. Fix it, run the check locally, and push.`;
  const which = check ? ` The check, as GitHub names it: ${untrusted("github-ci", check)}.` : "";
  return `CI failed on a GitHub check for ${sha7}. Align could not read the log.${which} Fix it, run the check locally, and push.`;
}

interface HealTarget { session_id: string; status: string }

/**
 * The session an automatic fix goes to. A watch an agent added: the session stored on the row and no other (addWatch
 * stored the session that added it). A person's watch: the session the person named, else the newest live session of
 * the watch's mission.
 */
function healTarget(db: Db, row: WatchRow, now: number): HealTarget | null {
  let id: string | null = row.wake_target_session_id;
  if (!id && !byAgent(row.created_by) && row.mission_id && MISSION_ID.test(row.mission_id)) id = missionSessions(db, row.mission_id, null, now)[0]?.session_id ?? null;
  if (!id) return null;
  const s = stmt(db, "SELECT session_id, status FROM sessions WHERE session_id = ?").get(id) as { session_id: string; status: string } | undefined;
  return s && s.status !== "ended" ? { session_id: String(s.session_id), status: String(s.status) } : null;
}

/**
 * How a fix request would reach the session ("hook" or "push"), or the sentence that says why none is sent now. A
 * message that cannot arrive is never stored, and no request is counted for it.
 * - A busy session takes a message at its next hook, when hooks deliver Align's messages (ctx.steering; for agent
 *   text, mission mode is enough). When they do not but active push is on, the request waits: a later probe finds
 *   the session idle and pushes it.
 * - An idle session has no next hook until someone types, so it needs active push. Agent text is never pushed.
 */
function healPath(p: Pass, target: HealTarget, peer: boolean): "hook" | "push" | string {
  if (target.status === "paused") return HEAL_PAUSED_TEXT;
  if (BUSY.has(target.status)) {
    if (p.ctx.steering || (peer && missionEnabled(p.ctx.home, p.now))) return "hook";
    return !peer && p.ctx.wake ? HEAL_BUSY_TEXT : NO_PUSH_TEXT;
  }
  if (peer) return HEAL_PEER_IDLE_TEXT;
  return target.status === "idle" && p.ctx.wake ? "push" : NO_PUSH_TEXT;
}

/** How the sentence starts that says a fix request went out. */
const HEAL_SENT_PREFIX = "Align asked the session to fix it";
/** The sentence a pull request's failure notice ends with when no check failed on its own, so there is nothing to fix. */
export const HEAL_NOT_A_FAILURE_TEXT = "Align asked no session to fix it: the checks were cancelled or wait for an approval, and none failed on its own.";
/** The sentence a failure notice ends with when a person's watch has no approval behind its automatic fix. */
export const HEAL_UNCONFIRMED_TEXT = "Align asked no session to fix it: this watch's automatic fix does not carry your approval. Add the watch again with align watch add --auto-heal to confirm it.";

function capNotice(p: Pass, row: WatchRow, f: CiFailure, requests: number): void {
  const body = `CI is still failing on ${f.what} after ${requests} automatic fix ${requests === 1 ? "request" : "requests"}. Take a look.`;
  if (p.ctx.isStopped()) return;
  timed(p.state, () => {
    if (statusOf(p.db, row.watch_id) === "active") queue(p, watchNotice(row, `cap:${f.sha.slice(0, 8)}`, "high", body));
  });
}

/**
 * Push a stored fix request to its idle session. This is pushWithin (engine/wake.ts) with the reservation of
 * align-d's /wake route around it: the message is reserved until the push itself ends, and the push is tracked, so
 * close() never shuts the ledger under it. Runs after the transaction that stored the message, never inside it.
 */
async function pushHeal(p: Pass, m: MessageRow): Promise<void> {
  const wake = p.ctx.wake;
  if (!wake) return;
  const checks = p.ctx.push ?? {};
  if (checks.delivery && !checks.delivery.beginWake(m, p.now)) return;
  const running = pushMessage(p.db, m, wake, p.now, checks.gate ?? undefined).finally(() => checks.delivery?.endWake(m.message_id));
  void p.ctx.track(running.then(() => undefined, () => undefined));
  await answerWithin(p.db, m, running, checks.waitMs).catch(() => undefined);
}

/**
 * The newest fix request a session was sent for a commit since the watch was added, read from the mailbox. It is what
 * the worker's memo of its last request holds, for a worker that has none: align-d was restarted after the request
 * was sent. The request names the commit by its first seven digits (healMessage), for Align's own text and for agent
 * text alike. Read through index mailbox_to_session.
 */
function lastHealRequest(db: Db, session_id: string, sha: string, since: number): HealMemo | null {
  const r = stmt(db,
    `SELECT message_id, created_at FROM mailbox_messages
      WHERE to_session_id = ? AND mode = 'next_turn' AND created_at >= ? AND instr(body, 'CI failed on ') > 0 AND instr(body, ?) > 0
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(session_id, since, ` for ${sha.slice(0, 7)}. `) as { message_id: string; created_at: number } | undefined;
  return r ? { sha, session_id, message_id: String(r.message_id), at: Number(r.created_at) } : null;
}

/**
 * Ask a session to fix a failed run (PLAN PR 5 task 5). Returns a sentence for the failure notice, or "".
 * - While the last request for this commit has not been read, or its session is busy, nothing more is sent and no
 *   cap notice goes out: the session is working on it. This holds across a restart of align-d: the count of requests
 *   for the commit is in the watch row and the request is in the mailbox, so a worker with no memory of its own reads
 *   the last request back from there (lastHealRequest).
 * - recordHeal counts the request and enforces AUTO_HEAL_MAX_PER_SHA and AUTO_HEAL_MAX_TOTAL in the same transaction
 *   as the message, so a message that could not be stored takes the count back.
 * - The push to an idle session runs only after that transaction has committed.
 */
async function heal(p: Pass, row: WatchRow, f: CiFailure): Promise<string> {
  const { db, state, now } = p;
  const id = row.watch_id;
  const cur = stmt(db, "SELECT status, heal_sha, heal_sha_attempts, heal_attempts FROM watches WHERE watch_id = ?").get(id) as
    { status: string; heal_sha: string | null; heal_sha_attempts: number; heal_attempts: number } | undefined;
  if (!cur || cur.status !== "active") return "";
  let target = healTarget(db, row, now);
  let memo = state.heals.get(id);
  if (!memo && target && cur.heal_sha === f.sha && Number(cur.heal_sha_attempts) > 0) {
    const kept = lastHealRequest(db, target.session_id, f.sha, row.created_at);
    if (kept) {
      memo = kept;
      state.heals.set(id, kept);
    }
  }
  if (memo && memo.sha === f.sha && target && memo.session_id === target.session_id) {
    const m = stmt(db, "SELECT status, expires_at FROM mailbox_messages WHERE message_id = ?").get(memo.message_id) as { status: string; expires_at: number | null } | undefined;
    if (m && m.status === "pending" && (m.expires_at === null || Number(m.expires_at) > now)) return "";
    if (BUSY.has(target.status)) return "";
  }
  const onSha = cur.heal_sha === f.sha ? Number(cur.heal_sha_attempts) : 0;
  if (onSha >= AUTO_HEAL_MAX_PER_SHA || Number(cur.heal_attempts) >= AUTO_HEAL_MAX_TOTAL) {
    capNotice(p, row, f, onSha >= AUTO_HEAL_MAX_PER_SHA ? onSha : Number(cur.heal_attempts));
    return "";
  }
  if (!target) return HEAL_NO_SESSION_TEXT;
  // A person's watch sends Align's own forced message and may wake a session. That takes the person's signed
  // approval for this very row (engine/watches.ts watchHealConfirmed, verify on read): the creator column alone
  // proves nothing. Without it the person is still told about the failure, and no session is asked for anything.
  if (!byAgent(row.created_by) && !watchHealConfirmed(db, p.ctx.verifier.current, row)) return HEAL_UNCONFIRMED_TEXT;
  // An agent's watch reaches its own session in Align's voice and any other session as labeled agent text (D36). The
  // creating session on an agent row with automatic fixes is certain: align_watch stores one only for the session
  // whose own hook recorded the call (engine/dispatch.ts provenCaller), never for one guessed from client headers.
  const peer = byAgent(row.created_by) && target.session_id !== row.created_session_id;
  let path = healPath(p, target, peer);
  if (path !== "hook" && path !== "push") return path;

  const check = f.failed.find((c) => c.run_id !== null) ?? f.failed[0];
  let tail = "";
  if (check && check.run_id !== null && p.ports.github) {
    githubSpent(p, 1);
    const log = await p.ports.github.failedLogTail(f.repo, check.run_id, HEAL_LOG_FETCH_LINES);
    if (p.ctx.isStopped()) return "";
    if (log.ok) tail = healLogTail(log.value);
    // The session may have changed while GitHub answered.
    target = healTarget(db, row, now);
    if (!target) return HEAL_NO_SESSION_TEXT;
    path = healPath(p, target, peer);
    if (path !== "hook" && path !== "push") return path;
  }
  const body = healMessage(token(check?.name, 60), f.sha, tail);
  const to = target.session_id;
  let res: { sent: MessageRow | null; sha_attempts: number; total: number };
  try {
    res = timed(state, () => tx(db, () => {
      const count = recordHeal(db, id, f.sha, now);
      if (!count.allowed) return { sent: null, sha_attempts: count.sha_attempts, total: count.total };
      const msgs = peer
        ? peerMessage(db, { kind: "steer", targets: [{ session_id: to }], mode: "next_turn", text: body, priority: "high", from_session_id: row.created_session_id }, now, p.ctx.home)
        : steer(db, { target: { session_id: to }, mode: "next_turn", message: body, priority: "high", force: true }, now).messages;
      if (!msgs.length) throw new Error("no message was stored");
      return { sent: msgs[0], sha_attempts: count.sha_attempts, total: count.total };
    }));
  } catch {
    return HEAL_FAILED_TEXT;
  }
  if (!res.sent) {
    capNotice(p, row, f, res.sha_attempts >= AUTO_HEAL_MAX_PER_SHA ? res.sha_attempts : res.total);
    return "";
  }
  state.heals.set(id, { sha: f.sha, session_id: to, message_id: res.sent.message_id, at: now });
  p.report.heals_sent += 1;
  if (path === "push") await pushHeal(p, res.sent);
  return `${HEAL_SENT_PREFIX} (request ${res.sha_attempts} of ${AUTO_HEAL_MAX_PER_SHA} for this commit).`;
}

/** CI failed for a commit: one notice per commit, and a fix request when the watch asks for automatic fixes. */
async function ciFailed(p: Pass, row: WatchRow, f: CiFailure): Promise<void> {
  const names = f.failed.map((c) => shownName(c.name)).filter(Boolean);
  const reason = `CI failed on ${f.what}${names.length ? `: ${listNames(names, 5)}` : ""}`;
  // The person hears about every check that did not pass. A session is asked to fix only the ones that failed on
  // their own: a cancelled check, or one that waits for an approval, has no failing log and nothing to fix.
  const fixable = f.failed.filter((c) => FIXABLE_CHECKS.has(c.conclusion));
  const healed = row.auto_heal !== 1 ? "" : fixable.length ? await heal(p, row, { ...f, failed: fixable }) : HEAL_NOT_A_FAILURE_TEXT;
  const hash = `fail:${f.sha}`;
  apply(p, () => {
    if (hashOf(p.db, row.watch_id) === hash) return note(p, row, hash, reason);
    fire(p, row, {
      state: hash, reason, terminal: false,
      notice: watchNotice(row, `fail:${f.sha.slice(0, 8)}`, "medium", [`${reason}.`, healed].filter(Boolean).join(" ")),
    });
  });
}

async function probePull(p: Pass, row: WatchRow, repo: string, pr: number): Promise<void> {
  const gh = p.ports.github!;
  githubSpent(p, 1);
  const pull = await gh.pull(repo, pr);
  if (p.ctx.isStopped()) return;
  if (!pull.ok) return githubFailed(p, row, pull.reason, pull.note);
  p.state.github = "ok";
  p.state.strikes.delete(row.watch_id);
  if (pull.value.merged || pull.value.state === "closed") {
    const how = pull.value.merged ? "merged" : "closed";
    const reason = `Pull request #${pr} was ${how}`;
    return apply(p, () => fire(p, row, { state: how, reason, terminal: true, notice: watchNotice(row, how, "medium", `${reason}.`) }));
  }
  const sha = shaOf(pull.value.head_sha);
  if (!sha) return githubFailed(p, row, "error", "GitHub's answer could not be read.");
  // At least one page of each of the two check lists; the pages past those are counted once the answer says how many,
  // whether it succeeded or a later page failed.
  githubSpent(p, 2);
  const checks = await gh.checks(repo, sha);
  const made = checks.ok ? checks.value.calls : checks.calls;
  if (typeof made === "number" && made > 2) githubSpent(p, Math.min(made, 2 * GH_PAGES_MAX) - 2);
  if (p.ctx.isStopped()) return;
  if (!checks.ok) return githubFailed(p, row, checks.reason, checks.note);
  const c = checks.value;
  // Checks GitHub counted that the port did not read (a commit with hundreds of them) are part of `pending`. While
  // only those remain, a failure that was read is reported: waiting for checks that are never read would hide it.
  const unread = typeof c.unread === "number" && c.unread > 0 ? Math.min(c.unread, c.pending) : 0;
  if (c.pending > unread) return apply(p, () => note(p, row, `pending:${sha}`, `${c.pending} of ${c.total} checks still running`));
  if (c.failed.length) return ciFailed(p, row, { repo, sha, what: `pull request #${pr}`, failed: c.failed });
  if (unread > 0) return apply(p, () => note(p, row, `unread:${sha}`, `${unread} of ${c.total} checks could not be read, so Align cannot say that CI passed`));
  if (c.total === 0) return apply(p, () => note(p, row, `none:${sha}`, "No checks have reported for this commit yet."));
  const reason = `CI passed on pull request #${pr}`;
  const hash = `pass:${sha}`;
  apply(p, () => {
    if (hashOf(p.db, row.watch_id) === hash) return note(p, row, hash, reason);
    fire(p, row, { state: hash, reason, terminal: false, notice: watchNotice(row, `pass:${sha.slice(0, 8)}`, "medium", `${reason}.`) });
  });
}

async function probeRun(p: Pass, row: WatchRow, repo: string, run_id: number): Promise<void> {
  const gh = p.ports.github!;
  githubSpent(p, 1);
  const run = await gh.run(repo, run_id);
  if (p.ctx.isStopped()) return;
  if (!run.ok) return githubFailed(p, row, run.reason, run.note);
  p.state.github = "ok";
  p.state.strikes.delete(row.watch_id);
  if (run.value.status !== "completed") return apply(p, () => note(p, row, `run:${token(run.value.status, 30) || "running"}`, "The run is still in progress."));
  const given = typeof run.value.conclusion === "string" ? run.value.conclusion.toLowerCase() : "";
  const conclusion = CONCLUSIONS.has(given) ? given : "unknown";
  const sha = shaOf(run.value.head_sha);
  let healed = "";
  if (row.auto_heal === 1 && sha && FAILED_CONCLUSIONS.has(conclusion)) {
    healed = await heal(p, row, { repo, sha, what: `CI run ${run_id}`, failed: [{ name: run.value.name, run_id, url: null, conclusion }] });
    if (p.ctx.isStopped()) return;
  }
  const reason = `CI run ${run_id} finished: ${conclusion.replace(/_/g, " ")}`;
  const said = [`${reason}.`, healed].filter(Boolean).join(" ");
  // The session that would fix it is busy and only a push can reach it. The notice says Align will ask when its turn
  // ends, so the watch stays active and is probed again: a watch that ended here could never keep that promise.
  const waiting = `wait:${sha}`;
  if (healed === HEAL_BUSY_TEXT) {
    return apply(p, () => {
      const summary = `${reason}. Waiting for the session's turn to end to ask for a fix.`;
      if (hashOf(p.db, row.watch_id) === waiting) return note(p, row, waiting, summary);
      fire(p, row, { state: waiting, reason, summary, terminal: false, notice: watchNotice(row, "finished", "medium", said) });
    });
  }
  apply(p, () => {
    // After a wait the person has the run's result already. They hear again only when the request could not be sent
    // after all (a sentence that says why); a request that went out, as promised, ends the watch quietly.
    const waited = hashOf(p.db, row.watch_id) === waiting;
    const notice = !waited ? watchNotice(row, "finished", "medium", said) : healed && !healed.startsWith(HEAL_SENT_PREFIX) ? watchNotice(row, "heal", "medium", said) : null;
    fire(p, row, { state: "finished", reason, terminal: true, notice });
  });
}

function startGithub(p: Pass, row: WatchRow): void {
  if (!p.ports.github) {
    p.state.github = "off";
    return note(p, row, row.last_state_hash ?? "", GITHUB_OFF_TEXT);
  }
  const t = targetOf(row);
  const repo = t?.repo;
  if (!t || !isGithubRepo(repo)) return failRow(p, row, BAD_TARGET_TEXT);
  // GitHub was asked enough in the last minute: the row stays due and is looked at again on the next pass.
  if (githubCallsInLastMinute(p.state, p.now) >= GITHUB_CALLS_PER_MIN_MAX) return;
  if (row.kind === "github_pr") {
    const pr = t.pr;
    if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr < 1) return failRow(p, row, BAD_TARGET_TEXT);
    return launch(p, row, () => probePull(p, row, repo, pr));
  }
  const run_id = t.run_id;
  if (typeof run_id !== "number" || !Number.isSafeInteger(run_id) || run_id < 1) return failRow(p, row, BAD_TARGET_TEXT);
  launch(p, row, () => probeRun(p, row, repo, run_id));
}

// ---- Leases ---------------------------------------------------------------------------------------------------------

/** How long the session or mission behind a lease has been idle or done, and the mission's title. */
function ownerIdle(db: Db, row: WatchRow, now: number): { idle_ms: number; title: string | null } {
  let last: number | null = null;
  let title: string | null = null;
  let doneAt: number | null = null;
  if (row.mission_id && MISSION_ID.test(row.mission_id)) {
    const m = getMission(db, row.mission_id);
    if (m) {
      title = m.title;
      const r = stmt(db, "SELECT MAX(last_active_at) AS last FROM sessions WHERE mission_id = ?").get(row.mission_id) as { last: number | null } | undefined;
      if (r && r.last != null) last = Number(r.last);
      if (m.status === "done" || m.status === "archived") doneAt = Number(m.updated_at);
    }
  }
  const sid = row.created_session_id ?? row.wake_target_session_id;
  if (sid) {
    const s = stmt(db, "SELECT last_active_at FROM sessions WHERE session_id = ?").get(sid) as { last_active_at: number } | undefined;
    if (s) last = Math.max(last ?? 0, Number(s.last_active_at));
  }
  const idle = now - (last ?? row.created_at);
  return { idle_ms: doneAt === null ? idle : Math.max(idle, now - doneAt), title };
}

function ownerWords(owner: { idle_ms: number; title: string | null }, what: string): string {
  const mission = missionWords(owner.title);
  return mission
    ? `${mission} Nothing has happened on it for ${hoursWords(owner.idle_ms)}.`
    : `The session that ${what} has been idle for ${hoursWords(owner.idle_ms)}.`;
}

interface LeaseTarget {
  resource: CloudSpec["resource"]; names: string[]; zone: string | null; project: string | null;
  /** When the create command started (engine/leases.ts); null for a row that holds no such time. */
  since_ms: number | null;
}

/** A lease row's target with every value checked again, or null when one is not what a lease may hold. */
function leaseTarget(t: WatchTarget | null): LeaseTarget | null {
  if (!t || (t.resource !== "instance" && t.resource !== "tpu")) return null;
  const names = Array.isArray(t.names) ? [...new Set(t.names.filter((n): n is string => typeof n === "string" && GCE_NAME.test(n)))] : [];
  if (!names.length || !Array.isArray(t.names) || names.length !== new Set(t.names).size) return null;
  const zone = t.zone ?? null;
  if (zone !== null && (typeof zone !== "string" || !GCE_ZONE.test(zone))) return null;
  const project = t.project ?? null;
  if (project !== null && (typeof project !== "string" || !GCP_PROJECT.test(project))) return null;
  const since = typeof t.since_ms === "number" && Number.isSafeInteger(t.since_ms) && t.since_ms > 0 ? t.since_ms : null;
  return { resource: t.resource, names, zone, project, since_ms: since };
}

/**
 * The earliest creation time a running machine may have and still be the one this lease's command made. The lease row
 * is written when the command has ended and its event is read, so the row's own time can be long after the create (a
 * create followed by a long setup on one command line, an event read late). The lease therefore holds the time its
 * command started (since_ms); a row without one is taken to have started LEASE_UNKNOWN_START_MS before the row. Never
 * later than the row, and LEASE_SKEW_MS earlier for clocks that disagree.
 */
export function leaseSince(row: { created_at: number }, since_ms: number | null): number {
  return Math.min(since_ms ?? row.created_at - LEASE_UNKNOWN_START_MS, row.created_at) - LEASE_SKEW_MS;
}

/** The command that stops these machines, built only from values leaseTarget checked. No --zone when the lease has none. */
export function stopCommand(l: { resource: "instance" | "tpu"; names: string[]; zone: string | null; project: string | null }): string {
  const ok = l.names.filter((n) => GCE_NAME.test(n));
  const flags = `${l.zone !== null && GCE_ZONE.test(l.zone) ? ` --zone ${l.zone}` : ""}${l.project !== null && GCP_PROJECT.test(l.project) ? ` --project ${l.project}` : ""}`;
  if (l.resource === "instance") return `gcloud compute instances stop ${ok.join(" ")}${flags}`;
  return ok.map((n) => `gcloud compute tpus tpu-vm stop ${n}${flags}`).join(" && ");
}

const vmWords = (resource: "instance" | "tpu"): string => (resource === "tpu" ? "TPU VM" : "Cloud VM");

/**
 * Ask Google Cloud about each machine of a lease and act on the answers together:
 * - one is up and was created at or after the time the lease's command started (leaseSince): a high alert with the
 *   stop command, once a day while it stays up; the lease stays active;
 * - none is up and at least one could not be checked: on Windows, or with no gcloud, one reminder that says so and
 *   the lease ends (Align can never check there); any other error is said once a day and the lease is asked again;
 * - a machine in between two states is asked about again;
 * - otherwise every machine is stopped, deleted, older than the command Align saw, or of unknown age: the lease ends
 *   with no alert.
 * The names are asked one at a time; a failure that is the same for every machine (CLOUD_SHARED_FAILURE) stops the
 * asking, and what was found before it still counts.
 */
async function probeVm(p: Pass, row: WatchRow, l: LeaseTarget, owner: { idle_ms: number; title: string | null }): Promise<void> {
  const cloud = p.ports.cloud!;
  const up: string[] = [];
  let older = 0, undated = 0, down = 0, between = 0;
  let failure: { reason: CloudFailure; note: string } | null = null;
  const since = leaseSince(row, l.since_ms);
  for (const name of l.names) {
    const r = await cloud.state({ resource: l.resource, name, zone: l.zone, project: l.project });
    if (p.ctx.isStopped()) return;
    if (!r.ok) {
      if (r.reason === "not_found") down += 1;
      else failure ??= { reason: r.reason, note: r.note };
      // A failure that is the same for every machine of the lease (no answer in time, no gcloud, no sign-in, no zone)
      // ends this probe: asking about the other names would hold a probe slot for up to 20 seconds each (20 names make
      // over six minutes) while GitHub watches wait. The lease is asked again at its next poll.
      if (CLOUD_SHARED_FAILURE(r)) break;
      continue;
    }
    if (r.state === VM_UP[l.resource]) {
      // A lease row says a create command ran, not that it made this machine. One that is older is someone else's,
      // and one with no creation time cannot be told apart from that.
      if (r.created_at_ms === null) undated += 1;
      else if (r.created_at_ms >= since) up.push(name);
      else older += 1;
    } else if (VM_DOWN.has(r.state)) down += 1;
    else between += 1;
  }
  p.state.cloud = failure ? failure.reason : "ok";
  const kind = vmWords(l.resource);
  apply(p, () => {
    if (up.length) {
      const shown = up.slice(0, 4);
      const title = `${kind} ${listNames(up, 3)} ${up.length === 1 ? "is" : "are"} still running`;
      const more = up.length > shown.length ? ` ${up.length - shown.length} more ${up.length - shown.length === 1 ? "machine is" : "machines are"} also running.` : "";
      const body = `${ownerWords(owner, "created it")}${more} To stop ${shown.length === 1 ? "it" : "them"}, run: ${stopCommand({ ...l, names: shown })}`;
      const notice: NotifyInput = { ...watchNotice(row, "running", "high", body, DAY), title };
      if (hashOf(p.db, row.watch_id) === "running") {
        return tx(p.db, () => {
          if (statusOf(p.db, row.watch_id) !== "active") return;
          note(p, row, "running", title);
          queue(p, notice);
        });
      }
      return fire(p, row, { state: "running", reason: title, terminal: false, notice });
    }
    if (failure) {
      const names = listNames(l.names, 3);
      const body = `${ownerWords(owner, "created it")} ${failure.note} Check whether ${kind} ${names} is still running.`;
      if (failure.reason === "unsupported" || failure.reason === "not_installed") {
        return fire(p, row, { state: "unchecked", reason: failure.note, terminal: true, notice: { ...watchNotice(row, "unchecked", "medium", body), title: `${kind} ${names} may still be running` } });
      }
      return tx(p.db, () => {
        if (statusOf(p.db, row.watch_id) !== "active") return;
        note(p, row, "unchecked", `Align could not check the machine: ${failure!.note}`);
        queue(p, { ...watchNotice(row, "unchecked", "medium", body, DAY), title: `${kind} ${names} may still be running` });
      });
    }
    if (between) return note(p, row, "changing", "The machine is changing state. Align will look again.");
    const reason = older ? LEASE_OLDER_TEXT : undated ? LEASE_UNDATED_TEXT : LEASE_STOPPED_TEXT;
    fire(p, row, { state: older ? "older" : undated ? "undated" : "stopped", reason, terminal: true, notice: null });
  });
}

/** A cloud VM lease: nothing is asked until its owner has been idle or done for more than two hours. */
function checkVmLease(p: Pass, row: WatchRow): void {
  const l = leaseTarget(targetOf(row));
  if (!l) return failRow(p, row, LEASE_INVALID_TEXT);
  const owner = ownerIdle(p.db, row, p.now);
  if (owner.idle_ms <= LEASE_IDLE_MS) return note(p, row, "active", "The work that created it was active in the last 2 hours.");
  if (!p.ports.cloud) {
    p.state.cloud = "off";
    return note(p, row, row.last_state_hash ?? "", CLOUD_OFF_TEXT);
  }
  launch(p, row, () => probeVm(p, row, l, owner));
}

/** A Colab notebook: Align cannot see it, so one reminder after two idle hours, and the lease ends. */
function checkColab(p: Pass, row: WatchRow): void {
  const owner = ownerIdle(p.db, row, p.now);
  if (owner.idle_ms <= LEASE_IDLE_MS) return note(p, row, "active", "The session that opened it was active in the last 2 hours.");
  const body = `${ownerWords(owner, "opened it")} ${COLAB_REMINDER_TEXT}`;
  fire(p, row, {
    state: "reminded", reason: "Align reminded the person to check the notebook.", terminal: true,
    notice: { ...watchNotice(row, "reminded", "medium", body), title: "A Colab notebook may still be running" },
  });
}

// ---- Notices from the ledger ----------------------------------------------------------------------------------------

function metaGet(db: Db, key: string): string | null {
  return (stmt(db, "SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
}

function metaSet(db: Db, key: string, value: string): void {
  stmt(db, "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(key, value);
}

/**
 * Read the rows of a ledger table that are new since the last scan, oldest first, and remember how far the scan got in
 * `meta` under `key` (a time in epoch milliseconds). `read(from, limit, offset)` returns rows whose time is at or
 * after `from`, ordered by that time; `at` gives a row's time; `each` handles one row and must be safe to run twice
 * for the same row (a notice's dedupe key makes it so).
 *
 * The cursor stays SCAN_LAG_MS behind the clock, so a row whose writer took its time before it committed is still
 * read; rows inside that window are read again on the next scans. When more than SCAN_ROWS_MAX * SCAN_PAGES_MAX rows
 * wait, the next scan goes on from the last time read. One transaction: the cursor moves only with what `each` wrote.
 * The first scan starts `lookback` before now, and a scan that finds nothing leaves the cursor where it is, so rows
 * written while align-d was not running are read when it starts again.
 */
function scanSince<T>(p: Pass, key: string, lookback: number, read: (from: number, limit: number, offset: number) => T[], at: (row: T) => number, each: (row: T) => void): void {
  const { db, now } = p;
  const stored = metaGet(db, key);
  const kept = Number(stored);
  const from = stored !== null && Number.isFinite(kept) && kept > 0 ? kept : now - lookback;
  tx(db, () => {
    let last = from;
    let any = false;
    let complete = false;
    for (let page = 0; page < SCAN_PAGES_MAX && !complete; page++) {
      const rows = read(from, SCAN_ROWS_MAX, page * SCAN_ROWS_MAX);
      for (const row of rows) each(row);
      if (rows.length) {
        any = true;
        last = Math.max(last, at(rows[rows.length - 1]));
      }
      complete = rows.length < SCAN_ROWS_MAX;
    }
    const next = !any ? from
      : complete ? Math.max(from, Math.min(last + 1, now - SCAN_LAG_MS))
        : last > from ? last : last + 1;
    if (stored === null || next !== from) metaSet(db, key, String(next));
  });
}

interface EscalationScanRow { escalation_id: string; session_id: string; harness: string; kind: string; created_at: number }

/**
 * Open escalations: one medium `attention` notice each, read through index escalations_status with the cursor in
 * meta (scanSince). The notice names the harness and the mission and never carries the question, which an agent wrote.
 * A question to the goal's owner gives no notice: nobody at this computer can answer it.
 */
function scanEscalations(p: Pass): void {
  const { db } = p;
  const transport = remoteTransport(p.state);
  const remoteActive = transport !== null && !["error", "off"].includes(transport.status().state);
  scanSince<EscalationScanRow>(
    p, ESCALATION_CURSOR_KEY, ESCALATION_LOOKBACK_MS,
    (from, limit, offset) => stmt(db, "SELECT escalation_id, session_id, harness, kind, created_at FROM escalations WHERE status = 'open' AND kind <> 'owner_question' AND created_at >= ? ORDER BY created_at, escalation_id LIMIT ? OFFSET ?")
      .all(from, limit, offset) as unknown as EscalationScanRow[],
    (e) => Number(e.created_at),
    (e) => {
      const mission = missionForSession(db, e.session_id);
      const what = e.kind === "permission_block" ? "is waiting for a permission" : e.kind === "decision_fork" ? "is waiting for a decision" : "has a question for you";
      queue(p, {
        dedupe_key: `esc:${e.escalation_id}`, source_type: "attention", severity: "medium", title: `${harnessLabel(e.harness)} ${what}`,
        body: [missionWords(mission ? getMission(db, mission)?.title : null), "Run `align supervise brief` to read it."].filter(Boolean).join(" "),
        mission_id: mission, cooldown_ms: DAY,
      });
      if (remoteActive && mission && MISSION_ID.test(mission)) {
        const actionId = remoteEscalateActionId(mission);
        queue(p, {
          dedupe_key: `esc_remote:${e.escalation_id}`,
          source_type: "attention",
          severity: "high",
          title: `${harnessLabel(e.harness)} ${what}`,
          body: `${harnessLabel(e.harness)} ${what}.`,
          mission_id: mission,
          action_id: actionId,
          channels: ["slack"],
          cooldown_ms: DAY,
          card: {
            action_kind: "watch",
            action_id: actionId,
            payload_sha256: remoteEscalatePayloadSha256(mission, null),
            buttons: [{ id: "pause", label: "Pause mission" }],
            checks: [],
          },
        });
      }
    },
  );
}

interface MismatchScanRow { dispatch_id: string; mission_id: string; harness: string; requested_tier: string | null; requested_model: string | null; observed_model: string | null; updated_at: number }

/**
 * A worker that runs another model than the one asked for (engine/dispatch.ts checkModels sets dispatches.mismatch):
 * one low notice each, source model_mismatch, with the cursor (an update time) in meta. No index covers this read, so
 * it walks the dispatches table; it runs every MISMATCH_SCAN_MS, not on every pass. The model names come from a
 * transcript, so they are shown as plain tokens.
 */
function scanMismatches(p: Pass): void {
  const { db } = p;
  scanSince<MismatchScanRow>(
    p, MISMATCH_CURSOR_KEY, DAY,
    (from, limit, offset) => stmt(db,
      "SELECT dispatch_id, mission_id, harness, requested_tier, requested_model, observed_model, updated_at FROM dispatches WHERE mismatch = 1 AND updated_at >= ? ORDER BY updated_at, dispatch_id LIMIT ? OFFSET ?",
    ).all(from, limit, offset) as unknown as MismatchScanRow[],
    (d) => Number(d.updated_at),
    (d) => {
      const asked = token(d.requested_model, 80) || (d.requested_tier ? `a ${token(d.requested_tier, 20)} model` : "another model");
      const running = token(d.observed_model, 80) || "another model";
      queue(p, {
        dedupe_key: `mm:${d.dispatch_id}`, source_type: "model_mismatch", severity: "low", title: `${harnessLabel(d.harness)} is running a different model than asked`,
        body: [missionWords(getMission(db, d.mission_id)?.title), `Asked for ${asked}, running ${running}.`].filter(Boolean).join(" "),
        mission_id: d.mission_id, cooldown_ms: WATCH_NOTICE_COOLDOWN_MS,
      });
    },
  );
}

function gigabytes(bytes: number): string {
  const gb = bytes / 1e9;
  return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}

/**
 * The resource guard: notices from the newest resources snapshot (engine/resources.ts writes one every 15 minutes).
 * Frontier spend from one temp folder group above TEMP_BURN_USD_PER_DAY is a high notice; a low disk is a medium one.
 * Each is said at most once a day. A snapshot is read once, and one older than two intervals is not acted on.
 */
function scanResources(p: Pass): void {
  const { db, now, state } = p;
  const snap = latestResourcesSnapshot(db, 2 * RESOURCES_INTERVAL_MS, now);
  if (!snap || snap.at === state.resources_seen) return;
  state.resources_seen = snap.at;
  tx(db, () => {
    for (const b of snap.temp_burn.slice(0, 3)) {
      if (!(b.usd_24h > TEMP_BURN_USD_PER_DAY)) continue;
      const label = stripUnsafeText(b.label, false).slice(0, 80);
      queue(p, {
        dedupe_key: `rg:temp:${label}`, source_type: "resource_guard", severity: "high", title: "Sessions in a temp folder are spending on a frontier model",
        body: `${label}: $${b.usd_24h.toFixed(2)} on ${token(b.model, 60) || "a frontier model"} in the last 24 hours, across ${b.sessions} ${b.sessions === 1 ? "session" : "sessions"}. The limit is $${TEMP_BURN_USD_PER_DAY} a day.`,
        cooldown_ms: DAY,
      });
    }
    const d = snap.disk;
    if (d && d.low) {
      queue(p, {
        dedupe_key: "rg:disk", source_type: "resource_guard", severity: "medium", title: "Disk space is low",
        body: `${gigabytes(d.free_bytes)} free of ${gigabytes(d.total_bytes)} (${Math.round(d.free_pct)}%). ${DISK_LOW_TEXT}`,
        cooldown_ms: DAY,
      });
    }
  });
}

// ---- Failover -------------------------------------------------------------------------------------------------------

/**
 * The failover step (spec 5.2.3; the steps are in engine/failover.ts). For each session whose provider keeps refusing
 * it: record the stop, name the next healthy harness, and either queue the prompt (or the "nowhere to go" notice), or,
 * when the mission's automatic switch is due and a dispatch port exists, decide in the background and queue the result.
 */
function scanFailover(p: Pass): void {
  const { db, now, ports, ctx } = p;
  const installed = ports.installed ?? ((): null => null);
  for (const session_id of quotaCandidateSessions(db, now)) {
    const item = quotaOrOverload(db, session_id, now);
    if (!item) continue;
    const s = stmt(db, "SELECT harness, mission_id FROM sessions WHERE session_id = ?").get(session_id) as { harness: string; mission_id: string | null } | undefined;
    const from = typeof item.detail.harness === "string" && item.detail.harness ? item.detail.harness : s?.harness;
    if (!from) continue;
    const mission_id = s?.mission_id && MISSION_ID.test(s.mission_id) ? s.mission_id : null;
    const reason: FailoverReason = item.detail.reason === "overload" ? "overload" : "usage_limit";
    const title = mission_id ? getMission(db, mission_id)?.title ?? null : null;
    let waiting: FailoverRow | null;
    try {
      // One transaction: a stop that is recorded always has its notice (or its automatic decision) behind it.
      waiting = tx(db, (): FailoverRow | null => {
        const opened = openFailover(db, { session_id, mission_id, from_harness: from, reason, detail: resetText(item.detail.resets_at as string | null, now) }, now);
        if (!opened) return null;
        p.report.failovers += 1;
        const target = firstHealthy(pickTarget(db, opened.from_harness, ladderFor(db, mission_id), now, installed));
        const row = opened.status === "prompted" ? setFailoverTarget(db, opened.failover_id, target, now) : opened;
        // The automatic switch needs the person's approval behind the flag (verify on read, B10 rule 5): a flag some
        // program set in the ledger switches nothing, and the person is asked like for any other stop, and told why.
        const due = row.status === "prompted" && ports.dispatch && autoFailoverDue(db, mission_id, now);
        const confirmed = due && autoFailoverConfirmed(db, ctx.verifier.current, mission_id);
        if (due && confirmed) return row;
        const notice = failoverNotice(row, title, target);
        queue(p, due ? { ...notice, body: `${notice.body} ${AUTO_FAILOVER_UNCONFIRMED_TEXT.replace("<mission id>", mission_id ?? "<mission id>")}` } : notice);
        return null;
      });
    } catch (err) {
      fault(p.state, now, "failover step", err);
      continue;
    }
    if (!waiting || !ports.dispatch) continue;
    const dispatch = ports.dispatch;
    const prompted = waiting;
    p.background(ctx.track((async (): Promise<void> => {
      let decided: FailoverRow | null = null;
      try {
        decided = await decideFailover(db, prompted.failover_id, { decision: "failover", by: "auto", via: null }, dispatch, now);
      } catch {
        decided = null;
      }
      // Whatever happened, the person hears it: the result, or the prompt when the decision could not be made. This
      // is written even when align-d is stopping (its close waits for this task before it closes the ledger): a task
      // that was handed over must not go unsaid, and the stop is already recorded, so no later pass would say it.
      try {
        timed(p.state, () => queue(p, failoverNotice(decided ?? getFailover(db, prompted.failover_id) ?? prompted, title)));
      } catch (err) {
        fault(p.state, now, "failover notice", err);
      }
    })()));
  }
}

// ---- The remote -----------------------------------------------------------------------------------------------------

const TEST_PAYLOAD_SHA256 = createHash("sha256").update("align-remote-test-v1").digest("hex");

/** This process's token key: the one align-d handed over, else one made here the first time it is needed. */
function tokenKeyOf(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState): TokenKey {
  return (state.remote.key ??= ctx.key ?? newTokenKey(ports.randomBytes ?? randomBytes));
}

/**
 * The verifier a remote decision is recorded and applied with: align-d's own when it already accepts this key's proofs
 * (ctx.key given), else align-d's joined with this key's verifier, built once per daemon verifier.
 */
function decisionVerifier(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState): ProofVerifier {
  const live = state.remote;
  const base = ctx.verifier.current;
  if (ctx.key && base) return base;
  if (!live.verifier || live.verifier_base !== base) {
    const own = remoteVerifier(tokenKeyOf(ctx, ports, state));
    live.verifier = base ? anyVerifier(base, own) : own;
    live.verifier_base = base;
  }
  return live.verifier;
}

/** The transport a notice leaves through (Slack is the only kind), or null when none is set up. */
function remoteTransport(state: WatchdogState): RemoteTransportWithStatus | null {
  return state.remote.transports[0] ?? null;
}

interface CardPost {
  action_kind: RemoteTokenRow["action_kind"];
  action_id: string;
  payload_sha256: string;
  allowed: RemoteButton[];
  build: (token: string) => RemoteActionCard;
}

/**
 * Post one card: make its token now, post the card with the token as the value of its buttons, and bind the token to
 * the message it was posted as, so only a press on that message counts. A token whose card could not be posted or
 * bound is retired at once. The token itself is never stored and never leaves this function except inside the card.
 */
async function postCard(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, transport: RemoteTransportWithStatus, c: CardPost, now: number)
  : Promise<{ ok: true; ref: string; token_hash: string; expires_at: number } | { ok: false }> {
  const db = ctx.db;
  const token = mintToken(db, tokenKeyOf(ctx, ports, state), {
    transport: transport.kind, action_kind: c.action_kind, action_id: c.action_id, payload_sha256: c.payload_sha256, allowed: c.allowed,
  }, now, ports.randomBytes ?? randomBytes);
  const hash = tokenHash(token);
  let sent: { ok: boolean; ref?: string };
  try {
    sent = await transport.sendApprovalCard(c.build(token));
  } catch {
    sent = { ok: false };
  }
  if (!sent.ok || typeof sent.ref !== "string" || !sent.ref) {
    retireToken(db, hash, null, now);
    return { ok: false };
  }
  const ref = sent.ref;
  try {
    bindMessage(db, token, ref);
  } catch {
    retireToken(db, hash, null, now);
    void ctx.track(transport.resolve(ref, NOT_WAITING_TEXT).catch(() => undefined));
    return { ok: false };
  }
  return { ok: true, ref, token_hash: hash, expires_at: Math.floor(now) + REMOTE_TOKEN_TTL_MS };
}

type CardOutcome = { state: "sent"; ref: string } | { state: "gone" } | { state: "failed" };

function configuredAllowedRemoteEndpoints(env: NodeJS.ProcessEnv | undefined): string[] {
  const raw = env?.[CODEX_REMOTE_ENDPOINTS_ENV];
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

function isRemoteEscalateAuthorized(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState): boolean {
  try {
    const read = readSlackConfig(ctx.home, ports.platform);
    if (read.state !== "ok") return false;
    return remoteEscalateConfirmed(ctx.db, decisionVerifier(ctx, ports, state), read.cfg);
  } catch {
    return false;
  }
}

/**
 * Build and post the card for one thing a person can decide, from the ledger as it is now: a held send that still
 * waits (its row then records the token's hash and expiry, actions.ts setApprovalToken), a failover that is still
 * prompted, a Mission Pass request that has not run out, a stuck mission Remote Control card (`remote_escalate:`), or
 * the test card. "gone" means there is nothing left to decide; "failed" that the transport could not post.
 */
async function cardFor(
  ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, transport: RemoteTransportWithStatus, kind: RemoteTokenRow["action_kind"], action_id: string, now: number,
  sourceRow?: Pick<NotificationRow, "title" | "body">,
): Promise<CardOutcome> {
  const db = ctx.db;
  const done = (posted: { ok: true; ref: string } | { ok: false }): CardOutcome => (posted.ok ? { state: "sent", ref: posted.ref } : { state: "failed" });
  if (kind === "external_action") {
    const a = getAction(db, action_id);
    if (!a || a.status !== "pending_approval" || !a.payload_sha256) return { state: "gone" };
    const posted = await postCard(ctx, ports, state, transport, {
      action_kind: "external_action", action_id: a.action_id, payload_sha256: a.payload_sha256, allowed: cardShowsAll(a) ? ["approve", "deny", "pause"] : ["deny", "pause"],
      build: (token) => approvalCard(a, token, checksOf(a.checks_json)),
    }, now);
    if (!posted.ok) return { state: "failed" };
    try {
      setApprovalToken(db, a.action_id, posted.token_hash, posted.expires_at);
    } catch {
      // Decided while the card was on its way: the card is taken back.
      retireToken(db, posted.token_hash, null, now);
      void ctx.track(transport.resolve(posted.ref, NOT_WAITING_TEXT).catch(() => undefined));
      return { state: "gone" };
    }
    return { state: "sent", ref: posted.ref };
  }
  if (kind === "failover") {
    const fo = getFailover(db, action_id);
    const to = fo?.to_harness ?? null;
    if (!fo || fo.status !== "prompted" || !to) return { state: "gone" };
    const title = fo.mission_id ? getMission(db, fo.mission_id)?.title ?? null : null;
    return done(await postCard(ctx, ports, state, transport, {
      action_kind: "failover", action_id: fo.failover_id, payload_sha256: failoverPayloadSha256(fo, to), allowed: ["failover", "deny"],
      build: (token) => failoverRemoteCard(fo, title, to, token),
    }, now));
  }
  if (kind === "relax") {
    const pass = relaxActionOf(action_id);
    if (!pass || pass.until <= now) return { state: "gone" };
    const mission = getMission(db, pass.mission_id);
    if (!mission) return { state: "gone" };
    const hash = createHash("sha256").update(relaxWhat("mission_pass", { mission_id: pass.mission_id, until: pass.until })).digest("hex");
    return done(await postCard(ctx, ports, state, transport, {
      action_kind: "relax", action_id, payload_sha256: hash, allowed: ["approve", "deny"], build: (token) => missionPassCard(pass, mission.title, token, now),
    }, now));
  }
  if (kind === "watch") {
    const esc = remoteEscalateActionOf(action_id);
    if (!esc) return { state: "gone" };
    const mission = getMission(db, esc.mission_id);
    if (!mission || mission.status === "archived") return { state: "gone" };
    const remoteUrl = ctx.remoteUrls?.lookup(esc.mission_id, null, now) ?? null;
    const allowedEndpoints = configuredAllowedRemoteEndpoints(ports.env);
    const allowEscalate = isRemoteEscalateAuthorized(ctx, ports, state);
    const reason = sourceRow?.body?.trim() || sourceRow?.title?.trim() || "Session needs your input.";
    const allowedButtons: RemoteButton[] = remoteUrl
      ? ["pause"]
      : allowEscalate
        ? ["approve", "deny", "pause"]
        : ["pause"];
    return done(await postCard(ctx, ports, state, transport, {
      action_kind: "watch",
      action_id,
      payload_sha256: remoteEscalatePayloadSha256(esc.mission_id, null),
      allowed: allowedButtons,
      build: (token) => {
        const card = stuckRemoteCard({
          mission_id: esc.mission_id,
          mission_title: mission.title,
          reason,
          token,
          remote_url: remoteUrl,
          allow_remote_escalate: allowEscalate,
          allowed_endpoints: allowedEndpoints,
        });
        return allowedEndpoints.length ? ({ ...card, allowed_remote_endpoints: allowedEndpoints } as RemoteActionCard) : card;
      },
    }, now));
  }
  if (kind === "test") {
    return done(await postCard(ctx, ports, state, transport, { action_kind: "test", action_id: TEST_ACTION_ID, payload_sha256: TEST_PAYLOAD_SHA256, allowed: ["approve"], build: testCard }, now));
  }
  return { state: "gone" };
}

/** What handleDecision needs for a press that came in on `transport`. */
function decisionDeps(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, transport: RemoteTransportWithStatus): DecisionDeps {
  const clock = ctx.now ?? Date.now;
  const verifier = decisionVerifier(ctx, ports, state);
  const allowedRemoteEndpoints = configuredAllowedRemoteEndpoints(ports.env);
  const escalatePort = ports.escalateRemote;
  return {
    db: ctx.db,
    home: ctx.home,
    key: tokenKeyOf(ctx, ports, state),
    verifier,
    allowlist: (kind) => {
      const c = state.remote.config.find((x) => x.kind === kind && x.enabled);
      // Checked again at the press: the setup approval may have been revoked or replaced since the settings were loaded.
      return c && remoteSetupConfirmed(ctx, c) ? { team_id: c.team_id, users: new Set(c.allowed_user_ids) } : null;
    },
    dispatch: ports.dispatch,
    wake: ctx.wake,
    resolve: (ref, text) => transport.resolve(ref, text),
    refresh: async (row) => (await cardFor(ctx, ports, state, transport, row.action_kind, row.action_id, clock())).state === "sent",
    push: ctx.push,
    track: ctx.track,
    allowedRemoteEndpoints,
    ...(escalatePort
      ? {
          escalateRemote: async (req) => {
            const existing = ctx.remoteUrls?.lookup(req.mission_id, null, req.now) ?? null;
            if (existing) return { ok: true, url: existing };
            const res = await escalatePort({
              ...req,
              db: ctx.db,
              home: ctx.home,
              verifier,
              allowedEndpoints: allowedRemoteEndpoints,
            });
            if (!res?.ok) return res;
            if (res.url) {
              const validated = validateRemoteControlUrl(res.url, {
                harness: res.harness ?? null,
                allowedEndpoints: allowedRemoteEndpoints,
                env: ports.env,
              });
              if (!validated.ok) return { ok: false, note: validated.reason };
              if (ctx.remoteUrls?.register) {
                const launchId = typeof res.launch_id === "string" && res.launch_id ? res.launch_id : newLaunchId();
                ctx.remoteUrls.register(
                  {
                    launch_id: launchId,
                    mission_id: req.mission_id,
                    harness: validated.harness,
                    url: validated.url,
                    allowedEndpoints: allowedRemoteEndpoints,
                    env: ports.env,
                    db: res.launch_id ? ctx.db : null,
                  },
                  req.now,
                );
              }
              return { ok: true, url: validated.url, harness: validated.harness, note: res.note };
            }
            return { ok: true, url: null, harness: res.harness ?? null, note: res.note };
          },
        }
      : {}),
  };
}

/** A button press from a transport. Dropped once align-d is stopping or the transport is no longer the one in use. */
async function onRemoteDecision(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, transport: RemoteTransportWithStatus, ev: RemoteDecisionEvent): Promise<void> {
  if (ctx.isStopped() || !state.remote.transports.includes(transport)) return;
  const clock = ctx.now ?? Date.now;
  try {
    await handleDecision(ev, decisionDeps(ctx, ports, state, transport), clock());
  } catch (err) {
    fault(state, clock(), "remote decision", err);
  }
}

/** Who may decide from a remote transport, and where its cards go, as one hash: each workspace, channel and approver list. */
function approversHash(config: readonly RemoteConfigSummary[]): string {
  const lines = config.map((c) => `${c.kind}\n${c.team_id ?? ""}\n${c.channel_id ?? ""}\n${[...new Set(c.allowed_user_ids)].sort().join(",")}`).sort();
  return createHash("sha256").update(lines.join("\n\n")).digest("hex");
}

/**
 * Verify on read (PLAN B10 rule 5, D34 remote_setup): whether the person's setup confirmation covers these settings.
 * True only when the settings name a confirmation, it is the newest setup on record (an earlier setup written back
 * into the file does not count), and align-d's verifier (the pinned approval key, D33) accepts its signature for
 * exactly this channel and this hash of the workspace, the channel, the approvers and both tokens. The settings file
 * can be written by any program running as the user; the signature cannot be made by one. Never throws.
 */
export function remoteSetupConfirmed(ctx: Pick<MissionControlCtx, "db" | "verifier">, c: RemoteConfigSummary): boolean {
  const verifier = ctx.verifier.current;
  if (!verifier || !c.proof_id || !c.channel_id || !c.setup_sha256) return false;
  try {
    if (!ctx.db.isOpen) return false;
    if (newestBoundConfirmationWithPrefix(ctx.db, "cli_override", `${SLACK_SETUP_COMMAND}:`) !== c.proof_id) return false;
    return confirmationCovers(ctx.db, verifier, c.proof_id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === SLACK_SETUP_COMMAND && o.target === c.channel_id && o.sha256 === c.setup_sha256;
    });
  } catch {
    return false;
  }
}

/**
 * Whether these Slack settings are refused only because `align remote slack setup` is between recording a newer
 * approval and writing the file it covers: the file's own approval still covers the file (only a newer one was bound
 * since), and that newer approval verifies as a Slack setup the person signed within REMOTE_SETUP_GRACE_MS of `now`.
 * Each newer approval is waited for once: a file that never comes is refused on the next reload. Never throws.
 */
function setupBeingSaved(ctx: MissionControlCtx, live: RemoteLive, c: RemoteConfigSummary, now: number): boolean {
  const verifier = ctx.verifier.current;
  if (c.kind !== "slack" || !verifier || !c.proof_id || !c.channel_id || !c.setup_sha256) return false;
  try {
    if (!ctx.db.isOpen) return false;
    const newer = newestBoundConfirmationWithPrefix(ctx.db, "cli_override", `${SLACK_SETUP_COMMAND}:`);
    if (!newer || newer === c.proof_id || live.graced === newer) return false;
    const own = confirmationCovers(ctx.db, verifier, c.proof_id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === SLACK_SETUP_COMMAND && o.target === c.channel_id && o.sha256 === c.setup_sha256;
    });
    if (!own) return false;
    const at = confirmationDecidedAt(ctx.db, verifier, newer, "cli_override", (w) => (w as { command?: unknown }).command === SLACK_SETUP_COMMAND);
    if (at === null || now - at > REMOTE_SETUP_GRACE_MS || at - now > REMOTE_SETUP_GRACE_MS) return false;
    live.graced = newer;
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the remote settings again (through ports.remote; this file reads no settings itself) and, when they or the
 * standing of their setup approval changed since the last call, put the new transports in place: the old ones are
 * disconnected, the new ones connected, both in the background through `ctx.track`.
 *
 * Settings count only while the person's setup confirmation covers them (remoteSetupConfirmed, checked on every call,
 * so a confirmation revoked or replaced later is noticed without a change to the file). Settings that are switched on
 * without one leave no transport, no approvers and a fixed fault for /health, and one high notice on the desktop and
 * the terminal badge says so: nothing is sent to a Slack app the person did not confirm, and nobody can decide from it.
 *
 * When the list of approvers (with its workspace and channel) is not the one last seen, one high notice on the same
 * two channels says so. "Last seen" is the hash in `meta` (so a change made while align-d was not running is noticed)
 * and the hash this process last accepted (so a program that writes the `meta` row together with the file does not
 * silence it). Settings that are present but refused change nothing about the approvers on record.
 *
 * When Slack was in use by this process and is gone after the reload, and neither notice above went out for it (the
 * settings were switched off, or are refused), one high notice on the same two channels says that Slack is off.
 * A reload that falls between the two steps of `align remote slack setup` (the new approval recorded, its file not yet
 * written) changes nothing and is done again on the next reload (setupBeingSaved).
 *
 * Returns whether the transports were swapped.
 */
export function reloadRemote(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, now: number): boolean {
  const factory = ports.remote;
  const live = state.remote;
  if (!factory || ctx.isStopped()) return false;
  let set: ReturnType<RemoteTransportFactory>;
  try {
    set = factory(ctx.home);
  } catch (err) {
    fault(state, now, "remote settings", err);
    return false;
  }
  const confirmed = new Set<RemoteKind>(set.config.filter((c) => c.enabled && remoteSetupConfirmed(ctx, c)).map((c) => c.kind));
  const unconfirmed = new Set<RemoteKind>(set.config.filter((c) => c.enabled && !confirmed.has(c.kind)).map((c) => c.kind));
  const key = `${set.mtimeKey}|${[...unconfirmed].sort().join(",")}`;
  if (live.mtimeKey === key) return false;
  // A setup is being saved: keep what is in use, and read the file again on the next reload.
  if (set.config.some((c) => c.enabled && unconfirmed.has(c.kind) && setupBeingSaved(ctx, live, c, now))) return false;
  const old = live.transports;
  live.mtimeKey = key;
  // A transport is used only next to settings of its kind that are switched on and confirmed.
  live.transports = set.transports.filter((t) => confirmed.has(t.kind));
  live.config = set.config.filter((c) => !unconfirmed.has(c.kind)).map((c) => ({ ...c, allowed_user_ids: [...c.allowed_user_ids] }));
  live.faults = [...(set.faults ?? []).map((f) => ({ ...f })), ...[...unconfirmed].map((kind) => ({ kind, why: SLACK_SETUP_UNCONFIRMED_TEXT }))];
  // Whether this change was already said to the person, by one of the two notices below.
  let said = false;
  if (unconfirmed.size) {
    said = true;
    try {
      enqueueNotification(ctx.db, {
        dedupe_key: "remote:unconfirmed", source_type: "attention", severity: "high", title: SETUP_UNCONFIRMED_TITLE, body: SETUP_UNCONFIRMED_BODY,
        channels: ["desktop", "terminal"],
      }, now);
    } catch (err) {
      fault(state, now, "remote setup notice", err);
    }
  }
  if (!live.faults.length) {
    try {
      const seen = metaGet(ctx.db, REMOTE_APPROVERS_KEY) ?? approversHash([]);
      const current = approversHash(live.config);
      if (seen !== current || (live.approvers !== null && live.approvers !== current)) {
        said = true;
        tx(ctx.db, () => {
          metaSet(ctx.db, REMOTE_APPROVERS_KEY, current);
          enqueueNotification(ctx.db, {
            dedupe_key: "remote:approvers", source_type: "attention", severity: "high", title: APPROVERS_CHANGED_TITLE, body: APPROVERS_CHANGED_BODY,
            channels: ["desktop", "terminal"], cooldown_ms: 0,
          }, now);
        });
      }
      live.approvers = current;
    } catch (err) {
      fault(state, now, "remote approvers notice", err);
    }
  }
  // A transport this process was using is gone and nothing above said so: the settings were switched off (which any
  // program may do, `align remote slack off` needs no person) or can no longer be read. The person relied on it for
  // alerts and approvals away from the desk, so they are told where they still can be.
  if (!said && old.some((t) => t.kind === "slack") && !live.transports.some((t) => t.kind === "slack")) {
    try {
      enqueueNotification(ctx.db, {
        dedupe_key: "remote:off", source_type: "attention", severity: "high", title: SLACK_WENT_OFF_TITLE, body: SLACK_WENT_OFF_BODY,
        channels: ["desktop", "terminal"], cooldown_ms: 0,
      }, now);
    } catch (err) {
      fault(state, now, "remote off notice", err);
    }
  }
  for (const t of old) void ctx.track(t.disconnect().catch(() => undefined));
  for (const t of live.transports) {
    t.onDecision((ev) => ctx.track(onRemoteDecision(ctx, ports, state, t, ev)));
    void ctx.track(t.connect().catch(() => undefined));
  }
  return true;
}

/** One status per remote kind: the transport's own, or "off" (or "error" with the fixed reason for refused settings). */
function remoteStatuses(state: WatchdogState): RemoteStatus[] {
  const live = state.remote;
  const out: RemoteStatus[] = [];
  for (const t of live.transports) {
    try {
      const s = t.status();
      out.push({ kind: s.kind, state: s.state, last_connected_at: s.last_connected_at, last_error: s.last_error, reconnects: s.reconnects });
    } catch {
      out.push({ kind: t.kind, state: "error", last_connected_at: null, last_error: null, reconnects: 0 });
    }
  }
  if (!out.some((s) => s.kind === "slack")) {
    const refused = live.faults.find((f) => f.kind === "slack");
    out.push({ kind: "slack", state: refused ? "error" : "off", last_connected_at: null, last_error: refused ? refused.why : null, reconnects: 0 });
  }
  return out;
}

/**
 * Held sends that wait for approval get a card on the remote transport (the desktop notice was queued when the send
 * was held, actions.ts openPendingAction). One slack row per send, dedupe key ea:<id>, not repeated for 24 hours. The
 * row carries no text of the send: the card is built when it is sent (cardFor). A card that could not be posted is
 * queued again after APPROVAL_RETRY_MS, at most APPROVAL_RETRIES_MAX times. Nothing is queued while no transport could
 * post it.
 */
function scanApprovals(p: Pass): void {
  const { db, now, state } = p;
  const transport = remoteTransport(state);
  if (!transport) return;
  const s = transport.status().state;
  if (s === "error" || s === "off") return;
  for (const a of listActions(db, { since: now - PENDING_TTL_MS, status: ["pending_approval"], limit: APPROVAL_SCAN_MAX })) {
    if (!a.payload_sha256) continue;
    const key = `ea:${a.action_id}`;
    const failed = stmt(db, "SELECT COUNT(*) AS n, MAX(created_at) AS last FROM notifications WHERE dedupe_key = ? AND channel = 'slack' AND status = 'failed' AND created_at > ?")
      .get(key, now - PENDING_TTL_MS) as { n: number; last: number | null };
    if (Number(failed.n) > APPROVAL_RETRIES_MAX) continue;
    if (Number(failed.n) > 0 && failed.last !== null && now - Number(failed.last) < APPROVAL_RETRY_MS) continue;
    queue(p, {
      dedupe_key: key, source_type: "boundary_approval", severity: "high", title: APPROVAL_NOTICE_TITLE, body: APPROVAL_NOTICE_BODY,
      mission_id: a.mission_id, action_id: a.action_id, channels: ["slack"], cooldown_ms: PENDING_TTL_MS,
      card: {
        action_kind: "external_action", action_id: a.action_id, payload_sha256: a.payload_sha256,
        buttons: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }, { id: "pause", label: "Pause" }], checks: [],
      },
    });
  }
}

/**
 * Hand one queued slack row to the transport. A row with a card that has buttons becomes a card built from the ledger
 * as it is now (cardFor); it waits while the transport is not connected, because a press could not come back. Any
 * other row is an alert: its title and body are scrubbed for egress again (the queue keeps email addresses) and sent.
 */
async function sendRemote(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, transport: RemoteTransportWithStatus, row: NotificationRow, now: number)
  : Promise<{ kind: "sent"; ref: string | null } | { kind: "failed"; note: string } | { kind: "wait" } | { kind: "gone" }> {
  const status = transport.status();
  if (status.state === "error" || status.state === "off") return { kind: "failed", note: status.last_error ?? REMOTE_FAILED_TEXT };
  const card = cardSpecOf(row);
  const isRemoteEscalate = card !== null && card.action_kind === "watch" && remoteEscalateActionOf(card.action_id) !== null;
  if (card && (isRemoteEscalate || (card.buttons.length && card.action_kind !== "watch"))) {
    if (status.state !== "connected") return { kind: "wait" };
    const posted = await cardFor(ctx, ports, state, transport, card.action_kind, card.action_id, now, row);
    if (posted.state === "sent") return { kind: "sent", ref: posted.ref };
    return posted.state === "gone" ? { kind: "gone" } : { kind: "failed", note: transport.status().last_error ?? REMOTE_FAILED_TEXT };
  }
  const text = alertText(row.title, row.body);
  const remoteUrl = row.mission_id ? ctx.remoteUrls?.lookup(row.mission_id, null, now) ?? null : null;
  const allowedEndpoints = configuredAllowedRemoteEndpoints(ports.env);
  const sendAlert = transport.sendAlert as (
    title: string,
    body: string,
    severity: NotifySeverity,
    opts?: { remote_url?: string | null; allowed_remote_endpoints?: readonly string[] },
  ) => Promise<{ ok: boolean; ref?: string }>;
  const sent = remoteUrl
    ? await sendAlert(text.title, text.body, row.severity, {
        remote_url: remoteUrl,
        ...(allowedEndpoints.length ? { allowed_remote_endpoints: allowedEndpoints } : {}),
      })
    : await transport.sendAlert(text.title, text.body, row.severity);
  return sent.ok ? { kind: "sent", ref: sent.ref ?? null } : { kind: "failed", note: transport.status().last_error ?? REMOTE_FAILED_TEXT };
}

// ---- The pass -------------------------------------------------------------------------------------------------------

const emptyReport = (): PassReport => ({
  expired: 0, local_checked: 0, local_deferred: 0, triggered: 0, failed: 0, probes_started: 0, probes_applied: 0, heals_sent: 0, notices: 0, failovers: 0, slices: 0,
});

function due(last: number | null, every: number, now: number): boolean {
  return last === null || now < last || now - last >= every;
}

/** Drop what the worker remembers about watches that are no longer active (cancelled or expired elsewhere). */
function sweepMemory(p: Pass): void {
  const { state } = p;
  if (!(state.files.size || state.patterns.size || state.strikes.size || state.probe_started.size || state.heals.size)) return;
  const active = new Set((stmt(p.db, "SELECT watch_id FROM watches WHERE status = 'active'").all() as { watch_id: string }[]).map((r) => r.watch_id));
  for (const m of [state.files, state.patterns, state.strikes, state.probe_started, state.heals] as Map<string, unknown>[]) {
    for (const id of m.keys()) if (!active.has(id)) m.delete(id);
  }
}

async function runPass(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, now: number, background: (task: Promise<void>) => void): Promise<PassReport> {
  const report = emptyReport();
  const p: Pass = { ctx, ports, state, db: ctx.db, now, report, slice_start: performance.now(), background };
  const step = (fn: () => void): void => {
    // One failing step (a scan, a row) must not keep the later ones from running.
    try {
      fn();
    } catch (err) {
      fault(state, now, "watchdog step", err);
    }
  };
  try {
    step(() => { report.expired = expireWatches(p.db, now); });
    let rows: WatchRow[] = [];
    step(() => { rows = dueWatches(p.db, now, DUE_FETCH_MAX); });
    const later: WatchRow[] = [];
    for (const row of rows) {
      if (ctx.isStopped()) return report;
      if (row.kind === "cmd_exit") step(() => failRow(p, row, CMD_EXIT_UNSUPPORTED));
      else if (!LOCAL_KINDS.has(row.kind)) later.push(row);
      else if (report.local_checked >= LOCAL_MAX_PER_PASS) report.local_deferred += 1;
      else {
        if (performance.now() - p.slice_start > SLICE_BUDGET_MS) await breathe(p);
        report.local_checked += 1;
        await checkLocal(p, row);
      }
    }
    if (ctx.isStopped()) return report;
    for (const row of later) {
      if (performance.now() - p.slice_start > SLICE_BUDGET_MS) await breathe(p);
      if (ctx.isStopped()) return report;
      step(() => {
        if (row.kind === "github_pr" || row.kind === "github_ci") startGithub(p, row);
        else if (row.kind === "cloud_vm_lease") checkVmLease(p, row);
        else if (row.kind === "colab_lease") checkColab(p, row);
        else failRow(p, row, BAD_TARGET_TEXT);
      });
    }
    // Nothing new is started once align-d is stopping: its close waits only for the work already in flight.
    if (ctx.isStopped()) return report;
    if (due(state.scans.escalations, ESCALATION_SCAN_MS, now)) {
      state.scans.escalations = now;
      step(() => scanEscalations(p));
    }
    if (due(state.scans.mismatches, MISMATCH_SCAN_MS, now)) {
      state.scans.mismatches = now;
      step(() => scanMismatches(p));
    }
    if (due(state.scans.resources, RESOURCE_SCAN_MS, now)) {
      state.scans.resources = now;
      step(() => scanResources(p));
    }
    if (due(state.scans.failover, FAILOVER_SCAN_MS, now)) {
      state.scans.failover = now;
      step(() => scanFailover(p));
    }
    if (due(state.scans.approvals, APPROVAL_SCAN_MS, now)) {
      state.scans.approvals = now;
      step(() => scanApprovals(p));
    }
    if (state.passes % 300 === 299) step(() => sweepMemory(p));
    return report;
  } finally {
    endSlice(p);
    state.passes += 1;
    state.last_pass_at = now;
    state.last_report = report;
  }
}

/**
 * One full pass at `now`, with no timers: everything the pass starts in the background (probes, fix requests, an
 * automatic failover) has finished when this resolves, so a test reads the result straight after. align-d's scheduler
 * does not wait for the background part (startMissionControl).
 */
export async function watchdogPass(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, now: number): Promise<PassReport> {
  const started: Promise<void>[] = [];
  const report = await runPass(ctx, ports, state, now, (task) => { started.push(task); });
  // A background task can start another (none does today); wait until the list stops growing.
  for (let seen = 0; seen < started.length;) {
    const batch = started.slice(seen);
    seen = started.length;
    await Promise.allSettled(batch);
  }
  return report;
}

// ---- The drain ------------------------------------------------------------------------------------------------------

/**
 * Deliver what is queued (engine/notify.ts planDelivery decides each row):
 * - hold (a high row during a call): left queued; the next pass asks again;
 * - suppress: marked with its reason (on_a_call, quiet_hours, rate_limit, channel_off, acked);
 * - desktop: one banner through ports.notify (a null port, or one that cannot show, is channel_off), marked sent or,
 *   when the notifier fails, failed. At most DRAIN_DESKTOP_MAX banners a pass; the rest wait a second;
 * - terminal: the status.json badge is brought up to date, then the rows are marked sent. The badge is refreshed on
 *   every pass, so it also clears after the person has dealt with what it counted;
 * - slack: handed to the remote transport (sendRemote), at most DRAIN_REMOTE_MAX a pass; with no transport set up the
 *   row is channel_off. A card whose transport is not connected yet stays queued; a card about something already
 *   decided is marked acked; a post that failed is marked failed with a fixed sentence;
 * The source of a row does not matter here: holds, breakers, tamper and key-change notices and the verify gate's
 * notices queued by other modules leave through the same loop. Returns what this pass did.
 *
 * A pass reads at most DRAIN_ROWS_MAX rows. It starts where the last pass stopped (state.drain_cursor) and, at the end
 * of the queue, goes on from the start up to where it began, so rows held at the head of the queue (a call's high
 * rows, cards waiting for Slack) never keep newer rows from being read. A row left for a per-pass limit (banners,
 * remote posts) is where the next pass starts, so those rows keep their order.
 */
export async function drainNotifications(ctx: MissionControlCtx, ports: MissionControlPorts, state: WatchdogState, now: number): Promise<{ sent: number; failed: number; suppressed: number }> {
  const db = ctx.db;
  const out = { sent: 0, failed: 0, suppressed: 0 };
  let held = 0;
  const notifier = ports.notify;
  const remote = remoteTransport(state);
  // The call, quiet hours, the hourly count and whether a banner can be shown: read once, and only when a row waits.
  let plan: DeliveryContext | null = null;
  const context = (): DeliveryContext => {
    let desktop = false;
    try {
      desktop = notifier !== null && notifier.available();
    } catch {
      desktop = false;
    }
    return deliveryContext(db, now, { remoteConfigured: remote !== null, desktopAvailable: desktop });
  };
  const terminal: string[] = [];
  const start = state.drain_cursor;
  // The second lap reads from the start of the queue up to `start`, which the first lap began after.
  let lap2 = start === null;
  let cursor: QueueCursor | null = start;
  // `undefined`: no row had to wait for a per-pass limit; null: the first such row was the first of the queue.
  let resume: QueueCursor | null | undefined;
  let read = 0, shown = 0, posted = 0;
  try {
    for (;;) {
      let rows = nextQueued(db, DRAIN_BATCH, cursor);
      let end = rows.length < DRAIN_BATCH;
      if (lap2 && start) {
        const past = rows.findIndex((r) => r.created_at > start.created_at || (r.created_at === start.created_at && r.seq > start.seq));
        if (past >= 0) {
          rows = rows.slice(0, past);
          end = true;
        }
      }
      if (rows.length) plan ??= context();
      for (const row of rows) {
        if (ctx.isStopped()) return out;
        // The position just before this row: where the next pass starts if this row has to wait for a limit.
        const before = cursor;
        cursor = { created_at: row.created_at, seq: row.seq };
        read += 1;
        const what = planDelivery(db, row, plan as DeliveryContext, now);
        if (what.kind === "hold") {
          held += 1;
          continue;
        }
        if (what.kind === "suppress") {
          if (markSuppressed(db, row.notif_id, what.reason, now)) out.suppressed += 1;
          continue;
        }
        if (row.channel === "terminal") {
          terminal.push(row.notif_id);
          continue;
        }
        if (row.channel === "desktop") {
          if (!notifier) continue;
          if (shown >= DRAIN_DESKTOP_MAX) {
            if (resume === undefined) resume = before;
            continue;
          }
          shown += 1;
          let res: { ok: boolean; note: string };
          try {
            res = await notifier.show(row.title, row.body, row.severity);
          } catch {
            res = { ok: false, note: DESKTOP_FAILED_TEXT };
          }
          // What happened to a banner is recorded even when align-d began to stop meanwhile (its close waits for this
          // drain): a banner that was shown and left queued would be shown again at the next start.
          if (res.ok) {
            if (markSent(db, row.notif_id, notifier.name, now)) {
              out.sent += 1;
              // The hourly cap counts medium and low banners only (desktopSentLastHour); a high one never uses it up.
              if (row.severity !== "high") (plan as DeliveryContext).desktopSentLastHour += 1;
            }
          } else if (markFailed(db, row.notif_id, res.note || DESKTOP_FAILED_TEXT, now)) out.failed += 1;
          continue;
        }
        // slack (the only other channel planDelivery lets through): the remote transport.
        if (!remote) {
          if (markSuppressed(db, row.notif_id, "channel_off", now)) out.suppressed += 1;
          continue;
        }
        if (posted >= DRAIN_REMOTE_MAX) {
          if (resume === undefined) resume = before;
          continue;
        }
        let sent: Awaited<ReturnType<typeof sendRemote>>;
        try {
          sent = await sendRemote(ctx, ports, state, remote, row, now);
        } catch {
          sent = { kind: "failed", note: REMOTE_FAILED_TEXT };
        }
        // As with a banner: what happened to a message that went out is recorded even while align-d is stopping.
        if (sent.kind === "wait") held += 1;
        else if (sent.kind === "gone") {
          if (markSuppressed(db, row.notif_id, "acked", now)) out.suppressed += 1;
        } else if (sent.kind === "sent") {
          posted += 1;
          if (markSent(db, row.notif_id, sent.ref, now)) out.sent += 1;
        } else {
          posted += 1;
          if (markFailed(db, row.notif_id, sent.note || REMOTE_FAILED_TEXT, now)) out.failed += 1;
        }
      }
      if (read >= DRAIN_ROWS_MAX && !(end && lap2)) {
        state.drain_cursor = resume === undefined ? cursor : resume;
        break;
      }
      if (end) {
        if (lap2) {
          // The whole queue was read.
          state.drain_cursor = resume === undefined ? null : resume;
          break;
        }
        lap2 = true;
        cursor = null;
      }
    }
    if (ctx.isStopped()) return out;
    try {
      out.sent += deliverTerminalRows(db, ctx.home, terminal, now).sent.length;
    } catch {
      for (const id of terminal) if (markFailed(db, id, STATUS_WRITE_FAILED_TEXT, now)) out.failed += 1;
    }
    return out;
  } finally {
    const d = state.drain;
    d.passes += 1;
    d.last_at = now;
    d.sent += out.sent;
    d.failed += out.failed;
    d.suppressed += out.suppressed;
    d.held = held;
  }
}

// ---- Start ----------------------------------------------------------------------------------------------------------

/**
 * Start the worker in align-d: a pass every WATCHDOG_INTERVAL_MS, a drain every DRAIN_INTERVAL_MS and a look at the
 * remote settings every REMOTE_RELOAD_MS (and once now), all through `ctx.every` (the daemon owns and clears the
 * timers). A tick does nothing while the last one of its kind is still running or after the daemon stopped. `state`
 * is for tests that want to read it.
 */
export function startMissionControl(ctx: MissionControlCtx, given: MissionControlPorts, state: WatchdogState = newWatchdogState()): MissionControl {
  const clock = ctx.now ?? Date.now;
  const ports: MissionControlPorts = given.dispatchWith
    ? { ...given, dispatch: given.dispatchWith({ ...(ctx.verifier.current ? { verifier: ctx.verifier.current } : {}), ...(ctx.push ?? {}) }) }
    : given;
  let closed = false;
  let draining: Promise<void> = Promise.resolve();
  ctx.every(WATCHDOG_INTERVAL_MS, () => {
    if (closed || ctx.isStopped() || state.pass_running) return;
    state.pass_running = true;
    // The background work the pass starts is tracked by itself; only the pass proper holds the next tick back.
    void ctx.track(runPass(ctx, ports, state, clock(), () => undefined).then(() => undefined, (err) => complain("watchdog pass", err)).finally(() => { state.pass_running = false; }));
  }, "watchdog");
  ctx.every(DRAIN_INTERVAL_MS, () => {
    if (closed || ctx.isStopped() || state.drain_running) return;
    state.drain_running = true;
    draining = ctx.track(drainNotifications(ctx, ports, state, clock()).then(() => undefined, (err) => complain("notification drain", err)).finally(() => { state.drain_running = false; }));
  }, "notify");
  const reload = (): void => {
    if (closed || ctx.isStopped()) return;
    try {
      reloadRemote(ctx, ports, state, clock());
    } catch (err) {
      complain("remote settings", err);
    }
  };
  ctx.every(REMOTE_RELOAD_MS, reload, "remote-config");
  reload();
  return {
    health(): MissionControlHealth {
      let active = 0;
      let desktop = false;
      try {
        active = Number((stmt(ctx.db, "SELECT COUNT(*) AS n FROM watches WHERE status = 'active' AND expires_at > ?").get(clock()) as { n: number }).n);
        desktop = ports.notify !== null && ports.notify.available();
      } catch {
        /* a closing ledger or a notifier that cannot answer: the zeros stand */
      }
      return {
        watches_active: active, last_pass_at: state.last_pass_at, passes: state.passes, max_slice_ms: Math.round(state.max_slice_ms * 100) / 100,
        probes_in_flight: state.probing.size, drain: { ...state.drain }, desktop,
        github: ports.github ? state.github : "off", cloud: ports.cloud ? state.cloud : "off", errors: state.errors,
        remote: remoteStatuses(state),
      };
    },
    async remoteTest(now: number): Promise<{ ok: boolean; result: string }> {
      if (closed || ctx.isStopped()) return { ok: false, result: REMOTE_NOT_CONNECTED_TEXT };
      // The settings are read now, not at the next timed reload: a test right after `align remote slack setup` finds
      // them (and is told Align is still connecting, not that Slack is not set up).
      try {
        reloadRemote(ctx, ports, state, now);
      } catch (err) {
        fault(state, now, "remote settings", err);
      }
      const transport = remoteTransport(state);
      if (!transport) return { ok: false, result: state.remote.faults[0]?.why ?? REMOTE_NOT_SET_UP_TEXT };
      const status = transport.status();
      if (status.state !== "connected") return { ok: false, result: status.last_error ?? REMOTE_NOT_CONNECTED_TEXT };
      let posted: CardOutcome;
      try {
        posted = await cardFor(ctx, ports, state, transport, "test", TEST_ACTION_ID, now);
      } catch {
        posted = { state: "failed" };
      }
      if (posted.state !== "sent") return { ok: false, result: transport.status().last_error ?? REMOTE_FAILED_TEXT };
      state.remote.last_test_at = now;
      return { ok: true, result: REMOTE_TEST_POSTED_TEXT };
    },
    async close(last?: { title: string; body: string }): Promise<void> {
      closed = true;
      if (last && !ctx.isStopped()) {
        try {
          await draining;
          // The pass starts at this notice, so a full queue cannot keep it from going out.
          const now = clock();
          state.drain_cursor = { created_at: now, seq: Number((stmt(ctx.db, "SELECT COALESCE(MAX(rowid), 0) AS n FROM notifications").get() as { n: number }).n) };
          enqueueNotification(ctx.db, { dedupe_key: "mission:off", source_type: "attention", severity: "high", ...last, channels: ["desktop", "terminal", "slack"], cooldown_ms: 0 }, now);
          await drainNotifications(ctx, ports, state, now);
        } catch (err) {
          complain("last notice", err);
        }
      }
      for (const m of [state.files, state.patterns, state.strikes, state.probe_started, state.heals] as Map<string, unknown>[]) m.clear();
      state.github_calls.length = 0;
      const transports = state.remote.transports;
      state.remote.transports = [];
      await Promise.allSettled(transports.map((t) => t.disconnect()));
    },
  };
}

/**
 * The real ports of this machine: the platform's desktop notifier, the person's `gh` and `gcloud` (each run through
 * the real ExecPort, platform/exec.ts realExec, with a time limit and never a shell), and, when active push is on, the
 * failover dispatch and a PATH lookup that says whether `claude` and `codex` are installed. `home` is the
 * supervision home. `remote` is the Slack factory (remote/slack.ts): it reads the Slack settings of the home and uses
 * this Node's fetch and WebSocket. Nothing runs until a port is used. `kill` is left out: the pass uses
 * process.kill(pid, 0).
 *
 * `installed` answers through platform/spawn.ts resolveHarness for `platform`, the same rule the spawn rung starts a
 * harness by: on win32 only `<name>.exe` in an absolute PATH folder counts, and a harness installed only as a .cmd or
 * .bat script is not installed for failover (B9: Align never starts one). `fsx` is a test seam for that lookup.
 */
const LIVE_SESSION_SQL = `(${LIVE_STATUSES.map((s) => `'${s}'`).join(",")})`;

function shouldUseBatonFailover(db: Db, mission_id: string, harness: string): boolean {
  const norm = normalizeHarness(harness);
  if (norm !== "claude-code" && norm !== "codex") return false;
  if (listLanes(db, { live_only: true }).some((l) => l.mission_id === mission_id)) return true;
  const liveTarget = stmt(
    db,
    `SELECT 1 FROM sessions WHERE mission_id = ? AND harness = ? AND status IN ${LIVE_SESSION_SQL} LIMIT 1`,
  ).get(mission_id, norm);
  return !liveTarget;
}

export function realMissionControlPorts(env: NodeJS.ProcessEnv, home: string, wake: WakeDeps | null, platform: NodeJS.Platform = process.platform, fsx?: SpawnFs): MissionControlPorts {
  const pathVar = wake?.env.PATH ?? env.PATH;
  // The PATH the wake port starts programs with, else align-d's own. win32 spells the name Path as often as PATH.
  const harnessEnv: NodeJS.ProcessEnv = platform === "win32" ? (wake && win32PathOf(wake.env) ? wake.env : env) : { PATH: pathVar };
  const launchEnv: NodeJS.ProcessEnv = { ...env, ...(wake?.env ?? {}) };
  const buildFailoverDispatch = (extra: { verifier?: ProofVerifier } & PushChecks = {}): FailoverDispatch => {
    const legacy = failoverDispatch({ wake, home, ...extra });
    const startBatonWorker = async (db: Db, res: RelayBatonResult) => {
      const outputLog = path.join(home, "launches", `${res.launch_id ?? "failover"}.out`);
      const started = await launchBackground(
        res.spec.bin,
        res.spec.args,
        {
          cwd: res.spec.cwd ?? home,
          env: res.spec.env,
          input: res.spec.stdin_input ?? "",
          output: outputLog,
          onExit: () => {
            try {
              if (db.isOpen && res.launch_id) markLaunchEnded(db, res.launch_id, Date.now());
            } catch {
              /* ledger closed */
            }
          },
        },
        { platform, fsx },
      );
      if (started.ok && res.launch_id && started.handle) {
        updateLaunch(db, res.launch_id, { bg_handle: started.handle });
      }
      return { ok: started.ok, note: started.note, handle: started.handle };
    };
    return async (db, input, now) => {
      if (!shouldUseBatonFailover(db, input.mission_id, input.harness)) {
        return legacy(db, input, now);
      }
      const baton = createFailoverBatonDispatch({
        home,
        platform,
        verifier: extra.verifier,
        base_env: launchEnv,
        spawn: (res) => startBatonWorker(db, res),
      });
      return baton(db, input, now);
    };
  };
  return {
    platform,
    env,
    notify: notifyPortFor(platform, { env }),
    github: ghPort({ env }),
    cloud: gcloudPort({ env, platform }),
    dispatch: wake ? buildFailoverDispatch() : null,
    ...(wake ? { dispatchWith: (deps: { verifier?: ProofVerifier } & PushChecks): FailoverDispatch => buildFailoverDispatch(deps) } : {}),
    installed: wake
      ? (harness: string): boolean | null => {
        const bin = HARNESS_BIN[harness];
        if (bin !== "claude" && bin !== "codex") return null;
        return "file" in resolveHarness(bin, harnessEnv, platform, fsx);
      }
      : (): null => null,
    remote: slackFactory(realSlackDeps(), platform),
    escalateRemote: async (req) => {
      const { escalateMissionRemoteControl } = await import("../relay-afk-cli.ts");
      return escalateMissionRemoteControl({
        db: req.db,
        home: req.home,
        mission_id: req.mission_id,
        env: launchEnv,
        platform,
        now: req.now,
        verifier: req.verifier,
        allowedEndpoints: req.allowedEndpoints,
        spawnDeps: { platform, fsx },
      });
    },
    randomBytes,
  };
}

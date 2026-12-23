// Mission Control thresholds: every number the audit, the breakers, the Proof Gate, the locks, the watchdog and the
// dispatcher share lives here, so a threshold is declared once. Times are milliseconds, money is US dollars.
//
// This module imports nothing. It is loaded on hook paths (the span compactor), so it must stay import-light.

/** Edits to one file in a span with no passing check in between: nudge at THRASH_NUDGE, alert at THRASH_ALERT. */
export const THRASH_NUDGE = 4, THRASH_ALERT = 6;

/** Polling commands (sleep or wait loops) in a span: nudge, alert, and the window they are counted over. */
export const POLL_NUDGE = 5, POLL_ALERT = 10, POLL_WINDOW_MS = 15 * 60_000;

/**
 * Prompt tokens at which a session's context counts as bloated. Same value as COMPACT_RECOMMENDED_TOKENS in
 * engine/brief.ts (500,000); copied rather than re-exported because brief.ts pulls the detectors, filters, rollups and
 * status code into any module that imports it, and this module is imported on the hook path. A test asserts the two
 * stay equal. The ALIGN_COMPACT_WARN_TOKENS override applies where brief.ts reads it (compactAt), not to this constant.
 */
export const BLOAT_TOKENS = 500_000;

/** The longest log line `align audit` reads, in bytes: a reply or a file written in one piece can pass the 512 KiB that
 *  the background service reads. A longer one is skipped and counted. */
export const AUDIT_LINE_MAX_BYTES = 32 * 1024 * 1024;

/** A Codex transcript above this size counts as context bloat. */
export const BLOAT_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

/** An exploration span that cost more than this on a frontier model is reported. */
export const EXPLORATION_FRONTIER_USD = 3;

/** Frontier spend per active day from one temp folder group above this is a high leak. */
export const TEMP_BURN_USD_PER_DAY = 5;

/** Free disk space is low below this percent of the disk or below this many bytes. */
export const DISK_LOW_PCT = 15, DISK_LOW_BYTES = 40e9;

/** How often align-d writes a resources snapshot. */
export const RESOURCES_INTERVAL_MS = 15 * 60_000;

/** Proof Gate: bounces per stop sequence, and the size of the stored failure tail. */
export const PROOF_GATE_MAX_BOUNCES = 3, VERIFY_TAIL_LINES = 10, VERIFY_TAIL_BYTES = 1024;

/**
 * Proof Gate (D51): a bounce sequence ends when the session's next code edit after the last hold follows at least this
 * long with no tool activity, so a bounce the hook client dropped does not carry into the next task.
 */
export const PROOF_GATE_IDLE_RESET_MS = 5 * 60_000;

/** Longest Mission Pass a person can grant. */
export const MISSION_PASS_MAX_MS = 24 * 3_600_000;

/** Scope modes an agent sets: default and longest lifetime. */
export const AGENT_MODE_TTL_DEFAULT_MS = 2 * 3_600_000, AGENT_MODE_TTL_MAX_MS = 24 * 3_600_000;
/** Live scope mode rows agents (agent_mcp, agent_cli) may hold at one target; setMode refuses one more. */
export const AGENT_MODE_ROWS_MAX = 16;

/** A held send waits this long for approval; an approval is good for one retry within APPROVED_TTL_MS. */
export const PENDING_TTL_MS = 24 * 3_600_000, APPROVED_TTL_MS = 30 * 60_000;

/** Lifetime of a one-use token on a phone approval card. */
export const REMOTE_TOKEN_TTL_MS = 5 * 60_000;

/** Automatic fix attempts for a failing CI watch: per commit and in total. */
export const AUTO_HEAL_MAX_PER_SHA = 2, AUTO_HEAL_MAX_TOTAL = 4;

/** Worker sessions Align may start: per day, and live at once per mission. */
export const SPAWN_MAX_PER_DAY = 10, SPAWN_MAX_LIVE_PER_MISSION = 2;

/** How often align-d checks that no lock row was removed or changed outside Align. */
export const LOCK_WATCH_INTERVAL_MS = 1_000;

/**
 * A scope_modes row that ended (inactive, ended, or past its own end time) this long ago is pruned (compactor.ts), and
 * the lock watch lets such a row leave its snapshot when it is gone instead of putting it back.
 */
export const SCOPE_MODE_RETENTION_MS = 90 * 24 * 60 * 60_000;

/** Messages one agent session sends another: longest steer text, and the per-sender rate limit. */
export const PEER_STEER_MAX_CHARS = 4_000, PEER_MSG_PER_WINDOW = 10, PEER_MSG_WINDOW_MS = 10 * 60_000;

/** Longest end time a lock set on Windows may have. */
export const WIN32_LOCK_TTL_MAX_MS = 30 * 24 * 3_600_000;

/** A dispatch whose worker could not be started is delivered to a matching live session within this time. */
export const DEFERRED_DISPATCH_TTL_MS = 24 * 3_600_000;

/**
 * align-d's Mission Control loops: how often the tailer looks for new Codex rollouts (so a new thread has a session row,
 * and can be steered, within about 2 s of its file), and how often stale handoff packets are rebuilt and the dispatch
 * tick runs.
 */
export const CODEX_DISCOVER_MS = 2_000, MISSION_LOOP_MS = 2_000;

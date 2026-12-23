// `align sent --external | --mission <id> | --window 24h|7d|30d | --pending [--json]` (PLAN PR 4 task 8, D23, spec
// 5.5 and 6.1): the External Action Ledger in the terminal. Every email, chat message, pull request, push, Drive file,
// package and cloud machine an agent sent, drafted, had held for the person's approval, had blocked, or that failed,
// newest first, with receipts: columns time | channel | status | target | summary | receipt, at most SENT_ROWS_MAX
// rows. --pending lists only what still waits (held for approval, or approved and not yet used) with the exact
// `align approve-action <id>` command for each held send.
//
// Routing (D23): src/cli.ts sends `align sent` here only when one of the ledger flags is present (mc-cli.ts
// sentLedgerFlags); plain `align sent` and every v3 flag stay the v3 receipt byte for byte. --show belongs to the v3
// receipt, so --show with a ledger flag is a usage error. When v3 is off and the ledger has rows, plain `align sent`
// gets one stderr line first (sentLedgerHint); its stdout and exit code do not change.
//
// Read only: the ledger (<supervision home>/align.db) is opened with openDbReadOnly and never created or upgraded.
// Targets, summaries and receipts were written from agent calls: they are shown with control characters removed,
// secrets redacted and clipped. Exit codes: 0 ok, 1 the ledger cannot be read, 2 usage.
import fs from "node:fs";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { hasTable, openDbReadOnly, stmt, type Db } from "./db/open.ts";
import { listActionsByResult, resultAt, type ActionRow, type ActionStatus } from "./engine/actions.ts";
import { APPROVED_TTL_MS, PENDING_TTL_MS } from "./engine/mc-thresholds.ts";
import { getMission, MISSION_ID } from "./engine/missions.ts";
import { redactSecrets, stripUnsafeText } from "./engine/text-checks.ts";
import type { McIo } from "./mc-cli.ts";
import { layout } from "./paths.ts";
import { serviceOffNote, type ServiceOff } from "./service-off.ts";
import { v3Home } from "./v3/config.ts";

export interface SentDeps {
  /** Default process.stdout and process.stderr. */
  readonly io?: McIo;
  /** The clock windows are measured from (default Date.now). */
  readonly now?: () => number;
  /** align-d is off, so newer sends are missing (mc-cli.ts). */
  readonly serviceOff?: ServiceOff | null;
}

/** The windows `--window` takes, by name. */
export const SENT_WINDOWS: Readonly<Record<string, number>> = Object.freeze({ "24h": 24 * 3_600_000, "7d": 7 * 24 * 3_600_000, "30d": 30 * 24 * 3_600_000 });
/** The window when none is given. */
export const SENT_DEFAULT_WINDOW = "7d";
/** Most rows one listing prints. */
export const SENT_ROWS_MAX = 200;
/** The stderr line plain `align sent` prints first when v3 is off and the ledger has rows (D23 row in (d)). */
export const SENT_LEDGER_HINT = "Sends and pushes recorded by Mission Control: align sent --external.";
/** What --pending shows: held for the person, or approved and waiting for the agent's one retry. */
const WAITING: readonly ActionStatus[] = ["pending_approval", "approved"];

const STATUS_WORDS: Readonly<Record<ActionStatus, string>> = {
  drafted: "drafted", pending_approval: "held for approval", approved: "approved", sent: "sent", unconfirmed: "unconfirmed",
  blocked: "blocked", failed: "failed", denied: "denied", expired: "expired",
};

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };

/** Agent-written text as the person is shown it: one plain line, secrets redacted, clipped to n characters. */
function shown(s: unknown, n: number): string {
  const t = stripUnsafeText(redactSecrets(stripUnsafeText(String(s ?? ""), false)), false).replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

const when = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

class Usage extends Error {}

interface SentArgs {
  external: boolean;
  pending: boolean;
  json: boolean;
  mission: string | null;
  window: string | null;
}

/** The options the ledger view takes: flags and single-value options, with one or two dashes and an inline =value. */
const SENT_FLAGS = new Set(["external", "pending", "json"]);
const SENT_ONE = new Set(["mission", "window"]);
/** The v3 receipt's options: never mixed with a ledger flag (D23). */
const V3_SENT_OPTIONS = new Set(["show", "share-card", "branch", "since", "conversation"]);

function parseSent(argv: readonly string[]): SentArgs {
  const out: SentArgs = { external: false, pending: false, json: false, mission: null, window: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-") || a === "-") throw new Usage(`align sent takes no words in the ledger view (got ${shown(a, 40)}).`);
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (V3_SENT_OPTIONS.has(name)) {
      throw new Usage(`--${name} belongs to the list of transfers (plain align sent), so it cannot be used with --external, --mission, --window or --pending.`);
    }
    if (SENT_FLAGS.has(name)) {
      if (inline !== undefined) throw new Usage(`--${name} takes no value.`);
      const key = name as "external" | "pending" | "json";
      if (out[key]) throw new Usage(`--${name} was given twice.`);
      out[key] = true;
      continue;
    }
    if (!SENT_ONE.has(name)) throw new Usage(`Unknown option ${shown(a, 40)}.`);
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new Usage(`--${name} needs a value.`);
      value = argv[++i];
    }
    const key = name as "mission" | "window";
    if (out[key] !== null) throw new Usage(`--${name} was given twice.`);
    out[key] = value;
  }
  if (out.window !== null && !Object.hasOwn(SENT_WINDOWS, out.window)) {
    throw new Usage(`--window takes 24h, 7d or 30d (got ${shown(out.window, 20)}).`);
  }
  if (out.mission !== null && !MISSION_ID.test(out.mission)) throw new Usage("A mission id is ms_ and 16 more characters; align mission list shows them.");
  return out;
}

/** Whether a row still waits now: a hold within its 24 hours, or an approval nobody used within its 30 minutes. */
function stillWaiting(r: ActionRow, now: number): boolean {
  if (r.status === "pending_approval") return r.ts + PENDING_TTL_MS > now;
  return r.status === "approved" && r.approval_consumed_at === null && r.approved_at !== null && r.approved_at + APPROVED_TTL_MS > now;
}

/** The ledger opened read-only, null when there is none (it is never created), or 1 after printing why it cannot be read. */
function readLedger(home: string, io: McIo): Db | null | 1 {
  const file = layout(home).db;
  if (!fs.existsSync(file)) return null;
  try {
    return openDbReadOnly(file);
  } catch (err) {
    io.err(`align sent: could not read the Align ledger at ${shown(file, 300)} read-only (${shown((err as Error).message, 200)}).\n`);
    return 1;
  }
}

interface Entry {
  action_id: string;
  at: string;
  channel: string;
  operation: string;
  status: ActionStatus;
  target: string;
  summary: string | null;
  receipt: string | null;
  approve_command: string | null;
}

function entryOf(r: ActionRow): Entry {
  return {
    action_id: r.action_id,
    // When it happened: a send held yesterday and sent today shows the time it was sent (resultAt), not its hold.
    at: new Date(resultAt(r)).toISOString(),
    channel: shown(r.channel, 20),
    operation: shown(r.operation, 40),
    status: r.status,
    target: shown(r.recipient_or_target, 300),
    summary: r.subject_or_summary === null ? null : shown(r.subject_or_summary, 300),
    receipt: r.receipt_url === null ? null : shown(r.receipt_url, 300),
    approve_command: r.status === "pending_approval" ? `align approve-action ${r.action_id}` : null,
  };
}

/** The table: a header and one line per row, columns padded to their widest cell (target and summary clipped). */
function table(entries: readonly Entry[]): string[] {
  const head = ["time (UTC)", "channel", "status", "target", "summary", "receipt"];
  const rows = entries.map((e) => [
    when(Date.parse(e.at)), e.channel, STATUS_WORDS[e.status] ?? shown(e.status, 20), shown(e.target, 40), e.summary === null ? "-" : shown(e.summary, 50), e.receipt ?? "-",
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]): string => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join(" | ").trimEnd();
  return [line(head), ...rows.map(line)];
}

/**
 * Run the ledger view of `align sent` with the supervision environment (ALIGN_HOME is the supervision home). Returns
 * the exit code: 0 ok, 1 the ledger cannot be read, 2 usage (an unknown option, a window other than 24h, 7d or 30d,
 * --show with a ledger flag, an id that is not a mission id or a mission the ledger does not hold).
 */
export async function sentCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: SentDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(`${commandHelp("sent")}\n`);
    return 0;
  }
  let a: SentArgs;
  try {
    a = parseSent(argv);
  } catch (err) {
    if (!(err instanceof Usage)) throw err;
    io.err(`align: ${err.message}\n\n${commandHelp("sent")}\n`);
    return 2;
  }
  const now = (deps.now ?? Date.now)();
  const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
  const windowName = a.window ?? SENT_DEFAULT_WINDOW;
  // --pending without --window lists everything that still waits, whatever its age: a hold lives PENDING_TTL_MS from
  // its ts, and an approval (given while the hold lived) APPROVED_TTL_MS after that.
  const since = a.pending && a.window === null ? now - PENDING_TTL_MS - APPROVED_TTL_MS : now - SENT_WINDOWS[windowName];
  const db = readLedger(home, io);
  if (db === 1) return 1;
  try {
    let title: string | null = null;
    if (a.mission !== null) {
      const m = db && hasTable(db, "missions") ? getMission(db, a.mission) : null;
      if (!m) {
        io.err("No mission with that id. Run align mission list.\n");
        return 2;
      }
      title = shown(m.title, 80);
    }
    let rows: ActionRow[] = [];
    if (db && hasTable(db, "external_actions")) {
      // Windowed and ordered by when each outcome happened (listActionsByResult): a send held before the window and
      // sent inside it is one of the window's sends.
      rows = listActionsByResult(db, {
        ...(a.mission !== null ? { mission_id: a.mission } : {}),
        since,
        ...(a.pending ? { status: [...WAITING] } : {}),
        // One more than is shown, to tell the person when older rows were left out.
        limit: SENT_ROWS_MAX + 1,
      }).rows;
      if (a.pending) rows = rows.filter((r) => stillWaiting(r, now));
    }
    const more = rows.length > SENT_ROWS_MAX;
    const entries = rows.slice(0, SENT_ROWS_MAX).map(entryOf);
    const span = a.pending && a.window === null ? "still waiting" : `in the last ${windowName === "24h" ? "24 hours" : windowName === "7d" ? "7 days" : "30 days"}`;
    const note = deps.serviceOff ? serviceOffNote(deps.serviceOff, "list") : null;
    if (a.json) {
      io.out(`${JSON.stringify({ mission_id: a.mission, window: a.pending && a.window === null ? null : windowName, pending: a.pending, ...(note ? { not_recorded: note } : {}), actions: entries, more }, null, 2)}\n`);
      return 0;
    }
    const scope = title !== null ? ` for mission "${title}" (${a.mission})` : "";
    if (!entries.length) {
      io.out(`${a.pending ? `Nothing is waiting for your approval${scope}.` : `No sends, pushes or drafts recorded by Mission Control${scope} ${span}.`}\n${note ? `${note}.\n` : ""}`);
      return 0;
    }
    const lines = [
      a.pending ? `Waiting for your approval${scope}, newest first:` : `Sends, pushes and drafts recorded by Mission Control${scope} ${span}, newest first:`,
      ...table(entries),
      ...(note ? ["", `${note}.`] : []),
    ];
    if (a.pending) {
      lines.push("");
      for (const e of entries) {
        lines.push(e.approve_command
          ? `${e.action_id}: ${e.approve_command} (or align deny-action ${e.action_id})`
          : `${e.action_id}: approved; the agent's next try of the same call goes out once.`);
      }
    }
    if (more) lines.push("", `Showing the newest ${SENT_ROWS_MAX}. Narrow it with --window 24h or --mission <mission id>.`);
    io.out(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    db?.close();
  }
}

/**
 * The line plain `align sent` prints on stderr before the v3 receipt runs (D23 row in (d)): SENT_LEDGER_HINT when v3
 * is off (<v3 home>/state.db missing, the check v3/cli.ts existing() makes) and the ledger holds external_actions
 * rows; else null. Opens the ledger read-only and never creates it; any error reads as null, so plain `align sent`
 * always goes on to the v3 receipt unchanged.
 */
export function sentLedgerHint(env: NodeJS.ProcessEnv): string | null {
  try {
    if (fs.existsSync(path.join(v3Home(env), "state.db"))) return null;
    const home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
    const db = openDbReadOnly(layout(home).db);
    if (!db) return null;
    try {
      if (!hasTable(db, "external_actions")) return null;
      return stmt(db, "SELECT 1 FROM external_actions LIMIT 1").get() ? SENT_LEDGER_HINT : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

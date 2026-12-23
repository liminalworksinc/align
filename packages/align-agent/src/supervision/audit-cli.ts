// `align audit [--window 7d] [--cold] [--json] [--mission <id>]`: what agents spent, where, on which models, what it
// bought and what to change.
// Read-only: the ledger is opened read-only (never created or upgraded), transcripts are only read, nothing is written,
// no program is started and nothing goes over the network.
//
// --mission <id> counts only that mission's sessions (sessions.mission_id). A ledger from before missions has none, so
// the id is checked against the missions table only when the ledger has it (hasTable and PRAGMA table_info, c.5).
//
// Default mode reads the ledger and then transcript data the background service has not recorded yet, newest file
// first, until 12 s after the start. --cold reads every transcript in the window from its start (compressed Codex
// rollouts too when this Node build can open them), with no time limit, and prints its progress to stderr every 5 s.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home; HOME, CLAUDE_CONFIG_DIR and
// CODEX_HOME locate the transcripts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { loadManifests } from "./adapters/manifest.ts";
import { openDbReadOnly, type Db } from "./db/open.ts";
import { inlineRunner, workerRunner, type ScanRunner } from "./engine/audit-scan.ts";
import {
  AUDIT_DELTA_BUDGET_MS, auditMissionOf, renderAuditText, runAudit,
  type AuditStage,
} from "./engine/audit.ts";
import { MISSION_ID } from "./engine/missions.ts";
import type { McIo } from "./mc-cli.ts";
import { layout } from "./paths.ts";
import { platformAdapter, type PlatformAdapter } from "./platform/os.ts";
import { loadPriceOverrides } from "./spend/overrides.ts";
import { loadTierOverrides, plainConfigText } from "./spend/tiers.ts";
import { resolveWindow } from "./time.ts";
import { defaultRoots, type TranscriptRoots } from "./workers/transcripts.ts";

export interface AuditCliDeps {
  /** Default: process.stdout and process.stderr. */
  io?: McIo;
  /** The audit's "now" (default Date.now). */
  now?: () => number;
  /** Transcript reader (default: one thread; --cold uses worker threads and falls back to one thread). */
  runner?: ScanRunner;
  /** --cold: the worker-thread reader for a given thread count (default workerRunner). Ignored when runner is given. */
  workers?: (threads: number) => ScanRunner;
  /** --cold: worker threads to read with (default one fewer than the cores, at most 4; below 2 reads on this thread). */
  coldThreads?: number;
  /** Default: this machine (disk, temp folders), with HOME from env. */
  platform?: PlatformAdapter;
  /** Default: the coding apps' folders from env (defaultRoots) and the adapter manifests in the supervision home. */
  roots?: TranscriptRoots;
  /** Milliseconds between --cold progress lines (default 5,000). */
  progressMs?: number;
  /** Clock for progress lines (default performance.now). */
  clock?: () => number;
}

/** Milliseconds between --cold progress lines on stderr. */
export const AUDIT_PROGRESS_MS = 5_000;
export const DEFAULT_AUDIT_WINDOW = "7d";
/** What align audit --mission prints for an id the ledger does not hold (the same words as align handoff). */
export const AUDIT_UNKNOWN_MISSION = "No mission with that id. Run align mission list.";

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
const shown = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 40);

interface Parsed {
  window: string;
  cold: boolean;
  json: boolean;
  help: boolean;
  mission: string | null;
}

class Usage extends Error {}

function parse(argv: readonly string[]): Parsed {
  const out: Parsed = { window: DEFAULT_AUDIT_WINDOW, cold: false, json: false, help: false, mission: null };
  const seen = new Set<string>();
  const once = (flag: string) => {
    if (seen.has(flag)) throw new Usage(`${flag} was given twice.`);
    seen.add(flag);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--cold") {
      once(a);
      out.cold = true;
    } else if (a === "--json") {
      once(a);
      out.json = true;
    } else if (a === "--window" || a.startsWith("--window=")) {
      once("--window");
      const value = a === "--window" ? argv[++i] : a.slice("--window=".length);
      if (value === undefined || value === "" || value.startsWith("-")) throw new Usage("--window needs a value such as 24h, 7d or 90d.");
      out.window = value;
    } else if (a === "--mission" || a.startsWith("--mission=")) {
      once("--mission");
      const value = a === "--mission" ? argv[++i] : a.slice("--mission=".length);
      if (value === undefined || value === "" || value.startsWith("-")) throw new Usage("--mission needs a mission id, such as one align mission list shows.");
      if (!MISSION_ID.test(value)) throw new Usage(`invalid mission id "${shown(value)}": a mission id is ms_ and 16 more characters (digits and the letters a to f), as align mission list shows them.`);
      out.mission = value;
    } else if (a.startsWith("-")) throw new Usage(`unknown option ${shown(a.split("=")[0])}.`);
    else throw new Usage(`unexpected argument ${shown(a)}.`);
  }
  return out;
}

/**
 * --cold reads on worker threads (one fewer than the cores, at most 4, unless threads is given) and, if a worker fails,
 * says so once on stderr and reads the files again on this thread.
 */
export function coldRunner(io: McIo, opts: { threads?: number; workers?: (threads: number) => ScanRunner } = {}): ScanRunner {
  const threads = opts.threads ?? Math.max(1, Math.min(4, os.availableParallelism() - 1));
  if (threads < 2) return inlineRunner();
  const workers = (opts.workers ?? workerRunner)(threads);
  return {
    async run(files, deadline, manifests, onFile) {
      try {
        return await workers.run(files, deadline, manifests, onFile);
      } catch (err) {
        io.err(`align audit: worker threads failed (${(err as Error).message}); reading the files on this thread instead.\n`);
        return inlineRunner().run(files, deadline, manifests, onFile);
      }
    },
  };
}

/**
 * Run `align audit <argv>`. Returns 0 with the report on stdout, 1 when the ledger is missing (default mode) or cannot
 * be read read-only, 2 on a usage error (an unknown option, a window outside 1 minute to 365 days, a mission id that is
 * not one, or a mission the ledger does not hold).
 */
export async function auditCommand(argv: string[], env: NodeJS.ProcessEnv, deps: AuditCliDeps = {}): Promise<0 | 1 | 2> {
  const io = deps.io ?? defaultIo;
  let opts: Parsed;
  const now = (deps.now ?? Date.now)();
  try {
    opts = parse(argv);
    if (!opts.help) {
      try {
        resolveWindow(opts.window, now);
      } catch {
        throw new Usage(`invalid window "${shown(opts.window)}": use a duration from 1m to 365d, such as 24h, 7d or 90d.`);
      }
    }
  } catch (err) {
    if (!(err instanceof Usage)) throw err;
    io.err(`align audit: ${err.message}\n${commandHelp("audit")}\n`);
    return 2;
  }
  if (opts.help) {
    io.out(`${commandHelp("audit")}\n`);
    return 0;
  }

  const lay = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined);
  let db: Db | null = null;
  if (fs.existsSync(lay.db)) {
    try {
      db = openDbReadOnly(lay.db);
    } catch (err) {
      io.err(`align audit: could not read the Align ledger at ${lay.db} read-only (${(err as Error).message}). Align did not change it.\n`);
      return 1;
    }
  } else if (!opts.cold) {
    io.err(`No Align ledger yet at ${lay.db}. Start the Align background service with align supervise up (or align supervise install --start), or run align audit --cold to read transcripts directly.\n`);
    return 1;
  }
  // A mission lives in the ledger: without one (a --cold audit with no ledger) or without that mission, stop here.
  if (opts.mission && !(db && auditMissionOf(db, opts.mission))) {
    db?.close();
    io.err(`${AUDIT_UNKNOWN_MISSION}\n`);
    return 2;
  }

  try {
    // Prices and model tiers from the operator's prices.json (read only; a null ledger means nothing is repriced). A file
    // that cannot be read (a folder, no permission) is reported and the built-in list prices are used, as a bad tier is.
    const priceErrors: string[] = [];
    try {
      priceErrors.push(...loadPriceOverrides(null, lay.prices).errors);
    } catch (err) {
      priceErrors.push(`could not read the price file: ${(err as Error).message}`);
    }
    const tiers = loadTierOverrides(lay.prices);
    for (const e of [...priceErrors, ...tiers.errors]) io.err(`align audit: ${lay.prices}: ${plainConfigText(e)} (ignored)\n`);

    const home = env.HOME || os.homedir();
    const platform = deps.platform ?? platformAdapter({ env, homedir: () => home });
    const roots = deps.roots ?? { ...defaultRoots(env), manifests: loadManifests(lay.adapters, home).manifests };
    const clock = deps.clock ?? (() => performance.now());
    const every = deps.progressMs ?? AUDIT_PROGRESS_MS;
    const started = clock();
    let shownAt = started;
    // What the read has reached: null until the transcript read starts (the ledger and the file listing come first).
    let reached: { done: number; total: number } | null = null;
    // What the audit is doing: the ledger and the file listing, the transcript read, then adding up the results.
    let stage: AuditStage = "ledger";
    const files = (r: { done: number; total: number }) => `read ${r.done.toLocaleString("en-US")} of ${r.total.toLocaleString("en-US")} transcript files`;
    const show = (t: number) => {
      shownAt = t;
      const s = `${((t - started) / 1000).toFixed(0)} s`;
      const what = stage === "totals"
        ? reached ? `${files(reached)}; adding up the results` : "adding up the results"
        : reached ? files(reached) : "reading the Align ledger and listing transcript files";
      io.err(`align audit: ${what} (${s})\n`);
    };
    const progress = opts.cold
      ? (done: number, total: number) => {
          reached = { done, total };
          const t = clock();
          if (t - shownAt >= every) show(t);
        }
      : undefined;
    // A ticker as well, so a line still appears every `every` ms while the ledger is read, the files are listed, one
    // large file is read, or the results are added up: a file finishing is the only other moment progress is reported.
    // The ticker can only run when the audit gives the event loop a turn, so --cold asks for yields (sliceYield) between
    // ledger slices, while files are listed and stat'ed, and while rows are added up. It checks 5 times per interval, so
    // a line is at most a fifth of the interval late (plus one slice), and never keeps the process alive.
    const ticker = opts.cold
      ? setInterval(() => {
          const t = clock();
          if (t - shownAt >= every) show(t);
        }, Math.max(10, Math.min(1_000, Math.round(every / 5))))
      : null;
    ticker?.unref();
    try {
      const report = await runAudit(
        {
          window: opts.window, cold: opts.cold, now, budgetMs: AUDIT_DELTA_BUDGET_MS, progress,
          ...(opts.mission ? { mission: opts.mission } : {}),
          ...(opts.cold ? { sliceYield: true, stage: (next: AuditStage) => void (stage = next) } : {}),
        },
        {
          db, dbFile: lay.db, pricesFile: "", roots, platform, readTranscripts: true, home, retentionFile: path.join(lay.home, "retention.json"),
          runner: deps.runner ?? (opts.cold ? coldRunner(io, { threads: deps.coldThreads, workers: deps.workers }) : undefined),
        },
      );
      io.out(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderAuditText(report));
      return 0;
    } finally {
      if (ticker) clearInterval(ticker);
    }
  } finally {
    db?.close();
  }
}

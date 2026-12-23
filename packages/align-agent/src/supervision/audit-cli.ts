// `align audit [--window 7d] [--cold] [--json] [--mission <id>] [--pr-receipt | --rubric] [--redact-blocked]
// [--post-pr <n> [--allow-software-key]]`: what agents spent, where, on which models, what it bought and what to change.
// Read-only: the ledger is opened read-only (never created or upgraded), transcripts are only read, nothing is written,
// no program is started and nothing goes over the network (except --post-pr, below).
//
// --mission <id> counts only that mission's sessions (sessions.mission_id). A ledger from before missions has none, so
// the id is checked against the missions table only when the ledger has it (hasTable and PRAGMA table_info, c.5).
//
// Default mode reads the ledger and then transcript data the background service has not recorded yet, newest file
// first, until 12 s after the start. --cold reads every transcript in the window from its start (compressed Codex
// rollouts too when this Node build can open them), with no time limit, and prints its progress to stderr every 5 s.
// Without a ledger (the background service has never run here) the default is the same as --cold, and the report says
// where its figures come from.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home; HOME, CLAUDE_CONFIG_DIR and
// CODEX_HOME locate the transcripts).
//
// --pr-receipt and --rubric (PLAN PR 6 task 4) print the audit for other people: a pull request receipt (first line
// AUDIT_RECEIPT_MARKER) or a review with the three sections of align update --for jira. They count only the sessions of
// the repository this runs in (its git common dir, realpath: the main checkout and every worktree; repoSessionIds), or
// with --mission only that mission's. Outside a git repository and without --mission they exit 2. Nothing about other
// projects (their places, temp folder groups, paths or costs) and nothing machine-wide (disk, caches, temp folder burn)
// is in the text, and the text passes the human-voice pipeline and its last check (update-cli.ts cleanForPeople): a
// blocked term or a failed check exits 3 and nothing is printed or posted (--redact-blocked prints [removed] in place of
// a blocked term instead). --post-pr <n> then posts exactly the printed
// text as one sticky comment on pull request <n> (update-cli.ts postPrReceipt: the person, a signed confirmation of the
// repository, pull request and text, gh, the External Action Ledger row). Without --post-pr nothing is written.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandHelp } from "../commands/common.ts";
import { loadManifests } from "./adapters/manifest.ts";
import { openDbReadOnly, type Db } from "./db/open.ts";
import { inlineRunner, workerRunner, type ScanRunner } from "./engine/audit-scan.ts";
import {
  AUDIT_DELTA_BUDGET_MS, AUDIT_RECEIPT_MARKER, auditMissionOf, renderAuditReceipt, renderAuditRubric, renderAuditText, repoSessionIds, runAudit,
  type AuditStage,
} from "./engine/audit.ts";
import { v3ProofVerifier, confirmPreflight, type ApprovalPort, type ProofVerifier } from "./engine/confirm.ts";
import type { HygieneOptions } from "./engine/human-voice.ts";
import { getMission, MISSION_ID } from "./engine/missions.ts";
import type { McIo } from "./mc-cli.ts";
import { McStop, requirePersonFor } from "./mc-person.ts";
import type { ExecPort } from "./platform/exec.ts";
import { layout } from "./paths.ts";
import { platformAdapter, type PlatformAdapter } from "./platform/os.ts";
import { serviceOffNote, type ServiceOff } from "./service-off.ts";
import { loadPriceOverrides } from "./spend/overrides.ts";
import { loadTierOverrides, plainConfigText } from "./spend/tiers.ts";
import { resolveWindow } from "./time.ts";
import { blockedMatcher, cleanForPeople, postPrPreflight, postPrReceipt, prNumberOf, readStripTerms, refusePostWhileOff } from "./update-cli.ts";
import { defaultRoots, type TranscriptRoots } from "./workers/transcripts.ts";
import { gitCommonDirFor } from "./workstream.ts";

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
  /** --pr-receipt and --rubric: the folder whose repository is audited, and --post-pr's (default process.cwd()). */
  cwd?: string;
  /** --post-pr: whether a person runs this (default: personPresentIn, the terminal and agent markers). */
  personPresent?: boolean;
  /** --post-pr: the approval window (default v3ApprovalPort over <supervision home>/approvals, D32). */
  approvalPort?: ApprovalPort;
  /** --pr-receipt, --rubric: the verifier boundaries and the confirmation are read with (default v3ProofVerifier). */
  verifier?: ProofVerifier;
  /** --post-pr: the clock the approval wait is measured with (default Date.now). */
  confirmClock?: () => number;
  /** --post-pr: how gh runs (default realExec). */
  exec?: ExecPort;
  /** align-d is off, so newer edits, checks and commits are missing: the report says so, and nothing is posted (mc-cli.ts). */
  serviceOff?: ServiceOff | null;
}

/** Milliseconds between --cold progress lines on stderr. */
export const AUDIT_PROGRESS_MS = 5_000;
export const DEFAULT_AUDIT_WINDOW = "7d";
/** What align audit --mission prints for an id the ledger does not hold (the same words as align handoff). */
export const AUDIT_UNKNOWN_MISSION = "No mission with that id. Run align mission list.";
/** What align audit --pr-receipt or --rubric prints outside a git repository without --mission (exit 2). */
export const AUDIT_NOT_IN_REPO = "Run this inside the repository the pull request belongs to, or pass --mission <id>.";
/**
 * --pr-receipt or --rubric with no ledger: which sessions belong to the repository is known only from the ledger, so
 * with none every request would be left out and the receipt would show $0 and no work.
 */
export const AUDIT_RECEIPT_NEEDS_LEDGER = "A receipt counts only this repository's agent sessions, and only the Align ledger records which sessions those are. There is no ledger yet, so nothing could be counted. Start the Align background service with align supervise up (or align supervise install --start), then try again.";

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
const shown = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 40);

interface Parsed {
  window: string;
  cold: boolean;
  json: boolean;
  help: boolean;
  mission: string | null;
  prReceipt: boolean;
  rubric: boolean;
  postPr: number | null;
  redactBlocked: boolean;
  allowSoftwareKey: boolean;
}

class Usage extends Error {}

function parse(argv: readonly string[]): Parsed {
  const out: Parsed = { window: DEFAULT_AUDIT_WINDOW, cold: false, json: false, help: false, mission: null, prReceipt: false, rubric: false, postPr: null, redactBlocked: false, allowSoftwareKey: false };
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
    } else if (a === "--pr-receipt" || a === "--rubric" || a === "--redact-blocked" || a === "--allow-software-key") {
      once(a);
      if (a === "--pr-receipt") out.prReceipt = true;
      else if (a === "--rubric") out.rubric = true;
      else if (a === "--redact-blocked") out.redactBlocked = true;
      else out.allowSoftwareKey = true;
    } else if (a === "--post-pr" || a.startsWith("--post-pr=")) {
      once("--post-pr");
      const value = a === "--post-pr" ? argv[++i] : a.slice("--post-pr=".length);
      if (value === undefined || value === "" || value.startsWith("-")) throw new Usage("--post-pr needs a pull request number such as 12.");
      out.postPr = prNumberOf(value, (m) => {
        throw new Usage(m);
      });
    } else if (a.startsWith("-")) throw new Usage(`unknown option ${shown(a.split("=")[0])}.`);
    else throw new Usage(`unexpected argument ${shown(a)}.`);
  }
  const forPeople = out.prReceipt || out.rubric;
  if (out.prReceipt && out.rubric) throw new Usage("--pr-receipt and --rubric are two different reports; give one.");
  if (forPeople && out.json) throw new Usage(`--json does not work with ${out.prReceipt ? "--pr-receipt" : "--rubric"}.`);
  if (out.postPr !== null && !forPeople) throw new Usage("--post-pr works with --pr-receipt or --rubric.");
  if (out.redactBlocked && !forPeople) throw new Usage("--redact-blocked works with --pr-receipt or --rubric.");
  if (out.allowSoftwareKey && out.postPr === null) throw new Usage("--allow-software-key works with --post-pr.");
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
 * Run `align audit <argv>`. Returns 0 with the report on stdout, 1 when the ledger cannot be read read-only, a receipt
 * or review has no ledger to read, or a --post-pr post was refused or failed, 2 on a usage error (an unknown option, a
 * window outside 1 minute to 365 days, a mission id that is not one, a mission the ledger does not hold, or
 * --pr-receipt or --rubric outside a git repository without --mission), 3 when a receipt or review holds a blocked term
 * or fails the last check (nothing printed or posted).
 */
export async function auditCommand(argv: string[], env: NodeJS.ProcessEnv, deps: AuditCliDeps = {}): Promise<0 | 1 | 2 | 3> {
  const io = deps.io ?? defaultIo;
  try {
    return await audit(argv, env, deps, io);
  } catch (err) {
    if (!(err instanceof McStop)) throw err;
    io.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n`);
    return err.code === 3 ? 3 : err.code === 2 ? 2 : 1;
  }
}

async function audit(argv: string[], env: NodeJS.ProcessEnv, deps: AuditCliDeps, io: McIo): Promise<0 | 1 | 2 | 3> {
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
  const forPeople = opts.prReceipt || opts.rubric;
  const platformName = process.platform;
  // Posting is the person's own: an agent is told so before anything is read, and Windows (no approval key) is refused
  // before anything is printed.
  if (opts.postPr !== null) {
    requirePersonFor("align audit --post-pr", env, deps.personPresent);
    refusePostWhileOff(deps.serviceOff);
    confirmPreflight(env, { platform: deps.approvalPort?.platform ?? platformName }, postPrPreflight("audit_post_pr"));
  }
  // A receipt is about one repository: the one this runs in, unless --mission names the sessions.
  const cwd = deps.cwd ?? process.cwd();
  const commonDir = forPeople && !opts.mission ? gitCommonDirFor(cwd) : null;
  if (forPeople && !opts.mission && !commonDir) {
    io.err(`align audit: ${AUDIT_NOT_IN_REPO}\n`);
    return 2;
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
  }
  // A mission lives in the ledger: without one, or without that mission, stop here.
  if (opts.mission && !(db && auditMissionOf(db, opts.mission))) {
    db?.close();
    io.err(`${AUDIT_UNKNOWN_MISSION}\n`);
    return 2;
  }
  if (forPeople && !db) {
    io.err(`align audit: ${AUDIT_RECEIPT_NEEDS_LEDGER}\n`);
    return 1;
  }
  const cold = opts.cold || !db;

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
        : reached ? files(reached) : `${db ? "reading the Align ledger and " : ""}listing transcript files`;
      io.err(`align audit: ${what} (${s})\n`);
    };
    const progress = cold
      ? (done: number, total: number) => {
          reached = { done, total };
          const t = clock();
          if (t - shownAt >= every) show(t);
        }
      : undefined;
    // A ticker as well, so a line still appears every `every` ms while the ledger is read, the files are listed, one
    // large file is read, or the results are added up: a file finishing is the only other moment progress is reported.
    // The ticker can only run when the audit gives the event loop a turn, so a cold read asks for yields (sliceYield) between
    // ledger slices, while files are listed and stat'ed, and while rows are added up. It checks 5 times per interval, so
    // a line is at most a fifth of the interval late (plus one slice), and never keeps the process alive.
    const ticker = cold
      ? setInterval(() => {
          const t = clock();
          if (t - shownAt >= every) show(t);
        }, Math.max(10, Math.min(1_000, Math.round(every / 5))))
      : null;
    ticker?.unref();
    // A receipt for a repository counts only its sessions; operator jargon and blocked terms are read before anything
    // is scanned, so a configuration that cannot be read stops the command first.
    const sessions = commonDir ? (db ? repoSessionIds(db, commonDir) : []) : null;
    const stripTerms = forPeople ? readStripTerms(lay.home) : [];
    try {
      const report = await runAudit(
        {
          window: opts.window, cold, now, budgetMs: AUDIT_DELTA_BUDGET_MS, progress,
          ...(opts.mission ? { mission: opts.mission } : sessions ? { sessions, repo: commonDir! } : {}),
          ...(cold ? { sliceYield: true, stage: (next: AuditStage) => void (stage = next) } : {}),
        },
        {
          db, dbFile: lay.db, pricesFile: "", roots, platform, readTranscripts: true, home, retentionFile: path.join(lay.home, "retention.json"),
          runner: deps.runner ?? (cold ? coldRunner(io, { threads: deps.coldThreads, workers: deps.workers }) : undefined),
        },
      );
      const missing = db && deps.serviceOff
        ? `${serviceOffNote(deps.serviceOff, opts.prReceipt ? "receipt" : opts.rubric ? "review" : "audit")}, only its spend, which is read from the coding apps' own logs` : null;
      if (!forPeople) {
        if (missing) report.coverage.notes.unshift(`${missing}.`);
        io.out(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderAuditText(report));
        return 0;
      }
      const mission = opts.mission && db ? getMission(db, opts.mission) : null;
      const title = mission ? mission.title : repoTitle(commonDir!);
      const raw = opts.prReceipt
        ? renderAuditReceipt(report, { title, ...(missing ? { missing } : {}) })
        : `${opts.postPr !== null ? `${AUDIT_RECEIPT_MARKER}\n` : ""}${renderAuditRubric(report, { title, ...(missing ? { missing } : {}) })}`;
      const ownVerifier = deps.verifier ? null : v3ProofVerifier(lay.home, deps.now ? { now: deps.now } : {});
      let body: string;
      try {
        const o: HygieneOptions = {
          audience: opts.prReceipt ? "pr" : "jira", home, platform: platformName, stripTerms,
          blocked: blockedMatcher(db, deps.verifier ?? ownVerifier!, now), redactBlocked: opts.redactBlocked,
        };
        body = cleanForPeople(raw, o, opts.prReceipt ? "receipt" : "review");
      } finally {
        ownVerifier?.close();
      }
      io.out(body.endsWith("\n") ? body : `${body}\n`);
      if (opts.postPr === null) return 0;
      // The ledger is closed before the post opens it for writing.
      db?.close();
      db = null;
      const folder = mission?.repo_root && isDir(mission.repo_root) ? mission.repo_root : cwd;
      return await postPrReceipt({
        env, home: lay.home, folder, pr: opts.postPr, marker: AUDIT_RECEIPT_MARKER, body, command: "audit_post_pr", mission_id: mission?.mission_id ?? null,
        allowSoftwareKey: opts.allowSoftwareKey, out: io.out, err: io.err, now: deps.now ?? Date.now, platform: platformName,
        ...(deps.approvalPort ? { approvalPort: deps.approvalPort } : {}), ...(deps.verifier ? { verifier: deps.verifier } : {}),
        ...(deps.confirmClock ? { clock: deps.confirmClock } : {}), ...(deps.exec ? { exec: deps.exec } : {}),
      });
    } finally {
      if (ticker) clearInterval(ticker);
    }
  } finally {
    db?.close();
  }
}

/** The repository's name as a person knows it: the main checkout's folder name (the common dir is <main>/.git). */
function repoTitle(commonDir: string): string {
  const base = path.basename(commonDir);
  return base === ".git" ? path.basename(path.dirname(commonDir)) : base.replace(/\.git$/i, "");
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

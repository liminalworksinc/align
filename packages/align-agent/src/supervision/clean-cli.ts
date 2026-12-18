// `align clean --preview`: the build cache folders (.next, dist, target, __pycache__, node_modules/.cache) in the
// repositories Align saw in the last 30 days, with their sizes and whether each sits inside a git work tree. It reads
// the newest resources snapshot align-d wrote (when it is recent and has a cache scan), else runs a bounded scan of its
// own. It deletes nothing and writes nothing: the ledger is opened read-only. --caches and --archive-to, which do
// delete, come in a later build; any other flag, and a bare `align clean`, is a usage error.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasTable, openDbReadOnly, type Db } from "./db/open.ts";
import { safeLabel } from "./engine/attribution.ts";
import { cacheRoots, latestResourcesSnapshot, scanCachesOn, type CacheFinding, type CacheScan, type ScanCachesOptions } from "./engine/resources.ts";
import type { McIo } from "./mc-cli.ts";
import { layout } from "./paths.ts";
import { platformAdapter, type PlatformAdapter } from "./platform/os.ts";
import { MIN } from "./time.ts";

export interface CleanDeps {
  /** Default: process.stdout and process.stderr. */
  io?: McIo;
  /** Default Date.now. */
  now?: () => number;
  /** A stored snapshot older than this is not used (default CLEAN_SNAPSHOT_MAX_AGE_MS). */
  snapshotMaxAgeMs?: number;
  /** Options for the scan run when no recent snapshot exists (budgetMs defaults to CLEAN_SCAN_BUDGET_MS). */
  scan?: Omit<ScanCachesOptions, "pathApi" | "pathKey">;
  /** Path rules and home folder for that scan. Default: this machine, with HOME from env. */
  platform?: PlatformAdapter;
}

export const CLEAN_ONLY_PREVIEW = "Only --preview is available in this build.";
/** A snapshot up to this old is shown instead of scanning again (align-d writes one every 15 minutes). */
export const CLEAN_SNAPSHOT_MAX_AGE_MS = 60 * MIN;
/** Time the preview's own scan may take. */
export const CLEAN_SCAN_BUDGET_MS = 10_000;

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
const plain = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, "");
const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

/** The repositories to scan: those the ledger saw in the last 30 days (none on a ledger without sessions). */
function rootsFrom(db: Db, now: number): string[] {
  try {
    return hasTable(db, "sessions") ? cacheRoots(db, now) : [];
  } catch {
    return [];
  }
}

function render(scan: CacheScan, source: string, roots: number | null): string {
  const lines = ["align clean --preview: build cache folders your tools can rebuild. Nothing was deleted.", source];
  const folders = scan.findings.length + (scan.omitted_findings ?? 0);
  if (!folders) {
    lines.push(scan.partial
      ? "No build caches found before the scan stopped early."
      : `No build caches found${roots === null ? "" : ` in ${plural(roots, "repository", "repositories")} Align saw in the last 30 days`}.`);
    return `${lines.join("\n")}\n`;
  }
  const labels = scan.findings.map((f) => safeLabel(f.label));
  const width = Math.min(60, Math.max(10, ...labels.map((l) => l.length)));
  // latestResourcesSnapshot keeps only the five known kinds; plain() is a second guard for anything printed from a row.
  const kinds = scan.findings.map((f) => plain(String(f.kind)));
  const kindWidth = Math.max(...kinds.map((k) => k.length));
  lines.push("");
  scan.findings.forEach((f: CacheFinding, i) => {
    const git = f.in_git_worktree ? "inside a git work tree, check before deleting" : "not in a git work tree";
    lines.push(`  ${labels[i].padEnd(width)}  ${kinds[i].padEnd(kindWidth)}  ${(scan.partial ? "at least " : "") + sizeText(f.bytes)}  ${git}`);
    lines.push(`      ${plain(f.path)}`);
  });
  if (scan.omitted_findings) lines.push(`  and ${plural(scan.omitted_findings, "smaller folder")} (${sizeText(scan.omitted_bytes ?? 0)})`);
  lines.push("", `Total: ${scan.partial ? "at least " : ""}${sizeText(scan.total_bytes)} in ${plural(folders, "folder")}.`);
  if (scan.partial) lines.push("The scan stopped early, so sizes are at least these and some folders may be missing.");
  lines.push("Git may track files in a cache folder inside a work tree; check git status there before deleting anything.");
  return `${lines.join("\n")}\n`;
}

/**
 * Run `align clean <argv>`. Only `--preview` is accepted: 0 with the list on stdout, 1 when there is no ledger or it
 * cannot be read read-only, 2 for anything else (other flags, extra arguments, or no flag at all).
 */
export async function cleanCommand(argv: string[], env: NodeJS.ProcessEnv, deps: CleanDeps = {}): Promise<0 | 1 | 2> {
  const io = deps.io ?? defaultIo;
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.out("usage: align clean --preview\n  list build cache folders your tools can rebuild, with their sizes; deletes nothing\n");
    return 0;
  }
  if (argv.length !== 1 || argv[0] !== "--preview") {
    io.err(`${CLEAN_ONLY_PREVIEW}\nusage: align clean --preview\n`);
    return 2;
  }
  const now = (deps.now ?? Date.now)();
  const lay = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined);
  if (!fs.existsSync(lay.db)) {
    io.err(`No Align ledger yet at ${lay.db}. Start the Align background service with align supervise up (or align supervise install --start), then run align clean --preview again: it lists caches in the repositories the service sees.\n`);
    return 1;
  }
  let db: Db | null;
  try {
    db = openDbReadOnly(lay.db);
  } catch (err) {
    io.err(`align clean: could not read the Align ledger at ${lay.db} read-only (${(err as Error).message}). Align did not change it.\n`);
    return 1;
  }
  if (!db) {
    io.err(`No Align ledger yet at ${lay.db}. Start the Align background service with align supervise up (or align supervise install --start), then run align clean --preview again: it lists caches in the repositories the service sees.\n`);
    return 1;
  }
  try {
    const snap = latestResourcesSnapshot(db, deps.snapshotMaxAgeMs ?? CLEAN_SNAPSHOT_MAX_AGE_MS, now);
    if (snap?.caches) {
      const age = Math.max(0, Math.round((now - snap.at) / MIN));
      io.out(render(snap.caches, `From the scan the Align background service ran at ${when(snap.at)} (${plural(age, "minute")} ago).`, null));
      return 0;
    }
    const roots = rootsFrom(db, now);
    const pa = deps.platform ?? platformAdapter({ env, homedir: () => env.HOME || os.homedir() });
    const scan = await scanCachesOn(pa, roots, { budgetMs: CLEAN_SCAN_BUDGET_MS, ...deps.scan });
    const source = `Scanned ${plural(scan.scanned_roots, "repository", "repositories")} Align saw in the last 30 days in ${(scan.elapsed_ms / 1000).toFixed(1)} s.`;
    io.out(render(scan, source, scan.scanned_roots));
    return 0;
  } finally {
    db.close();
  }
}

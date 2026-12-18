// Tools of the mission MCP profile (/mcp?profile=mission, `align supervise mcp-stdio --profile mission` and the adapter
// bridge path /<token>/mcp?profile=mission). server.ts imports this module only for role "mission", so the default
// endpoint loads nothing from here. PR 1 has one tool, align_audit.
//
// align_audit runs inside align-d, next to the hooks it answers, so it stays cheap: it reads the ledger only (hot mode),
// never reads or lists transcript files, never scans caches (it uses the newest resources snapshot, which align-d's
// resources job writes), yields to the event loop between day slices, and keeps each window's report for 5 minutes.
// Every string that comes from a folder, file or model name is returned inside an <untrusted-text> envelope, and the
// result is cut to at most 6,000 bytes of JSON.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/open.ts";
import { AUDIT_MCP_MAX_BYTES, AUDIT_RESOURCES_MAX_AGE_MS, fitAudit, runAudit, type AuditReport, type Leak } from "../engine/audit.ts";
import { latestResourcesSnapshot, type CacheFinding, type CacheScan } from "../engine/resources.ts";
import { layout } from "../paths.ts";
import { platformAdapter, type DiskStatus } from "../platform/os.ts";
import { DAY, resolveWindow, type ResolvedWindow, type WindowSpec } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import type { TranscriptRoots } from "../workers/transcripts.ts";
import { WINDOW, type Tool, type ToolCtx } from "./tools.ts";

/** How long a window's report is reused before the ledger is read again. */
export const AUDIT_MEMO_MS = 5 * 60_000;
/** Windows remembered per ledger; the oldest is dropped past this. */
const AUDIT_MEMO_MAX = 16;
/** Longest window the tool accepts (the CLI's limit, also for an explicit {from, to} range). */
export const AUDIT_MAX_WINDOW_MS = 365 * DAY;
export const AUDIT_SECTIONS = ["focus", "leaks", "shipped", "models", "resources"] as const;
export type AuditSection = (typeof AUDIT_SECTIONS)[number];
/** Source name on every <untrusted-text> envelope this tool returns. */
const SOURCE = "audit";
/** Coverage note on every result: this tool reads the ledger only. */
export const MCP_AUDIT_NOTE =
  "Transcript files were not checked: this summary reads the Align ledger only. align audit in a terminal adds transcript data the background service has not recorded yet.";

interface MemoEntry {
  at: number;
  report: Promise<AuditReport>;
}
let memo = new WeakMap<Db, Map<string, MemoEntry>>();

/**
 * New reports run one at a time inside align-d, in the order they were asked for. Each audit yields to the event loop
 * after every slice, but Node runs every waiting setImmediate callback in one turn, so with N audits in flight a hook
 * reply would wait behind N slices (the hook client gives up after 75 ms). One at a time keeps the wait at one slice
 * however many callers ask, with any windows.
 */
let auditTail: Promise<unknown> = Promise.resolve();
let runFresh: (ctx: ToolCtx, window: WindowSpec) => Promise<AuditReport> = (ctx, window) => freshReport(ctx, window);

function queued(ctx: ToolCtx, window: WindowSpec): Promise<AuditReport> {
  const next = auditTail.then(() => runFresh(ctx, window));
  auditTail = next.catch(() => undefined);
  return next;
}

/** Forget every remembered report (tests). */
export function resetAuditMemoForTests(): void {
  memo = new WeakMap();
}

/** Replace how a new report is built (tests count how many run at once); null restores the real audit. */
export function setAuditRunnerForTests(run: ((ctx: ToolCtx, window: WindowSpec) => Promise<AuditReport>) | null): void {
  runFresh = run ?? ((ctx, window) => freshReport(ctx, window));
}

/**
 * Transcript folders that never exist, so the audit's coverage walk finds no file. The walk lists folders with a
 * synchronous glob and stats each file, which would hold align-d's hook replies for tens of milliseconds on a large
 * transcript tree; the tailer itself lists them asynchronously for that reason. The random part keeps the name
 * unguessable, so no other program can put files there.
 */
const NONE = `.mcp-audit-reads-no-transcripts-${crypto.randomBytes(8).toString("hex")}`;
function noTranscriptRoots(home: string | null): TranscriptRoots {
  const base = path.join(home ?? os.tmpdir(), NONE);
  return { claudeDir: path.join(base, "claude"), codexHome: path.join(base, "codex"), geminiDir: path.join(base, "gemini"), cursorDir: path.join(base, "cursor"), manifests: new Map() };
}

/** The file this connection opened (its write-ahead log size decides the compact suggestion). */
function dbFileOf(db: Db, home: string | null): string {
  try {
    const main = (db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((r) => r.name === "main");
    if (main?.file) return main.file;
  } catch {
    /* fall through */
  }
  return home ? layout(home).db : os.devNull;
}

/**
 * The memo key: a duration as written ("7d" and "168h" print different labels), a range by the times it resolves to, so
 * two spellings of one instant ("...T00:00:00Z" and "...T00:00:00.000Z") share one report.
 */
function windowKey(w: WindowSpec, resolved: ResolvedWindow): string {
  return typeof w === "string" ? w : `range:${resolved.from}|${resolved.to}`;
}

async function freshReport(ctx: ToolCtx, window: WindowSpec): Promise<AuditReport> {
  // Prices and model tiers are the ones align-d already loaded from the operator's prices.json, at start and whenever
  // its prices job sees the file change, so pricesFile stays "" (keep what is loaded). Reading the file again here would
  // parse an agent-writable file of any size on align-d's thread for every new report, and a read that failed (a
  // chmod 000) would clear the tiers until the file next changed.
  const env = process.env;
  return runAudit(
    { window, now: ctx.now, sliceYield: true },
    {
      db: ctx.db,
      dbFile: dbFileOf(ctx.db, ctx.home),
      pricesFile: "",
      // The retention windows align-d applies, so polling and repeated edits are read from every raw event still kept.
      ...(ctx.home ? { retentionFile: path.join(layout(ctx.home).home, "retention.json") } : {}),
      roots: noTranscriptRoots(ctx.home),
      platform: platformAdapter({ env, homedir: () => env.HOME || os.homedir() }),
      readTranscripts: false,
      // Given (even when null), so the audit never starts a cache scan of its own inside align-d.
      resources: latestResourcesSnapshot(ctx.db, AUDIT_RESOURCES_MAX_AGE_MS, ctx.now),
    },
  );
}

/**
 * The report for this window: a remembered one up to 5 minutes old, else a new one, queued behind any audit already
 * running (concurrent callers of one window share it).
 */
function reportFor(ctx: ToolCtx, window: WindowSpec, resolved: ResolvedWindow): Promise<AuditReport> {
  let byWindow = memo.get(ctx.db);
  if (!byWindow) memo.set(ctx.db, (byWindow = new Map()));
  for (const [k, e] of byWindow) if (ctx.now - e.at >= AUDIT_MEMO_MS || ctx.now < e.at) byWindow.delete(k);
  const key = windowKey(window, resolved);
  const hit = byWindow.get(key);
  if (hit) return hit.report;
  while (byWindow.size >= AUDIT_MEMO_MAX) byWindow.delete(byWindow.keys().next().value!);
  const entry: MemoEntry = { at: ctx.now, report: queued(ctx, window) };
  byWindow.set(key, entry);
  entry.report.catch(() => {
    if (byWindow.get(key) === entry) byWindow.delete(key);
  });
  return entry.report;
}

const wrap = (s: string): string => untrusted(SOURCE, s);
const wrapNullable = (s: string | null): string | null => (s == null ? null : wrap(s));

/**
 * Leak evidence: place and file names are path-derived and model names come from transcripts (a harness, or anything
 * that writes a transcript line, names the model), so all of them are wrapped; counts and dollars are Align's own.
 */
const EVIDENCE_TEXT = ["label", "file", "model", "cheaper_model"] as const;
function wrapEvidence(e: Leak["evidence"]): Leak["evidence"] {
  const out: Leak["evidence"] = { ...e };
  for (const k of EVIDENCE_TEXT) if (typeof out[k] === "string") out[k] = wrap(out[k] as string);
  return out;
}

/** One cache finding as a model receives it: the known fields only, every name and path wrapped. */
function wrapFinding(f: CacheFinding): CacheFinding {
  return {
    label: wrap(f.label), path: wrap(f.path), root: wrap(f.root), kind: f.kind, bytes: f.bytes, files: f.files,
    in_git_worktree: f.in_git_worktree, git_root: wrapNullable(f.git_root),
  };
}

/** The cache scan as a model receives it: the known fields only (a stored snapshot is agent-writable JSON). */
function presentCaches(c: CacheScan): CacheScan {
  const out: CacheScan = {
    total_bytes: c.total_bytes, findings: c.findings.map(wrapFinding), partial: c.partial, scanned_roots: c.scanned_roots,
    entries: c.entries, unreadable: c.unreadable, elapsed_ms: c.elapsed_ms,
  };
  if (c.omitted_findings !== undefined) out.omitted_findings = c.omitted_findings;
  if (c.omitted_bytes !== undefined) out.omitted_bytes = c.omitted_bytes;
  return out;
}

/** The disk the home folder is on, as the model sees it: the path itself names the account, so a fixed word stands in. */
export const MCP_DISK_ROOT = "home disk";
const presentDisk = (d: DiskStatus): DiskStatus => ({ root: MCP_DISK_ROOT, total_bytes: d.total_bytes, free_bytes: d.free_bytes, free_pct: d.free_pct, low: d.low });

/**
 * The report as a model receives it: folder, file and model names wrapped as untrusted text, only the asked-for
 * sections (the header, totals, coverage and actions always come along), then cut to AUDIT_MCP_MAX_BYTES. A leak's text
 * embeds place, file and model names, so the whole sentence is wrapped. Model names are the ledger's copy of what a
 * transcript said (spend/claude.ts keeps any non-empty string), so they are agent-written text too. Never changes the
 * remembered report.
 */
export function presentAudit(r: AuditReport, sections?: readonly AuditSection[]): AuditReport & { trimmed_to_fit?: string[] } {
  const out: AuditReport = {
    ...r,
    coverage: { ...r.coverage, notes: [MCP_AUDIT_NOTE, ...r.coverage.notes] },
    focus: r.focus.map((f) => ({ ...f, key: wrap(f.key), label: wrap(f.label) })),
    leaks: r.leaks.map((l) => ({ ...l, text: wrap(l.text), evidence: wrapEvidence(l.evidence) })),
    shipped: r.shipped.map((s) => ({ ...s, label: wrap(s.label) })),
    models: r.models.map((m) => ({ ...m, model: wrap(m.model), display: wrap(m.display) })),
    resources: r.resources && {
      ...r.resources,
      disk: r.resources.disk && presentDisk(r.resources.disk),
      caches: r.resources.caches && presentCaches(r.resources.caches),
      temp_burn: r.resources.temp_burn.map((t) => ({ label: wrap(t.label), model: wrap(t.model), tier: t.tier, usd_24h: t.usd_24h, sessions: t.sessions })),
    },
  };
  if (sections?.length) {
    const keep = new Set<string>(sections);
    for (const s of AUDIT_SECTIONS) if (!keep.has(s)) delete (out as Partial<AuditReport>)[s];
  }
  return fitAudit(out, AUDIT_MCP_MAX_BYTES);
}

export const alignAudit: Tool = {
  name: "align_audit",
  description:
    "Read-only audit of agent spend over a window (default 7d, at most 365d) from the local Align ledger: focus share per project against the person's targets, " +
    "leaks with estimated savings at list prices (temp-folder automation on frontier models, exploration on frontier models, context bloat, polling, " +
    "repeated edits with no passing test, Antigravity usage not reported), shipped and verified work, models with their tiers, disk space and " +
    "regenerable caches. sections limits the result to the listed parts. Folder, file and model names come back as untrusted text. At most 6,000 bytes.",
  inputSchema: {
    type: "object",
    properties: {
      window: WINDOW,
      sections: { type: "array", items: { type: "string", enum: [...AUDIT_SECTIONS] }, minItems: 1, maxItems: AUDIT_SECTIONS.length },
    },
    additionalProperties: false,
  },
  handler: async (ctx, a) => {
    const window = (a.window ?? "7d") as WindowSpec;
    const w = resolveWindow(window, ctx.now);
    if (w.to - w.from > AUDIT_MAX_WINDOW_MS) throw new Error("invalid window: at most 365 days");
    return presentAudit(await reportFor(ctx, window, w), a.sections as AuditSection[] | undefined);
  },
};

export const MISSION_TOOLS: Tool[] = [alignAudit];
export const MISSION_TOOL_MAP = new Map(MISSION_TOOLS.map((t) => [t.name, t]));

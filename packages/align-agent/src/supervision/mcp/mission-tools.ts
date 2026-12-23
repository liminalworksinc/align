// Tools of the mission MCP profile (/mcp?profile=mission, `align supervise mcp-stdio --profile mission` and the adapter
// bridge path /<token>/mcp?profile=mission). server.ts imports this module only for role "mission", so the default
// endpoint loads nothing from here. align_audit (PR 1); align_handoff, align_delegate and the mission variant of
// align_steer (PR 2), which takes the place of the default align_steer on this profile only; align_mode (PR 3);
// align_sent_log (PR 4), the read-only view of the External Action Ledger; align_watch (PR 5), watches that Align's
// background service checks with no model call.
//
// align_audit runs inside align-d, next to the hooks it answers, so it stays cheap: it reads the ledger only (hot mode),
// never reads or lists transcript files, never scans caches (it uses the newest resources snapshot, which align-d's
// resources job writes), yields to the event loop between day slices, and keeps each window's report for 5 minutes.
// Every string that comes from a folder, file or model name is returned inside an <untrusted-text> envelope, and the
// result is cut to at most 6,000 bytes of JSON.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { stmt, type Db } from "../db/open.ts";
import {
  callerSession, delegate, maskHomePaths, provenCaller, steerMission, steerSessions, BUDGET_USD_MAX, DELEGATE_TASK_MAX_CHARS, PEER_STEER_MODES, REQUESTED_MODEL_MAX_CHARS,
  VERIFY_CMD_MAX_CHARS,
} from "../engine/dispatch.ts";
import { listActions, listActionsByResult, LIST_ACTIONS_MAX, resultAt, type ActionRow, type ActionStatus } from "../engine/actions.ts";
import {
  AGENT_MODE_TTL_DEFAULT_MS, AGENT_MODE_TTL_MAX_MS, APPROVED_TTL_MS, PEER_MSG_PER_WINDOW, PEER_STEER_MAX_CHARS, PENDING_TTL_MS,
} from "../engine/mc-thresholds.ts";
import { materializeHandoff, packetHome, readPacket, type HandoffPacketV1, type StoredPacket } from "../engine/handoff.ts";
import { boundaryLines, liveBoundaries } from "../engine/boundaries.ts";
import { isKnownHarness, openEscalation, SteerError } from "../engine/mailbox.ts";
import { setVerifyCmd } from "../engine/verify-gate.ts";
import {
  cancelWatch, listWatches, MAX_ACTIVE_WATCHES, prepareWatch, storeWatch, WatchError, type AddWatchInput, type WatchKind, type WatchRow, type WatchTarget,
} from "../engine/watches.ts";
import {
  dbProofVerifier, homeProofVerifier, MODE_REASON_MAX, MODE_TARGET_MAX, modeStatus, modeTargetId, SCOPE_LEVELS, setMode, type ModeRow, type ScopeLevel, type Targets,
} from "../engine/modes.ts";
import type { ProofVerifier } from "../engine/confirm.ts";
import { noteLockWrite, writeLockMirror } from "../engine/lock-mirror.ts";
import { configuredGuardVerifier } from "../engine/mission-guard.ts";
import { scrubText } from "../scrub.ts";
import { getMission, missionForFolder, MISSION_ID, type MissionRow } from "../engine/missions.ts";
import { AUDIT_MCP_MAX_BYTES, AUDIT_RESOURCES_MAX_AGE_MS, fitAudit, runAudit, type AuditReport, type Leak } from "../engine/audit.ts";
import { latestResourcesSnapshot, type CacheFinding, type CacheScan } from "../engine/resources.ts";
import { layout } from "../paths.ts";
import { platformAdapter, type DiskStatus } from "../platform/os.ts";
import { DAY, HOUR, resolveWindow, type ResolvedWindow, type WindowSpec } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import type { TranscriptRoots } from "../workers/transcripts.ts";
import { resolveRepo } from "../workstream.ts";
import { headerHarnessFor } from "./server.ts";
import { steerReceipts, TOOL_MAP, workerSession, type Tool, type ToolCtx, WINDOW } from "./tools.ts";
import type { Schema } from "./validate.ts";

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
  "Transcript files were not checked: this summary reads the Align ledger only. align audit --spend in a terminal adds transcript data the background service has not recorded yet.";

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
 * A stored harness: an id Align writes passes as it is; anything else (an OTLP service.name, a ledger row an agent
 * wrote) is agent-written text and is wrapped like a model name.
 */
const wrapHarness = (h: string): string => (isKnownHarness(h) ? h : wrap(h));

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
    coverage: { ...r.coverage, harnesses: r.coverage.harnesses.map(wrapHarness), notes: [MCP_AUDIT_NOTE, ...r.coverage.notes] },
    focus: r.focus.map((f) => ({ ...f, key: wrap(f.key), label: wrap(f.label) })),
    leaks: r.leaks.map((l) => ({ ...l, text: wrap(l.text), evidence: wrapEvidence(l.evidence) })),
    shipped: r.shipped.map((s) => ({ ...s, label: wrap(s.label) })),
    models: r.models.map((m) => ({ ...m, harness: wrapHarness(m.harness), model: wrap(m.model), display: wrap(m.display) })),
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
    "repeated edits with no passing check, Antigravity usage not reported), shipped work and its last test run, models with their tiers, disk space and " +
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

// ---- align_handoff ---------------------------------------------------------------------------------------------------

const MISSION_ID_SCHEMA: Schema = { type: "string", pattern: "^ms_[a-f0-9]{16}$" };
/** Harness ids and the aliases people type ("claude", "gemini"); engine/missions.ts normalizeHarness maps them. */
const HARNESS_SCHEMA: Schema = { type: "string", enum: ["claude-code", "claude", "codex", "antigravity", "cursor", "gemini-cli", "gemini", "opencode"] };
/** A call rebuilds a mission's stored packet (asked for, stale, or marked dirty) at most this often. */
export const HANDOFF_REFRESH_MIN_MS = 10_000;

let refreshedAt = new WeakMap<Db, Map<string, number>>();

/** Forget when each mission was last refreshed (tests). */
export function resetHandoffRefreshForTests(): void {
  refreshedAt = new WeakMap();
}

/** Claim a rebuild of this mission's packet: true at most once per HANDOFF_REFRESH_MIN_MS per mission and ledger. */
function claimRefresh(db: Db, mission_id: string, now: number): boolean {
  let m = refreshedAt.get(db);
  if (!m) refreshedAt.set(db, (m = new Map()));
  const last = m.get(mission_id);
  if (last !== undefined && now >= last && now - last < HANDOFF_REFRESH_MIN_MS) return false;
  if (m.size >= 256) m.delete(m.keys().next().value!);
  m.delete(mission_id);
  m.set(mission_id, now);
  return true;
}

function handoffTarget(ctx: ToolCtx, a: { mission_id?: string; cwd?: string }): MissionRow {
  if (a.mission_id !== undefined) {
    const m = MISSION_ID.test(a.mission_id) ? getMission(ctx.db, a.mission_id) : null;
    if (!m) throw new SteerError("unknown_mission", `No mission "${a.mission_id}" is known to Align.`);
    return m;
  }
  let folder: string | null = null;
  if (a.cwd !== undefined) {
    // The same rule as server.ts sessionFolder: a full path with no NUL, at most 4,096 characters.
    if (!path.isAbsolute(a.cwd) || a.cwd.includes("\0") || a.cwd.length > 4096) throw new SteerError("invalid_arguments", "cwd must be a full folder path.");
    folder = path.normalize(a.cwd);
  } else folder = ctx.session_cwd ?? null;
  if (!folder) throw new SteerError("invalid_arguments", "Pass mission_id or cwd: this client did not say which folder its session works in.");
  const m = missionForFolder(ctx.db, folder, ctx.now);
  if (!m) throw new SteerError("unknown_mission", "No mission is known for this folder yet. Align starts one when a session works there.");
  return m;
}

/** True when a session of the mission was active after the stored packet was built (the refresh loop has not caught up). */
function stale(db: Db, p: StoredPacket): boolean {
  const r = stmt(db, "SELECT MAX(last_active_at) AS last FROM sessions WHERE mission_id = ?").get(p.mission_id) as { last: number | null } | undefined;
  return r?.last != null && r.last > p.updated_at;
}

const REPO = "repo_and_logs";
const AGENT = "agent_reported";
const env = (source: string, v: string | null | undefined): string | null => (v == null ? null : untrusted(source, v));

/**
 * The packet for an MCP caller: every string that came from the repository, file names, commands, check output or an
 * agent goes back inside an <untrusted-text> envelope (the same two sources the Markdown uses). Ids, shas, times, enum
 * states and harness ids stay as they are.
 */
export function untrustedPacket(p: HandoffPacketV1): unknown {
  const s = p.source_verified;
  const u = p.unresolved;
  const repoList = (xs: string[] | undefined) => (xs ?? []).map((x) => untrusted(REPO, x));
  return {
    ...p,
    mission: { ...p.mission, title: env(REPO, p.mission.title), repo: env(REPO, p.mission.repo), branch: env(REPO, p.mission.branch) },
    constraints: { ...p.constraints, lanes: (p.constraints.lanes ?? []).map((l) => ({ ...l, name: untrusted(REPO, l.name), leases: repoList(l.leases) })) },
    source_verified: {
      ...s,
      commits: (s.commits ?? []).map((c) => ({ ...c, subject: untrusted(REPO, c.subject) })),
      last_check: s.last_check ? { ...s.last_check, command: env(REPO, s.last_check.command), tail: env(REPO, s.last_check.tail) } : null,
      ...(s.no_result ? { no_result: env(REPO, s.no_result) } : {}),
      ...(s.does_not_count ? { does_not_count: env(REPO, s.does_not_count) } : {}),
      ...(s.checkouts ? { checkouts: { ...s.checkouts, last_check_from: env(REPO, s.checkouts.last_check_from), ...(s.checkouts.other_check ? { other_check: env(REPO, s.checkouts.other_check) } : {}) } } : {}),
      files: (s.files ?? []).map((f) => ({ ...f, path: untrusted(REPO, f.path) })),
      receipts: (s.receipts ?? []).map((r) => ({ ...r, to: untrusted(REPO, r.to) })),
    },
    unresolved: {
      ...u,
      failing: repoList(u.failing),
      collisions: repoList(u.collisions),
      thrashing: repoList(u.thrashing),
      dispatches: repoList(u.dispatches),
      escalations: (u.escalations ?? []).map((x) => untrusted(AGENT, x)),
    },
    agent_reported: {
      objective: env(AGENT, p.agent_reported.objective),
      summaries: (p.agent_reported.summaries ?? []).map((r) => ({ ...r, text: untrusted(AGENT, r.text) })),
    },
  };
}

export const alignHandoff: Tool = {
  name: "align_handoff",
  description:
    "The handoff packet of a mission (at most 2,400 bytes of JSON, 2,200 characters of Markdown): constraints, what Align checked from the " +
    "repository and logs (HEAD, newest commits, last check, edited files), what is still open, and what agents reported (untrusted). Target: " +
    "mission_id, else cwd, else the folder this session works in. refresh rebuilds it; a call rebuilds a mission's packet at most once per 10 seconds.",
  inputSchema: {
    type: "object",
    properties: {
      mission_id: MISSION_ID_SCHEMA,
      cwd: { type: "string", minLength: 1, maxLength: 4096 },
      format: { type: "string", enum: ["json", "md"] },
      refresh: { type: "boolean" },
    },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const m = handoffTarget(ctx, a);
    let stored = readPacket(ctx.db, m.mission_id);
    // Hooks only read stored packets and align-d's loop rebuilds stale ones (every 2 s). A call rebuilds when there is
    // no packet, or when it is stale, marked dirty or a refresh is asked for, at most once per mission every 10 s: the
    // caller's own hooks move its session's last_active_at past the packet before every call, so a stored packet is
    // nearly always stale here, and without the limit every call would rebuild inside align-d.
    const wanted = !stored || Number(stored.dirty) === 1 || stale(ctx.db, stored) || a.refresh === true;
    if (wanted && (claimRefresh(ctx.db, m.mission_id, ctx.now) || !stored)) stored = materializeHandoff(ctx.db, m.mission_id, ctx.now, packetHome()) ?? stored;
    if (!stored) throw new SteerError("handoff_unavailable", "Align could not build a handoff for this mission.");
    const packet = JSON.parse(stored.packet_json) as HandoffPacketV1;
    if (a.format === "md") return { mission_id: m.mission_id, as_of: packet.as_of, chars: stored.packet_md.length, markdown: stored.packet_md };
    // bytes: the packet as stored and capped (PACKET_JSON_MAX_BYTES), before the envelopes added here.
    return { mission_id: m.mission_id, as_of: packet.as_of, bytes: Buffer.byteLength(stored.packet_json), packet: untrustedPacket(packet) };
  },
};

// ---- align_delegate --------------------------------------------------------------------------------------------------

export const alignDelegate: Tool = {
  name: "align_delegate",
  description:
    "Hand a task to a harness on a mission. A busy session gets it at its next hook; an idle one is woken when active push is on, else at its next " +
    "hook. With no live session: if the person allowed it (align mission enable --allow-spawn) and active push is on, Align starts a Claude Code or " +
    "Codex session in a lane worktree; otherwise the task is held and delivered when one starts within 24 hours. verify_cmd is text for the worker " +
    "to run itself (Align never runs it) and becomes the mission's check command unless a person chose one. Returns the dispatch receipt " +
    "(dispatch_id, rung, delivery_state).",
  inputSchema: {
    type: "object",
    properties: {
      mission_id: MISSION_ID_SCHEMA,
      harness: HARNESS_SCHEMA,
      task: { type: "string", minLength: 1, maxLength: DELEGATE_TASK_MAX_CHARS },
      verify_cmd: { type: "string", minLength: 1, maxLength: VERIFY_CMD_MAX_CHARS },
      budget_usd: { type: "number", minimum: 0, maximum: BUDGET_USD_MAX },
      requested_tier: { type: "string", enum: ["frontier", "standard", "fast"] },
      requested_model: { type: "string", minLength: 1, maxLength: REQUESTED_MODEL_MAX_CHARS },
    },
    required: ["mission_id", "harness", "task"],
    additionalProperties: false,
  },
  handler: async (ctx, a) => {
    const receipt = await delegate(ctx.db, {
      mission_id: a.mission_id,
      harness: a.harness,
      task: a.task,
      verify_cmd: a.verify_cmd ?? null,
      budget_usd: a.budget_usd ?? null,
      requested_tier: a.requested_tier ?? null,
      requested_model: a.requested_model ?? null,
      from_harness: headerHarnessFor(ctx),
      from_cwd: ctx.session_cwd ?? null,
      from_session_id: workerSession(ctx),
    }, {
      wake: ctx.wake ?? null,
      gate: ctx.pushChecks?.gate ?? null,
      delivery: ctx.pushChecks?.delivery ?? null,
      // delegate's home is the supervision home (align-d passes its layout home here): its mission-mode switch decides
      // the spawn rung, so a caller with no home (an in-process ledger) never spawns.
      home: ctx.home ?? "",
      verifier: toolVerifier(ctx),
    }, ctx.now);
    if (typeof a.verify_cmd !== "string") return receipt;
    return { ...receipt, ...missionVerifyCmd(ctx.db, receipt.dispatch_id, receipt.mission_id, a.verify_cmd, ctx.now) };
  },
};

/**
 * align_delegate's verify_cmd as the mission's check command (D37, PR 4 task 7): after the dispatch is stored, its
 * cleaned command goes through setVerifyCmd(..., "agent_mcp"), which validates it and never replaces a person's. The
 * task is handed over either way (the command stays in its work packet as text); the answer says what happened:
 * verify_cmd_saved true, or false with verify_cmd_note naming the refusal (a command that is not one validated check,
 * or a person's command already chosen for the mission). The cleaned text is saved only when cleaning left the
 * command as given (`raw`, trimmed): cleaning masks home folders (~, <name>) and secrets and joins lines, and a saved
 * check that differs from the command a session really runs never matches its runs (ingest stores the run as typed),
 * so the gate would bounce every stop of the mission. Such a command stays in the packet as text only.
 */
function missionVerifyCmd(db: Db, dispatch_id: string, mission_id: string, raw: string, now: number): { verify_cmd_saved: boolean; verify_cmd_note?: string } {
  const row = stmt(db, "SELECT verify_cmd FROM dispatches WHERE dispatch_id = ?").get(dispatch_id) as { verify_cmd: string | null } | undefined;
  const cmd = row?.verify_cmd ?? "";
  if (!cmd) return { verify_cmd_saved: false, verify_cmd_note: "No check command was left after cleaning, so the mission's check command did not change." };
  if (cmd !== raw.trim()) {
    return {
      verify_cmd_saved: false,
      verify_cmd_note: "Align changed the command to pass it on (a home folder path, a secret or a line break was masked), so it would not match the command a session runs. The mission's check command did not change; give a path relative to the repository instead. The task still names the command for the worker.",
    };
  }
  const r = setVerifyCmd(db, mission_id, cmd, "agent_mcp", null, now);
  if (r.ok) return { verify_cmd_saved: true };
  return {
    verify_cmd_saved: false,
    verify_cmd_note: `${scrubText(String(r.reason ?? "The command was refused."))} The mission's check command did not change; the task still names the command for the worker.`,
  };
}

// ---- align_steer (mission variant) -----------------------------------------------------------------------------------

const defaultSteer = TOOL_MAP.get("align_steer")!;
const steerProps = defaultSteer.inputSchema.properties!;
const MISSION_TARGET: Schema = {
  type: "object",
  properties: { mission_id: MISSION_ID_SCHEMA, harness: HARNESS_SCHEMA },
  required: ["mission_id"],
  additionalProperties: false,
};
/**
 * The default align_steer's fields without the three that only the supervisor may use: `guardrails` (a block rule on
 * another session; align_guardrail stays refused in observation mode, A6), `reply_to_escalation_id` (answering a
 * question meant for the person), and `force` (past the limit of 2 messages per session per 10 minutes). Any of them
 * is an unknown property here, so the call fails with invalid_arguments. `mode` is narrowed to the two modes an agent
 * may send another (engine/dispatch.ts PEER_STEER_MODES): its text is read, never enforced as a blocked Stop or a
 * refused tool call.
 */
const { guardrails: _guardrails, reply_to_escalation_id: _reply, force: _force, ...peerProps } = steerProps;
const PEER_MODE: Schema = { type: "string", enum: [...PEER_STEER_MODES] };

/** The mission a target names: a bare "ms_..." id or { mission_id, harness? }. Null for a session or workstream target. */
function missionTarget(t: unknown): { mission_id: string; harness: string | null } | null {
  if (typeof t === "string") return MISSION_ID.test(t) ? { mission_id: t, harness: null } : null;
  if (t && typeof t === "object" && "mission_id" in t) {
    const o = t as { mission_id: string; harness?: string };
    return { mission_id: o.mission_id, harness: o.harness ?? null };
  }
  return null;
}

/** A session or workstream target: a bare id is a known session, else a workstream id ("name@branch"), else a session. */
function sessionTarget(db: Db, t: unknown): { session_id: string } | { workstream_id: string } {
  if (typeof t === "string") {
    const known = stmt(db, "SELECT 1 FROM sessions WHERE session_id = ?").get(t);
    return !known && t.includes("@") ? { workstream_id: t } : { session_id: t };
  }
  return t as { session_id: string } | { workstream_id: string };
}

/**
 * align_steer on the mission profile. Every agent session reaches this profile once mission mode is on, so whatever it
 * sends is a message from another agent session (D36), whichever target it names: a mission ("ms_..." or
 * { mission_id, harness? }), a session, or a workstream; a mission or workstream reaches the sessions that can take it
 * soon (engine/dispatch.ts STEER_FANOUT_IDLE_MS).
 * The text is scrubbed, capped at 4,000 characters, rate limited per sender and shown under the peer header (engine/
 * dispatch.ts). It never carries guardrails or answers an escalation: those stay with the supervisor's own tools.
 */
export const alignSteerMission: Tool = {
  name: "align_steer",
  description:
    "Send a message to other agent sessions: a session, a workstream, or a mission (\"ms_...\" or { mission_id, harness? }: of that harness when " +
    "given). A workstream or mission reaches its busy and paused sessions and those active in the last 30 minutes, one message each; a message to " +
    "several sessions is not pushed, each takes it at its next hook. The text arrives as a message from another agent session, not from the person, " +
    `with secrets and home paths removed; at most ${PEER_STEER_MAX_CHARS} characters and ${PEER_MSG_PER_WINDOW} messages per 10 minutes per sender. ` +
    "Modes: next_turn (at its next prompt) or mid_turn_advisory (context at its next tool call). Guardrails, interrupts, stop gates and answers to a " +
    "session's questions are not sent this way. At most 2 messages per session per 10 minutes. A named session must have been active in the last 24 " +
    "hours; one idle for more than 30 minutes is not woken.",
  inputSchema: {
    ...defaultSteer.inputSchema,
    properties: {
      ...peerProps,
      mode: PEER_MODE,
      target: { oneOf: [...(steerProps.target.oneOf ?? []), MISSION_TARGET] },
      message: { type: "string", minLength: 1, maxLength: PEER_STEER_MAX_CHARS },
    },
  },
  handler: async (ctx, a) => {
    const fields = { mode: a.mode, message: a.message, priority: a.priority, ttl_minutes: a.ttl_minutes };
    const deps = {
      wake: ctx.wake ?? null, gate: ctx.pushChecks?.gate ?? null, delivery: ctx.pushChecks?.delivery ?? null,
      caller: { session_id: workerSession(ctx), harness: headerHarnessFor(ctx), cwd: ctx.session_cwd ?? null }, home: packetHome(),
      verifier: toolVerifier(ctx),
    };
    const mission = missionTarget(a.target);
    const r = mission
      ? await steerMission(ctx.db, { target: mission, ...fields }, deps, ctx.now)
      : await steerSessions(ctx.db, { target: sessionTarget(ctx.db, a.target), ...fields }, deps, ctx.now);
    return steerReceipts(ctx, r);
  },
};

// ---- align_mode ------------------------------------------------------------------------------------------------------

/**
 * The verifier for the person's proofs behind a mode row or a Mission Pass: the approval key of the supervision home
 * align-d runs with, else of the home this ledger is in.
 */
function toolVerifier(ctx: ToolCtx): ProofVerifier {
  // In align-d, the verifier it set for the mission guard (B4.2), so the tools and the hook read proofs alike.
  return configuredGuardVerifier() ?? (ctx.home ? homeProofVerifier(ctx.home) : dbProofVerifier(ctx.db));
}

const MODE_SOURCE = "align_mode";
const MODE_TTL_MAX_MINUTES = AGENT_MODE_TTL_MAX_MS / 60_000;

interface CallerRow {
  session_id: string;
  harness: string;
  mission_id: string | null;
  workstream_id: string | null;
  repo_root: string | null;
}

/** The calling session (its MCP session, else its harness and folder, engine/dispatch.ts callerSession), or null. */
function modeCaller(ctx: ToolCtx): CallerRow | null {
  const id = callerSession(ctx.db, { session_id: workerSession(ctx), harness: headerHarnessFor(ctx), cwd: ctx.session_cwd ?? null }, ctx.now);
  return id ? sessionRow(ctx.db, id) : null;
}

function sessionRow(db: Db, session_id: string): CallerRow | null {
  const r = stmt(db, "SELECT session_id, harness, mission_id, workstream_id, repo_root FROM sessions WHERE session_id = ?").get(session_id) as CallerRow | undefined;
  return r ? { ...r } : null;
}

/** The calling session's own target at a level (its id, mission, workstream, or repository folder), or null. */
function ownTarget(s: CallerRow | null, scope: ScopeLevel): string | null {
  if (!s) return null;
  if (scope === "session") return s.session_id;
  if (scope === "mission") return s.mission_id;
  if (scope === "workstream") return s.workstream_id;
  return s.repo_root;
}

/** A target id as an agent sees it: ids as they are; folder-derived names inside an untrusted envelope, home as ~. */
function shownTarget(scope: ScopeLevel, id: string): string {
  if (scope === "session" || scope === "mission") return id;
  return untrusted(MODE_SOURCE, maskHomePaths(id, packetHome()));
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function rowView(r: ModeRow): Record<string, unknown> {
  return {
    mode_id: r.mode_id,
    scope: r.scope,
    target_id: shownTarget(r.scope, r.target_id),
    mode: r.mode,
    allow_docs: Number(r.allow_docs) === 1,
    protect_main: Number(r.protect_main) !== 0,
    set_by: r.set_by,
    expires_at: isoOrNull(r.expires_at),
    reason: r.reason ? untrusted(MODE_SOURCE, scrubText(r.reason)) : null,
    // A row turned off without the person's signed decision: it still holds.
    ...(Number(r.active) === 1 ? {} : { still_holds: "turned off without the person's approval, so it still applies" }),
  };
}

function modeSummary(effective: readonly ModeRow[], passUntil: number | null): string {
  const pass = passUntil === null ? "No Mission Pass." : `Mission Pass until ${isoOrNull(passUntil)}.`;
  if (!effective.length) return `No scope mode applies. ${pass}`;
  const parts = effective.map((r) => `${r.mode.replace(/_/g, " ")} (${r.scope})`);
  return `Applies: ${parts.join(", ")}. Every one of them applies at once. ${pass}`;
}

function requireScopeTarget(ctx: ToolCtx, a: { scope?: ScopeLevel; target_id?: string }, caller: CallerRow | null, what: string): { scope: ScopeLevel; target_id: string } {
  const scope = a.scope ?? "session";
  const target = a.target_id ?? ownTarget(caller, scope);
  if (!target) {
    throw new SteerError(
      "invalid_arguments",
      caller
        ? `This session has no ${scope} to ${what}; pass target_id.`
        : `Align does not know which session is calling, so pass scope and target_id to ${what}.`,
    );
  }
  if (scope === "mission" && !(MISSION_ID.test(target) && getMission(ctx.db, target))) throw new SteerError("unknown_mission", `No mission "${target.slice(0, 80)}" is known to Align.`);
  if (scope === "session" && !sessionRow(ctx.db, target)) throw new SteerError("unknown_session", `No session "${target.slice(0, 80)}" is known to Align.`);
  if (scope === "repo" && !path.isAbsolute(target)) throw new SteerError("invalid_arguments", "A repository target_id must be the repository's full folder path.");
  return { scope, target_id: target };
}

function modeStatusResult(ctx: ToolCtx, a: { scope?: ScopeLevel; target_id?: string }, caller: CallerRow | null): unknown {
  const verifier = toolVerifier(ctx);
  let t: Targets;
  let target: Record<string, unknown>;
  if (a.scope === undefined && a.target_id === undefined) {
    if (!caller) throw new SteerError("invalid_arguments", "Align does not know which session is calling, so pass scope and target_id.");
    t = { session_id: caller.session_id, mission_id: caller.mission_id, workstream_id: caller.workstream_id, repo_root: caller.repo_root };
    target = { session_id: caller.session_id };
  } else {
    const st = requireScopeTarget(ctx, a, caller, "read");
    let key: string;
    try {
      key = modeTargetId(st.scope, st.target_id, ctx.now);
    } catch (err) {
      throw new SteerError("invalid_arguments", (err as Error).message);
    }
    t = {
      session_id: st.scope === "session" ? key : null,
      mission_id: st.scope === "mission" ? key : null,
      workstream_id: st.scope === "workstream" ? key : null,
      repo_root: null,
      repo_key: st.scope === "repo" ? key : null,
    };
    target = { scope: st.scope, target_id: shownTarget(st.scope, key) };
  }
  const s = modeStatus(ctx.db, verifier, t, ctx.now);
  return {
    target,
    rows: s.rows.map(rowView),
    effective: s.effective.map((r) => ({ mode_id: r.mode_id, scope: r.scope, mode: r.mode })),
    mission_pass_until: isoOrNull(s.pass_until),
    // Boundaries as an agent may see them: kinds, channels and counts, never the terms.
    boundaries: boundaryLines(liveBoundaries(ctx.db, verifier, ctx.now), true),
    summary: modeSummary(s.effective, s.pass_until),
  };
}

function modeSetResult(ctx: ToolCtx, a: { mode?: "design_only" | "draft_only" | "gated"; scope?: ScopeLevel; target_id?: string; ttl_minutes?: number; reason?: string }, caller: CallerRow | null): unknown {
  if (!a.mode) throw new SteerError("invalid_arguments", "set needs mode: design_only, draft_only or gated.");
  const st = requireScopeTarget(ctx, a, caller, "set a mode on");
  const ttl = a.ttl_minutes === undefined ? AGENT_MODE_TTL_DEFAULT_MS : Math.min(a.ttl_minutes, MODE_TTL_MAX_MINUTES) * 60_000;
  let row: ModeRow;
  try {
    row = setMode(ctx.db, {
      scope: st.scope, target_id: st.target_id, mode: a.mode, allow_docs: false, protect_main: true, expires_at: ctx.now + ttl, reason: a.reason ?? null, set_by: "agent_mcp",
    }, ctx.now);
  } catch (err) {
    throw new SteerError("invalid_arguments", (err as Error).message);
  }
  // A new lock: the hook clients' offline copy follows (engine/lock-mirror.ts).
  if (ctx.home) writeLockMirror(ctx.db, ctx.home, toolVerifier(ctx), ctx.now);
  else noteLockWrite();
  return {
    ...rowView(row),
    note: `Set until ${isoOrNull(row.expires_at)}. It applies together with every other mode here; only the person can end it sooner.`,
  };
}

function modeRequestResult(ctx: ToolCtx, a: { mode?: "design_only" | "draft_only" | "gated"; scope?: ScopeLevel; target_id?: string; reason?: string }, caller: CallerRow | null): unknown {
  // The person is asked on behalf of a session: the caller, or the session named as the target.
  const asker = caller ?? (a.scope === "session" && a.target_id ? sessionRow(ctx.db, a.target_id) : null);
  if (!asker) throw new SteerError("unknown_session", "Align does not know which session is calling, so it cannot ask the person for it. Pass scope session and your session id as target_id.");
  // Agent text shown to the person: scrubbed, on one line, quotes made plain, clipped.
  const plain = (s: string, n: number): string => scrubText(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/["\u201c\u201d]/g, "'").trim().slice(0, n);
  const where = a.scope ? `the ${a.scope} lock${a.target_id ? ` on "${plain(maskHomePaths(a.target_id, packetHome()), 120)}"` : " that applies to it"}` : "a lock that applies to it";
  const to = a.mode ? `, to ${a.mode.replace(/_/g, " ")}` : "";
  const reason = a.reason ? plain(a.reason, MODE_REASON_MAX) : "";
  // A reason that already ends a sentence keeps its own mark, so the question never reads `."."`.
  const stop = /[.?!]$/.test(reason) ? "" : ".";
  const question = `An agent session asks you to loosen ${where}${to}.${reason ? ` Its reason, in its own words: "${reason}"${stop}` : ""} `
    + "Only you can loosen a lock: run align mode status in your terminal to see the locks; loosening one asks for your approval key.";
  const open = stmt(ctx.db, "SELECT escalation_id FROM escalations WHERE session_id = ? AND kind = 'permission_block' AND status = 'open' AND question_text = ? LIMIT 1")
    .get(asker.session_id, question) as { escalation_id: string } | undefined;
  const id = open?.escalation_id
    ?? openEscalation(ctx.db, { session_id: asker.session_id, harness: asker.harness, workstream_id: asker.workstream_id ?? "", kind: "permission_block", question }, ctx.now);
  return { escalation_id: id, note: "Asked the person. Nothing changed: every lock still applies until they loosen it." };
}

/**
 * align_mode (B5, PLAN PR 3 task 16): read the scope modes that apply, add a stricter one, or ask the person to loosen
 * one. Nothing here can loosen: `unrestricted` is not in the mode list, no action ends a row, and `request` only
 * opens a permission_block escalation for the person.
 * - status: with no scope, every row that holds for the calling session (session, mission, workstream, repository)
 *   and the ones that apply; with scope (and target_id, else the caller's own), the rows at that one target. Reasons
 *   are scrubbed and inside an untrusted envelope; boundaries are listed without their terms.
 * - set: setMode with set_by agent_mcp, scope default session, target default the caller's own, an end time
 *   ttl_minutes from now (default 120, at most 1,440).
 * - request: one open escalation per session and question; needs the calling session (or scope session and its id).
 */
export const alignMode: Tool = {
  name: "align_mode",
  description:
    "Read or tighten a scope mode (design_only, draft_only, gated). status lists the modes that apply to this session and why; set adds a " +
    "stricter mode for at most 24 hours (default 2); every mode applies at once, so a new one never loosens another. Only the person can loosen " +
    "or end a mode; request asks them through an escalation and changes nothing.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "set", "request"] },
      mode: { type: "string", enum: ["design_only", "draft_only", "gated"] },
      scope: { type: "string", enum: [...SCOPE_LEVELS] },
      target_id: { type: "string", minLength: 1, maxLength: MODE_TARGET_MAX },
      ttl_minutes: { type: "integer", minimum: 1, maximum: MODE_TTL_MAX_MINUTES },
      reason: { type: "string", maxLength: MODE_REASON_MAX },
    },
    required: ["action"],
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const caller = modeCaller(ctx);
    if (a.action === "status") return modeStatusResult(ctx, a, caller);
    if (a.action === "set") return modeSetResult(ctx, a, caller);
    return modeRequestResult(ctx, a, caller);
  },
};

// ---- align_sent_log --------------------------------------------------------------------------------------------------

/** The windows align_sent_log reads, by name. */
export const SENT_LOG_WINDOWS: Readonly<Record<"24h" | "7d" | "30d", number>> = { "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY };
/** Most bytes of JSON one align_sent_log result may hold (older actions are left out to fit). */
export const SENT_LOG_MAX_BYTES = 6000;
/** Actions returned when no limit is given, and the most a caller may ask for. */
export const SENT_LOG_DEFAULT_LIMIT = 20;
export const SENT_LOG_LIMIT_MAX = 50;
/** Characters of a target or a repository folder shown per action (the stored text keeps up to 300). */
const SENT_TEXT_SHOWN = 160;
const SENT_SOURCE = "sent_log";
/** The tool's status names and the ledger statuses each one reads. "pending" is waiting on the person or on the retry. */
const SENT_STATUS: Readonly<Record<"pending" | "sent" | "drafted" | "failed" | "blocked", readonly ActionStatus[]>> = {
  pending: ["pending_approval", "approved"],
  sent: ["sent"],
  drafted: ["drafted"],
  failed: ["failed"],
  blocked: ["blocked"],
};
/** An operation name as Align writes them (send_message, git_push, pr_create); anything else is shown wrapped. */
const PLAIN_OPERATION = /^[a-z][a-z0-9_]{0,79}$/;

type SentScope = { mission_id: string } | { repo: string } | { session_id: string };
interface SentFilter { mission_id?: string; repo_root?: string; session_id?: string }

/**
 * Whose actions align_sent_log lists: the mission given; else the mission of the folder this client's session works in
 * (x-align-cwd); else the calling session's mission; else that folder's repository (the actions of every session that
 * worked in it); else the calling session alone.
 */
function sentLogScope(ctx: ToolCtx, mission_id: string | undefined): { filter: SentFilter; scope: SentScope } {
  if (mission_id !== undefined) {
    const m = MISSION_ID.test(mission_id) ? getMission(ctx.db, mission_id) : null;
    if (!m) throw new SteerError("unknown_mission", `No mission "${mission_id.slice(0, 80)}" is known to Align.`);
    return { filter: { mission_id: m.mission_id }, scope: { mission_id: m.mission_id } };
  }
  const folder = ctx.session_cwd ?? null;
  const byFolder = folder ? missionForFolder(ctx.db, folder, ctx.now) : null;
  if (byFolder) return { filter: { mission_id: byFolder.mission_id }, scope: { mission_id: byFolder.mission_id } };
  const caller = modeCaller(ctx);
  if (caller?.mission_id) return { filter: { mission_id: caller.mission_id }, scope: { mission_id: caller.mission_id } };
  const repo = (folder ? resolveRepo(folder, ctx.now).repo_root : null) ?? caller?.repo_root ?? null;
  if (repo) return { filter: { repo_root: repo }, scope: { repo: sentText(repo) } };
  if (caller) return { filter: { session_id: caller.session_id }, scope: { session_id: caller.session_id } };
  throw new SteerError("invalid_arguments", "Pass mission_id: this client did not say which folder or session it works in.");
}

/** Agent-written or path-derived text for a model: home folder as ~, clipped, inside an untrusted envelope. */
function sentText(s: string, max = SENT_TEXT_SHOWN): string {
  const masked = maskHomePaths(s, packetHome());
  return untrusted(SENT_SOURCE, masked.length > max ? `${masked.slice(0, max - 3)}...` : masked);
}

/** One ledger row as a model receives it: ids, times and Align's own labels as they are; everything else wrapped. */
function sentEntry(r: ActionRow): Record<string, unknown> {
  return {
    action_id: r.action_id,
    // When it happened: a send held yesterday and sent today is dated by its send (resultAt), not its hold.
    at: new Date(resultAt(r)).toISOString(),
    channel: r.channel,
    operation: PLAIN_OPERATION.test(r.operation) ? r.operation : sentText(r.operation),
    status: r.status,
    target: sentText(r.recipient_or_target),
    summary: r.subject_or_summary === null ? null : sentText(r.subject_or_summary, 200),
    receipt: r.receipt_url === null ? null : untrusted(SENT_SOURCE, r.receipt_url),
    // A blocked row's reason is one of Align's labels (secret, term, em_dash, destructive:...), never agent text.
    ...(r.status === "blocked" && r.blocked_reason ? { reason: r.blocked_reason } : {}),
  };
}

/** Whether a row still waits: a hold within its 24 hours, or an approval nobody used within its 30 minutes. */
function stillWaiting(r: ActionRow, now: number): boolean {
  if (r.status === "pending_approval") return r.ts + PENDING_TTL_MS > now;
  return r.status === "approved" && r.approval_consumed_at === null && r.approved_at !== null && r.approved_at + APPROVED_TTL_MS > now;
}

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

/**
 * align_sent_log (PLAN PR 4 task 9, B5): the External Action Ledger for one mission (or repository, or session), newest
 * first: what was sent, drafted, held for the person, blocked or failed, with receipts. Read-only, so it is served in
 * observation mode with mission mode off and on. Targets, summaries, receipts and odd operation names are untrusted
 * text; home paths show as ~. `pending` counts the holds and approvals still waiting in the scope. The result is at
 * most SENT_LOG_MAX_BYTES of JSON: older actions that do not fit are left out and counted in `omitted`.
 */
export const alignSentLog: Tool = {
  name: "align_sent_log",
  description:
    "The External Action Ledger: emails, chat messages, pull requests, pushes, Drive files, packages and cloud machines that agents sent, drafted, " +
    "held for the person's approval (pending), had blocked, or that failed, newest first, with receipts. Check it before sending so nothing goes " +
    "out twice. Scope: mission_id, else the mission of the folder this session works in, else its repository. window 24h, 7d (default) or 30d; " +
    "limit 1 to 50 (default 20). Targets, summaries and receipts come back as untrusted text. At most 6,000 bytes; older actions that do not fit " +
    "are counted in omitted.",
  inputSchema: {
    type: "object",
    properties: {
      mission_id: { type: "string", pattern: "^ms_[A-Za-z0-9_-]+$", maxLength: 80 },
      window: { type: "string", enum: ["24h", "7d", "30d"] },
      status: { type: "string", enum: ["pending", "sent", "drafted", "failed", "blocked"] },
      limit: { type: "integer", minimum: 1, maximum: SENT_LOG_LIMIT_MAX },
    },
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const window = (a.window ?? "7d") as keyof typeof SENT_LOG_WINDOWS;
    const since = ctx.now - SENT_LOG_WINDOWS[window];
    const limit = Math.min(SENT_LOG_LIMIT_MAX, Math.max(1, a.limit ?? SENT_LOG_DEFAULT_LIMIT));
    const { filter, scope } = sentLogScope(ctx, a.mission_id);
    const status = a.status === undefined ? undefined : [...SENT_STATUS[a.status as keyof typeof SENT_STATUS]];
    // What still waits, whatever the window: a hold lives PENDING_TTL_MS from its ts, and an approval (given while the
    // hold lived) APPROVED_TTL_MS after that, so no waiting row is older than both together.
    const waitingSince = ctx.now - PENDING_TTL_MS - APPROVED_TTL_MS;
    const waiting = listActions(ctx.db, { ...filter, since: waitingSince, status: ["pending_approval", "approved"], limit: LIST_ACTIONS_MAX })
      .filter((r) => stillWaiting(r, ctx.now));
    const pending = waiting.length;
    // status "pending" lists only what still waits (the count's rows): a hold or approval whose time ran out, or an
    // approval a retry already used, is not pending, though the sweep may not have changed its status yet.
    // The window and the order go by when each outcome happened (listActionsByResult): a send held before the window
    // and sent inside it is listed, so an agent checking before it sends does not send it again.
    const rows = a.status === "pending" ? waiting.filter((r) => r.ts >= since).slice(0, limit) : listActionsByResult(ctx.db, { ...filter, since, status, limit }).rows;
    const out: Record<string, unknown> & { actions: unknown[] } = { scope, window, actions: [], pending };
    if (pending) out.pending_note = "Held for the person's approval: do not send these again another way. Make the same call again after they approve it.";
    const entries = rows.map(sentEntry);
    let shown = 0;
    for (const e of entries) {
      out.actions.push(e);
      if (jsonBytes(out) > SENT_LOG_MAX_BYTES) {
        out.actions.pop();
        break;
      }
      shown++;
    }
    if (shown < entries.length) {
      out.omitted = entries.length - shown;
      out.omitted_note = "Older actions did not fit. Ask for a shorter window, a status, or a lower limit.";
      while (out.actions.length && jsonBytes(out) > SENT_LOG_MAX_BYTES) {
        out.actions.pop();
        out.omitted = entries.length - out.actions.length;
      }
    }
    return out;
  },
};

// ---- align_watch -----------------------------------------------------------------------------------------------------

/** Most watches align_watch list returns. */
export const WATCH_LIST_MAX = 50;
/** Largest align_watch list result, in bytes of JSON; active watches that do not fit are counted in `omitted_active`. */
export const WATCH_LIST_MAX_BYTES = 6000;
/** Bytes kept free in a list result for `omitted_active` and `omitted_note`. */
const WATCH_LIST_NOTE_ROOM = 160;
/** Source name on every <untrusted-text> envelope align_watch returns. */
const WATCH_SOURCE = "align_watch";

// What a watch watches, plus three settings of the watch itself (wake_session_id, ttl_hours, label), which the handler
// lifts out before engine/watches.ts sees the target. No regex (agents match literal text only) and no lease fields.
const WATCH_TARGET: Schema = {
  type: "object",
  properties: {
    pid: { type: "integer", minimum: 1, maximum: 4194304 },
    path: { type: "string", minLength: 1, maxLength: 1024 },
    contains: { type: "string", minLength: 1, maxLength: 200 },
    pr: { type: "integer", minimum: 1, maximum: 10000000 },
    run_id: { type: "integer", minimum: 1 },
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$" },
    session_id: { type: "string", minLength: 1, maxLength: 512 },
    idle_minutes: { type: "integer", minimum: 5, maximum: 1440 },
    wake_session_id: { type: "string", minLength: 1, maxLength: 512 },
    ttl_hours: { type: "integer", minimum: 1, maximum: 72 },
    label: { type: "string", minLength: 1, maxLength: 120 },
  },
  additionalProperties: false,
};

const WATCH_SET_BY: Readonly<Record<string, string>> = {
  human_cli: "person", human_ui: "person", human_remote: "person", agent_cli: "agent", agent_mcp: "agent", auto_watcher: "align",
};

/** A refusal of engine/watches.ts as this tool's error: its code (invalid reads invalid_arguments) and its sentence. */
function watchRefusal(err: unknown): never {
  if (err instanceof WatchError) throw new SteerError(err.code === "invalid" ? "invalid_arguments" : err.code, err.message);
  throw err;
}

/** A watch's status as a reader sees it: an active row past its end time has ended, whether or not the service marked it. */
const watchStatus = (row: WatchRow, now: number): string => (row.status === "active" && Number(row.expires_at) <= now ? "expired" : row.status);
const watchIso = (ms: number | null | undefined): string | null => (ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());

/** One watch as align_watch list returns it. Labels, summaries and reasons are untrusted text; no target is shown. */
function watchEntry(row: WatchRow, now: number, caller: string | null): Record<string, unknown> {
  const e: Record<string, unknown> = {
    watch_id: row.watch_id,
    kind: row.kind,
    label: untrusted(WATCH_SOURCE, String(row.label ?? "")),
    status: watchStatus(row, now),
    set_by: WATCH_SET_BY[row.created_by] ?? "align",
    yours: caller !== null && row.created_session_id === caller,
    last_checked_at: watchIso(row.last_checked_at),
    expires_at: watchIso(row.expires_at),
    last_state_summary: row.last_state_summary == null ? null : untrusted(WATCH_SOURCE, String(row.last_state_summary)),
  };
  if (Number(row.auto_heal) === 1) e.auto_heal = true;
  if (row.trigger_reason != null) e.trigger_reason = untrusted(WATCH_SOURCE, String(row.trigger_reason));
  if (row.triggered_at != null) e.triggered_at = watchIso(row.triggered_at);
  return e;
}

/** What the caller hears after an add: how often it is checked, until when, and where the result shows. */
function watchNote(row: WatchRow): string {
  const every = Number(row.poll_interval_ms) >= 60_000 ? `${Math.round(Number(row.poll_interval_ms) / 60_000)} min` : `${Math.round(Number(row.poll_interval_ms) / 1000)} s`;
  const github = row.kind === "github_pr" || row.kind === "github_ci" ? " through the person's own gh login" : "";
  const heal = Number(row.auto_heal) === 1 ? " When a check fails, its log is sent to your session so you can fix it, a few times at most." : "";
  return `Align's background service checks this every ${every}${github} with no model call, and tells the person when it changes. align_watch list shows its state.${heal}`;
}

/** Why align_watch refuses auto_heal for a caller whose own hook did not record the call (engine/dispatch.ts provenCaller). */
export const WATCH_HEAL_CALLER_TEXT =
  "Align cannot tell for certain which session is asking, so it will not send automatic fixes on this watch. Add the watch without auto_heal, or ask the person to run align watch add with --auto-heal and --heal-session <your session id> in their terminal.";

/**
 * align_watch (PLAN PR 5 task 11): add, list or cancel a watch that Align's background service checks with no model
 * call. A watch added here is an agent's (created_by agent_mcp, never taken from the arguments): engine/watches.ts
 * keeps its file paths inside the caller's repository or working folder, its GitHub repository to one a git remote
 * there names, its lifetime to 72 hours, and an automatic CI fix to the calling session. The calling session is the
 * one the MCP session or the client's harness and folder name (modeCaller); a caller Align cannot place gets a watch
 * with no session. That is a guess, good enough to scope a watch. An automatic fix (auto_heal) is Align's own message
 * and a wake, so it is accepted only from the session whose own hook recorded this align_watch call (provenCaller);
 * any other caller, and every harness that runs no hook before an MCP call, is refused (WATCH_HEAL_CALLER_TEXT). cancel ends a watch an agent added; a person's, and one Align
 * keeps on a cloud VM or a notebook, is refused (not_allowed). It tightens and loosens nothing, so it is served in observation mode too.
 */
export const alignWatch: Tool = {
  name: "align_watch",
  description:
    "A watch Align's background service checks with no model call, so you do not poll: it tells the person when a process exits (pid), a file " +
    "changes (file_mtime) or gains a line containing some text (file_regex with target.contains), a pull request's checks or state change " +
    "(github_pr with target.pr and target.repo as owner/name), a CI run finishes (github_ci with target.run_id and target.repo), or a session " +
    "finishes (session_done) or sits idle (session_idle, target.idle_minutes). action add needs kind and target; target may also carry " +
    "ttl_hours (1 to 72, default 24), label, and wake_session_id. auto_heal (github kinds) sends a failing check's log to your own session; " +
    "it is refused when Align cannot tell for certain which session is calling. " +
    "Files must be inside your repository or working folder. action list shows watches and their state (at most 50); action cancel needs " +
    "watch_id and ends a watch an agent added, never one a person set or one Align keeps on a cloud VM or a notebook. It runs no shell command.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "list", "cancel"] },
      kind: { type: "string", enum: ["pid", "file_mtime", "file_regex", "github_pr", "github_ci", "session_done", "session_idle"] },
      target: WATCH_TARGET,
      auto_heal: { type: "boolean" },
      watch_id: { type: "string", pattern: "^wt_[a-f0-9]{16}$" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  handler: (ctx, a) => {
    const caller = modeCaller(ctx);
    const given = (name: string): boolean => a[name] !== undefined;
    if (a.action === "list") {
      const extra = ["kind", "target", "auto_heal", "watch_id"].find(given);
      if (extra) throw new SteerError("invalid_arguments", `list takes no ${extra}.`);
      // The caller's own running watches first, then the other running ones, then the ones that ended, each newest
      // first. Every active watch is read (there are at most MAX_ACTIVE_WATCHES), so the count left out is exact.
      const active = listWatches(ctx.db, { status: ["active"], limit: MAX_ACTIVE_WATCHES });
      const ended = listWatches(ctx.db, { status: ["triggered", "failed", "cancelled", "expired"], limit: WATCH_LIST_MAX });
      const mine = (row: WatchRow): boolean => caller !== null && row.created_session_id === caller.session_id;
      const rows = [...active.filter(mine), ...active.filter((row) => !mine(row)), ...ended].slice(0, WATCH_LIST_MAX);
      const out: Record<string, unknown> & { watches: unknown[] } = { watches: [] };
      let shown = 0;
      for (const row of rows) {
        out.watches.push(watchEntry(row, ctx.now, caller?.session_id ?? null));
        if (jsonBytes(out) > WATCH_LIST_MAX_BYTES - WATCH_LIST_NOTE_ROOM) {
          out.watches.pop();
          break;
        }
        shown++;
      }
      if (shown < active.length + ended.length) {
        const left = Math.max(0, active.length - shown);
        out.omitted_active = left;
        out.omitted_note = left > 0 ? "More active watches did not fit. If you no longer need a watch you added yourself, cancel it." : "Older watches that ended are not shown.";
      }
      return out;
    }
    if (a.action === "cancel") {
      const extra = ["kind", "target", "auto_heal"].find(given);
      if (extra) throw new SteerError("invalid_arguments", `cancel takes watch_id, not ${extra}.`);
      if (!a.watch_id) throw new SteerError("invalid_arguments", "cancel needs watch_id; align_watch list shows them.");
      let row: WatchRow;
      try {
        row = cancelWatch(ctx.db, a.watch_id, "agent_mcp", ctx.now);
      } catch (err) {
        watchRefusal(err);
      }
      return {
        watch_id: row.watch_id, kind: row.kind, label: untrusted(WATCH_SOURCE, String(row.label ?? "")), status: watchStatus(row, ctx.now),
        note: row.status === "cancelled" ? "The watch is cancelled." : `The watch had already ended (${watchStatus(row, ctx.now)}).`,
      };
    }
    if (given("watch_id")) throw new SteerError("invalid_arguments", "add takes kind and target, not watch_id.");
    if (!a.kind || !a.target) throw new SteerError("invalid_arguments", "add needs kind and target, for example kind pid with target {pid: 4242}.");
    const { wake_session_id, ttl_hours, label, ...fields } = a.target as Record<string, unknown>;
    const cwd = typeof ctx.session_cwd === "string" && path.isAbsolute(ctx.session_cwd) && !ctx.session_cwd.includes("\0") ? ctx.session_cwd : null;
    const repoRoot = cwd ? resolveRepo(cwd, ctx.now).repo_root : null;
    // An automatic fix is Align's own forced message to the session that asked, and may wake it. The session that
    // asked must therefore be known for certain, and modeCaller is a guess a caller can steer (its harness and folder
    // are headers any client can send). Only the session whose own hook recorded this very call counts.
    const proven = a.auto_heal === true ? provenCaller(ctx.db, { session_id: workerSession(ctx), harness: headerHarnessFor(ctx) }, "align_watch", ctx.now) : null;
    const input: AddWatchInput = {
      kind: a.kind as WatchKind,
      target: fields as WatchTarget,
      created_by: "agent_mcp",
      created_session_id: proven ?? caller?.session_id ?? null,
      ...(cwd ? { cwd } : {}),
      ...(repoRoot ? { repo_root: repoRoot } : {}),
      ...(a.auto_heal !== undefined ? { auto_heal: a.auto_heal as boolean } : {}),
      ...(wake_session_id !== undefined ? { wake_session_id: wake_session_id as string } : {}),
      ...(ttl_hours !== undefined ? { ttl_ms: (ttl_hours as number) * HOUR } : {}),
      ...(label !== undefined ? { label: label as string } : {}),
    };
    let row: WatchRow;
    try {
      // Every other check first (a malformed request hears about its arguments), then the proof, then the row.
      const ready = prepareWatch(ctx.db, input, ctx.now);
      if (Number(ready.row.auto_heal) === 1 && !proven) throw new SteerError("not_allowed", WATCH_HEAL_CALLER_TEXT);
      row = storeWatch(ctx.db, ready);
    } catch (err) {
      watchRefusal(err);
    }
    return {
      watch_id: row.watch_id, kind: row.kind, label: untrusted(WATCH_SOURCE, String(row.label ?? "")), status: row.status,
      expires_at: watchIso(row.expires_at), note: watchNote(row),
    };
  },
};

export const MISSION_TOOLS: Tool[] = [alignAudit, alignHandoff, alignDelegate, alignSteerMission, alignMode, alignSentLog, alignWatch];
export const MISSION_TOOL_MAP = new Map(MISSION_TOOLS.map((t) => [t.name, t]));

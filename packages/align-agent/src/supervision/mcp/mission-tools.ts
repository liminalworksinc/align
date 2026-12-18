// Tools of the mission MCP profile (/mcp?profile=mission, `align supervise mcp-stdio --profile mission` and the adapter
// bridge path /<token>/mcp?profile=mission). server.ts imports this module only for role "mission", so the default
// endpoint loads nothing from here. align_audit (PR 1); align_handoff, align_delegate and the mission variant of
// align_steer (PR 2), which takes the place of the default align_steer on this profile only.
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
  delegate, steerMission, steerSessions, BUDGET_USD_MAX, DELEGATE_TASK_MAX_CHARS, PEER_STEER_MODES, REQUESTED_MODEL_MAX_CHARS, VERIFY_CMD_MAX_CHARS,
} from "../engine/dispatch.ts";
import { PEER_MSG_PER_WINDOW, PEER_STEER_MAX_CHARS } from "../engine/mc-thresholds.ts";
import { materializeHandoff, packetHome, readPacket, type HandoffPacketV1, type StoredPacket } from "../engine/handoff.ts";
import { SteerError } from "../engine/mailbox.ts";
import { getMission, missionForFolder, MISSION_ID, type MissionRow } from "../engine/missions.ts";
import { AUDIT_MCP_MAX_BYTES, AUDIT_RESOURCES_MAX_AGE_MS, fitAudit, runAudit, type AuditReport, type Leak } from "../engine/audit.ts";
import { latestResourcesSnapshot, type CacheFinding, type CacheScan } from "../engine/resources.ts";
import { layout } from "../paths.ts";
import { platformAdapter, type DiskStatus } from "../platform/os.ts";
import { DAY, resolveWindow, type ResolvedWindow, type WindowSpec } from "../time.ts";
import { untrusted } from "../untrusted.ts";
import type { TranscriptRoots } from "../workers/transcripts.ts";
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
    "The verified handoff packet of a mission (at most 2,400 bytes of JSON, 2,200 characters of Markdown): constraints, what Align checked from the " +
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
    "hook; with no live session the task is held and delivered when one starts within 24 hours (Align does not start sessions here). verify_cmd is " +
    "text for the worker to run itself; Align never runs it. Returns the dispatch receipt (dispatch_id, rung, delivery_state).",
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
  handler: (ctx, a) =>
    delegate(ctx.db, {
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
      // delegate's home is the supervision home (align-d passes its layout home here). PR 2 starts nothing, so a
      // caller with no home (an in-process ledger) has no switch to read.
      home: ctx.home ?? "",
    }, ctx.now),
};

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
    };
    const mission = missionTarget(a.target);
    const r = mission
      ? await steerMission(ctx.db, { target: mission, ...fields }, deps, ctx.now)
      : await steerSessions(ctx.db, { target: sessionTarget(ctx.db, a.target), ...fields }, deps, ctx.now);
    return steerReceipts(ctx, r);
  },
};

export const MISSION_TOOLS: Tool[] = [alignAudit, alignHandoff, alignDelegate, alignSteerMission];
export const MISSION_TOOL_MAP = new Map(MISSION_TOOLS.map((t) => [t.name, t]));

// Mission Control test fixtures. Every repo, mission, session, person and payload these build is SYNTHETIC
// (example.test addresses, /synthetic/... folders, mission titles like relay-refactor).
//
// Seeders insert raw rows into the v14 tables with plain INSERT statements: no ingest, no rollups, no spans, no
// notifications. Use test/supervision/helpers.ts put() when a test needs the ingest path. Every seeder takes an
// override object whose keys are column names; a key set to undefined keeps the default.
//
// fakeVerifier and fakeApprovalPort use local types with the shape of the person proof chain (PLAN B10:
// ApprovalPort, ProofVerifier, RelaxRequest, ConfirmedRelax), because engine/confirm.ts does not exist yet. A proof the
// fake port signs verifies with a fake verifier of the same device id, only for the exact `what` it was signed for.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { PENDING_TTL_MS } from "../../../src/supervision/engine/mc-thresholds.ts";
import type { ExecOpts, ExecResult } from "../../../src/supervision/platform/exec.ts";

type Db = DatabaseSync;
type Row = Record<string, unknown>;

/** Same instant as T0 in test/supervision/helpers.ts (not imported, because helpers.ts loads align-d). */
export const MC_T0 = Date.parse("2026-11-20T10:00:00.000Z");

const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");

/** A mission id the way PR 2 derives one: "ms_" + the first 16 hex of sha256(resolution key). */
export function missionIdFor(key: string): string {
  return `ms_${sha256(key).slice(0, 16)}`;
}

function insert(db: Db, table: string, row: Row): void {
  const cols = Object.keys(row).filter((k) => row[k] !== undefined);
  for (const name of [table, ...cols]) if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`fixtures: not a plain SQL name: ${name}`);
  const values = cols.map((c) => {
    const v = row[c];
    if (typeof v === "boolean") return v ? 1 : 0;
    return v as string | number | bigint | null | Uint8Array;
  });
  db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...values);
}

function merge(defaults: Row, over: Row): Row {
  const out: Row = { ...defaults };
  for (const [k, v] of Object.entries(over)) if (v !== undefined) out[k] = v;
  return out;
}

let seq = 0;
const next = (): number => ++seq;

/** A missions row. Default: an active mission "relay-refactor" on /synthetic/relay-refactor at main. */
export function seedMission(db: Db, over: Row = {}): Row {
  const title = String(over.title ?? "relay-refactor");
  const at = Number(over.created_at ?? MC_T0);
  const row = merge({
    mission_id: missionIdFor(`slug:${title}`),
    title,
    repo_root: `/synthetic/${title}`,
    git_branch: "main",
    status: "active",
    created_at: at,
    updated_at: at,
  }, over);
  insert(db, "missions", row);
  return row;
}

/** A sessions row (raw, no ingest). Default: an active claude-code session in /synthetic/relay-refactor. */
export function seedSession(db: Db, over: Row = {}): Row {
  const n = next();
  const at = Number(over.started_at ?? MC_T0);
  const repo = over.repo_root === undefined ? "/synthetic/relay-refactor" : over.repo_root;
  const branch = over.git_branch === undefined ? "main" : over.git_branch;
  const row = merge({
    session_id: `ses_synthetic_${n}`,
    harness: "claude-code",
    capture_tier: "native",
    repo_root: repo,
    git_branch: branch,
    workstream_id: `${repo === null ? "nogit" : String(repo).split("/").pop()}@${branch ?? "nogit"}`,
    cwd: repo,
    status: "active",
    started_at: at,
    last_active_at: at,
  }, over);
  insert(db, "sessions", row);
  return row;
}

/** An exec_events row (raw: no span, no rollup). Default: a passing `npm test` shell run. Returns the event_id. */
export function seedEvent(db: Db, over: Row = {}): number {
  const row = merge({
    ts: MC_T0,
    session_id: "ses_synthetic_1",
    harness: "claude-code",
    workstream_id: "relay-refactor@main",
    repo_root: "/synthetic/relay-refactor",
    git_branch: "main",
    kind: "shell",
    target: "npm test",
    status: "ok",
    exit_code: 0,
    cmd_prefix: "npm test",
    is_test: 1,
    is_verify: 1,
  }, over);
  insert(db, "exec_events", row);
  return Number((db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number | bigint }).id);
}

/** An external_actions row held for approval: an email send to person@example.test. */
export function seedPendingSend(db: Db, over: Row = {}): Row {
  const n = next();
  const ts = Number(over.ts ?? MC_T0);
  const payload = JSON.stringify({ to: "person@example.test", subject: "Weekly status (synthetic)", n });
  const row = merge({
    action_id: `ea_${sha256(`pending:${n}`).slice(0, 12)}`,
    ts,
    updated_at: ts,
    mission_id: null,
    session_id: "ses_synthetic_1",
    harness: "claude-code",
    call_id: `call_synthetic_${n}`,
    channel: "email",
    operation: "send",
    recipient_or_target: "person@example.test",
    subject_or_summary: "Weekly status (synthetic)",
    preview: "Synthetic body text for a held send.",
    checks_json: JSON.stringify([{ check: "secrets", result: "pass" }]),
    status: "pending_approval",
    blocked_reason: "require_approval_external_send",
    payload_sha256: sha256(payload),
    approval_expires_at: ts + PENDING_TTL_MS,
  }, over);
  insert(db, "external_actions", row);
  return row;
}

// Local copies of the PLAN B10 shapes (engine/confirm.ts arrives in PR 3).
export type ApprovalMethod = "touch_id" | "tty_ed25519" | "remote_token";
export type RelaxKind = "mission_pass" | "mode_relax" | "boundary_remove" | "action_approve" | "fleet_resume" | "cli_override";
export type ConfirmRefusal = "not_person" | "not_enrolled" | "unsupported_platform" | "cancelled" | "expired" | "invalid" | "helper_outdated";
export interface RelaxRequest { readonly kind: RelaxKind; readonly what: string; readonly statement: string }
export interface ConfirmedRelax { readonly method: ApprovalMethod; readonly payload: string; readonly signature: string; readonly decided_at: number }
export interface ApprovalPort {
  readonly platform: NodeJS.Platform;
  confirm(req: RelaxRequest): Promise<ConfirmedRelax | { readonly refused: ConfirmRefusal }>;
}
export interface ProofVerifier {
  covers(what: string, proof: { readonly payload: string; readonly signature: string }): boolean;
  deviceId(): string | null;
}

export const FAKE_DEVICE_ID = "dev_synthetic_01";

/** The signature a fake port gives a payload for a device. Changing a byte of the payload breaks it. */
export function fakeSignature(deviceId: string, payload: string): string {
  return `fake-sig:${sha256(`${deviceId}\0${payload}`)}`;
}

export interface FakeApprovalPort extends ApprovalPort {
  /** Every request the port was asked to confirm, in order. */
  readonly requests: RelaxRequest[];
}

/**
 * An ApprovalPort that confirms every request (a person who always approves), or refuses with `refuse` (a fixed
 * reason, or a function of the request that returns a reason or null to approve). Approvals carry a payload naming the
 * kind and `what`, signed with fakeSignature for `deviceId`.
 */
export function fakeApprovalPort(o: {
  platform?: NodeJS.Platform;
  method?: ApprovalMethod;
  deviceId?: string;
  refuse?: ConfirmRefusal | ((req: RelaxRequest) => ConfirmRefusal | null);
  now?: () => number;
} = {}): FakeApprovalPort {
  const requests: RelaxRequest[] = [];
  const deviceId = o.deviceId ?? FAKE_DEVICE_ID;
  return {
    platform: o.platform ?? "darwin",
    requests,
    async confirm(req) {
      requests.push(req);
      const refused = typeof o.refuse === "function" ? o.refuse(req) : (o.refuse ?? null);
      if (refused) return { refused };
      const decided_at = o.now ? o.now() : MC_T0;
      const payload = JSON.stringify({ v: 1, kind: req.kind, what: req.what, device_id: deviceId, decided_at });
      return { method: o.method ?? "touch_id", payload, signature: fakeSignature(deviceId, payload), decided_at };
    },
  };
}

export interface FakeVerifier extends ProofVerifier {
  /** Every covers() call and its answer. */
  readonly checks: { what: string; ok: boolean }[];
}

/**
 * A ProofVerifier that accepts a proof only when its signature is fakeSignature(deviceId, payload) and the payload
 * names exactly `what`. deviceId null models "no key enrolled": nothing verifies.
 */
export function fakeVerifier(o: { deviceId?: string | null } = {}): FakeVerifier {
  const deviceId = o.deviceId === undefined ? FAKE_DEVICE_ID : o.deviceId;
  const checks: { what: string; ok: boolean }[] = [];
  return {
    checks,
    deviceId: () => deviceId,
    covers(what, proof) {
      let ok = false;
      if (deviceId !== null && proof.signature === fakeSignature(deviceId, proof.payload)) {
        try {
          ok = (JSON.parse(proof.payload) as { what?: unknown }).what === what;
        } catch {
          ok = false;
        }
      }
      checks.push({ what, ok });
      return ok;
    },
  };
}

// The ExecPort shapes come from platform/exec.ts itself (a type-only import, erased when the tests run), so fakeExec
// cannot drift from the real port. Re-exported for the tests that import them from here.
export type { ExecOpts, ExecResult };
export interface ExecCall { file: string; args: string[]; opts: ExecOpts; result: ExecResult }
export type ExecScript = Record<string, Partial<ExecResult>> | ((call: { file: string; args: string[]; opts: ExecOpts }) => Partial<ExecResult> | undefined);
export type FakeExec = ((file: string, args: string[], opts: ExecOpts) => Promise<ExecResult>) & { readonly calls: ExecCall[] };

/**
 * An ExecPort that runs nothing. `script` maps "file arg1 arg2" to a result, or is a function of the call. An
 * unscripted call returns code 127 with a stderr line naming it, and is recorded like every other call.
 */
export function fakeExec(script: ExecScript = {}): FakeExec {
  const calls: ExecCall[] = [];
  const port = async (file: string, args: string[], opts: ExecOpts): Promise<ExecResult> => {
    const line = [file, ...args].join(" ");
    const hit = typeof script === "function" ? script({ file, args, opts }) : script[line];
    const result: ExecResult = hit
      ? { code: 0, stdout: "", stderr: "", timedOut: false, overflow: false, ...hit }
      : { code: 127, stdout: "", stderr: `fakeExec: no scripted result for: ${line}\n`, timedOut: false, overflow: false };
    calls.push({ file, args: [...args], opts, result });
    return result;
  };
  return Object.assign(port, { calls });
}

export interface FakeClock {
  /** The current fake time; safe to pass around as a `now` function. */
  now: () => number;
  /** Move time forward by ms and return the new time. */
  advance(ms: number): number;
  /** Jump to an absolute time. */
  set(ms: number): void;
}

/** A clock that moves only when told to. Starts at MC_T0 unless given a start. */
export function fakeClock(start: number = MC_T0): FakeClock {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
      return t;
    },
    set(ms) {
      t = ms;
    },
  };
}

// ---- git repositories and Codex rollouts on disk (PR 2) ----

const madeDirs: string[] = [];
/** A temporary folder removed at exit (the same sweep as helpers.ts tmpDir, which this file cannot import). */
function fixtureDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (!madeDirs.length) {
    process.on("exit", () => {
      for (const d of madeDirs) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          /* a leftover temporary folder is harmless */
        }
      }
    });
  }
  madeDirs.push(dir);
  return dir;
}

export interface FakeWorktreeRepo {
  /** The main checkout (its `.git` is a folder). */
  readonly main: string;
  /** The main checkout's `.git` folder: the common dir of every worktree, before realpath. */
  readonly gitDir: string;
  /** Add a linked worktree on `branch` (a `.git` file with `gitdir:`, and `<gitdir>/commondir`); returns its root. */
  linked(branch: string): string;
  /** The private git dir of a linked worktree root returned by linked(). */
  worktreeGitDir(root: string): string;
  /** Point a checkout's HEAD at a branch, or detach it at a sha (40 hex). */
  setHead(root: string, branchOrSha: string): void;
  /** Write a branch ref: loose under the common dir, or as a packed-refs line. */
  setRef(branch: string, sha: string, opts?: { packed?: boolean }): void;
}

/**
 * A synthetic git repository with no git binary involved: `<base>/<name>/.git/HEAD` on `branch`, plus linked worktrees
 * laid out the way `git worktree add` does (`<main>/.git/worktrees/<id>/{HEAD,commondir,gitdir}` and a `.git` file in
 * the worktree). `base` defaults to a new temporary folder (pass tmpDir() from helpers.ts in tests).
 */
export function fakeWorktreeRepo(name: string, branch: string, base: string = fixtureDir("align-mc-repo-")): FakeWorktreeRepo {
  const main = path.join(base, name);
  const gitDir = path.join(main, ".git");
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
  const worktrees = new Map<string, string>();
  let n = 0;
  const headFile = (root: string): string => path.join(root === main ? gitDir : (worktrees.get(root) ?? path.join(root, ".git")), "HEAD");
  return {
    main,
    gitDir,
    linked(b: string): string {
      const id = `wt-${++n}-${b.replace(/[^A-Za-z0-9]+/g, "-")}`;
      const root = path.join(base, `${name}-${id}`);
      const wtGit = path.join(gitDir, "worktrees", id);
      fs.mkdirSync(wtGit, { recursive: true });
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(wtGit, "HEAD"), `ref: refs/heads/${b}\n`);
      fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
      fs.writeFileSync(path.join(wtGit, "gitdir"), `${path.join(root, ".git")}\n`);
      fs.writeFileSync(path.join(root, ".git"), `gitdir: ${wtGit}\n`);
      worktrees.set(root, wtGit);
      return root;
    },
    worktreeGitDir(root: string): string {
      const g = worktrees.get(root);
      if (!g) throw new Error(`fixtures: not a linked worktree of ${name}: ${root}`);
      return g;
    },
    setHead(root: string, branchOrSha: string): void {
      const v = /^[0-9a-f]{40}$/.test(branchOrSha) ? branchOrSha : `ref: refs/heads/${branchOrSha}`;
      fs.writeFileSync(headFile(root), `${v}\n`);
    },
    setRef(b: string, sha: string, opts: { packed?: boolean } = {}): void {
      if (opts.packed) {
        const file = path.join(gitDir, "packed-refs");
        const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "# pack-refs with: peeled fully-peeled sorted \n";
        fs.writeFileSync(file, `${prev}${sha} refs/heads/${b}\n`);
        return;
      }
      const file = path.join(gitDir, "refs", "heads", ...b.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${sha}\n`);
    },
  };
}

/** A local calendar date as "YYYY-MM-DD" (the form Codex names its day folders by). */
export function localDateOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface RolloutOpts {
  cwd: string | null;
  model?: string | null;
  /** The root session id (payload.session_id); default the thread id. */
  sessionId?: string;
  /** "user" (default), "guardian_review", "subagent". */
  threadSource?: string;
  parentThreadId?: string | null;
  /** The line's timestamp; default noon UTC of localDate. */
  ts?: string;
  /** Extra JSONL records appended after session_meta. */
  more?: Record<string, unknown>[];
}

/**
 * Write a synthetic Codex rollout `<codexHome>/sessions/YYYY/MM/DD/rollout-<date>T12-00-00-<uuid>.jsonl` for a local
 * date "YYYY-MM-DD", holding one session_meta line shaped like test/supervision/parsers.test.ts:83. Returns the path.
 */
export function writeRollout(codexHome: string, localDate: string, uuid: string, o: RolloutOpts): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!m) throw new Error(`fixtures: localDate must be YYYY-MM-DD, got ${localDate}`);
  const dir = path.join(codexHome, "sessions", m[1], m[2], m[3]);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${localDate}T12-00-00-${uuid}.jsonl`);
  const payload: Record<string, unknown> = { id: uuid, session_id: o.sessionId ?? uuid, cwd: o.cwd, thread_source: o.threadSource ?? "user" };
  if (o.model) payload.model = o.model;
  if (o.parentThreadId) payload.parent_thread_id = o.parentThreadId;
  const lines = [{ type: "session_meta", timestamp: o.ts ?? `${localDate}T12:00:00.000Z`, payload }, ...(o.more ?? [])];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

/** An exec_spans row (raw, closed). Default: a done editing span of ses_synthetic_1 on relay-refactor@main. */
export function seedSpan(db: Db, over: Row = {}): Row {
  const n = next();
  const end = Number(over.ended_at ?? MC_T0);
  const row = merge({
    span_id: `sp_synthetic_${n}`,
    session_id: "ses_synthetic_1",
    harness: "claude-code",
    workstream_id: "relay-refactor@main",
    repo_root: "/synthetic/relay-refactor",
    git_branch: "main",
    started_at: end - 60_000,
    ended_at: end,
    kind: "editing",
    status: "done",
    is_open: 0,
    summary: "Edited 1 file (synthetic)",
  }, over);
  insert(db, "exec_spans", row);
  return row;
}

/** An open escalations row. Default: a clarification question from ses_synthetic_1. */
export function seedEscalation(db: Db, over: Row = {}): Row {
  const n = next();
  const row = merge({
    escalation_id: `esc_synthetic_${n}`,
    session_id: "ses_synthetic_1",
    harness: "claude-code",
    workstream_id: "relay-refactor@main",
    kind: "clarification",
    question_text: "Which retry budget should the relay use? (synthetic)",
    status: "open",
    created_at: MC_T0,
  }, over);
  insert(db, "escalations", row);
  return row;
}

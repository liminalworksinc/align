import { createTouches, type TouchHold, type TouchListener, type Touches } from "./touch-core.mts";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { config } from "../config";
import { readChangeset, type CsChange, type CsRecord } from "./changeset.mts";
import { SCHEMA_VERSION, STABLE_SCHEMA_VERSION, testIdpEnabled, type Sql } from "./core.mts";
import { count } from "./plural.mts";
import { flushExcerptStorage } from "./excerpt-retention.mts";
import { backfillChangeElements } from "./change-elements.mts";

// Goal sessions storage: one SQLite file (WAL) at <ALIGN_DATA_DIR or ./data>/v2/align.sqlite, directory 0700, file 0600.
// Two connections to the same file:
//   auth   - Better Auth's (its Kysely adapter runs async transactions on it)
//   domain - ours. Every domain write runs inside tx(): BEGIN IMMEDIATE ... COMMIT within one synchronous call,
//            so no domain transaction ever spans an await. busy_timeout is 0 here, and tx() retries a busy start
//            asynchronously, so it never blocks the event loop while Better Auth finishes a transaction.
// No SQLite-specific domain logic beyond SQL itself (plan item 11: Postgres before multi-instance hosting).

type Row = Record<string, unknown>;

interface V2Db {
  file: string;
  domain: DatabaseSync;
  auth: DatabaseSync;
  stmts: Map<string, StatementSync>;
}

const g = globalThis as unknown as { __alignV2Db?: V2Db };

export const dbDir = () => path.join(config().dataDir, "v2");
export const dbFile = () => path.join(dbDir(), "align.sqlite");

function lockDown(file: string) {
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      if (existsSync(/*turbopackIgnore: true*/ f)) chmodSync(/*turbopackIgnore: true*/ f, 0o600);
    } catch {}
  }
}

// Schema 37 remains available only for explicitly configured local rehearsal startup, not ordinary startup.
// Keep both ceilings independent of MIGRATIONS.length and of ALIGN_V3_RELAY (a route flag).
const STABLE_SCHEMA_MAX = STABLE_SCHEMA_VERSION;
const DISPOSABLE_SCHEMA_MAX = 37;
/**
 * The newest schema this startup migrates to and accepts. ALIGN_SCHEMA_MAX sets it explicitly, anywhere from the stable
 * schema to the newest one this build knows. Unset, ordinary startup stays at the stable schema and the test identity
 * provider keeps its rehearsal ceiling. A database above the ceiling is refused and left as it is.
 */
function startupSchemaMax(): number {
  const raw = process.env.ALIGN_SCHEMA_MAX;
  if (raw === undefined || raw === "") return testIdpEnabled() ? DISPOSABLE_SCHEMA_MAX : STABLE_SCHEMA_MAX;
  const max = Number(raw);
  if (!Number.isInteger(max) || max < STABLE_SCHEMA_MAX || max > SCHEMA_VERSION) {
    throw new Error(`ALIGN_SCHEMA_MAX must be a whole number from ${STABLE_SCHEMA_MAX} to ${SCHEMA_VERSION}`);
  }
  return max;
}

function supportedVersion(d: DatabaseSync, max: number): number {
  const { user_version: version } = d.prepare("PRAGMA user_version").get() as { user_version: number };
  if (version > max || version < 0) throw new Error(`Align database schema ${version} is not supported by this startup (maximum ${max}); database was not downgraded`);
  return version;
}

function connect(file: string, busyMs: number): DatabaseSync {
  const d = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: busyMs });
  try {
    // Refuse unsupported files before changing journal mode or running either set of migrations.
    supportedVersion(d, startupSchemaMax());
    d.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyMs}; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;`);
    return d;
  } catch (error) {
    d.close();
    throw error;
  }
}

/** Open both connections once per process (shared across route bundles through globalThis). */
export function openDb(): V2Db {
  if (g.__alignV2Db) return g.__alignV2Db;
  const dir = dbDir();
  mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true, mode: 0o700 });
  chmodSync(/*turbopackIgnore: true*/ dir, 0o700);
  const file = dbFile();
  const auth = connect(file, 5000);
  lockDown(file);
  try {
    const domain = connect(file, 0);
    lockDown(file);
    g.__alignV2Db = { file, domain, auth, stmts: new Map() };
    return g.__alignV2Db;
  } catch (error) {
    auth.close();
    throw error;
  }
}

export const authDb = () => openDb().auth;

function stmt(sql: string): StatementSync {
  const d = openDb();
  let s = d.stmts.get(sql);
  if (!s) {
    s = d.domain.prepare(sql);
    d.stmts.set(sql, s);
  }
  return s;
}

export function all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
  return stmt(sql).all(...params) as T[];
}
export function get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return stmt(sql).get(...params) as T | undefined;
}
export function run(sql: string, ...params: SQLInputValue[]): number {
  return Number(stmt(sql).run(...params).changes);
}
/** The statement helpers as one value, for lib/v2/core.mts. */
export const sql: Sql = { run, get, all };

export function exec(sql: string) {
  openDb().domain.exec(sql);
}

export const isBusy = (e: unknown) => /SQLITE_BUSY|database is locked/i.test(String((e as Error)?.message ?? e)) || (e as { errcode?: number })?.errcode === 5;

// ---- live: which workspaces a write changed (lib/v2/live.ts streams it; the rules are lib/v2/touch-core.mts) ----
// A write marks its workspace with touchWs(), usually through audit() or writeDirective(). Announced only once durable:
// at once for an autocommitted write; after the outer COMMIT inside tx() (dropped on ROLLBACK); never for a write inside
// a transaction someone else opened (a preview that rolls back) unless that caller holds touches with holdTouches().
// Kept on globalThis, like the connections, so every route bundle shares one set of listeners.
const gt = globalThis as unknown as { __alignV2Touches?: Touches };
const touches = (): Touches => (gt.__alignV2Touches ??= createTouches(() => openDb().domain));
/** Mark a workspace as changed by the current write. */
export const touchWs = (ws: string | null | undefined) => touches().touch(ws);
/** Hear of every committed write to a workspace. Returns the unsubscribe. */
export const onWsChange = (l: TouchListener) => touches().onChange(l);
/** For code that opens its own transaction (LIM-2422 previewTx): hold touches, then commit() after a real COMMIT or
 *  discard() after a ROLLBACK. Without it, touches inside such a transaction are dropped. */
export const holdTouches = (): TouchHold => touches().hold();

let depth = 0;
const gc = globalThis as unknown as { __alignExcerptCleanup?: ReturnType<typeof setTimeout> };

function cleanExcerptStorage() {
  if (gc.__alignExcerptCleanup) return;
  const retry = () => {
    gc.__alignExcerptCleanup = setTimeout(() => {
      gc.__alignExcerptCleanup = undefined;
      cleanExcerptStorage();
    }, 1000);
    gc.__alignExcerptCleanup.unref?.();
  };
  try {
    if (!flushExcerptStorage(sql)) retry();
  } catch (e) {
    // The deletion is committed. Retry storage cleanup without presenting a failed mutation.
    if (!isBusy(e)) console.error("Excerpt storage cleanup:", (e as Error)?.name ?? "Error");
    retry();
  }
}

/** Wait for the domain connection and BEGIN IMMEDIATE, retrying a busy start for up to ~5 s. */
async function begin() {
  for (let attempt = 0; ; attempt++) {
    // Another caller may have begun before its await continuation sets depth. Preview cleanup can replace d.
    const d = openDb().domain;
    if (d.isTransaction) {
      if (attempt >= 100) throw new Error("Timed out waiting for the domain transaction to finish");
    } else {
      try {
        d.exec("BEGIN IMMEDIATE");
        return d;
      } catch (e) {
        if (!isBusy(e) || attempt >= 100) throw e;
      }
    }
    await new Promise((r) => setTimeout(r, 25 + Math.random() * 25));
  }
}

export const DISPATCH_WINDOW_MS = 750;
type DispatchWindow = { ws_id: string; capability: string; until_ms: number; elapsedAt: number };
const dispatchState = globalThis as typeof globalThis & { alignDispatchWindows?: Map<string, DispatchWindow> };
const dispatchWindows = () => dispatchState.alignDispatchWindows ??= new Map();
const dispatchKey = (ws: string, capability: string) => JSON.stringify([ws, capability]);

export function trackDispatchWindow(ws: string, capability: string, stamp: number) {
  dispatchWindows().set(dispatchKey(ws, capability), {
    ws_id: ws, capability, until_ms: stamp, elapsedAt: performance.now() + DISPATCH_WINDOW_MS,
  });
  setTimeout(() => void tx(() => undefined).catch(() => undefined), DISPATCH_WINDOW_MS + 1).unref();
}

function clearElapsedDispatchWindows() {
  if (!dispatchWindows().size) return;
  const now = performance.now();
  for (const [key, window] of dispatchWindows()) {
    if (window.elapsedAt > now) continue;
    run("UPDATE v2_model_send_windows SET until_ms = 0 WHERE ws_id = ? AND capability = ? AND until_ms = ?",
      window.ws_id, window.capability, window.until_ms);
    // A blocked transaction can roll back this write. Keep the deadline until a commit.
    if (!get("SELECT 1 FROM v2_model_send_windows WHERE ws_id = ? AND capability = ?", window.ws_id, window.capability))
      dispatchWindows().delete(key);
  }
}

function rememberOtherDispatchWindows() {
  for (const row of all<Omit<DispatchWindow, "elapsedAt">>("SELECT ws_id, capability, until_ms FROM v2_model_send_windows WHERE until_ms > 0")) {
    const key = dispatchKey(row.ws_id, row.capability);
    if (dispatchWindows().get(key)?.until_ms === row.until_ms) continue;
    dispatchWindows().set(key, { ...row, elapsedAt: performance.now() + DISPATCH_WINDOW_MS });
  }
}

function forgetElapsedDispatchWindows() {
  const now = performance.now();
  for (const [key, window] of dispatchWindows()) {
    if (window.elapsedAt <= now) dispatchWindows().delete(key);
  }
}

/** Run `fn` synchronously inside BEGIN IMMEDIATE ... COMMIT (ROLLBACK if it throws). A busy start is retried
 *  asynchronously for up to ~5 s. Nested calls join the outer transaction. */
export async function tx<T>(fn: () => T): Promise<T> {
  if (depth > 0) return fn();
  for (let attempt = 0; ; attempt++) {
    let held: TouchHold | undefined;
    const d = await begin();
    depth++;
    try {
      held = holdTouches();
      clearElapsedDispatchWindows();
      const out = fn();
      if (out instanceof Promise) throw new Error("tx() callbacks must be synchronous");
      d.exec("COMMIT");
      forgetElapsedDispatchWindows();
      cleanExcerptStorage();
      held.commit();
      return out;
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {}
      if (!(e instanceof Error) || e.message !== "decision dispatch active" || attempt >= 100) throw e;
      rememberOtherDispatchWindows();
    } finally {
      held?.discard();
      depth--;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ---- previews (lib/v2/foresight.ts) ----
// previewTx runs a decision's real transaction body and always rolls it back: BEGIN IMMEDIATE, SAVEPOINT, the body,
// then `observe` (still inside, so it reads the state the decision would leave), ROLLBACK TO and ROLLBACK. Every row the
// body writes is read back from a node:sqlite session changeset, so the preview reports exactly what the decision does,
// through the same code, with no second copy of it. While a preview runs, inPreview() is true: anything that would
// leave the database (mail, lib/v2/mail.ts) is captured in the outbox instead of sent. The body is synchronous, like
// every tx() body, so nothing else runs on this connection between BEGIN and ROLLBACK.

export interface RowChange {
  table: string;
  op: "insert" | "update" | "delete";
  /** The row before (update, delete) and after (insert, update), all columns. */
  before: Row | null;
  after: Row | null;
}
export interface Outbound {
  kind: "event" | "mail";
  what: string;
}

let previewing: Outbound[] | null = null;
/** True while previewTx runs a decision: nothing may leave the database. */
export const inPreview = () => previewing !== null;
/** Record something a decision would send, instead of sending it (only while a preview runs). */
export function captureOutbound(o: Outbound) {
  previewing?.push(o);
}

const tableColumns = new Map<string, { names: string[]; pk: string[] }>();
function columnsOf(table: string) {
  let c = tableColumns.get(table);
  if (!c) {
    const info = all<{ name: string; pk: number; cid: number }>(`SELECT name, pk, cid FROM pragma_table_info(?) ORDER BY cid`, table);
    c = { names: info.map((r) => r.name), pk: info.filter((r) => r.pk > 0).sort((a, b) => a.pk - b.pk).map((r) => r.name) };
    tableColumns.set(table, c);
  }
  return c;
}

/** Tables without a declared primary key, which a session changeset does not record: their new rows are read by rowid. */
const rowidTables = () =>
  all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'v2\\_%' ESCAPE '\\' AND sql NOT LIKE '%PRIMARY KEY%' ORDER BY name").map((r) => r.name);

export interface Preview<T, R> {
  ok: boolean;
  value?: T;
  error?: unknown;
  changes: RowChange[];
  outbound: Outbound[];
  observed?: R;
}

/** Run `fn` as tx() would, record what it changes and would send, run `observe` on the result, then roll everything
 *  back. An error from `fn` is returned (ok false), never thrown, after the rollback. Setup errors throw after cleanup. */
export async function previewTx<T, R>(fn: () => T, observe?: (changes: RowChange[]) => R): Promise<Preview<T, R>> {
  if (depth > 0 || previewing) throw new Error("previewTx can't run inside another transaction");
  let session: ReturnType<DatabaseSync["createSession"]> | undefined;
  const d = await begin();
  depth++;
  try {
    previewing = [];
    session = d.createSession();
    const out: Preview<T, R> = { ok: false, changes: [], outbound: [] };
    const plain = rowidTables();
    const maxRow = new Map(plain.map((t) => [t, get<{ m: number | null }>(`SELECT MAX(rowid) AS m FROM "${t}"`)?.m ?? 0]));
    d.exec("SAVEPOINT foresight");
    try {
      const v = fn();
      if (v instanceof Promise) throw new Error("previewTx callbacks must be synchronous");
      out.ok = true;
      out.value = v;
    } catch (e) {
      out.error = e;
    }
    if (out.ok) {
      out.changes = changesFrom(readChangeset(session.changeset()));
      for (const t of plain) for (const r of all<Row>(`SELECT * FROM "${t}" WHERE rowid > ? ORDER BY rowid`, maxRow.get(t)!)) out.changes.push({ table: t, op: "insert", before: null, after: r });
      out.outbound = [...previewing];
      if (observe) out.observed = observe(out.changes);
    }
    return out;
  } finally {
    // Each step on its own, so none can stop the next: the rollback always runs and the module state is always reset.
    try {
      session?.close();
    } catch {}
    try {
      d.exec("ROLLBACK TO foresight");
      d.exec("RELEASE foresight");
    } catch {}
    try {
      d.exec("ROLLBACK");
    } catch {}
    previewing = null;
    depth--;
    // A closed connection or one still in a transaction would break later writes (or commit the preview): replace it.
    if (!d.isOpen || d.isTransaction) reopenDomain(d);
  }
}

/** Close a domain connection left inside a transaction (rolling it back) and open a fresh one in its place. */
function reopenDomain(d: DatabaseSync) {
  const db = openDb();
  try {
    d.close();
  } catch {}
  db.domain = connect(db.file, 0);
  db.stmts.clear();
  console.error("Align: an approval preview left its connection in a transaction; it was rolled back and reopened");
}

/** Whole rows for a changeset's changes: an update's other columns are read from the row as the change leaves it. */
function changesFrom(cs: CsChange[]): RowChange[] {
  return cs.map((c) => {
    const { names, pk } = columnsOf(c.table);
    const rec = (r: CsRecord | null) => (r ? Object.fromEntries(names.map((n, i) => [n, r[i]]).filter(([, v]) => v !== undefined)) : null);
    if (c.op !== "update") return { table: c.table, op: c.op, before: c.op === "delete" ? rec(c.old) : null, after: c.op === "insert" ? rec(c.new) : null };
    const key = rec(c.old)!;
    const now = get<Row>(`SELECT * FROM "${c.table}" WHERE ${pk.map((k) => `"${k}" = ?`).join(" AND ")}`, ...pk.map((k) => key[k] as SQLInputValue))!;
    const changed = rec(c.new)!;
    const old = rec(c.old)!;
    return { table: c.table, op: "update", before: { ...now, ...old }, after: { ...now, ...changed } };
  });
}

// ---- migrations (PRAGMA user_version; every table prefixed v2_) ----
// Composite foreign keys (ws_id, id) everywhere a row points at a workspace-scoped row, so a reference across
// workspaces cannot be stored. Better Auth's tables (ba_user, ba_session, ba_account, ba_verification, ba_passkey) are
// created first by its own migrations (lib/v2/auth.ts).
const MIGRATIONS: string[] = [
  `
  CREATE TABLE v2_workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE v2_members (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner','member','viewer')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, user_id)
  );
  CREATE INDEX v2_members_user ON v2_members(user_id);
  CREATE TABLE v2_invites (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner','member','viewer')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    accepted_at TEXT,
    accepted_by TEXT,
    UNIQUE (ws_id, id)
  );
  CREATE TABLE v2_pods (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (ws_id, id)
  );
  CREATE TABLE v2_pod_members (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('lead','member')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (pod_id, user_id),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE
  );
  CREATE TABLE v2_goals (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    pod_id TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('private','pod','workspace')),
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    measures_json TEXT NOT NULL,
    anchors_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','achieved','dropped')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    CHECK (visibility <> 'pod' OR pod_id IS NOT NULL),
    FOREIGN KEY (ws_id, owner_id) REFERENCES v2_members(ws_id, user_id),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id)
  );
  CREATE INDEX v2_goals_ws ON v2_goals(ws_id);
  CREATE TABLE v2_goal_versions (
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    measures_json TEXT NOT NULL,
    anchors_json TEXT NOT NULL,
    status TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (goal_id, version),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ws_id TEXT,
    actor_id TEXT,
    action TEXT NOT NULL,
    object_id TEXT,
    at TEXT NOT NULL
  );

  CREATE TABLE v2_device_requests (
    id TEXT PRIMARY KEY,
    device_code_hash TEXT NOT NULL UNIQUE,
    user_code TEXT NOT NULL UNIQUE,
    device_name TEXT NOT NULL,
    public_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    interval_s INTEGER NOT NULL,
    last_poll_at TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','approved','denied','consumed')),
    user_id TEXT REFERENCES ba_user(id) ON DELETE CASCADE,
    ws_ids_json TEXT,
    device_id TEXT
  );
  CREATE TABLE v2_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    public_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    revoked_reason TEXT
  );
  CREATE INDEX v2_devices_user ON v2_devices(user_id);
  CREATE TABLE v2_device_grants (
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    PRIMARY KEY (device_id, ws_id)
  );
  CREATE TABLE v2_device_tokens (
    token_hash TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    rotated_at TEXT
  );
  CREATE INDEX v2_device_tokens_device ON v2_device_tokens(device_id);

  CREATE TABLE v2_alignments (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    requester_id TEXT NOT NULL,
    target_goal_id TEXT NOT NULL,
    source_goal_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','countered','approved','rejected','withdrawn','revoked')),
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_at TEXT,
    revoked_at TEXT,
    revoked_by TEXT,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, requester_id) REFERENCES v2_members(ws_id, user_id),
    FOREIGN KEY (ws_id, target_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, source_goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE TABLE v2_alignment_revisions (
    ws_id TEXT NOT NULL,
    alignment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    choice TEXT NOT NULL CHECK (choice IN ('contribution','work_toward')),
    effects_json TEXT NOT NULL,
    approvers_json TEXT NOT NULL,
    note TEXT,
    author_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (alignment_id, revision),
    UNIQUE (ws_id, alignment_id, revision),
    FOREIGN KEY (ws_id, alignment_id) REFERENCES v2_alignments(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_alignment_approvals (
    ws_id TEXT NOT NULL,
    alignment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (alignment_id, revision, user_id),
    FOREIGN KEY (ws_id, alignment_id, revision) REFERENCES v2_alignment_revisions(ws_id, alignment_id, revision) ON DELETE CASCADE
  );

  CREATE TABLE v2_sessions (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES v2_devices(id),
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex')),
    repo_key TEXT NOT NULL,
    repo_alias TEXT,
    title TEXT,
    started_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('shared','suspended','stopped')),
    stopped_at TEXT,
    governing_goal_id TEXT,
    governing_alignment_id TEXT,
    agent_stopped INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key),
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id),
    FOREIGN KEY (ws_id, governing_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, governing_alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  CREATE INDEX v2_sessions_device ON v2_sessions(device_id);
  CREATE TABLE v2_alignment_sessions (
    ws_id TEXT NOT NULL,
    alignment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    session_key TEXT NOT NULL,
    PRIMARY KEY (alignment_id, revision, session_key),
    FOREIGN KEY (ws_id, alignment_id, revision) REFERENCES v2_alignment_revisions(ws_id, alignment_id, revision) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_alignment_sessions_key ON v2_alignment_sessions(ws_id, session_key);
  CREATE TABLE v2_epochs (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    goal_id TEXT,
    goal_version_at_start INTEGER,
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    root_turn TEXT,
    cause TEXT NOT NULL,
    authority TEXT NOT NULL CHECK (authority IN ('none','own','pod','alignment')),
    alignment_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, epoch_id),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  CREATE UNIQUE INDEX v2_epochs_open ON v2_epochs(ws_id, session_key) WHERE ends_at IS NULL;
  CREATE TABLE v2_usage (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    request_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    model TEXT NOT NULL,
    query_source TEXT NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write_5m INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    cache_write_unsplit INTEGER NOT NULL,
    basis TEXT NOT NULL,
    est_list_usd_micros INTEGER,
    price_table_version TEXT,
    source TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, request_key),
    FOREIGN KEY (ws_id, session_key, epoch_id) REFERENCES v2_epochs(ws_id, session_key, epoch_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_usage_ws_ts ON v2_usage(ws_id, ts);

  CREATE TABLE v2_directives (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('goal_version','binding_changed','binding_suspended','stop','resume')),
    goal_id TEXT,
    goal_json TEXT,
    binding_json TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE TABLE v2_directive_targets (
    ws_id TEXT NOT NULL,
    directive_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    PRIMARY KEY (directive_id, session_key),
    UNIQUE (ws_id, directive_id, session_key),
    FOREIGN KEY (ws_id, directive_id) REFERENCES v2_directives(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_directive_targets_key ON v2_directive_targets(ws_id, session_key);
  CREATE TABLE v2_receipts (
    ws_id TEXT NOT NULL,
    directive_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('received','applied','enforced')),
    at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (directive_id, session_key, state),
    FOREIGN KEY (ws_id, directive_id, session_key) REFERENCES v2_directive_targets(ws_id, directive_id, session_key) ON DELETE CASCADE
  );
  `,
  // 2: the goal tree (dependencies between goals, a child's review of its parents' versions) and in-flight activity.
  `
  ALTER TABLE v2_goals ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE v2_goal_versions ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE v2_goal_acks (
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    parent_id TEXT NOT NULL,
    parent_version INTEGER NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (goal_id, parent_id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, parent_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_activity (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    goal_id TEXT,
    repo_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('edit','commit','task','claim')),
    path_hash TEXT,
    path TEXT,
    text TEXT,
    at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_activity_ws ON v2_activity(ws_id, seq);
  CREATE INDEX v2_activity_expiry ON v2_activity(ws_id, expires_at);
  `,
  // 3: company and team goals, invites that name a team, and people who leave. A goal, session or alignment keeps
  // naming a person after they leave or are removed, so those rows no longer point at v2_members (the tables are
  // rebuilt without that foreign key; SQLite can't drop one in place). v2_members holds current members only.
  `
  CREATE TABLE v2_goals_new (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    pod_id TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('private','pod','workspace')),
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    measures_json TEXT NOT NULL,
    anchors_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','achieved','dropped')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    level TEXT NOT NULL DEFAULT 'team' CHECK (level IN ('company','team')),
    UNIQUE (ws_id, id),
    CHECK (visibility <> 'pod' OR pod_id IS NOT NULL),
    CHECK (level <> 'company' OR (pod_id IS NULL AND visibility = 'workspace')),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id)
  );
  INSERT INTO v2_goals_new (id, ws_id, owner_id, pod_id, visibility, version, title, measures_json, anchors_json, status, created_at, updated_at, depends_on_json, level)
    SELECT id, ws_id, owner_id, pod_id, visibility, version, title, measures_json, anchors_json, status, created_at, updated_at, depends_on_json, 'team' FROM v2_goals;
  DROP TABLE v2_goals;
  ALTER TABLE v2_goals_new RENAME TO v2_goals;
  CREATE INDEX v2_goals_ws ON v2_goals(ws_id);

  CREATE TABLE v2_alignments_new (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    requester_id TEXT NOT NULL,
    target_goal_id TEXT NOT NULL,
    source_goal_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','countered','approved','rejected','withdrawn','revoked')),
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_at TEXT,
    revoked_at TEXT,
    revoked_by TEXT,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, target_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, source_goal_id) REFERENCES v2_goals(ws_id, id)
  );
  INSERT INTO v2_alignments_new SELECT id, ws_id, requester_id, target_goal_id, source_goal_id, state, revision, created_at, updated_at, decided_at, revoked_at, revoked_by FROM v2_alignments;
  DROP TABLE v2_alignments;
  ALTER TABLE v2_alignments_new RENAME TO v2_alignments;

  CREATE TABLE v2_sessions_new (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES v2_devices(id),
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex')),
    repo_key TEXT NOT NULL,
    repo_alias TEXT,
    title TEXT,
    started_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('shared','suspended','stopped')),
    stopped_at TEXT,
    governing_goal_id TEXT,
    governing_alignment_id TEXT,
    agent_stopped INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key),
    FOREIGN KEY (ws_id, governing_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, governing_alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_sessions_new SELECT ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, stopped_at, governing_goal_id, governing_alignment_id, agent_stopped, conflicts, created_at, updated_at FROM v2_sessions;
  DROP TABLE v2_sessions;
  ALTER TABLE v2_sessions_new RENAME TO v2_sessions;
  CREATE INDEX v2_sessions_device ON v2_sessions(device_id);

  ALTER TABLE v2_invites ADD COLUMN team_id TEXT;
  ALTER TABLE v2_invites ADD COLUMN team_role TEXT CHECK (team_role IN ('lead','member'));
  CREATE INDEX v2_audit_ws ON v2_audit(ws_id, seq);
  `,
  // 4: connected AI apps (lib/oauth/grants.ts). A grant belongs to one person in one workspace: removing the
  // membership (leaving, being removed) or deleting the workspace deletes it in the same statement.
  `
  CREATE TABLE v2_oauth_grants (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_host TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    refresh_hash TEXT NOT NULL,
    prev_refresh_hash TEXT,
    refresh_exp INTEGER NOT NULL,
    kid TEXT NOT NULL,
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_oauth_grants_member ON v2_oauth_grants(ws_id, user_id, created_at);
  `,
  // 5: change requests: a proposed new version of a goal the requester does not own (lib/v2/changes.ts). One open
  // (pending or countered) request per goal and requester. Each revision keeps the changes and the base version it
  // was made against; the decision (approved_by or rejected_by, its note, the resulting goal version) is on the row.
  `
  CREATE TABLE v2_change_requests (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','countered','approved','rejected','withdrawn','superseded')),
    revision INTEGER NOT NULL,
    base_version INTEGER NOT NULL,
    changes_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    approved_by TEXT,
    rejected_by TEXT,
    decision_note TEXT,
    version INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_at TEXT,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_change_requests_goal ON v2_change_requests(ws_id, goal_id);
  CREATE UNIQUE INDEX v2_change_requests_open ON v2_change_requests(goal_id, requester_id) WHERE state IN ('pending','countered');
  CREATE TABLE v2_change_request_revisions (
    ws_id TEXT NOT NULL,
    change_request_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    base_version INTEGER NOT NULL,
    changes_json TEXT NOT NULL,
    note TEXT,
    author_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (change_request_id, revision),
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_change_requests(ws_id, id) ON DELETE CASCADE
  );
  `,
  // PRESEED-004: account deletion and the retention schedule (lib/v2/retention-core.mts, lib/v2/account.ts).
  // - A deleted workspace is marked (deleted_at) and kept 30 days for restore, then purged.
  // - A session no longer needs its device: deleting a device (account deletion) or pseudonymising a former member
  //   clears device_id, so the row no longer leads back to the person (v2_sessions is rebuilt: device_id nullable,
  //   ON DELETE SET NULL).
  // - Spend roll-ups: per workspace, goal ('' = no goal), UTC day, model and basis; no person, no session.
  // - Former members: who left or was removed when, and the "Former member #n" number once pseudonymised. user_id is
  //   cleared at pseudonymisation, so nothing maps the number back to the person.
  `
  ALTER TABLE v2_workspaces ADD COLUMN deleted_at TEXT;

  CREATE TABLE v2_sessions_new (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT REFERENCES v2_devices(id) ON DELETE SET NULL,
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex')),
    repo_key TEXT NOT NULL,
    repo_alias TEXT,
    title TEXT,
    started_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('shared','suspended','stopped')),
    stopped_at TEXT,
    governing_goal_id TEXT,
    governing_alignment_id TEXT,
    agent_stopped INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key),
    FOREIGN KEY (ws_id, governing_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, governing_alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_sessions_new SELECT ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, stopped_at, governing_goal_id, governing_alignment_id, agent_stopped, conflicts, created_at, updated_at FROM v2_sessions;
  DROP TABLE v2_sessions;
  ALTER TABLE v2_sessions_new RENAME TO v2_sessions;
  CREATE INDEX v2_sessions_device ON v2_sessions(device_id);
  CREATE INDEX v2_sessions_user ON v2_sessions(ws_id, user_id);

  CREATE TABLE v2_spend_rollups (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    basis TEXT NOT NULL,
    requests INTEGER NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write_5m INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    cache_write_unsplit INTEGER NOT NULL,
    est_list_usd_micros INTEGER NOT NULL,
    unpriced_requests INTEGER NOT NULL,
    PRIMARY KEY (ws_id, goal_id, day, model, basis)
  );

  CREATE TABLE v2_former_members (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT,
    n INTEGER,
    removed_at TEXT NOT NULL,
    pseudonymised_at TEXT
  );
  CREATE UNIQUE INDEX v2_former_members_pending ON v2_former_members(ws_id, user_id) WHERE user_id IS NOT NULL;
  CREATE UNIQUE INDEX v2_former_members_n ON v2_former_members(ws_id, n) WHERE n IS NOT NULL;
  `,
  // PRESEED-005: when each passkey last signed someone in (Better Auth's ba_passkey has no such column), and the
  // people who dismissed the "add a passkey" prompt.
  `
  CREATE TABLE v2_passkey_use (
    passkey_id TEXT PRIMARY KEY REFERENCES ba_passkey(id) ON DELETE CASCADE,
    last_used_at TEXT NOT NULL
  );
  CREATE TABLE v2_passkey_prompt_dismissed (
    user_id TEXT PRIMARY KEY REFERENCES ba_user(id) ON DELETE CASCADE,
    dismissed_at TEXT NOT NULL
  );
  `,
  // PRESEED-002/003: hosted creation codes (only an HMAC of each code is stored; ws_id is the workspace a code created
  // and is not a foreign key: deleting that workspace keeps the record that the code was used, and purging it clears
  // ws_id), access requests, and durable rate-limit hits (lib/v2/limits.ts).
  `
  CREATE TABLE v2_creation_codes (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    email TEXT,
    request_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    redeemed_at TEXT,
    redeemed_by TEXT,
    ws_id TEXT
  );
  CREATE INDEX v2_creation_codes_email ON v2_creation_codes(email);
  CREATE TABLE v2_access_requests (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    company TEXT,
    team_size TEXT,
    use_case TEXT NOT NULL,
    interest TEXT NOT NULL CHECK (interest IN ('try','evaluate')),
    status TEXT NOT NULL CHECK (status IN ('pending','approved','declined')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    code_id TEXT
  );
  CREATE INDEX v2_access_requests_status ON v2_access_requests(status, created_at);
  CREATE INDEX v2_access_requests_email ON v2_access_requests(email);
  CREATE TABLE v2_rate_hits (
    key TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX v2_rate_hits_key ON v2_rate_hits(key, at);
  CREATE INDEX v2_rate_hits_at ON v2_rate_hits(at);
  `,
  // PRESEED-006: evidence on change requests (lib/v2/evidence.ts). Each revision keeps the snapshot Align recorded when
  // it was written (snapshot_json: the goal's 30-day spend, bound sessions and last activity; never from a client).
  // Evidence links belong to one revision and are frozen once it is superseded or the request decided; `source` says
  // whether a person (web session) or an agent (MCP or a device token) added it. An approval records whether its
  // revision had any evidence. An OAuth grant records its scopes: goals:read, plus the opt-in changes:evidence that lets
  // a connected app add evidence links (lib/oauth/server.ts).
  `
  ALTER TABLE v2_change_request_revisions ADD COLUMN snapshot_json TEXT;
  ALTER TABLE v2_oauth_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'goals:read';
  ALTER TABLE v2_change_requests ADD COLUMN approved_without_evidence INTEGER;
  CREATE TABLE v2_change_request_evidence (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    change_request_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pr','ci_run','incident','dashboard','doc','other')),
    url TEXT NOT NULL,
    label TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('person','agent')),
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL,
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_change_requests(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (change_request_id, revision) REFERENCES v2_change_request_revisions(change_request_id, revision) ON DELETE CASCADE
  );
  CREATE INDEX v2_change_request_evidence_rev ON v2_change_request_evidence(change_request_id, revision);
  `,
  // PRESEED-007: content-free product events (lib/v2/core.mts recordEvent, lib/v2/events.ts; the operator's report is
  // lib/v2/metrics-core.mts). Append-only: name, at and props never change; actor is cleared by account deletion and
  // ws_id replaced by purging a workspace. The first-time events are once per workspace (and the per-person session
  // event once per person in a workspace) by unique partial indexes; recordEvent inserts with ON CONFLICT DO NOTHING.
  `
  CREATE TABLE v2_events (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    ws_id TEXT,
    actor TEXT,
    at TEXT NOT NULL,
    props TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(props) AND json_type(props) = 'object')
  );
  CREATE INDEX v2_events_name_at ON v2_events(name, at);
  CREATE INDEX v2_events_ws ON v2_events(ws_id, name);
  CREATE INDEX v2_events_actor ON v2_events(actor) WHERE actor IS NOT NULL;
  CREATE UNIQUE INDEX v2_events_once_ws ON v2_events(name, ws_id) WHERE ws_id IS NOT NULL AND name IN (
    'workspace_created', 'code_redeemed', 'first_session_captured', 'first_session_bound', 'second_member_joined',
    'first_change_request', 'first_approval', 'first_directive', 'first_mcp_read', 'loi_sent', 'loi_signed');
  CREATE UNIQUE INDEX v2_events_once_person ON v2_events(name, ws_id, actor)
    WHERE name = 'member_first_session_captured' AND ws_id IS NOT NULL AND actor IS NOT NULL;
  CREATE TRIGGER v2_events_append_only BEFORE UPDATE OF id, name, at, props ON v2_events
    BEGIN SELECT RAISE(ABORT, 'v2_events is append-only'); END;
  `,
  // PORT-001: the v1 features ported onto v2 (limits lib/v2/goal-limits.ts, asks lib/v2/asks.ts, value reports
  // lib/v2/value.ts) and the new product events. It only adds; the SQL comments say what each part holds.
  `
  -- 11 (PORT-001): limits on goal versions, asks, value reports and once-per-person value events.
  -- Limits are goal content (limits_json, a JSON list), so they are versioned, hashed, approved and delivered like
  -- measures. Asks belong to the team asked; their history ("came up again") is v2_ask_mentions.
  ALTER TABLE v2_goals ADD COLUMN limits_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE v2_goal_versions ADD COLUMN limits_json TEXT NOT NULL DEFAULT '[]';

  CREATE TABLE v2_asks (
    id TEXT PRIMARY KEY,                       -- ask_<24 base32>
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL,                     -- the team asked (a pod)
    goal_id TEXT,                              -- optional: the asked team's goal it concerns
    text TEXT NOT NULL,                        -- 1..400
    from_label TEXT,                           -- who asked, as people say it ("Faculty"), 1..80
    created_by TEXT NOT NULL,                  -- the person who recorded it
    source_kind TEXT NOT NULL CHECK (source_kind IN ('meeting','manual')),
    source_title TEXT,                         -- 1..120, required for meeting
    source_date TEXT NOT NULL,                 -- YYYY-MM-DD
    state TEXT NOT NULL CHECK (state IN ('open','accepted','done','declined','withdrawn')),
    decided_by TEXT,                           -- last person who changed state
    decided_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, team_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE INDEX v2_asks_team ON v2_asks(ws_id, team_id, state);
  CREATE INDEX v2_asks_ws ON v2_asks(ws_id, updated_at);
  CREATE TABLE v2_ask_mentions (
    ws_id TEXT NOT NULL,
    ask_id TEXT NOT NULL,
    n INTEGER NOT NULL,                        -- 1..10
    date TEXT NOT NULL,
    text TEXT NOT NULL,                        -- 1..300
    source_title TEXT NOT NULL,                -- 1..120
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL,
    PRIMARY KEY (ask_id, n),
    FOREIGN KEY (ws_id, ask_id) REFERENCES v2_asks(ws_id, id) ON DELETE CASCADE
  );

  -- A person's estimate of how long an approved change request's decision would have taken without Align, with an
  -- optional note: one per person per request, editable by its author for 7 days, deleted with the request.
  CREATE TABLE v2_value_reports (
    id TEXT PRIMARY KEY,                       -- vr_<24 base32>
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    change_request_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    estimate TEXT NOT NULL CHECK (estimate IN ('same_day','two_to_three_days','about_a_week','longer','would_not_be_decided')),
    note TEXT CHECK (note IS NULL OR length(note) <= 500),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (ws_id, change_request_id, person_id),
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_change_requests(ws_id, id) ON DELETE CASCADE
  );

  DROP INDEX v2_events_once_ws;
  CREATE UNIQUE INDEX v2_events_once_ws ON v2_events(name, ws_id) WHERE ws_id IS NOT NULL AND name IN (
    'workspace_created', 'code_redeemed', 'first_session_captured', 'first_session_bound', 'second_member_joined',
    'first_change_request', 'first_approval', 'first_directive', 'first_mcp_read', 'loi_sent', 'loi_signed',
    'first_ask', 'first_limit');
  DROP INDEX v2_events_once_person;
  CREATE UNIQUE INDEX v2_events_once_person ON v2_events(name, ws_id, actor)
    WHERE ws_id IS NOT NULL AND actor IS NOT NULL AND name IN (
    'member_first_session_captured', 'value_card_viewed', 'value_reported', 'follow_up_clicked');
  `,
  // REQ-001: requests and goal holds (lib/v2/requests.ts). A request is one of a fixed set of typed asks (replan,
  // checkpoint, switch_goal) from someone who can approve for a goal, sent to the sessions on it as a `request`
  // directive; a hold pauses every session on a goal until released (`hold` and `release` directives). v2_directives
  // and v2_receipts are rebuilt for their wider CHECKs (rows, seq and the AUTOINCREMENT counter kept).
  `
  -- 12 (REQ-001): v2_directives gains the kinds request, hold and release, and two JSON columns: request_json
  -- {request_id, cancelled} (the request itself is v2_requests) and hold_json {by, reason, at} (who held or released).
  CREATE TABLE v2_directives_new (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('goal_version','binding_changed','binding_suspended','stop','resume','request','hold','release')),
    goal_id TEXT,
    goal_json TEXT,
    binding_json TEXT,
    created_at TEXT NOT NULL,
    request_json TEXT,
    hold_json TEXT,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  INSERT INTO v2_directives_new (seq, id, ws_id, kind, goal_id, goal_json, binding_json, created_at)
    SELECT seq, id, ws_id, kind, goal_id, goal_json, binding_json, created_at FROM v2_directives;
  -- Devices hold a cursor (the last seq they took): the counter never goes back, even past deleted rows.
  DELETE FROM sqlite_sequence WHERE name = 'v2_directives_new';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'v2_directives_new', seq FROM sqlite_sequence WHERE name = 'v2_directives';
  DROP TABLE v2_directives;
  ALTER TABLE v2_directives_new RENAME TO v2_directives;

  -- Receipts: accepted and declined answer a request (the developer's, or the agent's own for a safe one:
  -- auto_accepted 1). The developer's accept after the agent's own is a receipt of its own, so it is part of the key.
  CREATE TABLE v2_receipts_new (
    ws_id TEXT NOT NULL,
    directive_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('received','applied','enforced','accepted','declined')),
    at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    auto_accepted INTEGER NOT NULL DEFAULT 0 CHECK (auto_accepted IN (0, 1) AND (auto_accepted = 0 OR state = 'accepted')),
    PRIMARY KEY (directive_id, session_key, state, auto_accepted),
    FOREIGN KEY (ws_id, directive_id, session_key) REFERENCES v2_directive_targets(ws_id, directive_id, session_key) ON DELETE CASCADE
  );
  INSERT INTO v2_receipts_new (ws_id, directive_id, session_key, state, at, recorded_at) SELECT ws_id, directive_id, session_key, state, at, recorded_at FROM v2_receipts;
  DROP TABLE v2_receipts;
  ALTER TABLE v2_receipts_new RENAME TO v2_receipts;

  -- A request: type, the goal (and its version when sent), the target goal of a switch_goal, an optional note shown
  -- quoted to the developer and the agent, the sender and in what role they sent it (approver: in the goal's approval
  -- set; owner: a workspace owner outside it), and the directive that carried it. Cancelling marks it.
  CREATE TABLE v2_requests (
    id TEXT PRIMARY KEY,                       -- rq_<24 base32>
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('replan','checkpoint','switch_goal')),
    target_goal_id TEXT,                       -- switch_goal only
    goal_version INTEGER NOT NULL,
    note TEXT CHECK (note IS NULL OR length(note) <= 280),
    sender_id TEXT NOT NULL,
    sender_role TEXT NOT NULL CHECK (sender_role IN ('approver','owner')),
    directive_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    cancelled_at TEXT,
    cancelled_by TEXT,
    UNIQUE (ws_id, id),
    CHECK ((type = 'switch_goal') = (target_goal_id IS NOT NULL)),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, target_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, directive_id) REFERENCES v2_directives(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_requests_goal ON v2_requests(ws_id, goal_id, created_at);
  CREATE INDEX v2_requests_sender ON v2_requests(sender_id, created_at);
  -- Each session a request reached, and where it stands there. auto_accepted: the agent did a safe request (a
  -- checkpoint, or drafting a replan) without the developer's answer; a later decline still overrides it.
  CREATE TABLE v2_request_targets (
    ws_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('sent','received','accepted','declined','expired')),
    auto_accepted INTEGER NOT NULL DEFAULT 0 CHECK (auto_accepted IN (0, 1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (request_id, session_key),
    FOREIGN KEY (ws_id, request_id) REFERENCES v2_requests(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_request_targets_key ON v2_request_targets(ws_id, session_key);
  -- A goal on hold: one row while held (release deletes it; the audit keeps the history). directive_id is the hold
  -- directive written when it was held (not a foreign key: the hold outlives a directive left with no recipient).
  CREATE TABLE v2_goal_holds (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    held_by TEXT NOT NULL,
    reason TEXT CHECK (reason IS NULL OR length(reason) <= 280),
    held_at TEXT NOT NULL,
    directive_id TEXT,
    PRIMARY KEY (ws_id, goal_id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );

  DROP INDEX v2_events_once_ws;
  CREATE UNIQUE INDEX v2_events_once_ws ON v2_events(name, ws_id) WHERE ws_id IS NOT NULL AND name IN (
    'workspace_created', 'code_redeemed', 'first_session_captured', 'first_session_bound', 'second_member_joined',
    'first_change_request', 'first_approval', 'first_directive', 'first_mcp_read', 'loi_sent', 'loi_signed',
    'first_ask', 'first_limit', 'first_request', 'first_hold');
  `,
  // LAUNCH-001/002: launching an approved change request, and "Accept if…" conditions on counters (lib/v2/changes.ts).
  // Approving keeps the resulting content on the request (approved_json) and publishes nothing; a launch writes it as
  // the goal's next version. launch is null until approval; launch_by and launch_at are the latest not yet or launch.
  // A counter revision may carry a condition, which only the requester acknowledges (once per revision).
  `
  -- 13 (LAUNCH-001/002)
  ALTER TABLE v2_change_requests ADD COLUMN launch TEXT CHECK (launch IS NULL OR launch IN ('pending','not_yet','launched','superseded'));
  ALTER TABLE v2_change_requests ADD COLUMN approved_json TEXT;
  ALTER TABLE v2_change_requests ADD COLUMN launch_by TEXT;
  ALTER TABLE v2_change_requests ADD COLUMN launch_at TEXT;
  -- Requests approved before launch existed published at once: they count as launched.
  UPDATE v2_change_requests SET launch = 'launched', launch_by = approved_by, launch_at = decided_at WHERE state = 'approved';
  ALTER TABLE v2_change_request_revisions ADD COLUMN condition TEXT CHECK (condition IS NULL OR length(condition) BETWEEN 1 AND 2000);
  ALTER TABLE v2_change_request_revisions ADD COLUMN acknowledged_by TEXT;
  ALTER TABLE v2_change_request_revisions ADD COLUMN acknowledged_at TEXT;

  DROP INDEX v2_events_once_ws;
  CREATE UNIQUE INDEX v2_events_once_ws ON v2_events(name, ws_id) WHERE ws_id IS NOT NULL AND name IN (
    'workspace_created', 'code_redeemed', 'first_session_captured', 'first_session_bound', 'second_member_joined',
    'first_change_request', 'first_approval', 'first_directive', 'first_mcp_read', 'loi_sent', 'loi_signed',
    'first_ask', 'first_limit', 'first_request', 'first_hold', 'first_launch');
  `,
  // PORT2-001: connecting is not reading (the v2 counterpart of main #48). last_used_at stays "last connected": any
  // /api/mcp request whose token verifies, initialize and tools/list included. last_read_at is set only when the app
  // calls a tool that returned goal content (lib/mcp/register.ts GOAL_READS), at most every 5 minutes
  // (lib/oauth/grants.ts noteGrantRead). Existing grants start with no read seen: a past connection proves none.
  `
  -- 14 (PORT2-001)
  ALTER TABLE v2_oauth_grants ADD COLUMN last_read_at TEXT;
  `,
  // PORT29 (main #29, goal sessions: agent time follows priorities): a goal's target share of the workspace's agent
  // time is versioned goal content (lib/v2/goals.ts); a workspace owner turns steering on or off; the steering lines
  // agents showed are counted (goal ids and whole percents, no text, no person); and a reallocation proposes new
  // targets for one or more goals, approved for each goal by its approval set and launched like a change request
  // (lib/v2/reallocations.ts).
  `
  -- 15 (PORT29)
  ALTER TABLE v2_goals ADD COLUMN target_share INTEGER CHECK (target_share IS NULL OR target_share BETWEEN 0 AND 100);
  ALTER TABLE v2_goal_versions ADD COLUMN target_share INTEGER CHECK (target_share IS NULL OR target_share BETWEEN 0 AND 100);
  ALTER TABLE v2_workspaces ADD COLUMN steering TEXT NOT NULL DEFAULT 'off' CHECK (steering IN ('off','on'));
  -- One steering line a device's shared session showed. Goal ids and whole percents only; it goes with its session.
  CREATE TABLE v2_steering_events (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    suggested_goal_id TEXT NOT NULL,
    share INTEGER NOT NULL CHECK (share BETWEEN 0 AND 100),
    target INTEGER NOT NULL CHECK (target BETWEEN 0 AND 100),
    at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, at),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_steering_events_at ON v2_steering_events(ws_id, at);
  -- A reallocation: like a change request, approved then launched (launch null until approved; launch_by and
  -- launch_at the latest not yet or launch); decided_by and decision_note on a rejection.
  CREATE TABLE v2_reallocations (
    id TEXT PRIMARY KEY,                       -- rl_<24 base32>
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    requester_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','countered','approved','rejected','withdrawn','superseded')),
    revision INTEGER NOT NULL,
    launch TEXT CHECK (launch IS NULL OR launch IN ('pending','not_yet','launched','superseded')),
    launch_by TEXT,
    launch_at TEXT,
    decided_by TEXT,
    decision_note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_at TEXT,
    UNIQUE (ws_id, id)
  );
  CREATE INDEX v2_reallocations_ws ON v2_reallocations(ws_id, updated_at);
  -- Each revision's targets: [{goal_id, base_version, from_share, target_share}], only goals whose target changes.
  CREATE TABLE v2_reallocation_revisions (
    ws_id TEXT NOT NULL,
    reallocation_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    targets_json TEXT NOT NULL,
    note TEXT CHECK (note IS NULL OR length(note) <= 1000),
    author_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (reallocation_id, revision),
    FOREIGN KEY (ws_id, reallocation_id) REFERENCES v2_reallocations(ws_id, id) ON DELETE CASCADE
  );
  -- One approval per goal of a revision, by someone in that goal's approval set.
  CREATE TABLE v2_reallocation_approvals (
    ws_id TEXT NOT NULL,
    reallocation_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    goal_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (reallocation_id, revision, goal_id),
    FOREIGN KEY (ws_id, reallocation_id) REFERENCES v2_reallocations(ws_id, id) ON DELETE CASCADE
  );
  `,
  // E2E-AGENT B4/G2: a revoked device (logout, removal on the web, signing out everywhere, refresh-token reuse) can't
  // receive a stop, a resume or a release any more, so its sessions end with it: state 'stopped' and ended_reason
  // 'device_signed_out' (lib/v2/devices.ts endDeviceSessions). The Sessions tab says so and refuses stop and resume;
  // the same person's re-paired machine may share such a session again (lib/v2/sessions.ts putSession).
  `
  ALTER TABLE v2_sessions ADD COLUMN ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason = 'device_signed_out');
  `,
  // E2E-AGENT cycle 2: removing a member (or their leaving) ends their live sessions in that workspace the way a
  // revoked device ends its own, with ended_reason 'member_removed' (lib/v2/lifecycle.ts onMemberRemoved): nothing can
  // deliver a stop, a resume or a release to them any more. v2_sessions is rebuilt to widen the CHECK.
  `
  CREATE TABLE v2_sessions_new (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    user_id TEXT NOT NULL,
    device_id TEXT REFERENCES v2_devices(id) ON DELETE SET NULL,
    harness TEXT NOT NULL CHECK (harness IN ('claude-code','codex')),
    repo_key TEXT NOT NULL,
    repo_alias TEXT,
    title TEXT,
    started_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('shared','suspended','stopped')),
    stopped_at TEXT,
    governing_goal_id TEXT,
    governing_alignment_id TEXT,
    agent_stopped INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('device_signed_out','member_removed')),
    PRIMARY KEY (ws_id, session_key),
    FOREIGN KEY (ws_id, governing_goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, governing_alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_sessions_new SELECT ws_id, session_key, user_id, device_id, harness, repo_key, repo_alias, title, started_at, state, stopped_at, governing_goal_id, governing_alignment_id, agent_stopped, conflicts, created_at, updated_at, ended_reason FROM v2_sessions;
  DROP TABLE v2_sessions;
  ALTER TABLE v2_sessions_new RENAME TO v2_sessions;
  CREATE INDEX v2_sessions_device ON v2_sessions(device_id);
  CREATE INDEX v2_sessions_user ON v2_sessions(ws_id, user_id);
  `,
  // E2E-WEB cycle 3 (C3-1): a request target that expired because its session ended (lib/v2/sessions.ts endSessions)
  // keeps why, so the request reads "expired: its sessions ended" and the row "ended: device signed out" or "ended: left
  // the workspace" (never "the goal closed"), even after the session is shared again. NULL: withdrawn or goal closed.
  `
  ALTER TABLE v2_request_targets ADD COLUMN ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('device_signed_out','member_removed'));
  `,
  // E2E-AGENT cycle 5 (section 5): a session whose shared history was deleted leaves a marker, so a device of the account
  // that shared it, asking to delete it again (queued while it was deleted on the web, say), hears 410 history_deleted
  // and stops asking. Only a hash of the person and the session key is kept: no row names the session or the person.
  `
  CREATE TABLE v2_deleted_sessions (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, key_hash)
  );
  `,
  // E2E-WEB cycle 7 (W4): a device's name is decided when its pairing is approved (the person is known then), so the
  // approval page names the device as it is stored ("<name> (2)" included); the token poll uses it unless `replaces`
  // frees the plain name. Approved names waiting for their poll are held, so two approvals at once never get one name.
  `
  ALTER TABLE v2_device_requests ADD COLUMN approved_name TEXT;
  `,
  // E2E-AGENT cycle 11 C11-5: the live device of this person a device's pairing replaces on the same machine (the token
  // poll's `replaces`), so two `align login`s approved at the same moment on one machine, whose polls both name the
  // device it was signed in as, are told apart from other machines and both keep that machine's name.
  `
  ALTER TABLE v2_devices ADD COLUMN replaces TEXT;
  `,
  // PORT4-002 (main #56, "Show when a connected agent received the approved plan"): which launched goal versions Align
  // sent each connected app, and when it first sent each (lib/oauth/grants.ts noteGoalsSent, from the same four goal
  // reads that set last_read_at). The decision value card names the apps Align sent the version a launch made. It is
  // what Align served, never what the app did with it. Rows go with their grant (disconnect, leaving, a new sign-in,
  // workspace deletion) and their goal.
  `
  CREATE TABLE v2_oauth_goal_sends (
    grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (grant_id, goal_id, version),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_oauth_goal_sends_goal ON v2_oauth_goal_sends(ws_id, goal_id, version);
  `,
  // A refresh retried after its answer was lost (LIM-2441 H7a): the signed `ts` of the request that rotated a refresh
  // token, so a retry must be signed later (a replay of the captured request is not), and when an access token was
  // first used, so a pair already in use is never replaced.
  `
  ALTER TABLE v2_device_tokens ADD COLUMN rotated_ts TEXT;
  ALTER TABLE v2_device_tokens ADD COLUMN used_at TEXT;
  `,
  // Monthly team budgets and immutable request decisions. Amounts are estimated list-price microdollars.
  `
  CREATE TABLE v2_team_budgets (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    amount_usd_micros INTEGER NOT NULL CHECK (amount_usd_micros BETWEEN 0 AND 1000000000000),
    allowance_usd_micros INTEGER CHECK (allowance_usd_micros BETWEEN 0 AND 1000000000000),
    allowance_ceiling_usd_micros INTEGER CHECK (allowance_ceiling_usd_micros BETWEEN 0 AND 1000000000000),
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, pod_id, month),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_team_budget_history (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('set','changed','removed')),
    amount_usd_micros INTEGER,
    allowance_usd_micros INTEGER,
    allowance_ceiling_usd_micros INTEGER,
    actor_id TEXT NOT NULL,
    at TEXT NOT NULL,
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_team_budget_history_team ON v2_team_budget_history(ws_id, pod_id, month, at);
  CREATE TABLE v2_budget_requests (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    filed_from TEXT NOT NULL CHECK (filed_from IN ('browser','terminal')),
    state TEXT NOT NULL CHECK (state IN ('waiting','granted','declined','withdrawn')),
    revision INTEGER NOT NULL DEFAULT 1,
    amount_usd_micros INTEGER NOT NULL CHECK (amount_usd_micros BETWEEN 1 AND 1000000000000),
    reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
    goal_id TEXT,
    approved_usd_micros INTEGER,
    authority TEXT CHECK (authority IN ('allowance','approver')),
    expires_at TEXT,
    requested_session_count INTEGER NOT NULL DEFAULT 0 CHECK (requested_session_count BETWEEN 0 AND 50),
    second_look INTEGER NOT NULL DEFAULT 0 CHECK (second_look IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id)
  );
  CREATE INDEX v2_budget_requests_team ON v2_budget_requests(ws_id, pod_id, month, updated_at);
  CREATE INDEX v2_budget_requests_requester_created ON v2_budget_requests(ws_id, requester_id, created_at);
  CREATE INDEX v2_budget_requests_created ON v2_budget_requests(ws_id, created_at);
  CREATE INDEX v2_budget_requests_goal ON v2_budget_requests(ws_id, goal_id);
  CREATE TABLE v2_budget_request_decisions (
    ws_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    round INTEGER NOT NULL CHECK (round IN (1,2)),
    decision TEXT NOT NULL CHECK (decision IN ('granted','declined')),
    actor_id TEXT NOT NULL,
    amount_usd_micros INTEGER,
    expires_at TEXT,
    note TEXT CHECK (note IS NULL OR length(note) <= 1000),
    at TEXT NOT NULL,
    PRIMARY KEY (request_id, round),
    FOREIGN KEY (ws_id, request_id) REFERENCES v2_budget_requests(ws_id, id) ON DELETE CASCADE
  );
  CREATE TABLE v2_budget_request_sessions (
    ws_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    PRIMARY KEY (request_id, session_key),
    FOREIGN KEY (ws_id, request_id) REFERENCES v2_budget_requests(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE
  );
  CREATE INDEX v2_budget_request_sessions_session ON v2_budget_request_sessions(ws_id, session_key);
  CREATE UNIQUE INDEX v2_pod_members_workspace_person ON v2_pod_members(ws_id, pod_id, user_id);
  CREATE TABLE v2_spend_home_teams (
    ws_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    PRIMARY KEY (ws_id, user_id),
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, pod_id, user_id) REFERENCES v2_pod_members(ws_id, pod_id, user_id) ON DELETE CASCADE
  );
  ALTER TABLE v2_epochs ADD COLUMN spend_team_id TEXT;
  CREATE TABLE v2_team_no_goal_rollups (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    pod_id TEXT NOT NULL,
    day TEXT NOT NULL,
    basis TEXT NOT NULL,
    requests INTEGER NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write_5m INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    cache_write_unsplit INTEGER NOT NULL,
    est_list_usd_micros INTEGER NOT NULL,
    unpriced_requests INTEGER NOT NULL,
    PRIMARY KEY (ws_id, pod_id, day, basis)
  );
  ALTER TABLE v2_spend_rollups ADD COLUMN team_attributed_requests INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE v2_spend_rollups ADD COLUMN team_attributed_unpriced_requests INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX v2_budget_requests_home ON v2_budget_requests(ws_id, month, requester_id, updated_at);
  `,
  // Filing source for terminal budget requests. Existing records make no claim about an unknown device.
  `
  ALTER TABLE v2_budget_requests ADD COLUMN source_device_id TEXT REFERENCES v2_devices(id) ON DELETE SET NULL;
  ALTER TABLE v2_budget_requests ADD COLUMN source_device_name TEXT;
  CREATE INDEX v2_budget_requests_source_device ON v2_budget_requests(source_device_id);
  `,
  // First observed budget crossings are information for Home, never decisions or product events.
  `
  CREATE TABLE v2_budget_crossings (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    threshold INTEGER NOT NULL CHECK (threshold IN (80,100)),
    observed_at TEXT NOT NULL,
    as_of TEXT NOT NULL,
    PRIMARY KEY (ws_id, pod_id, month, threshold),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );

  CREATE TABLE v2_budget_stamps (
    ws_id TEXT NOT NULL,
    pod_id TEXT NOT NULL,
    month TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (ws_id, pod_id, month),
    FOREIGN KEY (ws_id, pod_id) REFERENCES v2_pods(ws_id, id) ON DELETE CASCADE
  );
  INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision)
    SELECT ws_id, pod_id, month, COUNT(*) FROM v2_team_budget_history GROUP BY ws_id, pod_id, month;
  CREATE INDEX v2_budget_stamps_month ON v2_budget_stamps(ws_id, month, pod_id, revision);
  CREATE INDEX v2_budget_requests_expiry ON v2_budget_requests(ws_id, pod_id, month, state, expires_at);
  CREATE TRIGGER v2_budget_stamp_history AFTER INSERT ON v2_team_budget_history BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER v2_budget_stamp_grant_insert AFTER INSERT ON v2_budget_requests WHEN NEW.state = 'granted' BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER v2_budget_stamp_grant_update AFTER UPDATE ON v2_budget_requests WHEN NEW.state = 'granted' OR OLD.state = 'granted' BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  CREATE TRIGGER v2_budget_stamp_crossing AFTER INSERT ON v2_budget_crossings BEGIN
    INSERT INTO v2_budget_stamps (ws_id, pod_id, month, revision) VALUES (NEW.ws_id, NEW.pod_id, NEW.month, 1)
      ON CONFLICT (ws_id, pod_id, month) DO UPDATE SET revision = revision + 1;
  END;
  `,
  `
  ALTER TABLE v2_epochs ADD COLUMN origin TEXT CHECK (origin IN (
    'hand', 'folder_rule', 'anchor_hint', 'alignment', 'switch_request', 'past_import', 'suggested_agent', 'suggested_model'
  ));
  `,
  // Migration 28: launch expectations, outcome history, and readings kept outside goal content.
  `
  CREATE TABLE v2_expectations (
    change_request_id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    measure_id TEXT NOT NULL,
    measure_text TEXT NOT NULL,
    expected TEXT NOT NULL,
    due_on TEXT NOT NULL,
    evidence TEXT,
    assignee_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (ws_id, change_request_id),
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_change_requests(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (goal_id, goal_version) REFERENCES v2_goal_versions(goal_id, version) ON DELETE CASCADE
  );
  CREATE INDEX v2_expectations_due ON v2_expectations(ws_id, assignee_id, due_on);
  CREATE TABLE v2_outcome_reports (
    ws_id TEXT NOT NULL,
    change_request_id TEXT NOT NULL,
    answer INTEGER NOT NULL CHECK (answer IN (1, 2)),
    outcome TEXT NOT NULL CHECK (outcome IN ('met', 'not_met', 'cant_tell')),
    note TEXT,
    evidence_url TEXT,
    reported_by TEXT NOT NULL,
    reported_at TEXT NOT NULL,
    PRIMARY KEY (change_request_id, answer),
    FOREIGN KEY (ws_id, change_request_id) REFERENCES v2_expectations(ws_id, change_request_id) ON DELETE CASCADE
  );
  CREATE TABLE v2_measure_readings (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    measure_id TEXT NOT NULL,
    value_text TEXT NOT NULL,
    value_num REAL,
    source TEXT NOT NULL CHECK (source = 'self'),
    observed_at TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_measure_readings_history
    ON v2_measure_readings(ws_id, goal_id, measure_id, observed_at DESC, recorded_at DESC);
  CREATE UNIQUE INDEX v2_events_once_expectations_readings ON v2_events(name, ws_id)
    WHERE ws_id IS NOT NULL AND name IN ('first_expectation', 'first_reading');
  `,
  // Migration 29: index the items each revision changes. Backfilled in the same migration transaction below.
  `
  CREATE TABLE v2_change_request_elements (
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    change_request_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('limit','dependency','measure','field')),
    element_key TEXT NOT NULL,
    change TEXT NOT NULL CHECK (change IN ('added','removed','changed')),
    PRIMARY KEY (change_request_id, revision, kind, element_key),
    FOREIGN KEY (change_request_id, revision) REFERENCES v2_change_request_revisions(change_request_id, revision) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  CREATE INDEX v2_change_request_elements_lookup ON v2_change_request_elements(ws_id, goal_id, kind, element_key);
  CREATE UNIQUE INDEX v2_events_once_precedent ON v2_events(ws_id)
    WHERE ws_id IS NOT NULL AND name = 'first_precedent_shown';
  `,
  // Migration 30: keep existing readings and add automated source detail, command run IDs and CI credentials.
  `
  CREATE TABLE v2_measure_readings_next (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    measure_id TEXT NOT NULL,
    value_text TEXT,
    value_num REAL,
    source TEXT NOT NULL CHECK (source IN ('self', 'ci', 'command')),
    source_ref TEXT,
    goal_version INTEGER,
    command_run_id TEXT,
    stale_after TEXT,
    observed_at TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  INSERT INTO v2_measure_readings_next
    (id, ws_id, goal_id, measure_id, value_text, value_num, source, observed_at, recorded_by, recorded_at)
    SELECT id, ws_id, goal_id, measure_id, value_text, value_num, source, observed_at, recorded_by, recorded_at
    FROM v2_measure_readings ORDER BY rowid;
  DROP TABLE v2_measure_readings;
  ALTER TABLE v2_measure_readings_next RENAME TO v2_measure_readings;
  CREATE INDEX v2_measure_readings_history
    ON v2_measure_readings(ws_id, goal_id, measure_id, observed_at DESC, recorded_at DESC);
  CREATE UNIQUE INDEX v2_measure_readings_ci_run
    ON v2_measure_readings(ws_id, goal_id, measure_id, source_ref) WHERE source = 'ci';
  CREATE UNIQUE INDEX v2_measure_readings_command_run
    ON v2_measure_readings(ws_id, goal_id, measure_id, goal_version, command_run_id) WHERE source = 'command';
  CREATE TABLE v2_reading_credentials (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX v2_reading_credentials_ws ON v2_reading_credentials(ws_id, created_at);
  `,
  // Migration 31: goal-list reviews, legacy workspace type and monthly aggregate releases.
  `
  ALTER TABLE v2_workspaces ADD COLUMN is_sample INTEGER CHECK (is_sample IN (0,1));
  UPDATE v2_workspaces SET is_sample = (
    SELECT CASE json_extract(props, '$.kind') WHEN 'sample' THEN 1 WHEN 'blank' THEN 0 END
    FROM v2_events WHERE name = 'workspace_created' AND ws_id = v2_workspaces.id
  );
  CREATE TABLE v2_goal_review_releases (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    period_end TEXT NOT NULL,
    usage_hash TEXT,
    PRIMARY KEY (ws_id, period_end)
  );
  CREATE TABLE v2_goal_list_reviews (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    period_end TEXT NOT NULL,
    reviewed_at TEXT,
    deferred_until TEXT,
    PRIMARY KEY (ws_id, user_id),
    CHECK ((reviewed_at IS NULL) <> (deferred_until IS NULL))
  );
  CREATE TABLE v2_goal_list_snoozes (
    ws_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    goal_id TEXT NOT NULL,
    until_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, user_id, goal_id),
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id) ON DELETE CASCADE
  );
  `,
  // Migration 32: explicit sharing choices and short-lived private findings.
  `
  ALTER TABLE v2_sessions ADD COLUMN work_signals INTEGER CHECK (work_signals IN (0, 1));
  ALTER TABLE v2_sessions ADD COLUMN analysis_deleted_at TEXT;
  ALTER TABLE v2_devices ADD COLUMN legacy_work_signals INTEGER NOT NULL DEFAULT 0 CHECK (legacy_work_signals IN (0, 1));
  UPDATE v2_devices SET legacy_work_signals = 1;
  CREATE TABLE v2_data_restrictions (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    tier INTEGER NOT NULL CHECK (tier BETWEEN 1 AND 4),
    PRIMARY KEY (ws_id, tier)
  );
  CREATE TABLE v2_device_result_consent (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    enabled_at TEXT NOT NULL
  );
  CREATE TABLE v2_analysis_findings (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    limit_id TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (evidence IN ('wording','example','tool','file','git')),
    digest TEXT NOT NULL,
    turn_started_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, device_id, id),
    FOREIGN KEY (ws_id, session_key, epoch_id) REFERENCES v2_epochs(ws_id, session_key, epoch_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_analysis_expiry ON v2_analysis_findings(turn_started_at);
  CREATE INDEX v2_analysis_receipt_expiry ON v2_analysis_findings(received_at);
  `,
  // Migration 33: workspace decision service and confirmed local suggestion provenance.
  `
  CREATE TABLE v2_workspace_decision_services (
    ws_id TEXT PRIMARY KEY REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    revision TEXT NOT NULL
  );
  CREATE TABLE v2_epochs_next (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    goal_id TEXT,
    goal_version_at_start INTEGER,
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    root_turn TEXT,
    cause TEXT NOT NULL,
    authority TEXT NOT NULL CHECK (authority IN ('none','own','pod','alignment')),
    alignment_id TEXT,
    created_at TEXT NOT NULL,
    spend_team_id TEXT,
    origin TEXT CHECK (origin IN (
      'hand', 'folder_rule', 'anchor_hint', 'alignment', 'switch_request', 'past_import',
      'suggested_agent', 'suggested_model', 'suggested_rule'
    )),
    PRIMARY KEY (ws_id, session_key, epoch_id),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, goal_id) REFERENCES v2_goals(ws_id, id),
    FOREIGN KEY (ws_id, alignment_id) REFERENCES v2_alignments(ws_id, id)
  );
  INSERT INTO v2_epochs_next (ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, ends_at,
      root_turn, cause, authority, alignment_id, created_at, spend_team_id, origin)
    SELECT ws_id, session_key, epoch_id, goal_id, goal_version_at_start, starts_at, ends_at,
      root_turn, cause, authority, alignment_id, created_at, spend_team_id,
      CASE WHEN goal_id IS NULL AND origin IN ('suggested_agent', 'suggested_model', 'suggested_rule')
        THEN NULL ELSE origin END FROM v2_epochs;
  DROP TABLE v2_epochs;
  ALTER TABLE v2_epochs_next RENAME TO v2_epochs;
  CREATE UNIQUE INDEX v2_epochs_open ON v2_epochs(ws_id, session_key) WHERE ends_at IS NULL;
  `,
  // Migration 34: deliberate excerpts and the evidence label for model checks.
  `
  CREATE TABLE v2_device_excerpt_consent (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision > 0)
  );
  CREATE TABLE v2_model_send_windows (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN ('suggestion', 'limit_check')),
    until_ms INTEGER NOT NULL,
    PRIMARY KEY (ws_id, capability)
  );
  CREATE TABLE v2_model_check_blocks (
    ws_id TEXT PRIMARY KEY REFERENCES v2_workspaces(id) ON DELETE CASCADE
  );
  CREATE TABLE v2_excerpt_share_ids (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE
  );
  CREATE INDEX v2_excerpt_share_workspace ON v2_excerpt_share_ids(ws_id);
  CREATE TABLE v2_excerpt_storage_cleanup (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation BLOB NOT NULL
  );
  CREATE TABLE v2_session_excerpts (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    shared_by TEXT NOT NULL,
    text TEXT NOT NULL,
    purpose TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (ws_id, id),
    FOREIGN KEY (ws_id, session_key) REFERENCES v2_sessions(ws_id, session_key) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, shared_by) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_excerpt_expiry ON v2_session_excerpts(expires_at);
  CREATE INDEX v2_excerpt_session ON v2_session_excerpts(ws_id, session_key);
  CREATE INDEX v2_excerpt_sharer ON v2_session_excerpts(ws_id, shared_by);
  CREATE TABLE v2_excerpt_readers (
    ws_id TEXT NOT NULL,
    excerpt_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (ws_id, excerpt_id, user_id),
    FOREIGN KEY (ws_id, excerpt_id) REFERENCES v2_session_excerpts(ws_id, id) ON DELETE CASCADE,
    FOREIGN KEY (ws_id, user_id) REFERENCES v2_members(ws_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX v2_excerpt_reader ON v2_excerpt_readers(ws_id, user_id);
  CREATE TRIGGER v2_excerpt_storage_deleted AFTER DELETE ON v2_session_excerpts
  BEGIN
    INSERT INTO v2_excerpt_storage_cleanup VALUES (1, randomblob(16))
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation;
  END;

  ALTER TABLE v2_analysis_findings RENAME TO v2_analysis_findings_previous;
  CREATE TABLE v2_analysis_findings (
    ws_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    goal_version INTEGER NOT NULL,
    limit_id TEXT NOT NULL,
    evidence TEXT NOT NULL CHECK (evidence IN ('wording','example','tool','file','git','model')),
    digest TEXT NOT NULL,
    turn_started_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (ws_id, session_key, device_id, id),
    FOREIGN KEY (ws_id, session_key, epoch_id) REFERENCES v2_epochs(ws_id, session_key, epoch_id) ON DELETE CASCADE
  );
  INSERT INTO v2_analysis_findings
    (ws_id, session_key, epoch_id, device_id, id, goal_version, limit_id, evidence, digest, turn_started_at, received_at)
    SELECT ws_id, session_key, epoch_id, device_id, id, goal_version, limit_id, evidence, digest, turn_started_at, received_at
    FROM v2_analysis_findings_previous;
  DROP TABLE v2_analysis_findings_previous;
  CREATE INDEX v2_analysis_expiry ON v2_analysis_findings(turn_started_at);
  CREATE INDEX v2_analysis_receipt_expiry ON v2_analysis_findings(received_at);
  `,
  // Migration 35: a short dispatch boundary and a separate answer revision.
  `
  DROP TABLE v2_model_send_windows;
  CREATE TABLE v2_model_send_windows (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN ('suggestion', 'limit_check', 'excerpt') OR capability IN ('work_signals', 'derived_results')),
    until_ms INTEGER NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY (ws_id, capability)
  );
  ${[
    ["v2_data_restrictions", "INSERT", "NEW.ws_id", "(NEW.tier = 1 AND w.capability = 'work_signals') OR (NEW.tier = 2 AND w.capability = 'derived_results') OR (NEW.tier = 3 AND w.capability = 'suggestion') OR (NEW.tier = 4 AND w.capability = 'excerpt')"],
    ["v2_data_restrictions", "DELETE", "OLD.ws_id", "(OLD.tier = 1 AND w.capability = 'work_signals') OR (OLD.tier = 2 AND w.capability = 'derived_results') OR (OLD.tier = 3 AND w.capability = 'suggestion') OR (OLD.tier = 4 AND w.capability = 'excerpt')"],
    ["v2_model_check_blocks", "INSERT", "NEW.ws_id", "w.capability = 'limit_check'"],
    ["v2_model_check_blocks", "DELETE", "OLD.ws_id", "w.capability = 'limit_check'"],
    ["v2_workspace_decision_services", "INSERT", "NEW.ws_id", "w.capability <> 'excerpt'"],
    ["v2_workspace_decision_services", "UPDATE", "OLD.ws_id", "w.capability <> 'excerpt'"],
    ["v2_workspace_decision_services", "DELETE", "OLD.ws_id", "w.capability <> 'excerpt'"],
    ["v2_pod_members", "INSERT", "NEW.ws_id", "1"],
    ["v2_pod_members", "UPDATE OF role", "OLD.ws_id", "NEW.role IS NOT OLD.role"],
    ["v2_pod_members", "DELETE", "OLD.ws_id", "1"],
    ["v2_members", "UPDATE OF role", "OLD.ws_id", "NEW.role IS NOT OLD.role"],
    ["v2_members", "DELETE", "OLD.ws_id", "1"],
    ["v2_device_grants", "DELETE", "OLD.ws_id", "1"],
    ["v2_devices", "UPDATE OF revoked_at", "w.ws_id",
      "NEW.revoked_at IS NOT OLD.revoked_at AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.id AND ws_id = w.ws_id)"],
    ["v2_device_excerpt_consent", "UPDATE OF revision", "w.ws_id",
      "NEW.revision IS NOT OLD.revision AND w.capability = 'excerpt' AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.device_id AND ws_id = w.ws_id)"],
    ["v2_device_excerpt_consent", "DELETE", "w.ws_id",
      "w.capability = 'excerpt' AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.device_id AND ws_id = w.ws_id)"],
    ["v2_device_result_consent", "DELETE", "w.ws_id",
      "w.capability = 'derived_results' AND EXISTS (SELECT 1 FROM v2_device_grants WHERE device_id = OLD.device_id AND ws_id = w.ws_id)"],
    ["v2_goals", "INSERT", "NEW.ws_id", "w.capability = 'suggestion'"],
    ["v2_goals", "UPDATE OF status, title, visibility, owner_id, pod_id", "OLD.ws_id",
      "w.capability <> 'excerpt' AND (NEW.status IS NOT OLD.status OR NEW.title IS NOT OLD.title OR NEW.visibility IS NOT OLD.visibility OR NEW.owner_id IS NOT OLD.owner_id OR NEW.pod_id IS NOT OLD.pod_id)"],
    ["v2_goals", "DELETE", "OLD.ws_id", "w.capability <> 'excerpt'"],
    ["v2_workspaces", "UPDATE OF deleted_at", "OLD.id", "NEW.deleted_at IS NOT OLD.deleted_at"],
    ["v2_sessions", "UPDATE OF state, device_id, analysis_deleted_at", "OLD.ws_id",
      "w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results') AND (NEW.state IS NOT OLD.state OR NEW.device_id IS NOT OLD.device_id OR NEW.analysis_deleted_at IS NOT OLD.analysis_deleted_at)"],
    ["v2_sessions", "UPDATE OF work_signals", "OLD.ws_id",
      "w.capability = 'work_signals' AND NEW.work_signals IS NOT OLD.work_signals AND NEW.work_signals = 0"],
    ["v2_sessions", "DELETE", "OLD.ws_id", "w.capability IN ('limit_check', 'excerpt', 'work_signals', 'derived_results')"],
  ].map(([table, action, workspace, predicate], i) => `
    CREATE TRIGGER v2_decision_dispatch_${i} BEFORE ${action} ON ${table}
    BEGIN
      SELECT RAISE(ABORT, 'decision dispatch active')
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = ${workspace}
          AND (${predicate}) AND w.until_ms > 0);
      UPDATE v2_model_send_windows SET revision = lower(hex(randomblob(16)))
        WHERE EXISTS (SELECT 1 FROM v2_model_send_windows w WHERE w.ws_id = v2_model_send_windows.ws_id
          AND w.capability = v2_model_send_windows.capability AND w.ws_id = ${workspace} AND (${predicate}));
    END;
  `).join("\n")}
  `,
  // 36: Pilot 1 lifecycle metadata only. No content, artifacts or execution inputs are stored here.
  `
  CREATE TABLE v2_coord_workstreams (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    adapter_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    fixture_kind TEXT NOT NULL CHECK (fixture_kind IN ('docs_typo','unit_test','wait_for_stop'))
  );
  CREATE TABLE v2_coord_grants (
    id TEXT PRIMARY KEY,
    workstream_id TEXT NOT NULL REFERENCES v2_coord_workstreams(id) ON DELETE CASCADE,
    oauth_grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    grantee_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    scope_mask INTEGER NOT NULL CHECK (scope_mask BETWEEN 1 AND 15),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    CHECK (expires_at > created_at)
  );
  CREATE INDEX v2_coord_grants_oauth ON v2_coord_grants(oauth_grant_id, expires_at);
  CREATE TABLE v2_coord_tasks (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES v2_coord_grants(id) ON DELETE CASCADE,
    active_attempt_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','awaiting_review','accepted','aborted','failed','stopped')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (id, active_attempt_id) REFERENCES v2_coord_attempts(task_id, id) DEFERRABLE INITIALLY DEFERRED
  );
  CREATE INDEX v2_coord_tasks_grant ON v2_coord_tasks(grant_id, expires_at);
  CREATE TABLE v2_coord_attempts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES v2_coord_tasks(id) ON DELETE CASCADE,
    number INTEGER NOT NULL CHECK (number > 0),
    parent_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','stopped')),
    created_at INTEGER NOT NULL,
    UNIQUE (task_id, id), UNIQUE (task_id, number),
    FOREIGN KEY (task_id, parent_id) REFERENCES v2_coord_attempts(task_id, id)
  );
  CREATE TABLE v2_coord_receipts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    attempt_id TEXT NOT NULL REFERENCES v2_coord_attempts(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('queued','dispatched','delivered','acknowledged','rejected')),
    recorded_at INTEGER NOT NULL,
    UNIQUE (attempt_id, stage)
  );
  CREATE TABLE v2_coord_controls (
    id TEXT PRIMARY KEY,
    attempt_id TEXT UNIQUE NOT NULL REFERENCES v2_coord_attempts(id) ON DELETE CASCADE,
    issuer_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    requested_at INTEGER NOT NULL
  );
  CREATE TABLE v2_coord_control_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT NOT NULL REFERENCES v2_coord_controls(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('requested','dispatched','interrupt_sent','process_reaped','confirmed','unconfirmed')),
    recorded_at INTEGER NOT NULL,
    observed_at INTEGER,
    evidence TEXT,
    UNIQUE (command_id, state)
  );
  CREATE TABLE v2_coord_reviews (
    id TEXT PRIMARY KEY,
    attempt_id TEXT UNIQUE NOT NULL REFERENCES v2_coord_attempts(id) ON DELETE CASCADE,
    reviewer_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    verdict TEXT NOT NULL CHECK (verdict IN ('accepted','changes_requested','aborted')),
    idempotency_key TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
  );
  CREATE TABLE v2_coord_requests (
    oauth_grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    operation TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES v2_coord_tasks(id) ON DELETE CASCADE,
    attempt_id TEXT NOT NULL,
    PRIMARY KEY (oauth_grant_id, actor_id, operation, idempotency_key),
    FOREIGN KEY (task_id, attempt_id) REFERENCES v2_coord_attempts(task_id, id) ON DELETE CASCADE
  );
  `,
  // 37: additive v3 relay rehearsal schema. The runtime is independently gated.
  // Keep this applied SQL immutable. The app checks cross-row participant, session, grant and lineage coherence;
  // persistent relational backstops and expiry indexes require a separately reviewed, forward-only migration.
  `
  CREATE TABLE v3_relay_sessions (
    id TEXT PRIMARY KEY, ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (harness IN ('agy','codex','claude')),
    opted_in INTEGER NOT NULL CHECK (opted_in IN (0,1)), epoch INTEGER NOT NULL CHECK (epoch > 0),
    last_seen_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE(ws_id,id), UNIQUE(ws_id,device_id,harness)
  ) STRICT;
  CREATE TABLE v3_relay_requests (
    id TEXT PRIMARY KEY, ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    oauth_grant_id TEXT NOT NULL REFERENCES v2_oauth_grants(id) ON DELETE CASCADE,
    target_session_id TEXT NOT NULL, target_epoch INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('message','plan')),
    status TEXT NOT NULL CHECK (status IN ('pending_consent','accepted_awaiting_payload','denied','queued','delivered','acknowledged','completed','cancelled')),
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 4096), payload_json TEXT,
    idempotency_key TEXT NOT NULL, task_id TEXT NOT NULL, round INTEGER NOT NULL CHECK (round BETWEEN 1 AND 100),
    parent_request_id TEXT REFERENCES v3_relay_requests(id) ON DELETE CASCADE,
    policy_revision INTEGER NOT NULL, author_authorized_at INTEGER, recipient_accepted_at INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT,
    FOREIGN KEY(ws_id,target_session_id) REFERENCES v3_relay_sessions(ws_id,id) ON DELETE CASCADE,
    UNIQUE(ws_id,sender_id,kind,idempotency_key), UNIQUE(ws_id,task_id,round),
    CHECK ((status IN ('queued','delivered','acknowledged','completed')) = (payload_json IS NOT NULL))
  ) STRICT;
  CREATE INDEX v3_relay_inbox ON v3_relay_requests(ws_id,recipient_id,status,expires_at);
  CREATE TABLE v3_standing_rules (
    id TEXT PRIMARY KEY, ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('message','plan')),
    max_payload_bytes INTEGER NOT NULL CHECK (max_payload_bytes BETWEEN 1 AND 4096),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
  ) STRICT;
  CREATE TABLE v3_transfer_grants (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES v3_relay_requests(id) ON DELETE CASCADE,
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64), policy_revision INTEGER NOT NULL,
    rule_id TEXT REFERENCES v3_standing_rules(id) ON DELETE CASCADE,
    issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, voided_at INTEGER
  ) STRICT;
  `,
  // 38: the live relay between two people's computers. New tables only: migration 37 and its rehearsal tables are
  // untouched. The triggers are the database's own backstops (a grant is consumed at most once, a handoff moves only
  // forward, its identity never changes, bytes exist only while it waits to be claimed). No trigger is on a
  // membership, device, rule or account table, so none can block a policy or membership change.
  `
  CREATE TABLE v3_approval_keys (
    device_id TEXT PRIMARY KEY REFERENCES v2_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL CHECK (length(key_id) = 32),
    public_key TEXT NOT NULL CHECK (length(public_key) = 88),
    registered_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE v3_approval_key_requests (
    id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL REFERENCES v2_devices(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL CHECK (length(key_id) = 32),
    public_key TEXT NOT NULL CHECK (length(public_key) = 88),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER
  ) STRICT;
  CREATE INDEX v3_approval_key_requests_device ON v3_approval_key_requests(device_id, expires_at);
  CREATE TABLE v3_relay_accounts (
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    opted_in INTEGER NOT NULL CHECK (opted_in IN (0,1)),
    held INTEGER NOT NULL CHECK (held IN (0,1)),
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (ws_id, user_id)
  ) STRICT;
  CREATE TABLE v3_person_rules (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('send','receive')),
    actions TEXT NOT NULL,
    draft_branch INTEGER NOT NULL CHECK (draft_branch IN (0,1)),
    source TEXT NOT NULL CHECK (source IN ('browser','device')),
    device_id TEXT, key_id TEXT, statement_sha256 TEXT, decision_payload TEXT, decision_signature TEXT,
    created_at INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT,
    CHECK (owner_id <> peer_id),
    CHECK ((source = 'device') = (device_id IS NOT NULL AND key_id IS NOT NULL AND statement_sha256 IS NOT NULL
      AND decision_payload IS NOT NULL AND decision_signature IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX v3_person_rules_live ON v3_person_rules(ws_id, owner_id, peer_id, direction) WHERE revoked_at IS NULL;
  CREATE TABLE v3_relay_decisions (
    key_id TEXT NOT NULL, challenge_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    used_for TEXT NOT NULL, used_at INTEGER NOT NULL,
    PRIMARY KEY (key_id, challenge_id)
  ) STRICT;
  CREATE INDEX v3_relay_decisions_age ON v3_relay_decisions(used_at);
  CREATE TABLE v3_relay_seq (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL) STRICT;
  INSERT INTO v3_relay_seq(id, n) VALUES (1, 0);
  CREATE TABLE v3_handoffs (
    id TEXT PRIMARY KEY,
    ws_id TEXT NOT NULL REFERENCES v2_workspaces(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
    sender_device_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('message','review','change')),
    summary TEXT NOT NULL CHECK (length(summary) <= 200),
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 262144),
    reply_to TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending_consent','accepted','deliverable','claimed','denied','withdrawn','expired')),
    payload TEXT,
    held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0,1)),
    held_sender INTEGER NOT NULL DEFAULT 0 CHECK (held_sender IN (0,1)),
    held_recipient INTEGER NOT NULL DEFAULT 0 CHECK (held_recipient IN (0,1)),
    sender_authority TEXT NOT NULL CHECK (sender_authority IN ('rule','once')), sender_rule_id TEXT,
    recipient_authority TEXT CHECK (recipient_authority IN ('rule','browser','device')), recipient_rule_id TEXT,
    draft_branch INTEGER NOT NULL DEFAULT 0 CHECK (draft_branch IN (0,1)),
    seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    decided_at INTEGER, decided_by TEXT, claimed_at INTEGER,
    UNIQUE (ws_id, sender_id, correlation_id),
    CHECK (sender_id <> recipient_id),
    CHECK (expires_at > created_at AND expires_at - created_at <= 259200000),
    CHECK (held = (held_sender | held_recipient)),
    CHECK (state IN ('pending_consent','denied','withdrawn','expired') OR recipient_authority IS NOT NULL),
    CHECK ((state = 'deliverable') = (payload IS NOT NULL)),
    CHECK (payload IS NULL OR length(CAST(payload AS BLOB)) = payload_bytes)
  ) STRICT;
  CREATE INDEX v3_handoffs_sender ON v3_handoffs(sender_id, seq);
  CREATE INDEX v3_handoffs_recipient ON v3_handoffs(recipient_id, seq);
  CREATE INDEX v3_handoffs_expiry ON v3_handoffs(expires_at);
  CREATE TABLE v3_delivery_grants (
    id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL UNIQUE REFERENCES v3_handoffs(id) ON DELETE CASCADE,
    payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
    payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 262144),
    sender_revision INTEGER NOT NULL, recipient_revision INTEGER NOT NULL,
    issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, voided_at INTEGER,
    CHECK (expires_at > issued_at)
  ) STRICT;
  CREATE TRIGGER v3_handoffs_start BEFORE INSERT ON v3_handoffs
  WHEN NEW.state <> 'pending_consent' OR NEW.payload IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff starts as pending_consent with no bytes'); END;
  CREATE TRIGGER v3_handoffs_fixed BEFORE UPDATE ON v3_handoffs
  WHEN NEW.id IS NOT OLD.id OR NEW.ws_id IS NOT OLD.ws_id OR NEW.sender_id IS NOT OLD.sender_id
    OR NEW.recipient_id IS NOT OLD.recipient_id OR NEW.sender_device_id IS NOT OLD.sender_device_id
    OR NEW.correlation_id IS NOT OLD.correlation_id OR NEW.action IS NOT OLD.action OR NEW.summary IS NOT OLD.summary
    OR NEW.payload_digest IS NOT OLD.payload_digest OR NEW.payload_bytes IS NOT OLD.payload_bytes
    OR NEW.reply_to IS NOT OLD.reply_to OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
  BEGIN SELECT RAISE(ABORT, 'v3 relay: the people, workspace, digest, size, lineage and deadline of a handoff never change'); END;
  CREATE TRIGGER v3_handoffs_state BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state IS NOT OLD.state AND NOT (
    (OLD.state = 'pending_consent' AND NEW.state IN ('accepted','denied','withdrawn','expired')) OR
    (OLD.state = 'accepted' AND NEW.state IN ('deliverable','denied','withdrawn','expired')) OR
    (OLD.state = 'deliverable' AND NEW.state IN ('claimed','denied','withdrawn','expired')))
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff moves only pending_consent, accepted, deliverable, claimed, or to a final state'); END;
  CREATE TRIGGER v3_handoffs_accept BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state = 'accepted' AND OLD.state IS NOT 'accepted' AND NOT EXISTS (
    SELECT 1 FROM v3_delivery_grants g WHERE g.handoff_id = NEW.id AND g.consumed_at IS NULL AND g.voided_at IS NULL
      AND g.payload_digest = NEW.payload_digest AND g.payload_bytes = NEW.payload_bytes)
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff is accepted only with an unused delivery grant for its bytes'); END;
  CREATE TRIGGER v3_handoffs_deliver BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state = 'deliverable' AND OLD.state IS NOT 'deliverable' AND (NEW.held = 1 OR NOT EXISTS (
    SELECT 1 FROM v3_delivery_grants g WHERE g.handoff_id = NEW.id AND g.consumed_at IS NOT NULL AND g.voided_at IS NULL
      AND g.payload_digest = NEW.payload_digest AND g.payload_bytes = NEW.payload_bytes))
  BEGIN SELECT RAISE(ABORT, 'v3 relay: bytes are stored only against a consumed delivery grant, and never for a held handoff'); END;
  CREATE TRIGGER v3_handoffs_claim BEFORE UPDATE OF state ON v3_handoffs
  WHEN NEW.state = 'claimed' AND OLD.state IS NOT 'claimed' AND (NEW.held = 1 OR NEW.claimed_at IS NULL)
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a handoff is claimed with a time, and never while it is held'); END;
  CREATE TRIGGER v3_delivery_grants_once BEFORE UPDATE ON v3_delivery_grants
  WHEN (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS NOT OLD.consumed_at)
    OR (OLD.voided_at IS NOT NULL AND NEW.voided_at IS NOT OLD.voided_at)
    OR (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL AND (OLD.voided_at IS NOT NULL
      OR NEW.consumed_at < OLD.issued_at OR NEW.consumed_at >= OLD.expires_at))
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a delivery grant is consumed at most once, and never after it is void or expired'); END;
  CREATE TRIGGER v3_delivery_grants_fixed BEFORE UPDATE ON v3_delivery_grants
  WHEN NEW.id IS NOT OLD.id OR NEW.handoff_id IS NOT OLD.handoff_id OR NEW.payload_digest IS NOT OLD.payload_digest
    OR NEW.payload_bytes IS NOT OLD.payload_bytes OR NEW.sender_revision IS NOT OLD.sender_revision
    OR NEW.recipient_revision IS NOT OLD.recipient_revision OR NEW.issued_at IS NOT OLD.issued_at
    OR NEW.expires_at IS NOT OLD.expires_at
  BEGIN SELECT RAISE(ABORT, 'v3 relay: what a delivery grant covers never changes'); END;
  CREATE TRIGGER v3_delivery_grants_match BEFORE INSERT ON v3_delivery_grants
  WHEN NEW.consumed_at IS NOT NULL OR NEW.voided_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM v3_handoffs h WHERE h.id = NEW.handoff_id AND h.state = 'pending_consent' AND h.held = 0
      AND h.payload_digest = NEW.payload_digest AND h.payload_bytes = NEW.payload_bytes AND h.expires_at = NEW.expires_at)
  BEGIN SELECT RAISE(ABORT, 'v3 relay: a delivery grant is issued unused, for a waiting handoff and its exact bytes'); END;
  `,
];

// The operator script (scripts/align-admin.mjs) accepts a database from STABLE_SCHEMA_VERSION through SCHEMA_VERSION
// (lib/v2/core.mts).
if (MIGRATIONS.length !== SCHEMA_VERSION) throw new Error(`lib/v2/core.mts SCHEMA_VERSION is ${SCHEMA_VERSION}, but there are ${MIGRATIONS.length} migrations`);

export function migrate() {
  const d = openDb().domain;
  const max = Math.min(startupSchemaMax(), MIGRATIONS.length);
  if (supportedVersion(d, max) === max) return lockDown(openDb().file);
  // Rebuilding a table (drop, then rename the copy) needs foreign keys off; it can't change inside a transaction.
  d.exec("PRAGMA foreign_keys = OFF");
  try {
    for (;;) {
      d.exec("BEGIN IMMEDIATE");
      try {
        // Re-read under the writer lock: a previous startup may have already committed a step.
        const v = supportedVersion(d, max);
        if (v === max) {
          d.exec("COMMIT");
          break;
        }
        const migration = MIGRATIONS[v];
        d.exec(migration);
        const skippedBases = /\bCREATE TABLE v2_change_request_elements\s*\(/.test(migration) ? backfillChangeElements(d) : 0;
        const broken = d.prepare("PRAGMA foreign_key_check").all();
        if (broken.length) throw new Error(`migration ${v + 1} left ${count(broken.length, "broken reference")}`);
        d.exec(`PRAGMA user_version = ${v + 1}`);
        d.exec("COMMIT");
        if (skippedBases) console.warn(`migration ${v + 1} skipped ${count(skippedBases, "change request revision")} with missing base versions`);
      } catch (e) {
        d.exec("ROLLBACK");
        throw e;
      }
    }
  } finally {
    d.exec("PRAGMA foreign_keys = ON");
  }
  lockDown(openDb().file);
}

/** SQL: the workspace that `ws` (a column or a placeholder) names is not deleted. A deleted workspace, waiting out its
 *  restore window, is unreachable to everyone, exactly like one that does not exist. */
export const LIVE_WS = (ws: string) => `${ws} IN (SELECT id FROM v2_workspaces WHERE deleted_at IS NULL)`;

export function audit(ws: string | null, actor: string | null, action: string, objectId: string | null, at: string) {
  run("INSERT INTO v2_audit (ws_id, actor_id, action, object_id, at) VALUES (?, ?, ?, ?, ?)", ws, actor, action, objectId, at);
  touchWs(ws);
}

import { createTouches, type TouchHold, type TouchListener, type Touches } from "./touch-core.mts";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { config } from "../config";
import { readChangeset, type CsChange, type CsRecord } from "./changeset.mts";
import { SCHEMA_VERSION, STABLE_SCHEMA_VERSION, type Sql } from "./core.mts";
import { count } from "./plural.mts";
import { flushExcerptStorage } from "./excerpt-retention.mts";
import { backfillChangeElements } from "./change-elements.mts";
import { MIGRATIONS } from "./migrations/index.mts";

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
  stmtOrder: Set<string>;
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

// Keep the default ceiling independent of MIGRATIONS.length and of ALIGN_V3_RELAY (a route flag).
const STABLE_SCHEMA_MAX = STABLE_SCHEMA_VERSION;
/**
 * Default schema ceiling when ALIGN_SCHEMA_MAX is unset: hosted mode stops at STABLE_SCHEMA_VERSION (36);
 * local mode migrates through SCHEMA_VERSION (39) so Teammate Inbox works out of the box.
 */
export function defaultSchemaMax(env: NodeJS.ProcessEnv = process.env): number {
  return env.HOSTED === "1" ? STABLE_SCHEMA_MAX : SCHEMA_VERSION;
}

/**
 * The newest schema this startup migrates to and accepts. ALIGN_SCHEMA_MAX sets it explicitly, anywhere from the stable
 * schema to the newest one this build knows. Unset, startup uses defaultSchemaMax(env). A database above the ceiling is
 * refused and left as it is.
 */
function startupSchemaMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ALIGN_SCHEMA_MAX;
  if (raw === undefined || raw === "") return defaultSchemaMax(env);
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
    g.__alignV2Db = { file, domain, auth, stmts: new Map(), stmtOrder: new Set() };
    dbState().tableColumns.clear();
    return g.__alignV2Db;
  } catch (error) {
    auth.close();
    throw error;
  }
}

export const authDb = () => openDb().auth;

const MAX_STMTS = 500;

function stmt(sql: string): StatementSync {
  const d = openDb();
  let s = d.stmts.get(sql);
  if (s) {
    d.stmtOrder.delete(sql);
    d.stmtOrder.add(sql);
    return s;
  }
  s = d.domain.prepare(sql);
  d.stmts.set(sql, s);
  d.stmtOrder.add(sql);
  while (d.stmts.size > MAX_STMTS) {
    const oldest = d.stmtOrder.values().next().value;
    if (oldest === undefined) break;
    d.stmtOrder.delete(oldest);
    d.stmts.delete(oldest);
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

interface V2DbState {
  depth: number;
  previewing: Outbound[] | null;
  tableColumns: Map<string, { names: string[]; pk: string[] }>;
}
const gs = globalThis as unknown as { __alignV2DbState?: V2DbState };
const dbState = (): V2DbState => (gs.__alignV2DbState ??= { depth: 0, previewing: null, tableColumns: new Map() });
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
  const state = dbState();
  if (state.depth > 0) return fn();
  for (let attempt = 0; ; attempt++) {
    let held: TouchHold | undefined;
    const d = await begin();
    state.depth++;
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
      state.depth--;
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

/** True while previewTx runs a decision: nothing may leave the database. */
export const inPreview = () => dbState().previewing !== null;
/** Record something a decision would send, instead of sending it (only while a preview runs). */
export function captureOutbound(o: Outbound) {
  dbState().previewing?.push(o);
}

function columnsOf(table: string) {
  const tableColumns = dbState().tableColumns;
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
  const state = dbState();
  if (state.depth > 0 || state.previewing) throw new Error("previewTx can't run inside another transaction");
  let session: ReturnType<DatabaseSync["createSession"]> | undefined;
  const d = await begin();
  state.depth++;
  try {
    state.previewing = [];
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
      out.outbound = [...state.previewing];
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
    state.previewing = null;
    state.depth--;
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
  db.stmtOrder.clear();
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

// ---- migrations (PRAGMA user_version; defined in lib/v2/migrations/) ----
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
        dbState().tableColumns.clear();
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

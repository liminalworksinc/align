// Returning freed space to the file system. All sessions and files here are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { put, tmpDb, tmpHome, daemon, request, T0 } from "./helpers.ts";
import { autoVacuumMode, openDb } from "../../src/supervision/db/open.ts";
import { KEEP_FREE_PAGES, vacuumSlice } from "../../src/supervision/engine/maintenance.ts";
import { DEFAULT_POLICY, newRetentionState, retentionSlice } from "../../src/supervision/engine/retention.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";

const pragma = (db: any, n: string) => Object.values(db.prepare(`PRAGMA ${n}`).get())[0] as number;
const fileBytes = (db: any, file: string) => {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  return fs.statSync(file).size;
};

function bulk(db: any, n: number, at = T0) {
  db.exec("BEGIN");
  for (let i = 0; i < n; i++) put(db, { at: at + i, session_id: "bulk", kind: "file_read", target: `/synthetic/repo/${"d/".repeat(40)}f${i}.ts` });
  db.exec("COMMIT");
}

test("a new database returns freed pages in time-boxed slices, keeping a little slack", (t) => {
  const { db, home } = tmpDb();
  const file = path.join(home, "align.db");
  assert.equal(autoVacuumMode(db), 2);
  bulk(db, 6000);
  const full = fileBytes(db, file);
  db.exec("DELETE FROM exec_events");
  const keep = 64;
  assert.ok(pragma(db, "freelist_count") > keep * 4, `the delete left ${pragma(db, "freelist_count")} free pages`);
  // The clock is stepped by hand: each reading is 0.6 ms after the last, so a slice of 1 ms makes one call and stops.
  // With the real clock, a fast disk returned every page inside the first slice and the count below came out as 2.
  let clock = 0;
  const now = t.mock.method(performance, "now", () => (clock += 0.6));
  let slices = 0;
  let r;
  do {
    r = vacuumSlice(db, 1, 16, keep);
    assert.ok(r.freed_pages <= 16, `one slice freed ${r.freed_pages} pages`);
    slices++;
  } while (r.freed_pages > 0 && slices < 10_000);
  now.mock.restore();
  assert.ok(r.incremental);
  assert.ok(slices > 2, `${slices} slices`);
  assert.ok(r.free_pages <= keep && r.free_pages >= keep - 16, `${r.free_pages} free`);
  const after = fileBytes(db, file);
  assert.ok(after < full / 2, `${full} -> ${after} bytes`);
  // Nothing above the slack: a slice is a no-op (the default slack is larger still).
  assert.equal(vacuumSlice(db, 15, 256, keep).freed_pages, 0);
  assert.equal(vacuumSlice(db).freed_pages, 0);
  assert.ok(KEEP_FREE_PAGES > keep);
});

test("an older database is switched to incremental vacuum once on upgrade (v12)", () => {
  const home = path.join(tmpHome(), ".align");
  const file = path.join(home, "align.db");
  const db = openDb(file);
  bulk(db, 200);
  db.close();
  // As an earlier version left it: no auto-vacuum, schema v11.
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA auto_vacuum=NONE; VACUUM; UPDATE meta SET value = '11' WHERE key = 'schema_version';");
  assert.equal(pragma(raw, "auto_vacuum"), 0);
  raw.close();
  const again = openDb(file);
  assert.equal(autoVacuumMode(again), 2);
  assert.equal((again.prepare("SELECT COUNT(*) AS n FROM exec_events").get() as any).n, 200);
  assert.equal((again.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as any).value, String(SCHEMA_VERSION));
  // Without the mode, a slice reports it and does nothing.
  again.exec("PRAGMA auto_vacuum=NONE; VACUUM;");
  assert.deepEqual([vacuumSlice(again).incremental, vacuumSlice(again).freed_pages], [false, 0]);
});

test("a retention slice checks its budget before every row and still makes progress on a zero budget", () => {
  const { db } = tmpDb();
  const now = T0 + 40 * 86_400_000;
  for (let i = 0; i < 30; i++) put(db, { at: T0 + i, session_id: "old", kind: "file_read", target: `/synthetic/repo/o${i}.ts` });
  const st = newRetentionState();
  const deleted: number[] = [];
  for (let r = retentionSlice(db, DEFAULT_POLICY, st, now, 0); ; r = retentionSlice(db, DEFAULT_POLICY, st, now, 0)) {
    deleted.push(r.deleted);
    if (!r.more || deleted.length > 100) break;
  }
  assert.equal(st.expired, 30);
  assert.ok(deleted.every((n) => n <= 1), JSON.stringify(deleted));
});

test("align-d reports background vacuum in /health once retention is caught up", async () => {
  const d = await daemon({ retentionDelayMs: 10 });
  try {
    for (let i = 0; i < 100 && !d.ctx.maintenance.vacuum; i++) await new Promise((r) => setTimeout(r, 20));
    const h = await request(d.port, "GET", "/health");
    assert.equal(h.json.maintenance.vacuum.incremental, true);
    assert.equal(typeof h.json.maintenance.vacuum.free_mb, "number");
  } finally {
    await d.close();
  }
});

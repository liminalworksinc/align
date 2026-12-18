import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDb, openDbReadOnly } from "../../src/supervision/db/open.ts";
import { SCHEMA_VERSION } from "../../src/supervision/db/schema.ts";
import { put, tmpHome } from "./helpers.ts";

function meta(db: DatabaseSync, key: string) {
  return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value;
}

test("a failed upgrade releases its handle and retry preserves the original backfill boundary", (t) => {
  const file = path.join(tmpHome(), "align.db");
  // Exercise the pre-v11 upgrade path on a current layout. The trigger aborts
  // after scheduling the fold and before recording the new version.
  const seed = openDb(file);
  const first = put(seed, {});
  seed.exec(`
    UPDATE meta SET value = '10' WHERE key = 'schema_version';
    CREATE TRIGGER abort_version BEFORE UPDATE ON meta WHEN NEW.key = 'schema_version'
    BEGIN SELECT RAISE(ABORT, 'synthetic interrupted upgrade'); END;
  `);
  seed.close();

  const close = t.mock.method(DatabaseSync.prototype, "close");
  assert.throws(() => openDb(file), /synthetic interrupted upgrade/);
  const closedOnFailure = close.mock.callCount();
  close.mock.restore();

  const interrupted = new DatabaseSync(file);
  try {
    assert.equal(meta(interrupted, "schema_version"), "10");
    assert.equal(meta(interrupted, "fold_started_end"), String(first.event_id));
    interrupted.exec("DROP TRIGGER abort_version");
    // A larger max ID distinguishes preserving the boundary from recreating it.
    const next = put(interrupted, {});
    assert.ok(next.event_id > first.event_id);
  } finally {
    interrupted.close();
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const recovered = openDb(file);
    try {
      assert.equal(meta(recovered, "schema_version"), String(SCHEMA_VERSION));
      assert.equal(meta(recovered, "fold_started_end"), String(first.event_id));
      assert.equal(meta(recovered, "fold_started_cursor"), "0");
      assert.equal(recovered.prepare("SELECT COUNT(*) AS n FROM exec_events").get()?.n, 2);
    } finally {
      recovered.close();
    }
  }
  assert.equal(closedOnFailure, 1);
});

test("both open modes close a malformed database when its ownership query fails", (t) => {
  const file = path.join(tmpHome(), "malformed.db");
  const seed = new DatabaseSync(file);
  seed.exec("CREATE TABLE meta (unrelated TEXT)");
  seed.close();
  const close = t.mock.method(DatabaseSync.prototype, "close");
  for (const open of [openDb, openDbReadOnly]) {
    assert.throws(() => open(file), /no such column/);
  }
  assert.equal(close.mock.callCount(), 2);
});

test("the original open error survives an additional cleanup failure", (t) => {
  const file = path.join(tmpHome(), "malformed.db");
  const seed = new DatabaseSync(file);
  seed.exec("CREATE TABLE meta (unrelated TEXT)");
  seed.close();
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    close.call(this);
    throw new Error("synthetic cleanup failure");
  });
  assert.throws(() => openDbReadOnly(file), /no such column/);
});

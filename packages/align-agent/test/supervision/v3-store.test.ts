// The local store across its one upgrade. Schema 1 kept a rule or a limit raise with no record of what its decision
// was for. Schema 2 signs that in, so what was approved before the upgrade stops counting and is asked for again.
// Every key here is a throwaway software key and every path is in a temporary directory.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { DEFAULT_LIMITS, loadV3Config } from "../../src/supervision/v3/config.ts";
import { currentEnrollment, findRule, listRules, requestRule, ruleStillValid } from "../../src/supervision/v3/rules.ts";
import { dailyLimitMicros, dayKey, standingLimitMicros } from "../../src/supervision/v3/spend.ts";
import { openV3Store, V3_SCHEMA_VERSION } from "../../src/supervision/v3/store.ts";
import type { Challenge } from "../../src/supervision/v3/types.ts";
import { mustEnroll, softwareHelper } from "./v3-support/software-helper.ts";
import { scratchDir } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-store-");
after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const columns = (db: DatabaseSync, table: string): string[] => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);

test("a schema 1 store upgrades cleanly to schema 3, keeps its record, defaults assurance columns, and asks again for what was approved before", async () => {
  const alignHome = fs.mkdtempSync(path.join(scratch, "home-"));
  const now = Date.now();
  const cfg = loadV3Config({ ALIGN_HOME: alignHome }, () => now);
  const helper = softwareHelper(() => now);
  const subject = "repo:synthetic", binding = '{"synthetic":true}', statement = "A synthetic rule.";
  const today = dayKey(now);

  // Build the store as schema 1 left it: no `item` on a rule, no decision kept with a one-day raise, no schema 3
  // assurance/execution_tier columns, and a rule whose signed challenge id is a random value that commits to nothing.
  let db = openV3Store(cfg.home);
  await mustEnroll(db, cfg, helper);
  for (const [table, column] of [
    ["v3_rules", "item"],
    ["v3_day_limits", "decision_payload"],
    ["v3_day_limits", "decision_signature"],
    ["v3_enrollment", "key_alg"],
    ["v3_enrollment", "assurance"],
    ["v3_rules", "assurance"],
    ["v3_transfers", "execution_tier"],
    ["v3_transfers", "approval_assurance"],
  ]) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  db.exec("UPDATE v3_meta SET value = '1' WHERE key = 'schema'");
  const old: Challenge = {
    v: 1, id: `ch_${randomBytes(9).toString("hex")}`, nonce: randomBytes(16).toString("hex"), salt: "00", kind: "repo_rule", issuedAt: now,
    expiresAt: now + 120_000, policyRev: 1, statement, statementSha256: sha256Hex(statement), choices: ["always", "once"],
  };
  const signed = await helper.decide(old);
  assert.equal(signed.status, "decided");
  if (signed.status !== "decided") return;
  db.prepare(`INSERT INTO v3_rules(id, kind, subject, binding, scope, statement_sha256, decision_payload, decision_signature, device_id,
    policy_rev, created_at) VALUES ('r_old', 'repo', ?, ?, 'always', ?, ?, ?, ?, 1, ?)`)
    .run(subject, binding, old.statementSha256, signed.decision.payload, signed.decision.signature, helper.deviceId, now);
  db.prepare("INSERT INTO v3_day_limits(day, daily_micros, rule_id) VALUES (?, 900000000, 'r_raise')").run(today);
  db.prepare("INSERT INTO v3_meta(key, value) VALUES ('daily_micros', '800000000')").run();
  db.prepare(`INSERT INTO v3_transfers(ts, grant_id, rule_id, conversation_id, turn, step, direction, destination, bytes, sha256, outcome)
    VALUES (?, 'g_old', 'r_old', 'c_old', 1, 0, 'to_provider', 'api.openai.com/v1/responses', 12, ?, 'sent')`).run(now, "a".repeat(64));
  db.close();

  // Opening it upgrades it in place through 1 -> 2 -> 3.
  db = openV3Store(cfg.home);
  try {
    assert.equal(V3_SCHEMA_VERSION, 3);
    assert.equal((db.prepare("SELECT value FROM v3_meta WHERE key = 'schema'").get() as { value: string }).value, "3");
    assert.ok(columns(db, "v3_rules").includes("item"));
    assert.ok(columns(db, "v3_rules").includes("assurance"));
    assert.ok(columns(db, "v3_enrollment").includes("key_alg") && columns(db, "v3_enrollment").includes("assurance"));
    assert.ok(columns(db, "v3_transfers").includes("execution_tier") && columns(db, "v3_transfers").includes("approval_assurance"));
    assert.ok(columns(db, "v3_day_limits").includes("decision_payload") && columns(db, "v3_day_limits").includes("decision_signature"));
    // Existing enrollment and rule rows default to ecdsa-p256 / touch-id; transfers get null metadata.
    const enrolledRow = db.prepare("SELECT key_alg, assurance FROM v3_enrollment WHERE device_id = ?").get(helper.deviceId) as
      { key_alg: string; assurance: string };
    assert.deepEqual({ ...enrolledRow }, { key_alg: "ecdsa-p256", assurance: "touch-id" });
    const ruleRow = db.prepare("SELECT assurance FROM v3_rules WHERE id = 'r_old'").get() as { assurance: string };
    assert.equal(ruleRow.assurance, "touch-id");
    // The record of what left the machine is kept as it was, and so is the approval key.
    const xfer = db.prepare("SELECT execution_tier, approval_assurance FROM v3_transfers WHERE grant_id = 'g_old'").get() as
      { execution_tier: string | null; approval_assurance: string | null };
    assert.deepEqual({ ...xfer }, { execution_tier: null, approval_assurance: null });
    assert.equal(currentEnrollment(db)?.deviceId, helper.deviceId);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM v3_rules WHERE id = 'r_old' AND revoked_at IS NULL").get() as { n: number }).n, 1);

    // The old rule is still in the table, and it authorizes nothing: its decision does not say what it was for.
    assert.equal(findRule(db, "repo", subject, binding), null);
    assert.equal(ruleStillValid(db, "r_old"), false);
    assert.deepEqual(listRules(db), []);
    // An unsigned limit above the default, for every day or for one, counts only as the default.
    assert.equal(standingLimitMicros(db, cfg), DEFAULT_LIMITS.dailyMicros);
    assert.equal(dailyLimitMicros(db, cfg, today), DEFAULT_LIMITS.dailyMicros);

    // The person is asked once more, and the new rule holds.
    const before = helper.calls.length;
    const made = await requestRule(db, cfg, helper, { kind: "repo", subject, binding, statement });
    assert.equal(typeof made, "object");
    assert.equal(helper.calls.length, before + 1);
    assert.match(helper.calls.at(-1)!.id, /^ch_[a-f0-9]{64}$/);
    assert.equal(findRule(db, "repo", subject, binding)?.id, typeof made === "object" ? made.id : "");
  } finally {
    db.close();
  }

  // A second open changes nothing, and a schema this build does not know is refused.
  db = openV3Store(cfg.home);
  assert.equal(listRules(db).length, 1);
  db.exec("UPDATE v3_meta SET value = '4' WHERE key = 'schema'");
  db.close();
  assert.throws(() => openV3Store(cfg.home), /Unsupported v3 state schema 4/);
});

test("a schema 2 store upgrades cleanly to schema 3 preserving existing rules and enforcing CHECK constraints", async () => {
  const alignHome = fs.mkdtempSync(path.join(scratch, "home-v2-"));
  const now = Date.now();
  const cfg = loadV3Config({ ALIGN_HOME: alignHome }, () => now);
  const helper = softwareHelper(() => now);
  const subject = "repo:v2-live", binding = '{"v2":true}', statement = "A valid v2 rule.";

  let db = openV3Store(cfg.home);
  await mustEnroll(db, cfg, helper);
  const made = await requestRule(db, cfg, helper, { kind: "repo", subject, binding, statement });
  assert.equal(typeof made, "object");
  // Downgrade to exact schema 2 layout
  for (const [table, column] of [
    ["v3_enrollment", "key_alg"],
    ["v3_enrollment", "assurance"],
    ["v3_rules", "assurance"],
    ["v3_transfers", "execution_tier"],
    ["v3_transfers", "approval_assurance"],
  ]) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  db.exec("UPDATE v3_meta SET value = '2' WHERE key = 'schema'");
  db.close();

  // Reopen: upgrades 2 -> 3 cleanly and existing valid rule still verifies!
  db = openV3Store(cfg.home);
  try {
    assert.equal((db.prepare("SELECT value FROM v3_meta WHERE key = 'schema'").get() as { value: string }).value, "3");
    assert.equal(findRule(db, "repo", subject, binding)?.id, typeof made === "object" ? made.id : "");
    const enr = db.prepare("SELECT key_alg, assurance FROM v3_enrollment WHERE device_id = ?").get(helper.deviceId) as
      { key_alg: string; assurance: string };
    assert.deepEqual({ ...enr }, { key_alg: "ecdsa-p256", assurance: "touch-id" });
    const ruleAssurance = db.prepare("SELECT assurance FROM v3_rules WHERE id = ?").get(typeof made === "object" ? made.id : "") as
      { assurance: string };
    assert.equal(ruleAssurance.assurance, "touch-id");
    // CHECK constraints reject bogus algorithms or assurances
    assert.throws(() => {
      db.prepare("INSERT INTO v3_enrollment(device_id, public_key, enrolled_at, key_alg, assurance) VALUES ('d_bad', 'pk', ?, 'rsa', 'touch-id')").run(now);
    });
    assert.throws(() => {
      db.prepare("INSERT INTO v3_enrollment(device_id, public_key, enrolled_at, key_alg, assurance) VALUES ('d_bad2', 'pk', ?, 'ed25519', 'biometric-fake')").run(now);
    });
  } finally {
    db.close();
  }
});

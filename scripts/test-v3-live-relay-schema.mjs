#!/usr/bin/env node
// The live relay's database rules, checked by direct SQL against a disposable schema 38 database, the relay's own
// logic called in-process against the same database, and the approval statement and signature format, checked against
// the local agent's own code. No server, account or network.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, mock, test } from "node:test";

const LIB = new URL("../lib/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith(LIB)) {
      const url = new URL(specifier, context.parentURL);
      if (!extname(url.pathname)) url.pathname += ".ts";
      return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { dbFile, defaultSchemaMax, migrate, openDb } = await import("../lib/v2/db.ts");
const { SCHEMA_VERSION, STABLE_SCHEMA_VERSION, softDeleteWorkspace } = await import("../lib/v2/core.mts");
const { pseudonymise, runRetention, workspacesNaming } = await import("../lib/v2/retention-core.mts");
const { flushExcerptStorage } = await import("../lib/v2/excerpt-retention.mts");
const { expireOptionalSessionData } = await import("../lib/v2/retention.ts");
const policy = await import("../lib/v2/v3-relay-policy.mts");
const server = await import("../lib/v2/v3-approval.mts");
const { closeLiveHandoffsFor, expireLiveHandoffs, deleteOldLiveRelayRows, HANDOFF_MAX_MS, RELAY_RETENTION_BATCH } = await import("../lib/v2/v3-relay-retention.mts");
hook.deregister();
// The relay's server module uses TypeScript that Node cannot strip, so it is loaded through jiti, as Next would
// compile it. It shares the database connection opened below (lib/v2/db.ts keeps it on globalThis).
let relayModule;
async function relay() {
  if (!relayModule) {
    const { createJiti } = await import(createRequire(import.meta.url).resolve("jiti"));
    const root = new URL("../", import.meta.url).pathname;
    relayModule = await createJiti(import.meta.url, { alias: { "@/": root } }).import(new URL("../lib/v2/v3-live-relay.ts", import.meta.url).pathname);
  }
  return relayModule;
}
// The local agent's own statement builder, canonical JSON, and signature check.
const agentStatement = await import("../packages/align-agent/src/supervision/v3/statement.ts");
const agentCanonical = await import("../packages/align-agent/src/supervision/v3/canonical.ts");
const agentHelper = await import("../packages/align-agent/src/supervision/v3/helper.ts");

const saved = { ALIGN_DATA_DIR: process.env.ALIGN_DATA_DIR, ALIGN_SCHEMA_MAX: process.env.ALIGN_SCHEMA_MAX, HOSTED: process.env.HOSTED,
  ALIGN_TEST_IDP: process.env.ALIGN_TEST_IDP, ALIGN_V3_RELAY: process.env.ALIGN_V3_RELAY };
const dir = mkdtempSync(join(tmpdir(), "align-live-relay-schema-"));
let db;
const NOW = 1_800_000_000_000;
const DIGEST = "a".repeat(64);
const sqlPort = () => ({
  all: (text, ...params) => db.prepare(text).all(...params),
  get: (text, ...params) => db.prepare(text).get(...params),
  run: (text, ...params) => Number(db.prepare(text).run(...params).changes),
});
const row = (text, ...params) => db.prepare(text).get(...params);
const exec = (text, ...params) => Number(db.prepare(text).run(...params).changes);
const refused = (text, pattern, ...params) => assert.throws(() => db.prepare(text).run(...params), pattern, text);

before(() => {
  process.env.ALIGN_DATA_DIR = dir;
  process.env.ALIGN_SCHEMA_MAX = String(SCHEMA_VERSION);
  process.env.HOSTED = "";
  process.env.ALIGN_V3_RELAY = "1";
  delete process.env.ALIGN_TEST_IDP;
  const file = dbFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const seed = new DatabaseSync(file);
  // The sign-in tables belong to the auth library. Only their keys matter here.
  seed.exec(`CREATE TABLE ba_user (id TEXT PRIMARY KEY, name TEXT, email TEXT);
    CREATE TABLE ba_passkey (id TEXT PRIMARY KEY);
    CREATE TABLE ba_session (id TEXT PRIMARY KEY, expiresAt TEXT, createdAt TEXT);`);
  seed.close();
  migrate();
  db = openDb().domain;
  db.exec(`INSERT INTO ba_user VALUES ('ann','Ann','ann@example.test'), ('bo','Bo','bo@example.test');
    INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('ws_one','One','ann','2001-01-01');
    INSERT INTO v2_members(ws_id,user_id,role,created_at) VALUES ('ws_one','ann','owner','2001-01-01'), ('ws_one','bo','member','2001-01-01');
    INSERT INTO v2_devices(id,user_id,name,public_key,created_at) VALUES ('dev_ann','ann','Ann laptop','k1','2001-01-01'), ('dev_bo','bo','Bo laptop','k2','2001-01-01');
    INSERT INTO v3_relay_accounts(ws_id,user_id,opted_in,held,revision,updated_at) VALUES ('ws_one','ann',1,0,1,1), ('ws_one','bo',1,0,1,1);`);
});
after(() => {
  if (globalThis.alignOptionalExpiry) {
    clearTimeout(globalThis.alignOptionalExpiry);
    delete globalThis.alignOptionalExpiry;
  }
  const opened = globalThis.__alignV2Db;
  if (opened) { opened.domain.close(); opened.auth.close(); delete globalThis.__alignV2Db; }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
function handoff({ bytes = 5, expires = NOW + 3_600_000, replyTo = null } = {}) {
  const id = `ho_${++n}`;
  exec(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
    reply_to,state,sender_authority,seq,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending_consent','once',?,?,?)`,
    id, "ws_one", "ann", "bo", "dev_ann", `c${n}`, "message", "hello", DIGEST, bytes, replyTo, n, NOW, expires);
  return id;
}
function grant(id, { digest = DIGEST, bytes = 5, expires = NOW + 3_600_000 } = {}) {
  exec(`INSERT INTO v3_delivery_grants(id,handoff_id,payload_digest,payload_bytes,sender_revision,recipient_revision,issued_at,expires_at)
    VALUES(?,?,?,?,1,1,?,?)`, `dg_${id}`, id, digest, bytes, NOW, expires);
  return `dg_${id}`;
}
const accept = (id) => exec("UPDATE v3_handoffs SET state='accepted', recipient_authority='browser' WHERE id=?", id);
const consume = (id) => exec("UPDATE v3_delivery_grants SET consumed_at=? WHERE handoff_id=?", NOW + 1, id);
const deliver = (id) => exec("UPDATE v3_handoffs SET state='deliverable', payload='hello' WHERE id=?", id);
const state = (id) => row("SELECT state, payload FROM v3_handoffs WHERE id=?", id);

test("relay and schema ceiling defaults are mode-aware, explicit flags win, and typos fail closed", () => {
  assert.equal(SCHEMA_VERSION, 45);
  assert.equal(STABLE_SCHEMA_VERSION, 36);
  assert.equal(policy.LIVE_RELAY_SCHEMA, 39);
  assert.equal(row("PRAGMA user_version").user_version, 45);
  // Local mode (HOSTED !== "1"): relay on by default, ALIGN_V3_RELAY=0 disables, typos fail closed.
  assert.equal(policy.isV3LiveRelayOn({}), true);
  assert.equal(policy.isV3LiveRelayOn({ ALIGN_V3_RELAY: "" }), true);
  assert.equal(policy.isV3LiveRelayOn({ ALIGN_V3_RELAY: "1" }), true);
  assert.equal(policy.isV3LiveRelayOn({ ALIGN_V3_RELAY: "0" }), false);
  assert.equal(policy.isV3LiveRelayOn({ ALIGN_V3_RELAY: "true" }), false);
  assert.equal(policy.isV3LiveRelayOn({ ALIGN_V3_RELAY: "true", ALIGN_TEST_IDP: "1" }), false);
  // Hosted mode (HOSTED === "1"): strictly opt-in ("1" only), typos fail closed.
  assert.equal(policy.isV3LiveRelayOn({ HOSTED: "1" }), false);
  assert.equal(policy.isV3LiveRelayOn({ HOSTED: "1", ALIGN_V3_RELAY: "" }), false);
  assert.equal(policy.isV3LiveRelayOn({ HOSTED: "1", ALIGN_V3_RELAY: "0" }), false);
  assert.equal(policy.isV3LiveRelayOn({ HOSTED: "1", ALIGN_V3_RELAY: "1" }), true);
  assert.equal(policy.isV3LiveRelayOn({ HOSTED: "1", ALIGN_V3_RELAY: "true" }), false);
  // Schema ceiling defaults: SCHEMA_VERSION (45) in local mode, STABLE_SCHEMA_VERSION (36) when hosted.
  assert.equal(defaultSchemaMax({}), SCHEMA_VERSION);
  assert.equal(defaultSchemaMax({ HOSTED: "" }), SCHEMA_VERSION);
  assert.equal(defaultSchemaMax({ HOSTED: "1" }), STABLE_SCHEMA_VERSION);
});

test("a handoff starts waiting, with no bytes", () => {
  for (const s of ["accepted", "deliverable", "claimed", "denied"]) {
    refused(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
      state,sender_authority,recipient_authority,seq,created_at,expires_at) VALUES('ho_bad','ws_one','ann','bo','dev_ann','bad','message','',?,5,?,'once','browser',1,?,?)`,
      /starts as pending_consent/, DIGEST, s, NOW, NOW + 1000);
  }
  refused(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
    state,payload,sender_authority,seq,created_at,expires_at) VALUES('ho_bad','ws_one','ann','bo','dev_ann','bad','message','',?,5,'pending_consent','hello','once',1,?,?)`,
    /starts as pending_consent|CHECK/, DIGEST, NOW, NOW + 1000);
  // A person cannot send to themselves, and no deadline is more than 72 hours out.
  refused(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
    state,sender_authority,seq,created_at,expires_at) VALUES('ho_bad','ws_one','ann','ann','dev_ann','bad','message','',?,5,'pending_consent','once',1,?,?)`, /CHECK/, DIGEST, NOW, NOW + 1000);
  assert.throws(() => handoff({ expires: NOW + HANDOFF_MAX_MS + 1 }), /CHECK/);
  assert.throws(() => handoff({ bytes: 262145 }), /CHECK/);
});

test("no state is skipped", () => {
  const id = handoff();
  refused("UPDATE v3_handoffs SET state='deliverable', payload='hello', recipient_authority='browser' WHERE id=?", /moves only|consumed delivery grant/, id);
  refused("UPDATE v3_handoffs SET state='claimed', claimed_at=1, recipient_authority='browser' WHERE id=?", /moves only/, id);
  // Accepted needs an unused grant for these exact bytes.
  refused("UPDATE v3_handoffs SET state='accepted', recipient_authority='browser' WHERE id=?", /unused delivery grant/, id);
  refused(`INSERT INTO v3_delivery_grants(id,handoff_id,payload_digest,payload_bytes,sender_revision,recipient_revision,issued_at,expires_at)
    VALUES('dg_x',?,?,5,1,1,?,?)`, /exact bytes/, id, "b".repeat(64), NOW, NOW + 3_600_000);
  assert.throws(() => grant(id, { bytes: 6 }), /exact bytes/);
  assert.throws(() => grant(id, { expires: NOW + 7_200_000 }), /exact bytes/);
  refused(`INSERT INTO v3_delivery_grants(id,handoff_id,payload_digest,payload_bytes,sender_revision,recipient_revision,issued_at,expires_at,consumed_at)
    VALUES('dg_x',?,?,5,1,1,?,?,?)`, /issued unused/, id, DIGEST, NOW, NOW + 3_600_000, NOW);
  grant(id);
  assert.throws(() => grant(id), /UNIQUE/);
  // The recipient's authority is recorded with the acceptance.
  refused("UPDATE v3_handoffs SET state='accepted' WHERE id=?", /CHECK/, id);
  assert.equal(accept(id), 1);
  refused("UPDATE v3_handoffs SET state='claimed', claimed_at=1 WHERE id=?", /moves only/, id);
  refused("UPDATE v3_handoffs SET state='pending_consent' WHERE id=?", /moves only/, id);
  // Bytes are stored only against a consumed grant, and only in the deliverable state.
  refused("UPDATE v3_handoffs SET state='deliverable', payload='hello' WHERE id=?", /consumed delivery grant/, id);
  refused("UPDATE v3_handoffs SET payload='hello' WHERE id=?", /CHECK/, id);
  assert.equal(consume(id), 1);
  refused("UPDATE v3_handoffs SET state='deliverable' WHERE id=?", /CHECK/, id);
  refused("UPDATE v3_handoffs SET state='deliverable', payload='hello!' WHERE id=?", /CHECK/, id);
  assert.equal(deliver(id), 1);
  refused("UPDATE v3_handoffs SET state='accepted', payload=NULL WHERE id=?", /moves only|unused delivery grant/, id);
  refused("UPDATE v3_handoffs SET payload=NULL WHERE id=?", /CHECK/, id);
  refused("UPDATE v3_handoffs SET state='claimed', claimed_at=1 WHERE id=?", /CHECK/, id);
  refused("UPDATE v3_handoffs SET state='claimed', payload=NULL WHERE id=?", /claimed with a time/, id);
  assert.equal(exec("UPDATE v3_handoffs SET state='claimed', payload=NULL, claimed_at=? WHERE id=?", NOW + 2, id), 1);
  for (const s of ["pending_consent", "accepted", "deliverable", "denied", "withdrawn", "expired"]) {
    refused("UPDATE v3_handoffs SET state=? WHERE id=?", /v3 relay: |CHECK/, s, id);
  }
  assert.deepEqual({ ...state(id) }, { state: "claimed", payload: null });
});

test("a grant is consumed at most once and never revived", () => {
  const id = handoff();
  const g = grant(id);
  accept(id);
  assert.equal(consume(id), 1);
  refused("UPDATE v3_delivery_grants SET consumed_at=? WHERE id=?", /at most once/, NOW + 5, g);
  refused("UPDATE v3_delivery_grants SET consumed_at=NULL WHERE id=?", /at most once/, g);
  for (const column of ["handoff_id", "payload_digest", "payload_bytes", "sender_revision", "recipient_revision", "issued_at", "expires_at"]) {
    refused(`UPDATE v3_delivery_grants SET ${column}=${column === "handoff_id" ? "'ho_1'" : column === "payload_digest" ? `'${"c".repeat(64)}'` : "7"} WHERE id=?`, /never changes/, g);
  }
  // A void grant cannot be consumed, and cannot be made good again.
  const other = handoff();
  const g2 = grant(other);
  accept(other);
  assert.equal(exec("UPDATE v3_delivery_grants SET voided_at=? WHERE id=?", NOW + 1, g2), 1);
  refused("UPDATE v3_delivery_grants SET consumed_at=? WHERE id=?", /at most once/, NOW + 2, g2);
  refused("UPDATE v3_delivery_grants SET voided_at=NULL WHERE id=?", /at most once/, g2);
  refused("UPDATE v3_handoffs SET state='deliverable', payload='hello' WHERE id=?", /consumed delivery grant/, other);
  // Nor after its deadline.
  const late = handoff({ expires: NOW + 120_000 });
  const g3 = grant(late, { expires: NOW + 120_000 });
  accept(late);
  refused("UPDATE v3_delivery_grants SET consumed_at=? WHERE id=?", /at most once/, NOW + 120_000, g3);
  refused("UPDATE v3_delivery_grants SET consumed_at=? WHERE id=?", /at most once/, NOW - 1, g3);
  // A second grant for a handoff that has already moved on is refused.
  exec("UPDATE v3_handoffs SET state='denied' WHERE id=?", late);
  exec("DELETE FROM v3_delivery_grants WHERE id=?", g3);
  assert.throws(() => grant(late, { expires: NOW + 120_000 }), /waiting handoff/);
});

test("the people, workspace, digest and lineage never change", () => {
  const parent = handoff();
  const id = handoff({ replyTo: parent });
  const changes = { id: "'ho_other'", ws_id: "'ws_two'", sender_id: "'bo'", recipient_id: "'ann'", sender_device_id: "'dev_bo'", correlation_id: "'zz'",
    action: "'change'", summary: "'other'", payload_digest: `'${"d".repeat(64)}'`, payload_bytes: "9", reply_to: "NULL", created_at: "5",
    expires_at: String(NOW + 9_000_000) };
  for (const [column, value] of Object.entries(changes)) refused(`UPDATE v3_handoffs SET ${column}=${value} WHERE id=?`, /never change/, id);
  refused("UPDATE v3_handoffs SET reply_to='ho_1' WHERE id=?", /never change/, parent);
  assert.equal(row("SELECT reply_to FROM v3_handoffs WHERE id=?", id).reply_to, parent);
});

test("a held handoff is neither stored nor delivered, and keeps its deadline", () => {
  const id = handoff();
  // Held means somebody's pause holds it: the sender's, the recipient's, or both. The row cannot say otherwise.
  refused("UPDATE v3_handoffs SET held=1 WHERE id=?", /CHECK/, id);
  refused("UPDATE v3_handoffs SET held_sender=1 WHERE id=?", /CHECK/, id);
  refused("UPDATE v3_handoffs SET held_recipient=1 WHERE id=?", /CHECK/, id);
  refused("UPDATE v3_handoffs SET held=1, held_recipient=2 WHERE id=?", /CHECK/, id);
  assert.equal(exec("UPDATE v3_handoffs SET held=1, held_recipient=1 WHERE id=?", id), 1);
  assert.throws(() => grant(id), /waiting handoff/);
  // A second pause adds its own hold. Lifting one of two leaves the request held.
  assert.equal(exec("UPDATE v3_handoffs SET held_sender=1 WHERE id=?", id), 1);
  refused("UPDATE v3_handoffs SET held=0, held_recipient=0 WHERE id=?", /CHECK/, id);
  assert.equal(exec("UPDATE v3_handoffs SET held_recipient=0, held=held_sender WHERE id=?", id), 1);
  assert.deepEqual({ ...row("SELECT held, held_sender, held_recipient FROM v3_handoffs WHERE id=?", id) }, { held: 1, held_sender: 1, held_recipient: 0 });
  assert.throws(() => grant(id), /waiting handoff/);
  assert.equal(exec("UPDATE v3_handoffs SET held_sender=0, held=held_recipient WHERE id=?", id), 1);
  assert.deepEqual({ ...row("SELECT held, held_sender, held_recipient FROM v3_handoffs WHERE id=?", id) }, { held: 0, held_sender: 0, held_recipient: 0 });
  grant(id); accept(id); consume(id);
  exec("UPDATE v3_handoffs SET held=1, held_sender=1 WHERE id=?", id);
  refused("UPDATE v3_handoffs SET state='deliverable', payload='hello' WHERE id=?", /never for a held handoff/, id);
  exec("UPDATE v3_handoffs SET held=0, held_sender=0 WHERE id=?", id);
  deliver(id);
  exec("UPDATE v3_handoffs SET held=1, held_recipient=1 WHERE id=?", id);
  refused("UPDATE v3_handoffs SET state='claimed', payload=NULL, claimed_at=? WHERE id=?", /never while it is held/, NOW + 3, id);
  refused("UPDATE v3_handoffs SET expires_at=expires_at+1000 WHERE id=?", /never change/, id);
  // Stopping a held handoff is always allowed.
  assert.equal(exec("UPDATE v3_handoffs SET state='denied', payload=NULL WHERE id=?", id), 1);
});

test("no trigger blocks a membership, device, rule or policy change", () => {
  const id = handoff();
  grant(id); accept(id); consume(id); deliver(id);
  exec(`INSERT INTO v3_person_rules(id,ws_id,owner_id,peer_id,direction,actions,draft_branch,source,created_at)
    VALUES('prule_1','ws_one','bo','ann','receive','["message"]',0,'browser',?)`, NOW);
  assert.equal(exec("UPDATE v3_person_rules SET revoked_at=?, revoked_by='bo' WHERE id='prule_1'", NOW), 1);
  assert.equal(exec("UPDATE v3_relay_accounts SET opted_in=0, held=1, revision=revision+1 WHERE ws_id='ws_one' AND user_id='bo'"), 1);
  assert.equal(exec("UPDATE v2_devices SET revoked_at='2001-01-02' WHERE id='dev_ann'"), 1);
  assert.equal(exec("UPDATE v2_members SET role='viewer' WHERE ws_id='ws_one' AND user_id='bo'"), 1);
  assert.equal(exec("DELETE FROM v2_members WHERE ws_id='ws_one' AND user_id='bo'"), 1);
  // The server's own cleanup then ends what was in flight and deletes the bytes.
  closeLiveHandoffsFor(sqlPort(), "ws_one", "bo", "ann", NOW + 10);
  assert.deepEqual({ ...state(id) }, { state: "denied", payload: null });
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", id).voided_at);
  assert.equal(row("SELECT COUNT(*) AS n FROM v3_handoffs WHERE state IN ('pending_consent','accepted','deliverable') AND (sender_id='bo' OR recipient_id='bo')").n, 0);
  exec("INSERT INTO v2_members(ws_id,user_id,role,created_at) VALUES ('ws_one','bo','member','2001-01-01')");
  exec("UPDATE v3_relay_accounts SET opted_in=1, held=0 WHERE ws_id='ws_one' AND user_id='bo'");
});

test("unclaimed bytes are deleted at the deadline, and old rows are cleared", () => {
  const id = handoff({ expires: NOW + 120_000 });
  grant(id, { expires: NOW + 120_000 }); accept(id); consume(id); deliver(id);
  const waiting = handoff({ expires: NOW + 120_000 });
  const counter = row("SELECT n FROM v3_relay_seq WHERE id=1").n;
  assert.equal(expireLiveHandoffs(sqlPort(), NOW + 119_999), 0);
  assert.equal(state(id).payload, "hello");
  assert.equal(expireLiveHandoffs(sqlPort(), NOW + 120_000), 2);
  assert.deepEqual({ ...state(id) }, { state: "expired", payload: null });
  assert.equal(state(waiting).state, "expired");
  assert.ok(row("SELECT seq FROM v3_handoffs WHERE id=?", id).seq > counter, "an expiry is a change both sides hear about");
  const deleted = deleteOldLiveRelayRows(sqlPort(), NOW + 120_000 + 31 * 86_400_000);
  assert.ok(deleted >= 2);
  assert.equal(row("SELECT COUNT(*) AS n FROM v3_handoffs WHERE id IN (?,?)", id, waiting).n, 0);
  assert.equal(row("SELECT COUNT(*) AS n FROM v3_delivery_grants WHERE handoff_id=?", id).n, 0);
});

// ---- the statement and the signature ----

const NAMES = ["Bo (bo@example.test)", "", "  ", "Line\nbreak", "tab\there", "bidi‮evil⁦x", "ctl\u0000\u0007\u009f", "sep  ", "lone\ud800",
  "Zoë 🚀 (zoe@example.test)"];
const ACTION_SETS = [[], ["message"], ["change", "message"], ["change", "message", "review"], ["review", "change"]];

test("the server builds the same statement, byte for byte, as the local agent", () => {
  let compared = 0;
  for (const person of NAMES) for (const workspace of ["One [ws_one]", "", "We‮ird\n[ws_x]"]) for (const direction of ["send", "receive"])
    for (const actions of ACTION_SETS) for (const draftBranch of [false, true]) {
      const input = { person, workspace, direction, actions, draftBranch };
      const ours = server.personRuleStatement(input), theirs = agentStatement.personRuleStatement(input);
      assert.equal(ours.statement, theirs.statement);
      assert.equal(ours.binding, theirs.binding);
      assert.ok(Buffer.from(ours.statement, "utf8").equals(Buffer.from(theirs.statement, "utf8")));
      assert.ok(agentStatement.isSafeStatement(ours.statement));
      compared++;
    }
  assert.equal(compared, NAMES.length * 3 * 2 * ACTION_SETS.length * 2);
  // One fixed vector, so the two cannot drift together unnoticed.
  const fixed = server.personRuleStatement({ person: server.personLabel({ name: "Bo", email: "bo@example.test" }),
    workspace: server.workspaceLabel({ name: "One", id: "ws_one" }), direction: "receive", actions: ["change", "message", "review"], draftBranch: true });
  assert.equal(fixed.statement, "Bo (bo@example.test) may send requests to this Mac from the workspace One [ws_one].\n" +
    "Kinds of request: change, message and review.\nA request for changes may create a draft branch.");
  assert.equal(fixed.binding, '{"actions":["change","message","review"],"draftBranch":true}');
  assert.equal(createHash("sha256").update(fixed.statement, "utf8").digest("hex"), server.sha256Hex(fixed.statement));
  const send = server.personRuleStatement({ person: "Bo (bo@example.test)", workspace: "One [ws_one]", direction: "send", actions: ["message"], draftBranch: false });
  assert.equal(send.statement, "You may send requests to Bo (bo@example.test) in the workspace One [ws_one].\nKinds of request: message.\nA request may not create a draft branch.");
  for (const email of ["bo@example.test", "zoë@example.test", "x\u202ey@example.test"]) {
    assert.equal(server.inviteePerson(email), agentStatement.inviteePerson(email));
    assert.equal(server.inviteeLabel(email), agentStatement.inviteeLabel(email));
  }
  assert.equal(server.inviteePerson("bo@example.test"), "invite:bo@example.test");
  assert.equal(server.inviteeLabel("bo@example.test"), "bo@example.test, by invite link (accepting adds them to the workspace)");
  for (const value of [null, true, 0, -5, "a b", [1, [2, { b: 1, a: [] }]], { z: 1, a: { "é": "x", e: null }, "": [] }]) {
    assert.equal(server.canonicalJson(value), agentCanonical.canonicalJson(value));
  }
  assert.deepEqual(server.orderedActions(["review", "message", "change"]), ["change", "message", "review"]);
  for (const bad of [[], ["message", "message"], ["plan"], ["message", "review", "change", "message"]]) assert.equal(server.orderedActions(bad), null);
});

test("the server and the local agent agree on what a signed decision is for", () => {
  const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
  let compared = 0;
  for (const workspace of ["ws_one", "ws_Zoë", ""]) for (const person of ["u_bo", "user:1", "u\u0000x"]) for (const direction of ["send", "receive"]) {
    const subject = server.personSubject(workspace, person, direction);
    assert.equal(subject, agentStatement.personSubject(workspace, person, direction));
    for (const actions of ACTION_SETS) for (const draftBranch of [false, true]) {
      const { binding } = server.personRuleStatement({ person: "Bo", workspace: "One", direction, actions, draftBranch });
      const what = server.ruleScope("person", subject, binding);
      assert.equal(what, agentStatement.ruleScope("person", subject, binding));
      const items = [null, ...["send", "accept", "release"].map((purpose) => {
        const input = { purpose, id: `ho_${compared}`, action: actions[0] ?? "message", digest: hash(`${compared}`), bytes: compared };
        assert.equal(server.relayItem(input), agentStatement.relayItem(input));
        return server.relayItem(input);
      })];
      for (const item of items) {
        const nonce = hash(`nonce ${compared}`).slice(0, 32);
        const ours = server.challengeIdFor(nonce, hash(what), item === null ? null : hash(item));
        assert.equal(ours, agentStatement.challengeIdFor(nonce, hash(what), agentStatement.itemHash(item)));
        assert.equal(ours, agentStatement.scopeChallengeId(nonce, { what, item }), "the agent's own challenges carry the same id");
        assert.match(ours, /^ch_[a-f0-9]{64}$/);
        compared++;
      }
    }
  }
  assert.equal(compared, 3 * 3 * 2 * ACTION_SETS.length * 2 * 4);
  // Fixed vectors, so the two cannot drift together unnoticed.
  assert.equal(server.personSubject("ws_one", "u_bo", "receive"), "ws_one\u0000u_bo\u0000receive");
  const binding = '{"actions":["change","message","review"],"draftBranch":false}';
  const what = server.ruleScope("person", "ws_one\u0000u_bo\u0000receive", binding);
  assert.equal(what, '{"binding":"{\\"actions\\":[\\"change\\",\\"message\\",\\"review\\"],\\"draftBranch\\":false}","kind":"person","subject":"ws_one\\u0000u_bo\\u0000receive"}');
  const item = server.relayItem({ purpose: "accept", id: "ho_1", action: "message", digest: "a".repeat(64), bytes: 12 });
  assert.equal(item, `{"action":"message","bytes":12,"digest":"${"a".repeat(64)}","id":"ho_1","purpose":"accept"}`);
  assert.equal(server.challengeIdFor("n1", hash(what), null), `ch_${hash(`n1\n${hash(what)}\n`)}`);
  assert.equal(server.challengeIdFor("n1", hash(what), hash(item)), `ch_${hash(`n1\n${hash(what)}\n${hash(item)}`)}`);
  // Every part changes the id: the nonce, the rule, the request and its purpose.
  const ids = new Set([server.challengeIdFor("n1", hash(what), hash(item)), server.challengeIdFor("n2", hash(what), hash(item)),
    server.challengeIdFor("n1", hash(`${what} `), hash(item)), server.challengeIdFor("n1", hash(what), null),
    server.challengeIdFor("n1", hash(what), hash(server.relayItem({ purpose: "release", id: "ho_1", action: "message", digest: "a".repeat(64), bytes: 12 })))]);
  assert.equal(ids.size, 5);
  for (const bad of [["", hash(what), null], ["n1", "abc", null], ["n1", hash(what), "abc"], ["n1", hash(what).toUpperCase(), null]]) {
    assert.throws(() => server.challengeIdFor(...bad), TypeError);
    assert.throws(() => agentStatement.challengeIdFor(...bad), TypeError);
  }
});

test("the server accepts exactly what the registered approval key signed", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64");
  const keyId = server.approvalKeyId(x963);
  assert.equal(keyId, agentHelper.deviceIdFor(x963));
  assert.match(keyId, /^[a-f0-9]{32}$/);
  for (const bad of ["", "AAAA", x963.slice(0, -4), `${x963}=`, Buffer.alloc(65, 4).toString("base64"), 7, null]) assert.equal(server.approvalKeyId(bad), null);

  const { statement, binding } = server.personRuleStatement({ person: "Ann (ann@example.test)", workspace: "One [ws_one]", direction: "receive",
    actions: ["change", "message", "review"], draftBranch: false });
  const subject = server.personSubject("ws_one", "ann", "receive");
  const item = server.relayItem({ purpose: "accept", id: "ho_1", action: "message", digest: "d".repeat(64), bytes: 5 });
  // The id the agent gives a challenge for this rule, about no request and about one.
  const idFor = (about, nonce = "n1") => agentStatement.scopeChallengeId(nonce, { what: agentStatement.ruleScope("person", subject, binding), item: about });
  const signed = (fields = {}, key = privateKey) => {
    const payload = agentCanonical.canonicalJson({ v: 1, kind: "person_rule", challenge_id: idFor(null), nonce: "n1", statement_sha256: server.sha256Hex(statement),
      decision: "always", device_id: keyId, policy_rev: 3, decided_at: NOW, helper_version: "test", ...fields });
    return { payload, signature: sign("sha256", Buffer.from(payload, "utf8"), { key, dsaEncoding: "der" }).toString("base64") };
  };
  const check = (decision, over = {}) => server.checkPersonDecision({ publicKey: x963, keyId, decision, statement, subject, binding, itemSha256: null,
    choice: "always", now: NOW + 1000, ...over });
  const good = signed();
  assert.equal(check(good)?.challenge_id, idFor(null));
  // What the decision is for is part of what was signed: the rule's person, its terms, the one request, and the nonce.
  assert.equal(check(signed({ challenge_id: "ch_1" })), null, "an id that commits to nothing");
  assert.equal(check(good, { subject: server.personSubject("ws_one", "cy", "receive") }), null);
  assert.equal(check(good, { subject: server.personSubject("ws_one", "ann", "send") }), null);
  assert.equal(check(good, { subject: server.personSubject("ws_two", "ann", "receive") }), null);
  assert.equal(check(good, { binding: '{"actions":["change","message","review"],"draftBranch":true}' }), null);
  assert.equal(check(good, { itemSha256: server.sha256Hex(item) }), null, "signed about no request");
  assert.equal(check(good, { itemSha256: "not a hash" }), null);
  assert.equal(check(signed({ nonce: "n2" })), null, "the id was made for another nonce");
  const about = signed({ challenge_id: idFor(item) });
  assert.equal(check(about, { itemSha256: server.sha256Hex(item) })?.challenge_id, idFor(item));
  assert.equal(check(about), null, "signed about one request");
  assert.equal(check(about, { itemSha256: server.sha256Hex(item.replace('"accept"', '"release"')) }), null);
  assert.equal(check(about, { itemSha256: server.sha256Hex(item.replace("ho_1", "ho_2")) }), null);
  // The local agent and the server agree on what verifies.
  assert.deepEqual(server.verifyDecision(x963, good), agentHelper.verifyDecision(x963, good));
  assert.equal(check(good, { choice: "once" }), null);
  assert.equal(check(good, { statement: `${statement} ` }), null);
  assert.equal(check(good, { now: NOW + server.DECISION_MAX_AGE_MS + 1 }), null);
  assert.equal(check(good, { now: NOW - server.DECISION_MAX_AHEAD_MS - 1 }), null);
  assert.equal(check(signed({ kind: "repo_rule" })), null);
  assert.equal(check(signed({ device_id: "0".repeat(32) })), null);
  assert.equal(check({ payload: good.payload.replace('"always"', '"once"'), signature: good.signature }), null);
  assert.equal(check({ payload: ` ${good.payload}`, signature: good.signature }), null);
  assert.equal(check({ payload: good.payload, signature: `${good.signature.slice(0, -4)}AAAA` }), null);
  assert.equal(check({ payload: good.payload }), null);
  assert.equal(check("x"), null);
  const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  assert.equal(check(signed({}, other)), null);
  // Signed bytes that are valid JSON but not the canonical encoding are refused.
  const loose = JSON.stringify(JSON.parse(good.payload), null, 1);
  assert.equal(check({ payload: loose, signature: sign("sha256", Buffer.from(loose, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64") }), null);
});

// ---- regression tests for retention batching, WAL cleanup, softDeleteWorkspace, and offline expiry ----

test("retention loops multiple batches, voids grants on expiry, marks WAL cleanup, and prunes unreferenced revoked rules", () => {
  // Clean slate for relay tables before measuring exact counts.
  exec("DELETE FROM v3_handoffs");
  exec("DELETE FROM v3_person_rules");
  exec("DELETE FROM v2_excerpt_storage_cleanup");
  const total = RELAY_RETENTION_BATCH + 25;
  const ids = [];
  for (let i = 0; i < total; i++) {
    const id = handoff({ expires: NOW + 60_000 });
    ids.push(id);
    if (i === 0) {
      // Accepted handoff with unconsumed grant -> expiry must set voided_at on its grant.
      grant(id, { expires: NOW + 60_000 });
      accept(id);
    } else if (i === 1) {
      // Deliverable handoff with payload -> expiry must null payload and mark WAL cleanup.
      grant(id, { expires: NOW + 60_000 });
      accept(id);
      consume(id);
      deliver(id);
    }
  }
  const expired = expireLiveHandoffs(sqlPort(), NOW + 60_000);
  assert.equal(expired, total, "drains more than one batch in a single sweep");
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", ids[0]).voided_at, "accepted handoff grant voided on expiry");
  assert.deepEqual({ ...state(ids[1]) }, { state: "expired", payload: null });
  assert.ok(row("SELECT generation FROM v2_excerpt_storage_cleanup WHERE id=1"), "WAL cleanup marker written when payload nulled");
  assert.equal(flushExcerptStorage(sqlPort()), true);
  assert.equal(row("SELECT generation FROM v2_excerpt_storage_cleanup WHERE id=1"), undefined, "flushExcerptStorage clears marker");

  // Revoked rule referenced by an existing handoff is kept until the handoff is deleted; an unreferenced old revoked rule is pruned.
  const oldRevoked = NOW - 35 * 86_400_000;
  exec(`INSERT INTO v3_person_rules(id,ws_id,owner_id,peer_id,direction,actions,draft_branch,source,created_at,revoked_at,revoked_by)
    VALUES ('prule_unref','ws_one','ann','bo','send','["message"]',0,'browser',?,?, 'ann'),
           ('prule_ref','ws_one','bo','ann','receive','["message"]',0,'browser',?,?, 'bo')`,
    oldRevoked - 1000, oldRevoked, oldRevoked - 1000, oldRevoked);
  const keptHandoff = handoff({ expires: NOW + 72 * 3_600_000 });
  exec("UPDATE v3_handoffs SET recipient_rule_id='prule_ref' WHERE id=?", keptHandoff);

  const deleted = deleteOldLiveRelayRows(sqlPort(), NOW + 60_000 + 31 * 86_400_000);
  assert.equal(deleted, total, "deletes >1 batch of old handoffs in a single sweep");
  assert.equal(row("SELECT id FROM v3_person_rules WHERE id='prule_unref'"), undefined, "unreferenced old revoked rule pruned");
  assert.ok(row("SELECT id FROM v3_person_rules WHERE id='prule_ref'"), "referenced revoked rule retained while handoff exists");
  exec("DELETE FROM v3_handoffs WHERE id=?", keptHandoff);
  deleteOldLiveRelayRows(sqlPort(), NOW + 60_000 + 31 * 86_400_000);
  assert.equal(row("SELECT id FROM v3_person_rules WHERE id='prule_ref'"), undefined, "pruned once handoff is gone");
});

test("softDeleteWorkspace closes open v3_handoffs, nulls payload, voids grants, and marks WAL cleanup", () => {
  exec("DELETE FROM v2_excerpt_storage_cleanup");
  exec("INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES ('ws_del','Del','ann','2001-01-01')");
  exec("INSERT INTO v2_members(ws_id,user_id,role,created_at) VALUES ('ws_del','ann','owner','2001-01-01'), ('ws_del','bo','member','2001-01-01')");
  const id = "ho_ws_del_1";
  exec(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
    state,sender_authority,seq,created_at,expires_at) VALUES(?, 'ws_del','ann','bo','dev_ann','c_del','message','hi',?,5,'pending_consent','once',9999,?,?)`,
    id, DIGEST, NOW, NOW + 3_600_000);
  grant(id); accept(id); consume(id); deliver(id);
  assert.equal(state(id).payload, "hello");

  assert.equal(softDeleteWorkspace(sqlPort(), "ws_del", "ann", new Date(NOW + 5000).toISOString()), true);
  assert.deepEqual({ ...state(id) }, { state: "withdrawn", payload: null });
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", id).voided_at);
  assert.ok(row("SELECT generation FROM v2_excerpt_storage_cleanup WHERE id=1"));
  assert.equal(flushExcerptStorage(sqlPort()), true);
});

test("expireOptionalSessionData expires due v3_handoffs even when devices are offline", async () => {
  const nowMs = Date.now();
  exec(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
    state,sender_authority,seq,created_at,expires_at) VALUES('ho_opt_exp','ws_one','ann','bo','dev_ann','corr_opt_exp','message','due',?,5,'pending_consent','once',30000,?,?)`,
    DIGEST, nowMs - 120_000, nowMs - 1_000);
  await expireOptionalSessionData();
  assert.equal(row("SELECT state FROM v3_handoffs WHERE id='ho_opt_exp'").state, "expired");
});

// ---- the relay's own logic, called in-process against the same database ----
// Each test has its own workspace and people, so the earlier tests' rows do not matter. Times are real: the relay reads
// the clock itself.

const ALL = ["change", "message", "review"];
const TEXT = "please look at this";
const TEXT_SHA = createHash("sha256").update(TEXT, "utf8").digest("hex");
const TEXT_BYTES = Buffer.byteLength(TEXT);
let teams = 0;
/** A workspace whose people all take requests, each with one paired computer granted it. The first is its owner. */
function team(names) {
  const ws = `ws_team${++teams}`;
  const out = { ws };
  names.forEach((name, i) => {
    const id = `${name}${teams}`, deviceId = `dev_${id}`;
    exec("INSERT INTO ba_user VALUES (?,?,?)", id, name, `${id}@example.test`);
    if (i === 0) exec("INSERT INTO v2_workspaces(id,name,created_by,created_at) VALUES (?,?,?,'2001-01-01')", ws, `Team ${teams}`, id);
    exec("INSERT INTO v2_members(ws_id,user_id,role,created_at) VALUES (?,?,?,'2001-01-01')", ws, id, i === 0 ? "owner" : "member");
    exec("INSERT INTO v2_devices(id,user_id,name,public_key,created_at) VALUES (?,?,?,?,'2001-01-01')", deviceId, id, `${name} laptop`, `key_${id}`);
    exec("INSERT INTO v2_device_grants(device_id,ws_id) VALUES (?,?)", deviceId, ws);
    exec("INSERT INTO v3_relay_accounts(ws_id,user_id,opted_in,held,revision,updated_at) VALUES (?,?,1,0,1,1)", ws, id);
    out[name] = { id, browser: { via: "browser", user: id },
      device: { kind: "device", user: { id, name, email: `${id}@example.test` }, deviceId, deviceName: `${name} laptop`, grants: new Set([ws]) } };
  });
  return out;
}
/** Standing rules both ways: `from` may send to `to`, and `to` takes every kind from `from`. */
async function rules(R, t, from, to, draftBranch = false) {
  await R.createPersonRule(t[from].browser, t.ws, t[to].id, "send", ALL, false);
  return R.createPersonRule(t[to].browser, t.ws, t[from].id, "receive", ALL, draftBranch);
}
const propose = (R, t, from, to, action = "review", expiresAt = Date.now() + 3_600_000) => R.proposeHandoff(t[from].device, {
  workspace: t.ws, correlation: R.newCorrelationId(), recipient: t[to].id, action, expiresAt, digest: TEXT_SHA, bytes: TEXT_BYTES, summary: "look" });
const upload = (R, t, from, h) => R.uploadHandoff(t[from].device, t.ws, h.id, h.grant_id, TEXT_SHA, TEXT_BYTES, TEXT);
const live = (id) => ({ ...row("SELECT state, payload, draft_branch, decided_by FROM v3_handoffs WHERE id=?", id) });

test("removing one rule leaves the requests that did not lean on it", async () => {
  const R = await relay();
  const t = team(["ann", "bo", "cy"]);
  const forBo = await rules(R, t, "bo", "ann");
  const forCy = await R.createPersonRule(t.ann.browser, t.ws, t.cy.id, "receive", ALL, false);
  const h = await propose(R, t, "bo", "ann");
  assert.equal(h.state, "accepted");
  assert.ok(h.grant_id);
  // Ann ends her rule for Cy while Bo's computer has not sent yet. Bo's request never leaned on it.
  await R.revokePersonRule({ user: t.ann.id }, t.ws, forCy.id);
  assert.equal((await upload(R, t, "bo", h)).state, "deliverable");
  // The rule a request did lean on still takes it along.
  const next = await propose(R, t, "bo", "ann");
  assert.equal(next.state, "accepted");
  await R.revokePersonRule({ user: t.ann.id }, t.ws, forBo.id);
  assert.equal(live(next.id).state, "denied");
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", next.id).voided_at);
  await assert.rejects(upload(R, t, "bo", next), { code: "grant_void" });
});

/** A throwaway approval key for one person's computer, registered as their browser would confirm it. */
async function approvalKey(R, t, name) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64");
  const asked = await R.requestApprovalKey(t[name].device, x963);
  await R.confirmApprovalKey(t[name].id, asked.code);
  const keyId = server.approvalKeyId(x963);
  let nonces = 0;
  /** "Allow once" in a window about one request from `peer`, naming that one kind of request. */
  const once = (peer, direction, action, item) => {
    const p = row("SELECT name, email FROM ba_user WHERE id = ?", t[peer].id);
    const w = row("SELECT id, name FROM v2_workspaces WHERE id = ?", t.ws);
    const { statement, binding } = server.personRuleStatement({ person: server.personLabel(p), workspace: server.workspaceLabel(w), direction,
      actions: [action], draftBranch: false });
    const nonce = `n${++nonces}`;
    const payload = agentCanonical.canonicalJson({ v: 1, kind: "person_rule", nonce, statement_sha256: server.sha256Hex(statement), decision: "once",
      challenge_id: server.challengeIdFor(nonce, server.sha256Hex(server.ruleScope("person", server.personSubject(t.ws, t[peer].id, direction), binding)),
        server.sha256Hex(item)),
      device_id: keyId, policy_rev: 1, decided_at: Date.now(), helper_version: "test" });
    return { payload, signature: sign("sha256", Buffer.from(payload, "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64") };
  };
  return { keyId, once };
}

test("a new approval key ends the requests the old key answered once, and only those", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await R.createPersonRule(t.ann.browser, t.ws, t.bo.id, "send", ALL, false);
  const key = await approvalKey(R, t, "bo");
  // Bo has no rule for Ann: he answers each request himself, one on his computer and one in his browser.
  const onDevice = await propose(R, t, "ann", "bo", "message");
  const inBrowser = await propose(R, t, "ann", "bo", "message");
  assert.equal(onDevice.state, "pending_consent");
  const item = server.relayItem({ purpose: "accept", id: onDevice.id, action: "message", digest: TEXT_SHA, bytes: TEXT_BYTES });
  assert.equal((await R.decideHandoff({ via: "device", device: t.bo.device, signed: key.once("ann", "receive", "message", item) }, t.ws, onDevice.id, "accept")).state, "accepted");
  assert.equal((await R.decideHandoff(t.bo.browser, t.ws, inBrowser.id, "accept")).state, "accepted");
  // Bo replaces the key on his computer, for example because he no longer trusts the old one.
  await approvalKey(R, t, "bo");
  assert.deepEqual(live(onDevice.id), { state: "denied", payload: null, draft_branch: 0, decided_by: t.bo.id });
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", onDevice.id).voided_at);
  const grantOf = (id) => row("SELECT id FROM v3_delivery_grants WHERE handoff_id=?", id).id;
  await assert.rejects(upload(R, t, "ann", { id: onDevice.id, grant_id: grantOf(onDevice.id) }), { code: "grant_void" });
  // What he answered in his browser was not the key's, and stands.
  assert.equal((await upload(R, t, "ann", { id: inBrowser.id, grant_id: grantOf(inBrowser.id) })).state, "deliverable");
});

test("the page can tell whether the other person's pause also holds a request", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await R.createPersonRule(t.ann.browser, t.ws, t.bo.id, "send", ALL, false);
  const h = await propose(R, t, "ann", "bo", "message");
  const seenBy = (name) => R.relayInbox(t[name].id, t.ws).requests.find((r) => r.id === h.id);
  await R.setRelayAccount({ user: t.bo.id }, t.ws, { held: true });
  await R.setRelayAccount({ user: t.bo.id }, t.ws, { held: false });
  assert.deepEqual([seenBy("bo").held_by_you, seenBy("bo").held_by_other], [true, false]);
  assert.deepEqual([seenBy("ann").held_by_you, seenBy("ann").held_by_other], [false, true]);
  // Ann's pause holds it too: Bo's release then lifts only his hold, and accepts nothing.
  await R.setRelayAccount({ user: t.ann.id }, t.ws, { held: true });
  assert.deepEqual([seenBy("bo").held_by_you, seenBy("bo").held_by_other], [true, true]);
  const released = await R.decideHandoff(t.bo.browser, t.ws, h.id, "release");
  assert.deepEqual([released.state, released.held, released.held_by_you, released.held_by_other], ["pending_consent", true, false, true]);
});

test("the cap on waiting requests counts every open one, however old", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await R.createPersonRule(t.ann.browser, t.ws, t.bo.id, "send", ALL, false);
  // 32 requests made two days ago, still waiting: their deadlines are a day away.
  const made = Date.now() - 2 * 86_400_000;
  for (let i = 0; i < 32; i++) {
    exec(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
      state,sender_authority,seq,created_at,expires_at) VALUES(?,?,?,?,?,?,'message','',?,5,'pending_consent','once',0,?,?)`,
      `ho_old_${t.ws}_${i}`, t.ws, t.ann.id, t.bo.id, t.ann.device.deviceId, `old${i}`, DIGEST, made, made + HANDOFF_MAX_MS);
  }
  await assert.rejects(propose(R, t, "ann", "bo"), { code: "relay_conflict" });
});

test("turning draft branches off narrows the requests the replaced rule keeps", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await rules(R, t, "ann", "bo", true);
  const h = await propose(R, t, "ann", "bo", "change");
  assert.equal(h.state, "accepted");
  assert.equal(live(h.id).draft_branch, 1);
  // Bo replaces his rule with one that allows no draft branch. The request is still covered, so it is kept.
  await R.createPersonRule(t.bo.browser, t.ws, t.ann.id, "receive", ALL, false);
  assert.deepEqual(live(h.id), { state: "accepted", payload: null, draft_branch: 0, decided_by: t.bo.id });
  await upload(R, t, "ann", h);
  assert.equal((await R.claimHandoff(t.bo.device, t.ws, h.id)).draft_branch, false);
  // Allowing drafts again later does not turn them on for a request accepted without.
  const again = await propose(R, t, "ann", "bo", "change");
  await R.createPersonRule(t.bo.browser, t.ws, t.ann.id, "receive", ALL, true);
  assert.equal(live(again.id).draft_branch, 0);
});

test("the sender replacing their send rule leaves the recipient's draft branch alone", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await rules(R, t, "ann", "bo", true);
  const h = await propose(R, t, "ann", "bo", "change");
  assert.equal(live(h.id).draft_branch, 1);
  // A send rule never allows a draft branch, so replacing one must not take away what Bo's receive rule allowed.
  await R.createPersonRule(t.ann.browser, t.ws, t.bo.id, "send", ["change", "message"], false);
  assert.deepEqual(live(h.id), { state: "accepted", payload: null, draft_branch: 1, decided_by: t.bo.id });
  await upload(R, t, "ann", h);
  assert.equal((await R.claimHandoff(t.bo.device, t.ws, h.id)).draft_branch, true);
});

test("the upload limit fits the largest request however its text is escaped", async () => {
  const { MAX_PAYLOAD_BYTES, MAX_UPLOAD_BODY_BYTES } = await relay();
  assert.ok(Number.isInteger(MAX_UPLOAD_BODY_BYTES));
  // JSON writes most control characters as six bytes each (\u0000). Every byte of a request may be one.
  for (const unit of ["\u0000", "\u001b", "\r", "\"", "é", "🚀"]) {
    const payload = unit.repeat(Math.floor(MAX_PAYLOAD_BYTES / Buffer.byteLength(unit)));
    const body = JSON.stringify({ workspace_id: `ws_${"x".repeat(90)}`, grant_id: "g".repeat(96), digest: "a".repeat(64), bytes: MAX_PAYLOAD_BYTES, payload });
    assert.ok(Buffer.byteLength(body) <= MAX_UPLOAD_BODY_BYTES, `${JSON.stringify(unit)}: ${Buffer.byteLength(body)}`);
  }
});

test("deleting a workspace ends what is in flight there, and a restore revives none of it", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await rules(R, t, "ann", "bo");
  const waiting = await propose(R, t, "ann", "bo");
  const stored = await propose(R, t, "ann", "bo");
  await upload(R, t, "ann", stored);
  assert.equal(live(stored.id).state, "deliverable");
  const at = new Date();
  assert.equal(softDeleteWorkspace(sqlPort(), t.ws, t.ann.id, at.toISOString()), true);
  assert.deepEqual(live(waiting.id), { state: "withdrawn", payload: null, draft_branch: 0, decided_by: t.ann.id });
  assert.deepEqual(live(stored.id), { state: "withdrawn", payload: null, draft_branch: 0, decided_by: t.ann.id });
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", waiting.id).voided_at);
  assert.equal(row("SELECT COUNT(*) AS n FROM v3_person_rules WHERE ws_id=? AND revoked_at IS NULL", t.ws).n, 0);
  assert.deepEqual(db.prepare("SELECT opted_in, revision FROM v3_relay_accounts WHERE ws_id=? ORDER BY user_id").all(t.ws).map((r) => ({ ...r })),
    [{ opted_in: 0, revision: 2 }, { opted_in: 0, revision: 2 }]);
  // The owner restores it. Nothing waiting before the deletion moves again.
  exec("UPDATE v2_workspaces SET deleted_at=NULL WHERE id=?", t.ws);
  await assert.rejects(upload(R, t, "ann", waiting), { code: "grant_void" });
  await assert.rejects(R.claimHandoff(t.bo.device, t.ws, stored.id), { code: "relay_conflict" });
  // An operator's deletion has no actor.
  const u = team(["cy", "dee"]);
  await rules(R, u, "cy", "dee");
  const h = await propose(R, u, "cy", "dee");
  assert.equal(softDeleteWorkspace(sqlPort(), u.ws, null, at.toISOString()), true);
  assert.deepEqual(live(h.id), { state: "withdrawn", payload: null, draft_branch: 0, decided_by: null });
});

test("a former member's relay rows go, and whoever ended them is renamed", async () => {
  const R = await relay();
  const t = team(["ann", "bo", "cy"]);
  await rules(R, t, "ann", "bo");
  await rules(R, t, "bo", "ann");
  const h = await propose(R, t, "ann", "bo");
  const finished = await propose(R, t, "bo", "ann");
  await upload(R, t, "bo", finished);
  await R.claimHandoff(t.ann.device, t.ws, finished.id);
  // Cy, an owner, makes Bo a Viewer: Bo's request and rules end, in Cy's name.
  closeLiveHandoffsFor(sqlPort(), t.ws, t.bo.id, t.cy.id, Date.now());
  assert.equal(live(h.id).decided_by, t.cy.id);
  // Cy then deletes their account. Every workspace whose relay rows name Cy is found, and Cy is renamed there.
  assert.ok(workspacesNaming(sqlPort(), t.cy.id).includes(t.ws));
  exec("DELETE FROM v2_members WHERE ws_id=? AND user_id=?", t.ws, t.cy.id);
  const cy = pseudonymise(sqlPort(), t.ws, t.cy.id, new Date().toISOString(), "test-secret");
  assert.equal(live(h.id).decided_by, cy);
  assert.equal(row("SELECT COUNT(*) AS n FROM v3_person_rules WHERE ws_id=? AND revoked_by=?", t.ws, t.cy.id).n, 0);
  assert.ok(row("SELECT COUNT(*) AS n FROM v3_person_rules WHERE ws_id=? AND revoked_by=?", t.ws, cy).n > 0);
  // Bo leaves, and 30 days later becomes a former member: no relay row in the workspace names Bo any more.
  exec("DELETE FROM v2_members WHERE ws_id=? AND user_id=?", t.ws, t.bo.id);
  pseudonymise(sqlPort(), t.ws, t.bo.id, new Date().toISOString(), "test-secret");
  const naming = (user) => ({
    rules: row("SELECT COUNT(*) AS n FROM v3_person_rules WHERE ws_id=? AND (owner_id=? OR peer_id=? OR revoked_by=?)", t.ws, user, user, user).n,
    accounts: row("SELECT COUNT(*) AS n FROM v3_relay_accounts WHERE ws_id=? AND user_id=?", t.ws, user).n,
    requests: row("SELECT COUNT(*) AS n FROM v3_handoffs WHERE ws_id=? AND (sender_id=? OR recipient_id=? OR decided_by=?)", t.ws, user, user, user).n,
  });
  assert.deepEqual(naming(t.bo.id), { rules: 0, accounts: 0, requests: 0 });
  assert.equal(workspacesNaming(sqlPort(), t.bo.id).includes(t.ws), false);
  // Ann is still there, with her own settings.
  assert.equal(naming(t.ann.id).accounts, 1);
});

test("the daily job clears every overdue request and old record, not one batch", async () => {
  const t = team(["ann", "bo"]);
  const start = NOW + 10 * 86_400_000, due = start + 120_000;
  for (let i = 0; i < 300; i++) {
    exec(`INSERT INTO v3_handoffs(id,ws_id,sender_id,recipient_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,
      state,sender_authority,seq,created_at,expires_at) VALUES(?,?,?,?,?,?,'message','',?,5,'pending_consent','once',0,?,?)`,
      `ho_many_${i}`, t.ws, t.ann.id, t.bo.id, t.ann.device.deviceId, `many${i}`, DIGEST, start, due);
  }
  const transaction = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try { const out = fn(); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  const open = () => row("SELECT COUNT(*) AS n FROM v3_handoffs WHERE ws_id=? AND state='pending_consent'", t.ws).n;
  const kept = () => row("SELECT COUNT(*) AS n FROM v3_handoffs WHERE ws_id=?", t.ws).n;
  const options = { secret: "test-secret", env: {} };
  // A dry run counts what a real run would do, and changes nothing.
  assert.ok((await runRetention(sqlPort(), transaction, new Date(due), { ...options, dryRun: true })).handoffs_expired >= 300);
  assert.equal(open(), 300);
  assert.ok((await runRetention(sqlPort(), transaction, new Date(due), options)).handoffs_expired >= 300);
  assert.equal(open(), 0);
  assert.ok((await runRetention(sqlPort(), transaction, new Date(due + 31 * 86_400_000), options)).handoffs_deleted >= 300);
  assert.equal(kept(), 0);
});

test("bytes nobody takes are deleted at their deadline, without waiting for a poll or the daily job", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  await rules(R, t, "ann", "bo");
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    const h = await propose(R, t, "ann", "bo", "message", Date.now() + 61_000);
    await upload(R, t, "ann", h);
    assert.equal(live(h.id).payload, TEXT);
    mock.timers.tick(60_999);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(live(h.id).payload, TEXT);
    mock.timers.tick(1);
    for (let i = 0; i < 5 && live(h.id).state !== "expired"; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(live(h.id), { state: "expired", payload: null, draft_branch: 0, decided_by: t.bo.id });
  } finally {
    mock.timers.reset();
  }
});

// ---- multi-algorithm verification and strict non-conflation (Pillar C / Wave 3 Lane 3B) ----

function makeEd25519Key() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.from(jwk.x, "base64url");
  const encoded = `ed25519:${raw.toString("base64")}`;
  return { encoded, privateKey, raw };
}

test("multi-algorithm approval keys: server and local agent agree on P-256 and Ed25519 and reject ed25519 claiming touch-id", () => {
  const ed = makeEd25519Key();
  assert.equal(ed.encoded.length, 52);
  const edKeyId = server.approvalKeyId(ed.encoded);
  assert.match(edKeyId, /^[a-f0-9]{32}$/);
  assert.equal(edKeyId, agentHelper.deviceIdFor(ed.encoded));
  assert.equal(server.approvalKeyAlg(ed.encoded), "ed25519");
  assert.equal(agentHelper.keyAlgFor(ed.encoded), "ed25519");
  assert.equal(server.isAssuranceCompatible("ed25519", "software-key"), true);
  assert.equal(server.isAssuranceCompatible("ed25519", "passkey"), true);
  assert.equal(server.isAssuranceCompatible("ed25519", "touch-id"), false);
  assert.equal(agentHelper.isAssuranceCompatible("ed25519", "touch-id"), false);
  assert.equal(server.isAssuranceCompatible("ecdsa-p256", "touch-id"), true);

  // Malformed ed25519 keys are rejected identically on both sides.
  for (const bad of ["ed25519:", `ed25519:${Buffer.alloc(31).toString("base64")}`, `ed25519:${Buffer.alloc(33).toString("base64")}`,
    `ed25519:${ed.raw.toString("base64url")}`, `${ed.encoded} `]) {
    assert.equal(server.approvalKeyId(bad), null, bad);
    assert.throws(() => agentHelper.deviceIdFor(bad), TypeError, bad);
  }

  const { statement, binding } = server.personRuleStatement({
    person: "Ann (ann@example.test)", workspace: "One [ws_one]", direction: "receive",
    actions: ["change", "message", "review"], draftBranch: false,
  });
  const subject = server.personSubject("ws_one", "ann", "receive");
  const challengeId = agentStatement.scopeChallengeId("n_ed", { what: agentStatement.ruleScope("person", subject, binding), item: null });

  const signEd = (fields = {}) => {
    const payload = agentCanonical.canonicalJson({
      v: 2, assurance: "software-key", kind: "person_rule", challenge_id: challengeId, nonce: "n_ed",
      statement_sha256: server.sha256Hex(statement), decision: "always", device_id: edKeyId, policy_rev: 1,
      decided_at: NOW, helper_version: "tty-software-1.0.0", ...fields,
    });
    return { payload, signature: sign(null, Buffer.from(payload, "utf8"), ed.privateKey).toString("base64") };
  };

  // Valid v2 software-key decision verifies identically on server and local agent.
  const goodSoftware = signEd();
  const serverParsed = server.verifyDecision(ed.encoded, goodSoftware, { expectedKeyAlg: "ed25519", expectedAssurance: "software-key" });
  const localParsed = agentHelper.verifyDecision(ed.encoded, goodSoftware, { expectedKeyAlg: "ed25519", expectedAssurance: "software-key" });
  assert.ok(serverParsed);
  assert.deepEqual(serverParsed, localParsed);
  assert.equal(serverParsed.v, 2);
  assert.equal(serverParsed.assurance, "software-key");
  assert.ok(server.checkPersonDecision({
    publicKey: ed.encoded, keyId: edKeyId, keyAlg: "ed25519", assurance: "software-key",
    decision: goodSoftware, statement, subject, binding, itemSha256: null, choice: "always", now: NOW + 1000,
  }));

  // Valid v2 passkey decision with Ed25519 verifies only when passkey is expected.
  const goodPasskey = signEd({ assurance: "passkey", helper_version: "passkey-webauthn-1.0.0" });
  assert.ok(server.verifyDecision(ed.encoded, goodPasskey, { expectedKeyAlg: "ed25519", expectedAssurance: "passkey" }));
  assert.deepEqual(
    server.verifyDecision(ed.encoded, goodPasskey, { expectedKeyAlg: "ed25519", expectedAssurance: "passkey" }),
    agentHelper.verifyDecision(ed.encoded, goodPasskey, { expectedKeyAlg: "ed25519", expectedAssurance: "passkey" }),
  );
  assert.equal(server.verifyDecision(ed.encoded, goodPasskey, { expectedAssurance: "software-key" }), null);

  // Strict non-conflation: an Ed25519 key claiming touch-id MUST be rejected both locally and on the server.
  const forgedTouchId = signEd({ assurance: "touch-id" });
  assert.equal(server.verifyDecision(ed.encoded, forgedTouchId), null, "server rejects ed25519 claiming touch-id");
  assert.equal(agentHelper.verifyDecision(ed.encoded, forgedTouchId), null, "agent rejects ed25519 claiming touch-id");
  assert.equal(server.verifyDecision(ed.encoded, goodSoftware, { expectedAssurance: "touch-id" }), null);
  assert.equal(agentHelper.verifyDecision(ed.encoded, goodSoftware, { expectedAssurance: "touch-id" }), null);

  // Ed25519 signing a legacy v1 payload is rejected on both sides.
  const v1Payload = agentCanonical.canonicalJson({
    v: 1, kind: "person_rule", challenge_id: challengeId, nonce: "n_ed",
    statement_sha256: server.sha256Hex(statement), decision: "always", device_id: edKeyId, policy_rev: 1,
    decided_at: NOW, helper_version: "tty-software-1.0.0",
  });
  const v1Ed = { payload: v1Payload, signature: sign(null, Buffer.from(v1Payload, "utf8"), ed.privateKey).toString("base64") };
  assert.equal(server.verifyDecision(ed.encoded, v1Ed), null, "server rejects v1 payload signed by ed25519");
  assert.equal(agentHelper.verifyDecision(ed.encoded, v1Ed), null, "agent rejects v1 payload signed by ed25519");

  // P-256 v2 passkey verifies when passkey is expected, and rejects legacy v1 when passkey is expected.
  const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const p256Jwk = p256.publicKey.export({ format: "jwk" });
  const x963 = Buffer.concat([Buffer.from([4]), Buffer.from(p256Jwk.x, "base64url"), Buffer.from(p256Jwk.y, "base64url")]).toString("base64");
  const p256Id = server.approvalKeyId(x963);
  const p256V2Payload = agentCanonical.canonicalJson({
    v: 2, assurance: "passkey", kind: "person_rule", challenge_id: challengeId, nonce: "n_ed",
    statement_sha256: server.sha256Hex(statement), decision: "always", device_id: p256Id, policy_rev: 1,
    decided_at: NOW, helper_version: "passkey-webauthn-1.0.0",
  });
  const p256V2Sig = { payload: p256V2Payload, signature: sign("sha256", Buffer.from(p256V2Payload, "utf8"), { key: p256.privateKey, dsaEncoding: "der" }).toString("base64") };
  assert.deepEqual(
    server.verifyDecision(x963, p256V2Sig, { expectedKeyAlg: "ecdsa-p256", expectedAssurance: "passkey" }),
    agentHelper.verifyDecision(x963, p256V2Sig, { expectedKeyAlg: "ecdsa-p256", expectedAssurance: "passkey" }),
  );
  assert.equal(server.verifyDecision(x963, p256V2Sig, { expectedAssurance: "touch-id" }), null);

  const p256V1Payload = agentCanonical.canonicalJson({
    v: 1, kind: "person_rule", challenge_id: challengeId, nonce: "n_ed",
    statement_sha256: server.sha256Hex(statement), decision: "always", device_id: p256Id, policy_rev: 1,
    decided_at: NOW, helper_version: "1.1.0",
  });
  const p256V1Sig = { payload: p256V1Payload, signature: sign("sha256", Buffer.from(p256V1Payload, "utf8"), { key: p256.privateKey, dsaEncoding: "der" }).toString("base64") };
  assert.ok(server.verifyDecision(x963, p256V1Sig, { expectedAssurance: "touch-id" }));
  assert.equal(server.verifyDecision(x963, p256V1Sig, { expectedAssurance: "passkey" }), null);
});

test("relay registration persists key_alg and assurance, rejects ed25519 claiming touch-id, and records approval_assurance on decisions", async () => {
  const R = await relay();
  const t = team(["ann", "bo"]);
  const ed = makeEd25519Key();
  const edKeyId = server.approvalKeyId(ed.encoded);

  // Registration rejects ed25519 claiming touch-id or mismatched key_alg.
  await assert.rejects(() => R.requestApprovalKey(t.bo.device, ed.encoded, { assurance: "touch-id" }), { code: "bad_request" });
  await assert.rejects(() => R.requestApprovalKey(t.bo.device, ed.encoded, { keyAlg: "ecdsa-p256" }), { code: "bad_request" });

  // Registering an Ed25519 software key persists key_alg='ed25519' and assurance='software-key'.
  const asked = await R.requestApprovalKey(t.bo.device, ed.encoded, { keyAlg: "ed25519", assurance: "software-key" });
  assert.equal(asked.registered, false);
  assert.equal(asked.key_id, edKeyId);
  assert.equal(asked.key_alg, "ed25519");
  assert.equal(asked.assurance, "software-key");
  const lookup = R.lookupApprovalKeyRequest(t.bo.id, asked.code);
  assert.equal(lookup.key_alg, "ed25519");
  assert.equal(lookup.assurance, "software-key");
  const confirmed = await R.confirmApprovalKey(t.bo.id, asked.code);
  assert.equal(confirmed.registered, true);
  assert.equal(confirmed.key_alg, "ed25519");
  assert.equal(confirmed.assurance, "software-key");
  const keyRow = row("SELECT key_alg, assurance FROM v3_approval_keys WHERE device_id = ?", t.bo.device.deviceId);
  assert.deepEqual({ ...keyRow }, { key_alg: "ed25519", assurance: "software-key" });

  // Re-requesting the same already-registered Ed25519 key reports registered with key_alg and assurance.
  const already = await R.requestApprovalKey(t.bo.device, ed.encoded, { keyAlg: "ed25519", assurance: "software-key" });
  assert.deepEqual(already, { registered: true, key_id: edKeyId, key_alg: "ed25519", assurance: "software-key" });

  // Bo accepts a handoff from Ann using his registered Ed25519 software key.
  await R.createPersonRule(t.ann.browser, t.ws, t.bo.id, "send", ALL, false);
  const h = await propose(R, t, "ann", "bo", "message");
  assert.equal(h.state, "pending_consent");
  const annUser = row("SELECT name, email FROM ba_user WHERE id = ?", t.ann.id);
  const wsRow = row("SELECT id, name FROM v2_workspaces WHERE id = ?", t.ws);
  const { statement, binding } = server.personRuleStatement({
    person: server.personLabel(annUser), workspace: server.workspaceLabel(wsRow),
    direction: "receive", actions: ["message"], draftBranch: false,
  });
  const item = server.relayItem({ purpose: "accept", id: h.id, action: "message", digest: TEXT_SHA, bytes: TEXT_BYTES });
  const signOnce = (assurance, nonce) => {
    const payload = agentCanonical.canonicalJson({
      v: 2, assurance, kind: "person_rule", nonce, statement_sha256: server.sha256Hex(statement), decision: "once",
      challenge_id: server.challengeIdFor(nonce, server.sha256Hex(server.ruleScope("person", server.personSubject(t.ws, t.ann.id, "receive"), binding)),
        server.sha256Hex(item)),
      device_id: edKeyId, policy_rev: 1, decided_at: Date.now(), helper_version: "tty-software-1.0.0",
    });
    return { payload, signature: sign(null, Buffer.from(payload, "utf8"), ed.privateKey).toString("base64") };
  };

  // Forged touch-id or passkey claim by the registered software-key device is rejected.
  await assert.rejects(
    () => R.decideHandoff({ via: "device", device: t.bo.device, signed: signOnce("touch-id", "n_forge_1") }, t.ws, h.id, "accept"),
    { code: "decision_invalid" },
  );
  await assert.rejects(
    () => R.decideHandoff({ via: "device", device: t.bo.device, signed: signOnce("passkey", "n_forge_2") }, t.ws, h.id, "accept"),
    { code: "decision_invalid" },
  );

  // Honest software-key decision succeeds and records approval_assurance = 'software-key' on v3_relay_decisions.
  const accepted = await R.decideHandoff({ via: "device", device: t.bo.device, signed: signOnce("software-key", "n_ok_1") }, t.ws, h.id, "accept");
  assert.equal(accepted.state, "accepted");
  const decRow = row("SELECT approval_assurance FROM v3_relay_decisions WHERE key_id = ? AND used_for = ?", edKeyId, `accept:${h.id}`);
  assert.equal(decRow.approval_assurance, "software-key");
});

test("the person who made a link can take it back, and hears when it was declined", async () => {
  const R = await relay();
  const { createJiti } = await import(createRequire(import.meta.url).resolve("jiti"));
  const L = await createJiti(import.meta.url, { alias: { "@/": new URL("../", import.meta.url).pathname } })
    .import(new URL("../lib/v2/relay/handoff-invites.ts", import.meta.url).pathname);
  const t = team(["ann", "bo"]);
  const person = (name) => {
    const user = { id: `${name}_${t.ws}`, name, email: `${name}-${t.ws}@example.test` };
    exec("INSERT INTO ba_user VALUES (?,?,?)", user.id, user.name, user.email);
    return user;
  };
  const cy = person("cy"), bo = { id: t.bo.id, name: "bo", email: `${t.bo.id}@example.test` };
  /** A link Ann made and approved, as createHandoffInvite stores it. */
  let made = 0;
  const link = (email, left = 3_600_000) => {
    const n = `${t.ws}_${++made}`, now = Date.now(), token = randomBytes(32).toString("base64url");
    exec("INSERT INTO v2_invites(id,ws_id,token_hash,email,role,created_by,created_at,expires_at) VALUES (?,?,?,?,'member',?,?,?)",
      `inv_${n}`, t.ws, createHash("sha256").update(token).digest("hex"), email, t.ann.id, new Date(now).toISOString(), new Date(now + left).toISOString());
    exec(`INSERT INTO v3_handoff_invites(id,invite_id,ws_id,sender_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,expires_at,created_at)
      VALUES (?,?,?,?,?,?,'message','look',?,?,?,?)`, `hi_${n}`, `inv_${n}`, t.ws, t.ann.id, t.ann.device.deviceId, `corr_${n}`, TEXT_SHA, TEXT_BYTES, now + left, now - 60_000);
    exec("INSERT INTO v3_relay_decisions(key_id,challenge_id,user_id,used_for,used_at,approval_assurance) VALUES (?,?,?,?,?,'touch-id')",
      "k".repeat(32), `ch_${n}`, t.ann.id, `invite:hi_${n}`, now);
    return { id: `hi_${n}`, token, correlation: `corr_${n}` };
  };
  const mine = { user: t.ann.id }, onComputer = { user: t.ann.id, device: t.ann.device };
  const first = link(cy.email), second = link(cy.email), forBo = link(bo.email), gone = link(cy.email, -1000);
  const listed = L.listHandoffInvites(onComputer, t.ws);
  assert.deepEqual(listed.map((l) => l.id).sort(), [first.id, second.id, forBo.id].sort(), "one past its deadline is not listed");
  assert.deepEqual({ ...listed.find((l) => l.id === first.id), created_at: 0, expires_at: 0 },
    { id: first.id, correlation_id: first.correlation, email: cy.email, action: "message", summary: "look", bytes: TEXT_BYTES, created_at: 0, expires_at: 0 });
  assert.deepEqual(R.relayInbox(t.ann.id, t.ws).links, listed, "the sender's inbox page lists the same links");
  assert.deepEqual([L.listHandoffInvites({ user: t.bo.id }, t.ws), R.relayInbox(t.bo.id, t.ws).links], [[], []], "they are the sender's only");

  // Only the person who made a link takes it back, from their computer or a browser. Nobody can open it after that.
  await assert.rejects(L.withdrawHandoffInvite({ user: t.bo.id }, t.ws, first.id), { status: 404 });
  assert.deepEqual(await L.withdrawHandoffInvite(onComputer, t.ws, first.id), { id: first.id, state: "withdrawn" });
  assert.throws(() => L.previewHandoffInvite(first.token), { status: 404 });
  await assert.rejects(L.respondHandoffInvite(first.token, cy, true, { decision: "accept" }), { status: 404 });
  await assert.rejects(L.withdrawHandoffInvite(mine, t.ws, first.id), { status: 404 });
  assert.equal(row("SELECT COUNT(*) AS n FROM v2_audit WHERE action = 'handoff_invite.withdrawn' AND ws_id = ? AND actor_id = ?", t.ws, t.ann.id).n, 1);

  // A decline reaches the sender's computer with its next poll. Nobody joins and no text is stored.
  assert.deepEqual(await L.respondHandoffInvite(second.token, cy, true, { decision: "decline" }), { decision: "decline", state: "declined" });
  const heard = R.changedHandoffs(t.ann.device, 0).requests.find((r) => r.correlation_id === second.correlation);
  assert.deepEqual([heard.state, heard.role, heard.person.email], ["denied", "sender", cy.email]);
  assert.deepEqual({ ...row("SELECT summary, payload FROM v3_handoffs WHERE correlation_id = ?", second.correlation) }, { summary: "", payload: null },
    "the summary of a link can be its whole text, so it goes too");
  assert.equal(row("SELECT COUNT(*) AS n FROM v2_members WHERE ws_id = ? AND user_id = ?", t.ws, cy.id).n, 0);
  assert.throws(() => L.previewHandoffInvite(second.token), { status: 404 });

  // Accepted: it is a request by now. It is taken back while its text has not been delivered, and not after.
  const taken = await L.respondHandoffInvite(forBo.token, bo, true, { decision: "accept" });
  assert.equal((await L.withdrawHandoffInvite(mine, t.ws, forBo.id)).state, "withdrawn");
  assert.equal(live(taken.handoff_id).state, "withdrawn");
  assert.ok(row("SELECT voided_at FROM v3_delivery_grants WHERE handoff_id=?", taken.handoff_id).voided_at);
  const late = link(bo.email);
  const arrived = await L.respondHandoffInvite(late.token, bo, true, { decision: "accept" });
  await upload(R, t, "ann", { id: arrived.handoff_id, grant_id: arrived.grant_id });
  await R.claimHandoff(t.bo.device, t.ws, arrived.handoff_id);
  await assert.rejects(L.withdrawHandoffInvite(mine, t.ws, late.id), { code: "relay_conflict" });
  assert.ok(gone.id);
});

test("an email code makes an account for an outsider only on an invite that can be accepted", async () => {
  const { createJiti } = await import(createRequire(import.meta.url).resolve("jiti"));
  const jiti = createJiti(import.meta.url, { alias: { "@/": new URL("../", import.meta.url).pathname } });
  const { mayCreateByEmailCode } = await jiti.import(new URL("../lib/v2/auth.ts", import.meta.url).pathname);
  const { checkMemberCap } = await jiti.import(new URL("../lib/v2/creation.ts", import.meta.url).pathname);
  const before = { HOSTED: process.env.HOSTED, ALIGN_CREATION: process.env.ALIGN_CREATION, ALIGN_MAX_MEMBERS: process.env.ALIGN_MAX_MEMBERS };
  process.env.HOSTED = "1";
  process.env.ALIGN_CREATION = "codes";
  const [now, later] = [Date.now(), Date.now() + 3_600_000];
  const invite = (id, by, email) => {
    exec("INSERT INTO v2_invites(id,ws_id,token_hash,email,role,created_by,created_at,expires_at) VALUES (?,'ws_one',?,?,'member',?,?,?)",
      `inv_${id}`, `hash_${id}`, email, by, new Date(now).toISOString(), new Date(later).toISOString());
  };
  const handoffInvite = (id, by, email) => {
    invite(id, by, email);
    exec(`INSERT INTO v3_handoff_invites(id,invite_id,ws_id,sender_id,sender_device_id,correlation_id,action,summary,payload_digest,payload_bytes,expires_at,created_at)
      VALUES (?,?,'ws_one',?,'dev',?,'review','look',?,5,?,?)`, `hi_${id}`, `inv_${id}`, by, `corr_${id}`, DIGEST, later, now);
    exec("INSERT INTO v3_relay_decisions(key_id,challenge_id,user_id,used_for,used_at,approval_assurance) VALUES (?,?,?,?,?,'touch-id')",
      "k".repeat(32), `ch_${id}`, by, `invite:hi_${id}`, now);
  };
  const setting = (on) => exec("UPDATE v2_workspaces SET members_may_send_handoff_invites = ? WHERE id = 'ws_one'", on);
  try {
    assert.equal(row("SELECT members_may_send_handoff_invites AS x FROM v2_workspaces WHERE id = 'ws_one'").x, 0);
    assert.equal(mayCreateByEmailCode("nobody@example.test"), false);
    invite("plain", "ann", "plain@example.test");
    assert.equal(mayCreateByEmailCode("plain@example.test"), true);
    handoffInvite("owner", "ann", "fromowner@example.test");
    assert.equal(mayCreateByEmailCode("fromowner@example.test"), true);

    // Two members and two waiting invites: a member's invite takes a place only while it can be accepted.
    process.env.ALIGN_MAX_MEMBERS = "5";
    handoffInvite("member", "bo", "frommember@example.test");
    assert.equal(mayCreateByEmailCode("frommember@example.test"), false);
    assert.doesNotThrow(() => checkMemberCap("ws_one", true));
    setting(1);
    assert.throws(() => checkMemberCap("ws_one", true), /limit of 5 members/);
    assert.equal(mayCreateByEmailCode("frommember@example.test"), true);
    // Before migration 40 the setting is not read: owners only.
    db.exec("PRAGMA user_version = 39");
    assert.equal(mayCreateByEmailCode("frommember@example.test"), false);
    assert.equal(mayCreateByEmailCode("fromowner@example.test"), true);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    exec("DELETE FROM v3_relay_decisions WHERE used_for = 'invite:hi_member'");
    assert.equal(mayCreateByEmailCode("frommember@example.test"), false);
    // An owner's own invite to the same address is enough.
    invite("also", "ann", "frommember@example.test");
    assert.equal(mayCreateByEmailCode("frommember@example.test"), true);
  } finally {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    setting(0);
    db.exec("DELETE FROM v2_invites WHERE ws_id = 'ws_one'; DELETE FROM v3_relay_decisions WHERE used_for LIKE 'invite:%'");
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// RELAY-05 evidence only: temporary SQLite, fixed synthetic data, no Next import or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDisposableRelay } from "../lib/v2/v3-relay-disposable.mts";

const setup = (t) => {
  const fixture = createDisposableRelay();
  t.after(fixture.cleanup);
  return fixture;
};
const query = (c, sql, ...args) => c.db.prepare(sql).get(...args);
const run = (c, sql, ...args) => c.db.prepare(sql).run(...args);
const request = (c, id) => query(c, "SELECT * FROM request WHERE id=?",id);
const grant = (c, id) => query(c, "SELECT * FROM grant_record WHERE id=?",id);
const stage = (c, id, overrides) => c.stage(id,{ workstream:id, attempt:1, parent:null, deadline:30, ...overrides });
const author = (c, id, now = 1) => c.author(id,{ request:id, decision:`author-${id}`, approved:true },now);
function prepare(c,id,phase = "queued") {
  stage(c,id); author(c,id);
  if (phase === "awaiting_receipt") return;
  c.receipt(id,`receipt-${id}`,2);
  c.grant(id,`grant-${id}`,3,20);
  if (phase === "queued") c.redeem(id,`grant-${id}`,4);
}
function confirmation(c,id,at,overrides) {
  const r = request(c,id);
  return { id:`decision-${id}-${at}-${r.generation}`, request:id, target:r.target, epoch:r.target_epoch,
    owner:r.owner, workspace:r.workspace, deadline:r.deadline, generation:r.generation,
    stage:r.stage, policy:r.policy, consent:r.consent, at, ...overrides };
}
const integrity = (db) => {
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
};

test("pre-author and Cancel leave no relay row or even a size, digest or pre-author notification", (t) => {
  const { primary: c, connect } = setup(t);
  const observer = connect();
  const baseline = c.db.prepare("SELECT total_changes() AS n").get().n;
  stage(c,"origin-local");
  assert.equal(observer.status("origin-local"),undefined);
  assert.throws(() => c.author("origin-local",{ request:"origin-local", decision:"cancel", approved:false },1),/no bound author/);
  assert.throws(() => c.author("origin-local",{ request:"other", decision:"yes", approved:true },1),/no bound author/);
  assert.throws(() => c.receipt("origin-local","receipt",1),/not live/);
  assert.equal(c.db.prepare("SELECT total_changes() AS n").get().n,baseline);
  for (const table of ["request","reconfirmed","grant_record"]) assert.equal(query(observer,`SELECT count(*) n FROM ${table}`).n,0);
  author(c,"origin-local");
  assert.deepEqual(observer.status("origin-local"),{ stage:"awaiting_receipt", held:false, deadline:30 });
  assert.throws(() => c.receipt("origin-local","author-origin-local",2),/invalid receipt/);
  assert.throws(() => c.grant("origin-local","no-receipt",2,20),/not awaiting a grant/);
  integrity(c.db);
});

test("SQLite relations scope devices, sessions, owners, workspaces and attempt lineage; bindings do not move", (t) => {
  const { primary: c } = setup(t);
  prepare(c,"root","awaiting_receipt");
  const r = request(c,"root");
  const insert = (id,workstream,attempt,parent,target) => run(c,`INSERT INTO request
    (id,workspace,owner,workstream,origin,origin_epoch,target,target_epoch,attempt,parent,digest,bytes,policy,consent,author,deadline)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,id,r.workspace,r.owner,workstream,r.origin,r.origin_epoch,
    target,r.target_epoch,attempt,parent,r.digest,r.bytes,r.policy,r.consent,`author-${id}`,r.deadline);
  for (const target of ["foreign","other-owners-target"]) assert.throws(() => insert("wrong-target","new",1,null,target),/FOREIGN KEY/);
  assert.throws(() => insert("wrong-workstream","other",2,"root","target"),/FOREIGN KEY/);
  assert.throws(() => insert("missing-round","root",3,"root","target"),/FOREIGN KEY/);
  assert.throws(() => run(c,"INSERT INTO session VALUES ('fixture-workspace','fixture-owner','other-device','not-mine',1,1)"),/FOREIGN KEY/);
  stage(c,"followup",{ workstream:"root",attempt:2,parent:"root" }); author(c,"followup");
  assert.throws(() => run(c,"UPDATE request SET deadline=31 WHERE id='followup'"),/immutable request/);
  assert.throws(() => run(c,"UPDATE session SET epoch=3 WHERE id='target' AND epoch=1"),/immutable session/);
  assert.throws(() => run(c,"UPDATE request SET stage='claimed' WHERE id='root'"),/illegal relay stage/);
  integrity(c.db);
});

test("enqueue and consume are one SQLite statement with digest, length, expiry and immutable grant checks", (t) => {
  const { primary: c } = setup(t);
  prepare(c,"one","awaiting_payload");
  assert.throws(() => c.grant("one","duplicate",4,20),/UNIQUE/);
  assert.throws(() => run(c,"UPDATE grant_record SET policy=8 WHERE id='grant-one'"),/immutable grant/);
  assert.throws(() => run(c,"UPDATE grant_record SET consumed_at=4 WHERE id='grant-one'"),/consumption requires/);
  assert.throws(() => c.redeem("one","unknown-grant",4),/matching fresh grant/);
  const forged = (data) => run(c,"UPDATE request SET stage='queued',payload=?,enqueue_grant='grant-one',enqueued_at=4 WHERE id='one'",data);
  assert.throws(() => forged(Buffer.from("x")),/CHECK constraint/);
  assert.throws(() => forged(Buffer.alloc(request(c,"one").bytes)),/CHECK constraint/);
  assert.throws(() => c.redeem("one","grant-one",20),/CHECK constraint/);
  assert.equal(grant(c,"grant-one").consumed_at,null);
  assert.equal(request(c,"one").payload,null);
  // Observe rollback when the queue statement's trigger already consumed the grant, but the transaction fails afterwards.
  c.db.exec(`CREATE TEMP TRIGGER fail_enqueue AFTER UPDATE OF consumed_at ON grant_record
    WHEN NEW.id='grant-one' BEGIN SELECT RAISE(ABORT,'fixture enqueue failure'); END;`);
  assert.throws(() => c.redeem("one","grant-one",4),/fixture enqueue failure/);
  assert.equal(grant(c,"grant-one").consumed_at,null);
  assert.equal(request(c,"one").stage,"awaiting_payload");
  c.db.exec("DROP TRIGGER fail_enqueue");
  c.redeem("one","grant-one",5);
  assert.equal(grant(c,"grant-one").consumed_at,5);
  assert.equal(request(c,"one").stage,"queued");
  assert.throws(() => run(c,"UPDATE grant_record SET consumed_at=NULL WHERE id='grant-one'"),/consumption requires/);
  assert.throws(() => c.redeem("one","grant-one",6),/not awaiting payload/);
  integrity(c.db);
});

test("Pause holds each unclaimed phase at its original deadline and Resume enables only new work", (t) => {
  const { primary: c, connect } = setup(t);
  const observer = connect();
  for (const phase of ["awaiting_receipt","awaiting_payload","queued"]) prepare(c,phase,phase);
  prepare(c,"delivered");
  assert.deepEqual(c.claimFixture("delivered","target",1,5),{ stage:"claimed" });
  c.pause(6);
  for (const phase of ["awaiting_receipt","awaiting_payload","queued"]) {
    assert.deepEqual(observer.status(phase),{ stage:phase, held:true, deadline:30 });
  }
  assert.deepEqual(observer.status("delivered"),{ stage:"claimed", held:false, deadline:30 });
  assert.equal(grant(c,"grant-awaiting_payload").voided,1);
  stage(observer,"new");
  assert.throws(() => author(observer,"new",7),/not eligible/);
  assert.throws(() => observer.receipt("awaiting_receipt","receipt",7),/hold or Pause/);
  assert.throws(() => observer.redeem("awaiting_payload","grant-awaiting_payload",7),/hold or Pause/);
  assert.throws(() => observer.claimFixture("queued","target",1,7),/hold or Pause/);
  c.resume(8); author(observer,"new",9);
  assert.equal(c.status("new").held,false);
  assert.equal(c.status("queued").held,true);
  assert.throws(() => observer.claimFixture("queued","target",1,9),/hold or Pause/);
  assert.equal(observer.withdraw("queued",9),true);
  assert.equal(request(c,"queued").payload,null);
  integrity(c.db);
});

test("only the exact current generation, stage, deadline, target and authority can lift one hold", (t) => {
  const { primary: c } = setup(t);
  prepare(c,"held"); prepare(c,"other","awaiting_payload");
  c.pause(5); c.resume(6);
  const old = confirmation(c,"held",9);
  c.pause(7); c.resume(8);
  assert.throws(() => c.reconfirm(old,9),/exact current hold/);
  const fresh = confirmation(c,"held",9);
  for (const bad of [{ stage:"awaiting_payload" },{ epoch:2 },{ target:"origin" },{ deadline:31 },{ policy:2 },{ consent:2 }]) {
    assert.throws(() => c.reconfirm({ ...fresh,...bad },9),/exact current hold/);
  }
  c.reconfirm(fresh,9);
  assert.deepEqual(c.status("held"),{ stage:"awaiting_payload", held:false, deadline:30 });
  assert.deepEqual(c.status("other"),{ stage:"awaiting_payload", held:true, deadline:30 });
  assert.equal(request(c,"held").payload,null);
  assert.throws(() => c.reconfirm(fresh,9),/hold or Pause/);
  assert.throws(() => c.redeem("held","grant-held",10),/matching fresh grant/);
  assert.throws(() => c.claimFixture("held","target",1,10),/not a claimable target/);
  c.grant("held","next-grant",10,20); c.redeem("held","next-grant",11);
  assert.throws(() => c.claimFixture("held","target",2,12),/not a claimable target/);
  assert.deepEqual(c.claimFixture("held","target",1,12),{ stage:"claimed" });
  assert.throws(() => c.reconfirm(fresh,12),/not live/);
  integrity(c.db);
});

test("withdrawal and expiry defeat reconfirmation; policy, consent, ceilings and device state can change", (t) => {
  const { primary: c, connect } = setup(t);
  const observer = connect();
  for (const id of ["withdrawn","expired","stale"]) prepare(c,id);
  c.pause(5); c.resume(6);
  const prior = confirmation(c,"withdrawn",7);
  assert.equal(observer.withdraw("withdrawn",7),true);
  assert.throws(() => c.reconfirm(prior,7),/not live/);
  stage(c,"policy"); author(c,"policy",7); c.receipt("policy","receipt-policy",8);
  c.grant("policy","grant-policy",9,20);
  // Ordinary policy, consent and device writes can commit even with grants and holds outstanding.
  const stale = confirmation(c,"stale",10);
  run(observer,"UPDATE scope SET policy=2 WHERE workspace='fixture-workspace' AND owner='fixture-owner'");
  assert.throws(() => c.reconfirm(stale,10),/policy, consent or ceiling/);
  assert.throws(() => c.redeem("policy","grant-policy",10),/policy, consent or ceiling/);
  stage(c,"new-policy"); author(c,"new-policy",10); c.receipt("new-policy","receipt-new-policy",11);
  c.grant("new-policy","grant-new-policy",12,20); c.redeem("new-policy","grant-new-policy",13);
  run(observer,"UPDATE scope SET consent=2 WHERE workspace='fixture-workspace' AND owner='fixture-owner'");
  assert.throws(() => c.claimFixture("new-policy","target",1,14),/policy, consent or ceiling/);
  stage(c,"new-consent"); author(c,"new-consent",14); c.receipt("new-consent","receipt-new-consent",15);
  c.grant("new-consent","grant-new-consent",16,20); c.redeem("new-consent","grant-new-consent",17);
  run(observer,"UPDATE device SET active=0 WHERE id='target-device' AND workspace='fixture-workspace'");
  assert.throws(() => c.claimFixture("new-consent","target",1,18),/stale session/);
  run(observer,"UPDATE scope SET ceiling=1 WHERE workspace='fixture-workspace' AND owner='fixture-owner'");
  assert.throws(() => c.claimFixture("new-consent","target",1,18),/policy, consent or ceiling/);
  assert.throws(() => c.reconfirm(confirmation(c,"expired",30),30),/not live/);
  observer.expire(30);
  assert.equal(request(c,"expired").payload,null);
  assert.equal(c.status("expired").stage,"expired");
  integrity(c.db);
});

test("two SQLite connections serialize redeem, revoke, claim and withdrawal", (t) => {
  const { primary: a, connect } = setup(t);
  const b = connect();
  for (const phase of ["revoked","consumed","contention"]) prepare(a,phase,"awaiting_payload");
  assert.equal(b.revoke("revoked","grant-revoked",4),true);
  assert.throws(() => a.redeem("revoked","grant-revoked",4),/matching fresh grant/);
  assert.equal(grant(a,"grant-revoked").consumed_at,null);
  a.redeem("consumed","grant-consumed",4);
  assert.equal(b.revoke("consumed","grant-consumed",4),false);
  assert.throws(() => b.redeem("consumed","grant-consumed",4),/not awaiting payload/);
  a.db.exec("BEGIN IMMEDIATE");
  try { assert.throws(() => b.redeem("contention","grant-contention",4),/database is locked/); }
  finally { a.db.exec("ROLLBACK"); }
  b.redeem("contention","grant-contention",4);
  assert.equal(b.withdraw("contention",5),true);
  assert.throws(() => a.claimFixture("contention","target",1,5),/not live/);
  assert.deepEqual(a.claimFixture("consumed","target",1,5),{ stage:"claimed" });
  assert.equal(b.withdraw("consumed",5),false);
  assert.equal(request(a,"consumed").payload,null);
  integrity(a.db);
});

test("WAL-aware backup is inspection-only; scoped deletion cleans later active data", async (t) => {
  const { primary: c, inspectSnapshot } = setup(t);
  prepare(c,"historical");
  const snapshot = await inspectSnapshot();
  integrity(snapshot);
  c.withdraw("historical",6);
  prepare(c,"later");
  assert.equal(snapshot.prepare("SELECT stage FROM request WHERE id='historical'").get().stage,"queued");
  assert.equal(snapshot.prepare("SELECT stage FROM request WHERE id='later'").get(),undefined);
  assert.throws(() => snapshot.exec("DELETE FROM request"),/readonly/);
  run(c,"DELETE FROM device WHERE (workspace,owner,id)=('fixture-workspace','fixture-owner','target-device')");
  for (const table of ["request","grant_record","reconfirmed"]) assert.equal(query(c,`SELECT count(*) n FROM ${table}`).n,0);
  assert.ok(query(c,"SELECT 1 FROM device WHERE workspace='other-workspace' AND id='target-device'"));
  integrity(c.db);
});

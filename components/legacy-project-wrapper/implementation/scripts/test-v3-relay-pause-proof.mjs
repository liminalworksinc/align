// A disposable model of the proposed contract, not a test of live/shared Pause.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import { test } from "node:test";
import { createProof, fixtureBytes, reopenProof } from "./fixtures/relay-pause-proof.mjs";

const memory = (t) => {
  const f = createProof();
  t.after(() => f.db.close());
  return f;
};
const queued = (f, id, rule = null, expiry = 100) => {
  f.submit(id, 1, { goal:rule ? "review-goal" : null, expiry });
  const g = f.accept(id, 2, { receipt:!rule, rule });
  f.redeem(id,g,3);
  return g;
};
const independent = { senderCurrent:true, receiptCurrent:true };
const decisionFor = (f, id, at, challengeId = `confirm-${id}`) => {
  const r = f.row(id);
  return {
    mode:"fixture_only", verified:true, challengeId, decision:"approve",
    actor:{ personId:"a", deviceId:"origin", workspaceId:r.ws },
    policy:{ workspaceId:r.ws, revision:f.one("SELECT revision FROM workspace WHERE id=?",r.ws).revision, policyDigest:f.policyDigest(r.ws) },
    consentSequence:f.approval(id)?.sequence ?? 0, issuedAtMs:at, decidedAtMs:at+1, expiresAtMs:at+10,
    scope:{ action:"resume_held_receipt", requestId:id, targetSessionId:r.session, targetEpochId:String(r.epoch),
      holdRevision:r.hold, originalExpiresAtMs:r.expiry },
  };
};
const stage = (f,id,expected) => assert.equal(f.row(id).stage,expected);
const integrity = (f) => {
  assert.equal(f.one("PRAGMA integrity_check").integrity_check, "ok");
  assert.deepEqual(f.all("PRAGMA foreign_key_check"),[]);
};

test("relational scope binds origin, recipient device, session, epoch and preceding task round", (t) => {
  const f = memory(t);
  f.submit("base",1);
  const base = f.row("base");
  const add = (overrides) => {
    const { id,ws,sender,origin,recipient,receiver,session,epoch,task,round,parent,digest,bytes } = { ...base, id:"next", task:"next", ...overrides };
    return f.run(`INSERT INTO request(id,ws,sender,origin,recipient,receiver,session,epoch,task,round,parent,kind,purpose,digest,bytes,retention,expiry,stage)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'note','review',?,?,3,100,'pending')`,id,ws,sender,origin,recipient,receiver,session,epoch,task,round,parent,digest,bytes);
  };
  for (const binding of [{ origin:"inbox" }, { recipient:"c" }, { receiver:"other" }, { session:"other-target" }, { epoch:3 },
    { ws:"blue",task:"base",round:2,parent:"base" }, { task:"base",round:3,parent:"base" }, { round:2,parent:"base" }]) {
    assert.throws(() => add(binding), /FOREIGN KEY/);
  }
  assert.throws(() => add({ parent:"base" }), /CHECK/);
  assert.equal(add({ task:"base",round:2,parent:"base" }).changes,1);
  assert.throws(() => f.run("UPDATE request SET epoch=2 WHERE id='base'"), /immutable/);
  integrity(f);
});

test("exact approval lineage is immutable and redemption atomically consumes once", (t) => {
  const f = memory(t);
  f.submit("r",1);
  f.submit("other",1);
  const g = f.accept("r",2);
  const a = f.approval("r");
  // Seed a standalone synthetic approval to test exact foreign keys without hitting a duplicate grant first.
  f.run(`INSERT INTO approval SELECT ws,'other',sequence,revision,digest,bytes,sender,recipient,receiver,session,epoch,kind,purpose,author,receipt,rule
    FROM approval WHERE request='r'`);
  for (const [sequence,revision,digest,bytes] of [[2,1,a.digest,a.bytes],[1,2,a.digest,a.bytes],
    [1,1,"0".repeat(64),a.bytes],[1,1,a.digest,a.bytes+1]]) {
    assert.throws(() => f.run(`INSERT INTO grant_record(id,request,sequence,revision,digest,bytes,issued,expiry)
      VALUES ('wrong','other',?,?,?,?,2,9)`,sequence,revision,digest,bytes), /FOREIGN KEY/);
  }
  assert.equal(f.grant("other"),undefined);
  assert.throws(() => f.run("UPDATE grant_record SET revision=2 WHERE id=?",g), /immutable/);
  assert.throws(() => f.run("UPDATE request SET stage='delivered' WHERE id='r'"), /illegal transition/);
  assert.throws(() => f.run("UPDATE approval SET author=0 WHERE request='r'"), /immutable/);
  assert.throws(() => f.run("UPDATE request SET stage='queued',payload=? WHERE id='r'",fixtureBytes()), /queue needs consumed grant/);
  f.accept("other",2);
  assert.throws(() => f.redeem("other",g,3), /grant unavailable/);
  assert.throws(() => f.redeem("r",g,3,Buffer.from('{"fixture":"HELLO"}')), /not exact/);
  assert.equal(f.grant("r").consumed,null);
  // Force the enqueue write to fail after consumption, then observe the rollback.
  f.db.exec(`CREATE TEMP TRIGGER fixture_enqueue_fault BEFORE UPDATE OF stage ON request WHEN NEW.stage='queued'
    BEGIN SELECT RAISE(ABORT,'fixture enqueue fault'); END;`);
  assert.throws(() => f.redeem("r",g,3), /fixture enqueue fault/);
  assert.equal(f.grant("r").consumed,null);
  stage(f,"r","accepted_awaiting_payload");
  assert.equal(f.row("r").payload,null);
  f.db.exec("DROP TRIGGER fixture_enqueue_fault");
  f.redeem("r",g,4);
  assert.throws(() => f.run("UPDATE request SET payload=? WHERE id='r'",Buffer.from('{"fixture":"HELLO"}')), /CHECK/);
  assert.throws(() => f.redeem("r",g,5), /ineligible/);
  assert.throws(() => f.run("UPDATE grant_record SET consumed=NULL WHERE id=?",g), /monotonic/);
  assert.deepEqual(f.claim("r",6),fixtureBytes());
  stage(f,"r","delivered");
  assert.equal(f.row("r").payload,null);
  integrity(f);
});

test("Pause holds all unclaimed phases, preserves deadlines and scope, and permits withdrawal", (t) => {
  const f = memory(t);
  f.submit("pending",1,{expiry:30});
  f.submit("accepted",1,{expiry:40});
  const g = f.accept("accepted",2);
  queued(f,"queued",null,50);
  queued(f,"claimed"); f.claim("claimed",4);
  f.submit("other-workspace",1,{ws:"blue"});
  const revision = f.setPause("red","a",true,5);
  const observed = f.pauseState("red","a",{localPaused:true});
  assert.deepEqual(observed.shared,{status:"paused",revision});
  assert.deepEqual(observed.held.map(x => [x.requestId,x.phase,x.originalExpiresAtMs,x.holdRevision]),[
    ["accepted","accepted_awaiting_payload",40,revision],["pending","pending",30,revision],["queued","queued",50,revision],
  ]);
  assert.deepEqual(f.pauseState("red","a",{localPaused:true,responseKnown:false}),
    {mode:"fixture_only",workspaceId:"red",personId:"a",localPaused:true,shared:{status:"unknown"},held:[]});
  assert.equal(f.setPause("red","a",true,6),revision);
  assert.throws(() => f.submit("blocked",7), /held/);
  assert.throws(() => f.accept("pending",7), /held/);
  assert.throws(() => f.redeem("accepted",g,7), /held/);
  assert.throws(() => f.claim("queued",7), /held/);
  const heldReceipt = f.receipt("queued",7);
  assert.equal(heldReceipt.status,"held");
  assert.deepEqual(Object.keys(heldReceipt).sort(), ["accounting","actor","destinationLabel","mode","observedAtMs","originLabel",
    "provider","receiptId","receiptRuleId","route","status"]);
  assert.equal(f.grant("accepted").consumed,null);
  assert.equal(f.row("other-workspace").hold,null);
  assert.equal(f.row("claimed").hold,null);
  assert.equal(f.withdraw("claimed",8),false);
  assert.ok(f.withdraw("queued",8));
  assert.equal(f.row("queued").payload,null);
  assert.equal(f.grant("queued").voided,8);
  f.expire(30);
  stage(f,"pending","expired");
  assert.equal(f.row("pending").expiry,30);
  integrity(f);
});

test("Resume opens new work only; one held item needs fresh confirmation and a new grant", (t) => {
  const f = memory(t);
  const stale = queued(f,"held");
  f.submit("also-held",1,{expiry:15});
  f.setPause("red","b",true,5);
  f.setPause("red","a",true,6);
  f.setPause("red","b",false,7);
  assert.throws(() => f.submit("still-paused",7), /held/);
  const beforeResume = decisionFor(f,"held",7);
  assert.throws(() => f.reconfirm("held",8,beforeResume,independent), /ineligible/);
  f.setPause("red","a",false,8);
  assert.throws(() => f.reconfirm("held",8,beforeResume,independent), /bad fresh decision/);
  f.submit("new",8);
  assert.throws(() => f.claim("held",8), /held/);
  const fresh = decisionFor(f,"held",8);
  for (const bad of [{ verified:false },{ decision:"cancel" },{ issuedAtMs:4 },{ expiresAtMs:9 },
    { actor:{ ...fresh.actor, workspaceId:"blue" } },{ policy:{...fresh.policy,revision:2} },
    { policy:{...fresh.policy,policyDigest:"changed"} },{ consentSequence:0 },
    { scope:{...fresh.scope,requestId:"new"} },{ scope:{...fresh.scope,holdRevision:0} },
    { scope:{...fresh.scope,originalExpiresAtMs:101} },{ scope:{...fresh.scope,targetEpochId:"2"} }]) {
    assert.throws(() => f.reconfirm("held",9,{...fresh,...bad},independent), /bad fresh decision/);
  }
  assert.throws(() => f.reconfirm("held",9,fresh,{...independent,senderCurrent:false}), /missing current authority/);
  assert.throws(() => f.reconfirm("held",9,fresh,{...independent,receiptCurrent:false}), /missing current authority/);
  f.reconfirm("held",9,fresh,independent);
  assert.throws(() => f.reconfirm("held",9,fresh,independent), /ineligible/);
  stage(f,"held","pending");
  assert.equal(f.row("held").expiry,100);
  assert.equal(f.row("held").payload,null);
  assert.equal(f.grant("held").voided,9);
  const next = f.accept("held",10);
  assert.notEqual(next,stale);
  assert.throws(() => f.redeem("held",stale,11), /grant unavailable/);
  f.redeem("held",next,11);
  assert.deepEqual(f.claim("held",12),fixtureBytes());
  assert.ok(f.row("also-held").hold);
  assert.throws(() => f.reconfirm("also-held",15,decisionFor(f,"also-held",14),independent), /ineligible/);
  f.expire(15);
  stage(f,"also-held","expired");
});

test("Goal rules are separately created receipt authority only, with exact scope and ceilings", (t) => {
  const f = memory(t);
  for (const bad of [{actor:"a"},{maxBytes:33},{maxRetention:8}]) assert.throws(() => f.createRule(bad),/ineligible/);
  f.createRule({maxBytes:20,maxRetention:4});
  assert.throws(() => f.submit("no-author",1,{goal:"review-goal",author:false}),/no author/);
  assert.equal(f.row("no-author"),undefined);
  for (const [i,bad] of [ {goal:null},{goal:"other-goal"},{ws:"blue",goal:"review-goal"},
    {goal:"review-goal",retention:5},{goal:"review-goal",bytes:21},{goal:"review-goal",kind:"plan"},
    {goal:"review-goal",purpose:"other-purpose"} ].entries()) {
    const id = `scope-${i}`;
    f.submit(id,1,bad);
    assert.throws(() => f.accept(id,2,{receipt:false,rule:"rule"}),/missing authority/);
    assert.equal(f.grant(id),undefined);
  }
  f.submit("matches",1,{goal:"review-goal"});
  assert.throws(() => f.accept("matches",2,{author:false,receipt:false,rule:"rule"}),/missing authority/);
  assert.throws(() => f.accept("matches",2,{author:true,receipt:true,rule:"rule"}),/missing authority/);
  assert.throws(() => f.accept("matches",90,{receipt:false,rule:"rule"}),/missing authority/);
  const accepted = f.accept("matches",2,{receipt:false,rule:"rule"});
  assert.equal(f.approval("matches").receipt,0);
  f.redeem("matches",accepted,3);
  f.changeGoal("red","review-goal",4,{person:"b",enabled:false});
  assert.throws(() => f.claim("matches",4),/ineligible/);
  stage(f,"matches","invalidated");
  assert.equal(f.row("matches").payload,null);
  assert.equal(f.grant("matches").voided,4);
  f.changeGoal("red","review-goal",5,{person:"b",enabled:true});
  assert.throws(() => f.claim("matches",5),/ineligible/);
  f.submit("fallback",5,{goal:"review-goal"});
  assert.throws(() => f.accept("fallback",6,{receipt:false,rule:"rule"}),/missing authority/);
  f.accept("fallback",6);
  assert.equal(f.approval("fallback").rule,null);
  f.changeGoal("red","review-goal",7,{enabled:false});
  assert.throws(() => f.redeem("fallback","fallback/1",7),/ineligible/);
  f.changeGoal("red","review-goal",8,{enabled:true});
  assert.throws(() => f.redeem("fallback","fallback/1",8),/ineligible/);
  integrity(f);
});

test("changed owner policy commits with old grants present, invalidating held and queued work", (t) => {
  const f = memory(t);
  f.createRule();
  queued(f,"held","rule");
  f.setPause("red","a",true,4);
  f.setPause("red","a",false,5);
  const obsolete = decisionFor(f,"held",5);
  f.changePolicy("red",7,16);
  assert.equal(f.one("SELECT revision FROM workspace WHERE id='red'").revision,2);
  stage(f,"held","invalidated");
  assert.throws(() => f.reconfirm("held",8,obsolete,independent),/ineligible/);
  assert.equal(f.row("held").payload,null);
  assert.equal(f.grant("held").consumed,3);
  assert.equal(f.grant("held").voided,7);
  assert.throws(() => f.createRule({id:"over"}),/ineligible/);
  assert.throws(() => f.submit("over",8,{bytes:17}),/ineligible/);
  integrity(f);
});

test("two SQLite writers: first committed action determines Pause, Withdraw, revoke and claim", (t) => {
  const folder = mkdtempSync(join(tmpdir(),"align-relay-proof-"));
  const path = join(folder,"relay.sqlite");
  const a = createProof(path); const b = reopenProof(path);
  t.after(() => { b.db.close(); a.db.close(); rmSync(folder,{recursive:true,force:true}); });
  a.submit("one-use",1); const oneUse = a.accept("one-use",2);
  a.db.exec("BEGIN IMMEDIATE");
  assert.throws(() => b.redeem("one-use",oneUse,3),/locked/);
  a.db.exec("ROLLBACK");
  b.redeem("one-use",oneUse,4);
  assert.throws(() => a.redeem("one-use",oneUse,5),/ineligible/);

  queued(a,"withdraw-first"); queued(a,"claim-first");
  assert.ok(b.withdraw("withdraw-first",6));
  assert.throws(() => a.claim("withdraw-first",6),/ineligible/);
  assert.deepEqual(b.claim("claim-first",6),fixtureBytes());
  assert.equal(a.withdraw("claim-first",6),false);
  assert.throws(() => a.claim("claim-first",7),/ineligible/);
  assert.equal(a.grant("claim-first").voided,null);

  a.createRule(); queued(a,"claimed-before-revoke","rule"); queued(a,"revoked-before-claim","rule");
  a.submit("revoked-before-redeem",3,{goal:"review-goal"});
  const revokeFirst = a.accept("revoked-before-redeem",4,{receipt:false,rule:"rule"});
  assert.deepEqual(a.claim("claimed-before-revoke",7),fixtureBytes());
  b.revokeRule("rule",7);
  assert.throws(() => a.claim("revoked-before-claim",7),/ineligible/);
  assert.throws(() => a.redeem("revoked-before-redeem",revokeFirst,7),/ineligible/);
  stage(a,"claimed-before-revoke","delivered");
  stage(a,"revoked-before-claim","invalidated");
  assert.equal(a.row("revoked-before-claim").payload,null);
  assert.equal(a.grant("revoked-before-redeem").consumed,null);

  queued(a,"pause-first"); queued(a,"claim-before-pause");
  assert.deepEqual(a.claim("claim-before-pause",8),fixtureBytes());
  b.setPause("red","b",true,8);
  assert.throws(() => a.claim("pause-first",8),/held/);
  assert.throws(() => a.submit("pause-before-submit",8),/held/);
  stage(b,"claim-before-pause","delivered");
  integrity(a);
});

test("cold copy restores the snapshot rather than merging writes or recalling delivered bytes", async (t) => {
  const folder = mkdtempSync(join(tmpdir(),"align-relay-proof-"));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  const live = createProof(join(folder,"relay.sqlite"));
  try {
    live.submit("baseline",1);
    const image = join(folder,"snapshot.sqlite");
    await backup(live.db,image);
    queued(live,"after-snapshot",null,20);
    live.expire(20);
    stage(live,"after-snapshot","expired");
    assert.equal(live.row("after-snapshot").payload,null);
    assert.equal(live.grant("after-snapshot").voided,20);
    const restored = reopenProof(image);
    try {
      stage(restored,"baseline","pending");
      assert.equal(restored.row("after-snapshot"),undefined);
      assert.equal(restored.grant("after-snapshot"),undefined);
      integrity(restored);
    } finally { restored.db.close(); }
  } finally { live.db.close(); }
});

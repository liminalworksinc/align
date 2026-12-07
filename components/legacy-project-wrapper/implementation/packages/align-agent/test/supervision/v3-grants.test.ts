import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { consumeGrant, issueGrant, loadOrCreateIssuerKey, v3Atomic, voidAllGrants, voidGrantsForConversation,
  voidGrantsForRule } from "../../src/supervision/v3/grants.ts";
import type { IssuerKeys } from "../../src/supervision/v3/grants.ts";
import { bumpPolicyRev, openV3Store, policyRev, v3Tx } from "../../src/supervision/v3/store.ts";
import type { V3Db } from "../../src/supervision/v3/store.ts";
import type { Grant, GrantClaim } from "../../src/supervision/v3/types.ts";

const now = 1_700_000_000_000;
const ttl = 60_000;
const body = Buffer.from("the exact request body");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const state = (db: V3Db, id: string) =>
  (db.prepare("SELECT state FROM v3_grants WHERE id = ?").get(id) as { state: string } | undefined)?.state;

function setup(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "v3-"));
  const db = openV3Store(home);
  const keys = loadOrCreateIssuerKey(home);
  t.after(() => {
    try { db.close(); } catch { /* A test may have closed it. */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const claim = (over: Partial<GrantClaim> = {}): GrantClaim => ({
    kind: "dispatch", audience: "api.openai.com/v1/responses", ruleId: "r_rule-1", conversationId: "c_conv-1", turn: 1, step: 0,
    policyRev: policyRev(db), exact: { sha256: digest(body), byteLength: body.length }, account: "synthetic test key", model: "synthetic-model",
    ...over,
  });
  const issue = (over: Partial<GrantClaim> = {}, issuer: IssuerKeys = keys): { grant: Grant; claim: GrantClaim } => {
    const c = claim(over);
    const grant = issueGrant(db, issuer, c, ttl, now);
    assert.ok(grant, "grant issued");
    return { grant, claim: c };
  };
  return { home, db, keys, claim, issue };
}

test("a grant is issued as a positional signed statement and consumed once for the exact bytes", t => {
  const { db, keys, issue } = setup(t);
  const { grant, claim } = issue();
  assert.match(grant.id, /^g_[a-f0-9]{32}$/);
  assert.equal(grant.expiresAt, now + ttl);
  assert.deepEqual(JSON.parse(grant.statement), ["align-v3-grant-2", "dispatch", grant.id, now, now + ttl,
    "api.openai.com/v1/responses", "r_rule-1", "c_conv-1", 1, 0, 1, digest(body), body.length, "synthetic test key", "synthetic-model"]);
  assert.match(grant.signature, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(state(db, grant.id), "issued");

  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + 5), "ok");
  const row = db.prepare("SELECT state, consumed_at, rule_id, conversation_id FROM v3_grants WHERE id = ?").get(grant.id);
  assert.deepEqual({ ...row }, { state: "consumed", consumed_at: now + 5, rule_id: "r_rule-1", conversation_id: "c_conv-1" });
});

test("one changed byte gives mismatch and voids the grant, so a later correct attempt is invalid", t => {
  const { db, keys, issue } = setup(t);
  const { grant, claim } = issue();
  const changed = Buffer.from(body);
  changed[3] ^= 1;
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, changed, now + 1), "mismatch");
  assert.equal(state(db, grant.id), "voided");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + 2), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, changed, now + 2), "invalid");

  const second = issue();
  const longer = Buffer.concat([body, Buffer.from("x")]);
  assert.equal(consumeGrant(db, keys.publicKey, second.grant, second.claim, longer, now + 1), "mismatch");
  assert.equal(state(db, second.grant.id), "voided");
});

test("a replay gives used and leaves the grant consumed", t => {
  const { db, keys, issue } = setup(t);
  const { grant, claim } = issue();
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + 1), "ok");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + 2), "used");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, Buffer.from("other bytes"), now + 3), "used");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + ttl + 1), "used");
  assert.equal(state(db, grant.id), "consumed");
});

test("a grant is good until the instant before expiry and never before it was issued", t => {
  const { db, keys, issue } = setup(t);
  const last = issue();
  assert.equal(consumeGrant(db, keys.publicKey, last.grant, last.claim, body, now + ttl - 1), "ok");

  const late = issue();
  assert.equal(consumeGrant(db, keys.publicKey, late.grant, late.claim, body, now + ttl), "expired");
  assert.equal(consumeGrant(db, keys.publicKey, late.grant, late.claim, body, now + ttl + 60_000), "expired");
  assert.equal(state(db, late.grant.id), "issued");

  const early = issue();
  assert.equal(consumeGrant(db, keys.publicKey, early.grant, early.claim, body, now - 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, early.grant, early.claim, body, Number.NaN), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, early.grant, early.claim, body, now), "ok");
});

test("a bumped policy revision invalidates outstanding grants and refuses stale claims", t => {
  const { db, keys, claim, issue } = setup(t);
  const { grant, claim: issued } = issue();
  const stale = claim();
  assert.equal(bumpPolicyRev(db), 2);
  assert.equal(consumeGrant(db, keys.publicKey, grant, issued, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, grant, { ...issued, policyRev: 2 }, body, now + 1), "invalid");
  assert.equal(state(db, grant.id), "issued");
  assert.equal(issueGrant(db, keys, stale, ttl, now), null);
  assert.equal(issueGrant(db, keys, { ...stale, policyRev: 3 }, ttl, now), null);

  const fresh = issue();
  assert.equal(fresh.claim.policyRev, 2);
  assert.equal(consumeGrant(db, keys.publicKey, fresh.grant, fresh.claim, body, now + 1), "ok");
});

test("a different expected claim is invalid and does not burn the grant", t => {
  const { db, keys, issue } = setup(t);
  const { grant, claim } = issue();
  const other = Buffer.from("other bytes of a different length");
  const variants: Partial<GrantClaim>[] = [
    { turn: 2 }, { step: 1 }, { audience: "api.openai.com/v1/other" }, { ruleId: "r_rule-2" }, { conversationId: "c_conv-2" },
    { kind: "return" }, { policyRev: 2 }, { exact: { sha256: digest(other), byteLength: other.length } },
    { exact: { sha256: claim.exact.sha256, byteLength: body.length + 1 } },
    // The grant names the account label and the model the bytes go to. Another of either is another grant.
    { account: "another account" }, { model: "another-model" }, { account: undefined }, { model: undefined },
    { kind: "return", account: undefined, model: undefined }, { kind: "relay", account: undefined, model: undefined },
  ];
  for (const over of variants) {
    assert.equal(consumeGrant(db, keys.publicKey, grant, { ...claim, ...over }, body, now + 1), "invalid", JSON.stringify(over));
  }
  // The bytes of the other claim do not help either: the grant binds the bytes it was issued for.
  assert.equal(consumeGrant(db, keys.publicKey, grant, { ...claim, exact: { sha256: digest(other), byteLength: other.length } },
    other, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, grant, { ...claim, turn: Number.NaN }, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, grant, null as unknown as GrantClaim, body, now + 1), "invalid");
  assert.equal(state(db, grant.id), "issued");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + 1), "ok");
});

test("a tampered statement or signature is invalid, in the presented grant and in the stored row", t => {
  const { db, keys, issue } = setup(t);
  const { grant, claim } = issue();
  const longer = grant.statement.replace(String(now + ttl), String(now + ttl + 60_000));
  assert.notEqual(longer, grant.statement);
  const flipped = (grant.signature[0] === "A" ? "B" : "A") + grant.signature.slice(1);

  const extended = { ...grant, statement: longer, expiresAt: now + ttl + 60_000 };
  assert.equal(consumeGrant(db, keys.publicKey, { ...grant, statement: longer }, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, extended, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, { ...grant, signature: flipped }, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, { ...grant, signature: `${grant.signature}A` }, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, { ...grant, expiresAt: now + ttl + 1 }, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, { ...grant, id: `g_${"0".repeat(32)}` }, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, { ...grant, id: "nope" }, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, null as unknown as Grant, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, "text" as unknown as Buffer, now + 1), "invalid");
  assert.equal(state(db, grant.id), "issued");

  // A stored statement that no longer matches the signed one refuses the genuine grant too.
  const stored = issue({ turn: 7 });
  db.prepare("UPDATE v3_grants SET statement = ? WHERE id = ?")
    .run(stored.grant.statement.replace("/v1/responses", "/v1/other"), stored.grant.id);
  assert.equal(consumeGrant(db, keys.publicKey, stored.grant, stored.claim, body, now + 1), "invalid");
  assert.equal(state(db, stored.grant.id), "issued");

  // Someone who can write the database but cannot sign extends the expiry in the row and in the statement.
  db.prepare("UPDATE v3_grants SET statement = ?, expires_at = ? WHERE id = ?").run(longer, now + ttl + 60_000, grant.id);
  assert.equal(consumeGrant(db, keys.publicKey, extended, claim, body, now + ttl + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, grant, claim, body, now + 1), "invalid");
  assert.equal(state(db, grant.id), "issued");
});

test("a grant signed by another key is invalid", t => {
  const { db, keys, issue } = setup(t);
  const other = generateKeyPairSync("ed25519");

  // Issued by another issuer into the same store.
  const foreign = issue({}, other);
  assert.equal(consumeGrant(db, keys.publicKey, foreign.grant, foreign.claim, body, now + 1), "invalid");
  assert.equal(state(db, foreign.grant.id), "issued");

  // Our grant checked against another public key.
  const { grant, claim } = issue();
  assert.equal(consumeGrant(db, other.publicKey, grant, claim, body, now + 1), "invalid");

  // Our statement re-signed by another key, presented alone and then also written into the row.
  const forged = { ...grant, signature: sign(null, Buffer.from(grant.statement), other.privateKey).toString("base64url") };
  assert.equal(consumeGrant(db, keys.publicKey, forged, claim, body, now + 1), "invalid");
  db.prepare("UPDATE v3_grants SET signature = ? WHERE id = ?").run(forged.signature, grant.id);
  assert.equal(consumeGrant(db, keys.publicKey, forged, claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.privateKey, grant, claim, body, now + 1), "invalid");
  assert.equal(state(db, grant.id), "issued");

  // A mismatched pair cannot issue at all.
  assert.equal(issueGrant(db, { privateKey: other.privateKey, publicKey: keys.publicKey }, claim, ttl, now), null);
});

test("issueGrant refuses malformed claims and lifetimes and stores nothing", t => {
  const { db, keys, claim } = setup(t);
  const good = claim();
  const bad: Partial<GrantClaim>[] = [
    { kind: "send" as GrantClaim["kind"] }, { audience: "" }, { audience: "a".repeat(301) }, { ruleId: "" },
    { ruleId: "has space" }, { ruleId: "r".repeat(129) }, { conversationId: "c/1" }, { conversationId: "c_1\n" }, { turn: -1 },
    { turn: 1.5 }, { step: Number.NaN }, { step: Number.MAX_SAFE_INTEGER + 1 }, { policyRev: 1.5 },
    { exact: { sha256: good.exact.sha256.toUpperCase(), byteLength: body.length } },
    { exact: { sha256: good.exact.sha256.slice(1), byteLength: body.length } },
    { exact: { sha256: good.exact.sha256, byteLength: 0 } },
    { exact: null as unknown as GrantClaim["exact"] },
    // A grant to send to the provider says which account label and which model. No other grant says either.
    { account: undefined }, { model: undefined }, { account: "" }, { model: "" }, { account: 5 as unknown as string },
    { model: "m".repeat(301) }, { kind: "return" }, { kind: "relay" }, { kind: "return", account: undefined },
    { kind: "relay", model: undefined },
  ];
  for (const over of bad) assert.equal(issueGrant(db, keys, { ...good, ...over }, ttl, now), null, JSON.stringify(over));
  // A return to a harness and a delivery between people name neither, and say so in what is signed.
  for (const kind of ["return", "relay"] as const) {
    const bare = issueGrant(db, keys, { ...good, kind, audience: "harness:synthetic:session-1", account: undefined, model: undefined }, ttl, now);
    assert.ok(bare, kind);
    assert.deepEqual(JSON.parse(bare.statement).slice(-2), ["", ""], kind);
    assert.equal(db.prepare("DELETE FROM v3_grants WHERE id = ?").run(bare.id).changes, 1);
  }
  for (const life of [0, -1, 300_001, 1.5, Number.NaN]) assert.equal(issueGrant(db, keys, good, life, now), null, String(life));
  for (const at of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    assert.equal(issueGrant(db, keys, good, ttl, at), null, String(at));
  }
  assert.equal(issueGrant(db, { privateKey: keys.publicKey, publicKey: keys.publicKey }, good, ttl, now), null);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM v3_grants").get() as { n: number }).n, 0);

  assert.ok(issueGrant(db, keys, { ...good, audience: "a".repeat(300), ruleId: "r".repeat(128) }, 1, now));
  assert.ok(issueGrant(db, keys, good, 300_000, now));
});

test("voiding by rule, by conversation and for everything leaves other grants usable", t => {
  const { db, keys, issue } = setup(t);
  const a1 = issue({ ruleId: "r_a", conversationId: "c_1" });
  const a2 = issue({ ruleId: "r_a", conversationId: "c_2" });
  const b1 = issue({ ruleId: "r_b", conversationId: "c_3" });
  const used = issue({ ruleId: "r_a", conversationId: "c_1", turn: 2 });
  assert.equal(consumeGrant(db, keys.publicKey, used.grant, used.claim, body, now + 1), "ok");

  assert.equal(voidGrantsForRule(db, "r_a"), 2);
  assert.equal(voidGrantsForRule(db, "r_a"), 0);
  assert.equal(voidGrantsForRule(db, "r_unknown"), 0);
  assert.equal(state(db, used.grant.id), "consumed");
  assert.equal(consumeGrant(db, keys.publicKey, a1.grant, a1.claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, a2.grant, a2.claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(db, keys.publicKey, b1.grant, b1.claim, body, now + 1), "ok");

  const c4 = issue({ conversationId: "c_4" });
  const c5 = issue({ conversationId: "c_5" });
  assert.equal(voidGrantsForConversation(db, "c_4"), 1);
  assert.equal(consumeGrant(db, keys.publicKey, c4.grant, c4.claim, body, now + 1), "invalid");
  assert.equal(state(db, c5.grant.id), "issued");
  assert.equal(voidAllGrants(db), 1);
  assert.equal(consumeGrant(db, keys.publicKey, c5.grant, c5.claim, body, now + 1), "invalid");

  db.close();
  assert.equal(voidGrantsForRule(db, "r_a"), -1);
  assert.equal(voidGrantsForConversation(db, "c_4"), -1);
  assert.equal(voidAllGrants(db), -1);
});

test("the issuer key file is created with mode 0600 and reloaded identically", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "v3-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const nested = path.join(home, "v3");
  const first = loadOrCreateIssuerKey(nested);
  const file = path.join(nested, "issuer.key");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(nested).mode & 0o777, 0o700);
  assert.match(fs.readFileSync(file, "utf8"), /^-----BEGIN PRIVATE KEY-----\n/);
  assert.deepEqual(fs.readdirSync(nested), ["issuer.key"]);
  assert.equal(first.privateKey.asymmetricKeyType, "ed25519");

  const pem = fs.readFileSync(file, "utf8");
  const second = loadOrCreateIssuerKey(nested);
  assert.equal(fs.readFileSync(file, "utf8"), pem);
  const spki = (keys: IssuerKeys) => keys.publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = (keys: IssuerKeys) => keys.privateKey.export({ type: "pkcs8", format: "der" });
  assert.deepEqual(spki(second), spki(first));
  assert.deepEqual(pkcs8(second), pkcs8(first));

  // A key file other users could read, a link, or anything that is not an Ed25519 key is refused, never replaced.
  fs.chmodSync(file, 0o644);
  assert.throws(() => loadOrCreateIssuerKey(nested), /mode 0600/);
  fs.chmodSync(file, 0o600);
  const linked = path.join(home, "linked");
  fs.mkdirSync(linked, { mode: 0o700 });
  fs.symlinkSync(file, path.join(linked, "issuer.key"));
  assert.throws(() => loadOrCreateIssuerKey(linked), /regular file/);
  const wrong = path.join(home, "wrong");
  fs.mkdirSync(wrong, { mode: 0o700 });
  fs.writeFileSync(path.join(wrong, "issuer.key"), "not a key", { mode: 0o600 });
  assert.throws(() => loadOrCreateIssuerKey(wrong));
  assert.equal(fs.readFileSync(path.join(wrong, "issuer.key"), "utf8"), "not a key");
  assert.equal(fs.readFileSync(file, "utf8"), pem);
});

test("two handles on the same file cannot both consume a grant", t => {
  const { home, db: a, keys, issue } = setup(t);
  const b = new DatabaseSync(path.join(home, "state.db"), { timeout: 25 });
  t.after(() => b.close());

  const first = issue();
  assert.equal(consumeGrant(a, keys.publicKey, first.grant, first.claim, body, now + 1), "ok");
  assert.equal(consumeGrant(b, keys.publicKey, first.grant, first.claim, body, now + 1), "used");

  // While one handle is inside its consume transaction the other is refused, and it changes nothing.
  const second = issue();
  a.exec("BEGIN IMMEDIATE");
  assert.equal(consumeGrant(b, keys.publicKey, second.grant, second.claim, body, now + 1), "invalid");
  assert.equal(consumeGrant(a, keys.publicKey, second.grant, second.claim, body, now + 1), "ok");
  // Not committed yet: the other handle still cannot take it.
  assert.equal(consumeGrant(b, keys.publicKey, second.grant, second.claim, body, now + 1), "invalid");
  a.exec("COMMIT");
  assert.equal(consumeGrant(b, keys.publicKey, second.grant, second.claim, body, now + 1), "used");
  assert.equal(consumeGrant(a, keys.publicKey, second.grant, second.claim, body, now + 1), "used");
  assert.equal((a.prepare("SELECT COUNT(*) AS n FROM v3_grants WHERE state = 'consumed'").get() as { n: number }).n, 2);
});

test("threads racing on separate connections consume each grant exactly once", { timeout: 60_000 }, async t => {
  const { home, keys, issue } = setup(t);
  const jobs = Array.from({ length: 24 }, (_, turn) => issue({ turn }));
  const racer = `
    const { workerData, parentPort } = require("node:worker_threads");
    const { createPublicKey } = require("node:crypto");
    const { DatabaseSync } = require("node:sqlite");
    import(workerData.module).then(({ consumeGrant }) => {
      const db = new DatabaseSync(workerData.file, { timeout: 10000 });
      const key = createPublicKey(workerData.publicKey);
      const gate = new Int32Array(workerData.gate);
      parentPort.postMessage("ready");
      Atomics.wait(gate, 0, 0);
      // Each thread starts at a different grant, so the threads meet in the middle of the list.
      const order = workerData.jobs.map((_, i) => (i + workerData.offset) % workerData.jobs.length);
      const results = {};
      for (const i of order) {
        const job = workerData.jobs[i];
        results[i] = consumeGrant(db, key, job.grant, job.claim, Buffer.from(workerData.body), workerData.now);
      }
      db.close();
      parentPort.postMessage(results);
    });`;
  const gate = new SharedArrayBuffer(4);
  const threads = 4;
  let ready = 0;
  type Results = Record<number, string>;
  const results = await Promise.all(Array.from({ length: threads }, (_, n) => new Promise<Results>((resolve, reject) => {
    const worker = new Worker(racer, { eval: true, workerData: {
      module: new URL("../../src/supervision/v3/grants.ts", import.meta.url).href, file: path.join(home, "state.db"),
      publicKey: keys.publicKey.export({ type: "spki", format: "pem" }), gate, jobs, body: [...body], now: now + 1,
      offset: n * (jobs.length / threads),
    } });
    t.after(() => worker.terminate());
    worker.on("error", reject);
    worker.on("message", (message: "ready" | Results) => {
      if (message !== "ready") return resolve(message);
      if (++ready === threads) {
        Atomics.store(new Int32Array(gate), 0, 1);
        Atomics.notify(new Int32Array(gate), 0);
      }
    });
  })));
  for (let i = 0; i < jobs.length; i++) {
    assert.deepEqual(results.map(r => r[i]).sort(), ["ok", "used", "used", "used"], `grant ${i}`);
  }
});

test("a consume inside a caller's transaction commits or rolls back with it", t => {
  const { db, keys, issue } = setup(t);
  const { grant, claim } = issue();
  const seen: string[] = [];
  const aborted = v3Tx(db, () => {
    seen.push(consumeGrant(db, keys.publicKey, grant, claim, body, now + 1));
    seen.push(consumeGrant(db, keys.publicKey, grant, claim, body, now + 1));
    throw new Error("the caller's work failed");
  }, "rolled back");
  assert.equal(aborted, "rolled back");
  assert.deepEqual(seen, ["ok", "used"]);
  assert.equal(state(db, grant.id), "issued");

  assert.equal(v3Tx(db, () => consumeGrant(db, keys.publicKey, grant, claim, body, now + 1), "invalid"), "ok");
  assert.equal(state(db, grant.id), "consumed");

  // Work that fails inside a savepoint is undone without ending the caller's transaction.
  const { grant: next } = issue();
  const outcome = v3Tx(db, () => {
    const inner = v3Atomic(db, () => {
      db.prepare("UPDATE v3_grants SET state = 'voided' WHERE id = ?").run(next.id);
      throw new Error("inner failure");
    }, "denied");
    return [inner, db.isTransaction];
  }, null);
  assert.deepEqual(outcome, ["denied", true]);
  assert.equal(state(db, next.id), "issued");
  assert.equal(db.isTransaction, false);
});

test("a closed database refuses", t => {
  const { db, keys, claim, issue } = setup(t);
  const { grant, claim: issued } = issue();
  const next = claim({ turn: 2 });
  db.close();
  assert.equal(issueGrant(db, keys, next, ttl, now), null);
  assert.equal(consumeGrant(db, keys.publicKey, grant, issued, body, now + 1), "invalid");
});

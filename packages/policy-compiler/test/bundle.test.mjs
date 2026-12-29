// Signed bundles, the store, and what happens when things go wrong. Keys are made in a temporary directory for each run.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after } from "node:test";
import { answer } from "../src/check.mjs";
import { ENGINES } from "../src/compile.mjs";
import { load } from "../src/model.mjs";
import { reference } from "../src/reference.mjs";
import { approve, buildBundle, FILES, verifyBundle } from "../src/bundle/bundle.mjs";
import { canonical } from "../src/bundle/canonical.mjs";
import { probeEngines } from "../src/bundle/host.mjs";
import { append, verifyLog } from "../src/bundle/log.mjs";
import { opaEval } from "../src/bundle/opa.mjs";
import { decide } from "../src/bundle/runtime.mjs";
import { makeTrust, newKey, PROFILES, readKey, saveKey, signStatement, verifyStatement } from "../src/bundle/sign.mjs";
import { Store } from "../src/bundle/store.mjs";
import { readTar, writeTar } from "../src/bundle/tar.mjs";
import { randomRequest, randomRuleSet, rng } from "./random.mjs";

const TMP = mkdtempSync(join(tmpdir(), "polc-bundle-"));
after(() => rmSync(TMP, { recursive: true, force: true }));
const NOW = 1_800_000_000;
const IDS = Object.fromEntries(ENGINES.map((e) => [e, { version: "1" }]));
const probe = async (list) => Object.fromEntries(list.map((e) => [e, { id: IDS[e], pin: "p" }]));
const approver = newKey("alice", "approver");
const builder = newKey("ci", "builder");
const trustFor = (...accept) => makeTrust({ approvers: [approver], builders: [builder], accept });
const HYBRID = trustFor("hybrid");
const code = (c) => (e) => (assert.equal(e.code, c, e.stack), true);
let made = 0;
const place = () => join(TMP, `d${made++}`);

function rules(version, seed = 1, count = 6) {
  return { ...randomRuleSet(rng(seed), count), name: "depot", version };
}
async function make(version, { previous = null, profile = "hybrid", trust = HYBRID, seed = version, at = NOW, approvedAt = at, days = 90, engines = IDS, ruleSet = rules(version, seed) } = {}) {
  const approval = approve(ruleSet, approver, { profile, at: approvedAt });
  return buildBundle({ ruleSet, approval, trust, builder, profile, previous: previous && { bundle: previous.hash, sequence: previous.manifest.sequence }, issuedAt: at, days, engines });
}
const b1 = await make(1);
const b2 = await make(2, { previous: b1 });
const b3 = await make(3, { previous: b2 });
const fresh = (options = {}) => Store.init(place(), { trust: HYBRID, now: () => NOW, probe, ...options });
const reopen = (s, options = {}) => new Store(s.dir, { now: () => NOW, probe, ...options });
const activeHash = (s) => s.active("stable").hash;

test("each profile signs and verifies, and nothing in a statement can be changed", () => {
  const names = ["x"];
  for (const [profile, { algs }] of Object.entries(PROFILES)) {
    const trust = trustFor(...Object.keys(PROFILES));
    const s = signStatement(approver, profile, { kind: "k", x: 1, at: NOW });
    const ask = (bytes, more = {}) => verifyStatement(bytes, { trust, role: "approver", kind: "k", names, ...more });
    assert.equal(ask(s).x, 1);
    for (let i = 0; i < s.length; i += 97) {
      const bad = Buffer.from(s);
      bad[i] ^= 1;
      assert.throws(() => ask(bad), { name: "BundleError" });
    }
    assert.throws(() => ask(s, { kind: "other" }), code("signature"));
    assert.throws(() => ask(s, { role: "builder" }), code("signature"));
    assert.throws(() => ask(s, { trust: makeTrust({ approvers: [newKey("alice", "approver")], builders: [builder], accept: [profile] }) }), code("signature"));
    const j = JSON.parse(s);
    for (const a of algs) {
      const other = JSON.parse(signStatement(approver, profile, { kind: "k", x: 2, at: NOW }));
      assert.throws(() => ask(Buffer.from(canonical({ ...j, signatures: { ...j.signatures, [a]: other.signatures[a] } }))), code("signature"));
    }
    // A hybrid statement cut down to one algorithm.
    if (algs.length > 1) for (const [p, a] of [["classical", "ed25519"], ["post-quantum", "ml-dsa-65"]])
      assert.throws(() => ask(Buffer.from(canonical({ payload: { ...j.payload, profile: p }, signatures: { [a]: j.signatures[a] } }))), code("signature"));
  }
});

test("the approver and the builder are two parties, and key files stay private", () => {
  assert.throws(() => makeTrust({ approvers: [approver], builders: [{ ...builder, seeds: { ...builder.seeds, ed25519: approver.seeds.ed25519 } }], accept: ["hybrid"] }), code("invalid"));
  const f = join(TMP, "a.key");
  saveKey(f, approver);
  assert.deepEqual(readKey(f, "approver"), approver);
  assert.throws(() => readKey(f, "builder"), code("key"));
  chmodSync(f, 0o644);
  assert.throws(() => readKey(f, "approver"), code("key"));
});

test("the same inputs give the same bytes, and only the approved rule set can be built", async () => {
  const ruleSet = rules(1);
  const approval = approve(ruleSet, approver, { profile: "hybrid", at: NOW });
  const build = (more) => buildBundle({ ruleSet, approval, trust: HYBRID, builder, profile: "hybrid", issuedAt: NOW, engines: IDS, ...more });
  const [a, b] = [await build(), await build()];
  for (const f of FILES) if (f !== "signatures.json") assert.ok(a.files[f].equals(b.files[f]), f);
  // Another order of keys is the same rule set.
  assert.equal((await build({ ruleSet: Object.fromEntries(Object.entries(ruleSet).reverse()) })).hash, a.hash);
  const changed = structuredClone(ruleSet);
  changed.rules[0].effect = changed.rules[0].effect === "permit" ? "forbid" : "permit";
  await assert.rejects(build({ ruleSet: changed }), code("approval"));
  await assert.rejects(build({ approval: approve(ruleSet, approver, { profile: "classical", at: NOW }) }), code("downgrade"));
  await assert.rejects(build({ approval: approve(ruleSet, approver, { profile: "classical", at: NOW }), trust: trustFor("classical", "hybrid") }), code("downgrade"));
  await assert.rejects(build({ approval: signStatement(builder, "hybrid", { ...JSON.parse(approval).payload }) }), code("signature"));
  verifyBundle(a.files, HYBRID, { now: NOW, recompile: true });
  assert.deepEqual(readTar(writeTar(a.files)), a.files);
});

test("a changed, cut, missing, extra or swapped file is refused", () => {
  const no = (files, what) => assert.throws(() => verifyBundle(files, HYBRID, { now: NOW }), { name: "BundleError" }, what);
  for (const f of FILES) {
    const b = b1.files[f];
    for (const i of [0, b.length >> 1, b.length - 1]) {
      const bad = Buffer.from(b);
      bad[i] ^= 1;
      no({ ...b1.files, [f]: bad }, `${f} at ${i}`);
    }
    no({ ...b1.files, [f]: b.subarray(0, -1) }, `${f} cut`);
    no({ ...b1.files, [f]: Buffer.alloc(0) }, `${f} empty`);
    no({ ...b1.files, [f]: b2.files[f] }, `${f} swapped`);
    const { [f]: _, ...rest } = b1.files;
    no(rest, `${f} missing`);
  }
  no({ ...b1.files, extra: Buffer.from("x") }, "extra");
  const tar = writeTar(b1.files);
  for (const i of [0, 130, 600, tar.length - 1]) {
    const bad = Buffer.from(tar);
    bad[i] ^= 1;
    assert.throws(() => verifyBundle(readTar(bad), HYBRID, { now: NOW }), { name: "BundleError" });
  }
});

test("no replay, no fork, one use per signed rollback, and a rolled back rule set needs a new approval", async () => {
  const s = fresh();
  await s.activate(b1.files);
  await s.activate(b2.files);
  await assert.rejects(s.activate(b1.files), code("replay"));
  await assert.rejects(s.activate(b2.files), code("replay"));
  await assert.rejects(s.activate((await make(3, { previous: b1, seed: 9 })).files), code("replay"));
  await assert.rejects(s.activate((await make(3, { previous: { hash: "0".repeat(64), manifest: b2.manifest } })).files), code("fork"));
  await assert.rejects(s.activate((await make(1, { previous: b2 })).files), code("replay"));
  await assert.rejects(s.activate((await make(2, { previous: b2, seed: 77 })).files), code("fork"));
  const st = s.propose("rollback", approver, "hybrid", { to: b1.hash, reason: "bad" });
  await assert.rejects(s.apply("rollback", signStatement(builder, "hybrid", (({ profile, role, signer, ...p }) => p)(JSON.parse(st).payload))), code("signature"));
  await s.apply("rollback", st);
  assert.equal(activeHash(s), b1.hash);
  await assert.rejects(s.apply("rollback", st), code("replay"));
  // The old statement does not work after going forward again either.
  await assert.rejects(s.activate((await make(2, { previous: b2, approvedAt: NOW - 5 })).files), code("approval"));
  await s.activate((await make(2, { previous: b2, approvedAt: NOW + 1 })).files);
  await assert.rejects(s.apply("rollback", st), code("replay"));
  // Two rollbacks in a row, each with its own signature.
  const t = fresh();
  for (const b of [b1, b2, b3]) await t.activate(b.files);
  for (const b of [b2, b1]) await t.apply("rollback", t.propose("rollback", approver, "hybrid", { to: b.hash, reason: "" }));
  assert.equal(activeHash(t), b1.hash);
  assert.equal(t.history({ id: t.id }).steps.length, 6);
});

test("moving to a stronger profile works one way", async () => {
  const both = trustFor("classical", "hybrid");
  const s = fresh({ trust: trustFor("classical") });
  const c1 = await make(1, { profile: "classical", trust: both });
  const h2 = await make(2, { profile: "hybrid", trust: both, previous: c1 });
  await s.activate(c1.files);
  await assert.rejects(s.activate(h2.files), code("downgrade"));
  const move = (trust, profile) => s.apply("trust", s.propose("trust", approver, profile, { trust }));
  await assert.rejects(move(HYBRID, "classical"), code("downgrade"));
  await move(both, "classical");
  await s.activate(h2.files);
  await assert.rejects(s.activate((await make(3, { profile: "classical", trust: both, previous: h2 })).files), code("downgrade"));
  await assert.rejects(s.apply("rollback", s.propose("rollback", approver, "classical", { to: c1.hash })), code("downgrade"));
  await move(HYBRID, "hybrid");
  await assert.rejects(s.apply("rollback", s.propose("rollback", approver, "hybrid", { to: c1.hash })), code("downgrade"));
  await assert.rejects(move(both, "hybrid"), code("downgrade"));
  assert.equal(activeHash(s), h2.hash);
});

test("a staged rollout keeps two versions active, and the same caller stays in the same lane", async () => {
  const s = fresh();
  await s.activate(b1.files);
  await s.activate(b2.files, { lane: "candidate", share: 2500 });
  assert.equal(s.active("stable").hash, b1.hash);
  assert.equal(s.active("candidate").hash, b2.hash);
  const lanes = () => Array.from({ length: 4000 }, (_, i) => s.laneFor(s.load().state, `user${i % 1000}`) === "candidate");
  const [small, big] = [lanes(), (s.setShare(6000), lanes())];
  assert.ok(small.every((x, i) => !x || big[i]));
  assert.ok(small.filter(Boolean).length > 700 && small.filter(Boolean).length < 1300);
  assert.throws(() => s.setShare(10001), code("invalid"));
  await s.promote();
  assert.equal(activeHash(s), b2.hash);
  assert.throws(() => s.active("candidate"), code("inactive"));
});

test("a revoked, expired or future bundle never runs", async () => {
  const s = fresh();
  await s.activate(b1.files);
  await s.activate(b2.files);
  await s.apply("revoke", s.propose("revoke", approver, "hybrid", { bundle: b2.hash, fallback: b1.hash, reason: "leak" }));
  assert.equal(activeHash(s), b1.hash);
  await assert.rejects(s.activate(b2.files), code("revoked"));
  await assert.rejects(s.apply("rollback", s.propose("rollback", approver, "hybrid", { to: b2.hash })), code("revoked"));
  // With damaged copies the revocation still goes through, and then nothing is active.
  rmSync(s.at("live", b1.hash), { recursive: true });
  rmSync(s.at("vault", `${b1.hash}.tar`));
  await s.apply("revoke", s.propose("revoke", approver, "hybrid", { bundle: b1.hash, reason: "leak" }));
  await assert.rejects(decide(s, { engine: "js", requests: ["{}"] }), code("inactive"));
  assert.equal(s.restore().ok, false);
  const t = fresh();
  await t.activate(b1.files);
  const later = reopen(t, { now: () => NOW + 90 * 86400 });
  assert.throws(() => later.active("stable"), code("expired"));
  assert.equal(later.restore().lanes.stable.code, "expired");
  await assert.rejects(fresh({ now: () => NOW - 1000 }).activate(b1.files), code("expired"));
  assert.throws(() => reopen(t, { now: () => NOW - 1000 }).active("stable"), code("clock"));
});

// Every kind of damage to a store with b2 active on top of b1.
const DAMAGE = {
  "a changed byte in a live file": (s, h) => FILES.map((f) => () => flip(s.at("live", h, f))),
  "a cut live file": (s, h) => FILES.map((f) => () => (chmodSync(s.at("live", h, f), 0o600), truncateSync(s.at("live", h, f), 3))),
  "a missing live file": (s, h) => FILES.map((f) => () => rmSync(s.at("live", h, f))),
  "a live file from the older bundle": (s, h) => FILES.map((f) => () => (rmSync(s.at("live", h, f)), cpSync(s.at("live", b1.hash, f), s.at("live", h, f)))),
  "a link in place of a live file": (s, h) => FILES.map((f) => () => (renameSync(s.at("live", h, f), s.at(`moved-${f}`)), symlinkSync(s.at(`moved-${f}`), s.at("live", h, f)))),
  other: (s, h) => [
    () => writeFileSync(s.at("live", h, "extra"), "x"),
    () => rmSync(s.at("live"), { recursive: true }),
    () => (rmSync(s.at("live", h), { recursive: true }), cpSync(s.at("live", b1.hash), s.at("live", h), { recursive: true })),
    () => flip(s.at("vault", `${h}.tar`)),
    () => cpSync(s.at("vault", `${b1.hash}.tar`), s.at("vault", `${h}.tar`)),
    () => rmSync(s.at("vault"), { recursive: true }),
    () => flip(s.at("states", "0000000002.json")),
    () => rmSync(s.at("states", "0000000002.json")),
    () => truncateSync(s.at("states", "0000000002.json"), 100),
    () => flip(s.anchor),
    () => rmSync(s.anchor),
    () => cpSync(s.at("states", "0000000001.json"), s.at("states", "0000000002.json")),
    () => writeFileSync(s.at("states", "0000000003.json"), "{}"),
    () => cpSync(s.at("states", "0000000002.json"), s.at("states", "0000000003.json")),
  ],
};
function flip(f, at) {
  chmodSync(f, 0o600);
  const b = readFileSync(f);
  b[at ?? b.length >> 1] ^= 1;
  writeFileSync(f, b);
}

test("restore finds every kind of damage and puts back the last approved set", async () => {
  const base = fresh();
  await base.activate(b1.files);
  await base.activate(b2.files);
  let n = 0;
  for (const [kind, list] of Object.entries(DAMAGE)) {
    for (let i = 0; i < list(base, b2.hash).length; i++) {
      const s = reopen({ dir: place() });
      cpSync(base.dir, s.dir, { recursive: true });
      list(s, b2.hash)[i]();
      // Before the restore: the whole right set, or nothing.
      try {
        const v = s.active("stable");
        assert.equal(v.hash, b2.hash);
        for (const f of FILES) assert.ok(v.files[f].equals(b2.files[f]));
      } catch (e) {
        assert.equal(e.name, "BundleError", `${kind} ${i}: ${e.stack}`);
      }
      const r = s.restore();
      assert.ok(r.ok && r.found.length, `${kind} ${i}: ${JSON.stringify(r)}`);
      assert.equal(activeHash(s), b2.hash, `${kind} ${i}`);
      assert.deepEqual(s.readVault(b2.hash), b2.files);
      assert.deepEqual(s.restore().found, []);
      rmSync(s.dir, { recursive: true });
      n++;
    }
  }
  assert.ok(n > 70);
});

test("when both copies are gone nothing runs until the bundle file comes back", async () => {
  const s = fresh();
  await s.activate(b1.files);
  await s.activate(b2.files);
  flip(s.at("live", b2.hash, "policy.sql"));
  flip(s.at("vault", `${b2.hash}.tar`));
  assert.equal(s.restore().lanes.stable.code, "lost");
  assert.throws(() => s.active("stable"), { name: "BundleError" });
  assert.throws(() => s.repair(b3.files), code("unknown"));
  s.repair(b2.files);
  assert.equal(activeHash(s), b2.hash);
  // The anchor on its own shows that the newest states were removed.
  const t = fresh();
  await t.activate(b1.files);
  const old = readFileSync(t.anchor);
  await t.activate(b2.files);
  rmSync(t.at("states", "0000000002.json"));
  assert.throws(() => t.load(), code("stale"));
  // With the anchor put back as well, the store alone cannot tell. The decision log can, if the anchor is lost.
  append(t, [{ kind: "decision", state: 2 }]);
  rmSync(t.anchor);
  assert.throws(() => t.restore(), code("stale"));
  writeFileSync(t.anchor, old);
  assert.equal(activeHash(t), b1.hash);
});

// ---- Faults while activating
const CHILD = `
import { readFileSync } from "node:fs";
import { Store } from "${new URL("../src/bundle/store.mjs", import.meta.url).href}";
import { readTar } from "${new URL("../src/bundle/tar.mjs", import.meta.url).href}";
const [dir, file, kill, op] = process.argv.slice(1);
const ids = ${JSON.stringify(IDS)};
let n = 0;
const s = new Store(dir, { now: () => ${NOW}, step: () => { if (++n === Number(kill)) process.kill(process.pid, "SIGKILL"); },
  probe: async (l) => Object.fromEntries(l.map((e) => [e, { id: ids[e], pin: "p" }])) });
try {
  if (op === "restore") s.restore();
  else if (op === "rollback") await s.apply("rollback", readFileSync(file));
  else await s.activate(readTar(readFileSync(file)));
  console.log("done", n);
} catch (e) { console.log(e.code); }`;
const childArgs = (dir, file, kill, op = "activate") => ["--input-type=module", "-e", CHILD, dir, file, String(kill), op];
function whole(s, allowed, what) {
  const r = s.restore();
  assert.ok(r.ok, `${what}: ${JSON.stringify(r)}`);
  const v = s.active("stable");
  const b = allowed.find((x) => x.hash === v.hash);
  assert.ok(b, what);
  for (const f of FILES) assert.ok(v.files[f].equals(b.files[f]), `${what} ${f}`);
  return v.hash;
}

test("a process killed at any step of an activation, a rollback or a restore leaves the old or the new set, whole", async () => {
  const base = fresh();
  await base.activate(b1.files);
  const tar = join(TMP, "b2.bundle");
  writeFileSync(tar, writeTar(b2.files));
  const two = reopen({ dir: place() });
  cpSync(base.dir, two.dir, { recursive: true });
  await two.activate(b2.files);
  const back = join(TMP, "back");
  writeFileSync(back, two.propose("rollback", approver, "hybrid", { to: b1.hash }));
  const broken = { dir: place() };
  cpSync(two.dir, broken.dir, { recursive: true });
  flip(join(broken.dir, "live", b2.hash, "policy.py"));
  flip(join(broken.dir, "anchor.json"));
  for (const [op, from, file, allowed] of [["activate", base, tar, [b1, b2]], ["rollback", two, back, [b1, b2]], ["restore", broken, "", [b2]]]) {
    const seen = new Set();
    for (let k = 1; ; k++) {
      const s = reopen({ dir: place() });
      cpSync(from.dir, s.dir, { recursive: true });
      const r = spawnSync("node", childArgs(s.dir, file, k, op), { encoding: "utf8" });
      if (r.signal !== "SIGKILL") {
        assert.match(r.stdout, /^done/);
        assert.ok(k > (op === "activate" ? 50 : 5), `${op}: ${k} steps`);
        break;
      }
      // Without any repair, a reader sees one whole set or refuses.
      try {
        assert.ok(allowed.some((b) => b.hash === activeHash(s)));
      } catch (e) {
        assert.equal(e.name, "BundleError");
        assert.equal(op, "restore");
      }
      seen.add(whole(s, allowed, `${op} step ${k}`));
      assert.ok(!["states", "live", "vault"].some((d) => readdirSync(s.at(d)).some((f) => f.startsWith(".tmp"))));
      rmSync(s.dir, { recursive: true });
    }
    assert.equal(seen.size, allowed.length, op);
  }
});

test("a disk that is full, at any step, leaves the old or the new set, whole", async () => {
  const base = fresh();
  await base.activate(b1.files);
  for (let k = 1; ; k++) {
    let n = 0;
    const dir = place();
    cpSync(base.dir, dir, { recursive: true });
    const full = reopen({ dir }, { step: (what) => {
      if (++n >= k && what !== "remove") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    } });
    let done = null;
    try {
      done = await full.activate(b2.files);
    } catch (e) {
      assert.equal(e.code, "ENOSPC");
    }
    const s = reopen({ dir });
    assert.equal(activeHash(s), done ? b2.hash : b1.hash);
    whole(s, [b1, b2], `step ${k}`);
    if (done && !done.warnings.length) break;
    assert.ok(k < 200);
  }
});

const run = (args) => new Promise((done) => {
  const p = spawn("node", args);
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("close", () => done(out.trim()));
});
test("of several activations at once, one wins and the history stays one line", async () => {
  for (let round = 0; round < 4; round++) {
    const s = fresh();
    await s.activate(b1.files);
    const rivals = await Promise.all([10, 11, 12].map((seed) => make(2, { previous: b1, seed })));
    const files = rivals.map((b, i) => (writeFileSync(join(TMP, `r${i}`), writeTar(b.files)), join(TMP, `r${i}`)));
    const out = await Promise.all([...files, files[0]].map((f) => run(childArgs(s.dir, f, 0))));
    assert.equal(out.filter((o) => o.startsWith("done")).length, 1, out.join());
    assert.ok(out.every((o) => /^(done|replay|fork)/.test(o)), out.join());
    whole(s, rivals, "race");
    assert.equal(s.history({ id: s.id }).steps.length, 3);
  }
});

test("a changed engine or program is refused before it runs", async () => {
  const s = fresh();
  await s.activate(b1.files);
  const other = (id, pin) => reopen(s, { probe: async (l) => Object.fromEntries(l.map((e) => [e, e === "sql" ? { id, pin } : { id: IDS[e], pin: "p" }])) });
  await assert.rejects(decide(other({ version: "2" }, "p"), { engine: "sql", requests: ["{}"] }), code("engine_changed"));
  await assert.rejects(decide(other(IDS.sql, "q"), { engine: "sql", requests: ["{}"] }), code("engine_changed"));
  await assert.rejects(other({ version: "2" }, "p").activate(b2.files), code("engine_changed"));
  assert.equal(activeHash(s), b1.hash);
  // For real: another python3 comes first on PATH.
  const before = (await probeEngines(["python"])).python;
  const bin = place();
  mkdirSync(bin);
  writeFileSync(join(bin, "python3"), `#!/bin/sh\necho '["3.1.0","3.45.0","/bin/sh"]'\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  try {
    const now = (await probeEngines(["python"])).python;
    assert.notDeepEqual(now.id, before.id);
    assert.notEqual(now.pin, before.pin);
  } finally {
    process.env.PATH = path;
  }
});

test("the decision log shows any change, cut or gap, and restore starts a new one that says so", async () => {
  const s = fresh();
  await s.activate(b1.files);
  for (let i = 0; i < 4; i++) append(s, [{ kind: "decision", state: 1, i }, { kind: "decision", state: 1, i }]);
  assert.equal(verifyLog(s).entries, 8);
  const logs = () => readdirSync(s.at("log")).filter((f) => f.endsWith(".ndjson"));
  for (const hurt of [(d) => flip(join(d, logs()[1]), 20), (d) => rmSync(join(d, logs()[3])), (d) => rmSync(join(d, logs()[1])), (d) => truncateSync(join(d, logs()[3]), 30), (d) => flip(join(d, "head.json"), 12)]) {
    const t = reopen({ dir: place() });
    cpSync(s.dir, t.dir, { recursive: true });
    hurt(t.at("log"));
    assert.throws(() => verifyLog(t), code("log"));
  }
  rmSync(s.at("log", logs()[3]));
  assert.throws(() => append(s, [{ state: 1 }]), code("log"));
  assert.ok(s.restore().ok);
  append(s, [{ kind: "decision", state: 1 }]);
  const kinds = [];
  verifyLog(s, (e) => kinds.push(e.kind));
  assert.deepEqual(kinds, ["restart", "decision"]);
});

test("all five engines answer from the active bundle, also after a restore, and each decision is logged", { timeout: 300_000 }, async (t) => {
  const real = Object.fromEntries(Object.entries(await probeEngines(ENGINES)).map(([e, h]) => [e, h.id ?? assert.fail(h.missing)]));
  const ruleSet = rules(1, 21, 15);
  const b = await make(1, { engines: real, ruleSet });
  const s = fresh({ probe: probeEngines });
  await s.activate(b.files);
  const r = rng(5);
  const requests = Array.from({ length: 60 }, () => JSON.stringify(randomRequest(r, ruleSet)));
  const ref = reference(load(ruleSet));
  const want = requests.map((q) => answer(ref, JSON.parse(q)).result);
  const check = async (engine) => {
    const got = await decide(s, { engine, requests });
    assert.deepEqual(got.map(({ decision, status, reasons }) => ({ decision, status, reasons })), want, engine);
    assert.ok(got.every((g) => g.bundle === b.hash && g.engine === engine));
  };
  for (const e of ENGINES) await check(e);
  for (const f of ["policy.cedar", "policy.rego", "policy.sql", "policy.py", "policy.mjs"]) flip(s.at("live", b.hash, f));
  for (const engine of ENGINES) await assert.rejects(decide(s, { engine, requests }), code("tampered"));
  assert.ok(s.restore().ok);
  for (const e of ENGINES) await check(e);
  const seen = [];
  assert.equal(verifyLog(s, (e) => seen.push(e)).entries, ENGINES.length * 2 * requests.length);
  assert.ok(seen.every((e) => e.bundle === b.hash && ENGINES.includes(e.engine) && Array.isArray(e.reasons)));
  // A decision that cannot be written down is not given out.
  const full = reopen(s, { probe: probeEngines, step: () => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  } });
  await assert.rejects(decide(full, { engine: "js", requests }), { code: "ENOSPC" });
  const opa = opaEval(b.files["opa.tar.gz"], HYBRID.builders.ci.opa, JSON.parse(requests[0]));
  if (opa.missing) return t.diagnostic("the opa program is not here, so its signature check was not run");
  assert.deepEqual(opa.result, want[0]);
  assert.equal(opaEval(b.files["opa.tar.gz"], makeTrust({ approvers: [approver], builders: [newKey("x", "builder")], accept: ["hybrid"] }).builders.x.opa, {}).accepted, false);
});

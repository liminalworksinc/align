// Measures signing profiles and restore times: node src/bundle/measure.mjs [rules=5000] [faults=210]
// Made-up rules, a temporary store, real engines for the checks. Prints JSON lines.
import { chmodSync, cpSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer } from "../check.mjs";
import { ENGINES } from "../compile.mjs";
import { load } from "../model.mjs";
import { reference } from "../reference.mjs";
import { randomRequest, randomRuleSet, rng } from "../../test/random.mjs";
import { approve, ARTIFACTS, buildBundle, FILES, verifyBundle } from "./bundle.mjs";
import { decide } from "./runtime.mjs";
import { makeTrust, nativePq, newKey, PROFILES, publicKeys, signStatement, verifyStatement } from "./sign.mjs";
import { Store } from "./store.mjs";
import { writeTar } from "./tar.mjs";

const [count, faults] = [Number(process.argv[2] ?? 5000), Number(process.argv[3] ?? 210)];
const say = (x) => console.log(JSON.stringify(x));
const spread = (l) => {
  const s = [...l].sort((a, b) => a - b);
  const r = (x) => Math.round(x * 100) / 100;
  return { n: s.length, median_ms: r(s[s.length >> 1]), p95_ms: r(s[Math.floor(s.length * 0.95)]), slowest_ms: r(s.at(-1)) };
};
const timed = async (f) => {
  const t = performance.now();
  const value = await f();
  return { ms: performance.now() - t, value };
};
const approver = newKey("approver", "approver");
const builder = newKey("builder", "builder");
const trust = makeTrust({ approvers: [approver], builders: [builder], accept: Object.keys(PROFILES) });

for (const profile of Object.keys(PROFILES)) {
  const [sign, verify] = [[], []];
  let bytes;
  for (let i = 0; i < 220; i++) {
    const s = await timed(() => signStatement(approver, profile, { kind: "measure", n: i, at: 0 }));
    const v = await timed(() => verifyStatement(s.value, { trust, role: "approver", kind: "measure", names: ["n"] }));
    if (i >= 20) [sign.push(s.ms), verify.push(v.ms)];
    bytes = s.value.length;
  }
  const raw = PROFILES[profile].algs.reduce((n, a) => n + { ed25519: 64, "ml-dsa-65": 3309 }[a], 0);
  say({ profile, ml_dsa: profile === "classical" ? null : nativePq ? "node" : "noble", sign: spread(sign), verify: spread(verify), signature_bytes: raw, public_key_bytes: PROFILES[profile].algs.reduce((n, a) => n + publicKeys(approver)[a].length / 2, 0), statement_bytes: bytes });
}

const work = mkdtempSync(join(tmpdir(), "polc-measure-"));
try {
  const r = rng(1);
  const make = async (version, previous) => {
    const ruleSet = { ...randomRuleSet(r, count), version };
    const approval = approve(ruleSet, approver, { profile: "hybrid" });
    const b = await timed(() => buildBundle({ ruleSet, approval, trust, builder, profile: "hybrid", previous }));
    return { ...b.value, ruleSet, ms: b.ms };
  };
  const b1 = await make(1, null);
  const b2 = await make(2, { bundle: b1.hash, sequence: 1 });
  const again = await timed(() => verifyBundle(b2.files, trust, { recompile: true }));
  const plain = await timed(() => verifyBundle(b2.files, trust));
  say({ rules: count, build_ms: Math.round(b2.ms), verify_ms: Math.round(plain.ms), verify_with_compile_ms: Math.round(again.ms), bundle_bytes: writeTar(b2.files).length });
  const base = join(work, "base");
  const s = Store.init(base, { trust });
  const times = [await timed(() => s.activate(b1.files)), await timed(() => s.activate(b2.files))];
  say({ activate_ms: times.map((t) => Math.round(t.ms)) });

  const requests = Array.from({ length: 20 }, () => JSON.stringify(randomRequest(r, b2.ruleSet)));
  const ref = reference(load(b2.ruleSet));
  const want = JSON.stringify(requests.map((q) => answer(ref, JSON.parse(q)).result));
  const decides = async () => {
    const out = {};
    for (const engine of ENGINES) {
      const d = await timed(() => decide(s, { engine, requests }));
      if (JSON.stringify(d.value.map(({ decision, status, reasons }) => ({ decision, status, reasons }))) !== want) throw new Error(`${engine} gave a wrong answer`);
      out[engine] = Math.round(d.ms);
    }
    return out;
  };
  say({ first_answers_ms: await decides(), requests: requests.length });

  const live = (f) => s.at("live", b2.hash, f);
  const flip = (f, at) => {
    chmodSync(f, 0o600);
    const b = readFileSync(f);
    b[Math.floor(at * b.length)] ^= 1 + r.int(0, 254);
    writeFileSync(f, b);
  };
  const state = s.at("states", "0000000002.json");
  const vault = s.at("vault", `${b2.hash}.tar`);
  const kinds = {
    "changed byte": () => flip(live(r.pick(FILES)), r.next()),
    "cut file": () => ((f) => (chmodSync(f, 0o600), truncateSync(f, Math.floor(readFileSync(f).length * r.next()))))(live(r.pick(FILES))),
    "missing file": () => rmSync(live(r.pick(FILES))),
    "artifact of the older bundle": () => ((f) => (rmSync(live(f)), cpSync(s.at("live", b1.hash, f), live(f))))(r.pick(ARTIFACTS)),
    "whole older set": () => (rmSync(s.at("live", b2.hash), { recursive: true }), cpSync(s.at("live", b1.hash), s.at("live", b2.hash), { recursive: true })),
    "missing set": () => rmSync(s.at("live", b2.hash), { recursive: true }),
    "changed stored copy": () => flip(vault, r.next()),
    "changed state": () => flip(state, r.next()),
    "missing state": () => rmSync(state),
    "changed anchor": () => flip(s.anchor, r.next()),
    "all at once": () => (rmSync(live(r.pick(FILES))), rmSync(state), renameSync(s.at("log"), join(work, `log${Math.random()}`))),
  };
  const by = {};
  const names = Object.keys(kinds);
  let unsafe = 0;
  for (let i = 0; i < faults; i++) {
    const kind = names[i % names.length];
    kinds[kind]();
    // Before the restore, a reader must get the whole right set or nothing.
    try {
      const v = s.active("stable");
      if (v.hash !== b2.hash || FILES.some((f) => !v.files[f].equals(b2.files[f]))) unsafe++;
    } catch (e) {
      if (e.name !== "BundleError") throw e;
    }
    const done = s.restore();
    if (!done.ok || !done.found.length) throw new Error(`${kind}: ${JSON.stringify(done)}`);
    const v = s.active("stable");
    if (v.hash !== b2.hash || FILES.some((f) => !v.files[f].equals(b2.files[f]) || !s.readVault(b2.hash)[f].equals(b2.files[f]))) throw new Error(`${kind}: not the approved set`);
    (by[kind] ??= []).push(done.ms);
    rmSync(s.at("quarantine"), { recursive: true });
    s.disk.mkdir(s.at("quarantine"));
    if (i % 50 === 49) say({ after_fault: i + 1, answers_ms: await decides() });
  }
  say({ faults, unsafe_reads: unsafe, restore: spread(Object.values(by).flat()), by: Object.fromEntries(Object.entries(by).map(([k, l]) => [k, spread(l)])) });
} finally {
  rmSync(work, { recursive: true, force: true });
}

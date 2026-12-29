// Classification guides and the write gate. All traffic is synthetic. The exercise is the public ISOO training guide.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answer, same } from "../src/check.mjs";
import { ENGINES, FILE } from "../src/compile.mjs";
import { runAll } from "../src/engines.mjs";
import { load } from "../src/model.mjs";
import { reference } from "../src/reference.mjs";
import { audit, clean, openStores } from "../src/scg/audit.mjs";
import { checkModules } from "../src/scg/check.mjs";
import { exercise } from "../src/scg/exercise.mjs";
import { FAULTS, tryFault } from "../src/scg/faults.mjs";
import { Gate } from "../src/scg/gate.mjs";
import { GuideError, loadGuides } from "../src/scg/guide.mjs";
import { NONE, equal, join as joinMark } from "../src/scg/marking.mjs";
import { STORES, drive, rng, syntheticGuide } from "../src/scg/sim.mjs";

const url = (f) => new URL(`../src/scg/${f}`, import.meta.url);
const examples = JSON.parse(readFileSync(url("guides/isoo-examples.json"), "utf8"));
const example = (id) => examples.find((g) => g.id === id);
const inDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "scg-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const LOW = [{ name: "A", level: 0, alternates: ["B"] }, { name: "B", level: 0 }, { name: "H", level: 3 }];
const rec = (id, subject, element, store = "A") => ({ id, store, date: "2026-01-01", facts: [{ subject, element }], sources: [{ ref: `source of ${id}` }] });

test("public training guide: the exercise, with its two known differences from the key", async () => {
  const x = await exercise();
  assert.deepEqual(x.documentAgrees, { banner: true, declassifyOn: true });
  assert.deepEqual(x.portions.filter((p) => !p.agrees).map((p) => [p.ours, p.key]), [["(U)", "S"], ["(S)", "U"]]);
});

test("public training examples: compilation by document, by count, and to a higher level", async () => {
  const cases = [["EX1", "Mission", "Geographic Location", 0], ["EX2", "Mission", "Geographic Location", 2], ["EX3", "Single theater-wide outage report", "Single theater-wide problem report", 0]];
  for (const [id, a, b, level] of cases) {
    const g = new Gate({ guides: await loadGuides(example(id)), stores: [{ name: "A", level }, { name: "H", level: 3 }] });
    assert.equal(g.write(rec("1", "s", a)).outcome, "stored");
    assert.equal(g.write(rec("2", "t", b)).outcome, "referred", id);
    assert.equal(g.derive({ op: "merge", id: "3", from: ["1"], store: "H", date: "2026-01-01", facts: [{ subject: "t", element: b }] })[0].outcome, "stored");
    assert.equal(g.find("3").record.marking.level, level ? 3 : 2);
    g.close();
  }
});

test("a guide that breaks the rules is refused", async () => {
  const g = syntheticGuide(1);
  const edit = (fn) => {
    const c = structuredClone(g);
    fn(c);
    return assert.rejects(loadGuides(c), GuideError);
  };
  await edit((c) => delete c.approved);
  await edit((c) => (c.elements[5].declassify = { years: 30 }));
  await edit((c) => (c.elements[5].declassify = { event: "end of test" }));
  await edit((c) => (c.elements[0].level = "U to S"));
  await edit((c) => (c.compilation[0].all = ["e01", "nothing"]));
  await edit((c) => (c.compilation[0].level = "U"));
});

test("markings: joining is order free, repeatable, and never lowers", () => {
  const r = rng(9);
  const one = () => {
    const level = r.int(4);
    return { ...NONE, level, release: level ? r.pick([["USA"], ["GBR", "USA"], ["CAN", "USA"]]) : null, noforn: false, controls: r.some(["A", "B"], r.int(3)).sort(), codes: r.some(["25X1", "25X3"], r.int(2)), declassify: level ? `20${30 + r.int(30)}-01-01` : null };
  };
  for (let i = 0; i < 5000; i++) {
    const [a, b, c] = [one(), one(), one()];
    assert.ok(equal(joinMark(a, b), joinMark(b, a)) && equal(joinMark(joinMark(a, b), c), joinMark(a, joinMark(b, c))) && equal(joinMark(a, a), a));
    assert.ok(joinMark(a, b).level >= a.level && (joinMark(a, b).declassify ?? "") >= (a.declassify ?? ""));
  }
});

// The widget rules only look at which of four rows are in a set, at the store, and at what the record carries. Requests
// that agree on those get the same answer, so going through all of them settles the guide's write rules in every engine.
test("every combination of the widget guide, in all five engines", async () => {
  const guides = await loadGuides(example("WIDGET"));
  const ids = [...guides.rows.keys(), "WIDGET:unknown"];
  const sets = Array.from({ length: 32 }, (_, n) => ids.filter((_, i) => n & (1 << i)));
  const cases = [];
  for (const same of sets) for (const rows of sets) for (let level = 0; level < 4; level++) for (const audience of [["USA"], ["USA", "GBR"]])
    cases.push({ action: "write", resourceType: "Store", resource: { level, audience, controls: [] }, context: { rows, level: 0, limited: false, controls: [], same, linked: [], all: [] } });
  await engines(guides, cases, (q, result) => {
    const pair = q.context.same.includes("WIDGET:weight") && q.context.same.includes("WIDGET:height");
    const good = q.resource.level >= 2 && q.resource.audience.length === 1;
    assert.equal(result.decision, q.context.rows.includes("WIDGET:unknown") || (pair && !good) ? "deny" : "permit");
  });
});

async function engines(guides, cases, also) {
  await inDir(async (dir) => {
    for (const [f, t] of Object.entries(guides.files)) writeFileSync(join(dir, f), t);
    const ref = reference(load(guides.ruleSet));
    for (const engine of ENGINES) {
      const [got] = await runAll(engine, [{ artifact: join(dir, FILE[engine]), fallback: dir, cases: cases.map((c) => JSON.stringify(c)) }], { workers: 1 });
      assert.equal(got.loadError, undefined);
      assert.equal(got.length, cases.length);
      cases.forEach((c, i) => {
        assert.ok(same(got[i], answer(ref, c)), `${engine}: ${JSON.stringify(c)}`);
        also?.(c, got[i].result);
      });
    }
  });
}

test("the questions a gate really asks get the same answer in all five engines", async () => {
  const guide = syntheticGuide(3);
  const guides = await loadGuides(guide);
  const asked = new Map();
  const g = new Gate({ guides, stores: STORES });
  g.onAsk = (q) => asked.set(JSON.stringify(q), q);
  drive(g, guide, { seed: 3, count: 700 });
  g.close();
  assert.ok(asked.size > 500);
  await engines(guides, [...asked.values()].slice(0, 3000));
});

test("synthetic: random traffic leaves no forbidden combination and loses nothing", async () => {
  let risky = 0;
  for (let seed = 200; seed < 216; seed++) {
    const guide = syntheticGuide(seed, { storeRules: seed % 2 });
    const remember = seed % 3 !== 0;
    const g = new Gate({ guides: await loadGuides(guide), stores: STORES, remember });
    const journal = drive(g, guide, { seed, count: 500 });
    const a = audit(g, { guides: guide, stores: STORES, journal, remember });
    g.close();
    assert.ok(clean(a), `seed ${seed}: ${JSON.stringify(a).slice(0, 1500)}`);
    risky += a.risky;
  }
  assert.ok(risky > 300, `only ${risky} risky writes`);
});

test("every order of the same six operations", async () => {
  const guide = example("WIDGET");
  const guides = await loadGuides(guide);
  const ops = [
    (g) => ["write", rec("1", "W-1", "Weight of the widget")], (g) => ["write", rec("2", "w-1 ", "HEIGHT of the widget")],
    (g) => ["write", rec("3", "widget one", "Height of the widget")], (g) => ["write", rec("4", "Widget  One", "Weight of the widget", "B")],
    (g) => ["link", { a: "W-1", b: "Widget One", kind: "alias" }], (g) => ["write", rec("5", "W-1", "Cost of the widget")],
  ];
  const orders = (l) => (l.length < 2 ? [l] : l.flatMap((x, i) => orders([...l.slice(0, i), ...l.slice(i + 1)]).map((o) => [x, ...o])));
  for (const order of orders(ops)) {
    const g = new Gate({ guides, stores: LOW });
    const journal = order.map((f) => {
      const [op, input] = f(g);
      return { op, input, result: g[op](input) };
    });
    const a = audit(g, { guides: guide, stores: LOW, journal });
    g.close();
    assert.ok(clean(a), JSON.stringify(a));
  }
});

// All states a small world can reach within a number of steps, through the real gate.
test("small world: every reachable state within 4 steps", async () => {
  const guide = { ...example("WIDGET"), compilation: [{ ...example("WIDGET").compilation[0], scope: "linked" }, { ...example("WIDGET").compilation[0], id: "same" }] };
  const guides = await loadGuides(guide);
  const stores = LOW.slice(0, 2);
  const E = ["Weight of the widget", "Height of the widget"];
  const moves = [];
  for (const s of ["x", "y"]) for (const e of E) for (const st of ["A", "B"]) moves.push(["write", (n) => rec(`r${n}`, s, e, st)]);
  for (const kind of ["alias", "related"]) moves.push(["link", () => ({ a: "x", b: "y", kind })], ["unlink", () => ({ a: "x", b: "y", kind })]);
  for (const k of [0, 1]) {
    moves.push(["remove", (n, live) => live[k]]);
    for (const e of E) moves.push(["update", (n, live) => live[k] && { ...rec(live[k], "x", e), store: undefined }]);
  }
  moves.push(["derive", (n, live) => live[1] && { op: "merge", id: `r${n}`, from: live.slice(0, 2), store: "A", date: "2026-01-01", retire: true }]);
  const play = (path) => {
    const g = new Gate({ guides, stores });
    const live = [];
    const journal = [];
    path.forEach((m, n) => {
      const [op, make] = moves[m];
      const input = make(n, live);
      if (!input) return;
      const result = op === "remove" ? g.remove(input) : g[op](input);
      journal.push({ op, input: op === "remove" ? { id: input } : input, result });
      const now = ["A", "B"].flatMap((_, i) => [...g.rows(`SELECT id FROM s${i}.record`)].map((r) => r.id)).sort();
      live.splice(0, live.length, ...now);
    });
    return { g, journal };
  };
  const seen = new Set();
  let edge = [[]];
  let checked = 0;
  for (let depth = 1; depth <= 4; depth++) {
    const next = [];
    for (const path of edge) for (let m = 0; m < moves.length; m++) {
      const { g, journal } = play([...path, m]);
      const names = new Map();
      const plain = (id) => (names.has(id) || names.set(id, names.size), names.get(id));
      const state = JSON.stringify([[0, 1].map((i) => [...g.rows(`SELECT subject, row, rec FROM s${i}.fact`)].map((f) => [f.subject, f.row, plain(f.rec)])), [...g.rows("SELECT store, subject, row, rec FROM past")].map((f) => [f.store, f.subject, f.row, plain(f.rec)]), [...g.rows("SELECT kind FROM link")]]);
      checked++;
      if (!seen.has(state)) {
        const a = audit(g, { guides: guide, stores, journal });
        assert.ok(clean(a), `${JSON.stringify(journal)}\n${JSON.stringify(a)}`);
        seen.add(state);
        next.push([...path, m]);
      }
      g.close();
    }
    edge = next;
  }
  console.log(`# small world: ${checked} operation sequences, ${seen.size} different states`);
});

const child = (dir, body, killAfter) =>
  new Promise((done) => {
    const code = `import { readFileSync } from "node:fs";
      import { Gate } from ${JSON.stringify(url("gate.mjs").href)}; import { loadGuides } from ${JSON.stringify(url("guide.mjs").href)};
      const guide = JSON.parse(readFileSync(${JSON.stringify(url("guides/isoo-examples.json").pathname)}, "utf8")).find((g) => g.id === "WIDGET");
      const open = async () => new Gate({ dir: ${JSON.stringify(dir)}, guides: await loadGuides(guide), stores: ${JSON.stringify(LOW)}, sync: "NORMAL" });
      const rec = ${rec.toString()};
      ${body}`;
    const p = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => {
      if (!out && killAfter !== undefined) setTimeout(() => p.kill("SIGKILL"), killAfter);
      out += d;
    });
    p.on("close", (status, signal) => done({ out, status, signal }));
  });
const look = (dir) => {
  const s = openStores(dir, LOW);
  const a = audit(s, { guides: example("WIDGET"), stores: LOW });
  s.close();
  return a;
};

test("four processes write the two halves of the same pairs at once", async () => {
  await inDir(async (dir) => {
    new Gate({ dir, guides: await loadGuides(example("WIDGET")), stores: LOW }).close();
    const work = (n) => `const g = await open(); const out = { stored: 0, routed: 0, referred: 0 };
      for (let i = 0; i < 60; i++) out[g.write(rec("p${n}-" + i, "W" + i, ${n % 2 ? '"Weight of the widget"' : '"Height of the widget"'})).outcome]++;
      console.log(JSON.stringify(out));`;
    const all = await Promise.all([0, 1, 2, 3].map((n) => child(dir, work(n))));
    const sum = all.map((x) => JSON.parse(x.out)).reduce((a, b) => ({ stored: a.stored + b.stored, routed: a.routed + b.routed, referred: a.referred + b.referred }));
    assert.equal(sum.stored + sum.routed + sum.referred, 240);
    assert.equal(sum.referred, 0);
    const a = look(dir);
    assert.ok(clean(a), JSON.stringify(a));
    assert.equal(a.records, 240);
  });
});

test("killed at any moment, the stores stay whole and a retry finishes the work", async () => {
  await inDir(async (dir) => {
    new Gate({ dir, guides: await loadGuides(example("WIDGET")), stores: LOW }).close();
    const r = rng(5);
    // Half the runs kill themselves inside a policy question, which is between the check and the write. The other half
    // are killed from outside at a random time, which is mostly while SQLite writes its files.
    let killed = 0;
    for (let i = 0; i < 24; i++) {
      const at = 1 + r.int(40);
      const how = i % 2 ? `if (++asked === ${at}) process.kill(process.pid, "SIGKILL");` : "";
      const res = await child(dir, `let asked = 0; const g = await open(); g.onAsk = () => { ${how} }; console.log("ready");
        for (let i = 0; i < 40; i++) { g.write(rec("k" + i, "W" + (i >> 1), i % 2 ? "Weight of the widget" : "Height of the widget")); g.derive({ op: "transform", id: "d${i}-" + i, from: ["k" + i], store: "H", date: "2026-01-01" }); }`, i % 2 ? undefined : r.int(150));
      if (res.signal === "SIGKILL") killed++;
      const a = look(dir);
      assert.ok(clean(a), JSON.stringify(a));
    }
    assert.ok(killed > 15, `only ${killed} runs were killed`);
    await child(dir, `const g = await open(); for (let i = 0; i < 40; i++) g.write(rec("k" + i, "W" + (i >> 1), i % 2 ? "Weight of the widget" : "Height of the widget"));`);
    const g = new Gate({ dir, guides: await loadGuides(example("WIDGET")), stores: LOW });
    for (let i = 0; i < 40; i++) assert.equal(g.find(`k${i}`).state, "stored");
    g.close();
    assert.ok(clean(look(dir)));
  });
});

test("the auditor sees every planted fault and raises no alarm without one", async () => {
  assert.equal((await tryFault(null)).seen, false);
  for (const f of FAULTS) assert.ok((await tryFault(f)).seen, f[0]);
});

test("a person's release passes the same gate, and an id cannot be used for something else", async () => {
  const g = new Gate({ guides: await loadGuides(example("WIDGET")), stores: LOW });
  g.write(rec("1", "w", "Weight of the widget"));
  g.write(rec("2", "w", "Weight of the widget", "B"));
  const held = g.write(rec("3", "w", "Height of the widget"));
  assert.equal(held.outcome, "referred");
  assert.equal(g.resolve(held.ticket, { by: "reviewer", action: "release", correct: { store: "B" } }).result.outcome, "referred");
  const again = g.queue().find((q) => q.record === "3").ticket;
  assert.equal(g.resolve(again, { by: "reviewer", action: "release", correct: { store: "H" } }).result.outcome, "stored");
  assert.match(g.write(rec("1", "w", "Cost of the widget")).reasons[0], /^id-reused/);
  assert.equal(g.find("1").record.facts[0].element, "Weight of the widget");
  g.close();
});

// Regression: one record that names the same element about two subjects used to count once in a store-wide rule.
test("a store-wide count sees every subject of a record, live and remembered, and a replaced record once", async () => {
  const report = "Single theater-wide outage report";
  const guide = structuredClone(example("EX3"));
  const put = (id, subjects, more) => ({ ...rec(id, "", report), facts: subjects.map((subject) => ({ subject, element: report })), ...more });
  for (const atLeast of [2, 3, 4]) for (const remember of [true, false]) {
    guide.compilation[0].atLeast = atLeast;
    const guides = await loadGuides(guide);
    // Every way to spread `atLeast` reports over a first record and later ones, about the same or different subjects.
    for (const same of [true, false]) for (let first = 1; first < atLeast; first++) for (const step of ["live", "removed", "replaced"]) {
      const stores = [{ name: "A", level: 0 }, { name: "H", level: 3 }];
      const g = new Gate({ guides, stores, remember });
      const about = (from, n) => Array.from({ length: n }, (_, i) => (same ? "s" : `s${from + i}`));
      const ops = [["write", put("1", about(0, first))]];
      if (step === "removed") ops.push(["remove", "1", { by: "t" }]);
      // The same record again with the same facts: it must not count twice.
      if (step === "replaced") ops.push(["update", put("1", about(0, first), { date: "2026-01-02" })]);
      for (let i = first; i < atLeast; i++) ops.push(["write", put(`n${i}`, about(i, 1))]);
      const results = ops.map(([op, ...a]) => g[op](...a));
      const name = JSON.stringify({ atLeast, remember, same, first, step });
      const gone = step === "removed" && !remember;
      results.slice(0, -1).forEach((x) => assert.ok(["stored", "deleted"].includes(x.outcome), name));
      assert.equal(results.at(-1).outcome, gone ? "stored" : "referred", name);
      const journal = ops.map(([op, x], i) => ({ op, input: op === "remove" ? { id: x } : x, result: results[i] }));
      const a = audit(g, { guides: guide, stores, journal, remember });
      assert.ok(clean(a), `${name} ${JSON.stringify(a)}`);
      g.close();
    }
  }
});

test("a waiting update that is released without changes is not lost", async () => {
  const g = new Gate({ guides: await loadGuides(example("WIDGET")), stores: LOW, remember: false });
  g.write(rec("1", "w", "Weight of the widget", "B"));
  g.write(rec("2", "w", "Cost of the widget", "B"));
  const waits = g.update(rec("2", "w", "Height of the widget", "B"));
  assert.equal(waits.outcome, "referred");
  g.remove("1", { by: "t" });
  assert.equal(g.resolve(waits.ticket, { by: "t", action: "release" }).result.outcome, "stored");
  assert.equal(g.find("2").record.facts[0].element, "Height of the widget");
  g.close();
});

test("the behaviour check passes the gate as it is and a rewrite of it, and catches a change", async () => {
  await inDir(async (dir) => {
    const text = readFileSync(url("gate.mjs"), "utf8");
    const variant = (name, from, to) => {
      assert.equal(text.split(from).length, 2, name);
      writeFileSync(join(dir, name), text.replace(from, () => to));
      return checkModules({ gate: join(dir, name) }, { seed: 77, worlds: 25 });
    };
    const loop = "for (const [k, c] of n) {";
    assert.deepEqual((await variant("same.mjs", loop, "for (const pair of [...n].reverse()) { const [k, c] = pair;")).differences, []);
    // The fault above, put back.
    const key = "seen.set(JSON.stringify([f.rec, f.subject]), f.n);";
    assert.equal((await variant("fault.mjs", key, "seen.set(f.rec, f.n);")).verdict, "mismatch");
  });
});

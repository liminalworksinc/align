// polc analyze: problems inside one approved rule set, found before anything is compiled. Each finding is either proved for
// every request by Z3 (and asked again of cvc5), or comes with a request that the reference evaluator confirms.
// Exit 0: nothing found. 2: findings.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { load } from "../model.mjs";
import { decide, fires, read, value, windowHolds } from "../reference.mjs";

// Python processes that answer questions. `ask` takes many questions and gives the answers in order.
function solvers(file, workers, size = 60) {
  const lanes = Array.from({ length: workers }, () => {
    const p = spawn("python3", ["-I", "-B", fileURLToPath(new URL("ask.py", import.meta.url)), file], { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    let gone = false;
    const waiting = [];
    p.stderr.on("data", (d) => (err += d));
    p.stdin.on("error", () => {});
    createInterface({ input: p.stdout }).on("line", (l) => waiting.shift()?.yes(JSON.parse(l)));
    p.on("close", () => ((gone = true), waiting.forEach((w) => w.no(new Error(`the solver process stopped: ${err.slice(-1500)}`)))));
    p.on("error", (e) => (err += e));
    return { p, send: (qs) => new Promise((yes, no) => (gone ? no(new Error(err)) : (waiting.push({ yes, no }), p.stdin.write(`${JSON.stringify(qs)}\n`)))) };
  });
  return {
    async ask(questions) {
      const out = Array(questions.length);
      let at = 0;
      await Promise.all(lanes.map(async (l) => {
        while (at < questions.length) {
          const from = at;
          at += size;
          (await l.send(questions.slice(from, from + size))).forEach((a, i) => (out[from + i] = a));
        }
      }));
      return out;
    },
    stop: () => lanes.forEach((l) => l.p.stdin.end()),
  };
}

export async function analyze(ruleSet, { workers = 2, seconds = 240, limit = 1000 } = {}) {
  const t0 = performance.now();
  const late = () => performance.now() - t0 > seconds * 1000;
  const model = load(ruleSet);
  const { rules } = model;
  const at = new Map(rules.map((r, i) => [r.id, i]));
  const windows = new Map((ruleSet.rules ?? []).filter((r) => r.window).map((r) => [r.id, { ...r.window, offset: r.window.offset ?? 0 }]));
  const scope = rules.map((r) => ({ a: new Set(r.actions), t: new Set(r.resourceTypes) }));
  const meet = (i, j) => rules[i].actions.some((x) => scope[j].a.has(x)) && rules[i].resourceTypes.some((x) => scope[j].t.has(x));
  const inside = (i, j) => rules[i].actions.every((x) => scope[j].a.has(x)) && rules[i].resourceTypes.every((x) => scope[j].t.has(x));
  const permits = rules.flatMap((r, i) => (r.effect === "permit" ? [i] : []));
  const forbids = rules.flatMap((r, i) => (r.effect === "forbid" ? [i] : []));

  // What the reference evaluator says about a request: which rules fire, and which of them on a true condition.
  const seen = [];
  const cover = new Map();
  rules.forEach((r, i) => r.actions.forEach((a) => r.resourceTypes.forEach((t) => {
    const k = JSON.stringify([a, t]);
    cover.set(k, [...(cover.get(k) ?? []), i]);
  })));
  const look = (q) => {
    const v = read(model, q);
    if (!v) return null;
    const here = cover.get(JSON.stringify([q.action, q.resourceType])) ?? [];
    const on = new Set(here.filter((i) => fires(rules[i], v)));
    return { q, v, on, sure: new Set([...on].filter((i) => value(rules[i].cond, v) === true)), covers: new Set(here) };
  };
  const holds = (o, [kind, x]) => {
    if (kind === "any") return x.some((s) => holds(o, s));
    if (kind === "window") return o.v.has("context.now") && windowHolds(windows.get(x), o.v.get("context.now"));
    const i = at.get(x);
    return kind === "fires" ? o.on.has(i) : kind === "silent" ? !o.on.has(i) : kind === "true" ? o.sure.has(i) : o.covers.has(i);
  };
  const dir = mkdtempSync(join(tmpdir(), "polc-analyze-"));
  writeFileSync(join(dir, "rules.json"), JSON.stringify(ruleSet));
  const s = solvers(join(dir, "rules.json"), workers);
  let asked = 0;
  const once = { no: 0, twice: 0 };
  // Each answer is "no" (proved), an observation the reference evaluator confirms, or null (not settled).
  const ask = async (qs) => {
    asked += qs.length;
    return (await s.ask(qs)).map((a, i) => {
      if (a.no) {
        once[a.twice ? "twice" : "no"]++;
        return "no";
      }
      const o = a.request && look(a.request);
      if (!o || !qs[i].every((x) => holds(o, x))) return null;
      seen.push(o);
      return o;
    });
  };
  const id = (i) => rules[i].id;
  const findings = [];
  const totals = {};
  const open = {};
  const add = (kind, f) => {
    totals[kind] = (totals[kind] ?? 0) + 1;
    if (totals[kind] <= limit) findings.push({ kind, ...f });
  };
  const unsettled = (kind, n) => n && (open[kind] = (open[kind] ?? 0) + n);
  const shown = (o) => {
    const f = { status: "ok", permit: [], forbid: [] };
    for (const i of o.on) f[rules[i].effect].push(id(i));
    f.permit.sort();
    f.forbid.sort();
    return { request: o.q, result: decide(f) };
  };
  try {
    // 1. Rules that can never fire, and one request for every rule that can.
    const live = new Set();
    const w1 = await ask(rules.map((r) => [["fires", r.id]]));
    const dead = [];
    const never = new Set();
    w1.forEach((a, i) => (a === "no" ? dead.push(i) : a ? live.add(i) : unsettled("never fires", 1)));
    const timed = [...windows.keys()];
    const emptyWindow = new Set();
    (await ask(timed.map((r) => [["window", r]]))).forEach((a, k) => a === "no" && emptyWindow.add(timed[k]));
    dead.forEach((i) => never.add(i));
    for (const i of dead) add("never fires", { rules: [id(i)], why: emptyWindow.has(id(i)) ? "its time window holds no moment" : "no request can meet its condition" });
    for (const r of emptyWindow) add("empty time window", { rules: [r], why: "no moment is inside the window" });

    // 2. Rules that hold for everything in their scope, and what an empty request is allowed.
    const alive = [...live];
    (await ask(alive.map((i) => [["covers", id(i)], ["silent", id(i)]]))).forEach((a, k) => {
      const r = rules[alive[k]];
      if (a === "no") add(r.effect === "permit" ? "unsafe default" : "always forbids", { rules: [r.id], why: `it fires for every request for ${r.actions.join(", ")} on ${r.resourceTypes.join(", ")}` });
    });
    for (const action of model.actions) for (const resourceType of model.resourceTypes) {
      const o = look({ action, resourceType });
      const e = shown(o);
      if (e.result.decision === "permit") add("unsafe default", { rules: e.result.reasons, why: "a request with no attributes at all is permitted", ...e });
    }

    // 3. Permits that a forbid always overrides. Forbids are added only when an example shows they matter.
    const wins = new Set();
    const mark = (o) => ![...o.on].some((i) => rules[i].effect === "forbid") && o.on.forEach((i) => wins.add(i));
    seen.forEach(mark);
    let todo = permits.filter((i) => live.has(i) && !wins.has(i)).map((i) => ({ i, by: new Set([...w1[i].on].filter((j) => rules[j].effect === "forbid")) }));
    const beaten = new Map();
    while (todo.length && !late()) {
      const got = await ask(todo.map((x) => [["fires", id(x.i)], ...[...x.by].map((j) => ["silent", id(j)])]));
      const next = [];
      got.forEach((a, k) => {
        const x = todo[k];
        if (a === "no") beaten.set(x.i, x.by);
        else if (!a) unsettled("permit always overridden", 1);
        else {
          mark(a);
          a.on.forEach((j) => rules[j].effect === "forbid" && x.by.add(j));
          next.push(x);
        }
      });
      todo = next.filter((x) => !wins.has(x.i));
    }
    unsettled("permit always overridden", todo.length);
    for (const [i, by] of beaten) add("permit always overridden", { rules: [id(i)], by: [...by].map(id), why: "whenever it fires, at least one of these forbids fires", ...shown(w1[i]) });

    // 4. Gaps: declared actions and pairs that nothing can permit.
    for (const action of model.actions) {
      const able = permits.filter((i) => scope[i].a.has(action));
      if (!able.length) add("gap", { action, why: "no rule permits this action", ...shown(look({ action, resourceType: model.resourceTypes[0] })) });
      else if (able.every((i) => never.has(i) || beaten.has(i))) add("gap", { action, rules: able.map(id), why: "the rules that permit this action can never take effect" });
      else for (const t of model.resourceTypes) if (!able.some((i) => scope[i].t.has(t))) add("gap for one resource type", { action, resourceType: t, why: "no rule permits this action on this type", ...shown(look({ action, resourceType: t })) });
    }

    // 5. Rules that another rule of the same effect makes unnecessary. Every request seen so far rules candidates out.
    const firedBy = new Map(alive.map((i) => [i, []]));
    let upTo = 0;
    const file = () => {
      for (; upTo < seen.length; upTo++) seen[upTo].on.forEach((i) => firedBy.get(i)?.push(seen[upTo]));
    };
    const shadowed = new Map();
    let hunt = alive.map((i) => ({ i, left: null }));
    while (hunt.length && !late()) {
      file();
      for (const x of hunt) {
        const base = x.left ?? [...firedBy.get(x.i)[0].on].filter((j) => j !== x.i && rules[j].effect === rules[x.i].effect && inside(x.i, j));
        x.left = base.filter((j) => firedBy.get(x.i).every((o) => o.on.has(j)));
      }
      hunt = hunt.filter((x) => x.left.length);
      const got = await ask(hunt.map((x) => [["fires", id(x.i)], ["silent", id(x.left[0])]]));
      hunt = hunt.filter((x, k) => {
        if (got[k] === "no") return shadowed.set(x.i, x.left[0]), false;
        if (!got[k]) unsettled("shadowed", 1), x.left.shift();
        return x.left.length > 0;
      });
    }
    unsettled("shadowed", hunt.length);
    for (const [i, j] of shadowed) add("shadowed", { rules: [id(i)], by: [id(j)], why: shadowed.get(j) === i ? "the two rules fire for the same requests" : "whenever it fires, the other rule of the same effect fires too", ...shown(w1[i]) });

    // 6. Permits and forbids that can both apply. State per pair: 0 open, 1 only when information is missing, 2 both true.
    const col = new Map(forbids.map((j, k) => [j, k]));
    const state = new Map(permits.filter((i) => live.has(i)).map((i) => [i, { st: new Uint8Array(forbids.length), ex: new Int32Array(forbids.length).fill(-1) }]));
    let from = 0;
    const note = () => {
      for (; from < seen.length; from++) {
        const o = seen[from];
        const fs = [...o.on].filter((i) => col.has(i));
        if (fs.length) for (const i of o.on) {
          const p = state.get(i);
          if (p) for (const j of fs) {
            const k = o.sure.has(j) ? 2 : 1;
            if (p.st[col.get(j)] < k) (p.st[col.get(j)] = k), (p.ex[col.get(j)] = from);
          }
        }
      }
    };
    let pairs = 0;
    for (const [how, want] of [["true", 2], ["fires", 1]]) {
      let jobs = [];
      for (const i of state.keys()) {
        const js = forbids.filter((j) => live.has(j) && meet(i, j));
        if (want === 2) pairs += js.length;
        for (let k = 0; k < js.length; k += 30) jobs.push({ i, js: js.slice(k, k + 30) });
      }
      while (jobs.length && !late()) {
        note();
        for (const x of jobs) x.js = x.js.filter((j) => state.get(x.i).st[col.get(j)] < want);
        jobs = jobs.filter((x) => x.js.length);
        const now = jobs.splice(0, 1200);
        const got = await ask(now.map((x) => [["fires", id(x.i)], ["any", x.js.map((j) => [how, id(j)])]]));
        const again = [];
        now.forEach((x, k) => {
          if (got[k] === "no") return;
          if (got[k]) again.push(x);
          else if (x.js.length > 1) x.js.forEach((j) => again.push({ i: x.i, js: [j] }));
          else unsettled("contradiction", 1);
        });
        jobs.push(...again);
      }
      note();
      const left = jobs.flatMap((x) => x.js.filter((j) => state.get(x.i).st[col.get(j)] < want)).length;
      unsettled(want === 2 ? "contradiction" : "contradiction when information is missing", left);
    }
    for (const want of [2, 1]) for (const [i, p] of state) p.st.forEach((k, c) => {
      if (k !== want) return;
      const kind = want === 2 ? "contradiction" : "contradiction when information is missing";
      if ((totals[kind] ?? 0) >= limit) return void totals[kind]++;
      add(kind, { rules: [id(i), id(forbids[c])], why: want === 2 ? "a permit and a forbid are both true for this request; the forbid wins" : "the forbid applies only because something it asks about is missing; it wins", ...shown(seen[p.ex[c]]) });
    });

    // 7. Time windows that overlap, for rules that differ in nothing else or that pull in opposite directions.
    const src = new Map(ruleSet.rules.map((r) => [r.id, JSON.stringify(r.when ?? null)]));
    const near = [];
    const open7 = timed.filter((r) => !emptyWindow.has(r));
    open7.forEach((a, x) => open7.slice(x + 1).forEach((b) => {
      const [i, j] = [at.get(a), at.get(b)];
      if (src.get(a) === src.get(b) && meet(i, j)) near.push([a, b]);
    }));
    const few = near.slice(0, 20000);
    unsettled("overlapping time windows", near.length - few.length);
    (await ask(few.map(([a, b]) => [["window", a], ["window", b], ["covers", a], ["covers", b]]))).forEach((o, k) => {
      if (o === null) return unsettled("overlapping time windows", 1);
      if (o === "no") return;
      const [a, b] = few[k];
      const differ = rules[at.get(a)].effect !== rules[at.get(b)].effect;
      add("overlapping time windows", { rules: [a, b], why: differ ? "the same condition is permitted and forbidden at this moment" : "two rules with the same condition and effect cover the same moment", now: o.v.get("context.now"), ...shown(o) });
    });
    return {
      rules: rules.length, summary: totals, notSettled: open, pairsOfPermitAndForbid: pairs,
      questions: asked, proofs: { total: once.no + once.twice, repeatedByCvc5: once.twice }, listed: `at most ${limit} of each kind`,
      seconds: Math.round((performance.now() - t0) / 100) / 10, findings,
    };
  } finally {
    s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function run(args) {
  const { values: o } = parseArgs({ args: args.slice(1), options: { rules: { type: "string" }, workers: { type: "string" }, seconds: { type: "string" }, limit: { type: "string" }, summary: { type: "boolean" } } });
  if (!o.rules) {
    console.error("Usage: polc analyze --rules RULES.json [--limit N] [--seconds N] [--workers N] [--summary]");
    return 1;
  }
  const r = await analyze(JSON.parse(readFileSync(o.rules, "utf8")), { workers: Number(o.workers ?? 2), seconds: Number(o.seconds ?? 240), limit: Number(o.limit ?? 1000) });
  const n = r.findings.length;
  if (o.summary) delete r.findings;
  await new Promise((done) => process.stdout.write(`${JSON.stringify(r, null, 1)}\n`, done));
  return n ? 2 : 0;
}

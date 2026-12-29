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
import { ruleCases } from "../cases.mjs";
import { load } from "../model.mjs";
import { decide, fires, read, value, windowHolds } from "../reference.mjs";

// Python processes that answer questions. `ask` takes many questions and gives the answers in order.
function solvers(file, workers, size = 10) {
  let stopped = false;
  const lanes = Array.from({ length: workers }, () => {
    const p = spawn("python3", ["-I", "-B", fileURLToPath(new URL("ask.py", import.meta.url)), file], { stdio: ["pipe", "pipe", "pipe"], detached: true });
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
    async ask(questions, late) {
      const out = Array(questions.length);
      let at = 0;
      await Promise.all(lanes.map(async (l) => {
        while (at < questions.length && !late()) {
          const from = at;
          at += size;
          const got = await l.send(questions.slice(from, from + size)).catch((e) => {
            if (!stopped) throw e;
            return []; // stopped by the time limit: these questions stay open
          });
          got.forEach((a, i) => (out[from + i] = a));
        }
      }));
      return out;
    },
    // Each process leads its own group, so that the solvers it started stop with it.
    stop: () => (stopped = true) && lanes.forEach((l) => {
      try {
        process.kill(-l.p.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }),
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
  const alarm = setTimeout(s.stop, seconds * 1000 + 50);
  let asked = 0;
  const once = { no: 0, twice: 0 };
  // Each answer is "no" (proved), an observation the reference evaluator confirms, or null (not settled).
  // `share` is the part of the remaining time these questions may take, so that hard ones leave time for the later steps.
  const ask = async (qs, share = 1) => {
    const now = performance.now();
    const end = now + share * (t0 + seconds * 1000 - now);
    return Array.from(await s.ask(qs, () => performance.now() > end)).map((a, i) => {
      if (!a) return null; // out of time
      asked++;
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
  // Requests made by the check's own case maker on which rule i fires. They settle most questions without a solver.
  const kept = new Map();
  const quiet = new Map(rules.map((_, i) => [i, []])); // and requests in its scope on which it does not fire
  const samples = (i) => {
    if (!kept.has(i)) {
      const out = [];
      for (const q of ruleCases(model, rules[i], { seed: i + 1 })) {
        const v = read(model, q);
        if (!v || !scope[i].a.has(q.action) || !scope[i].t.has(q.resourceType)) continue;
        if (!fires(rules[i], v)) quiet.get(i).length < 6 && quiet.get(i).push({ q, v });
        else if (out.length < 12) out.push({ q, v });
        if (out.length === 12 && quiet.get(i).length === 6) break;
      }
      kept.set(i, out);
    }
    return kept.get(i);
  };
  const applies = (o, j) => scope[j].a.has(o.q.action) && scope[j].t.has(o.q.resourceType);
  // Two requests made into one; where both give a value, the first one's stays. Only a guess: the reference evaluator judges it.
  const merge = (a, b, action, resourceType) => {
    const q = { action, resourceType };
    for (const k of ["principal", "resource", "context"]) if (a[k] || b[k]) q[k] = { ...b[k], ...a[k] };
    if (a.history ?? b.history) q.history = a.history ?? b.history;
    return q;
  };
  const together = (i, j) => [rules[i].actions.find((x) => scope[j].a.has(x)), rules[i].resourceTypes.find((x) => scope[j].t.has(x))];
  const guess = (xs, ys, [a, t], good) => {
    for (const x of xs) for (const y of ys) for (const q of [merge(x.q, y.q, a, t), merge(y.q, x.q, a, t)]) {
      const v = read(model, q);
      if (v && good(v)) return q;
    }
    return null;
  };
  // A request on which permit i fires and no forbid does, looked for by silencing one forbid after the other.
  const winning = (i) => {
    const places = rules[i].actions.flatMap((a) => rules[i].resourceTypes.map((t) => [a, t]));
    const against = ([a, t]) => (cover.get(JSON.stringify([a, t])) ?? []).filter((j) => rules[j].effect === "forbid");
    const tries = places.map((x) => [x, against(x)]).filter(([, js]) => !js.some((j) => total.has(j))).sort((x, y) => x[1].length - y[1].length).slice(0, 3);
    for (const [[a, t], js] of tries) for (const o of samples(i).slice(0, 2)) {
      let q = { ...o.q, action: a, resourceType: t };
      let on = js.filter((j) => fires(rules[j], o.v));
      for (let step = 0; on.length && step < 40; step++) {
        let better = null;
        for (const j of on) {
          samples(j);
          for (const { q: calm } of quiet.get(j)) for (const c of [merge(q, calm, a, t), merge(calm, q, a, t)]) {
            const v = read(model, c);
            if (!v || !fires(rules[i], v)) continue;
            const left = js.filter((k) => fires(rules[k], v));
            if (left.length < (better?.left.length ?? on.length)) better = { c, left };
          }
          if (better) break;
        }
        if (!better) break;
        q = better.c;
        on = better.left;
      }
      if (!on.length) return look(q);
    }
    return null;
  };
  const id = (i) => rules[i].id;
  const total = new Set(); // rules proved to fire for everything in their scope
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
    const w1 = rules.map((_, i) => {
      const o = samples(i)[0] && look(samples(i)[0].q);
      if (o) seen.push(o);
      return o;
    });
    const hard = rules.flatMap((_, i) => (w1[i] ? [] : [i]));
    (await ask(hard.map((i) => [["fires", id(i)]]))).forEach((a, k) => (w1[hard[k]] = a));
    const dead = [];
    const never = new Set();
    w1.forEach((a, i) => (a === "no" ? dead.push(i) : a ? live.add(i) : unsettled("never fires", 1)));
    const timed = [...windows.keys()];
    const emptyWindow = new Set();
    (await ask(timed.map((r) => [["window", r]]))).forEach((a, k) => (a === "no" ? emptyWindow.add(timed[k]) : a || unsettled("empty time window", 1)));
    dead.forEach((i) => never.add(i));
    for (const i of dead) add("never fires", { rules: [id(i)], why: emptyWindow.has(id(i)) ? "its time window holds no moment" : "no request can meet its condition" });
    for (const r of emptyWindow) add("empty time window", { rules: [r], why: "no moment is inside the window" });

    // 2. Rules that hold for everything in their scope, and what an empty request is allowed.
    const alive = [...live];
    const always = alive.filter((i) => !quiet.get(i).length);
    (await ask(always.map((i) => [["covers", id(i)], ["silent", id(i)]]))).forEach((a, k) => {
      const r = rules[always[k]];
      if (!a) unsettled(r.effect === "permit" ? "unsafe default" : "always forbids", 1);
      if (a === "no") total.add(always[k]);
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
    const beaten = new Map();
    const blocks = forbids.filter((j) => total.has(j));
    for (const i of permits) if (live.has(i) && !wins.has(i) && !late()) {
      const block = blocks.find((j) => inside(i, j));
      if (block !== undefined) {
        beaten.set(i, new Set([block]));
        continue;
      }
      const o = winning(i);
      if (o?.on.has(i) && ![...o.on].some((j) => rules[j].effect === "forbid")) {
        seen.push(o);
        mark(o);
      }
    }
    // One forbid is often enough, and that is a quick question. Only forbids that fire on every example of the permit can be it.
    const over = (x, js) => [["fires", id(x.i)], ...js.map((j) => ["silent", id(j)])];
    let single = permits.filter((i) => live.has(i) && !wins.has(i) && !beaten.has(i))
      .map((i) => ({ i, by: forbids.filter((j) => w1[i].on.has(j) && inside(i, j) && samples(i).every((o) => fires(rules[j], o.v))) })).filter((x) => x.by.length);
    while (single.length && !late()) {
      const got = await ask(single.map((x) => over(x, [x.by[0]])), 0.3);
      single = single.filter((x, k) => {
        if (got[k] === "no") return beaten.set(x.i, new Set([x.by[0]])), false;
        x.by = x.by.slice(1).filter((j) => !got[k] || got[k].on.has(j));
        if (got[k]) mark(got[k]);
        return x.by.length > 0 && !wins.has(x.i);
      });
    }
    // What is left is asked with every forbid at once: none may fire. For a permit that never wins, the forbids that fire
    // for its example are then tried alone, to name as few as possible.
    const todo = permits.filter((i) => live.has(i) && !wins.has(i) && !beaten.has(i)).map((i) => ({ i, by: forbids.filter((j) => live.has(j) && meet(i, j)) }));
    const lost = [];
    (await ask(todo.map((x) => over(x, x.by)), 0.3)).forEach((a, k) => {
      if (a === "no") lost.push(todo[k]);
      else if (a) mark(a);
      else unsettled("permit always overridden", 1);
    });
    const few = lost.map((x) => x.by.filter((j) => w1[x.i].on.has(j)));
    (await ask(lost.map((x, k) => over(x, few[k])), 0.3)).forEach((a, k) => beaten.set(lost[k].i, new Set(a === "no" ? few[k] : lost[k].by)));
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
        x.left ??= [...firedBy.get(x.i)[0].on].filter((j) => j !== x.i && rules[j].effect === rules[x.i].effect && inside(x.i, j) && samples(x.i).every((o) => fires(rules[j], o.v)));
        x.left = x.left.filter((j) => firedBy.get(x.i).every((o) => o.on.has(j)));
        while (x.left.length && samples(x.left[0]) && guess(samples(x.i).slice(0, 4), quiet.get(x.left[0]), together(x.i, x.left[0]), (v) => fires(rules[x.i], v) && !fires(rules[x.left[0]], v))) x.left.shift();
      }
      hunt = hunt.filter((x) => x.left.length);
      const got = await ask(hunt.map((x) => [["fires", id(x.i)], ["silent", id(x.left[0])]]), 0.3);
      hunt = hunt.filter((x, k) => {
        if (got[k] === "no") return shadowed.set(x.i, x.left[0]), false;
        if (!got[k]) return unsettled("shadowed", 1), false;
        return x.left.length > 0;
      });
    }
    unsettled("shadowed", hunt.length);
    for (const [i, j] of shadowed) add("shadowed", { rules: [id(i)], by: [id(j)], why: shadowed.get(j) === i ? "the two rules fire for the same requests" : "whenever it fires, the other rule of the same effect fires too", ...shown(w1[i]) });

    // 6. Permits and forbids that can both apply. State per pair: 0 open, 1 only when information is missing, 2 both true.
    const col = new Map(forbids.map((j, k) => [j, k]));
    const state = new Map(permits.filter((i) => live.has(i)).map((i) => [i, { st: new Uint8Array(forbids.length), ex: new Int32Array(forbids.length).fill(-1) }]));
    let from = 0;
    const shots = []; // requests from samples(), kept under the numbers -2, -3, ...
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
    note();
    for (const [i, p] of state) for (const o of samples(i)) {
      let at = -1;
      forbids.forEach((j, k) => {
        if (p.st[k] === 2 || !live.has(j) || !applies(o, j)) return;
        const x = value(rules[j].cond, o.v);
        const now = x === true ? 2 : x === undefined ? 1 : 0;
        if (now <= p.st[k]) return;
        if (at < 0) at = shots.push(o.q) - 1;
        (p.st[k] = now), (p.ex[k] = -2 - at);
      });
    }
    const sure = new Map(forbids.filter((j) => live.has(j)).map((j) => [j, samples(j).filter((o) => value(rules[j].cond, o.v) === true).slice(0, 3)]));
    for (const [i, p] of state) for (const [j, ys] of sure) {
      const k = col.get(j);
      if (p.st[k] === 2 || !meet(i, j) || late()) continue;
      const q = guess(samples(i).slice(0, 3), ys, together(i, j), (v) => fires(rules[i], v) && value(rules[j].cond, v) === true);
      if (q) (p.st[k] = 2), (p.ex[k] = -1 - shots.push(q));
    }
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
          // One question clears a whole group that never meets the permit. A group that does is then asked one by one.
          if (got[k] || x.js.length > 1) x.js.forEach((j) => again.push({ i: x.i, js: [j] }));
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
      add(kind, { rules: [id(i), id(forbids[c])], why: want === 2 ? "a permit and a forbid are both true for this request; the forbid wins" : "the forbid applies only because something it asks about is missing; it wins", ...shown(p.ex[c] < 0 ? look(shots[-2 - p.ex[c]]) : seen[p.ex[c]]) });
    });

    // 7. Time windows that overlap, for rules that differ in nothing else or that pull in opposite directions.
    const src = new Map(ruleSet.rules.map((r) => [r.id, JSON.stringify(r.when ?? null)]));
    const near = [];
    const open7 = timed.filter((r) => !emptyWindow.has(r));
    open7.forEach((a, x) => open7.slice(x + 1).forEach((b) => {
      const [i, j] = [at.get(a), at.get(b)];
      if (src.get(a) === src.get(b) && meet(i, j)) near.push([a, b]);
    }));
    const close = near.slice(0, 20000);
    unsettled("overlapping time windows", near.length - close.length);
    (await ask(close.map(([a, b]) => [["window", a], ["window", b], ["covers", a], ["covers", b]]))).forEach((o, k) => {
      if (o === null) return unsettled("overlapping time windows", 1);
      if (o === "no") return;
      const [a, b] = close[k];
      const differ = rules[at.get(a)].effect !== rules[at.get(b)].effect;
      add("overlapping time windows", { rules: [a, b], why: differ ? "the same condition is permitted and forbidden at this moment" : "two rules with the same condition and effect cover the same moment", now: o.v.get("context.now"), ...shown(o) });
    });
    return {
      rules: rules.length, summary: totals, notSettled: open, pairsOfPermitAndForbid: pairs,
      questions: asked, proofs: { total: once.no + once.twice, repeatedByCvc5: once.twice }, listed: `at most ${limit} of each kind`,
      seconds: Math.round((performance.now() - t0) / 100) / 10, findings,
    };
  } finally {
    clearTimeout(alarm);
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

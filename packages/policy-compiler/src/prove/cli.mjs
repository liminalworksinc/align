// polc prove: is an artifact equal to the approved rule set for every request? See main.py for how.
// Exit 0: equal. 2: different, with a request that shows it in the real engine. 3: not proved either way.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { answer, checkMany, readRules, same } from "../check.mjs";
import { compile, ENGINES, FILE } from "../compile.mjs";
import { runAll } from "../engines.mjs";
import { reference } from "../reference.mjs";
import { prepare } from "./prepare.mjs";
import { secondOpinion } from "./second.mjs";
const HERE = dirname(fileURLToPath(import.meta.url));

export const ASSUMED = {
  all: [
    "The meaning this tool gives to each engine's operators, on present and missing values, is the engine's real meaning.",
    "The request reader and the way fired rules are combined into a result are the compiler's own text. That text is tested by `polc check`, not proved.",
    "A derived sum or count is one unknown whole number in its range. Its guard, its choice of history entries and its field are proved; that the engine's own sum adds them up exactly is assumed.",
  ],
  cedar: ["Cedar evaluates each policy on its own and combines them as its documentation says: a forbid that applies wins, and no policy means deny."],
};

// Runs main.py in its own process group, so that the time limit also stops the solvers it started.
const runProver = (job, seconds) => new Promise((done, fail) => {
  const p = spawn("python3", ["-I", "-B", join(HERE, "main.py"), job], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const out = [];
  let err = "";
  let late = false;
  const kill = () => {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {
      // It has ended already.
    }
  };
  const t = setTimeout(() => ((late = true), kill()), Math.max(0, seconds * 1000));
  process.once("exit", kill);
  p.stdout.on("data", (d) => out.push(d));
  p.stderr.on("data", (d) => (err += d));
  p.on("error", (e) => (err += e));
  p.on("close", (code) => {
    clearTimeout(t);
    process.off("exit", kill);
    if (late) fail(new Error(`no answer within ${Math.round(seconds)} s`));
    else if (code !== 0) fail(new Error(`the prover stopped: ${err.slice(-1000)}`));
    else done(Buffer.concat(out).toString("utf8"));
  });
});

// Options: `artifact` is a path (with its companion files beside it), `text` an artifact as text, neither the compiler's own
// output. `search` also runs test requests when something is not proved. `seconds` limits the proof. Only a rule set that
// the specification rejects throws; every other failure is an answer, "not proved", with the reason.
export async function prove(ruleSet, engine, { artifact, text, workers = 2, cvc5 = true, search = true, seconds = 60 } = {}) {
  const t0 = performance.now();
  const { files, model } = compile(ruleSet);
  const dir = mkdtempSync(join(tmpdir(), "polc-prove-"));
  const out = { engine, verdict: "not proved", rules: { total: model.rules.length, proved: 0, share: 0 }, different: [], notProved: [], outside: {}, assumed: [...ASSUMED.all, ...(ASSUMED[engine] ?? [])] };
  const end = () => ({ ...out, seconds: Math.round((performance.now() - t0) / 100) / 10 });
  try {
    for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
    let path = artifact ?? join(dir, FILE[engine]);
    if (text !== undefined) writeFileSync((path = join(dir, `changed-${FILE[engine]}`)), text);
    writeFileSync(join(dir, "rules.json"), JSON.stringify(ruleSet));
    const ref = reference(model);
    // Tries requests in the real engine. Returns those whose answer is wrong.
    const confirm = async (list) => {
      const [got] = await runAll(engine, [{ artifact: path, fallback: dir, cases: list.map((q) => JSON.stringify(q)) }], { workers });
      if (got.loadError) return got;
      return list.map((q, i) => ({ request: q, want: answer(ref, q), got: got[i] })).filter((x) => !same(x.got, x.want));
    };
    const smoke = await confirm([{ action: model.actions[0], resourceType: model.resourceTypes[0] }]);
    if (smoke.loadError) {
      out.verdict = "different";
      out.different.push({ part: "whole artifact", why: `the engine does not load it: ${smoke.loadError.slice(0, 300)}` });
      return end();
    }
    let r;
    try {
      const job = { rules: join(dir, "rules.json"), engine, artifact: prepare(engine, path, dir, "artifact"), fresh: prepare(engine, join(dir, FILE[engine]), dir, "fresh"), workers, cvc5 };
      writeFileSync(join(dir, "job.json"), JSON.stringify(job));
      r = JSON.parse(await runProver(join(dir, "job.json"), seconds - (performance.now() - t0) / 1000));
      if (r.unread) out.notProved.push({ part: "whole artifact", reason: `not recognised: ${r.unread}` });
    } catch (e) {
      out.notProved.push({ part: "whole artifact", reason: e.unread ? `not recognised: ${e.message}` : e.message });
    }
    if (r && !r.unread) {
      out.outside = Object.fromEntries(Object.entries(r.frame).map(([k, v]) => [k, v.status === "not proved" || v.status === "maybe different" ? { status: "not proved", reason: v.reason ?? "differs" } : { status: v.status }]));
      const maybe = Object.entries(r.rules).filter(([, v]) => v.status === "maybe different");
      const wrong = maybe.length ? await confirm(maybe.map(([, v]) => v.request)) : [];
      const shown = new Map((Array.isArray(wrong) ? wrong : []).map((w) => [JSON.stringify(w.request), w]));
      for (const [rule, v] of Object.entries(r.rules)) {
        const w = v.status === "maybe different" && shown.get(JSON.stringify(v.request));
        if (w) out.different.push({ rule, ...w });
        else if (v.status === "maybe different") out.notProved.push({ rule, reason: "the solver found a difference that the engine did not show", request: v.request });
        else if (v.status !== "proved") out.notProved.push({ rule, reason: v.reason });
      }
      const known = model.rules.filter((x) => r.rules[x.id]?.status === "proved").length;
      out.rules = { total: model.rules.length, proved: known, share: model.rules.length ? known / model.rules.length : 1 };
      const all = [...Object.values(r.rules), ...Object.values(r.frame)].filter((v) => v.status === "proved" && v.by !== "equal data");
      out.solvers = { z3: all.length, cvc5: r.cvc5 ? all.filter((v) => v.cvc5 === "unsat").length : 0, versions: r.versions };
      for (const [part, v] of Object.entries(out.outside)) if (v.status === "not proved") out.notProved.push({ part, reason: v.reason });
    }
    if (out.different.length) out.verdict = "different";
    else if (r && !r.unread && !out.notProved.length) out.verdict = "equal";
    else if (search) {
      // Not proved is not the same as wrong. Look for a request that shows a difference, by running the engine.
      const [v] = await checkMany([{ id: "1", ruleSet, engine, text: readFileSync(path, "utf8"), path }], { prove: false });
      if (v.verdict === "mismatch") {
        out.verdict = "different";
        out.different.push({ rules: v.rules, ...(v.example ? { request: JSON.parse(v.example.request), want: v.example.want, got: v.example.got } : { why: v.error }), by: "testing" });
      }
    }
    return end();
  } catch (e) {
    out.verdict = "not proved";
    out.notProved.push({ part: "whole artifact", reason: `the prover failed: ${String(e.message ?? e).slice(0, 1000)}` });
    return end();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function run(args) {
  const { values: o } = parseArgs({ args: args.slice(1), options: { rules: { type: "string" }, engine: { type: "string" }, artifact: { type: "string" }, workers: { type: "string" }, seconds: { type: "string" }, "one-solver": { type: "boolean" }, "second-opinion": { type: "boolean" }, summary: { type: "boolean" } } });
  if (!o.rules || !ENGINES.includes(o.engine)) {
    console.error(`Usage: polc prove --rules RULES.json --engine ENGINE [--artifact FILE] [--workers N] [--seconds N] [--one-solver] [--summary] [--second-opinion]\n--second-opinion also asks cedar-policy-symcc (Cedar only; needs Rust, and cvc5 1.3.1 named by the variable CVC5)\nEngines: ${ENGINES.join(", ")}`);
    return 1;
  }
  const r = await prove(readRules(o.rules), o.engine, { artifact: o.artifact, workers: Number(o.workers ?? 2), seconds: Number(o.seconds ?? 900), cvc5: !o["one-solver"] });
  if (o["second-opinion"] && o.engine === "cedar") {
    const dir = mkdtempSync(join(tmpdir(), "polc-second-"));
    try {
      const { model, files } = compile(readRules(o.rules));
      for (const n of ["policy.cedar", "policy.cedarschema"]) writeFileSync(join(dir, n), files[n]);
      r.secondOpinion = secondOpinion(readRules(o.rules), model, o.artifact ?? join(dir, "policy.cedar"), join(dir, "policy.cedarschema"), dir);
      if (r.verdict === "equal" && r.secondOpinion.others.some((l) => /^\S+ (differs|errors)\b/.test(l))) r.verdict = "not proved";
    } catch (e) {
      r.secondOpinion = { error: String(e.message ?? e).slice(0, 500) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (o.summary) Object.assign(r, { different: r.different.length, notProved: r.notProved.length });
  await new Promise((done) => process.stdout.write(`${JSON.stringify(r, null, o.summary ? 0 : 1)}\n`, done));
  return { equal: 0, different: 2 }[r.verdict] ?? 3;
}

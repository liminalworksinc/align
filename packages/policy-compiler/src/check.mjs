// Decides whether an artifact, run in its real engine, means the same as the approved rule set.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, FILE } from "./compile.mjs";
import { reference } from "./reference.mjs";
import { runAll } from "./engines.mjs";
import { ruleCases, readerCases, pairCases } from "./cases.mjs";

const key = (x) => JSON.stringify([x?.result?.decision, x?.result?.status, x?.result?.reasons, x?.fired?.permit, x?.fired?.forbid, x?.fired?.status]);
export const answer = (ref, q) => ({ result: ref.evaluate(q), fired: ref.fired(q) });
export const same = (a, b) => key(a) === key(b);

const COMMENT = { js: /^\s*\/\/ rule (\S+)$/, python: /^\s*# rule (\S+)$/, sql: /^-- rule (\S+)$/, rego: /^# rule (\S+)$/, cedar: /^@id\("([^"]+)"\)$/ };
// Text per rule, plus everything outside the rules under "".
function blocks(engine, text) {
  const out = new Map([["", []]]);
  let at = "";
  for (const line of text.split("\n")) {
    const m = COMMENT[engine].exec(line);
    if (m) at = m[1];
    if (!out.has(at)) out.set(at, []);
    out.get(at).push(line);
  }
  return new Map([...out].map(([k, v]) => [k, v.join("\n")]));
}
function constants(text) {
  const ints = new Set((text.match(/\d+/g) ?? []).map(Number).filter(Number.isSafeInteger));
  const texts = new Set();
  for (const m of text.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
    const s = m[1].replace(/\\u\{([0-9a-f]+)\}/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/\\U([0-9a-f]{8})/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\n/g, "\n").replace(/\\(["\\*'])/g, "$1");
    texts.add(s);
  }
  for (const m of text.matchAll(/'((?:[^']|'')*)'/g)) texts.add(m[1].replaceAll("''", "'"));
  return { ints, texts };
}
// Constants the artifact holds that a fresh compile does not, and the rules whose text differs. This only decides where
// to look harder. A verdict always comes from running the artifact.
function hints(engine, fresh, text) {
  const a = blocks(engine, fresh);
  const b = blocks(engine, text);
  const changed = new Set();
  const diff = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k)) {
    changed.add(k);
    const [x, y] = [constants(a.get(k) ?? ""), constants(b.get(k) ?? "")];
    diff.push({ ints: [...y.ints].filter((v) => !x.ints.has(v)), texts: [...y.texts].filter((v) => !x.texts.has(v)) });
  }
  return { changed, extra: { ints: diff.flatMap((d) => d.ints).flatMap((n) => (n ? [n, -n] : [0])).slice(0, 40), texts: diff.flatMap((d) => d.texts).slice(0, 40) } };
}

export function standardCases(model, seed = 1) {
  const out = [];
  model.rules.forEach((rule, i) => ruleCases(model, rule, { seed: seed + i }).forEach((q) => out.push({ rule: rule.id, q })));
  readerCases(model, { seed }).forEach((q) => out.push({ rule: null, q }));
  pairCases(model, { seed, count: Math.min(2000, 100 + model.rules.length) }).forEach((q) => out.push({ rule: null, q }));
  return out;
}

// items: [{id, ruleSet, engine, text, path?}]. path, when given, is the artifact on disk, beside its companion files.
export async function checkMany(items, { seed = 1, depth = 3, limit = 40 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polc-check-"));
  const sets = new Map();
  try {
    const perEngine = new Map();
    for (const [i, it] of items.entries()) {
      let s = sets.get(it.ruleSet);
      if (!s) {
        const c = compile(it.ruleSet);
        const ref = reference(c.model);
        const fresh = join(dir, `fresh${sets.size}`);
        mkdirSync(fresh);
        for (const [f, t] of Object.entries(c.files)) writeFileSync(join(fresh, f), t);
        const std = standardCases(c.model, seed).map((x) => ({ ...x, text: JSON.stringify(x.q), want: answer(ref, x.q) }));
        s = { c, ref, fresh, std };
        sets.set(it.ruleSet, s);
      }
      const h = hints(it.engine, s.c.files[FILE[it.engine]], it.text);
      let more = [];
      const focus = s.c.model.rules.filter((r) => h.changed.has(r.id)).slice(0, limit);
      for (const [n, r] of focus.entries()) more.push(...ruleCases(s.c.model, r, { seed: seed + 7919 + n, depth: focus.length > 8 ? 2 : depth, extra: h.extra }).map((q) => ({ rule: r.id, q })));
      if (h.changed.has("") || (h.changed.size && !focus.length)) {
        more.push(...readerCases(s.c.model, { seed: seed + 1, extra: h.extra }).map((q) => ({ rule: null, q })));
        for (const [n, r] of s.c.model.rules.slice(0, limit).entries()) more.push(...ruleCases(s.c.model, r, { seed: seed + 104729 + n, depth: 2, extra: h.extra }).map((q) => ({ rule: r.id, q })));
      }
      more = more.map((x) => ({ ...x, text: JSON.stringify(x.q), want: answer(s.ref, x.q) }));
      let path = it.path;
      if (!path) {
        mkdirSync(join(dir, `a${i}`));
        path = join(dir, `a${i}`, FILE[it.engine]);
        writeFileSync(path, it.text);
      }
      const cases = [...s.std, ...more];
      if (!perEngine.has(it.engine)) perEngine.set(it.engine, []);
      perEngine.get(it.engine).push({ i, cases, task: { artifact: path, fallback: s.fresh, cases: cases.map((x) => x.text) } });
    }
    const out = Array(items.length);
    for (const [engine, list] of perEngine) {
      const got = await runAll(engine, list.map((l) => l.task));
      got.forEach((g, k) => {
        const { i, cases } = list[k];
        if (g.loadError) return (out[i] = { id: items[i].id, verdict: "mismatch", rules: [], cases: 0, error: g.loadError });
        const rules = new Set();
        let example = null;
        let count = 0;
        let unauthorised = 0;
        cases.forEach((c, n) => {
          if (same(g[n], c.want)) return;
          count++;
          if (g[n]?.result?.decision === "permit" && c.want.result.decision !== "permit") unauthorised++;
          const f = g[n]?.fired;
          for (const e of ["permit", "forbid"]) {
            const [x, y] = [new Set(f?.[e] ?? []), new Set(c.want.fired[e])];
            for (const r of x) if (!y.has(r)) rules.add(r);
            for (const r of y) if (!x.has(r)) rules.add(r);
          }
          if (!example || c.text.length < example.request.length) example = { request: c.text, want: c.want, got: g[n] };
        });
        out[i] = { id: items[i].id, verdict: count ? "mismatch" : "match", rules: [...rules].sort(), cases: cases.length, differ: count, unauthorised, example };
      });
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export const readRules = (file) => JSON.parse(readFileSync(file, "utf8"));

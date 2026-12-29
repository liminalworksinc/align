// The engine-free half of the check: which requests to ask, and when two answers are the same. Runs in a browser too.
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
// Named pieces outside the rules (Rego helper rules, constant sets), so that a change in one leads to the rules that use it.
function pieces(engine, text) {
  const out = new Map();
  const parts = engine === "rego" ? text.split(/\n\s*\n/) : text.split("\n");
  for (const s of parts) {
    const name = /^(?:const |let |function |def |export function )?([A-Za-z_]\w*)/.exec(s.trim())?.[1] ?? "";
    out.set(name, `${out.get(name) ?? ""}\n${s}`);
  }
  return out;
}
const words = (s) => new Set(s.match(/[A-Za-z_]\w*/g) ?? []);

// Where the artifact differs from a fresh compile: which rules, and which constants and attributes are new there. This
// only decides where to look harder. A verdict always comes from running the artifact.
function hints(engine, fresh, text, attributes) {
  const a = blocks(engine, fresh);
  const b = blocks(engine, text);
  const changed = new Set();
  const ints = new Set();
  const texts = new Set();
  const attrs = new Set();
  const note = (x, y) => {
    const lines = new Set(x.split("\n"));
    const [old, now] = [constants(x), constants(y)];
    for (const v of now.ints) if (!old.ints.has(v)) ints.add(v).add(v ? -v : 0);
    for (const v of now.texts) if (!old.texts.has(v)) texts.add(v);
    const added = y.split("\n").filter((l) => !lines.has(l)).join("\n").replace(/\["([^"]*)"\]/g, ".$1");
    const names = new Set(added.match(/[A-Za-z_]\w*/g) ?? []);
    for (const k of attributes) if (names.has(k.slice(k.indexOf(".") + 1)) || names.has(`derived_${k.slice(8)}`)) attrs.add(k);
  };
  for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k)) {
    changed.add(k);
    note(a.get(k) ?? "", b.get(k) ?? "");
  }
  if (changed.has("")) {
    const [x, y] = [pieces(engine, a.get("") ?? ""), pieces(engine, b.get("") ?? "")];
    const names = new Set([...new Set([...x.keys(), ...y.keys()])].filter((k) => k && x.get(k) !== y.get(k)));
    for (let grew = true; grew; ) {
      grew = false;
      for (const [k, s] of y) if (k && !names.has(k)) {
        const w = words(s);
        if ([...names].some((n) => w.has(n))) grew = Boolean(names.add(k));
      }
    }
    for (const [k, s] of b) if (k) {
      const w = words(s);
      if ([...names].some((n) => w.has(n))) changed.add(k);
    }
  }
  const front = (s) => [...s].slice(0, 40);
  return { changed, extra: { ints: front(ints), texts: front(texts), attrs: front(attrs) } };
}

export function standardCases(model, seed = 1) {
  const out = [];
  model.rules.forEach((rule, i) => ruleCases(model, rule, { seed: seed + i }).forEach((q) => out.push({ rule: rule.id, q })));
  readerCases(model, { seed }).forEach((q) => out.push({ rule: null, q }));
  pairCases(model, { seed, count: Math.min(2000, 100 + model.rules.length) }).forEach((q) => out.push({ rule: null, q }));
  return out;
}


// Extra requests aimed at whatever differs from a fresh compile: changed rules, new constants, a changed reader.
export function moreCases(model, engine, fresh, text, { seed = 1, depth = 3, limit = 40 } = {}) {
  const h = hints(engine, fresh, text, [...model.types.keys()]);
  const more = [];
  const focus = model.rules.filter((r) => h.changed.has(r.id)).slice(0, limit);
  for (const [n, r] of focus.entries()) more.push(...ruleCases(model, r, { seed: seed + 7919 + n, depth: focus.length > 8 ? 2 : depth, extra: h.extra }).map((q) => ({ rule: r.id, q })));
  if (h.changed.has("") || (h.changed.size && !focus.length)) {
    more.push(...readerCases(model, { seed: seed + 1, extra: h.extra }).map((q) => ({ rule: null, q })));
    for (const [n, r] of model.rules.slice(0, limit).entries()) more.push(...ruleCases(model, r, { seed: seed + 104729 + n, depth: 2, extra: h.extra }).map((q) => ({ rule: r.id, q })));
  }
  return more;
}

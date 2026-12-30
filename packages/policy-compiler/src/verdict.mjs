// The engine-free half of the check: which requests to ask, and when two answers are the same. Runs in a browser too.
import { ruleCases, readerCases, pairCases, crowdCases, aloneCases, bentCases, historyCases, wildNumbers, isBroken, respell } from "./cases.mjs";
import { reference } from "./reference.mjs";

const key = (x) => JSON.stringify([x?.result?.decision, x?.result?.status, x?.result?.reasons, x?.fired?.permit, x?.fired?.forbid, x?.fired?.status]);
export const answer = (ref, q) => ({ result: ref.evaluate(q), fired: ref.fired(q) });
export const same = (a, b) => key(a) === key(b);

const COMMENT = { js: /^\s*\/\/ rule (\S+)$/, python: /^\s*# rule (\S+)$/, sql: /^-- rule (\S+)$/, rego: /^# rule (\S+)$/, cedar: /^@id\("([^"]+)"\)$/ };
// Text per rule, plus everything outside the rules under "". A rule ends at an empty line or at the end of the list of
// rules, so that what follows the last one is not taken for a part of it.
function blocks(engine, text) {
  const out = new Map([["", []]]);
  let at = "";
  for (const line of text.split("\n")) {
    const m = COMMENT[engine].exec(line);
    if (m) at = m[1];
    else if (/^\s*$|^[\])]/.test(line)) at = "";
    if (!out.has(at)) out.set(at, []);
    out.get(at).push(line);
  }
  return new Map([...out].map(([k, v]) => [k, v.join("\n")]));
}
function constants(text) {
  const ints = new Set((text.match(/\d+/g) ?? []).map(Number).filter(Number.isSafeInteger));
  const texts = new Set();
  // Read from left to right, so that the apostrophe in "it's" does not open a text of its own.
  for (const m of text.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\n]|'')*)'/g)) {
    if (m[2] !== undefined) texts.add(m[2].replaceAll("''", "'"));
    else texts.add(m[1].replace(/\\u\{([0-9a-f]+)\}/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/\\U([0-9a-f]{8})/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\n/g, "\n").replace(/\\(["\\*'])/g, "$1"));
  }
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

// Which constants stand next to which attribute: those between the attribute's neighbours on either side.
function beside(text, attributes, out) {
  let plain = text.replace(/\["([^"]*)"\]/g, ".$1").replace(/\."([^"\n]*)"/g, ".$1");
  for (const k of attributes) plain = plain.replaceAll(`"${k}"`, k); // so that no quote is left half open below
  const seen = [];
  for (const k of attributes) for (let i = plain.indexOf(k); i >= 0; i = plain.indexOf(k, i + 1)) if (!/\w/.test(plain[i + k.length] ?? "")) seen.push([i, i + k.length, k]);
  seen.sort((x, y) => x[0] - y[0]);
  for (const [n, [from, to, k]] of seen.slice(0, 400).entries()) {
    const before = plain.slice(seen[n - 1]?.[1] ?? 0, from);
    const area = `${before.length > 300 ? "" : before} ${plain.slice(to, seen[n + 1]?.[0] ?? plain.length).slice(0, 300)}`;
    const c = constants(area);
    for (const m of area.matchAll(/(?:[=<>(,[]|\breturn|\bBETWEEN|\bAND)\s*-\s*(\d+)/g)) c.ints.add(-m[1]); // a minus sign, not a subtraction
    if (!out.has(k)) out.set(k, new Set());
    for (const v of [...c.ints, ...c.texts]) if (out.get(k).size < 40) out.get(k).add(v);
  }
}

// Where the artifact differs from a fresh compile: which rules, and which constants and attributes are new there. This
// only decides where to look harder. A verdict always comes from running the artifact.
function hints(engine, fresh, text, attributes) {
  const a = blocks(engine, fresh);
  const b = blocks(engine, text);
  const changed = new Set();
  const ints = new Set();
  const texts = new Set();
  const attrs = new Set();
  const idents = new Set();
  const near = new Map();
  const late = { ints: new Set(), texts: new Set() };
  const note = (x, y) => {
    const lines = new Set(x.split("\n"));
    const [old, now] = [constants(x), constants(y)];
    for (const v of now.ints) if (!old.ints.has(v)) ints.add(v).add(v ? -v : 0);
    for (const v of now.texts) if (!old.texts.has(v)) texts.add(v);
    const plain = y.split("\n").filter((l) => !lines.has(l)).join("\n");
    const added = plain.replace(/\["([^"]*)"\]/g, ".$1");
    beside(plain, attributes, near);
    // Constants that are new come first, then the others on the same lines.
    const now2 = constants(plain);
    for (const v of now2.ints) late.ints.add(v);
    for (const v of now2.texts) late.texts.add(v);
    const names = new Set(added.match(/[A-Za-z_]\w*/g) ?? []);
    for (const k of names) idents.add(k);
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
  for (const v of late.ints) ints.add(v);
  for (const v of late.texts) texts.add(v);
  const front = (s) => [...s].slice(0, 40);
  return { changed, history: idents.has("history") || [...idents].some((x) => x.startsWith("derived_")), extra: { ints: front(ints), texts: front(texts), attrs: front(attrs), names: front(idents) }, near };
}

export function standardCases(model, seed = 1) {
  const out = [];
  model.rules.forEach((rule, i) => ruleCases(model, rule, { seed: seed + i }).forEach((q) => out.push({ rule: rule.id, q })));
  readerCases(model, { seed }).forEach((q) => out.push({ rule: null, q }));
  pairCases(model, { seed, count: Math.min(2000, 100 + model.rules.length) }).forEach((q) => out.push({ rule: null, q }));
  aloneCases(model, { seed }).forEach((q) => out.push({ rule: null, q }));
  crowdCases(model, { seed, count: 60 }).forEach((q) => out.push({ rule: null, q }));
  // A sample of all of these once more, in other JSON text.
  const step = Math.max(1, Math.floor(out.length / 400));
  for (let i = 0, n = out.length; i < n; i += step) out.push({ ...out[i], text: respell(out[i].q, (i / step) % 5) });
  for (const x of out.filter((y) => y.text === undefined && isBroken(y.q)).slice(0, 300)) for (const style of [3, 4]) out.push({ ...x, text: respell(x.q, style) });
  return out;
}


// Extra requests aimed at whatever differs from a fresh compile: changed rules, new constants, a changed reader.
// `beside` lists the files that go with the artifact, [fresh text, text] each: for Cedar, its adapter and schema.
export function moreCases(model, engine, fresh, text, { seed = 1, depth = 3, limit = 40, beside = [] } = {}) {
  const h = hints(engine, fresh, text, [...model.types.keys()]);
  for (const [a, b] of beside) if (a !== b) {
    const { extra: x, near } = hints("js", a, b, [...model.types.keys()]);
    for (const [k, v] of near) h.near.set(k, new Set([...(h.near.get(k) ?? []), ...v]));
    h.changed.add("");
    for (const k of ["ints", "texts", "attrs", "names"]) h.extra[k] = [...new Set([...x[k], ...h.extra[k]])].slice(0, 40);
  }
  const more = [];
  const focus = model.rules.filter((r) => h.changed.has(r.id)).slice(0, limit);
  for (const [n, r] of focus.entries()) more.push(...ruleCases(model, r, { seed: seed + 7919 + n, depth: focus.length > 8 ? 2 : depth, extra: h.extra }).map((q) => ({ rule: r.id, q })));
  const ref = reference(model);
  const bend = (list) => list.push(...bentCases(model, list.map((x) => x.q), h.near, (q) => key(answer(ref, q)), { seed: seed + 6 }).map((q) => ({ rule: null, q })));
  if (h.changed.has("") || (h.changed.size && !focus.length)) {
    more.push(...readerCases(model, { seed: seed + 1, extra: h.extra }).map((q) => ({ rule: null, q })));
    for (const [n, r] of model.rules.slice(0, limit).entries()) more.push(...ruleCases(model, r, { seed: seed + 104729 + n, depth: 2, extra: h.extra }).map((q) => ({ rule: r.id, q })));
    more.push(...aloneCases(model, { seed: seed + 5 }).map((q) => ({ rule: null, q })), ...crowdCases(model, { seed: seed + 3, count: 300 }).map((q) => ({ rule: null, q })), ...pairCases(model, { seed: seed + 4, count: 300 }).map((q) => ({ rule: null, q })));
    bend(more);
    for (let i = 0, n = more.length, step = Math.max(1, Math.floor(n / 1200)); i < n; i += step) more.push({ ...more[i], text: respell(more[i].q, (i / step) % 5) });
  } else if (more.length) bend(more);
  if (h.history && model.history) {
    const bases = [];
    for (const r of focus.length ? focus.slice(0, 8) : model.rules.slice(0, 8)) {
      let [yes, no] = [6, 3];
      for (const { q } of more) if (yes + no && q && !(q.history?.length > 24)) {
        const f = ref.fired(q);
        if (f.status !== "ok") continue;
        if ([...f.permit, ...f.forbid].includes(r.id) ? yes && yes-- : no && no--) bases.push(q);
      }
    }
    more.push(...historyCases(model, bases, { seed: seed + 8, lengths: h.extra.ints.filter((n) => n > 0 && n <= 1000).slice(0, 6) }).map((q) => ({ rule: null, q })));
  }
  // These two read the raw text themselves. One line that is no request must not stop or change the answers to the others.
  if (["sql", "rego"].includes(engine)) for (const text of ["nonsense", "{", '{"action":', "[1", '"', "{}x", "\u0000", "nul", "{'action':1}", '{"action":"read",}']) more.push({ rule: null, q: null, text });
  // Numbers past what an engine can hold, and words that some JSON readers take for numbers, in the place of every number. JavaScript is
  // only ever asked with what JSON.parse gave, so it and the Cedar adapter get the lines that are JSON.
  for (const text of wildNumbers(model)) if (!["js", "cedar"].includes(engine) || !/NaN|Infinity/.test(text)) more.push({ rule: null, q: null, text });
  // Each request once, and of those with a long history only a share: many thousands of them say nothing new.
  const seen = new Set();
  const once = more.filter((x) => { const k = x.text ?? JSON.stringify(x.q); return !seen.has(k) && seen.add(k); });
  const long = once.filter((x) => x.q?.history?.length > 24).length;
  const step2 = Math.max(1, Math.ceil(long / 3000));
  let n = 0;
  return once.filter((x) => !(x.q?.history?.length > 24) || n++ % step2 === 0);
}

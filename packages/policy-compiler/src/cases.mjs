// Works out, for each rule, the requests that can tell a right translation from a wrong one:
// every value just below, at and just above each boundary, every way a value can be missing, and, for every single test
// inside the condition, a request in which that test alone decides whether the rule fires.
import { MAX, TS_MAX } from "./model.mjs";
import { value, typeOk } from "./reference.mjs";

export function rng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: (l) => l[Math.floor(next() * l.length)], chance: (p) => next() < p };
}
const FRESH = "zq~";
const BASE_NOW = 1798761600; // 2027-01-01, a Friday
const uniq = (l) => [...new Map(l.map((x) => [x === undefined ? "?" : JSON.stringify(x), x])).values()];
const near = (n) => [n - 1, n, n + 1];
const leaves = (e, path = [], out = []) => {
  if (e.op === "and" || e.op === "or") e.args.forEach((a, i) => leaves(a, [...path, i], out));
  else if (e.op === "not") leaves(e.arg, [...path, "arg"], out);
  else if (e.op !== "true" && e.op !== "false") out.push({ e, path });
  return out;
};
const attrsOf = (e) => (e.op === "has" ? [e.attr] : e.op === "window" ? ["context.now"] : [...new Set([e.left.attr, e.right.attr].filter((x) => x !== undefined))]);

// The same text to a careless reader: other letter case, spaces at an end, an accent written another way.
const twist = (s) => {
  const swap = s === s.toUpperCase() ? s.toLowerCase() : s.toUpperCase();
  return uniq([swap, `${s} `, ` ${s}`, s.normalize("NFD"), s.normalize("NFC"), s.trim()]).filter((x) => x !== s && typeOk(x, "string"));
};
const TWINS = [["who", "Who"], ["who", " who"], ["who ", "who"], ["\u00e9", "e\u0301"], ["7", "07"]];
const aroundText = (s) => {
  const c = [...s];
  return [s, `${s}${FRESH}`, `${FRESH}${s}`, `${FRESH}${s}${FRESH}`, c.slice(0, -1).join(""), c.slice(1).join(""), ...twist(s)].filter((x) => typeOk(x, "string"));
};
const aroundWindow = (w) => {
  const out = [];
  for (const k of ["from", "until"]) if (w[k] !== undefined) out.push(...near(w[k]));
  let anchor = BASE_NOW;
  if (w.from !== undefined) anchor = Math.max(anchor * 0 + w.from, 0);
  else if (w.until !== undefined) anchor = Math.max(w.until - 8 * 86400, 0);
  const midnight = Math.floor(anchor / 86400) * 86400 + 86400 - w.offset * 60;
  const minutes = uniq([0, 1439, 720, ...(w.start === undefined ? [] : [w.start, w.end])]);
  for (let d = 0; d < 8; d++) for (const m of minutes) for (const s of [-1, 0, 59, 60]) out.push(midnight + d * 86400 + m * 60 + s);
  // The same local times read with the offset ignored or reversed.
  if (w.offset) for (const m of minutes) out.push(midnight + 86400 + m * 60 + w.offset * 60, midnight + 86400 + m * 60 + w.offset * 120);
  // The first days of 1970, where the local time can be before zero.
  for (let d = -1; d < 2; d++) for (const m of minutes) for (const s of [-1, 0, 60]) out.push(d * 86400 + (m - w.offset) * 60 + s);
  return out.filter((x) => x >= 0 && x <= TS_MAX);
};

// The interesting values for each attribute of a set of tests. `extra` holds constants seen only in the artifact.
export function pools(model, tests, extra = { ints: [], texts: [] }) {
  const nums = new Map();
  const texts = new Map();
  const bucket = (m, a) => m.get(a) ?? m.set(a, []).get(a);
  const linked = [];
  const attrs = new Set((extra.attrs ?? []).filter((a) => model.types.has(a)));
  for (const { e } of tests) {
    attrsOf(e).forEach((a) => attrs.add(a));
    if (e.op === "window") bucket(nums, "context.now").push(...aroundWindow(e));
    else if (e.op !== "has") {
      const [a, b] = [e.left, e.right];
      if (a.attr !== undefined && b.attr !== undefined) linked.push([a.attr, b.attr]);
      for (const [x, y] of [[a, b], [b, a]]) {
        if (x.attr === undefined) continue;
        const lits = y.lits ?? (y.lit === undefined ? [] : [y.lit]);
        for (const v of lits) if (typeof v === "number") bucket(nums, x.attr).push(...near(v)); else if (typeof v === "string") bucket(texts, x.attr).push(v);
      }
    }
  }
  const kind = (a) => model.types.get(a);
  const out = new Map();
  for (const a of attrs) {
    const t = kind(a);
    if (t === "bool") out.set(a, [true, false]);
    else if (t === "int" || t === "timestamp") {
      const l = [...(nums.get(a) ?? []), ...extra.ints.flatMap(near), ...(t === "timestamp" ? [BASE_NOW, 0] : [0, 1, -1, 7])];
      out.set(a, uniq(l.filter((v) => typeOk(v, t))));
    } else {
      const words = uniq([...(texts.get(a) ?? []), ...extra.texts.filter((s) => typeOk(s, "string"))]);
      if (t === "string") out.set(a, uniq([...words.flatMap(aroundText), FRESH, ""]));
      else {
        const many = words.length > 24 ? words.slice(0, 24) : words;
        out.set(a, uniq([[], [FRESH], words, [...words, FRESH], ...many.map((w) => [w]), ...many.map((w) => words.filter((x) => x !== w)), ...many.slice(0, 6).map((w) => [w, FRESH]), ...many.slice(0, 6).map((w) => aroundText(w).slice(1))]));
      }
    }
  }
  // Two attributes compared with each other must be able to be equal, one apart, or share a member.
  for (let round = 0; round < 2; round++)
    for (const [a, b] of linked) {
      const [ta, tb] = [kind(a), kind(b)];
      const give = (from, to, tf, tt) => {
        const src = out.get(from).slice(0, 40);
        const add = tf === "set" && tt === "string" ? src.flat() : tf === "string" && tt === "set" ? src.flatMap((x) => [[x], [x, FRESH]]) : tf === "set" ? src.flatMap((x) => [x, [...x, "zz"], x.slice(1)]) : typeof src[0] === "number" ? src.slice(0, 12).flatMap(near) : src;
        if (tf === "string" || tf === "set") {
          const some = uniq([...src.flat().filter(Boolean).slice(0, 3), "Ab c"]).flatMap((x) => [x, ...twist(x)]);
          add.push(...(tt === "string" ? some : some.map((x) => [x])));
        }
        out.set(to, uniq([...out.get(to), ...add.filter((v) => typeOk(v, tt === "int" || tt === "timestamp" ? tt : tt))]).slice(0, 400));
      };
      give(a, b, ta, tb);
      give(b, a, tb, ta);
    }
  return out;
}

// Turns chosen attribute values into a request. A chosen derived value becomes history entries that produce it, with
// decoys: entries just outside the time span or belonging to someone else, which must not count.
// `place` puts every entry at one end of the span: "first" and "last" count, "before" and "after" just do not. "twice" gives
// equal entries, which all count. A number gives entries that differ in that one matched field, which do not.
export function request(model, facts, action, resourceType, r, decoys = true, place) {
  const f = new Map(facts);
  const want = model.derived.filter((d) => f.get(d.name) !== undefined);
  for (const d of want) {
    if (f.get("context.now") === undefined) f.set("context.now", BASE_NOW);
    for (const m of d.match) if (f.get(m.attr) === undefined) f.set(m.attr, { string: "who", bool: true, int: 5, timestamp: BASE_NOW }[model.types.get(m.attr)]);
    if (d.plus && f.get(d.plus) === undefined) f.set(d.plus, 2);
  }
  const q = { action, resourceType, principal: {}, resource: {}, context: {} };
  for (const [a, v] of f) {
    if (v === undefined || a.startsWith("derived.")) continue;
    const i = a.indexOf(".");
    q[a.slice(0, i)][a.slice(i + 1)] = v;
  }
  if (!want.length) {
    if (model.history && r.chance(0.2)) q.history = [];
    return q;
  }
  const now = f.get("context.now");
  const other = (t, v) => (t === "string" ? `${v ?? ""}${FRESH}` : t === "bool" ? !v : (v ?? 0) + 1);
  const entry = (d, at, amount, miss) => {
    const h = { at: Math.max(0, Math.min(TS_MAX, at)) };
    for (const [k, t] of model.history) if (k !== "at") h[k] = t === "string" ? "x" : t === "bool" ? true : 1;
    for (const [i, m] of d.match.entries()) h[m.field] = i === miss ? other(model.history.get(m.field), f.get(m.attr)) : f.get(m.attr);
    if (d.kind === "sum") h[d.field] = amount;
    return h;
  };
  q.history = [];
  for (const d of want) {
    const n = f.get(d.name);
    if (place) {
      const at = { first: now - d.seconds + 1, last: now, before: now - d.seconds, after: now + 1 }[place] ?? now;
      const total = Math.max(-MAX, Math.min(MAX, n - (d.plus ? f.get(d.plus) : 0)));
      if (d.kind === "count") for (let i = 0; i < Math.min(Math.max(n, 0), 60); i++) q.history.push(entry(d, at, 0, place));
      else if (place === "twice") {
        const half = Math.trunc(total / 2);
        q.history.push(entry(d, at, half), entry(d, at, half), ...(total % 2 ? [entry(d, at, total % 2)] : []));
      } else q.history.push(entry(d, at, total, place));
      continue;
    }
    const span = [now, now - d.seconds + 1, now - Math.floor(d.seconds / 2)];
    if (d.kind === "sum") {
      let left = n - (d.plus ? f.get(d.plus) : 0);
      if (Math.abs(left) > MAX) left = 0;
      if (left && r.chance(0.5)) {
        q.history.push(entry(d, span[1], left - 1), entry(d, span[0], 1));
      } else if (left || r.chance(0.5)) q.history.push(entry(d, r.pick(span), left));
    } else for (let i = 0; i < Math.min(Math.max(n, 0), 60); i++) q.history.push(entry(d, span[i % 3], 0));
    if (decoys) {
      if (r.chance(0.5)) q.history.push(entry(d, now - d.seconds, 13));
      if (r.chance(0.5)) q.history.push(entry(d, now + 1, 17));
      for (const i of d.match.keys()) if (r.chance(0.5)) q.history.push(entry(d, span[0], 19, i));
    }
  }
  return q;
}

const pathGoals = (e, path, want, out) => {
  // What each part of the condition must be so that the test at `path` alone decides the outcome.
  if (!path.length) return;
  const [head, ...rest] = path;
  if (head === "arg") return pathGoals(e.arg, rest, want, out);
  e.args.forEach((a, i) => i !== head && out.push([a, e.op === "and"]));
  return pathGoals(e.args[head], rest, want, out);
};

export function solver(pool, r) {
  const options = (e, facts, want) => {
    if (e.op === "has") {
      if (want === undefined || !pool.has(e.attr)) return null;
      const now = facts.get(e.attr);
      return new Map(facts).set(e.attr, want ? (now ?? r.pick(pool.get(e.attr))) : undefined);
    }
    const attrs = attrsOf(e).filter((a) => pool.has(a));
    const fixed = attrs.filter((a) => facts.has(a));
    const free = attrs.filter((a) => !facts.has(a));
    for (let i = 0; i < 40; i++) {
      const t = new Map(facts);
      for (const a of i > 25 ? [...free, ...fixed] : free) t.set(a, want === undefined && r.chance(0.6) ? undefined : r.pick(pool.get(a)));
      if (value(e, seen(t)) === want) return t;
      if (!free.length && i < 25) i = 25;
    }
    return null;
  };
  const seen = (t) => ({ has: (a) => t.get(a) !== undefined, get: (a) => { const v = t.get(a); return Array.isArray(v) ? new Set(v) : v; } });
  const solve = (e, want, facts) => {
    if (value(e, seen(facts)) === want && attrsOfAll(e).every((a) => facts.has(a))) return facts;
    switch (e.op) {
      case "true": return want === true ? facts : null;
      case "false": return want === false ? facts : null;
      case "not": return solve(e.arg, want === undefined ? undefined : !want, facts);
      case "and":
      case "or": {
        const all = e.op === "and";
        if (want === all) {
          let f = facts;
          for (const a of e.args) if (!(f = solve(a, all, f))) return null;
          return f;
        }
        if (want === undefined) {
          const k = Math.floor(r.next() * e.args.length);
          let f = solve(e.args[k], undefined, facts);
          for (const [i, a] of e.args.entries()) if (f && i !== k) f = solve(a, all, f);
          return f;
        }
        return solve(r.pick(e.args), !all, facts);
      }
      default: return options(e, facts, want);
    }
  };
  return { solve, seen };
}
const attrsOfAll = (e) => leaves(e).flatMap((l) => attrsOf(l.e));

// The requests for one rule. `depth` scales the effort: 1 for every rule, more for a rule whose text looks changed.
// `only` leaves out the tests that do not read one of these attributes.
export function ruleCases(model, rule, { seed = 1, depth = 1, extra, only } = {}) {
  const r = rng(seed);
  const tests = leaves(rule.cond);
  const pool = pools(model, tests, extra);
  const attrs = [...pool.keys()];
  const { solve, seen } = solver(pool, r);
  const out = new Map();
  const other = (list, mine) => list.filter((x) => !mine.includes(x));
  const add = (facts, a = r.pick(rule.actions), t = r.pick(rule.resourceTypes)) => {
    const q = request(model, facts, a, t, r);
    out.set(JSON.stringify(q), q);
  };
  const attempt = (want, tries = 12) => {
    for (let i = 0; i < tries; i++) {
      const f = solve(rule.cond, want, new Map());
      if (f && value(rule.cond, seen(f)) === want) return f;
    }
    return null;
  };
  const bases = [];
  for (let i = 0; i < 2 * depth; i++)
    for (const want of [true, false, undefined]) {
      const f = attempt(want);
      if (f) bases.push([want, f]);
    }
  const yes = bases.find(([w]) => w === true)?.[1] ?? bases[0]?.[1] ?? new Map();
  for (const [, f] of bases) add(f);
  // Scope: inside and just outside.
  const cap = (l, n) => (l.length <= n ? l : [...l].sort(() => r.next() - 0.5).slice(0, n));
  for (const a of cap(rule.actions, 8 * depth)) add(yes, a);
  for (const t of cap(rule.resourceTypes, 8 * depth)) add(yes, undefined, t);
  for (const a of cap(other(model.actions, rule.actions), 6 * depth)) add(yes, a);
  for (const t of cap(other(model.resourceTypes, rule.resourceTypes), 6 * depth)) add(yes, undefined, t);
  // Each test on its own.
  for (const { e, path } of tests) {
    if (only && !attrsOf(e).some((a) => only.has(a))) continue;
    const goals = [];
    pathGoals(rule.cond, path, true, goals);
    for (let round = 0; round < depth; round++) {
      let f = null;
      for (let i = 0; i < 10 && !f; i++) {
        f = new Map();
        for (const [g, want] of goals) if (f && !(f = solve(g, want, f))) break;
      }
      const base = f ?? yes;
      const mine = attrsOf(e);
      if (mine.length === 1) for (const v of [undefined, ...cap(pool.get(mine[0]), 60 * depth)]) add(new Map(base).set(mine[0], v));
      else {
        for (const [x, y] of [mine, [...mine].reverse()]) for (const v of [undefined, ...cap(pool.get(x), 12 * depth)]) add(new Map(base).set(x, v));
        const vals = mine.map((x) => pool.get(x));
        for (let i = 0; i < 24 * depth; i++) add(new Map(base).set(mine[0], r.pick(vals[0])).set(mine[1], r.pick(vals[1])));
        const both = pool.get(mine[0]).filter((v) => pool.get(mine[1]).some((w) => JSON.stringify(v) === JSON.stringify(w)));
        for (const v of cap(both, 6 * depth)) add(new Map(base).set(mine[0], v).set(mine[1], v));
        add(new Map(base).set(mine[0], undefined).set(mine[1], undefined));
      }
      // A member that decides, far down a long list, and lists that repeat themselves.
      for (const x of mine) if (model.types.get(x) === "set") for (const v of [base.get(x) ?? [], ...cap(pool.get(x), 4)]) {
        const long = Array.from({ length: 12 }, (_, i) => `${FRESH}${i}`);
        for (const l of [[...long, ...v], [...v, ...long], [...v, ...v], [...v].reverse()]) add(new Map(base).set(x, l));
      }
      // Two members that pull different ways, and members that repeat, in every order: with the words of a changed text.
      if (extra) for (const x of mine) if (model.types.get(x) === "set") {
        const own = pool.get(x).flat();
        const words = uniq([...cap(uniq(own.filter((v) => !(extra.texts ?? []).includes(v))), 3), ...cap(extra.texts ?? [], 5), FRESH]);
        for (const v of words) for (const w of words) if (v !== w) for (const l of [[v, w], [v, v, w], [v, w, w], [v, w, v], [v, v, v]]) add(new Map(base).set(x, l));
      }
      // A total has no value when the history or anything it is matched against is missing.
      // An engine that forgets this gets the empty total, 0 or the attribute that is added, so that takes telling values.
      for (const x of mine) if (x.startsWith("derived.")) for (const v of [base.get(x) ?? 1, ...mine.map((y) => base.get(y)), ...cap(pool.get(x), 5)]) {
        const d = model.derived.find((y) => y.name === x);
        if (!Number.isSafeInteger(v)) continue;
        for (const same of mine.length > 1 ? [[], mine.filter((y) => y !== x && typeOk(v, model.types.get(y)))] : [[]]) {
          const q = request(model, new Map([...base, ...same.map((y) => [y, v]), [x, v], ...(d.plus && typeOk(v, model.types.get(d.plus)) ? [[d.plus, v]] : [])]), r.pick(rule.actions), r.pick(rule.resourceTypes), r, false);
          const { history: _, ...none } = q;
          for (const v of [none, { ...q, history: [] }]) out.set(JSON.stringify(v), v);
          for (const need of ["context.now", ...d.match.map((m) => m.attr), d.plus].filter(Boolean)) {
            const [p, k] = [need.slice(0, need.indexOf(".")), need.slice(need.indexOf(".") + 1)];
            const { [k]: _, ...rest } = q[p];
            for (const v of [{ ...q, [p]: rest }, { ...none, [p]: rest }]) out.set(JSON.stringify(v), v);
          }
        }
      }
      // The two ends of the time span of a sum or count, each deciding the test by itself.
      for (const x of mine) if (x.startsWith("derived.")) {
        const { plus, match } = model.derived.find((d) => d.name === x);
        const says = (v) => value(e, seen(new Map(base).set(x, v)));
        const none = says(plus ? (base.get(plus) ?? 2) : 0);
        const flips = pool.get(x).filter((v) => says(v) !== none).sort((a, b) => Math.abs(a) - Math.abs(b)).slice(0, 3);
        for (const v of flips) for (const place of ["first", "last", "before", "after", "twice", ...match.keys()]) {
          const q = request(model, new Map(base).set(x, v), r.pick(rule.actions), r.pick(rule.resourceTypes), r, false, place);
          out.set(JSON.stringify(q), q);
        }
        // For a changed text: entries with a near twin (someone else's, one second older, or the same again), which must not
        // change what the first one counts, and a total that decides by itself while the attribute added to it is missing.
        if (extra) for (const v of flips) {
          const facts = new Map(base).set(x, v);
          const one = (f) => request(model, f, r.pick(rule.actions), r.pick(rule.resourceTypes), r, false, "last");
          const q = one(facts);
          const own = q.history ?? [];
          const differ = (h, k) => ({ ...h, [k]: typeof h[k] === "string" ? `${h[k]}${FRESH}` : typeof h[k] === "boolean" ? !h[k] : h[k] > 0 ? h[k] - 1 : h[k] + 1 });
          for (const k of [null, ...model.history.keys()]) {
            const twins = own.map((h) => (k ? differ(h, k) : { ...h }));
            for (const history of [[...own, ...twins], [...twins, ...own], own.flatMap((h, i) => [h, twins[i]])]) out.set(JSON.stringify({ ...q, history }), { ...q, history });
          }
          // Entries equal in everything, at and before the present, that decide only when each of them counts.
          if (own.length) {
            const { kind, field } = model.derived.find((d) => d.name === x);
            const total = kind === "sum" ? own.reduce((n, h) => n + h[field], 0) : own.length;
            const row = kind === "sum" ? { ...own[0], [field]: Math.sign(total) * Math.ceil(Math.abs(total) / 2) } : own[0];
            for (const back of [0, 1]) {
              const history = Array.from({ length: kind === "sum" ? 2 : total }, () => ({ ...row, at: row.at - back }));
              out.set(JSON.stringify({ ...q, history }), { ...q, history });
            }
          }
          if (plus) {
            const p = one(new Map(facts).set(plus, 0));
            const [ns, k] = [plus.slice(0, plus.indexOf(".")), plus.slice(plus.indexOf(".") + 1)];
            const { [k]: _, ...rest } = p[ns];
            out.set(JSON.stringify({ ...p, [ns]: rest }), { ...p, [ns]: rest });
          }
        }
        // Texts that look alike but are not equal: one's own entries count, the other's do not.
        for (const [i, m] of match.entries()) if (model.history.get(m.field) === "string") for (const [one, two] of TWINS) for (const [mine2, theirs] of [[one, one], [one, two], [two, one]]) for (const v of flips.slice(0, 1)) {
          const q = request(model, new Map(base).set(x, v).set(m.attr, mine2), r.pick(rule.actions), r.pick(rule.resourceTypes), r, false, "last");
          for (const h of q.history ?? []) if (h[m.field] === mine2) h[m.field] = theirs;
          out.set(JSON.stringify(q), q);
        }
      }
      for (const want of [true, false, undefined]) {
        const g = solve(e, want, new Map([...base].filter(([k]) => !mine.includes(k))));
        if (g) add(g);
      }
    }
  }
  // The rule would fire, but the request is malformed: nothing may fire.
  for (const f of new Set([yes, ...bases.filter(([w]) => w !== false).slice(0, 3).map(([, x]) => x)]))
    for (const more of [{ extra: 1 }, model.history ? { history: [{}] } : { history: [] }]) {
      const q = { ...request(model, f, r.pick(rule.actions), r.pick(rule.resourceTypes), r), ...more };
      out.set(JSON.stringify(q), q);
    }
  // The same with a running total that leaves the range, above or below: that too makes a request malformed.
  const sums = model.derived.filter((d) => d.kind === "sum");
  for (const d of new Set([...sums.filter((x) => pool.has(x.name)), ...sums.slice(0, 3)])) for (const n of [MAX, -MAX]) {
    const facts = new Map(yes);
    if (facts.get(d.name) === undefined) facts.set(d.name, 0);
    const q = request(model, facts, r.pick(rule.actions), r.pick(rule.resourceTypes), r, false);
    const now = q.context.now;
    const row = Object.fromEntries([...model.history].map(([k, t]) => [k, t === "string" ? "x" : t === "bool" ? true : 1]));
    for (const m of d.match) row[m.field] = q[m.attr.split(".")[0]][m.attr.split(".")[1]];
    for (let i = 0; i < 3; i++) q.history.push({ ...row, at: now, [d.field]: n });
    out.set(JSON.stringify(q), q);
  }
  // Every attribute missing in turn, and all of them.
  for (const a of attrs) add(new Map(yes).set(a, undefined));
  add(new Map());
  // Attributes and constants that the artifact brings in and the rule does not have: a rule may listen to something it
  // should ignore, alone or together with others.
  const foreign = extra?.attrs?.filter((a) => pool.has(a)) ?? [];
  if (foreign.length) {
    const special = new Map(attrs.map((a) => [a, pool.get(a).filter((v) => (Array.isArray(v) ? v : [v]).some((x) => extra.ints.includes(x) || extra.texts.includes(x)))]));
    const value2 = (a) => (r.chance(0.08) ? undefined : special.get(a).length && r.chance(0.7) ? r.pick(special.get(a)) : r.pick(pool.get(a)));
    const some = bases.length ? bases.map(([, f]) => f) : [new Map()];
    for (const a of foreign) for (const v of [undefined, ...cap(pool.get(a), 40)]) for (const f of cap(some, 4)) add(new Map(f).set(a, v));
    for (let i = 0; i < 250 * depth; i++) {
      const f = new Map(r.pick(some));
      for (const a of i % 2 ? foreign : cap(attrs, 3)) f.set(a, value2(a));
      add(f);
    }
  }
  // Derived values: vary what they are matched on.
  for (const d of model.derived) if (pool.has(d.name)) for (const need of ["context.now", ...d.match.map((m) => m.attr), d.plus].filter(Boolean)) {
    const q = request(model, yes, r.pick(rule.actions), r.pick(rule.resourceTypes), r);
    const [ns, k] = need.split(".");
    delete q[ns][k];
    out.set(JSON.stringify(q), q);
  }
  // Everything, when the whole space is small; otherwise a sample of it.
  const size = attrs.reduce((n, a) => n * (pool.get(a).length + 1), 1);
  const limit = depth > 1 ? 4000 * depth : 60;
  if (size <= limit) {
    const walk = (i, f) => {
      if (i === attrs.length) return add(f);
      for (const v of [undefined, ...pool.get(attrs[i])]) walk(i + 1, new Map(f).set(attrs[i], v));
    };
    walk(0, new Map());
  } else for (let i = 0; i < (depth > 1 ? limit / 4 : 12); i++) add(new Map(attrs.map((a) => [a, r.chance(0.12) ? undefined : r.pick(pool.get(a))])));
  return [...out.values()];
}

// Requests that test the reader: every kind of malformed request, and the last good value beside each bad one.
export function readerCases(model, { seed = 1, extra = { ints: [], texts: [] } } = {}) {
  const r = rng(seed);
  const a = model.actions[0];
  const t = model.resourceTypes[0];
  const out = [];
  const add = (q) => out.push(q);
  const BROKEN = ["\u0000", "a\u0000b", "\uFFFD", "a\uFFFD", "\ud800", "x\udfff", "\ude00\ud83d", ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(0xd820 + 64 * i))];
  const GOOD = ["", "\u0001", "\uFFFC", "😀", "\ud7ff\ue000", "NULL", "'", '"', "\\", "\\ud800", "\\u0000"];
  const edge = (t2) => (t2 === "int" ? [MAX, -MAX, MAX + 1, -MAX - 1, 2 ** 63, -(2 ** 64), 1e300] : [0, -1, TS_MAX, TS_MAX + 1]);
  const values = (kind) => [
    null, true, false, 0, 1, 1.5, -0.5, "", "1", "true", [], ["a"], [1], ["a", null], ["a", "b", 1], [["a"]], ["a", "a"], {}, { a: 1 },
    ...(kind === "int" || kind === "timestamp" ? [...edge(kind), ...extra.ints.flatMap(near)] : []),
    ...(kind === "string" ? [...BROKEN, ...GOOD] : kind === "set" ? [...BROKEN, ...GOOD].flatMap((s) => [[s], ["a", s]]) : []),
  ];
  add({ action: a, resourceType: t });
  add({ action: a, resourceType: t, principal: {}, resource: {}, context: {} });
  for (const [name, kind] of model.base) {
    const [ns, k] = name.split(".");
    for (const v of values(kind)) add({ action: a, resourceType: t, [ns]: { [k]: v } });
    for (const n2 of ["principal", "resource", "context"]) if (!model.base.has(`${n2}.${k}`)) add({ action: a, resourceType: t, [n2]: { [k]: "a" } });
  }
  for (const v of [null, [], {}, "x", 1, true]) add(v);
  for (const [k, list] of [["action", model.actions], ["resourceType", model.resourceTypes]]) {
    for (const v of [undefined, null, "", 0, true, [list[0]], { a: 1 }, "none", `${list[0]} `, list[0].toUpperCase(), list[0].toLowerCase()]) add({ action: a, resourceType: t, [k]: v });
  }
  for (const x of model.actions.slice(0, 60)) add({ action: x, resourceType: t });
  for (const x of model.resourceTypes.slice(0, 60)) add({ action: a, resourceType: x });
  for (const ns of ["principal", "resource", "context"]) for (const v of [null, [], ["a"], "", "x", 0, 1, true, false, { not_declared: 1 }, { not_declared: null }, { __proto__x: 1 }, JSON.parse('{"__proto__":1}')]) add({ action: a, resourceType: t, [ns]: v });
  for (const k of ["extra", "Action", "id", "constructor"]) add({ action: a, resourceType: t, [k]: 1 });
  // Names that only the artifact knows: it may accept an action, a field or an attribute that the rules do not declare.
  const names = uniq([...extra.texts, ...extra.texts.flatMap((x) => x.split(/[^A-Za-z0-9_]+/)), ...(extra.names ?? [])]).filter((x) => x && typeOk(x, "string")).slice(0, 80);
  const kinds = [true, 1, "a", ["a"], null, BASE_NOW];
  for (const n of names) {
    if (!model.actions.includes(n)) add({ action: n, resourceType: t });
    if (!model.resourceTypes.includes(n)) add({ action: a, resourceType: n });
    if (!["action", "resourceType", "principal", "resource", "context", "history"].includes(n)) for (const v of [1, "a", {}]) add({ action: a, resourceType: t, [n]: v });
    for (const ns of ["principal", "resource", "context"]) if (!model.base.has(`${ns}.${n}`)) for (const v of kinds) add({ action: a, resourceType: t, [ns]: JSON.parse(`{${JSON.stringify(n)}:${JSON.stringify(v)}}`) });
    if (model.history && !model.history.has(n)) for (const v of kinds) add({ action: a, resourceType: t, history: [{ ...Object.fromEntries([...model.history].map(([k, x]) => [k, { string: "x", int: 1, bool: true, timestamp: BASE_NOW }[x]])), [n]: v }] });
  }
  const h = model.history;
  if (!h) for (const v of [null, [], [{ at: 1 }]]) add({ action: a, resourceType: t, history: v });
  else {
    const good = (over = {}) => {
      const o = {};
      for (const [k, kind] of h) o[k] = { string: "x", int: 1, bool: true, timestamp: BASE_NOW }[kind];
      return { ...o, ...over };
    };
    const without = (k) => Object.fromEntries(Object.entries(good()).filter(([x]) => x !== k));
    const H = (list, more = {}) => add({ action: a, resourceType: t, history: list, ...more });
    for (const v of [null, {}, "", "x", 0, true, [null], [1], ["x"], [[]], [{}], [good()], [good(), null], [good({ extra: 1 })]]) H(v);
    for (const n of [999, 1000, 1001, 1002]) H(Array(n).fill(good()));
    for (const [k, kind] of h) {
      H([without(k)]);
      H([{ ...without(k), other: 1 }]);
      for (const v of values(kind)) H([good(), good({ [k]: v })]);
    }
    for (const d of model.derived) {
      const facts = new Map([["context.now", BASE_NOW]]);
      for (const m of d.match) facts.set(m.attr, { string: "x", bool: true, int: 1, timestamp: BASE_NOW }[model.types.get(m.attr)]);
      if (d.plus) facts.set(d.plus, 0);
      const base = request(model, facts, a, t, r);
      if (d.kind === "sum") {
        const row = (n, over = {}) => ({ ...good(), ...Object.fromEntries(d.match.map((m) => [m.field, facts.get(m.attr)])), at: BASE_NOW, [d.field]: n, ...over });
        const totals = [[MAX], [MAX, 1], [MAX, 1, -1], [-MAX], [-MAX, -1], [MAX, MAX, -MAX], [MAX - 1, 1], Array(20).fill(MAX), [MAX, 1, 1, -1], [-MAX, -1, -1, 1], [MAX, 1, 1, -2]];
        for (const list of totals) add({ ...base, history: list.map((n) => row(n)) });
        // Whether one entry counts shows here even when no rule reads the total: it takes the total over the limit or back.
        const other = { string: "y", bool: false, int: 2, timestamp: BASE_NOW + 1 };
        const odd = [d.seconds - 1, d.seconds, d.seconds + 1, 0, -1].map((back) => ({ at: BASE_NOW - back }));
        for (const [f, kind] of h) if (f !== "at" && f !== d.field) odd.push({ [f]: other[kind] });
        for (const m of d.match) if (h.get(m.field) === "string") odd.push({ [m.field]: "X" }, { [m.field]: "x " }, { [m.field]: "" });
        for (const over of odd) for (const list of [[row(MAX), row(1, over)], [row(MAX), row(1), row(-1, over)], [row(1, over), row(MAX)]]) add({ ...base, history: list });
        if (d.plus) {
          const [ns, k] = d.plus.split(".");
          for (const p of [1, 0, -1]) for (const n of [MAX, -MAX]) add({ ...base, [ns]: { ...base[ns], [k]: p }, history: [row(n)] });
        }
      }
    }
  }
  return out;
}

// Requests in which two rules of opposite effect both apply, so that the way decisions are combined shows.
export function pairCases(model, { seed = 1, count = 200 } = {}) {
  const r = rng(seed);
  const permits = model.rules.filter((x) => x.effect === "permit");
  const forbids = model.rules.filter((x) => x.effect === "forbid");
  const out = [];
  for (let i = 0; i < count && permits.length && forbids.length; i++) {
    const p = r.pick(permits);
    const near2 = forbids.filter((f) => f.actions.some((a) => p.actions.includes(a)) && f.resourceTypes.some((t) => p.resourceTypes.includes(t)));
    if (!near2.length) continue;
    const f = r.pick(near2);
    const pool = pools(model, [...leaves(p.cond), ...leaves(f.cond)]);
    const { solve } = solver(pool, r);
    const a = r.pick(f.actions.filter((x) => p.actions.includes(x)));
    const t = r.pick(f.resourceTypes.filter((x) => p.resourceTypes.includes(x)));
    for (const want of [true, false]) {
      const s = solve(p.cond, true, new Map());
      const both = s && solve(f.cond, want, s);
      if (both) out.push(request(model, both, a, t, r));
    }
  }
  return out;
}

// Requests in which many rules fire at once: several permits and no forbid, one forbid among them, or several.
export function crowdCases(model, { seed = 1, count = 60 } = {}) {
  const r = rng(seed);
  const out = [];
  const places = new Map();
  for (const x of model.rules) for (const a of x.actions) for (const t of x.resourceTypes) {
    const k = JSON.stringify([a, t]);
    if (places.size < 4000 || places.has(k)) (places.get(k) ?? places.set(k, []).get(k)).push(x);
  }
  const busy = [...places].filter(([, l]) => l.length > 1).sort((x, y) => y[1].length - x[1].length);
  for (let i = 0; i < count && busy.length; i++) {
    const [k, all] = i % 2 ? r.pick(busy) : busy[Math.floor(i / 2) % Math.min(busy.length, 10)];
    const [a, t] = JSON.parse(k);
    const mixed = [...all].sort(() => r.next() - 0.5);
    const permits = mixed.filter((x) => x.effect === "permit").slice(0, 12);
    const forbids = mixed.filter((x) => x.effect === "forbid").slice(0, 12);
    const fire = [0, 1, 2, 12][i % 4];
    const { solve } = solver(pools(model, [...permits, ...forbids].flatMap((x) => leaves(x.cond))), r);
    let facts = new Map();
    const goals = [...forbids.slice(0, fire).map((x) => [x, true]), ...(i % 3 ? permits.map((x) => [x, true]) : []), ...forbids.slice(fire).map((x) => [x, false]), ...(i % 3 ? [] : permits.map((x) => [x, true]))];
    for (const [x, want] of goals) facts = solve(x.cond, want, facts) ?? facts;
    out.push(request(model, facts, a, t, r));
  }
  return out;
}

// Texts that every engine must refuse, wherever they stand.
// The given requests again with entries in their history, for a changed text that reads the history where the approved
// rules do not: none, some that count, some of someone else, near twins, and the added attribute missing.
export function historyCases(model, bases, { seed = 1, lengths = [] } = {}) {
  const r = rng(seed);
  const out = new Map();
  const add = (q) => out.set(JSON.stringify(q), q);
  const differ = (v) => (typeof v === "string" ? `${v}${FRESH}` : typeof v === "boolean" ? !v : v > 0 ? v - 1 : v + 1);
  for (const b of bases) {
    add({ ...b, history: [] });
    // Exactly as many entries as a new constant says, all of them long ago.
    const row = Object.fromEntries([...model.history].map(([k, t]) => [k, t === "string" ? "x" : t === "bool" ? true : 1]));
    for (const n of lengths) add({ ...b, history: Array.from({ length: n }, () => ({ at: 1, ...row })) });
    for (const d of model.derived) for (const n of [1, 7]) {
      const facts = new Map([[d.name, n + 2]]);
      for (const x of [...d.match.map((m) => m.attr), "context.now", ...(d.plus ? [d.plus] : [])]) {
        const [p, k] = [x.slice(0, x.indexOf(".")), x.slice(x.indexOf(".") + 1)];
        if (b[p]?.[k] !== undefined && typeOk(b[p][k], model.types.get(x))) facts.set(x, b[p][k]);
      }
      if (d.plus) facts.set(d.plus, 2);
      const h = request(model, facts, b.action, b.resourceType, r, false, "last");
      const q = { ...b, history: h.history };
      for (const p of ["principal", "resource", "context"]) if (Object.keys(h[p]).length) q[p] = { ...b[p], ...h[p] };
      const lists = [h.history, [...h.history, ...h.history]];
      for (const k of model.history.keys()) {
        const twins = h.history.map((x) => ({ ...x, [k]: differ(x[k]) }));
        lists.push(twins, [...h.history, ...twins], [...twins, ...h.history]);
      }
      for (const history of lists) {
        add({ ...q, history });
        if (!d.plus) continue;
        const [p, k] = [d.plus.slice(0, d.plus.indexOf(".")), d.plus.slice(d.plus.indexOf(".") + 1)];
        const { [k]: _, ...rest } = q[p];
        add({ ...q, [p]: rest, history });
      }
    }
  }
  return [...out.values()];
}

// Raw lines, each malformed: one number of a small or a full request is too large for any engine, or no number at all.
export function wildNumbers(model) {
  const number = (t) => t === "int" || t === "timestamp";
  const good = (t) => (t === "string" ? "x" : t === "bool" ? true : t === "set" ? ["x"] : 1);
  const small = { action: model.actions[0], resourceType: model.resourceTypes[0] };
  const full = structuredClone(small);
  for (const [a, t] of model.types) if (!a.startsWith("derived.") && !a.startsWith("time.")) (full[a.slice(0, a.indexOf("."))] ??= {})[a.slice(a.indexOf(".") + 1)] = good(t);
  const row = Object.fromEntries([...(model.history ?? [])].map(([k, t]) => [k, good(t)]));
  const HOLE = "\u0001";
  const lines = [];
  for (const [a, t] of model.types) if (number(t) && !a.startsWith("derived.") && !a.startsWith("time.")) {
    const [p, k] = [a.slice(0, a.indexOf(".")), a.slice(a.indexOf(".") + 1)];
    for (const q of [small, full]) lines.push({ ...q, [p]: { ...q[p], [k]: HOLE } });
  }
  for (const [k, t] of model.history ?? []) if (number(t)) for (const q of [small, full]) for (const before of [[], [row]]) lines.push({ ...q, history: [...before, { ...row, [k]: HOLE }] });
  return lines.flatMap((q) => ["1e400", "-1e400", "NaN", "Infinity", "-Infinity"].map((n) => JSON.stringify(q).replace(JSON.stringify(HOLE), n)));
}

export const isBroken = (q) => /[\u0000\uFFFD]|\\u0000|\\ud[89a-f]/i.test(JSON.stringify(q));

// The same request in other JSON text: 3 as 3.0, 3e0 or 30e-1, letters as escapes, keys in another order, more space.
export function respell(q, style) {
  const [gap, colon] = style % 2 ? [" ", " : "] : ["", ":"];
  const text = (s) => (style >= 3 ? `"${Array.from({ length: s.length }, (_, i) => `\\u${s.charCodeAt(i).toString(16).padStart(4, "0")[style === 4 ? "toUpperCase" : "toString"]()}`).join("")}"` : JSON.stringify(s));
  const go = (v) => {
    if (typeof v === "string") return text(v);
    if (typeof v === "number" && Number.isSafeInteger(v)) return v === 0 && style === 2 ? "-0" : [`${v}.0`, `${v}e0`, `${v}0e-1`, `${v}.000`, `${v}`][style];
    if (Array.isArray(v)) return `[${gap}${v.map(go).join(`,${gap}`)}${gap}]`;
    if (v && typeof v === "object") return `{${gap}${Object.entries(v).filter(([, x]) => x !== undefined).reverse().map(([k, x]) => text(k) + colon + go(x)).join(`,${gap}`)}${gap}}`;
    return JSON.stringify(v);
  };
  return go(q);
}

// Requests in which one rule alone decides: for a permit rule no forbid fires, for a forbid rule a permit fires as well.
export function aloneCases(model, { seed = 1, count = 300 } = {}) {
  const r = rng(seed);
  const out = [];
  const list = model.rules.length <= count ? model.rules : [...model.rules].sort(() => r.next() - 0.5).slice(0, count);
  const meets = (x, a, t) => x.actions.includes(a) && x.resourceTypes.includes(t);
  for (const rule of list) for (let round = 0; round < 2; round++) {
    const a = r.pick(rule.actions);
    const t = r.pick(rule.resourceTypes);
    const near2 = model.rules.filter((x) => x !== rule && meets(x, a, t));
    const forbids = near2.filter((x) => x.effect === "forbid").slice(0, 60);
    const permits = near2.filter((x) => x.effect === "permit");
    const other = rule.effect === "forbid" && permits.length ? [r.pick(permits)] : [];
    const { solve, seen } = solver(pools(model, [rule, ...other, ...forbids].flatMap((x) => leaves(x.cond))), r);
    let best;
    for (let i = 0; i < 12; i++) {
      let facts = new Map();
      for (const [x, want] of [[rule, true], ...other.map((y) => [y, true]), ...forbids.map((y) => [y, false])]) facts = solve(x.cond, want, facts) ?? facts;
      const left = forbids.filter((x) => value(x.cond, seen(facts)) !== false).length + (value(rule.cond, seen(facts)) === true ? 0 : 100);
      if (!best || left < best.left) best = { left, facts };
      if (!left) break;
    }
    out.push(request(model, best.facts, a, t, r));
  }
  return out;
}

// The request attributes a test depends on, through a total as well.
const reads = (model, e) => attrsOf(e).flatMap((a) => {
  const d = model.derived.find((x) => x.name === a);
  return d ? ["context.now", ...d.match.map((m) => m.attr), d.plus].filter(Boolean) : [a];
});

// Requests aimed at a condition somebody wrote into the artifact, such as "when the state is alpha, forget the owner".
// `near` says which constants stand next to which attribute on the changed lines. Known requests are bent to meet them, and
// those are kept whose answer would change if one of these attributes were lost or replaced. `answerOf` is the reference.
export function bentCases(model, bases, near, answerOf, { seed = 1, keep = 5000 } = {}) {
  const r = rng(seed);
  const names = [...near.keys()].filter((a) => model.base.has(a));
  if (!names.length || !bases.length) return [];
  const spare = { string: ["", "a", "alpha", FRESH], bool: [true, false], int: [0, 1, 5, -1, MAX], timestamp: [0, BASE_NOW], set: [[], ["a"], ["alpha"], [FRESH]] };
  const fits = new Map(names.map((a) => {
    const t = model.base.get(a);
    const l = [...near.get(a)].flatMap((v) => (typeof v === "number" ? [v, v + 1, v - 1] : [v]));
    return [a, t === "bool" ? [true, false] : t === "set" ? l.filter((v) => typeof v === "string").flatMap((v) => [[v], [v, FRESH]]) : l.filter((v) => typeOk(v, t))];
  }));
  const parts = (a) => [a.slice(0, a.indexOf(".")), a.slice(a.indexOf(".") + 1)];
  const isPart = (v) => v === undefined || (v !== null && typeof v === "object" && !Array.isArray(v));
  const get = (q, a) => { const [p, k] = parts(a); return q[p] && Object.hasOwn(q[p], k) ? q[p][k] : undefined; };
  const put = (q, a, v) => {
    const [p, k] = parts(a);
    const { [k]: _, ...rest } = q[p] ?? {};
    const next = { ...rest };
    if (v !== undefined) Object.defineProperty(next, k, { value: v, enumerable: true, configurable: true, writable: true });
    // Moving the clock moves the history along, so that the totals stay what they were.
    const by = a === "context.now" && typeof v === "number" && typeof q[p]?.[k] === "number" ? v - q[p][k] : 0;
    const history = by && Array.isArray(q.history) ? { history: q.history.map((h) => ({ ...h, at: Math.max(0, Math.min(TS_MAX, h.at + by)) })) } : {};
    return { ...q, [p]: next, ...history };
  };
  const isSound = (q) => ["principal", "resource", "context"].every((p) => isPart(q?.[p])) && !(q?.history?.length > 40) && JSON.parse(answerOf(q))[1] === "ok";
  const sound = bases.filter(isSound);
  if (!sound.length) return [];
  const tells = (q, a, v) => JSON.stringify(v) !== JSON.stringify(get(q, a)) && answerOf(put(q, a, v)) !== answerOf(q);
  // An equal share for each attribute and each value it may be replaced by, so that one which nearly always matters does
  // not crowd out the others. First the requests where that change alone decides, then those with the others bent.
  const [telling, rest] = [[], []];
  const swaps = new Map(names.map((a) => [a, uniq([undefined, ...fits.get(a).slice(0, 8), r.pick(spare[model.base.get(a)])])]));
  const share = Math.ceil(keep / [...swaps.values()].reduce((n, l) => n + l.length, 0));
  for (const a of names) {
    // The rules that read it, each test of theirs that does so on its own.
    const readers = model.rules.filter((x) => leaves(x.cond).some(({ e }) => reads(model, e).includes(a)));
    const only = new Set([a, ...model.derived.filter((d) => d.plus === a || d.match.some((m) => m.attr === a)).map((d) => d.name)]);
    const aimed = [...readers].sort(() => r.next() - 0.5).slice(0, 6).flatMap((x, i) => ruleCases(model, x, { seed: seed + i, depth: 4, only })).filter(isSound).sort(() => r.next() - 0.5);
    for (const v of swaps.get(a)) {
      const start = [];
      for (let i = 0; i < 2500 && start.length < 60; i++) {
        const q = i < aimed.length && i % 4 ? aimed[i] : r.pick(sound);
        if (tells(q, a, v)) start.push(q);
      }
      for (let i = 0, left = share; i < 4 * share && left > 0; i++) {
        let q = start.length ? r.pick(start) : r.pick(sound);
        for (const b of names) {
          const x = r.next();
          if (fits.get(b).length && x < (b === a ? 0.3 : 0.9)) q = put(q, b, r.pick(fits.get(b)));
          else if (x > 0.97) q = put(q, b, undefined);
        }
        if (start.length && tells(q, a, v)) left -= telling.push(q) > 0;
        else if (rest.length < keep / 3 && r.chance(0.3)) rest.push(q);
        else if (!start.length && rest.length >= keep / 3) break;
      }
    }
  }
  return [...telling, ...rest];
}

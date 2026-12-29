// What a correct guide reader, marking and gate do, worked out a second time in plain JavaScript without a database, a
// compiler or a policy. check.mjs compares the real modules with this. It shares no code with them: only the auditor's
// name folding and link walking are used. Keep it free of imports from guide.mjs, marking.mjs and gate.mjs.
import { Links, plainName } from "./audit.mjs";

const LONG = { UNCLASSIFIED: 0, CONFIDENTIAL: 1, SECRET: 2, "TOP SECRET": 3 };
const SHORT = { U: 0, C: 1, S: 2, TS: 3 };
export const levelNumber = (x) => {
  const t = String(x).trim().toUpperCase();
  return SHORT[t] ?? LONG[t] ?? null;
};
const set = (l) => [...new Set(l)].sort();
const goodText = (s) => typeof s === "string" && ![...s].some((c) => c === "\u0000" || c === "\uFFFD" || (c.length === 1 && c >= "\uD800" && c <= "\uDFFF"));
const object = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const LAST = "9999-12-31";
export function realDate(s) {
  if (typeof s !== "string") return false;
  const m = /^(\d\d\d\d)-(\d\d)-(\d\d)$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = m.slice(1).map(Number);
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return mo >= 1 && mo <= 12 && d >= 1 && d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
}
export function yearsOn(date, years) {
  const y = String(Number(date.slice(0, 4)) + years).padStart(4, "0");
  return date.slice(5) === "02-29" && !realDate(`${y}-02-29`) ? `${y}-03-01` : `${y}${date.slice(4)}`;
}

// ---- markings, always in one tidy form ----
export const empty = () => ({ level: 0, release: null, noforn: false, controls: [], cui: [], declassify: null, codes: [] });
export const tidy = (m) => m && { level: m.level, release: m.release && [...m.release].sort(), noforn: m.noforn, controls: [...m.controls].sort(), cui: [...m.cui].sort(), declassify: m.declassify, codes: [...m.codes].sort() };
export function highest(list) {
  const out = empty();
  for (const m of list) {
    if (m.level > out.level) out.level = m.level;
    if (m.release) out.release = out.release ? out.release.filter((c) => m.release.includes(c)) : [...m.release].sort();
    if (m.noforn) out.noforn = true;
    for (const k of ["controls", "cui", "codes"]) out[k] = set([...out[k], ...m[k]]);
    if (m.declassify && (!out.declassify || m.declassify > out.declassify)) out.declassify = m.declassify;
  }
  return out;
}
export function sourceMarking(m) {
  if (!object(m)) return null;
  if (Object.keys(m).some((k) => !["level", "release", "noforn", "controls", "cui", "declassify", "codes"].includes(k))) return null;
  const x = { ...empty(), ...m };
  const words = (l) => Array.isArray(l) && l.every((s) => typeof s === "string" && s !== "");
  if (![0, 1, 2, 3].includes(x.level) || ![true, false].includes(x.noforn) || !words(x.controls) || !words(x.cui) || !words(x.codes)) return null;
  if (x.release !== null && !words(x.release)) return null;
  if (x.declassify === null ? x.level > 0 : !realDate(x.declassify)) return null;
  const release = x.noforn || (x.level > 0 && x.release === null) ? ["USA"] : x.release && set(x.release);
  return { ...x, release, controls: set(x.controls), cui: set(x.cui), codes: set(x.codes) };
}
export function texts(m) {
  const end = [];
  if (m.level) end.push(...m.cui);
  end.push(...m.controls);
  const others = (m.release ?? []).filter((c) => c !== "USA");
  const foreign = !m.noforn && m.release !== null && m.release.length > 1 ? [`REL TO USA, ${others.join(", ")}`] : [];
  const open = m.level === 0 && m.cui.length > 0;
  return {
    banner: [open ? m.cui.join("/") : Object.keys(LONG)[m.level], ...end, ...(m.noforn ? ["NOFORN"] : foreign)].join("//"),
    portion: `(${[open ? "CUI" : Object.keys(SHORT)[m.level], ...end, ...(m.noforn ? ["NF"] : foreign)].join("//")})`,
    declassifyOn: m.level === 0 ? null : [...m.codes, ...(m.declassify === LAST ? [] : [m.declassify.split("-").join("")])].join(", "),
  };
}

// ---- the guide ----
function limits(x) {
  const level = levelNumber(x.level);
  const noforn = x.release === "NOFORN";
  return { level, noforn, release: noforn ? ["USA"] : x.release ? set(x.release) : level ? ["USA"] : null, controls: set(x.controls ?? []), cui: set(x.cui ?? []), d: level ? x.declassify : null };
}
const markOf = (l, date) => ({ level: l.level, noforn: l.noforn, release: l.release, controls: l.controls, cui: l.cui, declassify: !l.d ? null : (l.d.date ?? (l.d.years ? yearsOn(date, l.d.years) : LAST)), codes: l.d?.exemption ? [l.d.exemption] : [] });
const needs = (l) => [...l.controls, ...(l.cui.length ? ["CUI"] : [])];
const sameThing = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Three values: true, false, null for "cannot tell".
const all3 = (l) => (l.includes(false) ? false : l.includes(null) ? null : true);
const any3 = (l) => (l.includes(true) ? true : l.includes(null) ? null : false);
const not3 = (x) => (x === null ? null : !x);
const within = (a, b) => (a == null || b == null ? null : a.every((x) => b.includes(x)));

export class Rules {
  constructor(guides) {
    this.guides = [guides].flat();
    this.attrs = new Map();
    this.rows = [];
    this.mixes = [];
    for (const g of this.guides) {
      for (const [n, a] of Object.entries(g.attributes ?? {})) this.attrs.set(n, { type: a.type, values: a.values?.map(plainName) });
      for (const e of g.elements) this.rows.push({ id: `${g.id}:${e.id}`, guide: g.id, queue: g.queue, element: e.element, names: [e.element, ...(e.also ?? [])].map(plainName), tests: (e.if ?? []).map((t) => ({ attr: t.attr, op: t.op, value: [t.value].flat().map((v) => (typeof v === "string" ? plainName(v) : v)), list: Array.isArray(t.value) })), limits: limits(e) });
      for (const c of g.compilation ?? []) this.mixes.push({ id: `${g.id}:${c.id}`, queue: g.queue, atLeast: c.atLeast ?? null, parts: (c.all ?? c.of).map((p) => `${g.id}:${p}`), scope: c.scope ?? "subject", limits: limits(c) });
    }
    this.row = new Map(this.rows.map((r) => [r.id, r]));
    this.queue = this.guides[0].queue;
  }
  // What the guide says about one fact: the rows that apply, and the kinds of problem in the order they are found.
  fact(f) {
    const attrs = Object.entries(f.attrs ?? {});
    const good = { string: goodText, int: Number.isSafeInteger, bool: (v) => v === true || v === false };
    if (attrs.some(([n, v]) => !this.attrs.has(n) || !good[this.attrs.get(n).type](v))) return { rows: [], problems: ["unclear-fact"], unsure: [], values: [] };
    const have = new Map(attrs.map(([n, v]) => [n, typeof v === "string" ? plainName(v) : v]));
    const name = plainName(f.element);
    const values = [...this.attrs].filter(([n, a]) => a.values && have.has(n) && !a.values.includes(have.get(n))).map(([n]) => n);
    const rows = [];
    const unsure = [];
    for (const r of this.rows) {
      if (!r.names.includes(name)) continue;
      const v = all3(r.tests.map((t) => {
        if (!have.has(t.attr)) return null;
        const x = have.get(t.attr);
        const [y] = t.value;
        return { eq: x === y, ne: x !== y, in: t.value.includes(x), lt: x < y, le: x <= y, gt: x > y, ge: x >= y }[t.op];
      }));
      if (v) rows.push(r.id);
      if (v === null) unsure.push(r.id);
    }
    const problems = [...values, ...unsure].map(() => "unclear-fact");
    if (!rows.length && !problems.length) problems.push("not-in-guide");
    const hit = rows.map((id) => this.row.get(id));
    hit.forEach((a, i) => hit.slice(i + 1).forEach((b) => (a.guide !== b.guide || sameThing(a.tests, b.tests)) && !this.alike(a, b) && problems.push("guide-conflict")));
    return { rows: rows.sort(), problems, unsure: unsure.sort(), values };
  }
  sum(rows, date) {
    return highest(rows.map((r) => markOf(this.row.get(r).limits, date)));
  }
  mixMark = (c, date) => markOf(c.limits, date);
  // The names a fact is kept under in the lookup table.
  tokens(rows) {
    return [...rows, ...this.mixes.filter((c) => c.atLeast && c.parts.some((p) => rows.includes(p))).map((c) => `#${c.id}`)];
  }
  // The policy answer to "may this store take this?", for any request, also one with things missing.
  write(q) {
    const s = q.resource ?? {};
    const c = q.context ?? {};
    const low = (l) => {
      const t = [];
      if (l.level > 0) t.push(s.level === undefined ? null : s.level < l.level);
      if (l.release) t.push(not3(within(s.audience, l.release)));
      if (needs(l).length) t.push(not3(within(needs(l), s.controls)));
      return t.length ? any3(t) : false;
    };
    const forbid = [];
    const add = (id, v) => v !== false && forbid.push(id);
    add("CARRY.level", s.level === undefined || c.level === undefined ? null : s.level < c.level);
    add("CARRY.release", all3([c.limited === undefined ? null : c.limited, not3(within(s.audience, c.release))]));
    add("CARRY.controls", not3(within(c.controls, s.controls)));
    for (const r of this.rows) if (r.limits.level || r.limits.release || needs(r.limits).length) add(`ROW.${r.id}`, all3([c.rows === undefined ? null : c.rows.includes(r.id), low(r.limits)]));
    this.mixes.forEach((m, i) => {
      const from = m.atLeast ? c[`count_${i}`] : c[{ subject: "same", linked: "linked", store: "all" }[m.scope]];
      add(`MIX.${m.id}`, all3([from === undefined ? null : m.atLeast ? from >= m.atLeast : m.parts.every((p) => from.includes(p)), low(m.limits)]));
    });
    return { permit: c.rows !== undefined && c.rows.every((r) => this.row.has(r)) ? ["WRITE"] : [], forbid: forbid.sort() };
  }
  // Things a person should be told when the guides are loaded: [queue, kind, two ids or a guide]
  concerns(asOf) {
    const out = [];
    for (const g of this.guides) if (asOf && yearsOn(g.reviewed ?? g.issued, 5) < asOf) out.push([g.queue, "guide-review", g.id]);
    const pairs = (l, fn) => l.forEach((a, i) => l.slice(i + 1).forEach((b) => fn(a, b)));
    pairs(this.rows, (a, b) => a.names.some((n) => b.names.includes(n)) && sameThing(a.tests, b.tests) && !this.alike(a, b) && out.push([a.queue, "guide-conflict", a.id, b.id]));
    pairs(this.mixes, (a, b) => a.scope === b.scope && a.atLeast === b.atLeast && sameThing(set(a.parts), set(b.parts)) && !this.alike(a, b) && out.push([a.queue, "guide-conflict", a.id, b.id]));
    return out;
  }
  // A concern is also raised when only the reasons differ.
  alike(a, b) {
    const raw = (x) => {
      const [g, id] = x.id.split(":");
      const guide = this.guides.find((y) => y.id === g);
      return [guide.elements, guide.compilation ?? []].flat().find((y) => y.id === id && Boolean(y.element) === Boolean(x.names)).reason ?? [];
    };
    return sameThing(a.limits, b.limits) && sameThing(raw(a), raw(b));
  }
}

// ---- the gate ----
const text = (v) => (Array.isArray(v) ? `[${v.map(text)}]` : object(v) ? `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${text(x)}`)}}` : (JSON.stringify(v) ?? "null"));
export { text as canonical };
const once = (l) => [...new Map(l.map((x) => [text(x), x])).values()];
class Stop extends Error {}
const stop = (why) => {
  throw new Stop(why);
};

export class Expected {
  constructor({ guides, stores, remember = true, asOf }) {
    this.rules = new Rules(guides);
    this.stores = stores.map((s) => ({ audience: ["USA"], controls: [], alternates: [], ...s }));
    this.remember = remember;
    this.s = { recs: new Map(), past: [], links: [], tickets: [] };
    for (const [queue, kind, ...about] of this.rules.concerns(asOf)) this.tell(kind, null, null, about, queue);
  }
  // Runs one operation. A refused operation leaves nothing behind. Gives { threw } or { value }.
  run(op, ...args) {
    const before = structuredClone(this.s);
    try {
      return { value: this[op](...args) };
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      this.s = before;
      return { threw: true };
    }
  }
  tell(kind, rec, body, reasons, queue = this.rules.queue) {
    this.s.tickets.push({ ticket: this.s.tickets.length + 1, queue, kind, record: rec, body, reasons, done: null, by: null });
    return this.s.tickets.length;
  }
  store = (n) => this.stores.find((s) => s.name === n) ?? stop("no store");
  id = (x) => (goodText(x) && x ? x : stop("no id"));
  links() {
    if (this.linksOf !== this.s.links || this.linksN !== this.s.links.length) (this.walk = Links.from(this.s.links)), (this.linksOf = this.s.links), (this.linksN = this.s.links.length);
    return this.walk;
  }
  group(subject, scope) {
    return this.links().group(subject, scope === "subject" ? "alias" : "any").sort();
  }
  inStore = (name) => [...this.s.recs.values()].filter((r) => r.state === "stored" && r.store === name);
  // Is the combination there? For "at least", every record counts with the most facts it has or ever had there, and
  // the record being written counts with what it brings.
  holds(c, name, about, incoming, past) {
    const near = (f) => about === null || about.includes(f.subject);
    const facts = [...this.inStore(name).flatMap((r) => r.facts), ...(past ? this.s.past.filter((p) => p.store === name) : []), ...(incoming?.facts ?? [])].filter(near);
    if (!c.atLeast) return c.parts.every((p) => facts.some((f) => f.rows.includes(p)));
    const n = (l) => {
      const by = new Map();
      for (const f of l) if (near(f) && f.rows.some((r) => c.parts.includes(r))) by.set(f.subject, (by.get(f.subject) ?? 0) + 1);
      return by;
    };
    const tally = new Map();
    const most = (rec, m) => m.forEach((v, s) => tally.set(`${rec} ${s}`, Math.max(v, tally.get(`${rec} ${s}`) ?? 0)));
    for (const r of this.inStore(name)) most(r.id, n(r.facts));
    if (past) for (const p of new Set(this.s.past.filter((x) => x.store === name && x.rec !== incoming?.id).map((x) => x.batch))) {
      const l = this.s.past.filter((x) => x.batch === p);
      if (l[0].store === name) most(l[0].rec, n(l));
    }
    return [...tally.values(), ...n(incoming?.facts ?? []).values()].reduce((a, b) => a + b, 0) >= c.atLeast;
  }
  lowFor(s, l) {
    return s.level < l.level || (l.release !== null && s.audience.some((c) => !l.release.includes(c))) || needs(l).some((c) => !s.controls.includes(c));
  }
  against(s, r) {
    const why = new Set();
    if (s.level < r.marking.level) why.add("CARRY.level");
    if (r.marking.release && s.audience.some((c) => !r.marking.release.includes(c))) why.add("CARRY.release");
    if (needs(r.marking).some((c) => !s.controls.includes(c))) why.add("CARRY.controls");
    for (const id of new Set(r.facts.flatMap((f) => f.rows))) if (this.lowFor(s, this.rules.row.get(id).limits)) why.add(`ROW.${id}`);
    for (const c of this.rules.mixes) if (this.lowFor(s, c.limits)) for (const f of r.facts) if (this.holds(c, s.name, c.scope === "store" ? null : this.group(f.subject, c.scope), r, this.remember)) why.add(`MIX.${c.id}`);
    return [...why];
  }
  raise(r) {
    const add = [];
    for (const c of this.rules.mixes) for (const f of r.facts) {
      const g = c.scope === "store" ? null : this.group(f.subject, c.scope);
      const mine = r.facts.filter((x) => !g || g.includes(x.subject));
      if (c.atLeast ? mine.filter((x) => x.rows.some((y) => c.parts.includes(y))).length >= c.atLeast : c.parts.every((p) => mine.some((x) => x.rows.includes(p)))) add.push(this.rules.mixMark(c, r.date));
    }
    r.marking = highest([r.marking, ...add]);
  }
  prepare(id, date, facts, sources, { parents = [], carried = [], op }) {
    const kinds = [];
    if (!realDate(date)) kinds.push("unclear-record");
    const day = realDate(date) ? date : "9999-01-01";
    if (!Array.isArray(facts) || !facts.length) kinds.push("unclear-record");
    if (!Array.isArray(sources) || !sources.length || !sources.every((s) => object(s) && goodText(s.ref) && s.ref !== "")) kinds.push("no-provenance");
    const read = [];
    const marks = [...carried];
    const wrong = [];
    for (const [i, f] of (Array.isArray(facts) ? facts : []).entries()) {
      if (!object(f) || !goodText(f.subject) || !plainName(f.subject) || !goodText(f.element) || (f.attrs !== undefined && !object(f.attrs))) {
        kinds.push("unclear-fact");
        wrong.push(i + 1);
        continue;
      }
      const { rows, problems } = this.rules.fact(f);
      if (problems.length) wrong.push(i + 1);
      kinds.push(...problems);
      read.push({ subject: plainName(f.subject), rows });
      marks.push(this.rules.sum(rows, day));
    }
    for (const s of Array.isArray(sources) ? sources : []) if (object(s) && s.marking !== undefined) {
      const m = sourceMarking(s.marking);
      if (m) marks.push(m);
      else kinds.push("unclear-marking");
    }
    const r = { id, op, date: day, facts: read, raw: facts, sources, parents, marking: highest(marks), state: "held", store: null, version: 1 };
    this.raise(r);
    if (r.marking.level && !r.marking.release.length) kinds.push("release-conflict");
    return { r, kinds, wrong };
  }
  place(r, wanted, not = []) {
    const against = [];
    for (const n of set2([wanted.name, ...wanted.alternates]).filter((x) => !not.includes(x))) {
      const why = this.against(this.store(n), r);
      if (!why.length) {
        this.s.recs.set(r.id, Object.assign(r, { state: "stored", store: n }));
        return { store: n, against };
      }
      against.push(...why.map((w) => `${n}: ${w}`));
    }
    return { store: null, against };
  }
  answer(r, outcome, reasons, more = {}) {
    Object.assign(r, { outcome, reasons });
    return { id: r.id, outcome, store: r.store, reasons, ...more };
  }
  settle(r, placed, wanted, body, keys) {
    Object.assign(r, keys);
    this.s.recs.set(r.id, r);
    if (placed.store) return this.answer(r, placed.store === wanted.name ? "stored" : "routed", placed.against);
    r.state = "held";
    return this.answer(r, "referred", placed.against, { ticket: this.tell("separation", r.id, body ?? this.parked(r, wanted.name), placed.against) });
  }
  // A copy, as it is at this moment.
  parked = (r, store) => ({ op: "parked", store, record: structuredClone({ id: r.id, op: r.op, date: r.date, facts: r.facts, raw: r.raw, sources: r.sources, parents: r.parents, marking: r.marking }) });
  take(id) {
    const r = this.s.recs.get(id);
    const batch = (this.batchNo = (this.batchNo ?? 0) + 1);
    if (this.remember) for (const f of r.facts) this.s.past.push({ ...f, store: r.store, rec: id, batch });
    r.store = null;
    return r;
  }
  // wrong: the positions of the facts a person has to look at
  hold(id, kinds, body, keys, wrong = []) {
    const ticket = this.tell(kinds[0], id, body, kinds);
    this.s.tickets.at(-1).wrong = wrong;
    if (keys) this.s.recs.set(id, { id, state: "held", store: null, version: 1, outcome: "referred", reasons: kinds, facts: [], ...keys });
    return { id, outcome: "referred", store: null, reasons: kinds, ticket };
  }
  before(id, key, body) {
    const r = this.s.recs.get(id);
    if (!r) return null;
    if (r.first === key) return { id, outcome: r.outcome, store: r.store, reasons: r.reasons, retry: true };
    const open = this.s.tickets.find((t) => t.record === id && t.kind === "id-reused" && !t.done && text(t.body) === text(body));
    return open ? { id, outcome: "referred", store: null, reasons: ["id-reused"], ticket: open.ticket, retry: true } : this.hold(id, ["id-reused"], body);
  }
  write(input) {
    const id = this.id(input?.id);
    const wanted = this.store(input.store);
    const key = `w ${text(input)}`;
    const body = { op: "write", input };
    const was = this.before(id, key, body);
    if (was) return was;
    const { r, kinds, wrong } = this.prepare(id, input.date, bare(input.facts), input.sources, { op: "write" });
    if (kinds.length) return this.hold(id, kinds, body, { first: key, last: key }, wrong);
    return this.settle(r, this.place(r, wanted), wanted, body, { first: key, last: key });
  }
  update(input) {
    const id = this.id(input?.id);
    const old = this.s.recs.get(id);
    if (old?.state !== "stored") stop("not stored");
    const key = `u ${text(input)}`;
    const home = old.store;
    if (old.last === key) return { id, outcome: old.outcome, store: home, reasons: old.reasons, retry: true };
    const body = { op: "update", input };
    const open = this.s.tickets.find((t) => t.record === id && t.body && !t.done && text(t.body) === text(body));
    if (open) return { id, outcome: "referred", store: home, reasons: [], ticket: open.ticket, retry: true };
    if (input.expects !== undefined && input.expects !== old.version) stop("version");
    const wanted = this.store(input.store ?? home);
    const { r, kinds, wrong } = this.prepare(id, input.date, bare(input.facts), once([...old.sources, ...(input.sources ?? [])]), { parents: old.parents, carried: [old.marking], op: "update" });
    if (kinds.length) return { ...this.hold(id, kinds, body, null, wrong), store: home };
    const keep = structuredClone(this.s);
    this.take(id);
    this.s.recs.delete(id);
    const placed = this.place(r, wanted);
    if (placed.store) return this.settle(r, placed, wanted, body, { first: old.first, last: key, version: old.version + 1 });
    this.s = keep;
    return { id, outcome: "referred", store: home, reasons: placed.against, ticket: this.tell("separation", id, body, placed.against) };
  }
  remove(id, { by } = {}) {
    const r = this.s.recs.get(this.id(id));
    if (!r || r.state === "deleted") return { id, outcome: "absent" };
    if (r.state !== "stored") stop("held");
    this.take(id);
    Object.assign(r, { state: "deleted", outcome: "deleted", reasons: [by ?? "unknown"] });
    return { id, outcome: "deleted" };
  }
  derive(input) {
    const { op, from } = input ?? {};
    if (!["merge", "transform", "split"].includes(op) || !Array.isArray(from) || !from.length || (op !== "merge" && from.length > 1)) stop("bad derive");
    const parts = op === "split" ? input.parts : [input];
    if (!Array.isArray(parts) || !parts.length) stop("no parts");
    const key = (p) => `d ${text(input)} ${p.id}`;
    const have = parts.map((p) => this.s.recs.get(this.id(p.id)));
    if (new Set(parts.map((p) => p.id)).size < parts.length) stop("ids");
    if (have.every((h, i) => h?.first === key(parts[i]))) return parts.map((p) => this.before(p.id, key(p)));
    if (have.some(Boolean)) stop("used");
    const src = set2(from).map((id) => {
      const r = this.s.recs.get(this.id(id));
      return r?.state === "stored" ? r : stop("source");
    });
    const facts = once(src.flatMap((r) => r.raw.map((f, i) => ({ ...f, origin: f.origin ?? `${r.id}#${i + 1}` }))));
    const base = { parents: set(src.flatMap((r) => [r.id, ...r.parents])), carried: src.map((r) => r.marking), op };
    const sources = once([...src.flatMap((r) => r.sources), ...(input.sources ?? [])]);
    const held = (kind, reasons) => {
      const ticket = this.tell(kind, parts[0].id, { op: "derive", input }, reasons);
      for (const p of parts) this.s.recs.set(p.id, { id: p.id, state: "held", store: null, version: 1, outcome: "referred", reasons, facts: [], first: key(p), last: key(p) });
      return parts.map((p) => ({ id: p.id, outcome: "referred", store: null, reasons, ticket }));
    };
    if (op === "split") {
      const used = parts.flatMap((p) => p.facts ?? []);
      if (used.some((i) => !facts[i]) || facts.some((_, i) => !used.includes(i))) return held("lost-fact", ["lost-fact"]);
    }
    const made = parts.map((p) => {
      const wanted = this.store(p.store);
      const l = op === "split" ? set2(p.facts).map((i) => facts[i]) : [...facts, ...bare(input.facts ?? [])];
      return { p, wanted, ...this.prepare(p.id, p.date ?? input.date, l, sources, base) };
    });
    const bad = made.flatMap((m) => m.kinds)[0];
    if (bad) return held(bad, [bad]);
    const keep = structuredClone(this.s);
    if (input.retire) for (const r of src) this.take(r.id), (r.state = "deleted");
    const placed = made.map((m) => this.place(m.r, m.wanted));
    if (input.retire && placed.some((x) => !x.store)) {
      this.s = keep;
      return held("separation", placed.flatMap((x) => x.against));
    }
    if (input.retire) for (const r of src) Object.assign(r, { outcome: "retired", reasons: [] });
    return made.map((m, i) => this.settle(m.r, placed[i], m.wanted, null, { first: key(m.p), last: key(m.p) }));
  }

  // Which rules the present contents of a store break for the group around a subject.
  broken(s, subject, past = false) {
    return this.rules.mixes.filter((c) => c.scope !== "store" && this.lowFor(s, c.limits) && this.holds(c, s.name, this.group(subject, c.scope), null, past));
  }
  // The specification leaves open which record moves when several could. So the moves the gate reports are taken as
  // given and judged: each must have been needed at its turn and come from the smaller side where that side is part of
  // the problem, and none may be missing.
  link({ a, b, kind = "related", by } = {}, moved = [], complain = () => {}) {
    if (!["alias", "related"].includes(kind) || !goodText(a) || !goodText(b) || !plainName(a) || !plainName(b)) stop("bad link");
    const [x, y] = [plainName(a), plainName(b)].sort();
    if (x === y || this.s.links.some((l) => l.kind === kind && l.a === x && l.b === y)) return { outcome: "known", moved: [] };
    const sides = ["alias", "any"].map((how) => [x, y].map((n) => this.links().group(n, how)));
    const told = new Set(this.stores.flatMap((s) => [x, y].flatMap((n) => this.broken(s, n, this.remember).map((c) => `${s.name}: ${c.id}`))));
    this.s.links.push({ kind, a: x, b: y, by: by ?? null });
    const small = new Set();
    let tie = false;
    for (const [p, q] of kind === "alias" ? sides : sides.slice(1)) {
      if (p.includes(y)) continue;
      if (p.length === q.length) tie = true;
      for (const n of p.length < q.length ? p : q) small.add(n);
    }
    const near = new Set([...this.group(x, "subject"), ...this.group(x, "linked")]);
    for (const r of this.s.recs.values()) if (r.state === "stored" && r.facts.some((f) => near.has(f.subject))) this.raise(r);
    const exposed = [];
    const out = [];
    const list = [...moved];
    for (const s of this.stores) {
      const whole = this.broken(s, x, this.remember).map((c) => `${s.name}: ${c.id}`);
      exposed.push(...this.broken(s, x).map((c) => `${s.name}: ${c.id}`), ...whole.filter((c) => !told.has(c)));
      for (;;) {
        const now = this.broken(s, x);
        if (!now.length) break;
        const m = list.shift();
        const r = m && this.s.recs.get(m.id);
        if (!r || r.store !== s.name || m.from !== s.name) {
          complain(`a record should have left ${s.name}`);
          return { outcome: "linked", moved: out };
        }
        const part = (rec, c) => rec.facts.filter((f) => this.group(x, c.scope).includes(f.subject) && f.rows.some((w) => c.parts.includes(w)));
        if (!now.some((c) => part(r, c).length && (tie || part(r, c).some((f) => small.has(f.subject)) || !this.inStore(s.name).some((o) => part(o, c).some((f) => small.has(f.subject)))))) complain(`${m.id} should not have been the one to move`);
        this.take(r.id);
        r.state = "moving";
        out.push({ id: r.id, from: s.name });
      }
    }
    if (list.length) complain("more records moved than was needed");
    if (exposed.length) this.tell("late-link", null, null, set2(exposed));
    for (const m of out) {
      const r = this.s.recs.get(m.id);
      const placed = this.place(r, this.store(m.from), [m.from]);
      m.to = placed.store;
      Object.assign(r, { state: placed.store ? "stored" : "held", outcome: placed.store ? "routed" : "referred", reasons: placed.against });
      if (!placed.store) this.tell("separation", r.id, this.parked(r, m.from), placed.against);
    }
    return { outcome: "linked", moved: out };
  }
  unlink({ a, b, kind = "related", by }) {
    const [x, y] = [plainName(a), plainName(b)].sort();
    const i = this.s.links.findIndex((l) => l.kind === kind && l.a === x && l.b === y);
    if (i < 0) return { outcome: "absent" };
    this.s.links = this.s.links.filter((_, k) => k !== i);
    this.tell("link-withdrawn", null, null, [by ?? "unknown"]);
    return { outcome: "unlinked" };
  }
  resolve(n, { by, action, correct = {} } = {}) {
    if (!goodText(by) || !by) stop("no name");
    const t = this.s.tickets[n - 1];
    if (!t || t.done) stop("not open");
    const close = (done) => Object.assign(this.s.tickets[n - 1], { done, by });
    const op = t.body?.op;
    const ids = op === "derive" && t.body.input.parts ? t.body.input.parts.map((p) => p.id) : [t.record];
    const waits = t.body && t.kind !== "id-reused" && op !== "update" && this.s.recs.get(t.record)?.state === "held";
    if (action === "note" && !t.body) return close("noted"), { ticket: n, outcome: "noted" };
    if (action === "reject" && t.body) {
      close("rejected");
      if (waits) for (const id of ids) Object.assign(this.s.recs.get(id), { state: "rejected", outcome: "rejected" });
      return { ticket: n, outcome: "rejected" };
    }
    if (action !== "release" || !t.body) stop("action");
    if (op === "parked") {
      const wanted = this.store(correct.store ?? t.body.store);
      const old = this.s.recs.get(t.record);
      const r = { ...old, ...structuredClone(t.body.record), store: null };
      this.raise(r);
      const placed = this.place(r, wanted);
      if (!placed.store) return { ticket: n, id: r.id, outcome: "referred", store: null, reasons: placed.against };
      Object.assign(r, { outcome: "stored", reasons: [] });
      close("released");
      return { ticket: n, outcome: "released", result: { id: r.id, outcome: "stored", store: placed.store, reasons: placed.against } };
    }
    const input = { ...t.body.input, ...correct };
    if (t.kind === "id-reused" && (input.id === t.record || !correct.id)) stop("id");
    if (waits) for (const id of ids) this.s.recs.delete(id);
    close("released");
    return { ticket: n, outcome: "released", result: this[op](input) };
  }
}
const set2 = (l) => [...new Set(l)];
// Only the gate says which fact a derived fact came from: what a writer claims is dropped.
const bare = (facts) => (Array.isArray(facts) ? facts.map((f) => (object(f) ? Object.fromEntries(Object.entries(f).filter(([k]) => k !== "origin")) : f)) : facts);
export { Stop, goodText };

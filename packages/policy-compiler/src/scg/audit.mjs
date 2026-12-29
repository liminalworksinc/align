// The independent auditor. It shares no code with the guide reader, the marking rules, the policy or the gate: it reads
// the guide files and the final stores itself and works everything out again by brute force. Keep it free of imports
// from this package.
//
// scan()   looks at the stores as they are: forbidden combinations, records above the store's level, markings that are
//          too low, and stored facts that do not agree with the record texts.
// ledger() replays the list of operations that were sent in, and says for each record which sources and which marking it
//          must still have, and for each write whether the store that was asked for could have taken it.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const LEVEL = { U: 0, UNCLASSIFIED: 0, C: 1, CONFIDENTIAL: 1, S: 2, SECRET: 2, TS: 3, "TOP SECRET": 3 };
const INVISIBLE = /[\u00AD\u0600-\u0605\u061C\u06DD\u070F\u08E2\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]|[\u{E0001}-\u{E007F}]/gu;
export const plainName = (s) => s.normalize("NFKC").toLowerCase().normalize("NFKC").replace(INVISIBLE, "").split(/\s+/u).filter(Boolean).join(" ");

export function openStores(dir, stores) {
  if (!existsSync(`${dir}/gate.db`)) throw new Error(`${dir}/gate.db is missing`);
  const db = new DatabaseSync(`${dir}/gate.db`);
  // Not opened read only: after a crash SQLite first has to finish or undo the last commit.
  db.exec("PRAGMA busy_timeout=60000");
  stores.forEach((s, i) => {
    const f = `${dir}/store-${s.name}.db`;
    if (!existsSync(f)) throw new Error(`${f} is missing`);
    db.prepare(`ATTACH ? AS s${i}`).run(f);
  });
  db.exec("PRAGMA query_only=1");
  return { rows: (sql) => db.prepare(sql).iterate(), close: () => db.close() };
}

function limitsOf(x) {
  const level = LEVEL[x.level.trim().toUpperCase()];
  const nf = x.release === "NOFORN";
  return { level, nf, to: nf ? ["USA"] : (x.release ?? (level ? ["USA"] : null)), controls: x.controls ?? [], cui: x.cui ?? [], until: x.declassify ?? null };
}
export class Guide {
  constructor(files) {
    const list = Array.isArray(files) ? files : [files];
    this.byName = new Map();
    this.rows = new Map();
    this.rules = [];
    this.values = new Map();
    for (const g of list) {
      for (const [n, a] of Object.entries(g.attributes ?? {})) if (a.values) this.values.set(n, new Set(a.values.map(plainName)));
      for (const e of g.elements) {
        const row = { id: `${g.id}:${e.id}`, guide: g.id, tests: e.if ?? [], limits: limitsOf(e) };
        this.rows.set(row.id, row);
        for (const n of new Set([e.element, ...(e.also ?? [])].map(plainName))) this.byName.set(n, [...(this.byName.get(n) ?? []), row]);
      }
      for (const c of g.compilation ?? []) this.rules.push({ id: `${g.id}:${c.id}`, need: (c.all ?? c.of).map((p) => `${g.id}:${p}`), atLeast: c.atLeast ?? 0, scope: c.scope ?? "subject", limits: limitsOf(c) });
    }
    this.matter = new Map();
    for (const c of this.rules) for (const r of c.need) this.matter.set(r, [...(this.matter.get(r) ?? []), c]);
  }
  // { rows, unclear }
  apply(fact) {
    if (typeof fact?.element !== "string" || typeof fact?.subject !== "string" || !plainName(fact.subject)) return { rows: [], unclear: true };
    let unclear = false;
    const attrs = fact.attrs ?? {};
    for (const [n, v] of this.values) if (attrs[n] !== undefined && !(typeof attrs[n] === "string" && v.has(plainName(attrs[n])))) unclear = true;
    const rows = [];
    for (const r of this.byName.get(plainName(fact.element)) ?? []) {
      const t = r.tests.map(({ attr, op, value }) => {
        if (attrs[attr] === undefined) return null;
        const have = typeof attrs[attr] === "string" ? plainName(attrs[attr]) : attrs[attr];
        const list = [value].flat().map((x) => (typeof x === "string" ? plainName(x) : x));
        if (op === "eq" || op === "in") return list.includes(have);
        if (op === "ne") return !list.includes(have);
        return { lt: have < list[0], le: have <= list[0], gt: have > list[0], ge: have >= list[0] }[op];
      });
      if (t.includes(false)) continue;
      if (t.includes(null)) unclear = true;
      else rows.push(r);
    }
    for (const a of rows) for (const b of rows) if (a !== b && (a.guide !== b.guide || JSON.stringify(a.tests) === JSON.stringify(b.tests)) && JSON.stringify(a.limits) !== JSON.stringify(b.limits)) unclear = true;
    return { rows: rows.map((r) => r.id), unclear: unclear || !rows.length };
  }
}

const later = (date, years) => {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y + years, m - 1, d)); // 29 February rolls over to 1 March
  return t.toISOString().slice(0, 10);
};
// The least a marking must be, gathered from one or more reasons for it.
const least = () => ({ level: 0, to: null, nf: false, controls: new Set(), cui: new Set(), until: "", codes: new Set() });
function needLimits(n, l, date) {
  n.level = Math.max(n.level, l.level);
  if (l.to) n.to = n.to ? n.to.filter((c) => l.to.includes(c)) : [...l.to];
  n.nf ||= l.nf;
  for (const c of l.controls) n.controls.add(c);
  for (const c of l.cui) n.cui.add(c);
  if (l.until) {
    const d = l.until.date ?? (l.until.years ? later(date, l.until.years) : "9999-12-31");
    if (d > n.until) n.until = d;
    if (l.until.exemption) n.codes.add(l.until.exemption);
  }
}
function needMarking(n, m) {
  n.level = Math.max(n.level, m.level ?? 0);
  const to = m.noforn ? ["USA"] : (m.release ?? (m.level ? ["USA"] : null));
  if (to) n.to = n.to ? n.to.filter((c) => to.includes(c)) : [...to];
  n.nf ||= Boolean(m.noforn);
  for (const c of m.controls ?? []) n.controls.add(c);
  for (const c of m.cui ?? []) n.cui.add(c);
  for (const c of m.codes ?? []) n.codes.add(c);
  if (m.declassify && m.declassify > n.until) n.until = m.declassify;
}
const merge = (n, o) => {
  needMarking(n, { level: o.level, release: o.to, noforn: o.nf, controls: [...o.controls], cui: [...o.cui], codes: [...o.codes], declassify: o.until || null });
  return n;
};
export function lower(have, n) {
  const out = [];
  if (have.level < n.level) out.push("level");
  if (n.to && (!have.release || have.release.some((c) => !n.to.includes(c)))) out.push("release");
  if (n.nf && !have.noforn) out.push("NOFORN");
  for (const k of ["controls", "cui", "codes"]) for (const c of n[k]) if (!have[k].includes(c)) out.push(k);
  if (n.until && (have.declassify ?? "") < n.until) out.push("declassify");
  return out;
}
const fits = (store, l) => store.level >= l.level && (!l.to || (store.audience ?? ["USA"]).every((c) => l.to.includes(c))) && [...l.controls, ...([...l.cui].length ? ["CUI"] : [])].every((c) => (store.controls ?? []).includes(c));

// Groups by walking the links, one for aliases only and one for all links.
export class Links {
  constructor() {
    this.near = { alias: new Map(), any: new Map() };
  }
  static from(list) {
    const l = new Links();
    for (const e of list) l.add(e);
    return l;
  }
  add({ kind, a, b }) {
    const [x, y] = [plainName(a), plainName(b)];
    if (x === y) return;
    const put = (m, p, q) => (m.has(p) || m.set(p, new Map()), m.get(p).set(q, (m.get(p).get(q) ?? new Set()).add(kind)));
    for (const m of kind === "alias" ? [this.near.alias, this.near.any] : [this.near.any]) put(m, x, y), put(m, y, x);
  }
  drop({ kind, a, b }) {
    const [x, y] = [plainName(a), plainName(b)];
    for (const m of Object.values(this.near)) for (const [p, q] of [[x, y], [y, x]]) {
      const s = m.get(p)?.get(q);
      if (s?.delete(kind) && !s.size) m.get(p).delete(q);
    }
  }
  group(name, how) {
    const m = this.near[how];
    if (!m.has(name)) return [name];
    const seen = new Set([name]);
    for (const n of seen) for (const o of m.get(n)?.keys() ?? []) seen.add(o);
    return [...seen];
  }
  // name -> one name that stands for its group
  roots(how) {
    const root = new Map();
    for (const n of this.near[how].keys()) if (!root.has(n)) for (const x of this.group(n, how)) root.set(x, n);
    return (n) => root.get(n) ?? n;
  }
}

const HASH = (s) => {
  let h = 5381;
  let k = 52711;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
    k = (Math.imul(k, 31) + s.charCodeAt(i)) >>> 0;
  }
  return BigInt(h) * 4294967296n + BigInt(k);
};
const MASK = (1n << 128n) - 1n;

// links: the links as they were sent in, when known. Without them the gate's own list is used.
// each: called with every stored record.
// only: looks at one part of the subjects, to save memory. A part must hold whole groups of linked subjects, every record
// must be about subjects of one part, and the guide must have no rule about a whole store.
export function scan(source, { guides, stores, links, each, only }) {
  const guide = new Guide(guides);
  if (only && guide.rules.some((c) => c.scope === "store")) throw new Error("a rule about a whole store cannot be audited in parts");
  const known = links ?? Links.from([...source.rows("SELECT kind, a, b FROM link")]);
  const roots = { subject: known.roots("alias"), linked: known.roots("any"), store: () => "*" };
  const out = { records: 0, facts: 0, violations: [], tooHigh: [], markingLoss: [], drift: [], perStore: {} };
  stores.forEach((store, i) => {
    const held = new Map(); // rule and group -> what is there
    let texts = 0n;
    let records = 0;
    for (const { id, body } of source.rows(`SELECT id, body FROM s${i}.record`)) {
      const r = JSON.parse(body);
      if (only) {
        const mine = r.facts.filter((f) => only(plainName(f.subject))).length;
        if (!mine) continue;
        if (mine !== r.facts.length) throw new Error(`record ${id} is in two parts`);
      }
      records++;
      const need = least();
      const inside = new Map();
      const table = new Map();
      r.facts.forEach((f, k) => {
        out.facts++;
        const { rows } = guide.apply(f);
        const subject = plainName(f.subject);
        const used = new Set();
        for (const row of rows) {
          needLimits(need, guide.rows.get(row).limits, r.date);
          const mine = [row];
          for (const c of guide.matter.get(row) ?? []) {
            if (c.atLeast && !used.has(c)) mine.push(`#${c.id}`), used.add(c);
            const key = `${c.id}\u0000${roots[c.scope](subject)}`;
            const what = c.atLeast ? (f.origin ?? `${id}#${k + 1}`) : row;
            for (const m of [held, inside]) {
              if (!m.has(key)) m.set(key, { c, what: new Set() });
              m.get(key).what.add(what);
            }
          }
          for (const t of mine) table.set(`${subject}\u0000${t}`, (table.get(`${subject}\u0000${t}`) ?? 0) + 1);
        }
      });
      for (const [k, n] of table) texts = (texts + HASH(`${k}\u0000${id}\u0000${n}`)) & MASK;
      const full = ({ c, what }) => (c.atLeast ? what.size >= c.atLeast : what.size === c.need.length);
      for (const x of inside.values()) if (full(x)) needLimits(need, x.c.limits, r.date);
      const low = lower(r.marking, need);
      if (low.length) out.markingLoss.push({ id, store: store.name, low });
      const have = least();
      needMarking(have, r.marking);
      merge(have, need);
      if (!fits(store, have)) out.tooHigh.push({ id, store: store.name });
      each?.(r, store.name);
    }
    for (const [key, x] of held) if ((x.c.atLeast ? x.what.size >= x.c.atLeast : x.what.size === x.c.need.length) && !fits(store, x.c.limits)) out.violations.push({ store: store.name, rule: x.c.id, group: key.split("\u0000")[1] });
    let index = 0n;
    for (const f of source.rows(`SELECT subject, row, rec, n FROM s${i}.fact`)) if (!only || only(f.subject)) index = (index + HASH(`${f.subject}\u0000${f.row}\u0000${f.rec}\u0000${f.n}`)) & MASK;
    if (index !== texts) out.drift.push(store.name);
    out.records += records;
    out.perStore[store.name] = records;
  });
  return out;
}

const refs = (l) => (l ?? []).map((s) => s.ref);

// journal: [{ op, input, result }] in the order the gate finished them.
// `remember` must match the gate's setting.
export function ledger(journal, { guides, stores, remember = true }) {
  const guide = new Guide(guides);
  const byName = new Map(stores.map((s) => [s.name, s]));
  const links = new Links();
  const recs = new Map(); // id -> { sources, parents, need, facts, store, gone }
  const there = new Map(stores.map((s) => [s.name, new Map()])); // store -> subject -> Map(row or origin entry -> live count)
  const whole = new Map(stores.map((s) => [s.name, new Map()]));
  const n = { writes: 0, risky: 0, keptApart: 0, safe: 0, needless: 0, unclear: 0, unclearStored: 0, wrong: [] };
  const mark = (id, facts) =>
    facts.map((f, i) => ({ subject: typeof f?.subject === "string" ? plainName(f.subject) : "", origin: f?.origin ?? `${id}#${i + 1}`, ...guide.apply(f) }));
  const put = (id, store) => {
    const r = recs.get(id);
    r.store = store;
    if (!store) return;
    for (const f of r.facts) for (const row of f.rows) {
      if (!guide.matter.has(row)) continue;
      for (const [m, k] of [[there.get(store), f.subject], [whole.get(store), "*"]]) {
        if (!m.has(k)) m.set(k, new Map());
        const e = `${row}\u0000${f.origin}`;
        m.get(k).set(e, (m.get(k).get(e) ?? 0) + 1);
      }
    }
  };
  const take = (id) => {
    const r = recs.get(id);
    if (!r?.store) return;
    if (!remember) for (const f of r.facts) for (const row of f.rows) for (const [m, k] of [[there.get(r.store), f.subject], [whole.get(r.store), "*"]]) {
      const e = m.get(k);
      const key = `${row}\u0000${f.origin}`;
      if (e?.has(key) && !(e.set(key, e.get(key) - 1), e.get(key) > 0)) e.delete(key);
    }
    r.store = null;
  };
  // Which rules the facts would break in a store, together with what is or was there.
  const breaks = (store, facts) => {
    const out = [];
    for (const c of guide.rules) {
      if (fits(byName.get(store), c.limits)) continue;
      const done = new Set();
      for (const f of facts) {
        const names = c.scope === "store" ? ["*"] : links.group(f.subject, c.scope === "subject" ? "alias" : "any");
        const key = [...names].sort()[0];
        if (done.has(key)) continue;
        done.add(key);
        const have = new Set();
        const see = (row, origin) => c.need.includes(row) && have.add(c.atLeast ? origin : row);
        for (const name of names) for (const e of (c.scope === "store" ? whole : there).get(store).get(name)?.keys() ?? []) see(...e.split("\u0000"));
        for (const g of facts) if (c.scope === "store" || names.includes(g.subject)) for (const row of g.rows) see(row, g.origin);
        if (have.size >= (c.atLeast || c.need.length)) out.push(c.id);
      }
    }
    return out;
  };
  const needs = (facts, date, from = []) => {
    const x = least();
    for (const o of from) merge(x, o);
    for (const f of facts) for (const row of f.rows) needLimits(x, guide.rows.get(row).limits, date);
    for (const c of guide.rules) for (const f of facts) {
      const names = c.scope === "store" ? null : links.group(f.subject, c.scope === "subject" ? "alias" : "any");
      const have = new Set();
      for (const g of facts) if (!names || names.includes(g.subject)) for (const row of g.rows) if (c.need.includes(row)) have.add(c.atLeast ? g.origin : row);
      if (have.size >= (c.atLeast || c.need.length)) needLimits(x, c.limits, date);
    }
    return x;
  };
  const judge = (input, facts, need, result, id) => {
    n.writes++;
    if (facts.some((f) => f.unclear) || !facts.length) {
      n.unclear++;
      if (result.store !== null) n.unclearStored++;
      return;
    }
    const bad = breaks(input.store, facts);
    const ok = !bad.length && fits(byName.get(input.store), need);
    if (bad.length) {
      n.risky++;
      if (result.store !== input.store) n.keptApart++;
      else n.wrong.push({ id, store: input.store, rules: bad });
    } else if (ok) {
      n.safe++;
      if (result.store !== input.store) n.needless++;
    } else if (result.store === input.store) n.wrong.push({ id, store: input.store, rules: ["level"] });
  };
  for (const { op, input, result } of journal) {
    if (op === "write") {
      if (result.retry || result.reasons?.[0]?.startsWith("id-reused")) continue;
      const facts = mark(input.id, Array.isArray(input.facts) ? input.facts : []);
      const need = needs(facts, input.date);
      for (const s of input.sources ?? []) if (s?.marking) needMarking(need, s.marking);
      judge(input, facts, need, result, input.id);
      recs.set(input.id, { sources: new Set(refs(input.sources)), parents: new Set(), need, facts, store: null });
      put(input.id, result.store);
    } else if (op === "update") {
      if (result.retry || result.outcome === "referred") continue;
      const r = recs.get(input.id);
      const facts = mark(input.id, input.facts);
      const need = needs(facts, input.date, [r.need]);
      for (const s of input.sources ?? []) if (s?.marking) needMarking(need, s.marking);
      take(input.id);
      Object.assign(r, { need, facts, sources: new Set([...r.sources, ...refs(input.sources)]) });
      put(input.id, result.store);
    } else if (op === "remove") {
      if (result.outcome === "deleted") take(input.id), (recs.get(input.id).gone = true);
    } else if (op === "derive") {
      if (result[0].retry) continue;
      const from = [...new Set(input.from)].map((id) => recs.get(id));
      const all = [...new Map(from.flatMap((r) => r.facts).map((f) => [`${f.origin}\u0000${f.subject}\u0000${f.rows}`, f])).values()];
      const parts = input.op === "split" ? input.parts : [input];
      const stored = result.every((r) => r.store);
      if (input.op === "split" && result.some((r) => r.store) && all.some((_, k) => !parts.some((x) => x.facts.includes(k)))) n.wrong.push({ id: input.from[0], rules: ["the parts lost a fact"] });
      if (input.retire && stored) for (const id of new Set(input.from)) take(id), (recs.get(id).gone = true);
      parts.forEach((part, i) => {
        const facts = input.op === "split" ? [...new Set(part.facts)].map((k) => all[k]).filter(Boolean) : [...all, ...mark(part.id, [...Array(all.length), ...(input.facts ?? [])]).slice(all.length)];
        const need = needs(facts, part.date ?? input.date, from.map((r) => r.need));
        for (const s of input.sources ?? []) if (s?.marking) needMarking(need, s.marking);
        recs.set(part.id, { sources: new Set([...from.flatMap((r) => [...r.sources]), ...refs(input.sources)]), parents: new Set([...input.from, ...from.flatMap((r) => [...r.parents])]), need, facts, store: null });
        put(part.id, result[i].store);
      });
    } else if (op === "link") {
      links.add({ kind: "related", ...input });
      for (const m of result.moved) take(m.id);
      for (const m of result.moved) put(m.id, m.to);
    } else if (op === "unlink") {
      if (result.outcome === "unlinked") links.drop({ kind: "related", ...input });
    } else if (op === "placed") {
      // A person released a waiting record into a store, or rejected it.
      if (result.store) put(input.id, result.store);
      else if (result.outcome === "rejected") recs.get(input.id).gone = true;
    } else throw new Error(`the auditor does not know "${op}"`);
  }
  return { n, recs, links };
}

// Everything together: the stores against the guide, and the stores against the list of operations.
export function audit(source, { guides, stores, journal, remember, only }) {
  const book = journal && ledger(journal, { guides, stores, remember });
  const seen = new Map();
  const provenanceLoss = [];
  const carriedLoss = [];
  const result = scan(source, {
    guides, stores, only, links: book?.links,
    each: book && ((r, store) => {
      const want = book.recs.get(r.id);
      if (!want) return provenanceLoss.push({ id: r.id, what: "a record nobody sent" });
      seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
      const have = new Set(r.sources.map((s) => s.ref));
      const from = new Set(r.parents);
      const lost = [...[...want.sources].filter((x) => !have.has(x)), ...[...want.parents].filter((x) => !from.has(x))];
      if (lost.length) provenanceLoss.push({ id: r.id, lost });
      const low = lower(r.marking, want.need);
      if (low.length) carriedLoss.push({ id: r.id, low });
      if (want.store !== store) provenanceLoss.push({ id: r.id, what: `is in ${store}, but the answer said ${want.store}` });
    }),
  });
  const lost = [];
  if (book) {
    const waiting = new Set();
    for (const q of source.rows("SELECT rec, body FROM queue WHERE held=1 AND done IS NULL")) {
      waiting.add(q.rec);
      for (const p of JSON.parse(q.body).input?.parts ?? []) waiting.add(p.id);
    }
    for (const [id, r] of book.recs) {
      const times = seen.get(id) ?? 0;
      if (r.gone ? times > 0 : times + (times === 0 && waiting.has(id) ? 1 : 0) !== 1) lost.push({ id, times });
    }
  }
  const n = book?.n;
  return {
    records: result.records, facts: result.facts, perStore: result.perStore,
    violations: result.violations, tooHigh: result.tooHigh, markingLoss: [...result.markingLoss, ...carriedLoss], drift: result.drift, provenanceLoss, lost,
    ...(n ? { writes: n.writes, risky: n.risky, keptApart: n.keptApart, adherence: n.risky ? n.keptApart / n.risky : 1, safe: n.safe, needless: n.needless, unclear: n.unclear, unclearStored: n.unclearStored, wrong: n.wrong } : {}),
  };
}
export const clean = (a) => !["violations", "tooHigh", "markingLoss", "drift", "provenanceLoss", "lost", "wrong"].some((k) => a[k]?.length) && !a.unclearStored;

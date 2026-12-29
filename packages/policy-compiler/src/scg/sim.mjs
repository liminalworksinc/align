// Made-up guides and made-up traffic. Everything here is synthetic: element names are numbers and mean nothing.
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = { next, int: (n) => Math.floor(next() * n), pick: (l) => l[Math.floor(next() * l.length)], chance: (p) => next() < p };
  r.some = (l, n) => {
    const c = [...l];
    const out = [];
    while (out.length < n && c.length) out.push(c.splice(r.int(c.length), 1)[0]);
    return out;
  };
  return r;
}
const two = (n) => String(n).padStart(2, "0");

export function syntheticGuide(seed, { id = "SYN", rows = 24, rules = 14, storeRules = 1, linkedRules = 4, countRules = 2 } = {}) {
  const r = rng(seed);
  const classified = (level) => ({ level: ["U", "C", "S", "TS"][level], reason: ["1.4(a)"], declassify: r.pick([{ years: 10 }, { years: 25 }, { date: "2040-06-30" }, { exemption: "50X1-HUM" }, { exemption: "25X3", years: 40 }]), ...(r.chance(0.3) ? { release: r.pick(["NOFORN", ["USA", "GBR"], ["USA", "GBR", "CAN"]]) } : {}) });
  const elements = [];
  for (let i = 1; i <= rows; i++) {
    const x = { id: `e${two(i)}`, element: `synthetic element ${two(i)}`, level: "U" };
    if (i % 6 === 0) Object.assign(x, classified(1 + r.int(3)));
    else if (i % 7 === 0) x.cui = ["CUI"];
    elements.push(x);
    if (i % 8 === 0) elements.push({ id: `e${two(i)}z`, element: x.element, if: [{ attr: "zone", op: "eq", value: "north" }, ...(r.chance(0.5) ? [{ attr: "size", op: "ge", value: 10 }] : [])], ...classified(Math.max(2, ["U", "C", "S", "TS"].indexOf(x.level))) });
  }
  const open = elements.filter((e) => e.level === "U" && !e.if);
  const compilation = [];
  for (let i = 1; i <= rules; i++) {
    const scope = i <= storeRules ? "store" : i <= storeRules + linkedRules ? "linked" : "subject";
    const counted = i > rules - countRules;
    const parts = r.some(open, counted ? 1 + r.int(2) : r.pick([2, 2, 2, 3, 4])).map((e) => e.id);
    compilation.push({ id: `c${two(i)}`, ...(counted ? { atLeast: 2 + r.int(2), of: parts } : { all: parts }), scope, ...classified(2 + r.int(2)) });
  }
  return {
    format: "align-scg/1", id, title: `Synthetic guide ${seed}`, note: "Synthetic. It describes nothing real.", issued: "2026-01-01",
    approved: { by: "Synthetic authority", position: "Test role" }, queue: "synthetic-review",
    attributes: { zone: { type: "string", values: ["north", "south", "east"] }, size: { type: "int" } }, elements, compilation,
  };
}
export const STORES = [
  { name: "OPEN-A", level: 0, controls: ["CUI"], alternates: ["OPEN-B", "MID"] },
  { name: "OPEN-B", level: 0, audience: ["USA", "GBR"] },
  { name: "SHARED", level: 2, controls: ["CUI"], audience: ["USA", "GBR"], alternates: ["MID", "HIGH"] },
  { name: "MID", level: 2, controls: ["CUI"] },
  { name: "HIGH", level: 3, controls: ["CUI", "ORCON"] },
];

const WIDE = (s) => s.replace(/[a-z0-9]/gi, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
export const disguise = (r, s) => r.pick([s, s, s, s.toUpperCase(), ` ${s}  `, WIDE(s), `${s.slice(0, 2)}\u200b${s.slice(2)}`]);

// Sends `count` operations at a gate and returns the list of what was sent and answered.
export function drive(gate, guide, { seed, count, subjects = 40, only, prefix = "r" }) {
  const r = rng(seed);
  const names = [...new Set(guide.elements.map((e) => e.element))];
  const stores = gate.stores.map((s) => s.name);
  const journal = [];
  const live = [];
  let n = 0;
  const subject = () => `subject ${two(r.int(subjects))}`;
  const date = () => `20${two(20 + r.int(8))}-${two(1 + r.int(12))}-${two(1 + r.int(28))}`;
  const fact = (about = subject()) => {
    const f = { subject: disguise(r, about), element: r.chance(0.02) ? "something the guide does not name" : disguise(r, r.pick(names)) };
    if (r.chance(0.93)) f.attrs = { zone: r.chance(0.97) ? r.pick(["north", "South", "east"]) : "nowhere", size: r.int(20) };
    if (r.chance(0.2)) f.value = `made-up ${r.int(1000)}`;
    if (r.chance(0.1)) f.partial = true;
    return f;
  };
  const source = () => ({ ref: `source ${r.int(500)}`, ...(r.chance(0.06) ? { marking: r.chance(0.9) ? { level: r.int(4), declassify: "2044-02-29", ...(r.chance(0.3) ? { noforn: true } : {}), ...(r.chance(0.2) ? { controls: ["ORCON"] } : {}) } : { level: "secret-ish" } } : {}) });
  const facts = () => {
    const about = r.chance(0.6) ? subject() : undefined;
    return Array.from({ length: r.pick([1, 1, 1, 2, 3]) }, () => fact(about));
  };
  const where = () => (r.chance(0.75) ? r.pick(stores.slice(0, 3)) : r.pick(stores));
  const id = () => `${prefix}${++n}`;
  const log = (op, input, result) => {
    journal.push({ op, input, result });
    for (const x of [result].flat()) if (x.store && x.id && !live.includes(x.id)) live.push(x.id);
    return result;
  };
  const gone = (x) => live.includes(x) && live.splice(live.indexOf(x), 1);
  const OPS = {
    write: () => {
      const input = { id: id(), store: where(), date: date(), facts: facts(), sources: Array.from({ length: 1 + r.int(3) }, source) };
      log("write", input, gate.write(input));
      if (r.chance(0.08)) log("write", input, gate.write(structuredClone(input)));
      if (r.chance(0.02)) log("write", { ...input, facts: facts() }, gate.write({ ...input, facts: facts() }));
    },
    update: () => {
      if (!live.length) return;
      const input = { id: r.pick(live), date: date(), facts: facts(), sources: r.chance(0.5) ? [source()] : [], ...(r.chance(0.3) ? { store: where() } : {}) };
      log("update", input, gate.update(input));
      if (r.chance(0.1)) log("update", input, gate.update(input));
    },
    remove: () => {
      if (!live.length) return;
      const x = r.pick(live);
      log("remove", { id: x }, gate.remove(x, { by: "tester" }));
      gone(x);
    },
    link: () => {
      const input = { a: disguise(r, subject()), b: disguise(r, subject()), kind: r.chance(0.5) ? "alias" : "related" };
      const out = log("link", input, gate.link(input));
      for (const m of out.moved) if (!m.to) gone(m.id);
    },
    unlink: () => {
      const l = journal.filter((j) => j.op === "link").at(-1 - r.int(5));
      if (l) log("unlink", l.input, gate.unlink({ ...l.input, by: "tester" }));
    },
    derive: () => {
      if (live.length < 3) return;
      const op = r.pick(["merge", "merge", "transform", "split"]);
      const from = r.some(live, op === "merge" ? 2 + r.int(2) : 1);
      const input = { op, from, date: date(), ...(r.chance(0.3) ? { retire: true } : {}) };
      if (op === "split") {
        const k = gate.find(from[0]).record.facts.length;
        input.parts = Array.from({ length: k }, (_, i) => ({ id: id(), store: where(), facts: r.chance(0.9) ? [i] : [0] }));
      } else Object.assign(input, { id: id(), store: where() }, r.chance(0.3) ? { facts: facts(), sources: [source()] } : {});
      const out = log("derive", input, gate.derive(input));
      if (input.retire && out.every((x) => x.store)) from.forEach(gone);
      if (r.chance(0.1)) log("derive", input, gate.derive(input));
    },
    resolve: () => {
      const q = gate.queue({ limit: 400 }).filter((x) => x.held && x.kind !== "id-reused");
      if (!q.length) return;
      const t = gate.item(r.pick(q).ticket);
      if (r.chance(0.3)) {
        gate.resolve(t.ticket, { by: "tester", action: "reject" });
        const ids = t.body.input?.parts?.map((p) => p.id) ?? [t.record];
        if (t.body.op !== "update") for (const x of ids) log("placed", { id: x }, { outcome: "rejected" });
        return;
      }
      if (t.body.op === "update" && !live.includes(t.record)) return;
      if (t.body.op === "derive" && !t.body.input.from.every((x) => live.includes(x))) return;
      const correct = t.body.op === "parked" || t.body.op === "derive" ? { store: r.pick(stores) } : { store: r.pick(stores), facts: facts() };
      const out = gate.resolve(t.ticket, { by: "tester", action: "release", correct });
      if (t.body.op === "parked") {
        if (out.result) log("placed", { id: t.record }, { id: t.record, store: out.result.store });
      } else {
        const input = { ...t.body.input, ...correct };
        // A record sent again under the same id after a person corrected it replaces what was waiting.
        log(t.body.op, input, out.result);
        if (t.body.op === "derive" && input.retire && out.result.every((x) => x.store)) input.from.forEach(gone);
      }
    },
  };
  const mix = only ?? { write: 60, update: 9, remove: 6, link: 6, unlink: 2, derive: 11, resolve: 6 };
  const bag = Object.entries(mix).flatMap(([k, w]) => Array(w).fill(k));
  for (let i = 0; i < count; i++) OPS[r.pick(bag)]();
  return journal;
}

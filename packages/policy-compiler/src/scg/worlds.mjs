// Small made-up guides, stores and operations for check.mjs, dense enough that most operations meet a rule. Synthetic:
// elements are numbers and mean nothing.
import { rng } from "./sim.mjs";

const LEVELS = ["U", "C", "S", "TS"];
const LONG = ["Unclassified", "confidential", " Secret ", "Top Secret"];
const COUNTRIES = [["USA"], ["USA", "GBR"], ["USA", "GBR", "CAN"], ["AUS", "USA"]];

export function randomGuide(r, id, { rows = 5 + r.int(5), rules = 3 + r.int(5), shared = [], open = false } = {}) {
  const limits = (level) => ({
    level: r.chance(0.2) ? LONG[level] : LEVELS[level],
    ...(level ? { reason: r.some(["1.4(a)", "1.4(c)", "1.4(h)"], 1 + r.int(2)), declassify: r.pick([{ years: 1 + r.int(25) }, { years: 25 }, { date: `20${30 + r.int(30)}-0${1 + r.int(9)}-1${r.int(10)}` }, { exemption: "50X1-HUM" }, { exemption: "50X2-WMD" }, { exemption: "25X4", years: 26 + r.int(25) }, { exemption: "25X9", date: "2061-02-03" }]) } : {}),
    ...(r.chance(0.35) ? { release: r.pick(["NOFORN", ...COUNTRIES]) } : {}),
    ...(r.chance(0.15) ? { controls: r.some(["ORCON", "PROPIN"], 1 + r.int(2)) } : {}),
    ...(r.chance(0.15) ? { cui: r.some(["CUI//SP-PVCY", "CUI//SP-PERS"], 1 + r.int(2)) } : {}),
  });
  const attributes = { zone: { type: "string", values: ["north", "South", "east"] }, note: { type: "string" }, size: { type: "int" }, live: { type: "bool" } };
  const test = () => r.pick([
    () => ({ attr: "zone", op: r.pick(["eq", "ne"]), value: r.pick(["north", "SOUTH", "east"]) }),
    () => ({ attr: "zone", op: "in", value: r.some(["north", "south", "east"], 2) }),
    () => ({ attr: "note", op: r.pick(["eq", "ne"]), value: r.pick(["Red", "blue"]) }),
    () => ({ attr: "size", op: r.pick(["eq", "ne", "lt", "le", "gt", "ge"]), value: 5 + r.int(3) }),
    () => ({ attr: "live", op: r.pick(["eq", "ne"]), value: r.chance(0.5) }),
  ])();
  const elements = [];
  for (let i = 1; i <= rows; i++) {
    const name = shared.length && r.chance(0.3) ? r.pick(shared) : `element ${id} ${i}`;
    elements.push({ id: `e${i}`, element: name, ...(r.chance(0.3) ? { also: [`other name ${id} ${i}`] } : {}), ...(open ? { level: "U" } : limits(r.pick([0, 0, 0, 0, 1, 2, 3]))) });
    while (r.chance(open ? 0.1 : 0.35)) elements.push({ id: `e${i}x${elements.length}`, element: name, if: Array.from({ length: 1 + r.int(2) }, test), ...limits(r.int(4)) });
  }
  const level = (x) => LONG.map((l) => l.trim().toUpperCase()).indexOf(x.trim().toUpperCase()) + LEVELS.indexOf(x) + 1;
  const compilation = [];
  for (let i = 1; i <= rules; i++) {
    const counted = r.chance(0.35);
    const low = elements.filter((e) => level(e.level) < 3);
    if (low.length < 2) break;
    const parts = r.some(low, counted ? 1 + r.int(3) : r.pick([2, 2, 3]));
    if (!counted && parts.length < 2) continue;
    const most = Math.max(...parts.map((p) => level(p.level)));
    const l = limits(Math.min(3, Math.max(1, most + r.int(3))));
    compilation.push({ id: `c${i}`, ...(counted ? { atLeast: 2 + r.int(2), of: parts.map((p) => p.id) } : { all: parts.map((p) => p.id) }), ...(r.chance(0.3) ? {} : { scope: r.pick(["subject", "linked", "linked", "store"]) }), ...l });
  }
  const year = 2015 + r.int(12);
  return {
    format: "align-scg/1", id, title: `Synthetic guide ${id}`, note: "Synthetic. It describes nothing real.", issued: `${year}-03-0${1 + r.int(9)}`, ...(r.chance(0.3) ? { reviewed: `${year + 1}-0${1 + r.int(9)}-11` } : {}),
    approved: { by: "Synthetic authority", position: "Test role" }, queue: `queue-${id}`, attributes, elements, compilation,
  };
}

function counting(r) {
  const top = { level: "S", reason: ["1.4(a)"], declassify: { years: 25 } };
  const g = randomGuide(r, "NUM", { open: true, rows: 3, rules: 0 });
  g.elements = g.elements.filter((e) => !e.if);
  g.compilation = [2, 3, 4].map((atLeast, i) => ({ id: `n${atLeast}`, atLeast, of: r.some(["e1", "e2", "e3"], 1 + r.int(2)), scope: ["subject", "linked", "store"][(i + r.int(3)) % 3], ...top }));
  return { guides: [g], stores: [{ name: "ALFA", level: 0, alternates: ["BRAVO"] }, { name: "BRAVO", level: 0 }, { name: "CARLO", level: 2 }] };
}
export function randomWorld(seed) {
  const r = rng(seed);
  // Every other world is about combinations of open facts, so most writes get as far as the rules on combinations.
  const open = seed % 2 === 0;
  const guides = [randomGuide(r, "ONE", { open })];
  if (r.chance(open ? 0.1 : 0.35)) guides.push(randomGuide(r, "TWO", { rows: 3, rules: 2, shared: guides[0].elements.map((e) => e.element) }));
  // Every fifth world is about counting: "two or more" rules, one or two subjects, few records changed many times.
  if (seed % 5 === 0) return { ...counting(r), remember: r.chance(0.85) };
  // Now and then a wide one: many rules, three guides, ten stores.
  const wide = seed % 25 === 12;
  if (wide) guides.splice(0, guides.length, randomGuide(r, "ONE", { open, rows: 14, rules: 16 }), randomGuide(r, "TWO", { open, rows: 4, rules: 3 }), randomGuide(r, "THREE", { open, rows: 4, rules: 3 }));
  const names = ["ALFA", "BRAVO", "CARLO", "DELTA", "ECHO", "FOX", "GOLF", "HOTEL", "INDIA", "JULIET"].slice(0, wide ? 10 : 3 + r.int(3));
  const stores = names.map((name, i) => ({
    name, level: i === 0 ? 0 : i === names.length - 1 && r.chance(0.8) ? 3 : r.int(4),
    ...(r.chance(0.3) ? { audience: r.pick(COUNTRIES) } : {}),
    ...(r.chance(0.7) ? { controls: r.some(["CUI", "ORCON", "PROPIN"], 1 + r.int(3)) } : {}),
    ...(r.chance(0.6) ? { alternates: r.some(names, 1 + r.int(3)) } : {}),
  }));
  return { guides, stores, remember: r.chance(0.7), asOf: r.chance(0.5) ? `202${r.int(10)}-0${1 + r.int(9)}-0${1 + r.int(9)}` : undefined };
}

const FULL = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
const spell = (r, s) => r.pick([s, s, s, s.toUpperCase(), ` ${s.replace(" ", " \u00a0 ")}\t`, FULL(s), `${s.slice(0, 1)}\u200b${s.slice(1)}`]);

// The next operation, chosen from what the expected state says is there: [name, ...arguments].
export function nextOp(r, model, n, { subjects = 5 } = {}) {
  const rules = model.rules;
  const recs = [...model.s.recs.values()];
  const live = recs.filter((x) => x.state === "stored").map((x) => x.id);
  const stores = model.stores.map((s) => s.name);
  const odd = ["it's \"q\"", "#sub", "stra\u00dfe", "__proto__"];
  const subject = () => (r.chance(0.04) ? r.pick(odd) : `sub ${r.int(subjects)}`);
  const day = () => r.pick([`20${20 + r.int(9)}-0${1 + r.int(9)}-1${r.int(10)}`, "2024-02-29", "2028-02-29"]);
  const fact = () => {
    const row = r.pick(rules.rows);
    const f = { subject: spell(r, subject()), element: r.chance(0.02) ? "nobody knows this" : spell(r, r.pick(row.names)) };
    if (r.chance(0.92)) {
      f.attrs = { zone: r.pick(["north", "South", "EAST"]), note: r.pick(["red", "Blue", "green"]), size: 4 + r.int(5), live: r.chance(0.5) };
      if (r.chance(0.04)) delete f.attrs[r.pick(Object.keys(f.attrs))];
      if (r.chance(0.02)) Object.assign(f.attrs, r.pick([{ zone: "nowhere" }, { size: "5" }, { size: 5.5 }, { extra: 1 }, { live: 1 }, { note: null }, { note: "\ufffd" }]));
    }
    if (r.chance(0.1)) f.value = `made up ${r.int(50)}`;
    if (r.chance(0.05)) f.origin = "somewhere#1";
    return f;
  };
  const facts = () => {
    const l = Array.from({ length: r.pick([1, 1, 1, 2, 2, 3]) }, fact);
    if (l.length > 1 && r.chance(0.6)) for (const f of l) f.subject = l[0].subject;
    if (r.chance(0.02)) return r.pick([[], undefined, [null], [{ subject: "", element: "x" }], [{ subject: "a" }], [{ element: "x" }], [{ subject: "\u200b", element: "x" }], [{ subject: "a", element: "x", attrs: [] }], [...l, { subject: 5, element: "x" }]]);
    return l;
  };
  const source = () => {
    const s = { ref: `ref ${r.int(30)}` };
    if (r.chance(0.12)) s.marking = r.chance(0.85)
      ? { level: r.int(4), declassify: r.pick(["2044-02-29", "2031-01-01", "9999-12-31"]), ...(r.chance(0.3) ? { noforn: true } : {}), ...(r.chance(0.3) ? { release: r.pick([...COUNTRIES, ["GBR"]]) } : {}), ...(r.chance(0.2) ? { controls: ["ORCON"] } : {}), ...(r.chance(0.2) ? { cui: ["CUI//SP-PERS"] } : {}), ...(r.chance(0.2) ? { codes: ["25X1"] } : {}) }
      : r.pick([null, { level: 5 }, { level: 2 }, { level: "S" }, { level: 1, declassify: "2030-02-30" }, { level: 0, colour: "red" }, { level: 0, controls: [""] }]);
    return s;
  };
  const sources = () => (r.chance(0.02) ? r.pick([[], undefined, [{}], [{ ref: "" }], ["ref 1"], [{ ref: "ok" }, { ref: 7 }], [null], [{ ref: "ok" }, null]]) : Array.from({ length: 1 + r.int(2) }, source));
  const where = () => (r.chance(0.015) ? "NOWHERE" : r.pick(r.chance(0.5) ? stores.slice(0, 2) : stores));
  const date = () => (r.chance(0.02) ? r.pick(["2025-02-29", "today", undefined, "2025-1-1", 20250101]) : day());
  const id = r.chance(0.05) ? `${r.pick(["__proto__", "it's", 'say "x"', "a,b", "#n", "caf\u00e9 ", "\ud83d\ude00", "line\nbreak", "constructor"])}${r.chance(0.5) ? n : ""}` : `r${n}`;
  const OPS = {
    write: () => ["write", { id: r.chance(0.01) ? r.pick(["", null, "\u0000"]) : id, store: where(), date: date(), facts: facts(), sources: sources() }],
    // The same again, in another key order, or the same id with other content.
    again: () => {
      const t = r.pick(model.log?.filter((o) => ["write", "update", "derive"].includes(o[0])).slice(-15) ?? []);
      if (!t) return OPS.write();
      const back = Object.fromEntries(Object.entries(t[1]).reverse());
      return [t[0], t[0] === "write" && r.chance(0.35) ? { ...back, facts: facts() } : back];
    },
    update: () => {
      const x = r.chance(0.04) ? r.pick([...recs.map((y) => y.id), "none"]) : r.pick(live);
      if (!x) return OPS.write();
      const v = model.s.recs.get(x)?.version ?? 1;
      return ["update", { id: x, date: date(), facts: facts(), ...(r.chance(0.6) ? { sources: [source()] } : {}), ...(r.chance(0.35) ? { store: where() } : {}), ...(r.chance(0.2) ? { expects: r.chance(0.7) ? v : v + 1 } : {}) }];
    },
    remove: () => ["remove", r.chance(0.15) ? r.pick([...recs.map((y) => y.id), "none"]) : (r.pick(live) ?? "none"), r.chance(0.9) ? { by: "tester" } : undefined],
    link: () => ["link", { a: spell(r, subject()), b: spell(r, subject()), ...(r.chance(0.2) ? {} : { kind: r.pick(["alias", "related", ...(r.chance(0.03) ? ["friend"] : [])]) }), ...(r.chance(0.8) ? { by: "tester" } : {}) }],
    unlink: () => {
      const l = r.pick(model.s.links);
      return ["unlink", l && r.chance(0.9) ? { a: spell(r, l.b), b: l.a, kind: l.kind, by: "tester" } : { a: subject(), b: subject() }];
    },
    derive: () => {
      if (live.length < 2) return OPS.write();
      const op = r.pick(["merge", "merge", "transform", "split", "split"]);
      const from = r.some(live, op === "merge" ? 1 + r.int(3) : 1);
      const input = { op, from, date: date(), ...(r.chance(0.4) ? { retire: true } : {}), ...(r.chance(0.3) ? { sources: [source()] } : {}) };
      if (r.chance(0.04)) Object.assign(input, r.pick([{ op: "join" }, { from: [] }, { from: ["none"] }, { from: "r1" }, { op: "split", from: live.slice(0, 2), parts: [{ id, store: stores[0], facts: [0] }] }, { op: "split", parts: [] }]));
      if (input.op === "split" && !input.parts) {
        const k = model.s.recs.get(from[0]).raw.length;
        input.parts = Array.from({ length: k }, (_, i) => ({ id: r.chance(0.02) ? "same" : `${id}p${i}`, store: where(), facts: r.chance(0.94) ? [i, ...(r.chance(0.2) ? [r.int(k)] : [])] : r.pick([[0], [], undefined, [i, k], [-1, i], [0.5]]), ...(r.chance(0.3) ? { date: day() } : {}) }));
      } else if (input.op !== "split") Object.assign(input, { id: r.chance(0.03) ? r.pick(live) : id, store: where() }, r.chance(0.3) ? { facts: facts() } : {});
      return ["derive", input];
    },
    resolve: () => {
      const open = model.s.tickets.filter((t) => !t.done);
      const t = r.chance(0.05) ? r.pick(model.s.tickets) : r.pick(open.filter((x) => x.body).length && r.chance(0.8) ? open.filter((x) => x.body) : open);
      if (!t) return ["resolve", 999, { by: "tester", action: "reject" }];
      const by = r.chance(0.03) ? r.pick(["", undefined]) : "a person";
      const action = r.chance(0.03) ? r.pick(["note", "approve", "reject"]) : !t.body ? "note" : r.pick(["release", "release", "release", "reject"]);
      const correct = {};
      if (r.chance(0.6)) correct.store = where();
      if (r.chance(0.6) && t.body?.op !== "parked") Object.assign(correct, { facts: facts(), date: day() });
      if (t.kind === "id-reused" && r.chance(0.8)) correct.id = r.chance(0.9) ? `${id}n` : t.record;
      return ["resolve", t.ticket, { by, action, ...(r.chance(0.85) ? { correct } : {}) }];
    },
  };
  const bag = model.rules.mixes.length === 3 && model.rules.mixes.every((c) => c.atLeast) ? { write: 25, again: 2, update: 40, remove: 12, link: 5, unlink: 3, derive: 6, resolve: 7 } : model.rules.rows.every((x) => x.limits.level === 0 || x.tests.length) ? { write: 40, again: 3, update: 8, remove: 5, link: 16, unlink: 9, derive: 11, resolve: 8 } : { write: 40, again: 6, update: 11, remove: 6, link: 8, unlink: 4, derive: 14, resolve: 14 };
  let x = r.int(Object.values(bag).reduce((a, b) => a + b));
  for (const [k, w] of Object.entries(bag)) if ((x -= w) < 0) return OPS[k]();
}

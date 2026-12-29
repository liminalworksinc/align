// Made-up rule sets and requests for finding bugs. Never a source of scores.
export function rng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (a, b) => a + Math.floor(next() * (b - a + 1));
  return { next, int, pick: (l) => l[int(0, l.length - 1)], chance: (p) => next() < p, some: (l, n) => [...l].sort(() => next() - 0.5).slice(0, n) };
}
const WORDS = ["alpha", "bravo", "a", "ab", "it's", 'q"q', "back\\slash", "per%cent", "st*r", "né", "😀x", "$" + "{x}", "line\nbreak", "", " ", "_u", "\u2028", "NULL", "true"];
const NOW = 1798761600;

export function randomRuleSet(r, count, { history = true } = {}) {
  const attributes = {
    "principal.id": "string", "principal.level": "int", "principal.roles": "set", "principal.active": "bool", "principal.in": "string",
    "resource.owner": "string", "resource.level": "int", "resource.tags": "set", "resource.sealed": "bool", "resource.state": "string",
    "context.now": "timestamp", "context.amount": "int", "context.to": "string", "context.mfa": "bool", "context.expires": "timestamp",
  };
  const by = (t) => Object.keys(attributes).filter((k) => attributes[k] === t);
  const derived = history
    ? [
        { name: "derived.spent", kind: "sum", field: "amount", seconds: 86400, match: [{ field: "who", attr: "principal.id" }], plus: "context.amount" },
        { name: "derived.uses", kind: "count", seconds: 3600, match: [{ field: "who", attr: "principal.id" }, { field: "ok", attr: "principal.active" }] },
        { name: "derived.total", kind: "sum", field: "amount", seconds: 100 },
      ]
    : [];
  const nums = [...by("int"), ...by("timestamp"), ...derived.map((d) => d.name)];
  const word = () => r.pick(WORDS);
  const num = (a) => (attributes[a] === "timestamp" ? NOW + r.int(-3, 3) * 3600 : r.chance(0.05) ? r.pick([9007199254740991, -9007199254740991]) : r.int(-3, 12));
  const setOp = () => (r.chance(0.5) ? { attr: r.pick(by("set")) } : { lits: r.some(WORDS, r.int(1, 4)) });
  const atom = () => {
    switch (r.int(0, 7)) {
      case 0: return { op: "has", attr: r.pick([...Object.keys(attributes), ...derived.map((d) => d.name)]) };
      case 1: return { op: r.pick(["eq", "ne"]), left: { attr: r.pick(by("string")) }, right: r.chance(0.6) ? { lit: word() } : { attr: r.pick(by("string")) } };
      case 2: return { op: r.pick(["eq", "ne"]), left: { attr: r.pick(by("bool")) }, right: r.chance(0.7) ? { lit: r.chance(0.5) } : { attr: r.pick(by("bool")) } };
      case 3:
      case 4: {
        const a = r.pick(nums);
        const [l, x] = [{ attr: a }, r.chance(0.7) ? { lit: num(a) } : { attr: r.pick(nums) }];
        return { op: r.pick(["eq", "ne", "lt", "le", "gt", "ge"]), ...(r.chance(0.8) ? { left: l, right: x } : { left: x, right: l }) };
      }
      case 5: return r.chance(0.5) ? { op: "in", left: { attr: r.pick(by("string")) }, right: setOp() } : { op: "in", left: { lit: word() }, right: { attr: r.pick(by("set")) } };
      case 6: {
        const l = { attr: r.pick(by("set")) };
        const x = setOp();
        return { op: r.pick(["subset", "overlaps"]), ...(r.chance(0.5) ? { left: l, right: x } : { left: x, right: l }) };
      }
      default: return { op: r.pick(["startsWith", "endsWith", "contains"]), left: { attr: r.pick(by("string")) }, right: { lit: r.pick(WORDS.filter(Boolean)) } };
    }
  };
  const expr = (d) => {
    const k = d <= 0 ? 9 : r.int(0, 9);
    if (k < 3) return { op: "and", args: Array.from({ length: r.int(1, 3) }, () => expr(d - 1)) };
    if (k < 5) return { op: "or", args: Array.from({ length: r.int(1, 3) }, () => expr(d - 1)) };
    if (k === 5) return { op: "not", arg: expr(d - 1) };
    if (k === 6 && r.chance(0.1)) return { op: r.pick(["true", "false"]) };
    return atom();
  };
  const window = () => {
    const w = {};
    if (r.chance(0.3)) w.from = NOW + r.int(-2, 2) * 86400;
    if (r.chance(0.3)) w.until = NOW + r.int(-2, 5) * 86400;
    if (r.chance(0.6)) w.days = r.some([0, 1, 2, 3, 4, 5, 6], r.int(1, 7));
    if (r.chance(0.6) || !Object.keys(w).length) [w.start, w.end] = [r.int(0, 1439), r.int(0, 1439)];
    if (r.chance(0.5)) w.offset = r.int(-840, 840);
    return w;
  };
  const actions = ["read", "write", "approve it", "it's"];
  const resourceTypes = ["Doc", "Order", "odd type", "action"];
  return {
    format: "align-policy/1", name: "made up", version: 1,
    schema: { actions, resourceTypes, attributes, ...(history ? { history: { who: "string", amount: "int", ok: "bool" } } : {}) },
    ...(history ? { derived } : {}),
    machines: [{ id: "m1", action: "write", resourceType: "Order", state: "resource.state", to: "context.to", transitions: [{ from: "a", to: "ab" }, { from: "ab", to: "alpha", when: expr(1) }] }],
    rules: Array.from({ length: count }, (_, i) => ({
      id: `R-${i + 1}`, effect: r.chance(0.7) ? "permit" : "forbid",
      actions: r.chance(0.15) ? "*" : r.some(actions, r.int(1, 2)), resourceTypes: r.chance(0.2) ? "*" : r.some(resourceTypes, r.int(1, 2)),
      ...(r.chance(0.95) ? { when: expr(3) } : {}), ...(r.chance(0.2) ? { window: window() } : {}),
    })),
  };
}

export function randomRequest(r, rs) {
  const { attributes, actions, resourceTypes, history } = rs.schema;
  const value = (t) => {
    if (t === "string") return r.pick(WORDS);
    if (t === "bool") return r.chance(0.5);
    if (t === "int") return r.chance(0.03) ? r.pick([9007199254740991, -9007199254740991, 0]) : r.int(-4, 13);
    if (t === "timestamp") return NOW + r.pick([r.int(-3, 3) * 3600, r.int(-3, 3) * 86400, r.int(-700000, 700000)]);
    return r.some(WORDS, r.int(0, 4));
  };
  const q = { action: r.pick(actions), resourceType: r.pick(resourceTypes), principal: {}, resource: {}, context: {} };
  const miss = r.pick([0, 0.1, 0.4]);
  for (const [k, t] of Object.entries(attributes)) if (!r.chance(miss)) q[k.split(".")[0]][k.split(".")[1]] = value(t);
  if (history && r.chance(0.8))
    q.history = Array.from({ length: r.int(0, 5) }, () => ({ at: (q.context.now ?? NOW) - r.pick([0, 1, 99, 100, 3599, 3600, 86399, 86400, -1]), who: r.chance(0.6) ? (q.principal.id ?? "a") : r.pick(WORDS), amount: r.chance(0.03) ? 9007199254740991 : r.int(-3, 9), ok: r.chance(0.6) }));
  if (r.chance(0.12)) spoil(r, q);
  return q;
}
const BAD = [null, 1.5, "x\u0000", "\uFFFD", "a\ud800", "\udc00b", 9007199254740992, -9007199254740992, 1e300, [], {}, [1], ["a", null], ["\ud83d"], true, 0, "0", -1, 253402300800, [["a"]]];
function spoil(r, q) {
  switch (r.int(0, 8)) {
    case 0: q.extra = 1; break;
    case 1: q[r.pick(["principal", "resource", "context"])] = r.pick([null, [], "x", 3, ["a"]]); break;
    case 2: q[r.pick(["principal", "resource", "context"])] = { other: 1 }; break;
    case 3: q[r.pick(["action", "resourceType"])] = r.pick(["none", null, 3, ["read"], "Read"]); break;
    case 4: delete q[r.pick(["action", "resourceType", "principal", "resource", "context"])]; break;
    case 5: q.history = r.pick([null, {}, "x", [1], [{}], [{ at: 5 }], [{ at: 5, who: "a", amount: 1, ok: 1 }], [{ at: 5, who: "a", amount: 1, ok: true, more: 1 }], Array(1001).fill({ at: 5, who: "a", amount: 1, ok: true })]); break;
    default: {
      const ns = r.pick(["principal", "resource", "context"]);
      const ks = Object.keys(q[ns]);
      if (ks.length) q[ns][r.pick(ks)] = r.pick(BAD);
    }
  }
}

// Requests for a Cedar policy set that comes with none. Everything is drawn from what the policies mention: their entities,
// texts, patterns and numbers with near misses, the attributes they read, and values that are missing or of the wrong
// type. With a schema, every request fits it, because Cedar would refuse the others.
import { canon, datetime, kindOf, uidText } from "./cedar-values.mjs";

export function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const plain = (v) => {
  switch (kindOf(v)) {
    case "Entity": return { __entity: { type: v.type, id: v.id } };
    case "Set": return v.items.map(plain);
    case "Record": return Object.fromEntries([...v.m].map(([k, x]) => [k, plain(x)]));
    case "decimal": return { __extn: { fn: "decimal", arg: /"(.*)"/.exec(canon(v))[1] } };
    case "ipaddr": return { __extn: { fn: "ip", arg: ipOf(v) } };
    case "datetime": return { __extn: { fn: "datetime", arg: new Date(Number(v.v)).toISOString() } };
    case "duration": return { __extn: { fn: "duration", arg: `${v.v}ms` } };
    default: return v;
  }
};
const ipOf = (v) => (v.six ? Array.from({ length: 8 }, (_, i) => ((v.v >> BigInt(112 - 16 * i)) & 0xffffn).toString(16)).join(":") : Array.from({ length: 4 }, (_, i) => (v.v >> BigInt(24 - 8 * i)) & 0xffn).join(".")) + (v.prefix === (v.six ? 128 : 32) ? "" : `/${v.prefix}`);

// policies: Cedar JSON policies, already read. map: from the import, used only to learn which attributes are read.
export function cedarCases(policies, map, schema, { count = 200, seed = 1 } = {}) {
  const r = random(seed);
  const pick = (l) => l[Math.floor(r() * l.length)];
  const pool = { String: new Set(["", "zz"]), Long: new Set([0n, 1n]), decimal: new Set(["0.5", "-1.0"]), ipaddr: new Set(["10.0.0.1", "::1", "127.0.0.1"]), datetime: new Set([0n, 1800000000000n]), duration: new Set([0n]) };
  const ids = new Map();
  const id = (type, name) => (ids.has(type) || ids.set(type, new Set()), ids.get(type).add(name));
  const actions = new Map();
  const tagKeys = new Set(["k"]);
  const add = (v) => {
    const k = kindOf(v);
    if (k === "Entity") id(v.type, v.id);
    else if (k === "Set") v.items.forEach(add);
    else if (k === "Record") [...v.m.values()].forEach(add);
    else if (k !== "Bool") pool[k].add(v);
  };
  const walk = (e) => {
    if (Array.isArray(e)) return e.forEach(walk);
    if (!e || typeof e !== "object") return undefined;
    for (const [k, x] of Object.entries(e)) {
      if (k === "Value") {
        if (x?.__entity) id(x.__entity.type, x.__entity.id);
        else if (typeof x === "string") pool.String.add(x);
        else if (typeof x === "bigint") for (const n of [x - 1n, x, x + 1n]) pool.Long.add(n);
      } else if (k === "like") {
        const one = (w) => x.pattern.map((p) => (p === "Wildcard" ? pick(w) : p.Literal)).join("");
        for (const w of [[""], ["x"], ["", "/", "a b"]]) pool.String.add(one(w));
        pool.String.add(one([""]).slice(1)).add(one([""]).slice(0, -1)).add(`y${one([""])}y`);
        walk(x.left);
      } else if (["ip", "decimal", "datetime", "duration"].includes(k) && typeof x[0]?.Value === "string") {
        const s = x[0].Value;
        if (k === "ip") pool.ipaddr.add(s).add(s.replace(/\/\d+$/, "")).add(s.replace(/\d+(\/\d+)?$/, "77"));
        else if (k === "decimal") pool.decimal.add(s).add(`${s.split(".")[0]}.0001`).add(`${s.split(".")[0]}.9999`);
        else if (k === "datetime") {
          const d = datetime(s);
          if (d) for (const n of [-1n, 0n, 1n]) pool.datetime.add(d.v + n);
        } else {
          const m = /^(\d+)([dhms]|ms)$/.exec(s);
          const n = m && BigInt(m[1]) * { d: 86400000n, h: 3600000n, m: 60000n, s: 1000n, ms: 1n }[m[2]];
          if (n !== null) for (const y of [-1n, 0n, 1n]) pool.duration.add(n + y), pool.datetime.add(1798675200000n + n + y);
        }
      } else if ((k === "getTag" || k === "hasTag") && typeof x.right?.Value === "string") {
        tagKeys.add(x.right.Value);
        walk(x.left);
      } else if (k === "entity_type") id(x, "e1");
      else walk(x);
    }
    return undefined;
  };
  for (const p of policies) {
    for (const v of ["principal", "resource", "action"]) {
      const c = p[v];
      if (c.entity_type) id(c.entity_type, "e1");
      for (const u of [c.entity, c.in?.entity, ...(c.entities ?? [])].filter(Boolean)) v === "action" ? actions.set(uidText(u.type, u.id), u) : id(u.type, u.id);
    }
    walk((p.conditions ?? []).map((c) => c.body));
  }
  if (schema) for (const [t, d] of schema.entityTypes) d.choices ? d.choices.forEach((c) => id(t, c)) : [id(t, "e1"), id(t, "e2")];
  else {
    actions.set('Action::"else"', { type: "Action", id: "else" });
    for (const t of ["User", "Thing"]) id(t, "e1");
    for (const t of ids.keys()) id(t, "e1");
  }
  for (const k of Object.keys(pool)) pool[k] = [...pool[k]];
  const types = [...ids.keys()];
  const entity = (type) => ({ type, id: pick([...(ids.get(type) ?? ["e1"])]) });
  const extn = (fn, arg) => ({ __extn: { fn, arg } });
  const stamp = (n) => new Date(Number(n)).toISOString();
  const scalar = {
    String: () => pick(pool.String), Long: () => pick(pool.Long), Bool: () => r() < 0.5, decimal: () => extn("decimal", pick(pool.decimal)), ipaddr: () => extn("ip", pick(pool.ipaddr)),
    datetime: () => extn("datetime", stamp(pick(pool.datetime))), duration: () => extn("duration", `${pick(pool.duration)}ms`),
  };
  const typed = (t) => {
    if (scalar[t.type]) return scalar[t.type]();
    if (t.type === "Entity") return { __entity: entity(t.name) };
    if (t.type === "Set") return Array.from({ length: Math.floor(r() * 4) }, () => typed(t.element));
    return Object.fromEntries(Object.entries(t.attributes).filter(([, x]) => x.required || r() < 0.75).map(([k, x]) => [k, typed(x)]));
  };
  // Without a schema: the attributes the policies read, as a tree with the kinds they are compared with.
  const tree = { kids: new Map(), kinds: new Set() };
  const step = (n, k) => (n.kids.has(k) || n.kids.set(k, { kids: new Map(), kinds: new Set(), values: [] }), n.kids.get(k));
  const nodeOf = (t) => {
    if (t.var) return step(tree, t.var);
    if (t.get !== undefined) return step(nodeOf(t.of), `.${t.get}`);
    if (t.tag) return step(nodeOf(t.of), `#${typeof t.tag.value === "string" ? t.tag.value : "k"}`);
    if (t.value !== undefined) return kindOf(t.value) === "Entity" ? step(tree, uidText(t.value.type, t.value.id)) : { kids: new Map(), kinds: new Set() };
    for (const a of t.args ?? t.set ?? t.record.map(([, x]) => x)) nodeOf(a);
    if (t.fn && t.args[0]?.get !== undefined) nodeOf(t.args[0]).kinds.add({ "text after": "string", "text past": "string", "+": "Long", "-": "Long", "*": "Long", neg: "Long" }[t.fn] ?? (t.fn === "toDays" || t.fn.startsWith("toM") || t.fn === "toHours" || t.fn === "toSeconds" ? "duration" : "datetime"));
    return { kids: new Map(), kinds: new Set() };
  };
  if (!schema) for (const a of map.attributes) if (!a.term.template) nodeOf(a.term).kinds.add(a.kind.split(" ")[0]);
  const loose = (node, store) => {
    const names = [...node.kids.keys()];
    const wants = [...node.kinds].filter((k) => k !== "kind");
    if (r() < 0.08) return pick([() => 5n, () => "odd", () => true, () => [], () => ({}), () => ({ __entity: entity(pick(types)) })])();
    if (names.length) {
      if (wants.some((k) => ["in", "type", "text"].includes(k)) || names.some((n) => n[0] === "#") || r() < 0.2) return { __entity: seen(entity(pick(types)), node, store) };
      return Object.fromEntries(names.filter(() => r() < 0.85).map((n) => [n.slice(1), loose(node.kids.get(n), store)]));
    }
    const k = wants.length ? pick(wants) : "text";
    const member = () => (r() < 0.5 ? { __entity: entity(pick(types)) } : scalar.String());
    switch (k) {
      case "string": return scalar.String();
      case "bool": return scalar.Bool();
      case "set": return Array.from({ length: Math.floor(r() * 4) }, member);
      case "entities": return Array.from({ length: Math.floor(r() * 4) }, () => ({ __entity: entity(pick(types)) }));
      case "in": case "type": return { __entity: entity(pick(types)) };
      case "ip": case "networks": return scalar.ipaddr();
      case "text": return pick([scalar.String, scalar.Long, scalar.Bool, member, member])();
      default: return scalar[k]();
    }
  };
  const seen = (u, node, store) => {
    const k = uidText(u.type, u.id);
    if (!store.has(k)) {
      const e = { uid: u, attrs: {}, parents: [], tags: {} };
      store.set(k, e);
      for (const [n, x] of node.kids) if (r() < 0.85) (n[0] === "#" ? e.tags : e.attrs)[n.slice(1)] = loose(x, store);
    }
    return u;
  };
  const order = new Map([...types.flatMap((t) => [...ids.get(t)].map((x) => [uidText(t, x), { type: t, id: x }]))].map(([k, u], i) => [k, { u, i }]));
  const parents = (u, allowed) => {
    const me = order.get(uidText(u.type, u.id))?.i ?? -1;
    // Entities later in the list may be in earlier ones, so there is never a circle.
    const can = [...order.values()].filter((o) => o.i < me && (!allowed || allowed.includes(o.u.type)));
    return can.length ? Array.from({ length: Math.floor(r() * 4) }, () => pick(can).u).filter((x, i, l) => l.indexOf(x) === i) : [];
  };
  // Bends a request towards one policy: its scope first, then one way to make its conditions hold. What this gets wrong
  // only makes the request less interesting, because Cedar itself gives the answer.
  const text = (pattern) => pattern.map((p) => (p === "Wildcard" ? pick(["", "x", "a/b"]) : p.Literal)).join("");
  const aim = (q, store, p) => {
    const act = p.action.entity ?? pick(p.action.entities ?? [null]);
    if (act) {
      const k = uidText(act.type, act.id);
      const def = schema && (schema.actions.get(k)?.principals.length ? schema.actions.get(k) : live.find((a) => a.memberOf.includes(k)));
      if (!schema) q.action = act;
      else if (def) {
        q.action = { type: def.uid.type, id: def.uid.id };
        if (!def.principals.includes(q.principal.type)) q.principal = entity(pick(def.principals));
        if (!def.resources.includes(q.resource.type)) q.resource = entity(pick(def.resources));
        q.context = typed(def.context);
      }
    }
    const node = (u) => {
      const k = uidText(u.type, u.id);
      if (!store.has(k)) store.set(k, { uid: u, attrs: {}, parents: [], tags: {} });
      return store.get(k);
    };
    const join = (u, g) => {
      if (uidText(u.type, u.id) === uidText(g.type, g.id)) return;
      const e = node(u);
      const [a, b] = [order.get(uidText(u.type, u.id))?.i, order.get(uidText(g.type, g.id))?.i];
      if (schema && !schema.entityTypes.get(u.type)?.parents.includes(g.type)) {
        // One step between them, when the schema has one.
        const mid = schema.entityTypes.get(u.type)?.parents.find((t) => schema.entityTypes.get(t)?.parents.includes(g.type));
        const m = mid && [...order.values()].find((o) => o.u.type === mid && o.i < a && o.i > b);
        if (m) join(u, m.u), join(m.u, g);
      } else if (a > b || a === undefined) e.parents.push(g);
      else if (!store.get(uidText(g.type, g.id))?.parents.length) e.parents = [g];
    };
    for (const v of ["principal", "resource"]) {
      const c = p[v];
      if (c.op === "==" && c.entity) q[v] = c.entity;
      if (c.entity_type && q[v].type !== c.entity_type) q[v] = entity(c.entity_type);
      const g = c.op === "in" ? c.entity : c.in?.entity;
      if (g) join(q[v], g);
    }
    if (!schema) for (const v of ["principal", "resource"]) seen(q[v], step(tree, v), store);
    // A place in the request: [read, write].
    const place = (e) => {
      if (e.Var) return e.Var === "context" ? [() => q.context, () => {}] : [() => ({ __entity: q[e.Var] }), (x) => x?.__entity && (q[e.Var] = x.__entity)];
      const x = e["."] ?? (e.getTag && { left: e.getTag.left, attr: e.getTag.right.Value });
      if (e.Value !== undefined) return [() => e.Value, () => {}];
      const m = e.toTime ?? e.offset;
      if (m) return ((at) => at && [at[0], (y) => y?.__extn?.fn === "duration" && at[1](extn("datetime", stamp(1798675200000n + BigInt(y.__extn.arg.slice(0, -2)))))])(place(m[0]));
      if (!x || typeof x.attr !== "string") return null;
      const at = place(x.left);
      if (!at) return null;
      const box = () => {
        let o = at[0]();
        if (o === undefined || typeof o !== "object" || Array.isArray(o)) at[1]((o = {})), (o = at[0]() ?? {});
        return o.__entity ? node(o.__entity)[e["."] ? "attrs" : "tags"] ??= {} : o;
      };
      return [() => box()[x.attr], (y) => (box()[x.attr] = y)];
    };
    const same = { "==": 1, "<=": 1, ">=": 1, lessThanOrEqual: 1, greaterThanOrEqual: 1 };
    const value = (e) => {
      if (e.Value !== undefined) return e.Value;
      for (const f of ["ip", "decimal", "datetime"]) if (typeof e[f]?.[0]?.Value === "string") return extn(f, e[f][0].Value);
      const d = typeof e.duration?.[0]?.Value === "string" && /^(\d+)([dhms]|ms)$/.exec(e.duration[0].Value);
      if (d) return extn("duration", `${BigInt(d[1]) * { d: 86400000n, h: 3600000n, m: 60000n, s: 1000n, ms: 1n }[d[2]]}ms`);
      if (e.Set) return e.Set.map(value);
      return structuredClone(place(e)?.[0]());
    };
    const near = (y, by) => {
      if (typeof y === "bigint") return y + by;
      const f = y?.__extn;
      if (f?.fn === "duration") return extn("duration", `${BigInt(f.arg.slice(0, -2)) + by}ms`);
      if (f?.fn === "datetime") return ((d) => (d ? extn("datetime", stamp(d.v + by)) : y))(datetime(f.arg));
      if (f?.fn === "decimal" && /^-?\d+\.\d{1,4}$/.test(f.arg)) return ((n) => extn("decimal", `${n < 0n ? "-" : ""}${(n < 0n ? -n : n) / 10000n}.${((n < 0n ? -n : n) % 10000n).toString().padStart(4, "0")}`))(BigInt(f.arg.split(".")[0] + f.arg.split(".")[1].padEnd(4, "0")) + by);
      return y;
    };
    const solve = (e, want) => {
      const [op] = Object.keys(e);
      const x = e[op];
      if (op === "&&" || op === "||") {
        const all = (op === "&&") === want;
        const list = [x.left, x.right];
        return all ? list.forEach((y) => solve(y, want)) : solve(pick(list), want);
      }
      if (op === "!") return solve(x.arg, !want);
      if (op === "if-then-else") {
        const c = r() < 0.5;
        solve(x.if, c);
        return solve(c ? x.then : x.else, want);
      }
      if (op === "." || op === "getTag") return place(e)?.[1](want);
      if (op === "has" || op === "hasTag") {
        const steps = op === "has" ? [x.attr].flat() : [x.right.Value];
        let left = x.left;
        for (const k of steps) {
          const here = op === "has" ? { ".": { left, attr: k } } : { getTag: { left, right: x.right } };
          const at = typeof k === "string" && place(here);
          if (!at) return undefined;
          if (want && at[0]() === undefined && !schema) at[1](steps.at(-1) === k ? scalar.String() : {});
          if (!want) at[1](undefined);
          left = here;
        }
        return undefined;
      }
      if (op === "like") return want ? place(x.left)?.[1](text(x.pattern)) : undefined;
      if (op === "is" && want) return place(x.left)?.[1]({ __entity: entity(x.entity_type) });
      if (op === "in" && want) {
        const u = place(x.left)?.[0]()?.__entity;
        const g = [value(x.right)].flat().map((y) => y?.__entity).filter(Boolean);
        return u && g.length ? join(u, pick(g)) : undefined;
      }
      if (op === "contains" && want) return x.left.Set ? place(x.right)?.[1](value(pick(x.left.Set))) : ((at, y) => at && y !== undefined && at[1]([...(Array.isArray(at[0]()) ? at[0]() : []), y]))(place(x.left), value(x.right));
      if ((op === "containsAll" || op === "containsAny") && want) return ((at, y) => at && Array.isArray(y) && at[1]([...(Array.isArray(at[0]()) ? at[0]() : []), ...y]))(place(x.left), value(x.right));
      if (op === "isInRange" && want) return ((at, y) => at && y && at[1](extn("ip", y.__extn.arg)))(place(x[0]), value(x[1]));
      const [l, rt] = Array.isArray(x) ? x : [x?.left, x?.right];
      if (!l || !rt) return undefined;
      const less = op === "<" || op === "<=" || op.startsWith("less");
      const [a, b] = [place(l), place(rt)];
      const flip = !a || l.Value !== undefined;
      const v = value(flip ? l : rt);
      if (v === undefined) return undefined;
      const by = op === "==" ? (want ? 0n : 1n) : same[op] && want ? pick([0n, less !== flip ? -1n : 1n]) : (less !== flip) === want ? -1n : 1n;
      return (flip ? b : a)?.[1](near(v, by));
    };
    // Twice, because a later part can undo an earlier one.
    for (let i = 0; i < 2; i++) for (const c of p.conditions ?? []) 
      if (r() < 0.95)
        try {
          solve(c.body, c.kind === "when");
        } catch (e) {
          // A value that cannot be bent further, such as a date past the calendar. The request stays as it is.
          if (!(e instanceof RangeError) && !(e instanceof SyntaxError) && !(e instanceof TypeError)) throw e;
        }
    const clean = (y) => {
      if (Array.isArray(y)) return y.map(clean);
      if (!y || typeof y !== "object") return y;
      return Object.fromEntries(Object.entries(y).filter(([, z]) => z !== undefined).map(([k, z]) => [k, clean(z)]));
    };
    q.context = clean(q.context);
    for (const e of store.values()) Object.assign(e, { attrs: clean(e.attrs), ...(e.tags && Object.keys(e.tags).length ? { tags: clean(e.tags) } : {}) }), Object.keys(e.tags ?? {}).length || delete e.tags;
  };
  const out = [];
  const live = schema ? [...schema.actions.values()].filter((a) => a.principals.length && a.resources.length) : [];
  if (schema && !live.length) return out;
  for (let i = 0; i < count; i++) {
    const store = new Map();
    let q;
    if (schema) {
      const a = pick(live);
      q = { principal: entity(pick(a.principals)), action: { type: a.uid.type, id: a.uid.id }, resource: entity(pick(a.resources)), context: typed(a.context) };
      for (const [k, { u }] of order) {
        const d = schema.entityTypes.get(u.type);
        if (!d || (r() < 0.05 && !d.choices)) continue;
        const e = { uid: u, attrs: d.choices ? {} : typed(d.shape), parents: d.choices ? [] : parents(u, d.parents) };
        if (d.tags) e.tags = Object.fromEntries([...tagKeys].filter(() => r() < 0.7).map((t) => [t, typed(d.tags)]));
        store.set(k, e);
      }
    } else {
      q = { principal: entity(pick(types)), action: pick([...actions.values()]), resource: entity(pick(types)) };
      if (r() < 0.95) seen(q.principal, step(tree, "principal"), store);
      if (r() < 0.95) seen(q.resource, step(tree, "resource"), store);
      const c = step(tree, "context");
      q.context = Object.fromEntries([...c.kids].filter(() => r() < 0.9).map(([n, x]) => [n.slice(1), loose(x, store)]));
      for (const [n, x] of tree.kids) if (n.includes("::") && r() < 0.8) seen(order.get(n)?.u ?? { type: n.slice(0, n.lastIndexOf("::")), id: JSON.parse(n.slice(n.lastIndexOf("::") + 2)) }, x, store);
      for (const { u } of order.values()) if (!store.has(uidText(u.type, u.id))) store.set(uidText(u.type, u.id), { uid: u, attrs: {}, parents: [] });
      for (const e of store.values()) e.parents = parents(e.uid);
    }
    if (policies.length && r() < 0.8) aim(q, store, pick(policies));
    q.entities = [...store.values()];
    out.push(q);
  }
  return out;
}
export const linkFor = (r, ids, slots) => Object.fromEntries(slots.map((s) => [s, ids[Math.floor(r() * ids.length)]]));
export { plain };

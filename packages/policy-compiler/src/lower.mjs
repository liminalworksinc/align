// Turns a three-valued condition into a two-valued one, so that no engine has to agree with another about missing values.
// permit: "is it surely true"; forbid: "could it be true". The two differ only in what a missing attribute counts as.
//
// Output nodes: {k:"const",v} {k:"and"|"or",a:[...]} {k:"has",attr,neg} {k:"test",attrs,missing,op,left,right,neg}
// A test reads: if every attribute in `attrs` is present then (left op right, negated if neg) else `missing`.
// Time windows become tests on two worked-out numbers, time.day.OFFSET and time.minute.OFFSET.
export const dayAttr = (offset) => `time.day.${offset}`;
export const minuteAttr = (offset) => `time.minute.${offset}`;
const T = { k: "const", v: true };
const F = { k: "const", v: false };
const FLIP = { eq: "ne", ne: "eq", lt: "ge", ge: "lt", gt: "le", le: "gt" };

export function join(k, list) {
  const unit = k === "and" ? T : F;
  const zero = k === "and" ? F : T;
  const a = [];
  for (const n of list) {
    if (n.k === "const") {
      if (n.v === zero.v) return zero;
      continue;
    }
    if (n.k === k) a.push(...n.a);
    else a.push(n);
  }
  return a.length === 0 ? unit : a.length === 1 ? a[0] : { k, a };
}

const windowAsTests = (w) => {
  const now = { attr: "context.now" };
  const day = { attr: dayAttr(w.offset) };
  const minute = { attr: minuteAttr(w.offset) };
  const on = (days) => ({ op: "dayIn", left: day, right: { days } });
  const and = (...args) => ({ op: "and", args });
  const parts = [];
  if (w.from !== undefined) parts.push({ op: "ge", left: now, right: { lit: w.from } });
  if (w.until !== undefined) parts.push({ op: "lt", left: now, right: { lit: w.until } });
  const all = w.days ?? [0, 1, 2, 3, 4, 5, 6];
  const start = { op: "ge", left: minute, right: { lit: w.start ?? 0 } };
  const end = { op: "lt", left: minute, right: { lit: w.end ?? 0 } };
  const timed = w.start !== undefined && w.start !== w.end;
  const onDay = (d) => (d.length === 7 ? [] : [on(d)]);
  if (!timed) parts.push(...onDay(all));
  else if (w.start < w.end) parts.push(...onDay(all), start, end);
  else parts.push({ op: "or", args: [and(...onDay(all), start), and(...onDay(all.map((d) => (d + 1) % 7).sort()), end)] });
  // Days listed in full and no times still depend on context.now being present.
  return parts.length ? { op: "and", args: parts } : { op: "ge", left: now, right: { lit: 0 } };
};

export function lower(cond, missing) {
  const go = (e, neg) => {
    switch (e.op) {
      case "true": return neg ? F : T;
      case "false": return neg ? T : F;
      case "and": return join(neg ? "or" : "and", e.args.map((a) => go(a, neg)));
      case "or": return join(neg ? "and" : "or", e.args.map((a) => go(a, neg)));
      case "not": return go(e.arg, !neg);
      case "has": return { k: "has", attr: e.attr, neg };
      case "window": return go(windowAsTests(e), neg);
      default: {
        const attrs = [...new Set([e.left.attr, e.right.attr].filter((x) => x !== undefined))];
        const flip = neg && FLIP[e.op];
        return { k: "test", attrs, missing, op: flip || e.op, left: e.left, right: e.right, neg: neg && !flip };
      }
    }
  };
  return go(cond, false);
}

export function attributesIn(node, out = new Set()) {
  if (node.k === "and" || node.k === "or") node.a.forEach((n) => attributesIn(n, out));
  else if (node.k === "has") out.add(node.attr);
  else if (node.k === "test") node.attrs.forEach((a) => out.add(a));
  return out;
}

// The compiled view of a rule set: rules with lowered conditions, and which worked-out attributes they need.
export function plan(model) {
  const used = new Set();
  const rules = model.rules.map((r) => {
    const body = lower(r.cond, r.effect === "forbid");
    attributesIn(body, used);
    return { ...r, body };
  });
  const offsets = [...new Set([...used].filter((a) => a.startsWith("time.")).map((a) => Number(a.split(".")[2])))].sort((x, y) => x - y);
  // Derived sums are always worked out, because a sum out of range makes the request malformed even if no rule reads it.
  return { model, rules, offsets, used };
}

// Joins conditions in a balanced shape. Engines take a chain of operators as one level of nesting per term, and SQLite
// allows 1,000 levels; Cedar in WebAssembly runs out of stack sooner.
export function chain(xs, op) {
  if (xs.length <= 50) return `(${xs.join(op)})`;
  const size = Math.ceil(xs.length / 50);
  const out = [];
  for (let i = 0; i < xs.length; i += size) out.push(size > 1 ? chain(xs.slice(i, i + size), op) : xs[i]);
  return `(${out.join(op)})`;
}

// How deep the ANDs and ORs of a lowered condition nest.
const heights = new WeakMap();
export function height(n) {
  if (n.k !== "and" && n.k !== "or") return 0;
  if (!heights.has(n)) heights.set(n, 1 + Math.max(0, ...n.a.map(height)));
  return heights.get(n);
}

// A text for the first comment of an artifact, in plain ASCII: OPA refuses a file that holds a byte-order mark anywhere.
export const inComment = (v) => JSON.stringify(String(v)).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

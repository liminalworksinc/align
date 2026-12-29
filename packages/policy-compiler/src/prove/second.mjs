// A second opinion for Cedar. Writes each approved rule as a Cedar policy of its own, straight from SPEC.md sections 3, 5
// and 6, and asks cedar-policy-symcc (symcc/, made by the Cedar team) whether the artifact's policy matches the same requests.
// It treats the worked-out values as unknown whole numbers, so it says nothing about the adapter.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cedarTypes } from "../emit-cedar.mjs";

const quote = (s, star = false) => `"${[...s].map((c) => (/[A-Za-z0-9 _.-]/.test(c) ? c : star && c === "*" ? "\\*" : `\\u{${c.codePointAt(0).toString(16)}}`)).join("")}"`;
const place = (a) => (/^(derived|time)\./.test(a) ? ["context", a] : [a.slice(0, a.indexOf(".")), a.slice(a.indexOf(".") + 1)]);
const attr = (a) => place(a).map((x, i) => (i ? `[${quote(x)}]` : x)).join("");
const has = (a) => place(a).map((x, i) => (i ? ` has ${quote(x)}` : x)).join("");
const all = (l) => (l.length ? `(${l.join(" && ")})` : "true");
const any = (l) => (l.length ? `(${l.join(" || ")})` : "false");
const OPS = { eq: "==", ne: "!=", lt: "<", le: "<=", gt: ">", ge: ">=" };

function window(w) {
  const o = w.offset ?? 0;
  const [now, day, minute] = ["context.now", `time.day.${o}`, `time.minute.${o}`].map((x) => ({ attr: x }));
  const days = w.days ?? [0, 1, 2, 3, 4, 5, 6];
  // The solver does not know that a day is 0 to 6, nor that the adapter gives the day, the minute and the moment together or
  // not at all. So all seven days ask for nothing beside a test of the minute, and with no other test they ask for a moment of 0 or more.
  const alone = w.start === undefined || w.start === w.end;
  const on = (d) => (new Set(d).size < 7 ? { op: "day", left: day, right: { lits: d } } : alone && w.from === undefined && w.until === undefined ? { op: "ge", left: now, right: { lit: 0 } } : { op: "true" });
  const from = { op: "ge", left: minute, right: { lit: w.start } };
  const to = { op: "lt", left: minute, right: { lit: w.end } };
  const timed = alone ? on(days)
    : w.start < w.end ? { op: "and", args: [on(days), from, to] }
    : { op: "or", args: [{ op: "and", args: [on(days), from] }, { op: "and", args: [on(days.map((d) => (d + 1) % 7)), to] }] };
  const limits = [["from", "ge"], ["until", "lt"]].filter(([k]) => w[k] !== undefined).map(([k, op]) => ({ op, left: now, right: { lit: w[k] } }));
  return { op: "and", args: [...limits, timed] };
}

// [surely true, surely false]; neither means unknown.
function pair(e) {
  if (e.op === "true") return ["true", "false"];
  if (e.op === "false") return ["false", "true"];
  if (e.op === "not") return pair(e.arg).reverse();
  if (e.op === "has") return [`(${has(e.attr)})`, `!(${has(e.attr)})`];
  if (e.op === "and" || e.op === "or") {
    const [t, f] = [0, 1].map((k) => e.args.map((a) => pair(a)[k]));
    return e.op === "and" ? [all(t), any(f)] : [any(t), all(f)];
  }
  const show = (x) => (x.attr !== undefined ? attr(x.attr) : x.lits ? `[${x.lits.map((v) => (typeof v === "string" ? quote(v) : v)).join(", ")}]` : typeof x.lit === "string" ? quote(x.lit) : String(x.lit));
  const [l, r] = [show(e.left), show(e.right)];
  const like = (a, b) => `${l} like ${quote(e.right.lit, true).replace(/^"/, `"${a}`).replace(/"$/, `${b}"`)}`;
  const test = OPS[e.op] ? `${l} ${OPS[e.op]} ${r}`
    : { in: () => `${r}.contains(${l})`, day: () => `${r}.contains(${l})`, subset: () => `${r}.containsAll(${l})`, overlaps: () => `${l}.containsAny(${r})`, startsWith: () => like("", "*"), endsWith: () => like("*", ""), contains: () => like("*", "*") }[e.op]();
  const known = [...new Set([e.left.attr, e.right.attr].filter(Boolean))].map((a) => `(${has(a)})`);
  return [all([...known, `(${test})`]), all([...known, `!(${test})`])];
}

export function wanted(ruleSet, model) {
  const types = cedarTypes(model);
  const windows = new Map(ruleSet.rules.map((r) => [r.id, r]));
  return model.rules.map((r) => {
    const own = windows.get(r.id);
    const [t, f] = pair(!own ? r.cond : { op: "and", args: [own.when ?? { op: "true" }, ...(own.window ? [window(own.window)] : [])] });
    return `@id("${r.id}")\n${r.effect}(principal, action in [${r.actions.map((a) => `Action::${quote(a)}`).join(", ")}], resource)
when { ${any(r.resourceTypes.map((x) => `resource is ${types.get(x)}`))} } when { ${r.effect === "permit" ? t : `!${f.startsWith("(") ? f : `(${f})`}`} };\n`;
  }).join("\n");
}

const HERE = fileURLToPath(new URL("symcc", import.meta.url));
const CACHE = fileURLToPath(new URL("../../.cache", import.meta.url));

// Needs Rust, and cvc5 1.3.1 as a program named by the environment variable CVC5 (or on the path as cvc5).
export function secondOpinion(ruleSet, model, policies, schema, dir, ids = []) {
  const target = join(CACHE, "symcc");
  const tool = join(target, "release", "cedar-second-opinion");
  if (!existsSync(tool)) {
    mkdirSync(target, { recursive: true });
    const b = spawnSync("cargo", ["build", "--release", "--locked", "--target-dir", target], { cwd: HERE, encoding: "utf8" });
    if (b.status !== 0) throw new Error(`cannot build cedar-second-opinion: ${b.stderr || b.error}`);
  }
  const want = join(dir, "wanted.cedar");
  writeFileSync(want, wanted(ruleSet, model));
  const r = spawnSync(tool, [schema, policies, want, ...ids], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`cedar-second-opinion: ${r.stderr || r.error} (is CVC5 set to the cvc5 1.3.1 program?)`);
  const out = { same: 0, others: [] };
  for (const l of r.stdout.split("\n").filter(Boolean)) {
    if (l.endsWith(" same")) out.same++;
    else out.others.push(l);
  }
  return out;
}

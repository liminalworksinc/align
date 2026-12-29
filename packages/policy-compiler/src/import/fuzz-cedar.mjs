// Random Cedar policies whose conditions read the request, with missing attributes and wrong types on purpose, and the
// comparison of the imported rule set with Cedar's own engine. Published fuzz corpora mostly fold to constants; these do not.
import { ENGINES } from "../compile.mjs";
import { runUnits, sameResult } from "./conform.mjs";
import { cedarAnswer } from "./corpus.mjs";
import { cedarRequest, importCedar, toJson } from "./cedar.mjs";
import { readSchema } from "./cedar-schema.mjs";
import { cedarCases, random } from "./generate-cedar.mjs";
import { load } from "../model.mjs";
import { reference } from "../reference.mjs";

const SCHEMA = `entity Group in [Group]; entity User in [Group] = { name: String, age?: Long, ok: Bool, tags?: Set<String>, boss?: User, friends: Set<User>, r?: { x?: Long, ip: ipaddr, d?: decimal } } tags String;
entity Doc in [Group] = { owner: User, age: Long, name?: String, tags: Set<String>, r: { x: Long, ip?: ipaddr, d: decimal } } tags String;
action all; action a, b in [all] appliesTo { principal: [User], resource: [Doc, User], context: { t?: datetime, u: datetime, n: Long, name?: String, who?: User, ip: ipaddr, any?: Set<Long>, ok: Bool } };`;

export function policy(r) {
  const pick = (l) => l[Math.floor(r() * l.length)];
  const root = () => pick(["principal", "resource", "principal", "resource", 'User::"e1"']);
  const ent = (d) => (d <= 0 || r() < 0.5 ? root() : pick([() => `${ent(d - 1)}.boss`, () => `${ent(d - 1)}.owner`, () => "context.who", () => `(if ${bool(d - 1)} then ${ent(d - 1)} else ${ent(d - 1)})`])());
  const rec = (d) => pick([() => `${ent(d - 1)}.r`, () => `${ent(d - 1)}.r`, () => `{x: ${num(d - 1)}, ip: ${ip(d - 1)}}`])();
  const num = (d) => {
    if (r() < 0.03) return str(d);
    if (d <= 0) return pick(["1", "2", "0", "9223372036854775807", "-3", "context.n"]);
    return pick([() => `${ent(d - 1)}.age`, () => `${rec(d - 1)}.x`, () => "context.n", () => `(${num(d - 1)} ${pick(["+", "-", "*"])} ${num(d - 1)})`, () => `-(${num(d - 1)})`, () => pick(["1", "2", "5"]), () => `(if ${bool(d - 1)} then ${num(d - 1)} else ${num(d - 1)})`, () => `${dur(d - 1)}.toHours()`])();
  };
  const str = (d) => (d <= 0 ? pick(['"abc"', '"zz"', '""', '"3"', '"true"']) : pick([() => `${ent(d - 1)}.name`, () => "context.name", () => `${ent(d - 1)}.getTag("k")`, () => `${ent(d - 1)}.getTag(${str(d - 1)})`, () => str(0)])());
  const ip = (d) => (d <= 0 ? pick(['ip("10.0.0.1")', 'ip("10.0.0.0/8")', 'ip("::1")']) : pick([() => `${rec(d - 1)}.ip`, () => "context.ip", () => "context.ip"])());
  const dt = () => pick(["context.t", "context.u", 'datetime("2027-01-15")', "context.t.toDate()", 'context.u.offset(duration("-90m"))']);
  const dur = () => pick([`${dt()}.toTime()`, 'duration("9h")', 'duration("1d2h")', `${dt()}.durationSince(${dt()})`]);
  const set = (d) => pick([() => `${ent(d - 1)}.tags`, () => `${ent(d - 1)}.friends`, () => "context.any", () => `[${str(d - 1)}, ${str(0)}]`, () => `[${ent(d - 1)}, ${num(d - 1)}]`, () => '["abc", "zz"]', () => "[]"])();
  const any = (d) => pick([num, str, ent, set, ip, rec])(d);
  const bool = (d) => {
    if (d <= 0) return pick(["true", "false", "context.ok", "principal.ok", "principal has boss"]);
    return pick([
      () => `(${bool(d - 1)} && ${bool(d - 1)})`, () => `(${bool(d - 1)} && ${bool(d - 1)})`, () => `(${bool(d - 1)} || ${bool(d - 1)})`, () => `(${bool(d - 1)} || ${bool(d - 1)})`, () => `!(${bool(d - 1)})`, () => `!(${bool(d - 1)})`,
      () => `(if ${bool(d - 1)} then ${bool(d - 1)} else ${bool(d - 1)})`,
      () => `(${num(d - 1)} ${pick(["<", "<=", ">", ">="])} ${num(d - 1)})`, () => `(${num(d - 1)} ${pick(["<", "<=", ">", ">="])} ${num(d - 1)})`,
      () => `(${dt()} ${pick(["<", ">="])} ${dt()})`, () => `(${dur()} ${pick(["<", ">="])} ${dur()})`,
      () => `(${str(d - 1)} ${pick(["==", "!="])} ${str(d - 1)})`, () => `(${num(d - 1)} == ${num(d - 1)})`, () => `(${ent(d - 1)} == ${ent(d - 1)})`, () => `(${any(d - 1)} ${pick(["==", "!="])} ${any(d - 1)})`,
      () => `(${bool(d - 1)} == ${bool(d - 1)})`,
      () => `(${ent(d - 1)} in ${pick([() => 'Group::"g"', () => ent(d - 1), () => `[Group::"g", ${ent(d - 1)}]`, () => `${ent(d - 1)}.friends`, () => 'Group::"e1"'])()})`,
      () => `(${ent(d - 1)} is ${pick(["User", "Doc", "Group"])}${r() < 0.4 ? ' in Group::"g"' : ""})`,
      () => `(${ent(d - 1)} has ${pick(["boss", "age", "r.x", "boss.age", "name", "tags"])})`, () => `(context has ${pick(["who", "t", "who.boss.name"])})`, () => `(${rec(d - 1)} has x)`,
      () => `${ent(d - 1)}.hasTag(${pick(['"k"', "context.name"])})`,
      () => `${set(d - 1)}.contains(${any(d - 1)})`, () => `${set(d - 1)}.${pick(["containsAll", "containsAny"])}(${set(d - 1)})`, () => `${set(d - 1)}.isEmpty()`,
      () => `(${str(d - 1)} like ${pick(['"a*"', '"*c"', '"*b*"', '"ab*bc"', '"*"', '"a*b*"', '"*b*c"', '"abc"', '"*a*b*c*"'])})`,
      () => `${ip(d - 1)}.${pick(["isIpv4", "isLoopback", "isMulticast", "isIpv6"])}()`, () => `${ip(d - 1)}.isInRange(ip("${pick(["10.0.0.0/8", "::/0", "127.0.0.0/8", "10.0.0.1/32"])}"))`,
      () => `${ip(d - 1)}.isInRange(${ip(d - 1)})`, () => `${ip(d - 1)}.isInRange(${Array.from({ length: Math.floor(r() * 4) }, () => ip(d - 1)).join(", ")})`,
      () => `${pick([`${ip(d - 1)}.isIpv4(${ip(0)})`, `${rec(d - 1)}.d.lessThan(decimal("0.5"), decimal("0.7"))`, `(${dt()}.toDate(1) == ${dt()})`])}`,
      () => `${rec(d - 1)}.d.${pick(["lessThan", "greaterThanOrEqual"])}(decimal("0.5"))`,
    ])();
  };
  const scope = (v) => pick([v, v, v, `${v} is User`, `${v} in Group::"g"`, `${v} == User::"e1"`, `${v} is User in Group::"e1"`]);
  return `${pick(["permit", "forbid"])}(${scope("principal")}, action${pick(["", "", ' == Action::"a"', ' in Action::"all"', ' in [Action::"a", Action::"b"]'])}, ${scope("resource")}) ${pick(["when", "unless"])} { ${bool(1 + Math.floor(r() * 4))} };`;
}

// node src/import/fuzz-cedar.mjs SEED POLICIES REQUESTS [five] (five: also run the five outputs, not only the reference).
// Gives {policies, refused, requests, permits, errors, constant, wrong: [...]}.
export function fuzz({ seed, policies, requests, units = [] }) {
  const r = random(seed);
  const out = { policies: 0, refused: {}, requests: 0, permits: 0, denials: 0, constant: 0, notAccepted: 0, wrong: [] };
  for (let i = 0; i < policies; i++) {
    const n = 1 + Math.floor(r() * 3);
    const texts = Array.from({ length: n }, () => policy(r));
    const schema = r() < 0.5 ? SCHEMA : undefined;
    out.policies++;
    let imported;
    try {
      imported = importCedar(texts.join("\n"), { schema });
    } catch (e) {
      if (!e.reason) throw Object.assign(e, { message: `${e.message}\n${texts.join("\n")}` });
      const k = e.reason.replace(/-?\d+/g, "N");
      out.refused[k] = (out.refused[k] ?? 0) + 1;
      continue;
    }
    const set = Object.fromEntries(texts.map((text, k) => [`policy${k}`, { text, template: false }]));
    const m = reference(load(imported.ruleSet));
    if (!Object.keys(imported.ruleSet.schema.attributes).length) out.constant++;
    const source = new Map(imported.ruleSet.rules.map((x) => [x.id, x.source.policy]));
    const cache = {};
    const unit = { ruleSet: imported.ruleSet, cases: [] };
    units.push(unit);
    for (const q of cedarCases(texts.map((t) => toJson(t).json), imported.map, schema ? cedarSchema(schema) : null, { count: requests, seed: seed * 1000 + i })) {
      const want = cedarAnswer(set, schema, q);
      if (want.error) {
        out.notAccepted++;
        continue;
      }
      let got;
      try {
        const request = cedarRequest(imported.map, q, cache);
        got = m.evaluate(request);
        unit.cases.push(request);
      } catch (e) {
        if (!/outside the range/.test(e.message)) out.wrong.push({ schema: Boolean(schema), texts, q, want, got: e.message });
        else out.notAccepted++;
        continue;
      }
      out.requests++;
      out[want.decision === "permit" ? "permits" : "denials"]++;
      if (got.status !== "ok" || got.decision !== want.decision || JSON.stringify(got.reasons.map((x) => source.get(x)).sort()) !== JSON.stringify(want.reasons)) out.wrong.push({ schema: Boolean(schema), texts, q, want, got });
    }
  }
  return out;
}
let kept;
const cedarSchema = (s) => (kept ??= readSchema(s));
if (process.argv[1] === import.meta.filename) {
  const [seed, policies, requests] = process.argv.slice(2).map(Number);
  const units = [];
  const o = fuzz({ seed, policies, requests, units });
  if (process.argv[5] === "five") {
    const results = await runUnits(units.filter((u) => u.cases.length), { workers: 2 });
    o.five = { requests: 0, notTheSame: 0, notCompiled: results.filter((x) => x.error).length };
    for (const y of results.filter((x) => !x.error).flat()) {
      o.five.requests++;
      if (!ENGINES.every((e) => !y.engines[e].error && sameResult(y.engines[e], y.reference))) o.five.notTheSame++;
    }
  }
  const big = (_, v) => (typeof v === "bigint" ? Number(v) : v);
  for (const w of o.wrong.slice(0, 5)) console.log(JSON.stringify({ texts: w.texts, schema: w.schema, want: w.want, got: w.got }), process.env.FULL ? JSON.stringify(w.q, big) : "");
  console.log({ ...o, wrong: o.wrong.length });
}

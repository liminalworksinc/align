// Random XACML 3.0 policies and requests, to compare the importer with an independent XACML engine.
//   node src/import/fuzz-xacml.mjs write DIR SEED POLICIES REQUESTS
//   (run the other engine over DIR: each folder has policy.xml, root.txt and q*.xml; it writes FOLDER<tab>REQUEST<tab>DECISION)
//   node src/import/fuzz-xacml.mjs write2 DIR SEED POLICIES REQUESTS (the same in the form of XACML 2.0 and 1.x)
//   node src/import/fuzz-xacml.mjs real DIR SOURCE REQUESTS (the same for the real policies under SOURCE)
//   node src/import/fuzz-xacml.mjs check DIR ANSWERS [five] (five: also run the five outputs, not only the reference)
// AuthzForce.java and Balana.java beside this file are such runners; Balana also reads the older versions.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ENGINES } from "../compile.mjs";
import { load } from "../model.mjs";
import { reference } from "../reference.mjs";
import { files } from "./conform-cedar.mjs";
import { runUnits, sameResult } from "./conform.mjs";
import { sameAnswer } from "./conform-xacml.mjs";
import { random } from "./generate-cedar.mjs";
import { importXacml, xacmlRequest } from "./xacml.mjs";
import { older, upgradePolicy } from "./xacml-older.mjs";
import { kids, parseXml } from "./xml.mjs";

const X = "http://www.w3.org/2001/XMLSchema#";
const F1 = "urn:oasis:names:tc:xacml:1.0:function:";
const F3 = "urn:oasis:names:tc:xacml:3.0:function:";
const type = { string: `${X}string`, integer: `${X}integer`, double: `${X}double`, boolean: `${X}boolean`, date: `${X}date`, time: `${X}time`, dateTime: `${X}dateTime`, anyURI: `${X}anyURI`, rfc822Name: "urn:oasis:names:tc:xacml:1.0:data-type:rfc822Name", dayTimeDuration: `${X}dayTimeDuration` };
const values = {
  string: ["", "a", "abc", "ABC", "bc", "abcabc", "zz", " a "], integer: ["0", "1", "2", "-3", "7", "5000000000"], double: ["0.5", "1.0", "-2.25", "1E3", "2"], boolean: ["true", "false"],
  date: ["2027-01-15Z", "2027-02-01Z", "2026-12-31+05:00"], time: ["09:00:00Z", "17:30:00Z", "12:00:00+02:00"], dateTime: ["2027-01-15T09:00:00Z", "2027-01-15T10:00:00+01:00", "2027-03-01T00:00:00Z"],
  anyURI: ["urn:a", "http://x/a", "urn:b"], rfc822Name: ["Ann@x.mil", "bob@y.mil", "Ann@X.mil"], dayTimeDuration: ["P1D", "PT24H", "PT5H", "-PT1H"],
};
const RESOURCE_ID = "urn:oasis:names:tc:xacml:1.0:resource:resource-id";
const OLD_DURATION = "http://www.w3.org/TR/2002/WD-xquery-operators-20020816#dayTimeDuration";
const CAT = { s: "urn:oasis:names:tc:xacml:1.0:subject-category:access-subject", r: "urn:oasis:names:tc:xacml:3.0:attribute-category:resource", a: "urn:oasis:names:tc:xacml:3.0:attribute-category:action", e: "urn:oasis:names:tc:xacml:3.0:attribute-category:environment" };
const TYPES = Object.keys(type);
const ORDERED = ["integer", "double", "date", "time", "dateTime"];
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

export function maker(r, old = "") {
  const pick = (l) => l[Math.floor(r() * l.length)];
  const constant = (t) => `<AttributeValue DataType="${type[t]}">${esc(pick(values[t]))}</AttributeValue>`;
  const designator = (t) => `<AttributeDesignator Category="${CAT[pick(["s", "s", "r", "a", "e"])]}" AttributeId="urn:x:${t}${pick([1, 1, 2])}" DataType="${type[t]}" MustBePresent="${r() < 0.4}"/>`;
  const apply = (f, ...a) => `<Apply FunctionId="${f}">${a.join("")}</Apply>`;
  const f = (name) => (/^(string|anyURI)-(starts|ends|contains)|ignore-case|^dayTime/.test(name) ? F3 : F1) + name;
  const bag = (t, d) => {
    const x = r();
    if (x < 0.6 || d <= 0) return designator(t);
    if (x < 0.85) return apply(f(`${t}-bag`), ...Array.from({ length: Math.floor(r() * 4) }, () => one(t, d - 1)));
    return apply(f(`${t}-${pick(["intersection", "union"])}`), bag(t, d - 1), bag(t, d - 1));
  };
  const one = (t, d) => {
    if (d <= 0 || r() < 0.35) return constant(t);
    const x = r();
    if (x < 0.65) return apply(f(`${t}-one-and-only`), designator(t));
    if (t === "integer") return pick([() => apply(f(`integer-${pick(["add", "subtract", "multiply"])}`), one(t, d - 1), one(t, d - 1)), () => apply(f(`integer-${pick(["divide", "mod"])}`), one(t, d - 1), one(t, d - 1)), () => apply(f("integer-abs"), one(t, d - 1)), () => ((k) => apply(f(`${k}-bag-size`), bag(k, d - 1)))(pick(TYPES)), () => apply(f("double-to-integer"), one("double", d - 1))])();
    if (t === "double") return pick([() => apply(f(`double-${pick(["add", "subtract", "multiply", "divide"])}`), one(t, d - 1), one(t, d - 1)), () => apply(f("integer-to-double"), one("integer", d - 1))])();
    if (t === "string") return pick([() => apply(f(`string-normalize-${pick(["space", "to-lower-case"])}`), one(t, d - 1)), () => apply("urn:oasis:names:tc:xacml:2.0:function:string-concatenate", one(t, d - 1), one(t, d - 1))])();
    if (t === "boolean") return bool(d - 1);
    if (t === "dateTime") return apply(`${F3}dateTime-${pick(["add", "subtract"])}-dayTimeDuration`, one(t, d - 1), one("dayTimeDuration", d - 1));
    return apply(f(`${t}-one-and-only`), bag(t, d - 1));
  };
  const fits = (t) => [`${t}-equal`, ...(ORDERED.includes(t) ? ["greater-than", "less-than", "greater-than-or-equal", "less-than-or-equal"].map((o) => `${t}-${o}`) : [])];
  const bool = (d) => {
    if (d <= 0) return pick([() => constant("boolean"), () => apply(f("boolean-one-and-only"), designator("boolean"))])();
    const t = pick(TYPES);
    return pick([
      () => apply(f("and"), ...Array.from({ length: Math.floor(r() * 4) }, () => bool(d - 1))), () => apply(f("or"), ...Array.from({ length: Math.floor(r() * 4) }, () => bool(d - 1))),
      () => apply(f("and"), bool(d - 1), bool(d - 1)), () => apply(f("or"), bool(d - 1), bool(d - 1)), () => apply(f("not"), bool(d - 1)), () => apply(f("not"), bool(d - 1)),
      // AuthzForce 21.2 miscounts n-of when an argument is a fixed value, so its arguments are always read.
      () => apply(f("n-of"), `<AttributeValue DataType="${type.integer}">${Math.floor(r() * 3)}</AttributeValue>`, ...["boolean", "boolean", "boolean"].map((k) => apply(f("boolean-one-and-only"), designator(k)))),
      () => apply(f(pick(fits(t))), one(t, d - 1), one(t, d - 1)), () => apply(f(pick(fits(t))), one(t, d - 1), one(t, d - 1)),
      () => apply(f(`${t}-is-in`), one(t, d - 1), bag(t, d - 1)), () => apply(f(`${t}-${pick(["at-least-one-member-of", "subset", "set-equals"])}`), bag(t, d - 1), bag(t, d - 1)),
      () => apply(`${F3}any-of`, `<Function FunctionId="${f(pick(fits(t)))}"/>`, one(t, d - 1), bag(t, d - 1)), () => apply(`${F3}all-of`, `<Function FunctionId="${f(pick(fits(t)))}"/>`, constant(t), bag(t, d - 1)),
      () => apply(`${F3}any-of-any`, `<Function FunctionId="${f(pick(fits(t)))}"/>`, bag(t, d - 1), bag(t, d - 1)),
      () => ((k) => apply(F1 + pick(["any-of-all", "all-of-any", "all-of-all"]), `<Function FunctionId="${f(pick(fits(k).slice(1)))}"/>`, bag(k, d - 1), bag(k, d - 1)))(pick(ORDERED)),
      () => (old ? bool(d - 1) : apply(f(`string-${pick(["starts-with", "ends-with", "contains"])}`), constant("string"), one("string", d - 1))),
      () => apply(f(`string-${pick(["greater-than", "less-than", "greater-than-or-equal", "less-than-or-equal"])}`), ...((x) => (r() < 0.5 ? x : x.reverse()))([one("string", d - 1), constant("string")])),
      () => apply(F1 + pick(["any-of-all", "all-of-all"]), `<Function FunctionId="${f(`${t}-equal`)}"/>`, bag(t, d - 1), bag(t, d - 1)),
      () => apply(f("string-regexp-match"), `<AttributeValue DataType="${type.string}">${pick(["^ab", "bc$", "a.*", ".*b", "^abc$", "a|z", "b", "a.*c", "^a.*c$", "b.*a.*b", "^ab.*b|z", "^a.*b"])}</AttributeValue>`, one("string", d - 1)),
      () => (old ? bool(d - 1) : apply(f("string-equal-ignore-case"), one("string", d - 1), one("string", d - 1))),
      () => apply("urn:oasis:names:tc:xacml:2.0:function:time-in-range", one("time", d - 1), constant("time"), constant("time")),
      () => apply(f("rfc822Name-match"), `<AttributeValue DataType="${type.string}">${pick(["Ann@x.mil", "x.mil", ".mil", "y.mil"])}</AttributeValue>`, one("rfc822Name", d - 1)),
    ])();
  };
  const match = () => {
    const t = pick(TYPES);
    const s = r() < 0.2 ? f(pick(["string-starts-with", "string-equal-ignore-case", "string-regexp-match"])) : null;
    return s ? `<Match MatchId="${s}">${constant("string").replace(" a ", "a")}${designator("string")}</Match>` : `<Match MatchId="${f(pick(fits(t)))}">${constant(t)}${designator(t)}</Match>`;
  };
  const list = (n, g) => Array.from({ length: n }, g).join("");
  const target = () => (r() < 0.5 ? "<Target/>" : `<Target>${list(1 + Math.floor(r() * 2), () => `<AnyOf>${list(1 + Math.floor(r() * 2), () => `<AllOf>${list(1 + Math.floor(r() * 2), match)}</AllOf>`)}</AnyOf>`)}</Target>`);
  // AuthzForce does not load the older 1.0 and 1.1 algorithms, so they come seldom.
  const OLD = ["1.0:deny-overrides", "1.0:permit-overrides", "1.1:ordered-permit-overrides"];
  const RULE = ["3.0:deny-overrides", "3.0:permit-overrides", "3.0:ordered-deny-overrides", "3.0:deny-unless-permit", "3.0:permit-unless-deny", "1.0:first-applicable"];
  const alg = (k, l) => ((x) => `urn:oasis:names:tc:xacml:${x.slice(0, 3)}:${k}-combining-algorithm:${x.slice(4)}`)(pick(r() < 0.03 ? OLD : l));
  let n = 0;
  const advice = () => (r() < 0.9 ? "" : `<AdviceExpressions><AdviceExpression AdviceId="urn:x:ad" AppliesTo="${pick(["Permit", "Deny"])}"><AttributeAssignmentExpression AttributeId="urn:x:v">${one("string", 1)}</AttributeAssignmentExpression></AdviceExpression></AdviceExpressions>`);
  const rule = () => `<Rule RuleId="r${n++}" Effect="${pick(["Permit", "Deny"])}">${r() < 0.6 ? "" : target()}${r() < 0.2 ? "" : `<Condition>${bool(1 + Math.floor(r() * 3))}</Condition>`}${advice()}</Rule>`;
  const NS = 'xmlns="urn:oasis:names:tc:xacml:3.0:core:schema:wd-17"';
  const policy = (top) => `<Policy ${top ? NS : ""} PolicyId="urn:x:p${n++}" Version="1.0" RuleCombiningAlgId="${alg("rule", RULE)}">${target()}${list(1 + Math.floor(r() * 4), rule)}${advice()}</Policy>`;
  const set = (d, top) => `<PolicySet ${top ? NS : ""} PolicySetId="urn:x:p${n++}" Version="1.0" PolicyCombiningAlgId="${alg("policy", [...RULE, "1.0:only-one-applicable"])}">${target()}${list(1 + Math.floor(r() * 3), () => (d > 0 && r() < 0.3 ? set(d - 1) : policy()))}${advice()}</PolicySet>`;
  const request = () => `<Request ${NS} ReturnPolicyIdList="false" CombinedDecision="false">${Object.values(CAT).map((c) => `<Attributes Category="${c}">${TYPES.flatMap((t) => [1, 2].map((i) => [t, i])).filter(() => r() < 0.8).map(([t, i]) => `<Attribute AttributeId="urn:x:${t}${i}" IncludeInResult="false">${list(pick([1, 1, 1, 2, 3]), () => constant(t))}</Attribute>`).join("")}</Attributes>`).join("")}</Request>`;
  if (!old) return { doc: () => (r() < 0.5 ? policy(true) : set(1, true)), request };
  // --- The form of 2.0 and 1.x ---
  const word = { [CAT.s]: "Subject", [CAT.r]: "Resource", [CAT.a]: "Action", [CAT.e]: "Environment" };
  const past = (t) => t.replace(/<AttributeDesignator Category="([^"]*)"/g, (_, c) => `<${word[c]}AttributeDesignator`).replace(/3\.0(:function:(?:any-of|all-of|any-of-any|date|dayTime))/g, "1.0$1").replaceAll(type.dayTimeDuration, OLD_DURATION);
  const oldMatch = (p) => {
    const t = pick(TYPES);
    const re = r() < 0.15;
    const m = re ? `${f("string-regexp-match")}">${`<AttributeValue DataType="${type.string}">${pick(["^ab", "a.*c", "bc$"])}</AttributeValue>`}` : `${f(pick(fits(t)))}">${constant(t)}`;
    return past(`<${p}Match MatchId="${m}<${p}AttributeDesignator AttributeId="urn:x:${re ? "string" : t}1" DataType="${type[re ? "string" : t]}"${pick(["", ' MustBePresent="false"', ' MustBePresent="true"'])}/></${p}Match>`);
  };
  const oldTarget = () => {
    if (r() < 0.4) return old === "2.0" ? "<Target/>" : "<Target><Subjects><AnySubject/></Subjects><Resources><AnyResource/></Resources><Actions><AnyAction/></Actions></Target>";
    return `<Target>${["Subject", "Resource", "Action", "Environment"].slice(0, old === "2.0" ? 4 : 3).map((p) => (r() < 0.5 ? (old === "2.0" ? "" : `<${p}s><Any${p}/></${p}s>`) : `<${p}s>${list(1 + Math.floor(r() * 2), () => `<${p}>${list(1 + Math.floor(r() * 2), () => oldMatch(p))}</${p}>`)}</${p}s>`)).join("")}</Target>`;
  };
  const condition = () => {
    const c = past(bool(1 + Math.floor(r() * 3)));
    if (old === "2.0") return `<Condition>${c}</Condition>`;
    const m = /^<Apply FunctionId="([^"]*)">([\s\S]*)<\/Apply>$/.exec(c);
    return m ? `<Condition FunctionId="${m[1]}">${m[2]}</Condition>` : `<Condition FunctionId="${F1}and">${c}</Condition>`;
  };
  const ns = `xmlns="urn:oasis:names:tc:xacml:${old === "2.0" ? "2.0:policy:schema:os" : "1.0:policy"}"`;
  const version = old === "2.0" ? 'Version="1.0"' : "";
  const oldAlg = (k) => `urn:oasis:names:tc:xacml:1.0:${k}-combining-algorithm:${pick(["deny-overrides", "permit-overrides", "first-applicable", ...(k === "policy" ? ["only-one-applicable"] : [])])}`;
  const oldRule = () => `<Rule RuleId="r${n++}" Effect="${pick(["Permit", "Deny"])}">${r() < 0.5 ? "" : oldTarget()}${r() < 0.2 ? "" : condition()}</Rule>`;
  const oldPolicy = (top) => `<Policy ${top ? ns : ""} PolicyId="urn:x:p${n++}" ${version} RuleCombiningAlgId="${oldAlg("rule")}">${oldTarget()}${list(1 + Math.floor(r() * 4), oldRule)}</Policy>`;
  const oldSet = (d, top) => `<PolicySet ${top ? ns : ""} PolicySetId="urn:x:p${n++}" ${version} PolicyCombiningAlgId="${oldAlg("policy")}">${oldTarget()}${list(1 + Math.floor(r() * 3), () => (d > 0 && r() < 0.3 ? oldSet(d - 1) : oldPolicy()))}</PolicySet>`;
  const oldRequest = () => pastRequest(request(), old);
  return { doc: () => (r() < 0.5 ? oldPolicy(true) : oldSet(1, true)), request: oldRequest };
}

// A request of 3.0 in the older form: the type stands on the attribute. Balana reads one value of each attribute, so every value
// gets an attribute of its own, which means the same.
export function pastRequest(text, old) {
  const root = parseXml(text);
  const by = new Map(kids(root).map((a) => [a.attrs.Category, a]));
  const part = (name, c) => {
    const lines = (by.has(c) ? kids(by.get(c)) : []).flatMap((a) => {
      const values = kids(a).map((v) => `<AttributeValue>${esc(v.text)}</AttributeValue>`);
      return values.map((v) => `<Attribute AttributeId="${esc(a.attrs.AttributeId)}" DataType="${kids(a)[0].attrs.DataType.replace(type.dayTimeDuration, OLD_DURATION)}">${v}</Attribute>`);
    });
    // The older versions want a name for the resource in every request.
    if (name === "Resource" && !lines.some((l) => l.includes(RESOURCE_ID))) lines.push(`<Attribute AttributeId="${RESOURCE_ID}" DataType="${type.string}"><AttributeValue>x</AttributeValue></Attribute>`);
    const other = name === "Subject" && c !== CAT.s ? ` SubjectCategory="${esc(c)}"` : "";
    return `<${name}${other}>${lines.join("")}</${name}>`;
  };
  const rest = [...by.keys()].filter((c) => !Object.values(CAT).includes(c)).map((c) => part("Subject", c)).join("");
  return `<Request xmlns="urn:oasis:names:tc:xacml:${old === "2.0" ? "2.0:context:schema:os" : "1.0:context"}">${part("Subject", CAT.s)}${rest}${part("Resource", CAT.r)}${part("Action", CAT.a)}${part("Environment", CAT.e)}</Request>`;
}

// Requests for a real policy: every attribute it names, with the values it is compared with, near misses, and gaps.
export function requestsFor(text, count, seed) {
  const r = random(seed);
  const pick = (l) => l[Math.floor(r() * l.length)];
  const found = new Map();
  const walk = (e, near) => {
    if (e.name === "AttributeDesignator") {
      const k = JSON.stringify([e.attrs.Category, e.attrs.AttributeId, e.attrs.DataType]);
      const set = found.get(k) ?? found.set(k, new Set()).get(k);
      for (const v of near) set.add(v);
      return;
    }
    const mine = e.name === "Match" || e.name === "Apply" ? [...near, ...values1(e)] : near;
    kids(e).forEach((c) => walk(c, mine));
  };
  const values1 = (e) => kids(e).flatMap((c) => (c.name === "AttributeValue" ? [c.text] : c.name === "Apply" && !kids(c).some((d) => d.name === "AttributeDesignator") ? values1(c) : []));
  const root = parseXml(text);
  const past = older(root);
  walk(past ? upgradePolicy(root) : root, []);
  const extra = { [type.integer]: ["0", "5"], [type.double]: ["0.0", "5.5"], [type.boolean]: ["true", "false"], [type.date]: ["2027-01-15Z"], [type.time]: ["10:00:00Z", "20:00:00Z"], [type.dateTime]: ["2027-01-15T09:00:00Z"], [type.string]: ["other", ""] };
  const near = (dt, v) => (dt === type.integer && /^-?\d+$/.test(v) ? [v, String(BigInt(v) + 1n), String(BigInt(v) - 1n)] : dt === type.string ? [v, v, v, `${v}x`, v.replace(/[.*^$\\]/g, ""), v.toUpperCase()] : [v]);
  const byCategory = new Map();
  for (const [k, set] of found) {
    const [c, id, dt] = JSON.parse(k);
    const l = [...set].flatMap((v) => near(dt, v));
    (byCategory.get(c) ?? byCategory.set(c, []).get(c)).push({ id, dt, l: [...l, ...l, ...(extra[dt] ?? [])] });
  }
  const made = Array.from({ length: count }, () => `<Request xmlns="urn:oasis:names:tc:xacml:3.0:core:schema:wd-17" ReturnPolicyIdList="false" CombinedDecision="false">${[...byCategory].map(([c, list]) => `<Attributes Category="${esc(c)}">${list.filter((a) => a.l.length && r() < 0.93).map((a) => `<Attribute AttributeId="${esc(a.id)}" IncludeInResult="false">${Array.from({ length: pick([1, 1, 1, 1, 2]) }, () => `<AttributeValue DataType="${esc(a.dt)}">${esc(pick(a.l))}</AttributeValue>`).join("")}</Attribute>`).join("")}</Attributes>`).join("")}</Request>`);
  return past ? made.map((q) => pastRequest(q, past)) : made;
}

const [mode, dir, ...rest] = process.argv[1] === import.meta.filename ? process.argv.slice(2) : [];
if (mode === "write" || mode === "write2") {
  const [seed, policies, requests] = rest.map(Number);
  for (let i = 0; i < policies; i++) {
    const m = maker(random(seed * 100003 + i), mode === "write2" ? ["2.0", "1.x"][i % 2] : "");
    const d = join(dir, `s${seed}-${String(i).padStart(5, "0")}`);
    mkdirSync(d, { recursive: true });
    const doc = m.doc();
    writeFileSync(join(d, "policy.xml"), doc);
    writeFileSync(join(d, "root.txt"), /Policy(?:Set)?Id="([^"]*)"/.exec(doc)[1]);
    for (let j = 0; j < requests; j++) writeFileSync(join(d, `q${String(j).padStart(3, "0")}.xml`), m.request());
  }
} else if (mode === "real") {
  // real DIR SOURCE COUNT: every importable policy under SOURCE.
  const [source, count] = [rest[0], Number(rest[1])];
  for (const f of files(source, (n) => n.endsWith(".xml"))) {
    const text = readFileSync(f, "utf8");
    try {
      importXacml(text, { obligations: "carry" });
    } catch (e) {
      if (!e.reason) throw e;
      continue;
    }
    const d = join(dir, relative(source, f).replace(/[^A-Za-z0-9.-]+/g, "_"));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "policy.xml"), text);
    writeFileSync(join(d, "root.txt"), /Policy(?:Set)?Id\s*=\s*"([^"]*)"/.exec(text)[1]);
    requestsFor(text, count, 7).forEach((q, i) => writeFileSync(join(d, `q${String(i).padStart(4, "0")}.xml`), q));
  }
} else if (mode === "check") {
  const answers = new Map();
  for (const l of readFileSync(rest[0], "utf8").split("\n").filter(Boolean)) {
    const [d, q, a] = l.split("\t");
    (answers.get(d) ?? answers.set(d, new Map()).get(d)).set(q, a);
  }
  const o = { policies: 0, invalid: {}, refused: {}, requests: 0, permits: 0, answers: {}, notCompared: {}, enginesDiffer: 0, wrong: 0, wrongPermits: 0 };
  const add = (m, k) => (m[k] = (m[k] ?? 0) + 1);
  const short = (s) => s.replace(/"[^"]*"/g, '"..."').slice(0, 170);
  const units = [];
  const shown = new Map();
  const seen = new Map();
  for (const d of readdirSync(dir)) {
    o.policies++;
    const said = answers.get(d);
    const text = readFileSync(join(dir, d, "policy.xml"), "utf8");
    let imported;
    try {
      imported = importXacml(text, { file: "policy.xml", obligations: "carry" });
    } catch (e) {
      if (!e.reason) throw e;
      add(o.refused, short(e.reason));
      continue;
    }
    if (said.has("*")) {
      add(o.invalid, short(said.get("*")));
      continue;
    }
    const m = reference(load(imported.ruleSet));
    const unit = { ruleSet: imported.ruleSet, cases: [] };
    units.push(unit);
    for (const [q, a] of said) {
      let got;
      try {
        const request = xacmlRequest(imported.map, readFileSync(join(dir, d, q), "utf8"));
        got = m.evaluate(request);
        unit.cases.push(request);
      } catch (e) {
        add(o.notCompared, short(e.message));
        continue;
      }
      const answer = a.split(" ")[0];
      if (answer === "ERROR") {
        add(o.notCompared, short(a));
        continue;
      }
      o.requests++;
      add(o.answers, answer);
      if (process.env.EACH) add(seen.get(d) ?? seen.set(d, {}).get(d), answer);
      if (got.decision === "permit") o.permits++;
      if (sameAnswer(got, answer)) continue;
      // Both deny, or the import holds a permit back, on a point where engines are known to differ.
      if (got.decision === "deny" && imported.touched.length) {
        o.enginesDiffer++;
        continue;
      }
      o.wrong++;
      if (got.decision === "permit") o.wrongPermits++;
      shown.set(d, `${d}/${q}: the engine says ${a}, the import says ${got.decision} ${got.reasons}`);
    }
  }
  for (const l of [...shown.values()].slice(0, 12)) console.log(l);
  for (const [d, x] of seen) console.log(d, JSON.stringify(x));
  o.policiesWrong = shown.size;
  if (rest[1] === "five") {
    const live = units.filter((u) => u.cases.length);
    const results = await runUnits(live, { workers: 2 });
    o.five = { requests: 0, notTheSame: 0, notCompiled: results.filter((x) => x.error).length };
    for (const x of results.filter((y) => !y.error))
      for (const y of x) {
        o.five.requests++;
        if (!ENGINES.every((e) => !y.engines[e].error && sameResult(y.engines[e], y.reference))) o.five.notTheSame++;
      }
  }
  console.log(JSON.stringify(o, null, 1));
}

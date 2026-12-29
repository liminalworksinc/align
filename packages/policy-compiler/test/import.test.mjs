// The importers: six source forms, refusals with their place, and the meaning of Cedar and XACML kept exactly.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cedarRequest, importCedar } from "../src/import/cedar.mjs";
import { cedarAnswer } from "../src/import/corpus.mjs";
import { importText } from "../src/import/cli.mjs";
import { sameAnswer } from "../src/import/conform-xacml.mjs";
import { postgresHere, rewritten } from "../src/import/conform-rls.mjs";
import { runUnits, sameResult } from "../src/import/conform.mjs";
import { ENGINES } from "../src/compile.mjs";
import { has, cmp, not, or, rule } from "../src/import/formula.mjs";
import { fuzz } from "../src/import/fuzz-cedar.mjs";
import { mapFromJson, mapToJson } from "../src/import/map.mjs";
import { importRls, rlsRequest } from "../src/import/rls.mjs";
import { importXacml, xacmlRequest } from "../src/import/xacml.mjs";
import { load } from "../src/model.mjs";
import { reference } from "../src/reference.mjs";

const decide = (ruleSet, request) => reference(load(ruleSet)).evaluate(request);
const refusals = async (form, text, options = {}) => {
  try {
    await importText(form, text, { file: `p.${form}`, ...options });
  } catch (e) {
    return (e.all ?? [{ refused: e.reason, where: e.where }]).map((x) => `${x.where} ${x.refused}`);
  }
  return [];
};

const ENGLISH = `# Release policy
Policy depot version 7.
Actions are read, release. Resource types are Document.
principal.id is text. principal.clearance is a number. principal.active is yes or no. resource.owner is text.
R-1: Permit read on Document if principal.clearance is at least 3.
R-2: Forbid any action on anything unless principal.active is yes.
R-3: Permit release on Document if resource.owner is principal.id.
`;
const CSV = `id,effect,action,resource type,principal.id:text,principal.clearance:number,principal.active:yes/no,resource.owner:text
R-1,permit,read,Document,,>=3,,
R-2,forbid,*,*,,,!=yes,
R-3,permit,release,Document,,,,@principal.id
`;
const REQUESTS = [];
for (const action of ["read", "release"]) for (const clearance of [undefined, 2, 3]) for (const active of [undefined, true, false]) for (const owner of [undefined, "a", "b"])
  REQUESTS.push({ action, resourceType: "Document", principal: { id: "a", ...(clearance === undefined ? {} : { clearance }), ...(active === undefined ? {} : { active }) }, resource: owner === undefined ? {} : { owner }, context: {} });

test("the same policy in sentences, a table and JSON gives the same answers", async () => {
  const english = (await importText("english", ENGLISH, { file: "p.txt" })).ruleSet;
  const csv = (await importText("csv", CSV, { file: "p.csv" })).ruleSet;
  const json = (await importText("json", JSON.stringify(english), { file: "p.json" })).ruleSet;
  let permits = 0;
  for (const q of REQUESTS) {
    const want = decide(english, q);
    const should = q.principal.active === true && (q.action === "read" ? q.principal.clearance === 3 : q.resource.owner === "a");
    assert.equal(want.decision === "permit", should, JSON.stringify(q));
    assert.deepEqual(decide(csv, q).decision, want.decision, JSON.stringify(q));
    assert.deepEqual(decide(json, q), want);
    if (should) permits++;
  }
  assert.ok(permits > 5);
  assert.deepEqual(english.rules.map((r) => r.source.ref), ["p.txt:5:1", "p.txt:6:1", "p.txt:7:1"]);
});

test("ambiguous or unknown sentences are refused with line and column, all at once", async () => {
  const head = "Actions are read. Resource types are Doc. principal.id is text. principal.n is a number.\n";
  const got = await refusals("english", `${head}R-1: Permit read on Doc if principal.id is "a" or principal.id is "b" and principal.n is 3.
R-2: Staff should usually read Doc.
R-3: Permit write on Doc.
R-4: Permit read on Doc if principal.n is "3".
`);
  assert.equal(got.length, 4, got.join("\n"));
  for (const [i, line] of [2, 3, 4, 5].entries()) assert.match(got[i], new RegExp(`p\\.english:${line}:\\d+ `));
});

test("a table refuses cells it cannot read", async () => {
  const got = await refusals("csv", CSV.replace(">=3", "about 3").replace("permit,release", "allow,release"));
  assert.equal(got.length, 2, got.join("\n"));
});

// --- Cedar ---
const cedarSame = (text, q, schema) => {
  const { ruleSet, map } = importCedar(text, { schema });
  const back = mapFromJson(mapToJson(map));
  const policies = Object.fromEntries(text.split(/(?<=;)\s*/).filter(Boolean).map((t, i) => [`policy${i}`, { text: t, template: false }]));
  const want = cedarAnswer(policies, schema, q);
  assert.equal(want.error, undefined, want.error);
  const got = decide(ruleSet, cedarRequest(back, q));
  assert.equal(got.decision, want.decision, `${text} ${JSON.stringify(q)}`);
  return got.decision;
};
const user = { type: "User", id: "u" };
const ask = (attrs = {}, context = {}, more = {}) => ({ principal: user, action: { type: "Action", id: "a" }, resource: { type: "Doc", id: "d" }, context, entities: [{ uid: user, attrs, parents: [], ...more }] });

test("a Cedar condition that fails switches off a permit and a forbid alike", () => {
  const wide = "permit(principal, action, resource);";
  assert.equal(cedarSame(`${wide} forbid(principal, action, resource) when { principal.level < 3 };`, ask()), "permit");
  assert.equal(cedarSame(`${wide} forbid(principal, action, resource) when { principal.level < 3 };`, ask({ level: 2 })), "deny");
  assert.equal(cedarSame(`${wide} forbid(principal, action, resource) unless { principal.level > 3 };`, ask()), "permit");
  assert.equal(cedarSame("permit(principal, action, resource) when { !(principal.level < 3) };", ask()), "deny");
  assert.equal(cedarSame("permit(principal, action, resource) when { principal.level < 3 };", ask({ level: "2" })), "deny");
  assert.equal(cedarSame("permit(principal, action, resource) when { context.n + 1 > 0 };", ask({}, { n: 1 })), "permit");
});

test("a condition that covers every value still needs the value", () => {
  // Found by the fuzzer: folding "x or not x" after its guard was dropped made this a permit for everyone.
  const p = 'permit(principal, action, resource) when { principal.name == "a" || principal.name != "a" };';
  assert.equal(cedarSame(p, ask()), "deny");
  assert.equal(cedarSame(p, ask({ name: "b" })), "permit");
  const x = cmp("eq", "principal.a", 1);
  assert.notEqual(rule("r", "permit", "*", "*", or(x, not(x).op === "not" ? { op: "and", args: [has("principal.a"), not(x)] } : x), {}).when, undefined);
});

test("Cedar groups, tags, text and awkward characters", () => {
  const g = { type: "Group", id: "g" };
  const q = ask({ name: "a\u0000b\uFFFD" }, {}, { parents: [g], tags: { k: "v" } });
  assert.equal(cedarSame('permit(principal in Group::"g", action, resource) when { principal.getTag("k") == "v" };', q), "permit");
  assert.equal(cedarSame('permit(principal, action, resource) when { principal.name like "a\\0*" };', q), "permit");
  assert.equal(cedarSame('permit(principal, action, resource) when { principal.name == "ab" };', q), "deny");
  assert.equal(cedarSame('permit(principal, action, resource) when { ip("10.1.2.3").isInRange(context.net) };', ask({}, { net: { __extn: { fn: "ip", arg: "10.0.0.0/8" } } })), "permit");
});

test("random Cedar policies agree with Cedar's own engine", () => {
  const o = fuzz({ seed: 90210, policies: 80, requests: 12 });
  assert.deepEqual(o.wrong, []);
  assert.ok(o.requests > 400 && o.permits > 100 && o.denials > 100, JSON.stringify(o));
});

// --- XACML ---
const X = "http://www.w3.org/2001/XMLSchema#";
const NS = 'xmlns="urn:oasis:names:tc:xacml:3.0:core:schema:wd-17"';
const WHO = "urn:oasis:names:tc:xacml:1.0:subject-category:access-subject";
const F1 = "urn:oasis:names:tc:xacml:1.0:function:";
const read = (id, must = false) => `<Apply FunctionId="${F1}boolean-one-and-only"><AttributeDesignator Category="${WHO}" AttributeId="${id}" DataType="${X}boolean" MustBePresent="${must}"/></Apply>`;
const fn = (name, ...a) => `<Apply FunctionId="${F1}${name}">${a.join("")}</Apply>`;
const xrule = (id, effect, c) => `<Rule RuleId="${id}" Effect="${effect}">${c ? `<Condition>${c}</Condition>` : ""}</Rule>`;
const alg = (kind, name) => `urn:oasis:names:tc:xacml:${name === "first-applicable" ? "1.0" : "3.0"}:${kind}-combining-algorithm:${name}`;
const policy = (id, a, ...r) => `<Policy ${NS} PolicyId="${id}" Version="1.0" RuleCombiningAlgId="${alg("rule", a)}"><Target/>${r.join("")}</Policy>`;
const set = (a, ...p) => `<PolicySet ${NS} PolicySetId="s" Version="1.0" PolicyCombiningAlgId="${alg("policy", a)}"><Target/>${p.join("")}</PolicySet>`;
const request = (attrs) => `<Request ${NS} ReturnPolicyIdList="false" CombinedDecision="false"><Attributes Category="${WHO}">${Object.entries(attrs).map(([k, v]) => `<Attribute AttributeId="${k}" IncludeInResult="false"><AttributeValue DataType="${X}boolean">${v}</AttributeValue></Attribute>`).join("")}</Attributes></Request>`;
const xacml = (doc, attrs, answer) => {
  const { ruleSet, map } = importXacml(doc);
  const got = decide(ruleSet, xacmlRequest(mapFromJson(mapToJson(map)), request(attrs)));
  assert.ok(sameAnswer(got, answer), `${answer} expected, got ${got.decision} ${got.reasons}`);
};

test("XACML errors go through the combining algorithms", () => {
  const p = policy("p", "deny-overrides", xrule("d", "Deny", read("x")), xrule("a", "Permit"));
  xacml(p, {}, "Indeterminate");
  xacml(p, { x: true }, "Deny");
  xacml(p, { x: false }, "Permit");
  const q = policy("p", "permit-overrides", xrule("d", "Deny", read("x")), xrule("a", "Permit"));
  xacml(q, {}, "Permit");
  xacml(policy("p", "deny-unless-permit", xrule("a", "Permit", read("x"))), {}, "Deny");
  xacml(policy("p", "permit-unless-deny", xrule("d", "Deny", read("x"))), {}, "Permit");
});

test("an error under first-applicable holds back a permit beside it", () => {
  // Found by comparison with AuthzForce: XACML reads that error as Indeterminate{DP}, not {P}.
  const doc = set("deny-overrides", policy("p", "first-applicable", xrule("a", "Permit", read("x"))), policy("q", "deny-overrides", xrule("b", "Permit")));
  xacml(doc, {}, "Indeterminate");
  xacml(doc, { x: true }, "Permit");
});

test("where XACML engines differ, only what every reading permits is permitted", () => {
  const late = importXacml(policy("p", "deny-overrides", xrule("a", "Permit", fn("not", fn("and", read("x"), read("y"))))));
  const say = (attrs) => decide(late.ruleSet, xacmlRequest(late.map, request(attrs))).decision;
  assert.deepEqual([say({ y: false }), say({ x: false }), say({ x: true, y: true }), say({ x: true, y: false })], ["deny", "permit", "deny", "permit"]);
  const beside = importXacml(set("deny-overrides", policy("p", "deny-overrides", xrule("a", "Permit", read("x"))), policy("q", "deny-overrides", xrule("b", "Permit"))));
  const got = decide(beside.ruleSet, xacmlRequest(beside.map, request({})));
  assert.deepEqual([got.decision, got.reasons], ["deny", ["engines-differ"]]);
  assert.ok(beside.notes.some((n) => /engines differ/.test(n.note)));
});

test("XACML that cannot be kept exactly is refused with its line", async () => {
  const duty = policy("p", "deny-overrides", xrule("a", "Permit")).replace("</Policy>", '<ObligationExpressions>\n<ObligationExpression ObligationId="log" FulfillOn="Permit"/></ObligationExpressions></Policy>');
  assert.match((await refusals("xacml", duty))[0], /^p\.xacml:2 an obligation on Permit/);
  const carried = await importText("xacml", duty, { file: "p.xml", obligations: "carry" });
  assert.ok(carried.notes.some((n) => /obligation log on Permit/.test(n.note)));
  assert.match((await refusals("xacml", policy("p", "deny-overrides", xrule("a", "Permit", fn("nonsense")))))[0], /nonsense/);
  assert.match((await refusals("xacml", '<!DOCTYPE x [<!ENTITY a "b">]><x/>'))[0], /document type is not accepted/);
});

test("imported rules give the reference's answer in all five engines", async () => {
  const cedar = importCedar('permit(principal in Group::"g", action, resource) when { principal.name like "a*" && context.n * 2 <= 10 }; forbid(principal, action, resource) when { context.tags.containsAny(["x", "y"]) };');
  const g = { type: "Group", id: "g" };
  const cases = [];
  for (const n of [1n, 5n, 6n]) for (const tags of [[], ["x"], ["z"]]) for (const parents of [[g], []]) cases.push(cedarRequest(cedar.map, ask({ name: "abc" }, { n, tags }, { parents })));
  const x = importXacml(policy("p", "deny-overrides", xrule("d", "Deny", read("x")), xrule("a", "Permit", fn("or", read("y"), read("z")))));
  const results = await runUnits([{ ruleSet: cedar.ruleSet, cases }, { ruleSet: x.ruleSet, cases: [{}, { x: false, y: true }, { x: true, y: true }, { x: false, z: true }].map((a) => xacmlRequest(x.map, request(a))) }], { workers: 1 });
  const seen = new Set();
  for (const u of results) {
    assert.equal(u.error, undefined);
    for (const c of u) {
      seen.add(c.reference.decision);
      for (const e of ENGINES) assert.ok(sameResult(c.engines[e], c.reference), `${e}: ${JSON.stringify(c)}`);
    }
  }
  assert.equal(seen.size, 2);
});

test("Cedar functions with several ranges or the wrong number of values", () => {
  const cases = [
    ['ip("10.0.0.5").isInRange(ip("192.168.0.0/16"), ip("10.0.0.0/8"))', "permit"], ['ip("10.0.0.5").isInRange(ip("192.168.0.0/16"))', "deny"],
    ['decimal("1.0").lessThan(decimal("2.0"), decimal("3.0"))', "deny"], ['!(decimal("3.0").lessThan(decimal("2.0"), decimal("3.0")))', "deny"], ['ip("10.0.0.5").isIpv4(ip("10.0.0.5"))', "deny"],
  ];
  for (const [when, want] of cases) {
    const text = `permit(principal, action, resource) when { ${when.replace('ip("10.0.0.5").', "ip(context.ip).").replace(/decimal\("([13])\.0"\)\.less/, "decimal(context.d).less")} };`;
    const q = { principal: { type: "U", id: "a" }, action: { type: "Action", id: "x" }, resource: { type: "R", id: "r" }, context: { ip: "10.0.0.5", d: when.startsWith("!") ? "3.0" : "1.0" }, entities: [] };
    let said;
    try {
      const { ruleSet, map } = importCedar(text);
      said = decide(ruleSet, cedarRequest(map, q)).decision;
    } catch (e) {
      assert.ok(e.reason, e.stack);
      said = "refused";
    }
    if (said !== "refused") assert.equal(said, want, when);
    else assert.notEqual(want, "permit", when);
  }
});

const X3 = 'xmlns="urn:oasis:names:tc:xacml:3.0:core:schema:wd-17"';
const SUBJECT = "urn:oasis:names:tc:xacml:1.0:subject-category:access-subject";
const S1 = "http://www.w3.org/2001/XMLSchema#string";
const use = (n, ...a) => `<Apply FunctionId="urn:oasis:names:tc:xacml:1.0:function:${n}">${a.join("")}</Apply>`;
const lit1 = (s, t = S1) => `<AttributeValue DataType="${t}">${s}</AttributeValue>`;
const des = (id, t = S1) => `<AttributeDesignator Category="${SUBJECT}" AttributeId="${id}" DataType="${t}" MustBePresent="false"/>`;
const one = (id) => use("string-one-and-only", des(id));
const first = "urn:oasis:names:tc:xacml:1.0:rule-combining-algorithm:first-applicable";
const policy3 = (condition, more = "") => `<Policy ${X3} PolicyId="p" Version="1.0" RuleCombiningAlgId="${first}"><Target/>${more}<Rule RuleId="y" Effect="Permit"><Condition>${condition}</Condition></Rule></Policy>`;
const request3 = (map, values) => xacmlRequest(map, `<Request ${X3} ReturnPolicyIdList="false" CombinedDecision="false"><Attributes Category="${SUBJECT}">${Object.entries(values).map(([k, l]) => `<Attribute AttributeId="${k}" IncludeInResult="false">${l.map((x) => lit1(x)).join("")}</Attribute>`).join("")}</Attributes></Request>`);
test("XACML: the order of texts, patterns with .* inside, and tests of a value that is not there", () => {
  const say = (condition, values) => {
    const { ruleSet, map } = importXacml(policy3(condition));
    return decide(ruleSet, request3(map, values)).decision === "permit";
  };
  for (const [a, b] of [["Ann", "Bart"], ["Bart", "Bart"], ["Bar", "Bart"], ["Bartx", "Bart"], ["Bz", "Bart"], ["", "Bart"], ["a", ""]])
    for (const [f, want] of [["greater-than", a > b], ["less-than", a < b], ["greater-than-or-equal", a >= b], ["less-than-or-equal", a <= b]]) {
      assert.equal(say(use(`string-${f}`, one("a"), lit1(b)), { a: [a] }), want, `${a} ${f} ${b}`);
      assert.equal(say(use(`string-${f}`, lit1(b), one("a")), { a: [a] }), { "greater-than": b > a, "less-than": b < a, "greater-than-or-equal": b >= a, "less-than-or-equal": b <= a }[f]);
      for (const l of [[], ["x", "y"]]) assert.equal(say(use(`string-${f}`, one("a"), lit1(b)), { a: l }), false);
    }
  for (const [p, s] of [["J.* Hibbert", "Julius Hibbert"], ["J.* Hibbert", "Hibbert J"], ["^a.*b.*c$", "aXbYc"], ["^a.*b.*c$", "acb"], ["^ab.*bc$", "abc"], ["^ab.*bc$", "abbc"]])
    assert.equal(say(use("string-regexp-match", lit1(p), one("a")), { a: [s] }), new RegExp(p).test(s), `${p} ${s}`);
  // "any-of-all": for every value of the second bag there is one in the first, not one that fits them all.
  const all = use("any-of-all", `<Function FunctionId="urn:oasis:names:tc:xacml:1.0:function:string-equal"/>`, des("a"), des("b"));
  for (const [x, y, want] of [[["1", "2"], ["1", "2"], true], [["1", "2"], ["2"], true], [["1"], ["1", "2"], false], [[], ["1"], false]]) assert.equal(say(all, { a: x, b: y }), want);
  // Nothing is outside a list that could not be worked out.
  const subset = use("string-subset", des("none"), use("string-bag", lit1("x"), one("a")));
  assert.equal(say(subset, { a: ["1", "2"] }), false);
  assert.equal(say(subset, { a: ["1"] }), true);
});
test("XACML that is not valid, or that engines read in different ways, is refused", () => {
  const yes = use("string-equal", one("a"), lit1("x"));
  const refused = (text, why) => assert.throws(() => importXacml(text), (e) => why.test(e.reason ?? ""), String(why));
  const variable = (id, x) => `<VariableDefinition VariableId="${id}">${x}</VariableDefinition>`;
  refused(policy3(yes).replace('Version="1.0" ', ""), /not valid XACML 3\.0: <Policy> has no Version/);
  refused(policy3(yes).replace("<Target/>", "").replace("</Policy>", "<Target/></Policy>"), /not in their order/);
  refused(policy3(yes, `${variable("a", '<VariableReference VariableId="b"/>')}${variable("b", yes)}`), /read before it is defined/);
  refused(policy3(use("n-of", lit1("3", "http://www.w3.org/2001/XMLSchema#integer"), yes)), /cannot reach/);
  const set = (inner) => `<PolicySet ${X3} PolicySetId="s" Version="1.0" PolicyCombiningAlgId="${first.replace("rule-", "policy-")}"><Target/>${inner}</PolicySet>`;
  refused(set(policy3(yes) + policy3(one("a"))), /two policies with the id/);
  refused(set(`${policy3(yes)}<PolicyIdReference>p</PolicyIdReference>`), /not among the files/);
  assert.ok(importXacml(set("<PolicyIdReference>p</PolicyIdReference>"), { refs: [policy3(yes)] }));
});
test("XACML 1.x and 2.0 policies and requests", () => {
  const match = (p, a, x, must = "") => `<${p}s><${p}><${p}Match MatchId="urn:oasis:names:tc:xacml:1.0:function:string-equal">${lit1(x)}<${p}AttributeDesignator AttributeId="${a}" DataType="${S1}"${must}/></${p}Match></${p}></${p}s>`;
  const ID = "urn:oasis:names:tc:xacml:1.0:resource:resource-id";
  const v2 = `<Policy xmlns="urn:oasis:names:tc:xacml:2.0:policy:schema:os" PolicyId="p" RuleCombiningAlgId="${first}"><Target>${match("Resource", ID, "doc")}</Target><Rule RuleId="y" Effect="Permit"><Target>${match("Subject", "role", "boss", ' MustBePresent="true"')}</Target></Rule></Policy>`;
  const v1x = `<Policy xmlns="urn:oasis:names:tc:xacml:1.0:policy" PolicyId="p" RuleCombiningAlgId="${first}"><Target><Subjects><AnySubject/></Subjects>${match("Resource", ID, "doc")}<Actions><AnyAction/></Actions></Target><Rule RuleId="y" Effect="Permit"><Condition FunctionId="urn:oasis:names:tc:xacml:1.0:function:string-is-in">${lit1("boss")}<SubjectAttributeDesignator AttributeId="role" DataType="${S1}"/></Condition></Rule></Policy>`;
  const request = (v, role, doc, more = "") => `<Request xmlns="urn:oasis:names:tc:xacml:${v}"><Subject>${role.map((x) => `<Attribute AttributeId="role" DataType="${S1}"><AttributeValue>${x}</AttributeValue></Attribute>`).join("")}</Subject><Resource>${doc ? `<Attribute AttributeId="${ID}" DataType="${S1}"><AttributeValue>${doc}</AttributeValue></Attribute>` : ""}</Resource>${more}<Action/><Environment/></Request>`;
  for (const [text, v] of [[v2, "2.0:context:schema:os"], [v1x, "1.0:context"]]) {
    const { ruleSet, map } = importXacml(text);
    const say = (...a) => decide(ruleSet, xacmlRequest(map, request(v, ...a))).decision;
    assert.equal(say(["clerk", "boss"], "doc"), "permit");
    assert.equal(say(["clerk"], "doc"), "deny");
    assert.equal(say([], "doc"), "deny");
    assert.equal(say(["boss"], "other"), "deny");
    assert.throws(() => say(["boss"], ""), /resource-id/);
    assert.throws(() => say(["boss"], "doc", "<Resource/>"), /several decisions/);
  }
  assert.throws(() => importXacml(v2.replace("<Target><Resources>", "<Target><Actions/><Resources>")), (e) => /not valid XACML 2\.0/.test(e.reason));
});

// --- PostgreSQL row-level security ---
const RLS = `create table t (id uuid, owner uuid, level int, state text, open boolean);
alter table t enable row level security;
create policy "p1" on t for select using (owner = auth.uid() or (open and not level > 3));
create policy "p2" on t using (state in ('a', 'b') and level >= 2);
create policy p3 on t as restrictive to authenticated using (state <> 'z' and level is not null) with check (not (state = 'z') and (open is not true or level <= 5));
create policy p4 on t for update to authenticated, editor using (level = 1) with check (owner = auth.uid() and state not in ('b', 'z'));
create policy p5 on t for insert with check (coalesce(state, id::text) = 'a' or (auth.jwt() -> 'app' ->> 'lvl') = state or open is null);
create policy p6 on t as restrictive for delete using (not open);
create policy p7 on t for update to editor with check (true);
`;
test("row-level security: NULL gives no access, and both rows of an update count", async () => {
  const { ruleSet, map, notes } = await importText("sql", RLS, { file: "t.sql" });
  assert.equal(notes.length, 1);
  const say = (command, row, newRow, roles = ["anon"], session = {}) => decide(ruleSet, rlsRequest(map, { command, table: "public.t", row, newRow, roles, session })).decision;
  assert.equal(say("select", { open: true, level: 3 }), "permit");
  assert.equal(say("select", { open: true, level: null }), "deny");
  assert.equal(say("select", {}), "deny");
  assert.equal(say("update", { state: "a", level: 2 }, { state: "b", level: 2 }), "permit");
  assert.equal(say("update", { state: "a", level: 2 }, { state: "z", level: 2 }), "deny");
  // One policy may pass the old row and another the new one.
  assert.equal(say("update", { state: "a", level: 1 }, { state: "a", level: 2 }, ["editor"]), "permit");
  // A permissive policy without USING gives nothing for the rows that are there.
  const only = await importText("sql", "create table t (a text); create policy p on t for update with check (a = 'x');", { file: "t.sql" });
  assert.equal(decide(only.ruleSet, rlsRequest(only.map, { command: "update", table: "public.t", row: { a: "x" }, newRow: { a: "x" }, roles: [] })).decision, "deny");
  assert.deepEqual(await refusals("sql", "create table t (id int);\ncreate policy p on t using (exists (select 1 from u));\ncreate policy q on t using (allowed('x'));"), ["p.sql:2 a condition that asks another table", "p.sql:3 the function allowed with values: it decides from data that is not in the request"]);
});

test("row-level security: answers of functions as facts, tables left out, and statements written out again", async () => {
  const text = `create table t (id uuid, team text); create table u (id uuid);
create policy a on t for select using (allowed('read', team) and not is_banned());
create policy b on u using (exists (select 1 from t));`;
  assert.equal((await refusals("sql", text)).length, 2);
  assert.equal((await refusals("sql", text, { functions: "facts" })).length, 1);
  const { ruleSet, map, notes } = await importText("sql", text, { file: "t.sql", functions: "facts", tables: "readable" });
  assert.deepEqual(ruleSet.schema.resourceTypes, ["public.t"]);
  assert.ok(notes.some((n) => /public\.u is left out/.test(n.note)));
  const say = (facts) => decide(ruleSet, rlsRequest(map, { command: "select", table: "public.t", row: { team: "x" }, roles: [], session: {}, facts })).decision;
  assert.equal(say({ allowed: { '["read","x"]': true }, is_banned: { "[]": false } }), "permit");
  assert.equal(say({ allowed: { '["read","x"]': true }, is_banned: { "[]": null } }), "deny");
  assert.throws(() => say({ allowed: { '["read","y"]': true }, is_banned: { "[]": false } }), /does not say what allowed answers/);
  // A missing semicolon may hide a policy of another table, so nothing of the file is used.
  assert.equal((await refusals("sql", "create table t (a int); create table u (a int); create policy a on t using (a = 1); create policy b on t using (a = 1) create policy c on u as restrictive using (a = 1);", { tables: "readable" })).length, 1);
  const out = rewritten(importRls("create table t (a text); create policy \"x'; drop table t; --\" on t using (a = '\\\\! id');").policies[0].tokens);
  assert.match(out, /^create policy U&"(\\\+[0-9a-f]{6})+" on /);
  assert.ok(!/drop|--|;|!/.test(out));
});

test("row-level security agrees with PostgreSQL", { skip: postgresHere() ? false : "PostgreSQL is not installed" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "polc-rls-"));
  try {
    writeFileSync(join(dir, "t.sql"), RLS);
    const out = execFileSync("node", [join(import.meta.dirname, "../bin/polc.mjs"), "conform", "--from", "sql", "--suite", dir, "--policies-only", "--cases", "400"], { encoding: "utf8" });
    const { totals } = JSON.parse(out.trim().split("\n").at(-1));
    assert.deepEqual([totals.agree, totals.disagree, totals.unauthorisedPermits, totals.databaseErrors], [400, 0, 0, 0]);
    assert.ok(totals.permits > 40);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command line writes the rules and the request map, and exits 5 on a refusal", () => {
  const dir = mkdtempSync(join(tmpdir(), "polc-import-"));
  try {
    const bin = join(import.meta.dirname, "../bin/polc.mjs");
    writeFileSync(join(dir, "p.cedar"), 'permit(principal, action == Action::"a", resource) when { principal.level > 3 };');
    execFileSync("node", [bin, "import", "--from", "cedar", join(dir, "p.cedar"), "--out", join(dir, "r.json")]);
    assert.equal(JSON.parse(readFileSync(join(dir, "r.json"), "utf8")).rules.length, 1);
    assert.ok(JSON.parse(readFileSync(join(dir, "r.map.json"), "utf8")));
    writeFileSync(join(dir, "bad.cedar"), "permit(principal, action, resource) when { principal.level >> 3 };");
    const bad = spawnSync("node", [bin, "import", "--from", "cedar", join(dir, "bad.cedar"), "--out", join(dir, "b.json")], { encoding: "utf8" });
    assert.equal(bad.status, 5);
    assert.match(JSON.parse(bad.stdout.trim().split("\n")[0]).where, /bad\.cedar/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Policies and requests of XACML 1.0, 1.1 and 2.0, rewritten into the form of 3.0. Only the way things are written changes:
// the older versions name four fixed categories, and 3.0 keeps their functions and combining algorithms with the old meaning.
import { Refuse } from "./formula.mjs";
import { NS } from "./xacml-schema.mjs";
import { kid, kids } from "./xml.mjs";

const POLICY = { "urn:oasis:names:tc:xacml:2.0:policy:schema:os": "2.0", "urn:oasis:names:tc:xacml:1.0:policy": "1.x" };
const CONTEXT = { "urn:oasis:names:tc:xacml:2.0:context:schema:os": "2.0", "urn:oasis:names:tc:xacml:1.0:context": "1.x" };
export const older = (root) => POLICY[root.ns] ?? CONTEXT[root.ns];
const SUBJECT = "urn:oasis:names:tc:xacml:1.0:subject-category:access-subject";
const CATEGORY = { Resource: "urn:oasis:names:tc:xacml:3.0:attribute-category:resource", Action: "urn:oasis:names:tc:xacml:3.0:attribute-category:action", Environment: "urn:oasis:names:tc:xacml:3.0:attribute-category:environment" };
const PARTS = ["Subject", "Resource", "Action", "Environment"];
const OLD_DURATION = "http://www.w3.org/TR/2002/WD-xquery-operators-20020816#";
const ALGORITHM = /^urn:oasis:names:tc:xacml:(1\.0|1\.1):(rule|policy)-combining-algorithm:((ordered-)?(deny|permit)-overrides|first-applicable|only-one-applicable)$/;

// element -> [children, attributes that must be there, attributes that may be there], for 2.0 and then for 1.x where it differs
const EXPRESSION = "(?:Apply|AttributeSelector|AttributeValue|Function|VariableReference|(?:Subject|Resource|Action|Environment)AttributeDesignator)";
const parameters = "(?:CombinerParameter )*";
const DESIGNATOR = ["", ["AttributeId", "DataType"], ["Issuer", "MustBePresent"]];
const PLURAL = PARTS.map((p) => `(?:${p}s )?`).join("");
const SHAPES = {
  "2.0": {
    PolicySet: ["(?:Description )?(?:PolicySetDefaults )?Target (?:(?:PolicySet|Policy|PolicySetIdReference|PolicyIdReference|CombinerParameters|PolicyCombinerParameters|PolicySetCombinerParameters) )*(?:Obligations )?", ["PolicySetId", "PolicyCombiningAlgId"], ["Version"]],
    Policy: ["(?:Description )?(?:PolicyDefaults )?(?:CombinerParameters )?Target (?:(?:CombinerParameters|RuleCombinerParameters|VariableDefinition|Rule) )+(?:Obligations )?", ["PolicyId", "RuleCombiningAlgId"], ["Version"]],
    Target: [PLURAL], Condition: [`${EXPRESSION} `],
    ...Object.fromEntries(PARTS.flatMap((p) => [[`${p}s`, [`(?:${p} )+`]], [p, [`(?:${p}Match )+`]]])),
    Apply: [`(?:${EXPRESSION} )*`, ["FunctionId"]],
    VariableDefinition: [`${EXPRESSION} `, ["VariableId"]], VariableReference: ["", ["VariableId"]],
    CombinerParameters: [parameters], RuleCombinerParameters: [parameters, ["RuleIdRef"]], PolicyCombinerParameters: [parameters, ["PolicyIdRef"]], PolicySetCombinerParameters: [parameters, ["PolicySetIdRef"]], CombinerParameter: ["AttributeValue ", ["ParameterName"]],
    PolicyIdReference: ["", [], ["Version", "EarliestVersion", "LatestVersion"]], PolicySetIdReference: ["", [], ["Version", "EarliestVersion", "LatestVersion"]],
  },
  "1.x": {
    PolicySet: ["(?:Description )?(?:PolicySetDefaults )?Target (?:(?:PolicySet|Policy|PolicySetIdReference|PolicyIdReference) )*(?:Obligations )?", ["PolicySetId", "PolicyCombiningAlgId"]],
    Policy: ["(?:Description )?(?:PolicyDefaults )?Target (?:Rule )*(?:Obligations )?", ["PolicyId", "RuleCombiningAlgId"]],
    Target: ["Subjects Resources Actions "], Condition: [`(?:${EXPRESSION} )*`, ["FunctionId"]],
    ...Object.fromEntries(PARTS.slice(0, 3).flatMap((p) => [[`${p}s`, [`(?:Any${p} |(?:${p} )+)`]], [p, [`(?:${p}Match )+`]], [`Any${p}`, [""]]])),
    Apply: [`(?:${EXPRESSION.replace("|VariableReference", "")} )*`, ["FunctionId"]],
    PolicyIdReference: [""], PolicySetIdReference: [""],
  },
};
const COMMON = {
  Rule: ["(?:Description )?(?:Target )?(?:Condition )?", ["RuleId", "Effect"]],
  ...Object.fromEntries(PARTS.map((p) => [`${p}Match`, [`AttributeValue (?:${p}AttributeDesignator|AttributeSelector) `, ["MatchId"]]])),
  ...Object.fromEntries(PARTS.map((p) => [`${p}AttributeDesignator`, p === "Subject" ? [DESIGNATOR[0], DESIGNATOR[1], [...DESIGNATOR[2], "SubjectCategory"]] : DESIGNATOR])),
  AttributeSelector: ["", ["RequestContextPath", "DataType"], ["MustBePresent"]], Function: ["", ["FunctionId"]],
  Obligations: ["(?:Obligation )+"], Obligation: ["(?:AttributeAssignment )*", ["ObligationId", "FulfillOn"]],
  PolicyDefaults: ["XPathVersion "], PolicySetDefaults: ["XPathVersion "], XPathVersion: [""], Description: [""],
};
const TEXT = new Set(["Description", "XPathVersion", "PolicyIdReference", "PolicySetIdReference"]);
function check(e, version, ns) {
  const no = (what) => {
    throw new Refuse(`not valid XACML ${version}: ${what}`, e.line);
  };
  if (e.ns !== ns) no(`<${e.name}> is in the namespace ${e.ns || "(none)"}`);
  const known = Object.keys(e.attrs).filter((k) => !/^xsi:(schemaLocation|noNamespaceSchemaLocation)$/.test(k));
  if (e.name === "AttributeValue") return known.length === 1 && known[0] === "DataType" ? undefined : no("an <AttributeValue> needs its DataType and nothing else");
  if (e.name === "AttributeAssignment") return undefined;
  const [model, must = [], may = []] = SHAPES[version][e.name] ?? COMMON[e.name] ?? no(`<${e.name}> in a policy`);
  for (const k of must) if (!known.includes(k)) no(`<${e.name}> has no ${k}`);
  for (const k of known) if (!must.includes(k) && !may.includes(k)) no(`<${e.name}> has the attribute ${k}`);
  if (!TEXT.has(e.name) && e.children.some((c) => typeof c === "string" && c.trim())) no(`text inside <${e.name}>`);
  if (!new RegExp(`^${model}$`).test(kids(e).map((c) => `${c.name} `).join(""))) no(`the elements inside <${e.name}> are not the ones allowed, or not in their order`);
  return kids(e).forEach((c) => check(c, version, ns));
}

const type = (t) => (t?.startsWith(OLD_DURATION) && /#(dayTimeDuration|yearMonthDuration)$/.test(t) ? `http://www.w3.org/2001/XMLSchema${t.slice(OLD_DURATION.length - 1)}` : t);
export function upgradePolicy(root) {
  const version = older(root);
  check(root, version, root.ns);
  const make = (e, name, attrs, children) => ({ name, ns: NS, attrs, scope: e.scope, children, text: "", line: e.line, old: true });
  const no = (e, what) => {
    throw new Refuse(what, e.line);
  };
  const all = (e) => kids(e).filter((c) => !["PolicyDefaults", "PolicySetDefaults"].includes(c.name)).map(go);
  const must = (e) => ({ MustBePresent: e.attrs.MustBePresent ?? "false" });
  const same = (e, attrs = e.attrs) => ({ ...make(e, e.name, attrs, all(e)), text: e.text });
  const go = (e) => {
    const part = /^(Subject|Resource|Action|Environment)(s|Match|AttributeDesignator)?$/.exec(e.name);
    if (part?.[2] === "AttributeDesignator") {
      const { SubjectCategory: c, AttributeId, DataType, Issuer } = e.attrs;
      return make(e, "AttributeDesignator", { Category: CATEGORY[part[1]] ?? c ?? SUBJECT, AttributeId, DataType: type(DataType), ...must(e), ...(Issuer === undefined ? {} : { Issuer }) }, []);
    }
    if (part?.[2] === "Match") return make(e, "Match", { MatchId: e.attrs.MatchId }, all(e));
    if (part) return make(e, part[2] ? "AnyOf" : "AllOf", {}, all(e));
    switch (e.name) {
      case "PolicySet": case "Policy": {
        const alg = e.attrs[e.name === "Policy" ? "RuleCombiningAlgId" : "PolicyCombiningAlgId"];
        if (!ALGORITHM.test(alg)) no(e, `the combining algorithm ${alg}`);
        // Its children in the order of 3.0, where the target comes first.
        const inner = all(e);
        const first = inner.filter((c) => c.name === "Description" || c.name === "Target");
        return make(e, e.name, { Version: "1.0", ...e.attrs }, [...first, ...inner.filter((c) => !first.includes(c))]);
      }
      case "Target": return make(e, "Target", {}, kids(e).filter((c) => !kids(c)[0].name.startsWith("Any")).map(go));
      case "Condition": return make(e, "Condition", {}, version === "2.0" ? all(e) : [make(e, "Apply", { FunctionId: e.attrs.FunctionId }, all(e))]);
      case "AttributeValue": return { ...e, ns: NS, attrs: { DataType: type(e.attrs.DataType) } };
      case "AttributeSelector": return no(e, `a path into the whole request of XACML ${version} ("${e.attrs.RequestContextPath.trim().slice(0, 80)}")`);
      case "Obligations": return make(e, "ObligationExpressions", {}, all(e));
      // Its values are fixed, so none can fail.
      case "Obligation": return make(e, "ObligationExpression", e.attrs, []);
      default: return same(e);
    }
  };
  return go(root);
}
// A request in the older form, as the categories of 3.0.
export function upgradeRequest(root) {
  const no = (what) => {
    throw new Error(what);
  };
  const make = (name, attrs, children) => ({ name, ns: NS, attrs, scope: root.scope, children, text: "", line: root.line });
  const found = new Map();
  if (kids(root).some((c) => !PARTS.includes(c.name) || c.ns !== root.ns)) no("the request has a part that XACML does not know");
  if (kids(root, "Resource").length !== 1) no("a request for several decisions, or for none");
  if (kids(root, "Action").length !== 1 || !kid(root, "Subject") || kids(root, "Environment").length > 1) no("the request is not a valid one of its version");
  if (kids(kid(root, "Resource"), "Attribute").filter((a) => a.attrs.AttributeId === "urn:oasis:names:tc:xacml:1.0:resource:resource-id").length !== 1) no("the request does not have one resource-id, which the older versions of XACML ask for");
  for (const c of kids(root)) {
    const category = CATEGORY[c.name] ?? c.attrs.SubjectCategory ?? SUBJECT;
    if (c.name === "Subject" && Object.values(CATEGORY).includes(category)) no("a subject that is said to be another part of the request");
    const list = found.get(category) ?? found.set(category, []).get(category);
    for (const a of kids(c, "Attribute")) {
      if (kids(a, "AttributeValue").length < 1 || a.attrs.AttributeId === undefined || a.attrs.DataType === undefined) no("the request is not a valid one of its version");
      list.push(make("Attribute", { AttributeId: a.attrs.AttributeId, IncludeInResult: "false", ...(a.attrs.Issuer === undefined ? {} : { Issuer: a.attrs.Issuer }) }, kids(a, "AttributeValue").map((v) => ({ ...v, attrs: { DataType: type(a.attrs.DataType) } }))));
    }
  }
  return make("Request", { ReturnPolicyIdList: "false", CombinedDecision: "false" }, [...found].map(([Category, l]) => make("Attributes", { Category }, l)));
}

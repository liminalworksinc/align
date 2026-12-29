// The parts of the XACML 3.0 schema (xacml-core-v3-schema-wd-17) that a policy can use. An engine that checks its input does
// not load a document that breaks these rules, and one that does not check may read it in its own way, so it is refused.
import { Refuse } from "./formula.mjs";
import { kids } from "./xml.mjs";

export const NS = "urn:oasis:names:tc:xacml:3.0:core:schema:wd-17";
const EXPRESSION = "(?:Apply|AttributeSelector|AttributeValue|Function|VariableReference|AttributeDesignator)";
const text = /^[\s\S]*$/;
// xs:anyURI takes any text.
const uri = text;
const flag = /^\s*(?:true|false|1|0)\s*$/;
const effect = /^(?:Permit|Deny)$/;
const version = /^(?:\d+\.)*\d+$/;
const match = /^(?:(?:\d+|\*)\.)*(?:\d+|\*|\+)$/;
const whole = /^\s*[+-]?\d+\s*$/;
const DUTIES = "(?:ObligationExpressions )?(?:AdviceExpressions )?";
// element -> [its children in order, attributes that must be there, attributes that may be there]
const parameters = "(?:CombinerParameter )*";
const RULES = {
  PolicySet: [`(?:Description )?(?:PolicyIssuer )?(?:PolicySetDefaults )?Target (?:(?:PolicySet|Policy|PolicySetIdReference|PolicyIdReference|CombinerParameters|PolicyCombinerParameters|PolicySetCombinerParameters) )*${DUTIES}`, { PolicySetId: uri, Version: version, PolicyCombiningAlgId: uri }, { MaxDelegationDepth: whole }],
  Policy: [`(?:Description )?(?:PolicyIssuer )?(?:PolicyDefaults )?Target (?:(?:CombinerParameters|RuleCombinerParameters|VariableDefinition|Rule) )*${DUTIES}`, { PolicyId: uri, Version: version, RuleCombiningAlgId: uri }, { MaxDelegationDepth: whole }],
  Rule: [`(?:Description )?(?:Target )?(?:Condition )?${DUTIES}`, { RuleId: text, Effect: effect }],
  Target: ["(?:AnyOf )*"], AnyOf: ["(?:AllOf )+"], AllOf: ["(?:Match )+"],
  Match: ["AttributeValue (?:AttributeDesignator|AttributeSelector) ", { MatchId: uri }],
  Condition: [`${EXPRESSION} `], VariableDefinition: [`${EXPRESSION} `, { VariableId: text }], VariableReference: ["", { VariableId: text }],
  Apply: [`(?:Description )?(?:${EXPRESSION} )*`, { FunctionId: uri }], Function: ["", { FunctionId: uri }],
  AttributeDesignator: ["", { Category: uri, AttributeId: uri, DataType: uri, MustBePresent: flag }, { Issuer: text }],
  AttributeSelector: ["", { Category: uri, Path: text, DataType: uri, MustBePresent: flag }, { ContextSelectorId: uri }],
  ObligationExpressions: ["(?:ObligationExpression )+"], AdviceExpressions: ["(?:AdviceExpression )+"],
  ObligationExpression: ["(?:AttributeAssignmentExpression )*", { ObligationId: uri, FulfillOn: effect }],
  AdviceExpression: ["(?:AttributeAssignmentExpression )*", { AdviceId: uri, AppliesTo: effect }],
  AttributeAssignmentExpression: [`${EXPRESSION} `, { AttributeId: uri }, { Category: uri, Issuer: text }],
  PolicyIdReference: ["", {}, { Version: match, EarliestVersion: match, LatestVersion: match }], PolicySetIdReference: ["", {}, { Version: match, EarliestVersion: match, LatestVersion: match }],
  PolicyDefaults: ["XPathVersion "], PolicySetDefaults: ["XPathVersion "], XPathVersion: [""], Description: [""],
  CombinerParameters: [parameters], RuleCombinerParameters: [parameters, { RuleIdRef: text }], PolicyCombinerParameters: [parameters, { PolicyIdRef: uri }], PolicySetCombinerParameters: [parameters, { PolicySetIdRef: uri }],
  CombinerParameter: ["AttributeValue ", { ParameterName: text }],
};
const TEXT = new Set(["Description", "XPathVersion", "PolicyIdReference", "PolicySetIdReference"]);
const SHAPE = Object.fromEntries(Object.entries(RULES).map(([k, [m, must = {}, may = {}]]) => [k, { model: new RegExp(`^${m}$`), must, all: { ...must, ...may } }]));

export function check(e, above = "") {
  const no = (what, at = e) => {
    throw new Refuse(`not valid XACML 3.0: ${what}`, at.line);
  };
  if (e.ns !== NS) no(`<${e.name}> is in the namespace ${e.ns || "(none)"}`);
  const attributes = (must, all) => {
    for (const [k, form] of Object.entries(must)) if (!Object.hasOwn(e.attrs, k)) no(`<${e.name}> has no ${k}`);
      else if (!form.test(e.attrs[k])) no(`"${e.attrs[k].slice(0, 60)}" cannot be the ${k} of <${e.name}>`);
    for (const [k, v] of Object.entries(e.attrs)) {
      if (k.includes(":")) {
        if (/^xsi:(schemaLocation|noNamespaceSchemaLocation)$/.test(k)) continue;
        no(`<${e.name}> has the attribute ${k}`);
      }
      if (!Object.hasOwn(all, k)) no(`<${e.name}> has the attribute ${k}`);
      if (!all[k].test(v)) no(`"${v.slice(0, 60)}" cannot be the ${k} of <${e.name}>`);
    }
  };
  // The schema lets a value have more attributes, but none of the data types here has any, and engines refuse them. Inside
  // an obligation they change nothing that is decided here.
  if (e.name === "AttributeValue") return above === "AttributeAssignmentExpression" ? undefined : attributes({ DataType: uri }, { DataType: uri });
  // Delegation is refused by the importer with its own reason.
  if (e.name === "PolicyIssuer") return undefined;
  const s = SHAPE[e.name] ?? no(`<${e.name}> in a policy`);
  attributes(s.must, s.all);
  if (!TEXT.has(e.name) && e.children.some((c) => typeof c === "string" && c.trim())) no(`text inside <${e.name}>`);
  if (!s.model.test(kids(e).map((c) => `${c.name} `).join(""))) no(`the elements inside <${e.name}> are not the ones allowed, or not in their order`);
  for (const c of kids(e)) check(c, e.name);
  return undefined;
}

import { basename, dirname, join, relative, sep } from "node:path";
import { readFileSync } from "node:fs";
import { files } from "./conform-cedar.mjs";
import { Refuse } from "./formula.mjs";
import { importXacml, xacmlRequest } from "./xacml.mjs";
import { kids, parseXml } from "./xml.mjs";

const read = (f) => readFileSync(f, "utf8");
const why = (e) => (e instanceof Refuse ? e.reason : e.message);
// Tests come as three files: a policy, a request and the response the suite states. The names differ only in one word.
const PARTS = /^(.*?)(Policy|policy)(\.[A-Za-z0-9.]*)?$/;
export function xacmlTests(dir, options = {}) {
  const all = files(dir, (n) => /\.(xml|xacml|ignore)$/i.test(n));
  const byName = new Map(all.map((f) => [relative(dir, f).split(sep).join("/"), f]));
  const units = [];
  const refused = [];
  const used = new Set();
  for (const [name, f] of byName) {
    const m = PARTS.exec(basename(f));
    if (!m) continue;
    const folder = relative(dir, dirname(f)).split(sep).join("/");
    const under = (d, b) => (d ? `${d}/${b}` : b);
    const swap = (word, low) => m[1] + (m[2] === "Policy" ? word : low) + (m[3] ?? "");
    const near = (b, more) => [under(folder, b), ...more.map((d) => under(d, b))].map((x) => byName.get(x)).find(Boolean);
    const up = folder.replace(/(^|\/)policies$/i, "");
    const request = near(swap("Request", "request"), [folder.replace(/policies$/, "requests"), up]);
    const response = near(swap("Response", "response"), [folder.replace(/policies$/, "responses"), up]);
    const setup = byName.get(under(up, "pdp.xml"));
    const pdp = setup && basename(dirname(f)) === "policies" ? parseXml(read(setup)) : null;
    // Several policies in one folder: the engine's own set-up says which one is on top, and the others are there to be referred to.
    const beside = basename(dirname(f)) === "policies" ? all.filter((x) => dirname(x) === dirname(f) && x !== f && x.endsWith(".xml")) : [];
    const id = m[1] && folder ? `${folder}/${m[1]}` : folder || m[1];
    const limit = pdp && Object.keys(pdp.attrs).find((k) => /^max/.test(k));
    if (limit) {
      refused.push({ id, outcome: "refused", reason: `the test sets a limit of the engine itself (${limit})` });
      continue;
    }
    const chosen = pdp && kids(pdp).find((c) => /rootPolicyRef/i.test(c.name))?.text.trim();
    if (beside.length && chosen) {
      const top = parseXml(read(f));
      if ((top.attrs.PolicySetId ?? top.attrs.PolicyId) !== chosen) {
        refused.push({ id, outcome: "refused", reason: "the policy on top is in another file of the test" });
        continue;
      }
    }
    if (!request || !response) {
      if (m[1] !== "" && !/^[A-Z0-9]+$/.test(m[1])) continue;
      if (all.some((x) => (dirname(x) === dirname(f) || dirname(x) === join(dir, up)) && x.endsWith(".ignore"))) refused.push({ id, outcome: "refused", reason: "the suite itself leaves this test out" });
      else {
        // A policy alone is one that an engine must not accept.
        let reason = null;
        try {
          importXacml(read(f), { ...options, file: basename(f), refs: beside.map(read) });
        } catch (e) {
          if (!(e instanceof Refuse)) throw e;
          reason = e.reason;
        }
        refused.push(reason === null ? { id, outcome: "disagree", reason: "the suite says this policy is not valid, and it was imported" } : { id, outcome: "agree", reason: `not a valid policy, as the suite says: ${reason}` });
      }
      continue;
    }
    used.add(name);
    let answer;
    try {
      const results = kids(parseXml(read(response)), "Result");
      answer = results.length === 1 ? kids(results[0], "Decision")[0]?.text.trim() : `${results.length} answers`;
      if (!["Permit", "Deny", "NotApplicable", "Indeterminate"].includes(answer)) throw new Refuse("the suite expects several decisions for one request");
      const stem = m[1];
      const refs = all.filter((x) => dirname(x) === dirname(f) && basename(x).startsWith(stem) && /Policy(Set)?Id\d*\.xml$/.test(basename(x))).concat(beside).map(read);
      const imported = importXacml(read(f), { ...options, file: basename(f), refs });
      units.push({ ruleSet: imported.ruleSet, cases: [xacmlRequest(imported.map, read(request))], tests: [{ id, expect: { decision: answer === "Permit" ? "permit" : "deny", answer } }], constant: !imported.map.attributes.length, prepared: imported.map.attributes.some((a) => a.term.fn && !a.term.fn.endsWith("one-and-only")) });
    } catch (e) {
      if (!(e instanceof Refuse) && !(e instanceof Error)) throw e;
      if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError) throw e;
      refused.push({ id, outcome: "refused", reason: why(e), answer });
    }
  }
  return { units, refused };
}
// Permit, Deny, or neither: the reasons tell a Deny from NotApplicable and Indeterminate.
export const sameAnswer = (result, answer) => (answer === "Permit" ? result.decision === "permit" : answer === "Deny" ? result.decision === "deny" && result.reasons.length > 0 : result.decision === "deny" && !result.reasons.length) && result.status === "ok";

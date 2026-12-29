// Real policy files that come without expected answers. For each one: does it import, and if not, why. For each imported Cedar
// file, the original runs in Cedar itself on generated requests and the answers are compared with the five outputs.
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { cedarRequest, importCedar, split, toJson } from "./cedar.mjs";
import { cedar, readSchema } from "./cedar-schema.mjs";
import { ENGINES } from "../compile.mjs";
import { files } from "./conform-cedar.mjs";
import { runUnits, sameResult, show } from "./conform.mjs";
import { cedarCases, random } from "./generate-cedar.mjs";
import { Refuse } from "./formula.mjs";
import { importXacml } from "./xacml.mjs";
import { kids, parseXml } from "./xml.mjs";

const read = (f) => readFileSync(f, "utf8");
const native = (v) => (typeof v === "bigint" ? (Number.isSafeInteger(Number(v)) ? Number(v) : v) : Array.isArray(v) ? v.map(native) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, native(x)])) : v);

const small = (v) => (typeof v === "bigint" ? Number.isSafeInteger(Number(v)) : v && typeof v === "object" ? Object.values(v).every(small) : true);

// Cedar's own answer: {decision, reasons: ids of the policies that decided}, or {error}.
export function cedarAnswer(policies, schema, q, links = []) {
  const templates = Object.fromEntries(Object.entries(policies).filter(([, p]) => p.template).map(([k, p]) => [k, p.text]));
  // The JavaScript build of Cedar cannot take whole numbers past 2^53, so those requests cannot be compared.
  if (!small(q.context) || !small(q.entities)) return { error: "a whole number is past what Cedar's JavaScript build can take" };
  const r = cedar.isAuthorized({
    principal: q.principal, action: q.action, resource: q.resource, context: native(q.context), entities: native(q.entities),
    ...(schema === undefined ? {} : { schema: /^\s*\{/.test(schema) ? JSON.parse(schema) : schema, validateRequest: true }),
    policies: {
      staticPolicies: Object.fromEntries(Object.entries(policies).filter(([, p]) => !p.template).map(([k, p]) => [k, p.text])), templates,
      templateLinks: links.map((l) => ({ templateId: l.template, newId: l.id, values: l.args })),
    },
  });
  if (r.type !== "success") return { error: r.errors.map((e) => e.message).join("; ") };
  const from = new Map(links.map((l) => [l.id, l.template]));
  return { decision: r.response.decision === "allow" ? "permit" : "deny", reasons: [...new Set(r.response.diagnostics.reason.map((x) => from.get(x) ?? x))].sort() };
}
const schemaNear = (f) => {
  const d = dirname(f);
  const all = readdirSync(d).filter((n) => /\.cedarschema(\.json)?$/.test(n));
  const stem = basename(f, ".cedar");
  const hit = all.find((n) => n.startsWith(`${stem}.`)) ?? all.find((n) => /templates/.test(n) === /templates/.test(stem)) ?? (all.length === 1 ? all[0] : undefined);
  return hit && join(d, hit);
};

export function cedarUnits(file, id, { count = 200, seed = 1, schema: useSchema = true } = {}) {
  const text = read(file);
  const near = useSchema ? schemaNear(file) : undefined;
  const schemaText = near && read(near);
  const imported = importCedar(text, { schema: schemaText, file: basename(file) });
  const policies = {};
  const json = [];
  for (const [i, p] of split(text).entries()) {
    const j = toJson(p.text);
    policies[`policy${i}`] = { text: p.text, template: j.template };
    json.push(j.json);
  }
  const schema = schemaText === undefined ? null : readSchema(schemaText);
  const unit = { id, ruleSet: imported.ruleSet, cases: [], expect: [], skipped: 0, skips: new Set(), schema: Boolean(near), rules: json.length };
  const r = random(seed + 7);
  const templates = imported.ruleSet.rules.filter((x) => x.source.template);
  const slots = new Map(templates.map((t) => [t.source.policy, ["principal", "resource"].filter((v) => JSON.stringify(json[Number(t.source.policy.slice(6))][v]).includes('"slot"')).map((v) => `?${v}`)]));
  const byRule = new Map(templates.map((t) => [t.source.policy, t.id]));
  for (const q of cedarCases(json, imported.map, schema, { count, seed })) {
    const links = [];
    if (slots.size) {
      const all = [q.principal, q.resource, ...q.entities.map((e) => e.uid)];
      const near2 = [q.principal, q.resource, ...q.entities.filter((e) => [q.principal, q.resource].some((u) => JSON.stringify(u) === JSON.stringify(e.uid))).flatMap((e) => e.parents)];
      const n = Math.floor(r() * 4);
      for (let i = 0; i < n; i++) {
        const template = [...slots.keys()][Math.floor(r() * slots.size)];
        links.push({ id: `link${i}`, template, args: Object.fromEntries(slots.get(template).map((s) => [s, (r() < 0.7 ? near2 : all)[Math.floor(r() * (r() < 0.7 ? near2 : near2).length)]])) });
      }
    }
    const want = cedarAnswer(policies, schemaText, q, links);
    if (want.error) {
      unit.skipped++;
      unit.skips.add(want.error.slice(0, 160));
      continue;
    }
    unit.cases.push(cedarRequest(imported.map, { ...q, links: links.map((l) => ({ ...l, template: byRule.get(l.template) })) }));
    unit.expect.push(want);
  }
  const sources = new Map(imported.ruleSet.rules.map((x) => [x.id, x.source.policy]));
  unit.reasons = (list) => list.map((x) => sources.get(x)).sort();
  return unit;
}

export async function corpus(o) {
  const xacml = o.from === "xacml";
  const rows = [];
  const units = [];
  const list = files(o.suite, (n) => (xacml ? /\.(xml|xacml)$/.test(n) : n.endsWith(".cedar")));
  for (const f of list) {
    const id = relative(o.suite, f).split(sep).join("/");
    const refuse = (e) => rows.push({ id, outcome: "refused", rules: e.rules, reasons: (e.all ?? [{ refused: e.reason ?? e.message, where: "" }]).map((x) => ({ refused: x.refused, where: x.where })) });
    try {
      if (xacml) {
        let root;
        try {
          root = parseXml(read(f));
        } catch (e) {
          rows.push({ id, outcome: "not a policy", reasons: [{ refused: e.reason }] });
          continue;
        }
        if (root.name !== "Policy" && root.name !== "PolicySet") {
          rows.push({ id, outcome: "not a policy", reasons: [{ refused: `<${root.name}>` }] });
          continue;
        }
        const n = ((c) => c(c, root))((c, e) => kids(e).reduce((s, k) => s + (k.name === "Rule" ? 1 : /^Policy(Set)?$/.test(k.name) ? c(c, k) : 0), 0));
        try {
          const folder = dirname(f);
          const refs = readdirSync(folder).filter((x) => x.endsWith(".xml") && x !== basename(f)).map((x) => read(join(folder, x))).filter((t) => /<(\w+:)?Policy(Set)?\s/.test(t));
          const r = importXacml(read(f), { file: basename(f), obligations: o.obligations, refs: refs.filter((t) => { try { parseXml(t); return true; } catch { return false; } }) });
          units.push({ id, ruleSet: r.ruleSet, cases: [], expect: [], rules: n });
        } catch (e) {
          if (!(e instanceof Refuse)) throw e;
          refuse(Object.assign(e, { rules: n }));
        }
      } else {
        const n = split(read(f)).filter((p) => /\b(permit|forbid)\s*\(/.test(p.text)).length;
        if (!split(read(f)).length) {
          rows.push({ id, outcome: "not a policy", reasons: [{ refused: "the file holds no policy" }] });
          continue;
        }
        try {
          const near = schemaNear(f);
          if (near) units.push(cedarUnits(f, `${id} (with its schema)`, { count: Number(o.cases ?? 200) }));
          units.push({ ...cedarUnits(f, id, { schema: false, count: Number(o.cases ?? 200) }), again: Boolean(near) });
        } catch (e) {
          if (!(e instanceof Refuse)) throw e;
          refuse(Object.assign(e, { rules: n }));
        }
      }
    } catch (e) {
      throw Object.assign(e, { message: `${id}: ${e.message}` });
    }
  }
  const results = await runUnits(units, { workers: Number(o.workers ?? 2) });
  const totals = { documents: list.length, imported: 0, refused: 0, notPolicies: rows.filter((r) => r.outcome === "not a policy").length, rulesImported: 0, rulesRefused: 0, requests: 0, agree: 0, disagree: 0, unauthorisedPermits: 0, permits: 0, denials: 0, notCompared: 0, rulesSeenFiring: 0, refusedReasons: {} };
  for (const r of rows) {
    if (r.outcome !== "refused") continue;
    totals.refused++;
    totals.rulesRefused += r.rules ?? 0;
    for (const x of r.reasons) totals.refusedReasons[x.refused] = (totals.refusedReasons[x.refused] ?? 0) + 1;
  }
  const last = new Map();
  for (const [i, u] of units.entries()) {
    const res = results[i];
    const row = { id: u.id, outcome: "imported", rules: u.rules, requests: u.cases.length, agree: 0, disagree: 0, permits: 0, unauthorisedPermits: 0, notCompared: u.skipped ?? 0, firstDifferences: [] };
    const fired = new Set();
    if (res.error) Object.assign(row, { outcome: "refused", reasons: [{ refused: res.error }] });
    else
      for (const [j, want] of u.expect.entries()) {
        const got = res[j];
        const same = ENGINES.every((e) => !got.engines[e].error && sameResult(got.engines[e], got.reference)) && got.reference.status === "ok" && got.reference.decision === want.decision && JSON.stringify(u.reasons(got.reference.reasons)) === JSON.stringify(want.reasons);
        row[same ? "agree" : "disagree"]++;
        want.reasons.forEach((x) => fired.add(x));
        if (want.decision === "permit") row.permits++;
        else if (ENGINES.some((e) => got.engines[e].decision === "permit")) row.unauthorisedPermits++;
        if (!same && row.firstDifferences.length < 3) row.firstDifferences.push({ case: j, want, got: Object.fromEntries(ENGINES.map((e) => [e, show(got.engines[e])])), reference: got.reference });
      }
    row.rulesSeenFiring = fired.size;
    if (u.skips?.size) row.why = [...u.skips].slice(0, 3);
    if (!row.firstDifferences.length) delete row.firstDifferences;
    rows.push(row);
    if (row.outcome === "refused") {
      totals.refused++;
      continue;
    }
    totals.requests += row.requests;
    for (const k of ["agree", "disagree", "unauthorisedPermits", "permits", "notCompared"]) totals[k] += row[k];
    totals.denials += row.requests - row.permits;
    if (!u.schema) {
      totals.imported++;
      totals.rulesImported += u.rules;
      totals.rulesSeenFiring += Math.max(fired.size, last.get(u.id) ?? 0);
    } else last.set(u.id.replace(" (with its schema)", ""), fired.size);
  }
  // XACML has no engine here to compare with: fuzz-xacml.mjs does that with AuthzForce.
  if (xacml) for (const k of ["requests", "agree", "disagree", "permits", "denials", "rulesSeenFiring", "notCompared", "unauthorisedPermits"]) {
    delete totals[k];
    for (const r of rows) if (r.outcome === "imported") delete r[k];
  }
  await new Promise((r) => process.stdout.write([...rows, { totals }].map((x) => `${JSON.stringify(x)}\n`).join(""), r));
  return totals.disagree || totals.unauthorisedPermits ? 2 : 0;
}

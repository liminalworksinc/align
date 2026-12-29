// Reads approved classification guides and turns them into one rule set of the core language (SPEC.md), so the five
// engine outputs and the checks apply to them. It applies approved rows. It never makes or changes a classification.
import { compile } from "../compile.mjs";
import { goodString } from "../model.mjs";
import { NEVER, NONE, addYears, equal, isDate, join, levelOf } from "./marking.mjs";

export class GuideError extends Error {
  constructor(where, what) {
    super(`${where}: ${what}`);
    this.where = where;
  }
}
// Names that differ only in case, spacing, width or invisible characters are one name.
export const fold = (s) => s.normalize("NFKC").toLowerCase().normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ROW = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const ATTR = /^[a-z][a-z0-9_]{0,30}$/;
const SCOPES = { subject: "same", linked: "linked", store: "all" };
const texts = (l) => Array.isArray(l) && l.length > 0 && l.every((s) => goodString(s) && s);

function readLimits(o, where, bad) {
  const level = levelOf(o.level);
  if (level === null) bad(where, `level "${o.level ?? ""}" is not one of U, C, S, TS. Ranges are not allowed: give each case its own row`);
  const reason = o.reason ?? [];
  if (!Array.isArray(reason) || !reason.every((r) => /^1\.4\([a-h]\)$/.test(r))) bad(where, "reason must be a list such as 1.4(a)");
  for (const k of ["controls", "cui"]) if (o[k] !== undefined && !texts(o[k])) bad(where, `${k} must be a list of text`);
  const noforn = o.release === "NOFORN";
  if (o.release !== undefined && !noforn && !(texts(o.release) && o.release.includes("USA"))) bad(where, 'release must be "NOFORN" or a list of countries that includes USA');
  let d = null;
  if (level > 0) {
    if (!reason.length) bad(where, "a classified row needs a reason");
    d = o.declassify;
    if (!isObj(d)) bad(where, "a classified row needs a declassification instruction");
    for (const k of Object.keys(d)) if (!["years", "date", "exemption", "event"].includes(k)) bad(where, `unknown declassify field "${k}"`);
    if (d.event !== undefined) bad(where, "declassification by event cannot be expressed: events cannot be compared with dates to find the longest");
    const fifty = d.exemption === "50X1-HUM" || d.exemption === "50X2-WMD";
    if (d.exemption !== undefined && !fifty && !/^25X[1-9]$/.test(d.exemption)) bad(where, `unknown exemption "${d.exemption}"`);
    if (fifty ? d.years !== undefined || d.date !== undefined : (d.years === undefined) === (d.date === undefined)) bad(where, "declassify needs exactly one of years, date or a 50X exemption");
    const most = d.exemption ? 50 : 25;
    if (d.years !== undefined && !(Number.isInteger(d.years) && d.years >= 1 && d.years <= most)) bad(where, `years must be from 1 to ${most}`);
    if (d.date !== undefined && !isDate(d.date)) bad(where, "date must be YYYY-MM-DD");
  } else if (o.declassify !== undefined || reason.length) bad(where, "an unclassified row takes no reason or declassification instruction");
  const list = (l) => [...new Set(l ?? [])].sort();
  const release = noforn ? ["USA"] : o.release ? list(o.release) : level > 0 ? ["USA"] : null;
  return { level, reason, noforn, release, controls: list(o.controls), cui: list(o.cui), declassify: d };
}

function readGuide(g, bad) {
  const only = (o, keys, where) => {
    if (!isObj(o)) bad(where, "must be an object");
    for (const k of Object.keys(o)) if (!keys.includes(k)) bad(where, `unknown field "${k}"`);
  };
  only(g, ["format", "id", "title", "issued", "reviewed", "approved", "office", "queue", "note", "attributes", "elements", "compilation"], "guide");
  if (g.format !== "align-scg/1") bad("format", 'must be "align-scg/1"');
  if (typeof g.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(g.id)) bad("id", "must be a short name of up to 12 letters, digits, _ or -");
  if (!goodString(g.title) || !g.title) bad("title", "is missing");
  if (!isDate(g.issued) || (g.reviewed !== undefined && !isDate(g.reviewed))) bad("issued", "issued and reviewed must be YYYY-MM-DD");
  if (!isObj(g.approved) || !goodString(g.approved.by) || !g.approved.by || !goodString(g.approved.position) || !g.approved.position) bad("approved", "a guide needs the name and position of the authority that approved it");
  if (!goodString(g.queue) || !g.queue) bad("queue", "name the queue that unclear cases go to");
  const attributes = new Map();
  for (const [n, a] of Object.entries(g.attributes ?? {})) {
    only(a, ["type", "values"], `attribute ${n}`);
    if (!ATTR.test(n)) bad(`attribute ${n}`, "is not a valid name");
    if (!["string", "int", "bool"].includes(a.type)) bad(`attribute ${n}`, "type must be string, int or bool");
    if (a.values !== undefined && (a.type !== "string" || !texts(a.values))) bad(`attribute ${n}`, "values must be a list of text");
    attributes.set(n, { type: a.type, values: a.values && [...new Set(a.values.map(fold))].sort() });
  }
  const rows = new Map();
  if (!Array.isArray(g.elements) || !g.elements.length) bad("elements", "must be a list with at least one row");
  for (const e of g.elements) {
    const w = `element ${e?.id ?? "without an id"}`;
    only(e, ["id", "element", "also", "if", "level", "reason", "declassify", "controls", "release", "cui", "remarks"], w);
    if (!ROW.test(e.id) || rows.has(e.id)) bad(w, "id is not valid or is used twice");
    const names = [e.element, ...(e.also ?? [])];
    if (!texts(names) || names.some((n) => !fold(n))) bad(w, "element and also must be text");
    const when = e.if ?? [];
    if (!Array.isArray(when)) bad(w, "if must be a list of tests that must all hold");
    const tests = when.map((t) => {
      only(t, ["attr", "op", "value"], w);
      const a = attributes.get(t.attr);
      if (!a) bad(w, `attribute "${t.attr}" is not declared`);
      const v = (x) => {
        if (a.type === "string" ? !goodString(x) : a.type === "int" ? !Number.isSafeInteger(x) : typeof x !== "boolean") bad(w, `wrong type of value for ${t.attr}`);
        const f = a.type === "string" ? fold(x) : x;
        if (a.values && !a.values.includes(f)) bad(w, `"${x}" is not one of the values of ${t.attr}`);
        return f;
      };
      if (t.op === "in") {
        if (a.type !== "string" || !Array.isArray(t.value) || !t.value.length) bad(w, "in needs a text attribute and a list");
        return { ...t, value: t.value.map(v) };
      }
      if (!["eq", "ne"].includes(t.op) && !(["lt", "le", "gt", "ge"].includes(t.op) && a.type === "int")) bad(w, `cannot use "${t.op}" with ${t.attr}`);
      return { ...t, value: v(t.value) };
    });
    const id = `${g.id}:${e.id}`;
    rows.set(e.id, { id, guide: g.id, element: e.element, names: [...new Set(names.map(fold))], tests, limits: readLimits(e, w, bad) });
  }
  const rules = [];
  for (const c of g.compilation ?? []) {
    const w = `compilation ${c?.id ?? "without an id"}`;
    only(c, ["id", "all", "atLeast", "of", "scope", "level", "reason", "declassify", "controls", "release", "cui", "remarks"], w);
    if (!ROW.test(c.id) || rules.some((r) => r.id === `${g.id}:${c.id}`)) bad(w, "id is not valid or is used twice");
    const counted = c.atLeast !== undefined;
    const parts = counted ? c.of : c.all;
    if (!texts(parts) || (counted ? c.all !== undefined : c.of !== undefined)) bad(w, 'needs "all": [rows], or "atLeast": N with "of": [rows]');
    if (new Set(parts).size !== parts.length || (counted ? !Number.isInteger(c.atLeast) || c.atLeast < 2 : parts.length < 2)) bad(w, "needs at least two different parts");
    for (const p of parts) if (!rows.has(p)) bad(w, `row "${p}" is not in this guide`);
    if (!Object.hasOwn(SCOPES, c.scope ?? "subject")) bad(w, "scope must be subject, linked or store");
    const limits = readLimits(c, w, bad);
    const sum = parts.map((p) => rows.get(p).limits).reduce((a, b) => ({ level: Math.max(a.level, b.level) }));
    if (limits.level < sum.level) bad(w, "the combination has a lower level than one of its parts");
    if (limits.level === 0 && limits.release === null && !limits.controls.length && !limits.cui.length) bad(w, "the combination has no effect");
    rules.push({ id: `${g.id}:${c.id}`, guide: g.id, all: counted ? null : parts.map((p) => rows.get(p).id), of: counted ? parts.map((p) => rows.get(p).id) : null, atLeast: c.atLeast ?? null, scope: c.scope ?? "subject", limits });
  }
  return { id: g.id, title: g.title, issued: g.issued, reviewed: g.reviewed ?? g.issued, queue: g.queue, approved: g.approved, attributes, rows: [...rows.values()], rules };
}

// Handling categories a store must be approved for: dissemination controls, and CUI as one category.
export const handling = (l) => [...l.controls, ...(l.cui.length ? ["CUI"] : [])];
const attr = (n) => ({ attr: n });
const lits = (l) => ({ lits: l });
const not = (arg) => ({ op: "not", arg });
const and = (...args) => ({ op: "and", args });
// "The store is not good enough for this."
function tooLow(l) {
  const args = [];
  if (l.level > 0) args.push({ op: "lt", left: attr("resource.level"), right: { lit: l.level } });
  if (l.release) args.push(not({ op: "subset", left: attr("resource.audience"), right: lits(l.release) }));
  const h = handling(l);
  if (h.length) args.push(not({ op: "subset", left: lits(h), right: attr("resource.controls") }));
  return args.length ? { op: "or", args } : null;
}

export function toRuleSet(guides) {
  const attributes = {
    "resource.element": "string", "resource.level": "int", "resource.audience": "set", "resource.controls": "set",
    "context.rows": "set", "context.level": "int", "context.limited": "bool", "context.release": "set", "context.controls": "set",
    "context.same": "set", "context.linked": "set", "context.all": "set",
  };
  const rules = [];
  const F = { actions: ["mark"], resourceTypes: ["Fact"] };
  const W = { actions: ["write"], resourceTypes: ["Store"] };
  const C = { actions: ["combine"], resourceTypes: ["Record"] };
  const known = guides.flatMap((g) => g.rows.map((r) => r.id));
  rules.push({ id: "WRITE", effect: "permit", ...W, when: { op: "subset", left: attr("context.rows"), right: lits(known) } });
  // What the record already carries from its sources, which may be more than the rows of its own facts.
  rules.push({ id: "CARRY.level", effect: "forbid", ...W, when: { op: "lt", left: attr("resource.level"), right: attr("context.level") } });
  rules.push({ id: "CARRY.release", effect: "forbid", ...W, when: and({ op: "eq", left: attr("context.limited"), right: { lit: true } }, not({ op: "subset", left: attr("resource.audience"), right: attr("context.release") })) });
  rules.push({ id: "CARRY.controls", effect: "forbid", ...W, when: not({ op: "subset", left: attr("context.controls"), right: attr("resource.controls") }) });
  const seen = new Map();
  for (const g of guides) {
    for (const [n, a] of g.attributes) {
      const key = `resource.x_${n}`;
      if (seen.has(n) && JSON.stringify(seen.get(n)) !== JSON.stringify(a)) throw new GuideError(`attribute ${n}`, "two guides define it differently");
      if (!seen.has(n) && a.values) rules.push({ id: `VALUE.${n}`, effect: "forbid", ...F, when: and({ op: "has", attr: key }, not({ op: "in", left: attr(key), right: lits(a.values) })) });
      seen.set(n, a);
      attributes[key] = a.type;
    }
    for (const r of g.rows) {
      const source = { form: "guide", ref: r.id };
      const is = { op: "in", left: attr("resource.element"), right: lits(r.names) };
      const tests = r.tests.map((t) => (t.op === "in" ? { op: "in", left: attr(`resource.x_${t.attr}`), right: lits(t.value) } : { op: t.op, left: attr(`resource.x_${t.attr}`), right: { lit: t.value } }));
      rules.push({ id: `APPLY.${r.id}`, effect: "permit", ...F, when: and(is, ...tests), source });
      // "x and not x" is false for every known x, and unknown when something x needs is missing. Unknown makes a forbid fire.
      if (tests.length) rules.push({ id: `UNSURE.${r.id}`, effect: "forbid", ...F, when: and(is, ...tests, not(and(...tests))), source });
      const low = tooLow(r.limits);
      if (low) rules.push({ id: `ROW.${r.id}`, effect: "forbid", ...W, when: and({ op: "overlaps", left: attr("context.rows"), right: lits([r.id]) }, low), source });
    }
  }
  guides.flatMap((g) => g.rules).forEach((c, i) => {
    const where = c.all ? `context.${SCOPES[c.scope]}` : `context.count_${i}`;
    if (!c.all) attributes[where] = "int";
    const holds = c.all ? { op: "subset", left: lits(c.all), right: attr(where) } : { op: "ge", left: attr(where), right: { lit: c.atLeast } };
    const source = { form: "guide", ref: c.id };
    rules.push({ id: `MIX.${c.id}`, effect: "forbid", ...W, when: and(holds, tooLow(c.limits)), source });
    rules.push({ id: `SUM.${c.id}`, effect: "permit", ...C, when: holds, source });
  });
  return { format: "align-policy/1", name: guides.map((g) => g.id).join("+"), version: 1, schema: { actions: ["mark", "combine", "write"], resourceTypes: ["Fact", "Record", "Store"], attributes }, rules };
}

// Conflicts and overdue reviews a person should see. None of them stops the guide from loading.
function concerns(guides, asOf) {
  const out = [];
  const say = (guide, kind, reason) => out.push({ queue: guide.queue, kind, reason });
  const all = guides.flatMap((g) => g.rows.map((r) => ({ g, r })));
  for (const g of guides) if (asOf && addYears(g.reviewed, 5) < asOf) say(g, "guide-review", `guide ${g.id} was last reviewed on ${g.reviewed}, more than five years before ${asOf}`);
  const key = (l) => JSON.stringify(l);
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      const [a, b] = [all[i], all[j]];
      if (a.r.names.some((n) => b.r.names.includes(n)) && key(a.r.tests) === key(b.r.tests) && key(a.r.limits) !== key(b.r.limits)) say(a.g, "guide-conflict", `rows ${a.r.id} and ${b.r.id} mark "${a.r.element}" differently`);
    }
  const rules = guides.flatMap((g) => g.rules.map((c) => ({ g, c })));
  const parts = (c) => key([c.scope, c.atLeast, [...(c.all ?? c.of)].sort()]);
  for (let i = 0; i < rules.length; i++) for (let j = i + 1; j < rules.length; j++) if (parts(rules[i].c) === parts(rules[j].c) && key(rules[i].c.limits) !== key(rules[j].c.limits)) say(rules[i].g, "guide-conflict", `compilation rules ${rules[i].c.id} and ${rules[j].c.id} mark the same combination differently`);
  return out;
}

export async function loadGuides(inputs, { asOf } = {}) {
  const bad = (where, what) => {
    throw new GuideError(where, what);
  };
  const guides = (Array.isArray(inputs) ? inputs : [inputs]).map((g) => readGuide(g, bad));
  if (!guides.length || new Set(guides.map((g) => g.id)).size !== guides.length) bad("guides", "need at least one guide, each with its own id");
  const ruleSet = toRuleSet(guides);
  const { files } = compile(ruleSet);
  const policy = await import(`data:text/javascript;base64,${Buffer.from(files["policy.mjs"]).toString("base64")}`);
  return new Guides(guides, ruleSet, files, policy, concerns(guides, asOf));
}

class Guides {
  constructor(guides, ruleSet, files, policy, found) {
    this.guides = guides;
    this.ruleSet = ruleSet;
    this.files = files;
    this.policy = policy;
    this.concerns = found;
    this.rows = new Map(guides.flatMap((g) => g.rows.map((r) => [r.id, r])));
    this.rules = guides.flatMap((g) => g.rules).map((c, i) => ({ ...c, count: `count_${i}`, token: `#${c.id}` }));
    this.byRule = new Map(this.rules.map((c) => [c.id, c]));
    this.queue = guides[0].queue;
    this.counted = this.rules.filter((c) => c.of);
    // Row ids and counters that some rule of a scope reads. Everything else never needs looking up.
    this.reads = {};
    for (const s of Object.keys(SCOPES)) this.reads[s] = new Set(this.rules.filter((c) => c.scope === s).flatMap((c) => c.all ?? [c.token]));
  }
  // The marking a guide row or a compilation rule gives to something created on `date`.
  marking(limits, date) {
    const d = limits.declassify;
    const fifty = d && !d.years && !d.date;
    return {
      level: limits.level, release: limits.release, noforn: limits.noforn, controls: limits.controls, cui: limits.cui,
      declassify: d ? (fifty ? NEVER : (d.date ?? addYears(date, d.years))) : null, codes: d?.exemption ? [d.exemption] : [],
    };
  }
  // Which approved rows apply to one fact. Anything unclear comes back as a problem, never as a guess.
  mark(fact) {
    const resource = { element: fold(fact.element) };
    for (const [k, v] of Object.entries(fact.attrs ?? {})) resource[`x_${k}`] = typeof v === "string" ? fold(v) : v;
    const f = this.policy.fired({ action: "mark", resourceType: "Fact", resource });
    if (f.status !== "ok") return { rows: [], problems: [{ kind: "unclear-fact", reason: "a detail of the fact is not declared in the guide or has the wrong type" }] };
    const rows = f.permit.map((id) => id.slice(6));
    const problems = f.forbid.map((id) =>
      id.startsWith("UNSURE.") ? { kind: "unclear-fact", reason: `not enough detail to tell whether ${id.slice(7)} applies` } : { kind: "unclear-fact", reason: `the value of ${id.slice(6)} is not one the guide knows` });
    if (!rows.length && !problems.length) problems.push({ kind: "not-in-guide", reason: "no row of the guide covers this element" });
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++) {
        const [a, b] = [this.rows.get(rows[i]), this.rows.get(rows[j])];
        const peers = a.guide !== b.guide || JSON.stringify(a.tests) === JSON.stringify(b.tests);
        if (peers && JSON.stringify(a.limits) !== JSON.stringify(b.limits)) problems.push({ kind: "guide-conflict", reason: `${a.id} and ${b.id} both apply and mark it differently` });
      }
    return { rows, problems };
  }
  // The highest marking of a set of rows, for something created on `date`.
  sum(rows, date) {
    return rows.reduce((m, r) => join(m, this.marking(this.rows.get(r).limits, date)), NONE);
  }
  tokens(rows) {
    return this.counted.length ? [...rows, ...this.counted.filter((c) => c.of.some((r) => rows.includes(r))).map((c) => c.token)] : rows;
  }
  // tally: { subject, linked, store }, each a Map from row id or counter to a number.
  context(tally) {
    const pick = (scope) => {
      const out = [];
      for (const k of tally[scope].keys()) if (k[0] !== "#" && this.reads[scope].has(k)) out.push(k);
      return out;
    };
    const c = { same: pick("subject"), linked: pick("linked"), all: pick("store") };
    for (const r of this.counted) c[r.count] = tally[r.scope].get(r.token) ?? 0;
    return c;
  }
  combine(tally) {
    return this.policy.fired({ action: "combine", resourceType: "Record", context: this.context(tally) }).permit.map((id) => id.slice(4));
  }
  write(store, { rows, marking }, tally) {
    const context = { rows, level: marking.level, limited: marking.release !== null, controls: handling(marking), ...this.context(tally) };
    if (marking.release) context.release = marking.release;
    return { action: "write", resourceType: "Store", resource: { level: store.level, audience: store.audience, controls: store.controls }, context };
  }
}
export { equal };

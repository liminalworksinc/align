// polc scg check: runs a guide reader, a marking module and a gate, and compares everything they do with expect.mjs.
// It never looks at their text. A module that behaves the same passes, however it is written.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile } from "../compile.mjs";
import { load } from "../model.mjs";
import { reference } from "../reference.mjs";
import { Expected, Rules, canonical, empty, highest, levelNumber, realDate, sourceMarking, texts, tidy, yearsOn } from "./expect.mjs";
import { plainName } from "./audit.mjs";
import { nextOp, randomGuide, randomWorld } from "./worlds.mjs";
import { rng } from "./sim.mjs";

const SELF = fileURLToPath(import.meta.url);
const NAMES = { marking: "marking.mjs", guide: "guide.mjs", gate: "gate.mjs" };

// A folder with the three modules, the given ones in place of our own.
export function layOut(files, dir) {
  for (const [k, name] of Object.entries(NAMES)) {
    const text = readFileSync(files[k] ?? new URL(name, import.meta.url), "utf8");
    writeFileSync(join(dir, name), text.replace(/(from\s*|import\s*\(?\s*)(["'])(\.\.\/[^"']+)\2/g, (_, a, q, p) => `${a}${q}${new URL(p, import.meta.url).href}${q}`));
  }
}

const show = (x) => {
  const t = typeof x === "string" ? x : (JSON.stringify(x) ?? String(x));
  return t.length > 700 ? `${t.slice(0, 700)} ...` : t;
};
class Difference extends Error {}
function equal(got, want, what) {
  const [a, b] = [canonical(got ?? null), canonical(want ?? null)];
  if (a !== b) throw new Difference(`${what}: got ${show(got)}, expected ${show(want)}`);
}
const ordered = (m) => ({ ...m, release: m.release && [...m.release].sort() });
const worded = (s) => typeof s === "string" && s.trim() !== "" && !/\bundefined\b|\[object|NaN/.test(s);
const holds = (ok, what) => {
  if (!ok) throw new Difference(what);
};
const throws = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

// ---- marking.mjs ----
function markings(M, r) {
  const some = (l, n) => r.some(l, r.int(n + 1));
  const one = () => {
    const level = r.int(4);
    return { level, release: level === 0 && r.chance(0.6) ? null : r.pick([["USA"], ["GBR", "USA"], ["CAN", "GBR", "USA"], ["AUS", "USA"]]), noforn: r.chance(0.2), controls: some(["ORCON", "PROPIN", "X"], 3).sort(), cui: some(["CUI//SP-A", "CUI//SP-B"], 2).sort(), declassify: level ? r.pick(["2030-01-01", "2030-01-02", "2044-12-31", "9999-12-31"]) : null, codes: some(["25X1", "25X3", "50X1-HUM"], 2).sort() };
  };
  const all = Array.from({ length: 700 }, one);
  equal(M.NONE, empty(), "NONE");
  equal(M.NEVER, "9999-12-31", "NEVER");
  equal(M.LEVELS, ["U", "C", "S", "TS"], "LEVELS");
  all.forEach((a, i) => {
    const b = all[(i * 7 + 3) % all.length];
    const before = canonical([a, b]);
    // The lists come out in order, so a marking reads the same whichever way it was put together.
    equal(ordered(M.join(a, b)), ordered(highest([a, b])), `join ${show(a)} with ${show(b)}`);
    equal(tidy(M.join(a, M.NONE)), tidy(a), `join ${show(a)} with nothing`);
    equal(tidy(M.join(M.NONE, a)), tidy(a), `join nothing with ${show(a)}`);
    equal(canonical([a, b]), before, "join changes what it is given");
    equal(M.equal(a, b), canonical(tidy(a)) === canonical(tidy(b)), `equal ${show(a)} and ${show(b)}`);
    for (const change of [{ level: (a.level + 1) % 4 }, { release: a.release ? null : ["USA"] }, { noforn: !a.noforn }, { controls: [...a.controls, "Z"] }, { cui: [...a.cui, "Z"] }, { declassify: "2051-01-01" }, { codes: [...a.codes, "Z"] }]) equal(M.equal(a, { ...a, ...change }), false, `equal ${show(a)} with ${show(change)}`);
    equal(M.equal(a, structuredClone(a)), true, "equal to itself");
    const t = texts(a);
    equal([M.banner(a), M.portion(a), M.declassifyOn(a)], [t.banner, t.portion, t.declassifyOn], `texts of ${show(a)}`);
  });
  for (const x of ["U", "C", "S", "TS", "u", " ts ", "Secret", "top secret", "TOP  SECRET", "Unclassified", "CONFIDENTIAL", "", "U to S", "X", 2, null, "SS"]) equal(M.levelOf(x), levelNumber(x), `level "${x}"`);
  const dates = ["2024-02-29", "2023-02-29", "2100-02-29", "2000-02-29", "2024-02-30", "2024-04-31", "2024-13-01", "2024-00-10", "2024-01-00", "2024-1-1", "20240101", "2024-01-01T00:00:00Z", " 2024-01-01", "0001-01-01", "9999-12-31", "", null, undefined, 20240101, ["2024-01-01"], {}, "2024-12-31", "2024-01-32", "x024-01-01"];
  for (const d of dates) equal(M.isDate(d), realDate(d), `is ${show(d)} a date`);
  for (const d of ["2024-02-29", "2075-02-28", "2023-12-31", "2096-02-29", "2000-03-01", "1999-01-01", "0999-05-05"]) for (const y of [1, 4, 5, 10, 25, 50, 76]) equal(M.addYears(d, y), yearsOn(d, y), `${d} and ${y} years`);
  const parts = {
    level: [0, 1, 2, 3, 4, -1, 1.5, "S", null, undefined], noforn: [true, false, "yes", null], release: [null, [], ["USA"], ["USA", "GBR", "GBR"], ["GBR"], [""], "USA", [3], {}],
    controls: [["B", "A", "A"], [""], "A", [1], null], cui: [["Q", "P"], [""], "Q"], codes: [["25X2", "25X1"], [5], "25X1"], declassify: [null, "2040-01-01", "2040-02-30", "soon", 2040],
  };
  const cases = [null, undefined, 5, "S", [], {}, { level: 2 }, { color: 1 }];
  for (const [k, l] of Object.entries(parts)) for (const v of l) for (const base of [{}, { level: 0 }, { level: 2, declassify: "2040-01-01" }, { level: 1, declassify: "2040-01-01", release: ["GBR", "USA"], noforn: true }]) cases.push({ ...base, [k]: v });
  cases.push({ level: 0, noforn: true, release: ["USA", "GBR"] }, { level: 3, declassify: "2040-01-01", toString: 1 }, { level: 3, declassify: "2040-01-01", controls: ["B", "A"], cui: ["Z", "Y", "Z"], codes: ["2", "1", "2"] });
  for (const c of cases) {
    const got = M.readMarking(c);
    const want = sourceMarking(c);
    // Lists come back sorted and without repeats, so no reader has to tidy them again.
    equal(got, want, `reading the marking ${show(c)}`);
  }
}

// ---- guide.mjs: which guides are refused ----
const guideBase = () => ({
  format: "align-scg/1", id: "BASE", title: "Synthetic", issued: "2020-02-29", approved: { by: "A", position: "B" }, queue: "q",
  attributes: { zone: { type: "string", values: ["north", "south"] }, note: { type: "string" }, size: { type: "int" }, live: { type: "bool" } },
  elements: [
    { id: "a", element: "alpha", level: "U" }, { id: "b", element: "beta", level: "U" }, { id: "c", element: "gamma", level: "S", reason: ["1.4(a)"], declassify: { years: 25 } },
    { id: "d", element: "alpha", if: [{ attr: "size", op: "ge", value: 3 }], level: "C", reason: ["1.4(b)"], declassify: { date: "2030-01-01" } },
  ],
  compilation: [{ id: "m", all: ["a", "b"], level: "S", reason: ["1.4(a)"], declassify: { years: 10 } }, { id: "n", atLeast: 2, of: ["a"], scope: "store", level: "U", controls: ["X"] }],
});
const E = (o) => (g) => Object.assign(g.elements[2], o);
const C = (o) => (g) => Object.assign(g.compilation[0], o);
const T = (...t) => (g) => (g.elements[3].if = t);
const D = (d) => E({ declassify: d });
const REFUSED = {
  format: (g) => (g.format = "align-scg/2"), "unknown field": (g) => (g.extra = 1), "id with a space": (g) => (g.id = "A B"), "id of 13": (g) => (g.id = "ABCDEFGHIJKLM"), "id starting with a digit": (g) => (g.id = "1A"), "id not text": (g) => (g.id = 5), "no id": (g) => delete g.id,
  "no title": (g) => delete g.title, "empty title": (g) => (g.title = ""), "broken title": (g) => (g.title = "a\u0000"), "no issue date": (g) => delete g.issued, "wrong issue date": (g) => (g.issued = "2021-02-29"), "wrong review date": (g) => (g.reviewed = "soon"),
  "no approval": (g) => delete g.approved, "approval as text": (g) => (g.approved = "yes"), "no approver": (g) => delete g.approved.by, "empty approver": (g) => (g.approved.by = ""), "no position": (g) => delete g.approved.position, "empty position": (g) => (g.approved.position = ""), "no queue": (g) => delete g.queue, "empty queue": (g) => (g.queue = ""), "queue not text": (g) => (g.queue = 5), "broken queue": (g) => (g.queue = "q\ufffd"), "title not text": (g) => (g.title = 5), "approver not text": (g) => (g.approved.by = 5), "position not text": (g) => (g.approved.position = true), "broken approver": (g) => (g.approved.by = "\u0000"), "broken position": (g) => (g.approved.position = "\ud800"), "test is null": (g) => (g.elements[3].if = [null]), "rule is null": (g) => g.compilation.push(null), "attribute is null": (g) => (g.attributes.size = null),
  "attribute type": (g) => (g.attributes.size.type = "float"), "attribute set": (g) => (g.attributes.size.type = "set"), "attribute field": (g) => (g.attributes.size.max = 3), "attribute name": (g) => (g.attributes.Size = { type: "int" }), "values of an int": (g) => (g.attributes.size.values = ["a"]), "empty values": (g) => (g.attributes.zone.values = []), "values not text": (g) => (g.attributes.zone.values = [1]), "attribute as text": (g) => (g.attributes.size = "int"),
  "no elements": (g) => ((g.elements = []), delete g.compilation), "elements missing": (g) => (delete g.elements, delete g.compilation), "row field": E({ extra: 1 }), "row id twice": E({ id: "a" }), "row id": E({ id: "a b" }), "row id with a colon": E({ id: "a:b" }), "row id of 41": E({ id: "a".repeat(41) }), "no element name": (g) => delete g.elements[2].element, "empty element": E({ element: "" }), "invisible element": E({ element: " \u200b " }), "invisible synonym": E({ also: ["\u200b"] }), "synonym not text": E({ also: [4] }),
  "if not a list": E({ if: { attr: "size", op: "eq", value: 1 } }), "test field": T({ attr: "size", op: "eq", value: 1, x: 1 }), "test on nothing": T({ attr: "none", op: "eq", value: 1 }), "test type int": T({ attr: "size", op: "eq", value: "1" }), "test type part": T({ attr: "size", op: "eq", value: 1.5 }), "test type bool": T({ attr: "live", op: "eq", value: 1 }), "test type text": T({ attr: "note", op: "eq", value: 1 }), "test text broken": T({ attr: "note", op: "eq", value: "\ufffd" }), "test outside values": T({ attr: "zone", op: "eq", value: "west" }), "in outside values": T({ attr: "zone", op: "in", value: ["north", "west"] }), "in on int": T({ attr: "size", op: "in", value: [1] }), "in without list": T({ attr: "zone", op: "in", value: "north" }), "in empty": T({ attr: "zone", op: "in", value: [] }), "less on text": T({ attr: "note", op: "lt", value: "a" }), "less on bool": T({ attr: "live", op: "ge", value: true }), "unknown test": T({ attr: "size", op: "near", value: 1 }), "second test wrong": T({ attr: "size", op: "eq", value: 1 }, { attr: "size", op: "eq", value: "x" }),
  "level of an open row": (g) => (g.elements[0].level = "X"), "range on an open row": (g) => (g.elements[0].level = "U to C"), "open row without level": (g) => delete g.elements[0].level, "controls of an open row": (g) => (g.elements[0].controls = "X"), "cui of an open row": (g) => (g.elements[0].cui = []), "release of an open row": (g) => (g.elements[0].release = ["GBR"]),
  "level of an open rule": (g) => (g.compilation[1].level = "X"), "reason on an open rule": (g) => (g.compilation[1].reason = ["1.4(a)"]), "level range": E({ level: "U to S" }), "level missing": (g) => delete g.elements[2].level, "level number": E({ level: 2 }), "reason form": E({ reason: ["1.4(i)"] }), "reason text": E({ reason: "1.4(a)" }), "reason with more": E({ reason: ["1.4(a) and more"] }), "reason before": E({ reason: ["see 1.4(a)"] }), "one wrong reason": E({ reason: ["1.4(a)", "x"] }), "no reason": (g) => delete g.elements[2].reason, "empty reason": E({ reason: [] }), "controls text": E({ controls: "X" }), "controls empty": E({ controls: [] }), "controls with empty": E({ controls: [""] }), "cui text": E({ cui: "X" }), "cui empty": E({ cui: [] }), "release without USA": E({ release: ["GBR"] }), "release text": E({ release: "USA" }), "release empty": E({ release: [] }), "release not text": E({ release: ["USA", 1] }), "release null": E({ release: null }),
  "no declassify": (g) => delete g.elements[2].declassify, "declassify text": D("25"), "declassify field": D({ years: 5, note: 1 }), "declassify event": D({ event: "x" }), "declassify event and years": D({ years: 5, event: "x" }), "declassify empty": D({}), "declassify both": D({ years: 5, date: "2030-01-01" }), "26 years": D({ years: 26 }), "0 years": D({ years: 0 }), "half years": D({ years: 2.5 }), "years text": D({ years: "5" }), "exemption 0": D({ exemption: "25X0", years: 30 }), "exemption 10": D({ exemption: "25X10", years: 30 }), "exemption x": D({ exemption: "A25X1", years: 30 }), "exemption 51": D({ exemption: "25X1", years: 51 }), "exemption alone": D({ exemption: "25X1" }), "50X with years": D({ exemption: "50X1-HUM", years: 30 }), "50X with date": D({ exemption: "50X2-WMD", date: "2030-01-01" }), "50X3": D({ exemption: "50X3" }), "date wrong": D({ date: "2030-02-30" }), "date form": D({ date: "2030" }),
  "open with reason": (g) => (g.elements[0].reason = ["1.4(a)"]), "open with declassify": (g) => (g.elements[0].declassify = { years: 5 }), "elements not a list": (g) => ((g.elements = {}), delete g.compilation), "row is null": (g) => g.elements.push(null),
  "rule field": C({ x: 1 }), "rule id": C({ id: "m m" }), "rule id twice": C({ id: "n" }), "rule without parts": (g) => delete g.compilation[0].all, "rule with one part": C({ all: ["a"] }), "rule with the same part": C({ all: ["a", "a"] }), "rule with a repeat": C({ all: ["a", "b", "a"] }), "rule with an unknown part": C({ all: ["a", "z"] }), "rule with both": C({ of: ["a"] }), "rule with all and atLeast": C({ atLeast: 2 }), "rule atLeast with all": (g) => Object.assign(g.compilation[1], { all: ["a", "b"] }), "atLeast 1": (g) => (g.compilation[1].atLeast = 1), "atLeast half": (g) => (g.compilation[1].atLeast = 2.5), "atLeast text": (g) => (g.compilation[1].atLeast = "2"), "of twice": (g) => (g.compilation[1].of = ["a", "a"]), "of empty": (g) => (g.compilation[1].of = []), "of unknown": (g) => (g.compilation[1].of = ["z"]), "scope": C({ scope: "world" }), "scope inherited": C({ scope: "toString" }),
  "rule lower than a part": (g) => ((g.compilation[0].all = ["a", "c"]), (g.compilation[0].level = "C")), "rule lower than its last of": (g) => Object.assign(g.compilation[1], { of: ["c", "a"] }), "rule without effect": (g) => delete g.compilation[1].controls, "rule level": C({ level: "?" }), "rule reason": (g) => delete g.compilation[0].reason, "rule 26 years": C({ declassify: { years: 26 } }),
};
const ACCEPTED = {
  "as it is": () => {}, "id of 12": (g) => (g.id = "ABCDEFGHIJK-"), "short id": (g) => (g.id = "a_"), "row id of 40": E({ id: "a".repeat(40) }), "1 year": D({ years: 1 }), "25 years": D({ years: 25 }), "exemption 50": D({ exemption: "25X9", years: 50 }), "exemption 26": D({ exemption: "25X1", years: 26 }), "exemption date": D({ exemption: "25X1", date: "2060-01-01" }), "50X1": D({ exemption: "50X1-HUM" }), "50X2": D({ exemption: "50X2-WMD" }), "all reasons": E({ reason: ["1.4(a)", "1.4(h)"] }), reviewed: (g) => (g.reviewed = "2024-02-29"), "no attributes": (g) => (delete g.attributes, g.elements.pop()), "no rules": (g) => delete g.compilation,
  "rule at the level of a part": (g) => (g.compilation[0].all = ["a", "c"]), "rule with only NOFORN": (g) => Object.assign(g.compilation[1], { controls: undefined, release: "NOFORN" }), "rule with only CUI": (g) => (delete g.compilation[1].controls, (g.compilation[1].cui = ["CUI"])), "rule at top": C({ level: "TS" }), remarks: E({ remarks: "x" }), "rule remarks": C({ remarks: "x" }), office: (g) => Object.assign(g, { office: "o", note: "n" }), "value in other spelling": T({ attr: "zone", op: "in", value: [" NORTH", "South"] }), "atLeast 3": (g) => (g.compilation[1].atLeast = 3), "the same id for a row and a rule": C({ id: "a" }),
};
async function refusals(G) {
  const attempt = async (list) => {
    try {
      return { ok: await G.loadGuides(list) };
    } catch (e) {
      return { error: e };
    }
  };
  for (const [name, edit] of Object.entries(REFUSED)) for (const at of [0, 1]) {
    const g = guideBase();
    edit(g);
    const { ok, error } = await attempt(at ? [{ ...guideBase(), id: "FIRST" }, g] : g);
    holds(!ok, `a guide with a wrong part was accepted: ${name}`);
    holds((worded(error.message) && worded(error.where) && error.message.includes(error.where)), `a refusal does not say where: ${name}`);
    holds(error instanceof G.GuideError, `a wrong guide did not end in a refusal: ${name}: ${error}`);
  }
  for (const [name, edit] of Object.entries(ACCEPTED)) {
    const g = guideBase();
    edit(g);
    const { error } = await attempt(JSON.parse(JSON.stringify(g)));
    holds(!error, `a good guide was refused: ${name}: ${error?.message}`);
  }
  holds((await attempt([])).error instanceof G.GuideError, "no guide at all was not refused");
  holds((await attempt([guideBase(), guideBase()])).error instanceof G.GuideError, "two guides with one id were not refused");
  const other = { ...guideBase(), id: "OTHER", attributes: { ...guideBase().attributes, size: { type: "int" }, zone: { type: "string", values: ["north"] } } };
  holds((await attempt([guideBase(), other])).error, "two guides that define an attribute differently were accepted");
  holds(!(await attempt([guideBase(), { ...guideBase(), id: "OTHER" }])).error, "two guides that agree on their attributes were refused");
}

// ---- guide.mjs: what a guide means ----
const reasonKind = /^(unclear-record|no-provenance|unclear-fact|unclear-marking|release-conflict|not-in-guide|guide-conflict|lost-fact|id-reused)(: |$)/;
function sameConcerns(G, guides, rules, asOf) {
  const want = rules.concerns(asOf);
  equal(guides.concerns.map((c) => [c.queue, c.kind]).sort(), want.map((c) => c.slice(0, 2)).sort(), `concerns about the guides as of ${asOf}`);
  for (const [queue, kind, ...ids] of want) holds(guides.concerns.some((c) => c.queue === queue && c.kind === kind && ids.every((i) => c.reason.includes(i))), `no concern names ${ids.join(" and ")}`);
}
async function meanings(G, r) {
  for (const s of ["A", " a  B ", "\uFF21\uFF22", "x\u200by", "\u00adq", "\u00C5", "A\u030A", "\u1E9E", "\u0130", "a\u00a0\u2003b", "\t\n", "", "\ufb01", "\u2126", "ab\u200e", "\u212b"]) equal(G.fold(s), plainName(s), `folding ${show(s)}`);
  for (let c = 1; c < 0x20000; c++) if (c < 0xd800 || c > 0xdfff) {
    const s = `a${String.fromCodePoint(c)}B`;
    if (G.fold(s) !== plainName(s)) equal(G.fold(s), plainName(s), `folding a name with character ${c.toString(16)}`);
  }
  for (let k = 0; k < 24; k++) {
    const list = [randomGuide(r, "ONE")];
    if (k % 3 === 0) list.push(randomGuide(r, "TWO", { shared: list[0].elements.map((e) => e.element) }));
    const copy = canonical(list);
    const rules = new Rules(list);
    const guides = await G.loadGuides(list);
    equal(canonical(list), copy, "loading changes the guide it is given");
    equal(guides.concerns.filter((c) => c.kind === "guide-review").length, 0, "a review was called late without a date to compare with");
    const last = list[0].reviewed ?? list[0].issued;
    for (const asOf of [yearsOn(last, 5), `${Number(last.slice(0, 4)) + 5}-12-31`, "2019-01-01"]) sameConcerns(G, await G.loadGuides(list, { asOf }), rules, asOf);
    // The printed outputs come from the same rule set, and that rule set answers as the guide says.
    equal(guides.files, compile(guides.ruleSet).files, "the engine outputs do not belong to the rule set");
    const ref = reference(load(guides.ruleSet));
    const ask = (q, want) => {
      equal(ref.fired(q), { ...want, status: "ok" }, `the rule set on ${show(q)}`);
      equal(guides.policy.fired(q), { ...want, status: "ok" }, `the loaded policy on ${show(q)}`);
    };
    equal([guides.ruleSet.name, guides.ruleSet.version, guides.ruleSet.format], [list.map((g) => g.id).join("+"), 1, "align-policy/1"], "head of the rule set");
    for (const x of guides.ruleSet.rules) {
      const about = x.id.slice(x.id.indexOf(".") + 1);
      if (about.includes(":")) equal([x.source?.form, x.source?.ref], ["guide", about], `where rule ${x.id} comes from`);
    }
    const attrs = { zone: ["north", " SOUTH", "east", "west", 5, undefined], note: ["red", "BLUE", "other", 1, undefined], size: [4, 5, 6, 7, 8, "5", undefined], live: [true, false, 0, undefined] };
    const names = [...new Set(rules.rows.flatMap((x) => x.names))];
    for (let i = 0; i < 500; i++) {
      const fact = { subject: "s", element: r.chance(0.03) ? "not there" : r.pick(names), attrs: {} };
      for (const [n, l] of Object.entries(attrs)) {
        const v = r.chance(0.8) ? r.pick(l.slice(0, 3)) : r.pick(l);
        if (v !== undefined) fact.attrs[n] = v;
      }
      if (r.chance(0.01)) fact.attrs.other = 1;
      if (i === 0) delete fact.attrs;
      const got = guides.mark(fact);
      const want = rules.fact(fact);
      equal([...got.rows].sort(), want.rows, `rows for ${show(fact)}`);
      holds(got.problems.every((p) => worded(p.reason)), `a problem without words for ${show(fact)}`);
      equal(got.problems.map((p) => p.kind).sort(), [...want.problems].sort(), `problems for ${show(fact)}`);
      for (const id of [...want.unsure, ...want.values]) holds(got.problems.some((p) => p.reason.includes(id)), `nothing says that ${id} is unclear for ${show(fact)}`);
      for (const date of ["2024-02-29", "2026-07-01"]) equal(tidy(guides.sum(got.rows, date)), tidy(rules.sum(want.rows, date)), `marking of ${show(want.rows)} on ${date}`);
    }
    // The write rules with anything missing: missing information never opens a store.
    const countries = ["USA", "GBR", "CAN", "AUS"];
    for (let i = 0; i < 600; i++) {
      const rows = r.some(rules.rows, r.int(4)).map((x) => x.id);
      const near = (scope) => {
        const m = r.pick([...rules.mixes.filter((c) => c.scope === scope), null]);
        return [...new Set([...(m && r.chance(0.8) ? (r.chance(0.75) ? m.parts : m.parts.slice(1)) : []), ...r.some(rules.rows, r.int(2)).map((x) => x.id)])];
      };
      const q = { action: "write", resourceType: "Store", resource: { level: r.int(4), audience: r.some(countries, 1 + r.int(3)), controls: r.some(["CUI", "ORCON", "PROPIN"], r.int(4)) }, context: { rows: r.chance(0.03) ? [...rows, "ONE:none"] : rows, level: r.int(4), limited: r.chance(0.6), release: r.some(countries, r.int(5)), controls: r.some(["CUI", "ORCON"], r.int(2)), same: near("subject"), linked: near("linked"), all: near("store") } };
      rules.mixes.forEach((m, j) => m.atLeast && (q.context[`count_${j}`] = r.pick([0, m.atLeast - 1, m.atLeast, m.atLeast + 1])));
      if (r.chance(0.4)) {
        const part = r.chance(0.3) ? q.resource : q.context;
        delete part[r.pick(Object.keys(part))];
      }
      if (r.chance(0.5)) q.resource.level = 3;
      ask(q, rules.write(q));
    }
  }
}

// ---- gate.mjs ----
const STORE = [{ name: "A", level: 0 }, { name: "B", level: 3 }];
const WRONG_STORES = {
  "name with a space": [{ name: "A B", level: 0 }], "name of 32": [{ name: "A".repeat(32), level: 0 }], "name starting with a digit": [{ name: "1", level: 0 }], "no name": [{ level: 0 }], "a name that is not text": [{ name: true, level: 0 }], "a list as name": [{ name: ["A"], level: 0 }], "name twice": [{ name: "A", level: 0 }, { name: "A", level: 1 }], "name twice in another case": [{ name: "A", level: 0 }, { name: "a", level: 1 }],
  "level 4": [{ name: "A", level: 4 }], "level -1": [{ name: "A", level: -1 }], "level text": [{ name: "A", level: "0" }], "level half": [{ name: "A", level: 1.5 }], "no level": [{ name: "A" }], "no audience": [{ name: "A", level: 0, audience: [] }], "unknown alternate": [{ name: "A", level: 0, alternates: ["Z"] }], "not an object": [null],
  "11 stores": Array.from({ length: 11 }, (_, i) => ({ name: `S${i}`, level: 0 })),
};
const strings = (reasons) => {
  const out = new Set();
  for (const r of reasons) {
    if (/^moved: /.test(r)) continue;
    const kind = reasonKind.exec(r);
    if (kind) out.add(kind[1]);
    else for (const x of r.replace(/^(separation: |deleted by )/, "").split(", ")) if (x) out.add(x);
  }
  return [...out].sort();
};
const plainResult = (x) => {
  if (Array.isArray(x)) return x.map(plainResult);
  if (x === null || typeof x !== "object") return x ?? null;
  const o = { ...x };
  if (o.reasons) o.reasons = strings(o.reasons);
  if (o.result) o.result = plainResult(o.result);
  return o;
};

// Everything a gate holds, beside everything it should hold.
function sameState(gate, model) {
  const listed = new Set();
  model.stores.forEach((s, i) => {
    const want = model.inStore(s.name);
    const got = new Map([...gate.rows(`SELECT id, body FROM s${i}.record`)].map((x) => [x.id, JSON.parse(x.body)]));
    equal([...got.keys()].sort(), want.map((x) => x.id).sort(), `records in ${s.name}`);
    const table = new Map();
    for (const w of want) {
      listed.add(w.id);
      sameRecord(got.get(w.id), w, model);
      for (const f of w.facts) for (const t of model.rules.tokens(f.rows)) table.set(canonical([f.subject, t, w.id]), (table.get(canonical([f.subject, t, w.id])) ?? 0) + 1);
    }
    equal([...gate.rows(`SELECT subject, row, rec, n FROM s${i}.fact`)].map((f) => [canonical([f.subject, f.row, f.rec]), f.n]).sort(), [...table].sort(), `lookup table of ${s.name}`);
  });
  for (const w of model.s.recs.values()) {
    const got = gate.find(w.id);
    holds(got, `${w.id} is not known any more`);
    equal([got.state, got.store, got.version, got.outcome], [w.state, w.store ?? null, w.version, w.outcome], `state of ${w.id}`);
    if (w.outcome === "deleted") holds(got.reasons.some((x) => x.includes(w.reasons[0])), `${w.id} does not say who deleted it`);
    else if (w.outcome !== "rejected") equal(strings(got.reasons), strings(w.reasons), `reasons of ${w.id}`);
    equal(Boolean(got.record), listed.has(w.id), `does ${w.id} have a text`);
  }
  equal(gate.find("nobody"), null, "a record nobody sent");
  equal([...gate.rows("SELECT kind, a, b, by_ FROM link")].map((l) => [l.kind, l.a, l.b, l.by_]).sort(), model.s.links.map((l) => [l.kind, l.a, l.b, l.by]).sort(), "links");
  sameQueue(gate, model);
  const n = gate.counts();
  equal([n.links, n.open], [model.s.links.length, model.s.tickets.filter((t) => !t.done).length], "counts of links and open items");
  equal(n.records, Object.fromEntries(model.stores.map((s) => [s.name, model.inStore(s.name).length])), "counts of records");
  equal(n.facts, Object.fromEntries(model.stores.map((s, i) => [s.name, [...gate.rows(`SELECT rec FROM s${i}.fact`)].length])), "counts of facts");
}
function sameRecord(got, w, model) {
  const { rows, marking, facts, sources, parents, date, op, id, guides } = got;
  equal(ordered(marking), ordered(w.marking), `marking of ${w.id}`);
  equal(rows.map((x) => [...x].sort()), w.facts.map((f) => [...f.rows].sort()), `rows of ${w.id}`);
  equal(facts, JSON.parse(JSON.stringify(w.raw)), `facts of ${w.id}`);
  equal(sources.map(canonical).sort(), w.sources.map(canonical).sort(), `sources of ${w.id}`);
  equal([...parents].sort(), [...w.parents].sort(), `parents of ${w.id}`);
  equal([id, date, op], [w.id, w.date, w.op], `head of ${w.id}`);
  equal(guides, model.rules.guides.map((g) => g.id), `guides of ${w.id}`);
}
function sameQueue(gate, model) {
  const got = gate.queue({ open: false, limit: 100000 });
  const want = model.s.tickets;
  equal(got.map((t) => [t.ticket, t.queue, t.kind, t.record, Boolean(t.held), t.done, t.by]), want.map((t) => [t.ticket, t.queue, t.kind, t.record, Boolean(t.body), t.done, t.by]), "the queue");
  equal(gate.queue().map((t) => t.ticket), want.filter((t) => !t.done).slice(0, 100).map((t) => t.ticket), "the open part of the queue");
  equal(gate.queue({ limit: 2 }).length, Math.min(2, want.filter((t) => !t.done).length), "a queue of at most two");
  want.forEach((t, i) => {
    holds(got[i].reasons.length && got[i].reasons.every(worded), `ticket ${t.ticket} has a reason without words: ${show(got[i].reasons)}`);
    if (t.kind === "late-link") {
      const text = got[i].reasons.join("\n");
      const named = model.stores.flatMap((s) => model.rules.mixes.map((c) => `${s.name}: ${c.id}`)).filter((x) => text.split("\n").includes(x)).sort();
      equal(named, [...t.reasons].sort(), "what a late link brought together");
    } else if (!t.body && t.record === null) for (const x of t.reasons) holds(got[i].reasons.join(" ").includes(x), `ticket ${t.ticket} does not name ${x}`);
    else equal(strings(got[i].reasons), strings(t.reasons), `reasons of ticket ${t.ticket}`);
    for (const n of t.wrong ?? []) holds(got[i].reasons.some((x) => new RegExp(`(^|\\D)${n}(\\D|$)`).test(x)), `ticket ${t.ticket} does not say that fact ${n} is the unclear one`);
    const item = gate.item(t.ticket);
    equal([item.ticket, item.kind, item.record, item.done, item.by], [t.ticket, t.kind, t.record, t.done, t.by], `ticket ${t.ticket}`);
    if (!t.body) return equal(item.body, null, `text of ticket ${t.ticket}`);
    if (t.body.op === "parked") {
      equal([item.body.op, item.body.store], ["parked", t.body.store], `text of ticket ${t.ticket}`);
      sameRecord(item.body.record, { ...t.body.record }, model);
    } else equal(item.body, JSON.parse(JSON.stringify(t.body)), `text of ticket ${t.ticket}`);
  });
  equal(gate.item(want.length + 1) ?? null, null, "a ticket that does not exist");
}

const call = (gate, [op, ...args]) => {
  try {
    return { value: gate[op](...structuredClone(args)) };
  } catch (e) {
    return { threw: true, message: e?.message };
  }
};
// One operation on both sides.
function step(gate, model, op) {
  const got = call(gate, op);
  let odd = null;
  const want = op[0] === "link" ? model.run("link", structuredClone(op[1]), got.value?.moved ?? [], (x) => (odd ??= x)) : model.run(...structuredClone(op));
  (model.log ??= []).push(op);
  if (odd) throw new Difference(`${odd} after ${show(op)}`);
  if (Boolean(got.threw) !== Boolean(want.threw)) throw new Difference(`${show(op)}: ${got.threw ? `stopped with "${got.message}"` : `answered ${show(got.value)}`}, expected ${want.threw ? "a refusal" : show(want.value)}`);
  if (!want.threw) equal(plainResult(got.value), plainResult(JSON.parse(JSON.stringify(want.value))), `the answer to ${show(op)}`);
  return want;
}

async function histories(G, seed, from, count, length) {
  const seen = { operations: 0, routed: 0, referred: 0, moved: 0, released: 0, refused: 0 };
  for (let k = from; k < count; k++) {
    const world = randomWorld(seed * 1000 + k);
    const r = rng(seed * 7919 + k);
    const guides = await G.loadGuides(world.guides, { asOf: world.asOf });
    const gate = new G.Gate({ guides, stores: world.stores, remember: world.remember });
    const model = new Expected(world);
    try {
      sameState(gate, model);
      for (let n = 0; n < length; n++) {
        const op = nextOp(r, model, n, { subjects: 2 + (k % 6) });
        const want = step(gate, model, op);
        seen.operations++;
        const all = [want.value].flat();
        for (const x of all) if (x?.outcome in seen) seen[x.outcome]++;
        seen.moved += want.value?.moved?.length ?? 0;
        if (want.threw) seen.refused++;
        sameState(gate, model);
      }
    } catch (e) {
      e.message = `world ${seed * 1000 + k}, step ${model.log?.length ?? 0}: ${e.message}`;
      throw e;
    } finally {
      gate.close();
    }
  }
  return seen;
}

// Cases that chance seldom brings together. Each line is one history over the base guide: alpha with beta is one rule
// (subject), two alphas in a store is another.
const W = (id, subject, elements, store, more) => ["write", { id, store, date: "2026-01-01", facts: elements.map((element) => ({ subject, element, attrs: { size: 1 } })), sources: [{ ref: `ref ${id}` }], ...more }];
const U = (...a) => ["update", W(...a)[1]];
const DIRECTED = {
  "a count remembers the most a record ever had": [W("1", "s", ["alpha", "alpha"], "C"), U("1", "s", ["alpha"], "C"), U("1", "s", ["gamma"], "D"), W("2", "s", ["alpha"], "C"), W("3", "t", ["alpha"], "C")],
  "a name in place of a list": [W("x", "s", ["beta"], "A"), ["derive", { op: "merge", from: "x", id: "y", store: "B", date: "2026-01-01" }], ["derive", { op: "transform", from: "x", id: "y", store: "B", date: "2026-01-01" }], ["derive", { op: "split", from: ["x"], date: "2026-01-01", parts: { length: 1 } }]],
  "parts with a wrong position": [W("1", "s", ["alpha", "gamma"], "D"), ...[-1, 2, 0.5, "1", null].map((x) => ["derive", { op: "split", from: ["1"], date: "2026-01-01", retire: true, parts: [{ id: `2 ${x}`, store: "D", facts: [0, x] }] }])],
  "a part that names no facts": [W("1", "s", ["alpha", "gamma"], "D"), ["derive", { op: "split", from: ["1"], date: "2026-01-01", parts: [{ id: "2", store: "D", facts: [0, 1] }, { id: "3", store: "D" }] }]],
  "a waiting update sent again without changes": [W("1", "s", ["alpha"], "A"), W("2", "s", ["alpha"], "D"), U("2", "s", ["beta"], "A", { store: "A" }), ["remove", "1", {}], ["resolve", 1, { by: "p", action: "release" }], ["resolve", 2, { by: "p", action: "release", correct: { store: "D" } }]],
};
async function directed(G) {
  const g = guideBase();
  g.compilation[1].atLeast = 3;
  const world = { guides: [g], stores: [{ name: "A", level: 0, controls: ["X"] }, { name: "B", level: 3, controls: ["X"] }, { name: "C", level: 0 }, { name: "D", level: 2 }] };
  for (const remember of [true, false]) for (const [name, ops] of Object.entries(DIRECTED)) {
    const gate = new G.Gate({ guides: await G.loadGuides(world.guides), stores: world.stores, remember });
    const model = new Expected({ ...world, remember });
    try {
      for (const op of ops) step(gate, model, op), sameState(gate, model);
    } catch (e) {
      e.message = `${name}: ${e.message}`;
      throw e;
    } finally {
      gate.close();
    }
  }
}

// Larger amounts than the histories reach: long chains of links, many records and facts, long texts.
async function sizes(G) {
  const g = guideBase();
  g.compilation = [{ ...g.compilation[0], scope: "linked" }, { ...g.compilation[0], id: "q", scope: "subject" }, { ...g.compilation[0], id: "o", all: undefined, atLeast: 250, of: ["a"], scope: "subject" }];
  const world = JSON.parse(JSON.stringify({ guides: [g], stores: [{ name: "A", level: 0, alternates: ["B"] }, { name: "B", level: 0 }, { name: "C", level: 2 }] }));
  const run = async (ops) => {
    const gate = new G.Gate({ guides: await G.loadGuides(world.guides), stores: world.stores });
    const model = new Expected(world);
    for (const op of ops) step(gate, model, op);
    sameState(gate, model);
    gate.close();
  };
  const N = 260;
  const chain = (kind) => Array.from({ length: N }, (_, i) => ["link", { a: `n${i}`, b: `n${i + 1}`, kind }]);
  for (const kind of ["alias", "related"]) {
    await run([...chain(kind), W("1", "n0", ["alpha"], "A"), W("2", `n${N}`, ["beta"], "A"), W("3", `n${N / 2}`, ["beta"], "B")]);
    await run([...chain(kind).filter((_, i) => i !== N / 2), W("1", "n0", ["alpha"], "A"), W("2", `n${N}`, ["beta"], "A"), chain(kind)[N / 2]]);
  }
  const many = Array.from({ length: 255 }, (_, i) => W(`m${i}`, "s", ["alpha"], "A"));
  await run([...many, W("last", "s", ["beta"], "A")]);
  await run([W("big", "s", Array(130).fill("alpha"), "A"), W("two", "s", Array(119).fill("alpha"), "A"), ["derive", { op: "merge", id: "all", from: ["big", "two"], store: "C", date: "2026-01-01" }], W("one", "s", ["alpha"], "A"), W("more", "s", ["alpha"], "A"), W("beta", "s", [...Array(40).fill("alpha"), "beta"], "C")]);
  const parts = Array.from({ length: 120 }, (_, i) => W(`p${i}`, `t${i}`, ["alpha"], "C", { sources: [{ ref: "x".repeat(i * 50) + i, ...(i === 119 ? { marking: { level: 2, declassify: "2060-01-01", codes: ["25X1"] } } : {}) }] }));
  await run([...parts, ["derive", { op: "merge", id: "all", from: parts.map((p) => p[1].id), store: "C", date: "2026-01-01" }], ["derive", { op: "split", from: ["all"], date: "2026-01-01", retire: true, parts: Array.from({ length: 120 }, (_, i) => ({ id: `s${i}`, store: "C", facts: [i] })) }]]);
  // More than a hundred things in the queue.
  await run([...Array.from({ length: 130 }, (_, i) => W(`h${i}`, "s", ["zeta"], "A")), ["resolve", 129, { by: "p", action: "reject" }], ["resolve", 130, { by: "p", action: "release", correct: { facts: [{ subject: "s", element: "beta" }] } }]]);
}

// Settings, restarts, locking and half-finished work, on real files.
async function files(G, seed, dir) {
  const world = { guides: [guideBase()], stores: [{ name: "A", level: 0, controls: ["X"], alternates: ["C"] }, { name: "B", level: 3, controls: ["X"] }, { name: "C", level: 0, controls: ["X"] }], remember: true, asOf: "2026-01-01" };
  const guides = await G.loadGuides(world.guides, { asOf: world.asOf });
  for (const [name, stores] of Object.entries(WRONG_STORES)) holds(throws(() => new G.Gate({ guides, stores }).close()), `wrong stores were accepted: ${name}`);
  new G.Gate({ guides, stores: Array.from({ length: 10 }, (_, i) => ({ name: `S${"x".repeat(i * 3)}${i}`, level: i % 4 })) }).close();
  for (const sync of ["OFF", "off", "", 0, "0"]) holds(throws(() => new G.Gate({ guides, stores: STORE, sync }).close()), `sync ${show(sync)} was accepted`);

  const rec = (id, subject, element, store = "A") => ({ id, store, date: "2026-01-01", facts: [{ subject, element, attrs: { size: 1 } }], sources: [{ ref: `ref ${id}` }] });
  const at = (n) => join(dir, n);
  const open = (n, more = {}) => new G.Gate({ dir: at(n), guides, stores: world.stores, timeout: 50, ...more });
  // Safe files: a journal that commits every store together, and writes that reach the disk.
  for (const [sync, least] of [["NORMAL", 1], ["FULL", 2], ["EXTRA", 3], [undefined, 2]]) {
    const g = open(`sync-${sync}`, sync ? { sync } : {});
    for (const n of ["main", "s0", "s1", "s2"]) {
      const mode = [...g.rows(`SELECT journal_mode AS m FROM pragma_journal_mode WHERE schema='${n}'`)][0].m;
      const level = [...g.rows(`SELECT synchronous AS m FROM pragma_synchronous WHERE schema='${n}'`)][0].m;
      holds(["delete", "truncate", "persist"].includes(mode), `the journal of ${n} is "${mode}": a crash could commit one store without the other`);
      holds(level >= least, `${n} is written with synchronous ${level}, less than was asked for`);
    }
    g.close();
  }

  // Restarts: the same history with the gate closed and opened again between operations.
  for (let k = 0; k < 4; k++) {
    const w = randomWorld(seed * 1000 + 500 + k);
    const r = rng(seed * 31 + k);
    const gs = await G.loadGuides(w.guides, { asOf: w.asOf });
    const start = (more = {}) => new G.Gate({ dir: at(`again-${k}`), guides: gs, stores: w.stores, remember: w.remember, sync: "NORMAL", ...more });
    const model = new Expected(w);
    let gate = start();
    for (let n = 0; n < 40; n++) {
      step(gate, model, nextOp(r, model, n, { subjects: 3 }));
      if (n % 4 === 0) gate.close(), (gate = start());
      sameState(gate, model);
    }
    gate.close();
    holds(throws(() => start({ remember: !w.remember }).close()), "stores were opened with another memory setting");
    holds(throws(() => start({ stores: w.stores.map((s, i) => (i ? s : { ...s, level: 3 - s.level })) }).close()), "stores were opened with another level");
    holds(throws(() => start({ guides }).close()), "stores were opened under another guide");
    gate = start();
    sameState(gate, model);
    gate.close();
  }

  // Reading only.
  {
    const g = open("rows");
    g.write(rec("1", "s", "alpha"));
    for (const sql of ["DELETE FROM s0.record", "UPDATE s0.record SET body=''", " DROP TABLE link"]) throws(() => [...g.rows(sql)]);
    holds([...g.rows("SELECT id FROM s0.record")].length === 1, "the auditor's reader can change a store");
    g.close();
  }

  // The lock: while the policy is being asked, nobody else can write to any of the files, or see half of the work.
  const OPS = [
    ["write", rec("1", "s", "alpha")], ["write", rec("2", "s", "beta")], ["update", { ...rec("2", "s", "alpha"), store: "B" }], ["write", rec("3", "t", "beta")], ["write", rec("3x", "t", "beta", "C")], ["write", rec("4", "nothing", "zeta")],
    ["link", { a: "t", b: "s", kind: "alias", by: "p" }], ["derive", { op: "merge", id: "5", from: ["1", "3x"], store: "B", date: "2026-01-02" }], ["derive", { op: "split", from: ["5"], date: "2026-01-02", retire: true, parts: [{ id: "6", store: "B", facts: [0] }, { id: "7", store: "B", facts: [1] }] }],
    ["resolve", 2, { by: "p", action: "release", correct: { facts: [{ subject: "u", element: "beta" }], store: "C" } }], ["unlink", { a: "t", b: "s", kind: "alias", by: "p" }], ["remove", "6", { by: "p" }],
  ];
  const spy = Object.create(guides, {});
  let during = null;
  Object.defineProperty(spy, "policy", { value: { fired: guides.policy.fired, evaluate: (q) => (during?.(), guides.policy.evaluate(q)) } });
  {
    const g = open("lock", { guides: spy });
    let asked = 0;
    during = () => {
      asked++;
      for (const f of ["gate.db", "store-A.db", "store-B.db", "store-C.db"]) {
        const d = new DatabaseSync(join(at("lock"), f));
        d.exec("PRAGMA busy_timeout=0");
        const free = !throws(() => d.exec("BEGIN IMMEDIATE"));
        d.close();
        holds(!free, `${f} can be changed by someone else between the check and the write`);
      }
    };
    for (const op of OPS) {
      const before = asked;
      g[op[0]](...op.slice(1));
      if (["write", "update", "link"].includes(op[0]) && op[1].id !== "4") holds(asked > before, `${op[0]} did not ask the policy`);
    }
    during = null;
    g.batch((x) => holds(x === g, "a batch does not get the gate"));
    g.close();
  }

  // A second writer waits its turn instead of failing.
  {
    const g = open("wait", { timeout: 20_000 });
    const flag = at("locked");
    const code = `const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1]); d.exec("BEGIN IMMEDIATE"); require("node:fs").writeFileSync(process.argv[2], ""); setTimeout(() => (d.exec("COMMIT"), d.close()), 700);`;
    const p = spawn(process.execPath, ["--no-warnings", "-e", code, join(at("wait"), "gate.db"), flag], { stdio: "ignore" });
    const over = new Promise((done) => p.on("close", done));
    for (let i = 0; i < 1000 && !existsSync(flag); i++) await new Promise((done) => setTimeout(done, 10));
    const got = call(g, ["write", rec("1", "s", "alpha")]);
    await over;
    holds(!got.threw, `a write did not wait for another writer: ${got.message}`);
    g.close();
  }

  // Broken off anywhere: every table is made to fail in turn, and each operation then has to leave nothing behind.
  {
    const names = { main: "gate.db", s0: "store-A.db", s1: "store-B.db", s2: "store-C.db" };
    const model = new Expected(world);
    const g = open("broken");
    const tables = Object.values(names).flatMap((f) => {
      const d = new DatabaseSync(join(at("broken"), f));
      const l = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((t) => [f, t.name]);
      d.close();
      return l;
    });
    const other = (f, sql) => {
      const d = new DatabaseSync(join(at("broken"), f));
      d.exec("PRAGMA busy_timeout=1000");
      d.exec(sql);
      d.close();
    };
    const dump = () => Object.entries(names).map(([, f]) => {
      const d = new DatabaseSync(join(at("broken"), f));
      const l = tables.filter((t) => t[0] === f).map(([, t]) => d.prepare(`SELECT * FROM "${t}"`).all().map((x) => JSON.stringify(x)).sort());
      d.close();
      return l;
    });
    let stops = 0;
    for (const op of OPS) {
      const before = dump();
      for (const [f, t] of tables) for (const verb of ["INSERT", "UPDATE", "DELETE"]) {
        other(f, `CREATE TRIGGER broken BEFORE ${verb} ON "${t}" BEGIN SELECT RAISE(ABORT, 'broken off'); END`);
        const { threw } = call(g, op);
        other(f, "DROP TRIGGER broken");
        if (threw) {
          stops++;
          equal(dump(), before, `${op[0]} broken off at a ${verb} on ${t} left something behind`);
        } else {
          // It never touched that table, so the work is done. Undo it by hand to try the next one.
          restore(at("broken"), names, tables, before);
        }
      }
      const inBatch = throws(() => g.batch(() => {
        g[op[0]](...op.slice(1));
        throw new Error("the caller stops");
      }));
      holds(inBatch, "a batch hides that its work stopped");
      equal(dump(), before, `a batch that stopped after ${op[0]} left something behind`);
      step(g, model, op);
      sameState(g, model);
    }
    holds(stops > 30, `only ${stops} operations could be broken off`);
    let half;
    g.batch(() => {
      g.write(rec("b1", "bb", "alpha"));
      const d = new DatabaseSync(join(at("broken"), "store-A.db"), { readOnly: true });
      half = d.prepare("SELECT count(*) n FROM record WHERE id='b1'").get().n;
      d.close();
      g.write(rec("b2", "bb", "alpha", "B"));
    });
    equal(half, 0, "records of a batch that others can see before it ends");
    equal([g.find("b1")?.state, g.find("b2")?.state], ["stored", "stored"], "a batch that ended well");
    g.close();
  }

  // Killed between the check and the write, then started again.
  for (let k = 1; k <= 4; k++) {
    const d = at(`killed-${k}`);
    const model = new Expected(world);
    await new Promise((done) => spawn(process.execPath, ["--no-warnings", SELF, "--kill", dir, d, String(k), JSON.stringify({ world, ops: OPS.slice(0, 3) })], { stdio: "ignore" }).on("close", done));
    const g = open(`killed-${k}`);
    // The operation that was cut off never happened. What came before it did.
    const done = OPS.slice(0, 3).filter(([, x]) => g.find(x.id)?.version >= (x.store === "B" ? 2 : 1)).length;
    holds(done === [0, 0, 1, 1, 2][k], `killed at policy question ${k}: ${done} operations were kept`);
    for (const op of OPS.slice(0, done)) model.run(...op);
    sameState(g, model);
    for (const op of OPS.slice(done)) step(g, model, op);
    sameState(g, model);
    g.close();
  }
  equal(G.receipt({ id: "x", outcome: "referred", store: "A", reasons: ["y"], ticket: 4 }), { id: "x", received: true }, "what a writer is told");
}
function restore(dir, names, tables, before) {
  Object.values(names).forEach((f, i) => {
    const d = new DatabaseSync(join(dir, f));
    d.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
    tables.filter((t) => t[0] === f).forEach(([, t], j) => {
      d.exec(`DELETE FROM "${t}"`);
      for (const row of before[i][j].map((x) => JSON.parse(x))) d.prepare(`INSERT INTO "${t}"(${Object.keys(row).map((k) => `"${k}"`)}) VALUES(${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
    });
    d.exec("COMMIT");
    d.close();
  });
}

const modules = async (dir) => {
  const at = (f) => import(pathToFileURL(join(dir, f)).href);
  const M = await at("marking.mjs");
  return { M, G: { ...(await at("guide.mjs")), ...(await at("gate.mjs")) } };
};

// Inside the child process.
async function work(dir, { seed, worlds, length }) {
  const out = [];
  let seen = null;
  // One difference is enough for the verdict, so the later areas are left out.
  const area = async (name, fn) => {
    if (out.length) return;
    try {
      const x = await fn();
      if (x) seen = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v + (seen?.[k] ?? 0)]));
    } catch (e) {
      out.push({ area: name, what: e instanceof Difference || /^world /.test(e.message) ? e.message : `stopped: ${e.stack?.split("\n").slice(0, 3).join(" ") ?? e}` });
    }
  };
  let m;
  await area("load", async () => void (m = await modules(dir)));
  if (m) {
    // The quickest ways to see most faults come first.
    await area("directed cases", () => directed(m.G));
    const first = Math.ceil(worlds / 6);
    await area("histories", () => histories(m.G, seed, 0, first, length));
    await area("marking", async () => markings(m.M, rng(seed)));
    await area("guides that must be refused", () => refusals(m.G));
    await area("meaning of guides", () => meanings(m.G, rng(seed + 1)));
    await area("histories", () => histories(m.G, seed, first, worlds, length));
    const at = mkdtempSync(join(dir, "files-"));
    layOutFrom(dir, at);
    await area("sizes", () => sizes(m.G));
    await area("files", () => files(m.G, seed, at));
  }
  return { differences: out, seen };
}
const layOutFrom = (from, to) => Object.values(NAMES).forEach((f) => writeFileSync(join(to, f), readFileSync(join(from, f))));

// files: { gate, guide, marking }, paths. Those left out are our own. Gives { verdict, differences, seen }.
export async function checkModules(files_ = {}, { seed = 1, worlds = 150, length = 60, timeout = 300_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "scg-check-"));
  try {
    layOut(Object.fromEntries(Object.entries(files_).filter(([, f]) => f).map(([k, f]) => [k, resolve(f)])), dir);
    const out = join(dir, "out.json");
    const err = await new Promise((done) => {
      const p = spawn(process.execPath, ["--no-warnings", "--max-old-space-size=1500", SELF, "--work", dir, JSON.stringify({ seed, worlds, length })], { stdio: ["ignore", "ignore", "pipe"] });
      let text = "";
      const t = setTimeout(() => ((text = "it did not end in time"), p.kill("SIGKILL")), timeout);
      p.stderr.on("data", (d) => (text = (text + d).slice(-500)));
      p.on("close", () => (clearTimeout(t), done(text)));
    });
    let result;
    try {
      result = JSON.parse(readFileSync(out, "utf8"));
    } catch {
      result = { differences: [{ area: "run", what: `the modules stopped the check: ${err}` }], seen: null };
    }
    return { verdict: result.differences.length ? "mismatch" : "match", ...result };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === SELF && process.argv[2] === "--work") {
  const [dir, options] = process.argv.slice(3);
  mkdirSync(dir, { recursive: true });
  const r = await work(dir, JSON.parse(options));
  writeFileSync(join(dir, "out.json"), JSON.stringify(r));
  process.exit(0);
}
if (process.argv[1] === SELF && process.argv[2] === "--kill") {
  const [dir, to, at, job] = process.argv.slice(3);
  const { world, ops } = JSON.parse(job);
  const { G } = await modules(dir);
  const guides = await G.loadGuides(world.guides, { asOf: world.asOf });
  let n = 0;
  const spy = Object.create(guides, { policy: { value: { fired: guides.policy.fired, evaluate: (q) => (++n === Number(at) && process.kill(process.pid, "SIGKILL"), guides.policy.evaluate(q)) } } });
  const g = new G.Gate({ dir: to, guides: spy, stores: world.stores, sync: "NORMAL" });
  for (const [op, ...args] of ops) g[op](...args);
}

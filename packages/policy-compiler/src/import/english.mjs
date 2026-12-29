// Controlled sentences. Each sentence ends with a full stop. A line that starts with # is a comment. Words that are not in this
// grammar, and sentences that could be read in two ways, are refused with their line and column.
//
//   Policy depot-release version 7.
//   Actions are read, release.
//   Resource types are Document, WorkOrder.
//   principal.clearance is a number.            (text, a number, yes or no, a list, a time)
//   History has account as text, amount as a number.
//   derived.spent is the total of amount over 1 day where account is principal.id plus context.amount.
//   derived.tries is the count over 10 minutes where account is principal.id.
//
//   R-1: Permit read on Document if principal.clearance is at least 3.
//   R-2: Forbid any action on anything unless principal.active is yes.
//   R-3: Permit read, release on WorkOrder if (resource.owner is principal.id or principal.roles includes "chief")
//        and context.amount is at most 500
//        during Monday, Tuesday between 08:00 and 17:00 at UTC-05:00 from 2027-01-01T00:00:00Z until 2028-01-01T00:00:00Z.
//   Machine wo: transition on WorkOrder moves resource.state to context.to_state only from "draft" to "review",
//        from "review" to "released" if principal.level is at least 2.
//
// Conditions: is, is not (a value or another attribute); is at least, at most, more than, less than; is one of "a", "b";
// is not one of; is in ATTRIBUTE; includes "a"; includes ATTRIBUTE; includes any of / all of / only "a", "b" (or a list
// attribute); starts with, ends with, contains "text"; is present, is missing; always; not (...); and, or, ( ).
// "and" and "or" may not be mixed without brackets. "unless C" means "if not (C)". What a missing value does is fixed by
// SPEC.md section 3: it never opens access and never switches off a forbid.
import { Refuse } from "./formula.mjs";
const TYPES = { text: "string", number: "int", list: "set", time: "timestamp" };
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const UNIT = { second: 1, minute: 60, hour: 3600, day: 86400 };
const TOKEN = /[ \t\r\n]+|#[^\n]*|"(?:[^"\\\n]|\\["\\nt]|\\u[0-9A-Fa-f]{4})*"|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ|\d\d:\d\d(?!\d)|UTC(?:[+-]\d\d:\d\d)?|-?\d+(?![\w.]*\w)|(?:principal|resource|context|derived)\.[A-Za-z_]\w*|[A-Za-z][\w:-]*(?:\.[\w:-]+)*|[.,:()]/y;

export function time(text) {
  const t = Date.parse(text);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) !== text.slice(0, 19) ? undefined : t / 1000;
}
function tokens(text) {
  const out = [];
  let line = 1;
  let from = 0;
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.length; ) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    const place = `${line}:${at - from + 1}`;
    if (!m) throw new Refuse(`"${text.slice(at, at + 20).split(/\s/)[0]}" cannot be read here`, place);
    const s = m[0];
    if (/^\s/.test(s)) {
      for (let i = 0; i < s.length; i++) if (s[i] === "\n") [line, from] = [line + 1, at + i + 1];
      continue;
    }
    if (s[0] === "#") continue;
    const kind = s[0] === '"' ? "text" : /^-?\d+$/.test(s) ? "number" : /^\d{4}-/.test(s) ? "time" : /^\d\d:/.test(s) ? "clock" : /^(principal|resource|context|derived)\./.test(s) ? "attr" : /^UTC([+-]|$)/.test(s) ? "zone" : /^[.,:()]$/.test(s) ? s : "word";
    if (s.endsWith(":") && kind === "word") {
      out.push({ s: s.slice(0, -1), kind, place }, { s: ":", kind: ":", place });
      continue;
    }
    out.push({ s, kind, place, end: at + s.length, start: at });
  }
  return out;
}
const KEYWORDS = new Set(["and", "or", "not", "if", "unless", "on", "any", "action", "anything", "during", "between", "from", "until", "at", "is", "includes", "always"]);

export function importEnglish(text, { schema: given, file = "policy.txt" } = {}) {
  const all = tokens(text);
  const refused = [];
  const base = given ? structuredClone(JSON.parse(given)) : { actions: [], resourceTypes: [], attributes: {} };
  base.attributes ??= {};
  const out = { format: "align-policy/1", name: "policy", version: 1, schema: base, derived: [], machines: [], rules: [] };
  // Sentences, so that one bad sentence does not hide the next.
  const sentences = [];
  let now = [];
  for (const t of all) {
    if (t.kind === ".") {
      sentences.push([...now, t]);
      now = [];
    } else now.push(t);
  }
  if (now.length) refused.push({ refused: "the last sentence has no full stop", where: `${file}:${now[0].place}` });

  let list;
  let i;
  const peek = (n = 0) => list[Math.min(i + n, list.length - 1)];
  const fail = (what, t = peek()) => {
    throw new Refuse(what, t.place);
  };
  const said = (t) => (t.kind === "." ? "the end of the sentence" : `"${t.s.replaceAll('"', "")}"`);
  const at = (...words) => words.every((w, k) => peek(k).s === w && peek(k).kind !== "text");
  const take = (...words) => at(...words) && ((i += words.length), true);
  const need = (...words) => take(...words) || fail(`expected "${words.join(" ")}" but found ${said(peek())}`);
  const next = (kind, what) => (peek().kind === kind ? list[i++] : fail(`expected ${what} but found ${said(peek())}`));
  const str = (t) => JSON.parse(t.s);
  const name = (what) => {
    const t = peek();
    if (t.kind === "text") return str(list[i++]);
    if (t.kind !== "word" || KEYWORDS.has(t.s)) fail(`expected ${what} but found ${said(t)}`);
    return list[i++].s;
  };
  const listOf = (one) => {
    const r = [one()];
    while (take(",")) r.push(one());
    return r;
  };
  const typeOf = (t) => {
    if (t.s.startsWith("derived.")) return out.derived.some((d) => d.name === t.s) ? "int" : fail(`${t.s} is used before it is defined`, t);
    return Object.hasOwn(base.attributes, t.s) ? base.attributes[t.s] : fail(`${t.s} has not been described: say, for example, "${t.s} is text."`, t);
  };
  const type = () => {
    if (take("text")) return "string";
    if (take("yes", "or", "no")) return "bool";
    need("a");
    const t = next("word", "a type");
    return Object.hasOwn(TYPES, t.s) && t.s !== "text" ? TYPES[t.s] : fail(`"${t.s}" is not a type: use text, a number, yes or no, a list, or a time`, t);
  };
  // A value for an attribute of the given type.
  const value = (want, subject) => {
    const t = list[i++];
    if (t.kind === "attr") {
      const got = typeOf(t);
      const num = (x) => x === "int" || x === "timestamp";
      if (got !== want && !(num(got) && num(want))) fail(`${subject} and ${t.s} hold different kinds of value`, t);
      return { attr: t.s };
    }
    const v = t.kind === "text" && want === "string" ? str(t) : t.kind === "number" && (want === "int" || want === "timestamp") ? Number(t.s) : t.kind === "time" && want === "timestamp" ? time(t.s) : want === "bool" && (t.s === "yes" || t.s === "no") ? t.s === "yes" : undefined;
    if (v === undefined) fail(`${subject} needs ${{ string: "text in quotes", int: "a whole number", timestamp: "a time such as 2027-01-31T08:00:00Z", bool: "yes or no", set: "includes, not is" }[want]}, but found ${said(t)}`, t);
    if (typeof v === "number" && !Number.isSafeInteger(v)) fail("the number is too large", t);
    if (peek().s === "or" && ["text", "number", "time"].includes(peek(1).kind)) fail('"or" between values could be read in two ways: use "is one of"');
    return { lit: v };
  };
  const words = () => listOf(() => str(next("text", "text in quotes")));
  const members = () => {
    if (peek().kind !== "attr") return { lits: words() };
    if (typeOf(peek()) !== "set") fail(`${peek().s} is not a list`);
    return { attr: list[i++].s };
  };
  const test = () => {
    if (take("(")) {
      const e = condition();
      need(")");
      return e;
    }
    if (take("not")) {
      if (!at("(")) fail('"not" needs brackets: not ( ... )');
      return { op: "not", arg: test() };
    }
    if (take("always")) return { op: "true" };
    const a = next("attr", "an attribute such as principal.id");
    const t = typeOf(a);
    const left = { attr: a.s };
    const only = (...k) => k.includes(t) || fail(`this comparison does not fit ${a.s}`, a);
    if (take("includes")) {
      only("set");
      if (take("any", "of")) return { op: "overlaps", left, right: members() };
      if (take("all", "of")) return { op: "subset", left: members(), right: left };
      if (take("only")) return { op: "subset", left, right: members() };
      return { op: "in", left: value("string", "the member"), right: left };
    }
    for (const [w, op] of [["starts", "startsWith"], ["ends", "endsWith"]]) if (take(w, "with")) return only("string"), { op, left, right: { lit: str(next("text", "text in quotes")) } };
    if (take("contains")) return only("string"), { op: "contains", left, right: { lit: str(next("text", "text in quotes")) } };
    if (!take("is")) fail(`expected a comparison after ${a.s} but found ${said(peek())}`);
    if (take("present")) return { op: "has", attr: a.s };
    if (take("missing")) return { op: "not", arg: { op: "has", attr: a.s } };
    const no = take("not");
    const wrap = (e) => (no ? { op: "not", arg: e } : e);
    if (take("one", "of")) return only("string"), wrap({ op: "in", left, right: { lits: words() } });
    if (take("in")) {
      only("string");
      if (peek().kind !== "attr") fail('expected a list attribute after "in": for fixed values use "is one of"');
      return wrap({ op: "in", left, right: members() });
    }
    for (const [w, op] of [[["at", "least"], "ge"], [["at", "most"], "le"], [["more", "than"], "gt"], [["less", "than"], "lt"], [["after"], "gt"], [["before"], "lt"]])
      if (take(...w)) return only("int", "timestamp"), wrap({ op, left, right: value(t, a.s) });
    if (t === "set") fail(`${a.s} is a list: use includes`, a);
    return { op: no ? "ne" : "eq", left, right: value(t, a.s) };
  };
  const condition = () => {
    const args = [test()];
    const word = peek().s;
    if (word !== "and" && word !== "or") return args[0];
    while (peek().s === "and" || peek().s === "or") {
      if (peek().s !== word) fail('"and" and "or" together could be read in two ways: add brackets');
      i++;
      args.push(test());
    }
    return { op: word, args };
  };
  const clock = () => {
    const t = next("clock", "a time of day such as 08:00");
    const [h, m] = t.s.split(":").map(Number);
    return h < 24 && m < 60 ? h * 60 + m : fail(`${t.s} is not a time of day`, t);
  };
  const instant = () => {
    const t = next("time", "a time such as 2027-01-31T08:00:00Z");
    return time(t.s) ?? fail(`${t.s} is not a time`, t);
  };
  const windowOf = () => {
    const w = {};
    if (take("during")) w.days = listOf(() => {
      const t = next("word", "a day of the week");
      return DAYS.includes(t.s) ? DAYS.indexOf(t.s) : fail(`"${t.s}" is not a day of the week`, t);
    });
    if (take("between")) {
      w.start = clock();
      need("and");
      w.end = clock();
    }
    if (w.days || w.start !== undefined) {
      if (!take("at")) fail('say which clock is meant, for example "at UTC-05:00" or "at UTC"');
      const z = next("zone", "UTC or, for example, UTC-05:00");
      const [h, m] = z.s.slice(4).split(":").map(Number);
      w.offset = z.s === "UTC" ? 0 : (z.s[3] === "-" ? -1 : 1) * (h * 60 + m) + 0;
      if (m > 59 || Math.abs(w.offset) > 840) fail(`${z.s} is not an offset`, z);
    }
    if (take("from")) w.from = instant();
    if (take("until")) w.until = instant();
    if (Object.keys(w).length && base.attributes["context.now"] === undefined) base.attributes["context.now"] = "timestamp";
    return Object.keys(w).length ? w : undefined;
  };
  const span = () => {
    const n = next("number", "a whole number");
    const u = next("word", "seconds, minutes, hours or days");
    const s = UNIT[u.s.replace(/s$/, "")];
    return s ? Number(n.s) * s : fail(`"${u.s}" is not seconds, minutes, hours or days`, u);
  };
  const declared = (kind, n, t) => (base[kind].includes(n) ? n : fail(`"${n}" is not one of the ${kind === "actions" ? "actions" : "resource types"} named at the start`, t));
  const sentence = () => {
    if (take("Policy")) {
      out.name = name("a name");
      if (take("version")) out.version = Number(next("number", "a version number").s);
    } else if (take("Actions", "are")) base.actions.push(...listOf(() => name("an action")));
    else if (take("Resource", "types", "are")) base.resourceTypes.push(...listOf(() => name("a resource type")));
    else if (take("History", "has")) {
      base.history ??= {};
      base.attributes["context.now"] ??= "timestamp";
      for (const [n, t] of listOf(() => [name("a field"), (need("as"), type())])) base.history[n] = t;
    } else if (peek().kind === "attr" && peek(1).s === "is" && peek().s.startsWith("derived.")) {
      const d = { name: list[i].s };
      i += 2;
      need("the");
      if (take("count")) d.kind = "count";
      else {
        need("total", "of");
        Object.assign(d, { kind: "sum", field: name("a history field") });
      }
      need("over");
      d.seconds = span();
      if (take("where")) {
        d.match = [];
        do {
          const field = name("a history field");
          need("is");
          d.match.push({ field, attr: next("attr", "an attribute").s });
        } while (take("and"));
      }
      if (take("plus")) d.plus = next("attr", "an attribute").s;
      out.derived.push(d);
    } else if (peek().kind === "attr") {
      const a = list[i++];
      need("is");
      const t = type();
      if ((base.attributes[a.s] ?? t) !== t) fail(`${a.s} is described twice in different ways`, a);
      base.attributes[a.s] = t;
    } else if (at("Machine")) {
      i++;
      const m = { id: name("a name") };
      need(":");
      m.action = declared("actions", name("an action"), peek(-1));
      need("on");
      m.resourceType = declared("resourceTypes", name("a resource type"), peek(-1));
      need("moves");
      m.state = next("attr", "an attribute").s;
      need("to");
      m.to = next("attr", "an attribute").s;
      need("only");
      m.transitions = listOf(() => {
        need("from");
        const from = str(next("text", "text in quotes"));
        need("to");
        const to = str(next("text", "text in quotes"));
        return { from, to, ...(take("if") ? { when: condition() } : {}) };
      });
      out.machines.push(m);
    } else {
      const first = peek();
      if (first.kind !== "word" || peek(1).kind !== ":") fail(`this sentence is not in the grammar: a rule starts with its name and a colon, for example "R-1: Permit read on Document if ..."`);
      i += 2;
      const effect = take("Permit") ? "permit" : take("Forbid") ? "forbid" : fail(`expected "Permit" or "Forbid" but found ${said(peek())}`);
      const actions = take("any", "action") ? "*" : listOf(() => declared("actions", name("an action"), peek(-1)));
      need("on");
      const resourceTypes = take("anything") ? "*" : listOf(() => declared("resourceTypes", name("a resource type"), peek(-1)));
      const r = { id: first.s, effect, actions, resourceTypes };
      if (take("if")) r.when = condition();
      else if (take("unless")) r.when = { op: "not", arg: condition() };
      if (at("unless") || at("if")) fail("one condition a rule: join the parts with and, or, not and brackets");
      const w = windowOf();
      if (w) r.window = w;
      r.source = { form: "english", ref: `${file}:${first.place}` };
      out.rules.push(r);
    }
    if (peek().kind !== ".") fail(`${said(peek())} does not belong here`);
  };
  for (const s of sentences) {
    [list, i] = [s, 0];
    try {
      if (s.length === 1) fail("an empty sentence");
      sentence();
    } catch (e) {
      if (!(e instanceof Refuse)) throw e;
      refused.push({ refused: e.reason, where: `${file}:${e.where}` });
    }
  }
  if (refused.length) throw Object.assign(new Refuse(refused[0].refused, refused[0].where), { all: refused });
  for (const k of ["derived", "machines"]) if (!out[k].length) delete out[k];
  return { ruleSet: out, notes: [] };
}

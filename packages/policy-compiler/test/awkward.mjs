// Rule sets whose names, texts and sizes have broken an engine before. Made up; for finding bugs only.
const eq = (a, v) => ({ op: "eq", left: { attr: a }, right: { lit: v } });
const permit = (id, when) => ({ id, effect: "permit", actions: "*", resourceTypes: "*", when });
const set = (attributes, rules, requests, more = {}) => ({
  ruleSet: { format: "align-policy/1", name: "awkward", version: 1, schema: { actions: ["a"], resourceTypes: ["T"], attributes, ...more.schema }, ...more.top, rules },
  cases: requests.map((q) => (typeof q === "string" ? q : JSON.stringify({ action: "a", resourceType: "T", ...q }))),
});
const PARTS = ["principal", "resource", "context"];
const NAMES = ["a", "A", "aB", "Ab", "id", "type", "if", "then", "else", "in", "is", "has", "like", "true", "permit", "forbid", "when", "principal", "action", "resource",
  "context", "entity", "namespace", "Set", "String", "Long", "Record", "Bool", "ip", "decimal", "__cedar", "__entity", "__extn", "__expr", "__proto__", "constructor", "toString",
  "hasOwnProperty", "None", "class", "lambda", "select", "from", "null", "rowid", "body", "history", "input", "data", "default", "not", "some", "every", "_"];
const names = {
  ...set(Object.fromEntries(PARTS.flatMap((p) => NAMES.map((n) => [`${p}.${n}`, "int"]))),
    PARTS.flatMap((p) => NAMES.map((n) => permit(`${p}-${n}`, eq(`${p}.${n}`, 1)))),
    PARTS.flatMap((p) => NAMES.map((n) => `{"action":"a","resourceType":"T","${p}":{${JSON.stringify(n)}:1}}`))),
};
const IDS = ["constructor", "toString", "valueOf", "hasOwnProperty", "policy0", "policy1", "all", "permit", "forbid", "a", "A", "r.1", "r:1", "r-1", "r--1", "None"];
const TEXTS = ["\u0001", "\r", "\r\n", "\n", "\t", "\u007f", "\u0085", "\ufeff", "\u2028", "\u200d", "😀", "a\"b\\c'", "${x}", "%", "_", "{0}", "\\u{41}", "\\*", "*", "?", "[a]", "--", "/*", "", "5", "true", "null", "__entity", "é", "e\u0301"];
let deep = eq("principal.a", 1);
for (let i = 0; i < 190; i++) deep = i % 3 === 0 ? { op: "not", arg: deep } : { op: i % 3 === 1 ? "and" : "or", args: [deep, eq("principal.a", i)] };
const leaf = (i) => [eq("principal.b", i), { op: "in", left: { attr: "principal.s" }, right: { lits: [`x${i}`, "y"] } }, { op: "overlaps", left: { attr: "principal.t" }, right: { attr: "resource.t" } }][i % 3];
const nest = (levels, f) => Array.from({ length: levels }).reduce((d, _, i) => f(d, i), eq("principal.a", 1));
const turn = (i, args) => ({ op: i % 2 ? "and" : "or", args });
const DEEP = {
  first: nest(198, (d, i) => turn(i, [d, leaf(i)])),
  middle: nest(198, (d, i) => turn(i, [leaf(i), d, leaf(i + 1)])),
  wide: nest(198, (d, i) => turn(i, [d, ...Array.from({ length: 8 }, (_, k) => leaf(i + k))])),
  not: nest(199, (d) => ({ op: "not", arg: d })),
};
const many = Array.from({ length: 1500 }, (_, i) => i);

// Names, texts and counts past the limits of an engine: SQLite allows 1,000 levels, 1,000 arguments and 2,000 columns.
const count = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const LONG = ["\n".repeat(1500), "a\n".repeat(1500), "line of text\r\n".repeat(300), "'".repeat(2000)];
const now = { "context.now": "timestamp", "context.amount": "int", "principal.id": "string" };
const wideNames = Object.fromEntries(count(2100, (i) => [`principal.x${i}`, i % 2 ? "int" : "string"]));
const sums = (n, match) => count(n, (i) => ({ name: `derived.d${i}`, ...(i % 2 ? { kind: "sum", field: "amount", plus: "context.amount" } : { kind: "count" }), seconds: 60 + i, match }));
const least = (i) => permit(`d${i}`, { op: "ge", left: { attr: `derived.d${i}` }, right: { lit: 2 } });
const events = (n, more = {}) => ({ principal: { id: "a" }, context: { now: 1000, amount: 1 }, history: count(n, (i) => ({ at: 1000 - 70 * i, amount: 1, who: i % 3 ? "a" : "b", ...more })) });
const who = { field: "who", attr: "principal.id" };

export const AWKWARD = {
  "names engines reserve, or that differ only in letter case": names,
  "derived names that differ only in letter case": set({ "context.now": "timestamp", "context.amount": "int" },
    [permit("low", { op: "ge", left: { attr: "derived.spent" }, right: { lit: 5 } }), permit("high", { op: "ge", left: { attr: "derived.Spent" }, right: { lit: 2 } })],
    [0, 1, 2, 5].map((n) => ({ context: { now: 1000 }, history: Array.from({ length: n }, () => ({ at: 999, amount: 2 })) })),
    { schema: { history: { amount: "int" } }, top: { derived: [{ name: "derived.spent", kind: "sum", field: "amount", seconds: 60, match: [] }, { name: "derived.Spent", kind: "count", seconds: 60, match: [] }] } }),
  "rule names that objects already have": set({ "principal.a": "int" }, IDS.map((i) => permit(i, eq("principal.a", 1))), [{ principal: { a: 1 } }, {}]),
  "texts that need care": set({ "principal.s": "string", "principal.t": "set" },
    TEXTS.flatMap((s, i) => [permit(`e${i}`, eq("principal.s", s)), permit(`i${i}`, { op: "in", left: { lit: s }, right: { attr: "principal.t" } }),
      ...["startsWith", "endsWith", "contains"].map((op) => permit(`${op}${i}`, { op, left: { attr: "principal.s" }, right: { lit: s || "z" } }))]),
    TEXTS.flatMap((s) => [{ principal: { s, t: [s] } }, { principal: { s: `x${s}`, t: [] } }, { principal: { s: `${s}x`, t: [`${s} `] } }])),
  "a deep condition": set({ "principal.a": "int" }, [permit("r", deep)], [{ principal: { a: 1 } }, { principal: { a: 5 } }, {}]),
  "conditions nested as deep as the format allows": set({ "principal.a": "int", "principal.b": "int", "principal.s": "string", "principal.t": "set", "resource.t": "set" },
    Object.entries(DEEP).map(([k, w]) => permit(k, w)), [1, 2].flatMap((a) => [1, 2, 197].map((b) => ({ principal: { a, b, s: "y", t: ["a"] }, resource: { t: b === 2 ? ["b"] : ["a"] } }))).concat([{}, { principal: { a: 1 } }])),
  "every time zone offset": set({ "context.now": "timestamp" },
    Array.from({ length: 1681 }, (_, i) => ({ id: `w${i}`, effect: "permit", actions: "*", resourceTypes: "*", window: { days: [i % 7], start: i % 1440, end: (i + 700) % 1440, offset: i - 840 } })),
    [0, 86399, 1798761600, 1798765199, 253402300799].map((now) => ({ context: { now } })).concat([{}])),
  "wide conditions": set({ "principal.a": "int" },
    [permit("or", { op: "or", args: many.map((i) => eq("principal.a", i)) }), permit("and", { op: "and", args: many.map((i) => ({ op: "ne", left: { attr: "principal.a" }, right: { lit: i } })) })],
    [{ principal: { a: 1499 } }, { principal: { a: 5000 } }, {}]),
  "texts with very many control characters": set({ "principal.s": "string", "principal.t": "set" },
    LONG.flatMap((s, i) => [permit(`e${i}`, eq("principal.s", s)), permit(`c${i}`, { op: "contains", left: { attr: "principal.s" }, right: { lit: s } }), permit(`i${i}`, { op: "in", left: { lit: s }, right: { attr: "principal.t" } })]),
    LONG.flatMap((s) => [{ principal: { s, t: [s] } }, { principal: { s: `${s}x`, t: [`${s}x`] } }, { principal: { s: s.slice(1) } }])),
  "more attributes than an engine has columns": set({ ...now, ...wideNames },
    [...count(2100, (i) => permit(`x${i}`, eq(`principal.x${i}`, i % 2 ? 1 : "a"))), { ...permit("w"), window: { days: [5], offset: 60 } }],
    [{ principal: { x0: "a", x1: 1, x2098: "a", x2099: 1 } }, { principal: { x2099: 2 } }, { principal: { x2099: "a" } }, { context: { now: 1798761600 } }, {}]),
  "more running totals than an engine has columns": set(now, [0, 1, 1899, 1900, 2098, 2099].map(least), [events(5), events(40), events(0), { context: { now: 5 } }, {}],
    { schema: { history: { amount: "int", who: "string" } }, top: { derived: sums(2100, [who]) } }),
  "a history with hundreds of fields and matches": set(now, [0, 1].map(least), [events(5), events(5, Object.fromEntries(count(400, (i) => [`f${i}`, 1]))), events(5, Object.fromEntries(count(399, (i) => [`f${i}`, 1])))],
    { schema: { history: { amount: "int", who: "string", ...Object.fromEntries(count(400, (i) => [`f${i}`, "int"])) } }, top: { derived: sums(2, count(1100, () => who)) } }),
  ...Object.fromEntries(["\ufeff", "\u2028\r\n x", "*/ '; \""].map((name) => [`the rule set name ${JSON.stringify(name)}`, set({ "principal.a": "int" }, [permit("r", eq("principal.a", 1))], [{ principal: { a: 1 } }, {}], { top: { name } })])),
};

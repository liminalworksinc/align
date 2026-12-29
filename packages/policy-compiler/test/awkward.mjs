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
const many = Array.from({ length: 1500 }, (_, i) => i);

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
  "wide conditions": set({ "principal.a": "int" },
    [permit("or", { op: "or", args: many.map((i) => eq("principal.a", i)) }), permit("and", { op: "and", args: many.map((i) => ({ op: "ne", left: { attr: "principal.a" }, right: { lit: i } })) })],
    [{ principal: { a: 1499 } }, { principal: { a: 5000 } }, {}]),
};

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";

// The Swift helper checks the same file with `align-confirm-helper --self-test --vectors <file>`.
const vectorsFile = path.join(import.meta.dirname, "..", "..", "native", "align-confirm-helper", "vectors.json");
const vectors = JSON.parse(fs.readFileSync(vectorsFile, "utf8")) as { value: unknown; canonical: string }[];

test("canonical JSON matches every shared vector, and each canonical text reads back to itself", () => {
  assert.ok(vectors.length >= 20);
  for (const [index, vector] of vectors.entries()) {
    assert.equal(canonicalJson(vector.value), vector.canonical, `vector ${index + 1}`);
    assert.equal(canonicalJson(JSON.parse(vector.canonical)), vector.canonical, `vector ${index + 1} read back`);
  }
});

test("the shared vectors cover the cases the two implementations could disagree on", () => {
  const all = vectors.map(v => v.canonical).join("\n");
  assert.ok(vectors.some(v => v.canonical === "{}") && vectors.some(v => v.canonical === "[]"), "empty containers");
  assert.ok(all.includes("9007199254740991") && all.includes("-9007199254740991"), "largest safe integers");
  assert.ok(all.includes("\\u0000") && all.includes("\\u001f") && all.includes("\\\\") && all.includes("\\\""), "escapes");
  assert.ok(all.includes("\u007f") && all.includes("\u2028") && all.includes("\u2029"), "characters JSON.stringify leaves alone");
  assert.ok(all.includes("\u{1f600}") && all.includes("e\u0301") && all.includes("\u00e9"), "unicode, composed and decomposed");
  assert.ok(vectors.some(v => /\{"[^"]+":\[?\{/.test(v.canonical)), "nested objects");
});

test("object keys are sorted by UTF-16 code unit at every depth, and arrays keep their order", () => {
  assert.equal(canonicalJson({ b: 1, a: 2, B: 3, "": 4, "10": 5, "2": 6 }), '{"":4,"10":5,"2":6,"B":3,"a":2,"b":1}');
  assert.equal(canonicalJson({ z: { y: 1, x: { b: [3, 1, 2], a: null } } }), '{"z":{"x":{"a":null,"b":[3,1,2]},"y":1}}');
  // U+FF5E sorts after U+1F600 by code unit (0xFF5E against the surrogate 0xD83D), and before it by code point.
  assert.equal(canonicalJson({ "\uff5e": 1, "\u{1f600}": 2 }), '{"\u{1f600}":2,"\uff5e":1}');
  // Keys that differ only by Unicode normalization are different keys.
  assert.equal(canonicalJson({ "\u00e9": 1, "e\u0301": 2 }), '{"e\u0301":2,"\u00e9":1}');
  // Insertion order never matters.
  assert.equal(canonicalJson({ a: 1, b: { c: 2, d: 3 } }), canonicalJson({ b: { d: 3, c: 2 }, a: 1 }));
  assert.equal(canonicalJson(Object.assign(Object.create(null) as object, { b: 1, a: 2 })), '{"a":2,"b":1}');
});

test("strings use the same escaping as JSON.stringify and there is no whitespace", () => {
  for (const text of ["", "plain", "quote \" backslash \\ slash /", "\b\f\n\r\t", "\u0000\u001f\u007f\u2028\u2029", "\u00e9 \u65e5\u672c\u8a9e \u{1f600}"]) {
    assert.equal(canonicalJson(text), JSON.stringify(text));
  }
  assert.equal(canonicalJson({ a: [1, { b: "x y" }], c: true }), '{"a":[1,{"b":"x y"}],"c":true}');
  assert.equal(canonicalJson([null, true, false, 0, -1, 9007199254740991]), "[null,true,false,0,-1,9007199254740991]");
  assert.equal(canonicalJson(-0), "0");
});

test("anything outside null, booleans, safe integers, strings, arrays and plain objects is a TypeError", () => {
  const rejected: [string, unknown][] = [
    ["a float", 1.5], ["a float in an array", [1, 0.1]], ["a float in an object", { a: { b: 2.5 } }],
    ["an integer above the safe range", 2 ** 53], ["an integer below the safe range", -(2 ** 53)],
    ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity], ["undefined", undefined],
    ["undefined in an object", { a: undefined }], ["undefined in an array", [undefined]], ["a hole in an array", [1, , 3]],
    ["a Date", new Date(0)], ["a Date in an object", { at: new Date(0) }], ["a Map", new Map([["a", 1]])], ["a Set", new Set([1])],
    ["a bigint", 1n], ["a symbol", Symbol("s")], ["a function", () => 1], ["a Buffer", Buffer.from("a")],
    ["a typed array", new Uint8Array(2)], ["a class instance", new (class Point { x = 1; })()], ["a boxed string", new String("a")],
    ["a symbol key", { [Symbol("k")]: 1 }], ["a RegExp", /a/],
  ];
  for (const [name, value] of rejected) {
    assert.throws(() => canonicalJson(value), TypeError, name);
  }
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.throws(() => canonicalJson(loop), TypeError, "a cycle");
});

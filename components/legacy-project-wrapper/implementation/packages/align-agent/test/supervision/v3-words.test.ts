// The byte reader that finds a prompt's words in a file, held against the rule as it is written for text.
import assert from "node:assert/strict";
import test from "node:test";
import { wordMatcher, wordsInBytes } from "../../src/supervision/v3/words.ts";
import { seeded } from "./v3-corpus/planted.ts";

/** The rule on text: whole runs of ASCII letters, and the parts of a run written in mixed case. */
function wordsInText(words: ReadonlySet<string>, text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z]{3,}/g)) {
    const run = match[0];
    const lower = run.toLowerCase();
    if (words.has(lower)) found.add(lower);
    if (run !== lower && run !== run.toUpperCase()) {
      for (const part of run.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? []) {
        if (part.length >= 3 && words.has(part.toLowerCase())) found.add(part.toLowerCase());
      }
    }
  }
  return found;
}

const inBytes = (words: readonly string[], text: string | Uint8Array): string[] =>
  [...wordsInBytes(wordMatcher(new Set(words)), typeof text === "string" ? Buffer.from(text, "utf8") : text)].sort();

test("a word is found as a whole run of letters or as one part of a mixed-case run", () => {
  const words = ["load", "config", "loadconfig", "http", "server", "xml", "request", "parse", "url", "ber"];
  assert.deepEqual(inBytes(words, "const x = loadConfig(1);"), ["config", "load", "loadconfig"]);
  assert.deepEqual(inBytes(words, "class HTTPServer {}"), ["http", "server"]);
  assert.deepEqual(inBytes(words, "new XMLHttpRequest()"), ["http", "request", "xml"]);
  assert.deepEqual(inBytes(words, "PARSE_URL parse-url Parse.Url"), ["parse", "url"]);
  assert.deepEqual(inBytes(words, "CONFIG Config config"), ["config"]);
  // Part of a longer run of one case is not the word, and neither is a run cut short by a digit.
  assert.deepEqual(inBytes(words, "configuration reload loader urls serverless ur1"), []);
  assert.deepEqual(inBytes(["abc"], "ab abcd xabc ab_c"), []);
  // A character that is not an ASCII letter ends a run and is never part of a word.
  assert.deepEqual(inBytes(words, "über-config éurl"), ["ber", "config", "url"]);
  assert.deepEqual(inBytes(words, Buffer.from([0xff, 0x75, 0x72, 0x6c, 0xc3, 0x28, 0x58, 0x4d, 0x4c])), ["url", "xml"]);
  assert.deepEqual(inBytes(words, ""), []);
  assert.deepEqual(inBytes([], "load config"), []);
  // A word the prompt could not have given never matches.
  assert.deepEqual(inBytes(["Load", "lo-ad", "lo"], "Load lo-ad lo load"), []);
});

test("the byte reader gives what the rule on text gives, on generated input", () => {
  const rng = seeded(0x5a4e0077);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  const letters = Array.from("abcdefxyzABCDEFXYZ", (char) => [char.charCodeAt(0)]);
  const others: number[][] = [
    [0x20], [0x0a], [0x5f], [0x2d], [0x31], [0x2e], [0x40], [0x5b], [0x60], [0x7b], [0x00],
    [0xc3, 0xa9], [0xe2, 0x80, 0x94], [0xf0, 0x9f, 0x98, 0x80], [0xff], [0xc3], [0xe2, 0x80], [0x80], [0xef, 0xbb, 0xbf],
  ];
  let found = 0;
  for (let round = 0; round < 30_000; round++) {
    const bytes: number[] = [];
    const mostlyLower = rng() < 0.5;
    for (let n = Math.floor(rng() * 60); n > 0; n--) {
      bytes.push(...(rng() < 0.75 ? letters[Math.floor(rng() * (mostlyLower ? 9 : letters.length))] : pick([...letters, ...others])));
    }
    const buffer = Buffer.from(bytes);
    const text = buffer.toString("utf8");
    // Words taken from the text (whole runs, parts, and pieces cut anywhere), and some that are not in it.
    const words = new Set<string>();
    for (const run of text.match(/[A-Za-z]{3,}/g) ?? []) {
      if (rng() < 0.5) words.add(run.toLowerCase());
      for (const part of run.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? []) if (part.length >= 3 && rng() < 0.5) words.add(part.toLowerCase());
      if (run.length > 4 && rng() < 0.3) {
        const from = Math.floor(rng() * (run.length - 3));
        words.add(run.slice(from, from + 3 + Math.floor(rng() * (run.length - from - 2))).toLowerCase());
      }
    }
    for (let n = Math.floor(rng() * 4); n > 0; n--) words.add(Array.from({ length: 3 + Math.floor(rng() * 5) }, () => pick(Array.from("abcdefxyz"))).join(""));
    const expected = [...wordsInText(words, text)].sort();
    const actual = [...wordsInBytes(wordMatcher(words), buffer)].sort();
    found += expected.length;
    assert.deepEqual(actual, expected, JSON.stringify({ bytes, words: [...words] }));
  }
  assert.ok(found > 30_000, `the generator made ${found} matches, too few to mean much`);
});

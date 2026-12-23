// A watch pattern a person types is read, checked and written again before it is compiled (engine/watches.ts RxParser).
// The written pattern has to match what the typed one matches, and nothing the engine would refuse may pass.
import "./mc-support/no-network.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { safeRegex } from "../../src/supervision/engine/watches.ts";

const LINES = [
  "", "a", "b", "ab", "aab", "abc", "A", "\u00e9", "\u{1f600}", "\u{1f602}", "\ud83d", "\ude00", "0", "10 passed, 2 failed", "3.5s", "_", "-", "]", "}", "{1}", "/", "\u03bb",
  "\n", "\r", "\t", "\0", "\b", "a-z", "a.b", "aXb", "ERROR: request timeout after 30 s", "\u2028", "\u212a", "k", "K", "\u017f", "s", "S", "build: ok",
];

const outcome = (pattern: string): string => {
  try {
    safeRegex(pattern);
    return "taken";
  } catch (e) {
    return (e as Error).message;
  }
};

test("a pattern matches after it is written again exactly what it matched as typed", () => {
  for (const typed of [
    "abc", "^a$", "a|b|", ".", "a.b", "\\d+ passed, \\d+ failed", "\\d+(\\.\\d+)?s", "[^\"]+\"", "ERROR: .*timeout", "\\bok\\b", "\\Bk", "a{2}b", "a{1,3}?b", "a??b",
    "[a-c]", "[^a-c]", "[-a]", "[a-]", "[+-]", "[\\w.-]", "[^\\s]", "[\\b]", "[\\]\\-]", "[]", "[^]", "[\u{1f600}-\u{1f602}]", "\u{1f600}",
    "\\t", "\\n", "\\0", "\\cJ", "\\x41", "\\u0061", "\\u{1f600}", "\\ud83d\\ude00", "\\ud83d", "\\/", "\\{1\\}", "\\.", "\\p{L}", "\\P{L}", "[\\p{Lu}_]", "\\p{Script=Greek}",
    "(a)(b)", "(?:a|b)c", "(?<word>ab)", "a(?=b)", "a(?!b)", "(?i:k)", "(?i:S)", "(?s:.)", "(?i:a(?-i:b))", "a{99999999999}",
  ]) {
    const written = safeRegex(typed), plain = new RegExp(typed, "u");
    for (const line of LINES) assert.equal(written.test(line), plain.test(line), `${typed} on ${JSON.stringify(line)}, written as ${written.source}`);
  }
});

test("only fixed pieces, numbers and names reach the engine", () => {
  assert.equal(safeRegex("(x|\\d)[a-c]{2,}?\\p{Lu}").source, "(?:\\u{78}|\\d)[\\u{61}-\\u{63}]{2,}?\\p{Lu}");
  assert.equal(safeRegex("(?<n>/)").source, "(?:\\u{2f})");
});

test("what the engine refuses is refused as not a valid regular expression", () => {
  for (const typed of [
    "(", ")", "(a", "a)", "[", "[a", "[z-a]", "[\\d-a]", "[a-\\d]", "*", "a**", "+a", "?", "{", "}", "]", "a{2,1}", "a{,3}", "^*", "\\b+", "(?=a)*", "(?", "(?x:a)", "(?-:a)", "(?ii:a)", "(?<1>a)", "(?<n", "\\",
    "\\a", "\\-", "\\k", "\\01", "\\c1", "\\x4", "\\u006", "\\u{}", "\\u{110000}", "\\pL", "\\p{}", "\\p{Nope}", "\\p{L|a}", "[\\1]", "[\\B]", "[\\k]",
  ]) {
    assert.throws(() => new RegExp(typed, "u"), SyntaxError, typed);
    assert.equal(outcome(typed), "The pattern is not a valid regular expression.", typed);
  }
});

test("a slow pattern is refused in every spelling of its characters", () => {
  for (const typed of [".*a.*b", ".*\\x61.*b", ".*\\u{61}.*[b]", "(?<n>.*)a.*b", "(?i:.*a.*b)"]) assert.match(outcome(typed), /which can make matching very slow/, typed);
  assert.match(outcome("(a)\\1"), /has a backreference/);
  assert.match(outcome("(?<=a)b"), /has a lookbehind/);
});

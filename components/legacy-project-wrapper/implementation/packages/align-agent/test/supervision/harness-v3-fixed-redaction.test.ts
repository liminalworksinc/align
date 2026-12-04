import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalizeFixedFixture } from "../../src/supervision/redaction/fixed-fixture.ts";

const source = { format: "fixed_fixture_text_v1", instruction: "compare fixture color.",
  snapshot: "blue square [fixture-private:sample] green circle.", question: "example shape?" };
const refused = { status: "refused", reason: "unsupported_or_uncertain" };

test("redacts source-local fixture markers, then freezes and hashes exact canonical UTF-8", () => {
  const { snapshot, ...rest } = source;
  const a = canonicalizeFixedFixture(source);
  const b = canonicalizeFixedFixture({ snapshot, ...rest });
  assert.deepEqual(a, b);
  assert.equal(a.status, "canonical");
  if (a.status !== "canonical") return;
  assert.equal(a.canonicalUtf8, '{"format":"fixed_fixture_text_v1","instruction":"compare fixture color.","snapshot":"blue square [redacted] green circle.","question":"example shape?"}');
  assert.equal(a.redactionCount, 1);
  assert.equal(a.exactBytes.sha256, createHash("sha256").update(a.canonicalUtf8).digest("hex"));
  assert.equal(a.exactBytes.byteLength, Buffer.byteLength(a.canonicalUtf8));
  assert.equal(Object.isFrozen(a), true);
  assert.equal(Object.isFrozen(a.exactBytes), true);
  assert.equal(a.canonicalUtf8.includes("sample"), false);
});

test("threshold is strictly more than half of original code points, not UTF-16 units/JSON/placeholder size", () => {
  const marker = "[fixture-private:x]";
  const base = { format: source.format, instruction: "🟦", snapshot: marker, question: ".".repeat(marker.length - 1) };
  assert.equal(canonicalizeFixedFixture(base).status, "canonical");
  assert.deepEqual(canonicalizeFixedFixture({ ...base, question: base.question.slice(1) }),
    { status: "refused", reason: "mostly_redacted" });
  assert.equal(canonicalizeFixedFixture({ ...base, question: base.question + "." }).status, "canonical");
});

test("unknown tokens, missing or extra sources, unsupported formats and out-of-bounds input refuse without echoing", () => {
  for (const input of [null, [], Buffer.from("fixture"), { ...source, format: "text" }, { ...source, snapshot: null },
    { ...source, snapshot: "unknown" }, { ...source, snapshot: "[fixture-private:]" },
    { ...source, snapshot: "cafe\u0301" }, { ...source, snapshot: "\ufeffblue" }, { ...source, snapshot: "\ud800" },
    { ...source, snapshot: "fixture\r\n" }, { ...source, snapshot: ".".repeat(8193) },
    { ...source, snapshot: ".".repeat(8150) }, { ...source, extra: "fixture" }]) {
    assert.deepEqual(canonicalizeFixedFixture(input), refused);
  }
  let read = false;
  const untrusted = { ...source, get question() { read = true; return "fixture"; } };
  assert.deepEqual(canonicalizeFixedFixture(untrusted), refused);
  assert.equal(read, false);
});

test("snapshot changes change the candidate bytes/digest without touching originals", () => {
  const input = { ...source, question: "café?" };
  const a = canonicalizeFixedFixture(input);
  const b = canonicalizeFixedFixture({ ...input, question: "🟦?" });
  assert.equal(a.status, "canonical");
  assert.equal(b.status, "canonical");
  if (a.status !== "canonical" || b.status !== "canonical") return;
  assert.notEqual(a.exactBytes.sha256, b.exactBytes.sha256);
  assert.ok(a.exactBytes.byteLength > a.canonicalUtf8.length);
  assert.equal(input.question, "café?");
});

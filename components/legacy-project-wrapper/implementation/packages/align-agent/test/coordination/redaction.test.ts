import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalJsonBytes, redactAndDigest } from "../../src/supervision/coordination/redaction.ts";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const fixturePadding = "A deliberately fictional document about a bench painted blue; no real credentials are present. ".repeat(8);

function prepared(input: unknown) {
  const result = redactAndDigest(input);
  assert.equal(result.status, "redacted");
  return result;
}

test("RFC 8785 section 3.2 serialization sample and Appendix B number vectors", () => {
  const sample = {
    numbers: [333333333.33333329, 1e30, 4.50, 2e-3, 1e-27],
    string: '\u20ac$\u000f\nA\'B"\\"/',
    literals: [null, true, false],
  };
  const expected = String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\"/"}`;
  assert.equal(decode(canonicalJsonBytes(sample)), expected);
  const vectors = [
    ["0000000000000000", "0"], ["8000000000000000", "0"], ["0000000000000001", "5e-324"],
    ["8000000000000001", "-5e-324"], ["7fefffffffffffff", "1.7976931348623157e+308"],
    ["4340000000000000", "9007199254740992"], ["44b52d02c7e14af6", "1e+23"],
    ["444b1ae4d6e2ef4f", "999999999999999900000"], ["3eb0c6f7a0b5ed8d", "0.000001"],
  ];
  for (const [bits, expectedText] of vectors) {
    assert.equal(decode(canonicalJsonBytes(Buffer.from(bits, "hex").readDoubleBE())), expectedText, bits);
  }
});

test("RFC 8785 raw UTF-16 sorting, unchanged Unicode, and exact UTF-8 SHA-256", () => {
  const sample = { "€": "Euro Sign", "\r": "Carriage Return", "דּ": "Hebrew Letter Dalet With Dagesh", "1": "One",
    "😀": "Emoji: Grinning Face", "\u0080": "Control", "ö": "Latin Small Letter O With Diaeresis" };
  const expected = '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}';
  assert.deepEqual(canonicalJsonBytes(sample), new TextEncoder().encode(expected));
  assert.equal(decode(canonicalJsonBytes({ 2: 2, 10: 10, nested: [{ "é": 1, "e\u0301": 2 }] })),
    '{"10":10,"2":2,"nested":[{"é":2,"é":1}]}');
  assert.equal(prepared({}).sha256, "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  const result = prepared(sample);
  assert.equal(result.sha256, createHash("sha256").update(expected, "utf8").digest("hex"));
});

test("synthetic text corpus redacts tokens, email, private keys, env values and high entropy", () => {
  const corpus = [
    ["contact sample.author@example.invalid for the test", "contact [redacted] for the test"],
    ["contact tést@éxample.invalid for the test", "contact [redacted] for the test"],
    ["synthetic ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "synthetic [redacted]"],
    ["synthetic sk-proj-aaaaaaaaaaaaaaaaaa-", "synthetic [redacted]"],
    ["synthetic xoxb-1234567890-111111", "synthetic [redacted]"],
    ["synthetic AKIAAAAAAAAAAAAAAAAA", "synthetic [redacted]"],
    ["synthetic eyJabcdefg.abcdefgh.hijklmno", "synthetic [redacted]"],
    ["Bearer sample-fixture", "Bearer [redacted]"],
    ["export FIXTURE_VALUE = \"test phrase\" # test", "export FIXTURE_VALUE = [redacted]"],
    ["FIXTURE_VALUE=\"fake\nline\"\npublic notes", "FIXTURE_VALUE=[redacted]\npublic notes"],
    ["FIXTURE_VALUE=\"unterminated\nfake line\\", "FIXTURE_VALUE=[redacted]"],
    ["-----BEGIN RSA PRIVATE KEY-----\nFAKE TEST ONLY\n-----END RSA PRIVATE KEY-----", "[redacted]"],
    ["-----BEGIN PRIVATE KEY-----\nFAKE AND TRUNCATED\n", "[redacted]"],
    ["entropy aB3dE5fG7hI9jK1lM2nO4pQ6rS8tU0vW", "entropy [redacted]"],
  ];
  for (const [raw, expected] of corpus) {
    const source = { text: raw, padding: fixturePadding };
    const result = prepared(source);
    assert.equal(result.redactionCount, 1);
    assert.deepEqual(result.canonicalBytes, canonicalJsonBytes({ text: expected, padding: fixturePadding }));
    assert.deepEqual(prepared({ padding: fixturePadding, text: raw }), result);
    assert.equal(source.text, raw, "never mutate the caller's source");
  }
  const benign = { text: "The bench is blue and aaaaaaaa-aaaaaaaa-aaaaaaaa is a boring fixture label." };
  assert.deepEqual(prepared(benign).canonicalBytes, canonicalJsonBytes(benign));
});

test("the >50% decision uses union of original code points, not replacement or JSON length", () => {
  const email = "a@b.invalid";
  const padding = "😀".repeat(email.length);
  const half = prepared(`${email}${padding}`);
  assert.equal(decode(half.canonicalBytes), JSON.stringify(`[redacted]${padding}`));
  assert.deepEqual(redactAndDigest(`${email}${padding.slice(2)}`), {
    status: "refused", reason: "mostly_redacted", redactionCount: 1,
  });
  assert.deepEqual(redactAndDigest([[[['\u0000', email]]]]), {
    status: "refused", reason: "mostly_redacted", redactionCount: 1,
  });
  const overlap = prepared({ text: `X="${email}"`, pad: " ".repeat(email.length) });
  assert.equal(overlap.redactionCount, 1);
  assert.deepEqual(overlap.canonicalBytes, canonicalJsonBytes({ text: "X=[redacted]", pad: " ".repeat(email.length) }));
});

test("property names are inspected without collisions or prototype mutation", () => {
  const input = Object.assign(Object.create(null), { "a@b.invalid": "benign note", note: fixturePadding });
  const result = prepared(input);
  assert.equal(result.redactionCount, 1);
  assert.deepEqual(result.canonicalBytes, canonicalJsonBytes({ "[redacted]": "benign note", note: fixturePadding }));
  assert.equal(decode(canonicalJsonBytes({ ["__proto__"]: null })), '{"__proto__":null}');
  assert.deepEqual(redactAndDigest({ "a@b.invalid": "a", "c@d.invalid": "b", padding: fixturePadding }), {
    status: "refused", reason: "unsupported_data", redactionCount: 0,
  });
});

test("unsupported or lossy data fail closed without reading getters or proxy traps", () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  const sparse = new Array(2);
  const extraArrayProperty = Object.assign([1], { other: 2 });
  let effects = 0;
  const getter = { get value() { effects++; return "not read"; } };
  const proxy = new Proxy({}, { ownKeys() { effects++; return []; } });
  const hidden = Object.defineProperty({}, "hidden", { value: "not inspected" });
  const nested = Array.from({ length: 70 }).reduce((value: unknown) => [value], null);
  for (const value of [undefined, NaN, Infinity, -Infinity, 0n, new Date(0), new Uint8Array(0), new Map(),
    new String("boxed"), Object.create({ inherited: true }), { toJSON() { effects++; return null; } },
    { [Symbol("not JSON")]: 1 }, { nested: [undefined] }, "\uD800", { "\uDC00": 1 }, sparse, extraArrayProperty,
    cyclic, getter, proxy, hidden, nested, "x".repeat(256 * 1024 + 1), new Array(16_384).fill(null)]) {
    assert.throws(() => canonicalJsonBytes(value), { message: "unsupported_data" });
    assert.deepEqual(redactAndDigest(value), { status: "refused", reason: "unsupported_data", redactionCount: 0 });
  }
  assert.equal(effects, 0);
});

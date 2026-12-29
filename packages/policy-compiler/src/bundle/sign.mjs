// Signing profiles and signed statements. This is NOT a FIPS 140 validated module. Ed25519 comes from Node's OpenSSL.
// ML-DSA-65 (FIPS 204) comes from Node where Node has it (24 and later), else from @noble/post-quantum, which is
// JavaScript and cannot promise constant-time signing.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { canonical, fields, isObj, isTime, readCanonical, refuse } from "./canonical.mjs";

const ED = "ed25519";
const PQ = "ml-dsa-65";
// rank says which profile is stronger. A move to a lower rank is a downgrade.
export const PROFILES = {
  classical: { rank: 1, algs: [ED] },
  "post-quantum": { rank: 2, algs: [PQ] },
  hybrid: { rank: 3, algs: [ED, PQ] },
};
export const rank = (p) => (Object.hasOwn(PROFILES, p) ? PROFILES[p].rank : refuse("profile", `unknown signing profile "${p}"`));

const hex = (b) => Buffer.from(b).toString("hex");
const raw = (h) => Buffer.from(h, "hex");
const der = { edPriv: raw("302e020100300506032b657004220420"), edPub: raw("302a300506032b6570032100"), pqPriv: raw("3034020100300b060960864801650304031204228020"), pqPub: raw("308207b2300b0609608648016503040312038207a100") };
const priv = (prefix, seed) => createPrivateKey({ key: Buffer.concat([prefix, raw(seed)]), format: "der", type: "pkcs8" });
const pub = (prefix, key) => createPublicKey({ key: Buffer.concat([prefix, raw(key)]), format: "der", type: "spki" });

export const nativePq = (() => {
  try {
    generateKeyPairSync("ml-dsa-65");
    return true;
  } catch {
    return false;
  }
})();

const ALGS = {
  [ED]: {
    publicBytes: 32,
    signatureBytes: 64,
    publicOf: (seed) => hex(createPublicKey(priv(der.edPriv, seed)).export({ format: "der", type: "spki" }).subarray(-32)),
    sign: (seed, m) => nodeSign(null, m, priv(der.edPriv, seed)),
    verify: (key, m, s) => nodeVerify(null, m, pub(der.edPub, key), s),
  },
  [PQ]: {
    publicBytes: 1952,
    signatureBytes: 3309,
    publicOf: (seed) => hex(ml_dsa65.keygen(raw(seed)).publicKey),
    sign: (seed, m) => (nativePq ? nodeSign(null, m, priv(der.pqPriv, seed)) : ml_dsa65.sign(m, ml_dsa65.keygen(raw(seed)).secretKey)),
    verify: (key, m, s) => (nativePq ? nodeVerify(null, m, pub(der.pqPub, key), s) : ml_dsa65.verify(s, m, raw(key))),
  },
};

// ---- Keys. A key file holds one signer: an approver, or a builder. Private parts are 32-byte seeds.
export function newKey(id, role) {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id ?? "")) refuse("invalid", "a signer id is 1 to 64 letters, digits, dots, dashes or underscores");
  if (role !== "approver" && role !== "builder") refuse("invalid", "a role is approver or builder");
  const algs = Object.fromEntries([ED, PQ].map((a) => [a, hex(randomBytes(32))]));
  // OPA checks its own bundle signature, which has no post-quantum form, so that signature has a key of its own.
  return { format: "align-key/1", id, role, seeds: role === "builder" ? { ...algs, opa: hex(randomBytes(32)) } : algs };
}
export const publicKeys = (key) => Object.fromEntries(Object.entries(key.seeds).map(([a, s]) => [a, ALGS[a === "opa" ? ED : a].publicOf(s)]));
export const saveKey = (file, key) => writeFileSync(file, `${canonical(key)}\n`, { mode: 0o600, flag: "wx" });
export function readKey(file, role) {
  if (statSync(file).mode & 0o077) refuse("key", "the private key file can be read by other users. Run chmod 600 on it");
  const k = JSON.parse(readFileSync(file, "utf8"));
  if (k?.format !== "align-key/1" || !isObj(k.seeds)) refuse("key", "this is not a key file");
  if (k.role !== role) refuse("key", `this needs ${role === "approver" ? "an approver" : "a builder"} key, not a key for the role ${k.role}`);
  return k;
}
export function opaPublicPem(key) {
  return pub(der.edPub, key).export({ format: "pem", type: "spki" });
}
export const rawSign = (seed, m) => ALGS[ED].sign(seed, m);
export const rawVerify = (key, m, s) => ALGS[ED].verify(key, m, s);

// ---- Trust: whose signatures count, and which profiles are accepted.
export function checkTrust(t) {
  fields(t, ["approvers", "builders", "accept", "evidence"], "trust");
  if (!Array.isArray(t.accept) || !t.accept.length || new Set(t.accept).size !== t.accept.length) refuse("invalid", "trust.accept must list different signing profiles");
  t.accept.forEach(rank);
  if (t.evidence !== "required" && t.evidence !== "optional") refuse("invalid", "trust.evidence must be required or optional");
  const seen = new Set();
  for (const [role, algs] of [["approvers", [ED, PQ]], ["builders", [ED, PQ, "opa"]]]) {
    if (!isObj(t[role]) || !Object.keys(t[role]).length) refuse("invalid", `trust.${role} must name at least one signer`);
    for (const [id, keys] of Object.entries(t[role])) {
      fields(keys, algs, `${role} ${id}`);
      for (const a of algs) {
        const n = a === "opa" ? 32 : ALGS[a].publicBytes;
        if (typeof keys[a] !== "string" || !/^[0-9a-f]+$/.test(keys[a]) || keys[a].length !== n * 2) refuse("invalid", `${role} ${id} has a bad ${a} key`);
        // The approver and the builder must be two parties, so no key may serve twice.
        if (seen.has(keys[a])) refuse("invalid", "the same key appears twice in the trust file");
        seen.add(keys[a]);
      }
    }
  }
  return t;
}
export const makeTrust = ({ approvers, builders, accept, evidence = "optional" }) =>
  checkTrust({ approvers: Object.fromEntries(approvers.map((k) => [k.id, publicKeys(k)])), builders: Object.fromEntries(builders.map((k) => [k.id, publicKeys(k)])), accept, evidence });

// ---- Signed statements: {payload, signatures}. The payload names its kind, profile and signer, so none of them can be
// swapped, and a hybrid statement cannot be cut down to a classical one.
const message = (payload) => Buffer.from(`align-policy-bundle/1\u0000${canonical(payload)}`);
export function signStatement(key, profile, body) {
  rank(profile);
  const payload = { ...body, profile, role: key.role, signer: key.id };
  const m = message(payload);
  return Buffer.from(canonical({ payload, signatures: Object.fromEntries(PROFILES[profile].algs.map((a) => [a, hex(ALGS[a].sign(key.seeds[a], m))])) }));
}
export function verifyStatement(bytes, { trust, role, kind, names }) {
  const what = `the ${kind} statement`;
  const s = fields(readCanonical(bytes, what), ["payload", "signatures"], what);
  const p = fields(s.payload, [...names, "kind", "at", "profile", "role", "signer"], what);
  if (p.kind !== kind || p.role !== role) refuse("signature", `${what} was signed for another purpose`);
  if (!isTime(p.at)) refuse("invalid", `${what} has no time`);
  if (!trust.accept.includes(p.profile)) refuse("downgrade", `${what} uses the signing profile "${p.profile}", which is not accepted here`);
  const list = trust[`${role}s`];
  const keys = typeof p.signer === "string" && Object.hasOwn(list, p.signer) ? list[p.signer] : refuse("signature", `${what} was signed by someone who is not a trusted ${role}`);
  const algs = PROFILES[p.profile].algs;
  fields(s.signatures, algs, "signatures");
  const m = message(p);
  for (const a of algs) {
    const sig = s.signatures[a];
    let good = false;
    try {
      good = typeof sig === "string" && /^[0-9a-f]+$/.test(sig) && sig.length === ALGS[a].signatureBytes * 2 && ALGS[a].verify(keys[a], m, raw(sig)) === true;
    } catch {
      good = false;
    }
    if (!good) refuse("signature", `the ${a} signature on ${what} is not valid`);
  }
  return p;
}

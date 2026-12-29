// Builds and verifies a bundle: the approved rule set, all compiled artifacts, a manifest, an approval by one party and
// a signature by another. A bundle is a set of named byte strings, stored as a tar file. Its name is the hash of its manifest.
import { gunzipSync, gzipSync } from "node:zlib";
import { compile, ENGINES } from "../compile.mjs";
import { load } from "../model.mjs";
import { canonical, fields, isHash, isTime, readCanonical, refuse, sha256 } from "./canonical.mjs";
import { compilerId, probeEngines } from "./host.mjs";
import { rank, rawSign, rawVerify, signStatement, verifyStatement } from "./sign.mjs";
import { readTar, writeTar } from "./tar.mjs";

export const ARTIFACTS = ["cedar.adapter.mjs", "policy.cedar", "policy.cedarschema", "policy.mjs", "policy.py", "policy.rego", "policy.sql"];
export const HASHED = [...ARTIFACTS, "ruleset.json"];
export const FILES = [...HASHED, "approval.json", "manifest.json", "opa.tar.gz", "signatures.json"].sort();
const SKEW = 300;
export const seconds = () => Math.floor(Date.now() / 1000);

export const ruleSetBytes = (ruleSet) => Buffer.from(canonical(ruleSet));
const provenance = (ruleSet) => [
  ...ruleSet.rules.map((r) => ({ id: r.id, source: r.source ?? null })),
  ...(ruleSet.machines ?? []).map((m) => ({ id: `machine:${m.id}`, source: null })),
];

// ---- Approval. The approver signs the hash of the whole rule set, so any later change needs a new approval.
const APPROVAL = ["ruleset", "name", "version"];
export function approve(ruleSet, key, { profile, at = seconds() }) {
  load(ruleSet);
  return signStatement(key, profile, { kind: "approval", ruleset: sha256(ruleSetBytes(ruleSet)), name: ruleSet.name, version: ruleSet.version, at });
}

// ---- OPA's own bundle format, with OPA's own signature inside.
const b64 = (x) => Buffer.from(x).toString("base64url");
function opaClaims(files) {
  return canonical({ files: Object.entries(files).map(([name, data]) => ({ name, hash: sha256(data), algorithm: "SHA-256" })) });
}
function opaFiles(rego, hash) {
  return { ".manifest": Buffer.from(canonical({ revision: hash, rego_version: 1, roots: ["align/policy"] })), "policy.rego": rego };
}
function opaBundle(rego, hash, seed) {
  const files = opaFiles(rego, hash);
  const body = `${b64(canonical({ alg: "EdDSA", typ: "JWT" }))}.${b64(opaClaims(files))}`;
  const token = `${body}.${b64(rawSign(seed, Buffer.from(body)))}`;
  return gzipSync(writeTar({ ...files, ".signatures.json": Buffer.from(canonical({ signatures: [token] })) }), { level: 6 });
}
function checkOpa(gz, rego, hash, key) {
  let inner;
  try {
    inner = readTar(gunzipSync(gz, { maxOutputLength: rego.length + 65536 }));
  } catch {
    refuse("tampered", "the OPA bundle inside is damaged");
  }
  const want = opaFiles(rego, hash);
  fields(inner, [...Object.keys(want), ".signatures.json"], "the OPA bundle");
  for (const [f, data] of Object.entries(want)) if (!inner[f].equals(data)) refuse("tampered", `the OPA bundle holds another ${f} than the bundle around it`);
  const [h, c, s] = String(readCanonical(inner[".signatures.json"], "the OPA signature").signatures?.[0]).split(".");
  if (c !== b64(opaClaims(want)) || !rawVerify(key, Buffer.from(`${h}.${c}`), Buffer.from(s ?? "", "base64url"))) refuse("signature", "the signature inside the OPA bundle is not valid");
}

// ---- Build. The same inputs give the same bytes, apart from the times and the signatures.
export async function buildBundle({ ruleSet, approval, trust, builder, profile, previous = null, issuedAt = seconds(), days = 90, evidence = null, engines = null }) {
  const bytes = ruleSetBytes(ruleSet);
  // The approval is checked before anything is compiled.
  const p = checkApproval(approval, trust, sha256(bytes), profile);
  if (p.at > issuedAt + SKEW) refuse("approval", "the approval is dated after the bundle");
  const { files: compiled } = compile(JSON.parse(bytes));
  const files = { "ruleset.json": bytes, "approval.json": approval };
  for (const f of ARTIFACTS) files[f] = Buffer.from(compiled[f] ?? refuse("invalid", `the compiler did not write ${f}`));
  const host = engines ?? Object.fromEntries(Object.entries(await probeEngines(ENGINES)).map(([e, h]) => [e, h.id ?? refuse("engine_changed", `${e} does not run here: ${h.missing}`)]));
  const manifest = {
    format: "align-bundle/1",
    name: ruleSet.name,
    version: ruleSet.version,
    sequence: previous ? previous.sequence + 1 : 1,
    previous: previous ? previous.bundle : null,
    issued_at: issuedAt,
    expires_at: issuedAt + days * 86400,
    profile,
    ruleset: sha256(bytes),
    files: Object.fromEntries(HASHED.map((f) => [f, { sha256: sha256(files[f]), size: files[f].length }])),
    compiler: compilerId(),
    engines: host,
    rules: provenance(ruleSet),
    evidence,
  };
  files["manifest.json"] = Buffer.from(canonical(manifest));
  const hash = sha256(files["manifest.json"]);
  files["opa.tar.gz"] = opaBundle(files["policy.rego"], hash, builder.seeds.opa);
  files["signatures.json"] = signStatement(builder, profile, { kind: "bundle", manifest: hash, approval: sha256(files["approval.json"]), opa: sha256(files["opa.tar.gz"]), at: issuedAt });
  verifyBundle(files, trust, { now: issuedAt });
  return { hash, files, manifest };
}

function checkApproval(bytes, trust, ruleset, profile) {
  const p = verifyStatement(bytes, { trust, role: "approver", kind: "approval", names: APPROVAL });
  if (p.ruleset !== ruleset) refuse("approval", "the rule set is not the one that was approved. It needs a new approval");
  if (rank(p.profile) < rank(profile)) refuse("downgrade", `the approval uses "${p.profile}", which is weaker than the bundle's "${profile}"`);
  return p;
}

const MANIFEST = ["format", "name", "version", "sequence", "previous", "issued_at", "expires_at", "profile", "ruleset", "files", "compiler", "engines", "rules", "evidence"];
// Checks everything about a bundle that does not depend on a store. Throws a BundleError, or gives the facts a store needs.
// Signatures come first: nothing else in an unsigned bundle is read.
export function verifyBundle(files, trust, { now = seconds(), hash: wanted, recompile = false, ignoreTime = false } = {}) {
  fields(files, FILES, "a bundle");
  const s = verifyStatement(files["signatures.json"], { trust, role: "builder", kind: "bundle", names: ["manifest", "approval", "opa"] });
  const hash = sha256(files["manifest.json"]);
  if (wanted && hash !== wanted) refuse("tampered", "this is not the bundle that was asked for");
  if (s.manifest !== hash) refuse("tampered", "manifest.json is not the one that was signed");
  if (s.approval !== sha256(files["approval.json"])) refuse("tampered", "approval.json is not the one that was signed");
  if (s.opa !== sha256(files["opa.tar.gz"])) refuse("tampered", "opa.tar.gz is not the one that was signed");
  const m = fields(readCanonical(files["manifest.json"], "manifest.json"), MANIFEST, "the manifest");
  if (m.format !== "align-bundle/1") refuse("invalid", "unknown bundle format");
  if (m.profile !== s.profile) refuse("downgrade", "the manifest names another signing profile than the signature");
  if (!Number.isSafeInteger(m.sequence) || m.sequence < 1 || !(m.previous === null ? m.sequence === 1 : isHash(m.previous) && m.sequence > 1)) refuse("invalid", "the manifest has a bad sequence or previous bundle");
  if (!isTime(m.issued_at) || !isTime(m.expires_at) || m.expires_at <= m.issued_at) refuse("invalid", "the manifest has bad times");
  fields(m.files, HASHED, "manifest.files");
  for (const f of HASHED) if (files[f].length !== m.files[f].size || sha256(files[f]) !== m.files[f].sha256) refuse("tampered", `${f} is not the file that was signed`);
  if (m.ruleset !== m.files["ruleset.json"].sha256) refuse("tampered", "the manifest names two rule sets");
  const a = checkApproval(files["approval.json"], trust, m.ruleset, m.profile);
  const ruleSet = readCanonical(files["ruleset.json"], "ruleset.json");
  if (ruleSet.name !== m.name || ruleSet.version !== m.version || a.name !== m.name || a.version !== m.version || canonical(provenance(ruleSet)) !== canonical(m.rules)) refuse("tampered", "the manifest does not describe its rule set");
  checkOpa(files["opa.tar.gz"], files["policy.rego"], hash, trust.builders[s.signer].opa);
  if (recompile) {
    if (compilerId().source_sha256 !== m.compiler.source_sha256) refuse("compiler", "this bundle was made by another version of the compiler, so it cannot be compiled again here");
    const again = compile(ruleSet).files;
    for (const f of ARTIFACTS) if (!files[f].equals(Buffer.from(again[f]))) refuse("tampered", `${f} is not what the compiler makes from the approved rule set`);
  }
  const meta = {
    bundle: hash, name: m.name, version: m.version, ruleset: m.ruleset, sequence: m.sequence, previous: m.previous, profile: m.profile,
    issued_at: m.issued_at, expires_at: m.expires_at, approved_at: a.at, approver: a.signer, builder: s.signer, evidence: m.evidence !== null && m.evidence.verdict === "match",
  };
  if (!ignoreTime) checkTimes(meta, now);
  return { hash, manifest: m, ruleSet, meta };
}
export function checkTimes(meta, now) {
  if (meta.issued_at > now + SKEW) refuse("expired", "the bundle is dated in the future");
  if (meta.expires_at <= now) refuse("expired", "the bundle has expired");
}

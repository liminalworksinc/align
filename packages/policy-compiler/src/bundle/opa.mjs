// Asks the real `opa` program to check the signature on the OPA bundle and load it. Set OPA to its path if it is not on PATH.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opaPublicPem } from "./sign.mjs";

export function opaEval(gz, publicKey, input) {
  const dir = mkdtempSync(join(tmpdir(), "polc-opa-"));
  try {
    writeFileSync(join(dir, "bundle.tar.gz"), gz);
    writeFileSync(join(dir, "key.pem"), opaPublicPem(publicKey));
    const opa = (args, stdin) => spawnSync(process.env.OPA || "opa", args, { input: stdin, encoding: "utf8", maxBuffer: 1 << 26 });
    // `opa build` checks the signature with the key. `opa eval` has no key option, so it only loads and answers.
    const checked = opa(["build", "--bundle", join(dir, "bundle.tar.gz"), "--verification-key", join(dir, "key.pem"), "--signing-alg", "EdDSA", "--output", join(dir, "again.tar.gz")]);
    if (checked.error) return { accepted: false, missing: checked.error.code === "ENOENT", error: checked.error.message };
    if (checked.status !== 0) return { accepted: false, error: (checked.stderr || checked.stdout).trim().slice(0, 500) };
    const r = opa(["eval", "--format", "json", "--stdin-input", "--bundle", join(dir, "bundle.tar.gz"), "data.align.policy.result"], JSON.stringify(input));
    if (r.status !== 0) return { accepted: false, error: (r.stderr || r.stdout).trim().slice(0, 500) };
    return { accepted: true, result: JSON.parse(r.stdout).result?.[0]?.expressions?.[0]?.value };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

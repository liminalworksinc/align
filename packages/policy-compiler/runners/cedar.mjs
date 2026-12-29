// Runs Cedar artifacts in the real Cedar engine (its official WebAssembly build). Jobs as in js.mjs. The schema and the
// adapter are read from the artifact's own directory.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openCedar } from "../src/cedar-engine.mjs";
const require = createRequire(import.meta.url);
const WASM = "@cedar-policy/cedar-wasm/nodejs";
let cedar = require(WASM);
// After a crash the WebAssembly memory is not to be trusted, so the engine is loaded afresh.
const renew = (e) => {
  if (!(e instanceof WebAssembly.RuntimeError)) return;
  delete require.cache[require.resolve(WASM)];
  cedar = require(WASM);
};
let n = 0;

{
  for (const line of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
    const j = JSON.parse(line);
    let run;
    try {
      const near = (f) => (existsSync(join(dirname(j.artifact), f)) ? join(dirname(j.artifact), f) : join(j.fallback, f));
      const adapter = await import(`${pathToFileURL(resolve(near("cedar.adapter.mjs"))).href}?v=${n++}`);
      run = openCedar(cedar, readFileSync(j.artifact, "utf8"), readFileSync(near("policy.cedarschema"), "utf8"), adapter);
    } catch (e) {
      renew(e);
      writeFileSync(j.out, `${JSON.stringify({ loadError: String(e) })}\n`);
      continue;
    }
    const out = readFileSync(j.cases, "utf8").split("\n").filter(Boolean).map((c) => {
      try {
        return JSON.stringify(run(JSON.parse(c)));
      } catch (e) {
        renew(e);
        return JSON.stringify({ error: String(e) });
      }
    });
    writeFileSync(j.out, `${out.join("\n")}\n`);
  }
}

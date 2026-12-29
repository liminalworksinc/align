// Mark the CLI and hook entry points executable after tsc, and record the build's identity (dist/build.json): a hash of
// every built file, so `align` can tell when the hooks' copy in ALIGN_HOME/bin/current is another build of the same
// version (E2E-AGENT cycle 13 C13-1), and its writer generation (`WRITER_GEN`, ordered: which of two builds is newer,
// E2E-AGENT cycle 14).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
// fileURLToPath, not URL.pathname: a path with spaces arrives percent-encoded (%20) in the URL and the build then fails.
const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
for (const f of ["cli.js", "hook.js"]) fs.chmodSync(path.join(dist, f), 0o755);
const helperSrc = path.join(dist, "..", "native", "align-confirm-helper", ".build", "release", "align-confirm-helper");
if (fs.existsSync(helperSrc)) {
  const helperDst = path.join(dist, "native", "align-confirm-helper");
  fs.mkdirSync(path.dirname(helperDst), { recursive: true });
  fs.copyFileSync(helperSrc, helperDst);
  fs.chmodSync(helperDst, 0o755);
}
// A hook starts for every tool call, so what the step guard loads each time is one file: its own modules and the readers
// they need. What it loads only for some calls (guard-text.js, guard-built.js, look.js, ...) stays a file of its own.
const EACH_CALL = new Set(["./steps.js", "./guard.js", "./facts.js"]);
const guardFile = path.join(dist, "supervision", "step-guard", "hook.js");
await build({
  entryPoints: [guardFile],
  outfile: guardFile,
  allowOverwrite: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minifySyntax: true,
  minifyWhitespace: true,
  logLevel: "warning",
  plugins: [{ name: "rarely-loaded", setup: (b) => b.onResolve({ filter: /^\./ }, (a) => (a.kind === "dynamic-import" && !EACH_CALL.has(a.path) ? { path: a.path, external: true } : undefined)) }],
});
const files = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.isFile() && e.name.endsWith(".js")) files.push(p);
  }
};
walk(dist);
const h = crypto.createHash("sha256");
for (const f of files.map((f) => path.relative(dist, f).split(path.sep).join("/")).sort()) {
  h.update(`${f}\0`);
  h.update(fs.readFileSync(path.join(dist, f)));
  h.update("\0");
}
const version = JSON.parse(fs.readFileSync(path.join(dist, "..", "package.json"), "utf8")).version;
const { WRITER_GEN: gen } = await import(new URL("../dist/build.js", import.meta.url).href);
fs.writeFileSync(path.join(dist, "build.json"), JSON.stringify({ version, build: h.digest("hex").slice(0, 12), gen }) + "\n");

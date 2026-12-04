// Packages inert repository fixtures only. Does not install to a customization root.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const { GATE_PREVIEW_NAME, GATE_PREVIEW_FILES, inspectStagedGatePlugin } = await import("../dist/supervision/install/gate-doctor.js");
const { formatChecks } = await import("../dist/supervision/install/doctor.js");

const [action, label, ...rest] = process.argv.slice(2);
if (rest.length || !["stage", "doctor"].includes(action) || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(label ?? "")) {
  console.error("Usage after build: node scripts/stage-gate-plugin.mjs <stage|doctor> <staging-label>");
  process.exit(2);
}
const source = fileURLToPath(new URL(`../plugins/${GATE_PREVIEW_NAME}/`, import.meta.url));
const staging = path.join(dist, "fixture-plugins");
const dir = path.join(staging, label);
const output = path.join(dir, GATE_PREVIEW_NAME);
function requireDirectory(p) {
  if (!fs.lstatSync(p).isDirectory() || fs.realpathSync(p) !== p) throw new Error("Expected a canonical local staging directory.");
}
function ensureDirectory(p) {
  try { fs.mkdirSync(p, { mode: 0o700 }); }
  catch (err) { if (err.code !== "EEXIST") throw err; }
  requireDirectory(p);
}
function copy(src, dest) {
  if (!fs.lstatSync(src).isFile()) throw new Error("Expected a regular package source file.");
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
}
try {
  requireDirectory(path.resolve(dist));
  if (action === "stage") {
    ensureDirectory(staging);
    ensureDirectory(dir);
    fs.mkdirSync(output, { mode: 0o700 }); // refuse occupied outputs, never overwrite
    try {
      for (const name of ["plugin.json", "hooks.json", "README.md"]) copy(path.join(source, name), path.join(output, name));
      for (const file of GATE_PREVIEW_FILES) {
        const dest = path.join(output, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        copy(path.join(dist, file.slice("runtime/".length)), dest);
      }
      fs.writeFileSync(path.join(output, "runtime/package.json"), '{"type":"module"}\n', { flag: "wx", mode: 0o600 });
      if (inspectStagedGatePlugin(output).some(c => c.level === "fail")) throw new Error("Staged preview failed its checks.");
      console.log(output);
    } catch (err) {
      fs.rmSync(output, { recursive: true, force: true });
      throw err;
    }
  } else {
    requireDirectory(staging);
    requireDirectory(dir);
    const checks = inspectStagedGatePlugin(output);
    console.log(formatChecks(checks));
    if (checks.some(c => c.level === "fail")) process.exitCode = 1;
  }
} catch {
  console.error("Could not stage or inspect the repository fixture. Check the build and use an unoccupied staging label.");
  process.exitCode = 1;
}

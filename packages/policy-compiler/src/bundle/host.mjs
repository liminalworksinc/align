// Which engines this machine has, and which compiler this is. A bundle's evidence holds only for the engine versions it
// was checked with, so the versions go into the manifest and are compared again before anything runs.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { command } from "../engines.mjs";
import { refuse, sha256 } from "./canonical.mjs";

const HERE = fileURLToPath(new URL("../..", import.meta.url));
const at = (...p) => join(HERE, ...p);
// The programs around each engine: a change there can change an answer as much as a change of engine.
const RUNNER = {
  js: ["runners/js.mjs"],
  cedar: ["runners/cedar.mjs", "runners/cedar-cases.mjs", "runners/cedar-native/src/main.rs", "runners/cedar-native/Cargo.toml", "runners/cedar-native/Cargo.lock", "src/cedar-engine.mjs"],
  python: ["runners/run.py"],
  sql: ["runners/run.py"],
  rego: ["runners/rego/main.go", "runners/rego/go.mod", "runners/rego/go.sum"],
};
const runner = (e) => hashOf("src/engines.mjs", ...RUNNER[e]);
const hashOf = (...files) => sha256(files.map((f) => `${f} ${sha256(readFileSync(at(f)))}\n`).join(""));

export function compilerId() {
  const src = readdirSync(at("src")).filter((f) => f.endsWith(".mjs")).sort();
  return { version: JSON.parse(readFileSync(at("package.json"), "utf8")).version, source_sha256: hashOf(...src.map((f) => `src/${f}`)) };
}

const ask = (cmd, args) => JSON.parse(execFileSync(cmd, args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }));
const probes = {
  node() {
    const [version, path] = ask("node", ["-p", "JSON.stringify([process.versions.node, process.execPath])"]);
    return { version, pin: sha256(readFileSync(path)) };
  },
  python() {
    const [version, sqlite, path] = ask("python3", ["-I", "-c", "import json,platform,sqlite3,sys;print(json.dumps([platform.python_version(),sqlite3.sqlite_version,sys.executable]))"]);
    return { version, sqlite, pin: sha256(readFileSync(realpathSync(path))) };
  },
  // The native Cedar engine if this machine can build it, else the official WebAssembly build. engines.mjs decides which.
  cedar() {
    const [bin] = command("cedar");
    if (bin !== "node") {
      const b = readFileSync(bin);
      const lock = /name = "cedar-policy"\nversion = "([^"]+)"/.exec(readFileSync(at("runners/cedar-native/Cargo.lock"), "utf8"))?.[1];
      return { id: { kind: "native", cedar: lock ?? refuse("engine_changed", "the Cedar runner does not say which version it holds") }, pin: sha256(b) };
    }
    const dir = "node_modules/@cedar-policy/cedar-wasm";
    const files = readdirSync(at(dir, "nodejs")).sort().map((f) => `${dir}/nodejs/${f}`);
    return { id: { kind: "wasm", cedar: JSON.parse(readFileSync(at(dir, "package.json"), "utf8")).version, files: hashOf(...files) }, pin: "" };
  },
  opa() {
    const [bin] = command("rego");
    const b = readFileSync(bin);
    // Go writes the exact version of every module it linked into the program.
    const mark = Buffer.from("\ndep\tgithub.com/open-policy-agent/opa\t");
    const i = b.indexOf(mark);
    if (i < 0) refuse("engine_changed", "the OPA runner does not say which OPA version it holds");
    return { version: /^v[0-9A-Za-z.+-]+/.exec(b.toString("latin1", i + mark.length, i + mark.length + 60))?.[0] ?? "", pin: sha256(b) };
  },
};
// Gives {engine: {id, pin}}. id goes into the manifest and must be equal everywhere. pin is the hash of the program on
// this one machine, kept in the store, so that a swapped program with the same version number is noticed too.
export async function probeEngines(engines) {
  const seen = {};
  const get = async (k) => (seen[k] ??= await probes[k]());
  const out = {};
  for (const e of engines) {
    try {
      if (e === "js") {
        const n = await get("node");
        out[e] = { id: { node: n.version, runner: runner(e) }, pin: n.pin };
      } else if (e === "cedar") {
        const n = await get("node");
        const c = await get("cedar");
        out[e] = { id: { ...c.id, node: n.version, runner: runner(e) }, pin: sha256(`${n.pin} ${c.pin}`) };
      } else if (e === "python" || e === "sql") {
        const p = await get("python");
        out[e] = { id: { python: p.version, ...(e === "sql" ? { sqlite: p.sqlite } : {}), runner: runner(e) }, pin: p.pin };
      } else {
        const o = await get("opa");
        out[e] = { id: { opa: o.version, runner: runner(e) }, pin: o.pin };
      }
    } catch (err) {
      out[e] = { missing: String(err.message).split("\n")[0].slice(0, 200) };
    }
  }
  return out;
}
export function checkEngine(engine, host, manifest, pins) {
  const h = host[engine];
  if (!h || h.missing) refuse("engine_changed", `${engine} does not run on this machine: ${h?.missing ?? "not probed"}`);
  for (const [k, want] of Object.entries(manifest.engines[engine] ?? refuse("engine_changed", `the bundle was not checked with ${engine}`)))
    if (h.id[k] !== want) refuse("engine_changed", `${engine}: ${k} is ${h.id[k]}, but the bundle was built and checked with ${want}`);
  if (pins && pins[engine] !== h.pin) refuse("engine_changed", `${engine}: the engine program changed since this bundle was activated`);
}

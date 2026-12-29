// Runs artifacts in their real engines, in separate processes, spread over the processor cores.
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = fileURLToPath(new URL("..", import.meta.url));
const CACHE = join(HERE, ".cache");
// A built runner carries a digest of its source in its name, so a changed source is never answered by an old program.
const built = (name, dir, files) => {
  const h = createHash("sha256");
  for (const f of files) h.update(readFileSync(join(HERE, "runners", dir, f)));
  return join(CACHE, `${name}-${h.digest("hex").slice(0, 12)}`);
};
const REGO = built("rego-runner", "rego", ["main.go", "go.mod", "go.sum"]);
const CEDAR = built("cedar-runner", "cedar-native", ["src/main.rs", "Cargo.toml", "Cargo.lock"]);
let noCargo = false;

function build(program, cmd, args, dir, made) {
  mkdirSync(CACHE, { recursive: true });
  const r = spawnSync(cmd, args, { cwd: join(HERE, "runners", dir), encoding: "utf8" });
  if (r.error?.code === "ENOENT") return false;
  if (r.status !== 0) throw new Error(`cannot build ${dir}: ${r.stderr || r.error}`);
  // Move into place whole, so that another process never sees half a program.
  const part = `${program}.${process.pid}`;
  copyFileSync(made, part);
  renameSync(part, program);
  return true;
}

// The native Cedar engine, built on first use. Without a Rust toolchain the slower official WebAssembly build is used.
function nativeCedar() {
  if (existsSync(CEDAR)) return true;
  const target = join(CACHE, "target");
  if (!noCargo) noCargo = !build(CEDAR, "cargo", ["build", "--release", "--locked", "--target-dir", target], "cedar-native", join(target, "release", "cedar-runner"));
  return !noCargo;
}

// The program that runs an engine and its arguments: [command, args]. Builds it on first use.
export function command(engine) {
  if (engine === "js") return ["node", [join(HERE, "runners/js.mjs")]];
  if (engine === "cedar" && nativeCedar()) return [CEDAR, []];
  if (engine === "cedar" || engine === "cedar-wasm") return ["node", [join(HERE, "runners/cedar.mjs")]];
  if (engine === "python" || engine === "sql") return ["python3", ["-I", join(HERE, "runners/run.py"), engine]];
  if (engine !== "rego") throw new Error(`unknown engine "${engine}"`);
  const made = join(CACHE, `rego-build.${process.pid}`);
  if (!existsSync(REGO)) {
    if (!build(REGO, "go", ["build", "-o", made, "."], "rego", made)) throw new Error("the OPA runner needs Go");
    rmSync(made, { force: true });
  }
  return [REGO, []];
}

const start = (cmd, args, jobs, timeout) =>
  new Promise((done) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.stderr.on("data", (d) => (err += d));
    p.stdin.on("error", () => {});
    p.on("error", (e) => (err += e));
    p.on("close", () => (clearTimeout(t), done(err)));
    p.stdin.end(jobs.map((j) => `${JSON.stringify(j)}\n`).join(""));
  });

// Runs each Cedar job's cases through its adapter, in pieces spread over the cores, and points the job at the schema.
async function adapt(jobs, workers, timeout) {
  const pieces = [];
  for (const j of jobs) {
    const lines = readFileSync(j.cases, "utf8").split("\n").filter(Boolean);
    const size = 2000;
    j.pieces = [];
    for (let at = 0; at === 0 || at < lines.length; at += size) {
      const cases = `${j.cases}.${j.pieces.length}`;
      writeFileSync(cases, `${lines.slice(at, at + size).join("\n")}\n`);
      j.pieces.push({ artifact: j.artifact, fallback: j.fallback, cases, out: `${cases}.cedar` });
    }
    pieces.push(...j.pieces);
  }
  const lanes = Array.from({ length: Math.min(workers, pieces.length) }, () => []);
  pieces.forEach((p, i) => lanes[i % lanes.length].push(p));
  const errors = await Promise.all(lanes.map((l) => start("node", [join(HERE, "runners/cedar-cases.mjs")], l, timeout)));
  for (const j of jobs) {
    if (j.pieces.some((p) => !existsSync(p.out))) throw new Error(`the Cedar adapter stopped: ${errors.join("").slice(0, 500)}`);
    const own = join(dirname(j.artifact), "policy.cedarschema");
    Object.assign(j, { policies: j.artifact, schema: existsSync(own) ? own : join(j.fallback, "policy.cedarschema"), cases: j.pieces.map((p) => p.out) });
  }
}

// tasks: [{artifact: path, cases: [text], fallback: directory}]. Gives, per task, a list of {result, fired} or {error}.
// A task whose artifact does not load gives {loadError}.
export async function runAll(engine, tasks, { timeout = 600_000, workers = availableParallelism() } = {}) {
  const [cmd, args] = command(engine);
  const one = engine === "rego" || cmd === CEDAR; // these spread the cases over the cores themselves
  const dir = mkdtempSync(join(tmpdir(), "polc-"));
  try {
    const jobs = [];
    tasks.forEach((t, i) => {
      const size = tasks.length >= workers || one ? Math.max(1, t.cases.length) : Math.max(500, Math.ceil(t.cases.length / workers));
      for (let at = 0; at === 0 || at < t.cases.length; at += size) {
        const job = { task: i, artifact: t.artifact, fallback: t.fallback, cases: join(dir, `${jobs.length}.in`), out: join(dir, `${jobs.length}.out`), n: Math.min(size, t.cases.length - at) };
        writeFileSync(job.cases, "");
        // In pieces, because one text in Node cannot pass about 500 MB.
        for (let k = at; k < Math.min(at + size, t.cases.length); k += 5000) appendFileSync(job.cases, `${t.cases.slice(k, Math.min(k + 5000, at + size)).join("\n")}\n`);
        jobs.push(job);
      }
    });
    if (cmd === CEDAR) await adapt(jobs, workers, timeout);
    const lanes = Array.from({ length: one ? 1 : Math.min(workers, jobs.length) }, () => []);
    jobs.forEach((j, i) => lanes[i % lanes.length].push(j));
    const errors = await Promise.all(lanes.map((l) => start(cmd, args, l, timeout)));
    const out = tasks.map(() => []);
    for (const [i, j] of jobs.entries()) {
      if (!existsSync(j.out)) {
        out[j.task] = { loadError: `the engine stopped: ${errors[i % lanes.length].slice(0, 500)}` };
        continue;
      }
      if (out[j.task].loadError || !j.n) continue;
      const rows = readFileSync(j.out, "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x));
      if (rows[0]?.loadError) out[j.task] = rows[0];
      else for (const r of rows) out[j.task].push(r);
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

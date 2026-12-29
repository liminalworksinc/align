// Runs artifacts in their real engines, in separate processes, spread over the processor cores.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = fileURLToPath(new URL("..", import.meta.url));
const REGO = join(HERE, ".cache", "rego-runner");

function command(engine) {
  if (engine === "js") return ["node", [join(HERE, "runners/js.mjs")]];
  if (engine === "cedar") return ["node", [join(HERE, "runners/cedar.mjs")]];
  if (engine === "python" || engine === "sql") return ["python3", ["-I", join(HERE, "runners/run.py"), engine]];
  if (engine !== "rego") throw new Error(`unknown engine "${engine}"`);
  if (!existsSync(REGO)) {
    mkdirSync(join(HERE, ".cache"), { recursive: true });
    const r = spawnSync("go", ["build", "-o", REGO, "."], { cwd: join(HERE, "runners/rego"), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`cannot build the OPA runner: ${r.stderr || r.error}`);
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

// tasks: [{artifact: path, cases: [text], fallback: directory}]. Gives, per task, a list of {result, fired} or {error}.
// A task whose artifact does not load gives {loadError}.
export async function runAll(engine, tasks, { timeout = 600_000, workers = availableParallelism() } = {}) {
  const [cmd, args] = command(engine);
  const dir = mkdtempSync(join(tmpdir(), "polc-"));
  try {
    const jobs = [];
    tasks.forEach((t, i) => {
      const size = tasks.length >= workers || engine === "rego" ? Math.max(1, t.cases.length) : Math.max(500, Math.ceil(t.cases.length / workers));
      for (let at = 0; at === 0 || at < t.cases.length; at += size) {
        const job = { task: i, artifact: t.artifact, fallback: t.fallback, cases: join(dir, `${jobs.length}.in`), out: join(dir, `${jobs.length}.out`), n: Math.min(size, t.cases.length - at) };
        writeFileSync(job.cases, `${t.cases.slice(at, at + size).join("\n")}\n`);
        jobs.push(job);
      }
    });
    const lanes = Array.from({ length: engine === "rego" ? 1 : Math.min(workers, jobs.length) }, () => []);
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

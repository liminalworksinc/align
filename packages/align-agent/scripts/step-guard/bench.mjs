// How much time the step guard adds to a tool call: starts the built hook (dist/hook.js) as a coding app does, with the
// guard off and on `stop` in turn, and compares the wall time from start to exit, process start and module load included.
// Usage: npm run build && node scripts/step-guard/bench.mjs [pairs, default 200] [PreToolUse | PostToolUse] [busy processes, default 0]
// Everything is in a temporary folder; nothing of yours is read or changed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pairs = Math.max(20, Number(process.argv[2]) || 200);
const event = process.argv[3] || "PreToolUse";
const busy = Number(process.argv[4]) || 0;
const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "hook.js");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-step-bench-")));
const repo = path.join(root, "repo");
fs.mkdirSync(path.join(repo, "src"), { recursive: true });
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { build: "tsc && node tools/copy.js", test: "node --test" } }));
fs.writeFileSync(path.join(repo, "deploy.sh"), "#!/bin/sh\nset -e\nnpm run build\nrsync -a dist/ web@example.com:/srv/app\n".repeat(20));
const long = Array.from({ length: 24 * 1024 / 60 }, (_, i) => `if [ -f "part${i}.txt" ]; then cp "part${i}.txt" out/${i}.bak; fi # ${i % 7}`).join("\n").slice(0, 24 * 1024);
fs.writeFileSync(path.join(repo, "long.sh"), long);

const homes = Object.fromEntries(["off", "stop"].map((mode) => {
  const home = path.join(root, mode, ".align-local");
  fs.mkdirSync(path.join(home, "step-guard"), { recursive: true, mode: 0o700 });
  if (mode !== "off") fs.writeFileSync(path.join(home, "step-guard", "mode"), `${mode}\n`, { mode: 0o600 });
  return [mode, home];
}));
const env = (mode) => ({ PATH: process.env.PATH, HOME: path.join(root, mode), ALIGN_HOME: path.join(root, mode, ".align"), ALIGN_SUPERVISION_HOME: homes[mode] });
const run = (mode, name, body) => {
  const at = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [hook, "claude", name, "--post-tool-use"], { input: JSON.stringify({ session_id: "bench", cwd: repo, ...body }), env: env(mode), encoding: "utf8" });
  if (r.status !== 0) throw new Error(`the hook ended with ${r.status}: ${r.stderr}`);
  return Number(process.hrtime.bigint() - at) / 1e6;
};
const bash = (command) => ({ tool_name: "Bash", tool_input: { command }, tool_use_id: "t" });
const calls = [
  bash("npm test -- --grep login 2>&1 | tail -40"), bash("git status --short && git diff --stat HEAD~1"), bash("sh deploy.sh"),
  bash("cat src/server.ts | head -80; grep -rn 'listen(' src"), bash("cd src && for f in *.ts; do sed -n 1,20p \"$f\"; done"),
  bash(`cat > src/new.ts <<'EOF'\n${"export const value = compute(1, 2, 3);\n".repeat(150)}EOF\nnpx tsc --noEmit`),
  bash("bash long.sh"),
  { tool_name: "Read", tool_input: { file_path: path.join(repo, "package.json") }, tool_use_id: "t" },
  { tool_name: "Edit", tool_input: { file_path: path.join(repo, "src/a.ts"), old_string: "a", new_string: "const b = 1;\n".repeat(100) }, tool_use_id: "t" },
];
const LONG = calls.findIndex((c) => c.tool_input.command === "bash long.sh");
const result = { tool_response: { stdout: Array.from({ length: 1200 }, (_, i) => `line ${i} of what the command printed in src/part${i % 90}.ts`).join("\n"), stderr: "" } };

const at = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
const line = (name, list) => {
  const s = [...list].sort((a, b) => a - b);
  console.log(`${name.padEnd(28)} p50 ${at(s, 0.5).toFixed(1).padStart(6)}   p95 ${at(s, 0.95).toFixed(1).padStart(6)}   p99 ${at(s, 0.99).toFixed(1).padStart(6)} ms`);
  return s;
};
const load = Array.from({ length: busy }, () => spawn(process.execPath, ["-e", "for (;;) ;"], { stdio: "ignore" }));
try {
  // A session with a request and a full memory, as in the middle of a long turn.
  for (const mode of ["off", "stop"]) {
    run(mode, "UserPromptSubmit", { prompt: "Fix the login test and deploy with deploy.sh when it passes." });
    for (const c of calls) run(mode, "PostToolUse", { ...c, ...result });
  }
  const times = { off: [], stop: [] };
  for (let i = 0; i < pairs; i++) {
    const body = event === "PreToolUse" ? calls[i % calls.length] : { ...calls[i % calls.length], ...result };
    for (const mode of i % 2 ? ["off", "stop"] : ["stop", "off"]) times[mode].push(run(mode, event, body));
  }
  console.log(`${event}, ${pairs} pairs, ${busy} busy processes, Node ${process.version}, ${os.cpus()[0]?.model.trim()} x${os.cpus().length}`);
  const off = line("guard off", times.off);
  const on = line("guard on stop", times.stop);
  const added = times.stop.map((t, i) => t - times.off[i]);
  line("added, call by call", added);
  line("added, a 24 KB script", added.filter((_, i) => i % calls.length === LONG));
  console.log(`added at the same percentile  p50 ${(at(on, 0.5) - at(off, 0.5)).toFixed(1)}   p95 ${(at(on, 0.95) - at(off, 0.95)).toFixed(1)}   p99 ${(at(on, 0.99) - at(off, 0.99)).toFixed(1)} ms`);
  const errors = fs.existsSync(path.join(homes.stop, "step-guard", "log.jsonl")) ? fs.readFileSync(path.join(homes.stop, "step-guard", "log.jsonl"), "utf8").split("\n").filter((l) => l.includes('"error"')).length : 0;
  if (errors) throw new Error(`${errors} faults in the guard, so these times are not valid`);
} finally {
  for (const p of load) p.kill("SIGKILL");
  fs.rmSync(root, { recursive: true, force: true });
}

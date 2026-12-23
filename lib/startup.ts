import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertStartupConfig, config } from "./config";
import { dcrDir } from "./oauth/clients";
import { v2Warnings } from "./v2/config";

// Some state lives in this process's memory (locks, rate limits, authorization codes), so two servers on one data
// directory would disagree. A pid file, <data>/.pid, records the live server; a second one refuses to start.
const pidFile = () => path.join(config().dataDir, ".pid");

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** When the process with this number started, or null when the system doesn't say. */
function startedAt(pid: number): number | null {
  try {
    if (process.platform === "linux") {
      // Hundredths of a second since boot: the 20th field after the command name, which stands in brackets.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return Number.isFinite(ticks) && boot > 0 ? boot * 1000 + ticks * 10 : null;
    }
    const at = Date.parse(execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim());
    return Number.isNaN(at) ? null : at;
  } catch {
    return null;
  }
}

/** The live server that wrote the pid file, or 0. A server that was killed, or whose machine went down, leaves the file
 *  behind, and its number may belong to another process by now: one that started after the file was written. */
function otherServer(file: string): number {
  const pid = existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0;
  if (!pid || pid === process.pid || !alive(pid)) return 0;
  const started = startedAt(pid);
  return started !== null && started > statSync(file).mtimeMs + 5_000 ? 0 : pid;
}

/** An atomic write's temp file: _oauth_clients.json.<hex>.tmp, written then renamed over the client list
 *  (lib/oauth/clients.ts). A crash between the write and the rename leaves it behind; startup removes it. */
const TEMP_FILE = /^_oauth_clients\.json\.[0-9a-f]{8,}\.tmp$/;
function sweepLeftovers() {
  const dir = dcrDir();
  if (!existsSync(dir)) return;
  for (const n of readdirSync(dir)) if (TEMP_FILE.test(n)) rmSync(path.join(dir, n), { force: true });
}

export function startup() {
  assertStartupConfig();
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const PID_FILE = pidFile();
  const held = otherServer(PID_FILE);
  if (held) throw new Error(`Another Align server (pid ${held}) is using ${path.dirname(PID_FILE)}. Stop it first. If process ${held} is not Align, delete ${PID_FILE}.`);
  mkdirSync(path.dirname(PID_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });
  chmodSync(PID_FILE, 0o600); // the mode above applies only when the file is new
  sweepLeftovers();
  for (const w of v2Warnings()) console.warn(w); // allowed settings worth one line (lib/v2/config.ts), said once
  process.once("exit", () => {
    try {
      if (readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) unlinkSync(PID_FILE);
    } catch {}
  });
}

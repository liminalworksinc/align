// Background work started from a hook. The hook itself stays offline. It spawns `cli.js sync --hook` detached, which
// makes one pass and exits, and `plan-read.js`, which reads only the plan in force; a prompt or a session's start waits
// a moment for that one. Throttled; child_process is loaded only when a spawn is due.
import fs from "node:fs";
import path from "node:path";
import type { CanonicalEventKind } from "../adapters/types.ts";
import { readJson } from "../shared/fsx.ts";
import { layout } from "../shared/layout.ts";
import type { PlanRead } from "../shared/types.ts";

/** What a hook was called for, whatever its coding app names the event, an `::align` command it answered, or a new
 *  version it just told the agent. */
type SyncCause = CanonicalEventKind | "command" | "told";

/**
 * Minimum time between hook-started syncs. A session's start syncs unless one was just spawned. A turn end (also one
 * that ended on an API error) always syncs: it is the last hook of a turn, so it carries that turn's usage up even if
 * the session then sits idle.
 */
const SYNC_EVERY_MS: Partial<Record<SyncCause, number>> = { session_start: 0, prompt: 10_000, pre_invocation: 10_000 };
/** A turn end, an `::align` command the hook answered (a blocked prompt has no turn end), or a version just told: always
 *  a pass, which waits for a running one, so what the hook spooled (a share, an answer, "the agent has version 5")
 *  reaches the server without waiting for the next turn. The time is what it leaves the coding app to finish its log. */
const SETTLE_MS: Partial<Record<SyncCause, number>> = { stop: 1_500, stop_failure: 1_500, command: 0, told: 0 };
const SPAWN_GAP_MS = 3_000;
/** A file dated this far ahead was written before the clock was set back: it says nothing about how long ago (lease.ts). */
const DATED_AHEAD_MS = 60_000;

function ageMs(file: string): number {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    return age < -DATED_AHEAD_MS ? Infinity : age;
  } catch {
    return Infinity;
  }
}

export async function kickSync(home: string, hookScript: string, env: NodeJS.ProcessEnv, cause: SyncCause): Promise<void> {
  if (env.ALIGN_NO_AUTOSTART === "1") return;
  const every = SYNC_EVERY_MS[cause] ?? 30_000;
  const settle = SETTLE_MS[cause];
  // A turn end always spawns (its pass waits for a running one); other events respect the interval and the spawn gap.
  if (settle === undefined && (ageMs(layout.lastSync(home)) < every || ageMs(layout.spawnLock(home)) < Math.max(SPAWN_GAP_MS, every))) return;
  const args = ["sync", "--hook", ...(settle === undefined ? [] : ["--settle", String(settle)])];
  await start(home, hookScript, env, "cli.js", args, layout.spawnLock(home));
}

interface Started {
  /** The process has exited. */
  ended: boolean;
}

/** Starts `script` (next to the hook) detached, noting in `lock` when. */
async function start(home: string, hookScript: string, env: NodeJS.ProcessEnv, script: string, args: string[], lock: string): Promise<Started | null> {
  const file = path.join(path.dirname(hookScript), script);
  if (!fs.existsSync(file)) return null;
  try {
    fs.writeFileSync(lock, String(Date.now()), { mode: 0o600 });
  } catch {
    return null;
  }
  const { spawn } = await import("node:child_process");
  let logFd: number | "ignore" = "ignore";
  try {
    logFd = fs.openSync(path.join(layout.logs(home), "sync.log"), "a", 0o600);
  } catch {
    /* no log */
  }
  const started: Started = { ended: false };
  const child = spawn(process.execPath, [file, ...args], { detached: true, cwd: home, stdio: ["ignore", logFd, logFd], env: { ...env, ALIGN_HOME: home } });
  child.on("exit", () => (started.ended = true)).on("error", () => (started.ended = true));
  child.unref();
  return started;
}

/** The longest a hook waits for a read of the plan. */
export const PLAN_WAIT_MS = 1_500;
const PLAN_POLL_MS = 15;
/** After a read that failed, or took longer than a hook waits, the next would most likely be no better: for this long
 *  nothing waits for one. */
const SLOW_READ_MS = 60_000;

/**
 * Has the plan read before this hook answers, so a turn starts from what is launched now and not from what was launched
 * before the last pause in the conversation. `every`: a read this recent is new enough, and no more often than this is
 * one started. `wait`: hold the hook until the read ends, at most this many ms; with 0 the next hook uses what it
 * finds. `feed`: a session about to start in this workspace reads its goal from the cached feed, so that is read too.
 *
 * Nothing waits while a read or pass of the last minute could not reach the server, or the last read did not end in the
 * time a hook waits: a machine that is offline, or a server that hangs or is slow, holds up one prompt a minute at most.
 * The read still starts.
 */
export async function readPlan(home: string, hookScript: string, env: NodeJS.ProcessEnv, want: { every: number; wait: number; feed?: string }): Promise<void> {
  if (env.ALIGN_NO_AUTOSTART === "1") return;
  const mark = layout.planRead(home);
  // What this hook is waiting for: at a start its workspace's goals, which a read for another session does not bring.
  const awaited = want.feed ? layout.feed(home, want.feed) : mark;
  if (ageMs(awaited) < want.every) return;
  const startedAgo = ageMs(layout.planLock(home));
  const endedAgo = ageMs(mark);
  const running = startedAgo < endedAgo;
  const late = running ? startedAgo >= PLAN_WAIT_MS : endedAgo < SLOW_READ_MS && startedAgo - endedAgo >= PLAN_WAIT_MS;
  const waits = want.wait > 0 && !late && !unreachable(home);
  let since = Date.now() - startedAgo;
  let started: Started | null = null;
  // One another hook started just now does for this one too, except at a start, which needs its workspace's goals read.
  if (want.feed || !running || startedAgo >= PLAN_WAIT_MS) {
    if (!want.feed && startedAgo < want.every) return;
    since = Date.now();
    started = await start(home, hookScript, env, "plan-read.js", want.feed ? ["--feed", want.feed] : [], layout.planLock(home));
    if (!started) return;
  }
  if (!waits) return;
  const until = Date.now() + want.wait;
  while (!started?.ended && Date.now() - ageMs(awaited) < since && Date.now() < until) await new Promise((r) => setTimeout(r, PLAN_POLL_MS));
}

/** The newest of the last read of the plan and the last pass could not reach the server, less than a minute ago. An
 *  older failure says nothing about now: the computer was asleep or offline since. */
function unreachable(home: string): boolean {
  const last = [layout.planRead(home), layout.lastSync(home)]
    .map((f) => readJson<PlanRead>(f))
    .filter((x) => x && typeof x.at === "string")
    .sort((a, b) => Date.parse(b!.at) - Date.parse(a!.at))[0];
  return !!last?.error && Math.abs(Date.now() - Date.parse(last.at)) < SLOW_READ_MS;
}

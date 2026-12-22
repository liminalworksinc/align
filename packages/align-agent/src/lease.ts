import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { randomId } from "./shared/fsx.ts";

export type LeaseName = "sync" | "analysis" | "analysis-decision";
export const LEASE_NAMES: readonly LeaseName[] = ["sync", "analysis", "analysis-decision"];

/** A lock whose owner has not refreshed it for this long is stale, whatever its process id says. */
export const LEASE_STALE_MS = 120_000;
const HEARTBEAT_MS = 5_000;
/** How long a stale lock of a living process is watched before it is taken over: longer than an older build's refresh
 *  interval (30 s) and than the longest step that keeps a pass from refreshing (20 s of reading transcripts). */
const WATCH_MS = 35_000;
const WATCH_STEP_MS = 250;

/** What `ctx.boundDevice` reads once this pass lost its lock: no device has this id, so its calls and checks refuse. */
const LEASE_LOST = "(another process took over the lock)";

interface LeaseFile {
  text: string;
  pid: number;
  mtimeMs: number;
}

const leaseFile = (home: string, name: LeaseName) => path.join(home, `${name}.lock`);

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readLease(file: string): LeaseFile | null {
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    const text = fs.readFileSync(file, "utf8");
    return { text, pid: Number(text.trim().split(/\s+/, 1)[0]), mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Not refreshed for two minutes (or dated that far ahead, after the clock was set back). */
const stale = (l: LeaseFile, now = Date.now()) => Math.abs(now - l.mtimeMs) >= LEASE_STALE_MS;
const same = (a: LeaseFile | null, b: LeaseFile) => !!a && a.text === b.text && a.mtimeMs === b.mtimeMs;

/** `free`: nobody holds it. `busy`: its owner is at work. `quiet`: its process id is alive but it is stale, so the id
 *  belongs to another program, or its owner hangs, is suspended, or slept with the computer until just now. */
function judge(l: LeaseFile | null): "free" | "busy" | "quiet" {
  if (!l) return "free";
  if (mine.has(l.text)) return "busy";
  const known = Number.isSafeInteger(l.pid) && l.pid > 0;
  if (known && !alive(l.pid)) return "free";
  if (!stale(l)) return "busy";
  // This process's id, but no lock this process took.
  return known && l.pid !== process.pid ? "quiet" : "free";
}

/** The locks this process holds, by their content. */
const mine = new Set<string>();

/**
 * Watch a `quiet` lock. An owner that slept with the computer refreshes it soon after waking, and keeps it. Counted in
 * steps, so time this computer sleeps meanwhile does not count.
 */
function staysQuiet(file: string, seen: LeaseFile, watchMs: number): boolean {
  const steps = Math.ceil(watchMs / WATCH_STEP_MS);
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < steps; i++) {
    Atomics.wait(cell, 0, 0, WATCH_STEP_MS);
    if (!alive(seen.pid)) return true;
    if (!same(readLease(file), seen)) return false;
  }
  return true;
}

/**
 * Acquisition and stale-file replacement are serialized by a short local transaction. Work runs outside it.
 *
 * A lock is refreshed every 5 seconds. One that was not for two minutes is taken over even when its process id is
 * alive, once it was watched and stayed unrefreshed. Its owner may still wake later (a suspended `align sync`), so while
 * a lock is held `ctx.boundDevice` also answers for it: from the moment another process took the lock over, every
 * server call and every step check of the old pass refuses to go on, as after `align logout`.
 */
export function takeLease(ctx: Ctx, name: LeaseName, watchMs = WATCH_MS): (() => void) | null {
  const file = leaseFile(ctx.home, name);
  const owner = `${process.pid} ${randomId("")}`;
  const owns = () => {
    try {
      return fs.readFileSync(file, "utf8") === owner;
    } catch {
      return false;
    }
  };
  const seen = readLease(file);
  const quiet = judge(seen) === "quiet" && staysQuiet(file, seen!, watchMs);
  const acquired = tx(ctx.db, () => {
    const current = readLease(file);
    const verdict = judge(current);
    if (verdict === "busy" || (verdict === "quiet" && !(quiet && same(current, seen!)))) return false;
    if (current) fs.unlinkSync(file);
    try {
      fs.writeFileSync(file, owner, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  });
  if (!acquired) return null;
  if (quiet) ctx.log(`${name}.lock: took over the lock of process ${seen!.pid}, last refreshed ${new Date(seen!.mtimeMs).toISOString()}`);
  mine.add(owner);
  const unfence = fence(ctx, name, owns);
  const heartbeat = setInterval(() => {
    try {
      if (owns()) {
        const now = new Date();
        fs.utimesSync(file, now, now);
      }
    } catch {
      /* A missed refresh is made up by the next one. */
    }
  }, HEARTBEAT_MS).unref();
  return () => {
    clearInterval(heartbeat);
    mine.delete(owner);
    unfence();
    tx(ctx.db, () => {
      if (owns()) fs.unlinkSync(file);
    });
  };
}

/** Make `ctx.boundDevice` read as no device at all once the lock is lost; the returned function undoes it. */
function fence(ctx: Ctx, name: LeaseName, owns: () => boolean): () => void {
  let bound = ctx.boundDevice;
  let lost = false;
  Object.defineProperty(ctx, "boundDevice", {
    configurable: true,
    enumerable: true,
    get: () => {
      if (!lost && !owns()) {
        lost = true;
        ctx.log(`${name}.lock: another process took this lock over while this one was not running, so this pass stops`);
      }
      return lost ? LEASE_LOST : bound;
    },
    set: (value: string | null | undefined) => {
      if (value !== LEASE_LOST) bound = value;
    },
  });
  return () => Object.defineProperty(ctx, "boundDevice", { configurable: true, enumerable: true, writable: true, value: bound });
}

/** A lock not refreshed for two minutes, for `align doctor`: who holds it, whether that process id is alive, and since
 *  when nothing refreshed it. Null when the lock is free or its owner is at work. */
export function staleLease(home: string, name: LeaseName, now = Date.now()): { file: string; pid: number | null; alive: boolean; ageMs: number } | null {
  const file = leaseFile(home, name);
  try {
    const l = readLease(file);
    if (!l || !stale(l, now)) return null;
    return { file, pid: Number.isSafeInteger(l.pid) && l.pid > 0 ? l.pid : null, alive: alive(l.pid), ageMs: Math.abs(now - l.mtimeMs) };
  } catch {
    return null;
  }
}

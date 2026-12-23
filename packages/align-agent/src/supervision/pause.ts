// Pause latch files (<supervision home>/latches/<sha>.json): the offline mirror of a session pause, read by every hook
// client so a paused session stays paused while align-d is unreachable (fail closed).
//
// Hook clients import this module on every tool call (src/hook.ts, supervision/hook.ts, adapters/hook-cli.ts,
// opencode-plugin.ts), so it stays import-light: node builtins and the pure platform/private-file.ts check only.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPrivateDirStat, isPrivateFileStat } from "./platform/private-file.ts";

/**
 * What a session paused for a call is told (spec 5.3 step 1, B7). Defined here, not in engine/fleet.ts, because the
 * hook clients read it and must not load the engine; fleet.ts re-exports it.
 */
export const CALL_PAUSE_TEXT = "Align: paused while on a call. Wait for resume.";

/** Latch and install receipt files are small; anything larger is not one Align wrote. */
const LATCH_MAX_BYTES = 8192;

export function pauseFile(home: string, sessionId: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return path.join(home, "latches", key + ".json");
}

/** A regular file private to this user (POSIX mode bits and owner; on win32 the type and size only, B9). */
function ownedPrivateFile(file: string, platform: NodeJS.Platform): boolean {
  return isPrivateFileStat(fs.lstatSync(file, { throwIfNoEntry: false }), platform, LATCH_MAX_BYTES);
}

function managedInstall(home: string, platform: NodeJS.Platform): boolean {
  try {
    const file = path.join(home, "supervise-install.json");
    if (!ownedPrivateFile(file, platform)) return false;
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    return receipt?.schema === 1 && receipt.home === fs.realpathSync(home);
  } catch {
    return false;
  }
}

export function verifyPausePath(file: string, platform: NodeJS.Platform = process.platform): void {
  const dir = path.dirname(file);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !isPrivateDirStat(stat, platform)) {
    throw new Error("Pause directory must be private and owned by the current user.");
  }
  if (fs.lstatSync(file, { throwIfNoEntry: false }) && !ownedPrivateFile(file, platform)) {
    throw new Error("Pause file must be a private regular file owned by the current user.");
  }
}

/**
 * A terminal pause is active offline. Managed installs also adopt the previous supervisor's pauses. A latch whose
 * origin is "on_a_call" (written by engine/fleet.ts) reads CALL_PAUSE_TEXT; every other origin ("manual", "breaker",
 * "fleet_all", or none in a file written before origins existed) reads the default pause text: Mission Control has the
 * Resume button, or, for a pause it does not end, the command that does.
 */
export function localPauseReason(home: string, sessionId: string | null | undefined, platform: NodeJS.Platform = process.platform): string | null {
  if (!sessionId) return null;
  try {
    const file = pauseFile(home, sessionId);
    if (!ownedPrivateFile(file, platform)) return null;
    const installed = managedInstall(home, platform);
    let reason: string | null = null;
    try {
      const latch = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!latch || latch.session_id !== sessionId) return null;
      if (!installed && latch.local_supervision !== true) return null;
      if (latch.origin === "on_a_call") return CALL_PAUSE_TEXT;
      if (typeof latch.reason === "string" && latch.reason) reason = latch.reason.slice(0, 1000);
    } catch {
      if (!installed) return null;
    }
    return "Align: this session is paused locally" + (reason ? " (" + reason + ")" : "") + ". The person can resume it from Mission Control (`align open`).";
  } catch {
    return null;
  }
}

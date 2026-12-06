import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function pauseFile(home: string, sessionId: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return path.join(home, "latches", key + ".json");
}

function ownedPrivateFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return !!stat?.isFile() && !(stat.mode & 0o077) && stat.size <= 8192 && (process.getuid === undefined || stat.uid === process.getuid());
}

function managedInstall(home: string): boolean {
  try {
    const file = path.join(home, "supervise-install.json");
    if (!ownedPrivateFile(file)) return false;
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    return receipt?.schema === 1 && receipt.home === fs.realpathSync(home);
  } catch {
    return false;
  }
}

export function verifyPausePath(file: string): void {
  const dir = path.dirname(file);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))) {
    throw new Error("Pause directory must be private and owned by the current user.");
  }
  if (fs.lstatSync(file, { throwIfNoEntry: false }) && !ownedPrivateFile(file)) {
    throw new Error("Pause file must be a private regular file owned by the current user.");
  }
}

/** A terminal pause is active offline. Managed installs also adopt the previous supervisor's pauses. */
export function localPauseReason(home: string, sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  try {
    const file = pauseFile(home, sessionId);
    if (!ownedPrivateFile(file)) return null;
    const installed = managedInstall(home);
    let reason: string | null = null;
    try {
      const latch = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!latch || latch.session_id !== sessionId) return null;
      if (!installed && latch.local_supervision !== true) return null;
      if (typeof latch.reason === "string" && latch.reason) reason = latch.reason.slice(0, 1000);
    } catch {
      if (!installed) return null;
    }
    return "Align: this session is paused locally" + (reason ? " (" + reason + ")" : "") + ". Resume it from the terminal.";
  } catch {
    return null;
  }
}

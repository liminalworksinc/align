// Whether the v3 gate has anything to do for one Align home. Kept apart from the gate itself, and on Node built-ins
// only, so a hook process with nothing to gate takes one look at one path and loads nothing more.
import fs from "node:fs";
import path from "node:path";

/** True when v3 is on for this Align home, or its directory exists: the switch and the keys are kept in it. */
export function gateArmed(alignHomeDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ALIGN_V3 === "1") return true;
  try { return fs.existsSync(path.join(alignHomeDir, "v3")); } catch { return false; }
}

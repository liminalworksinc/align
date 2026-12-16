// Whether the v3 gate has anything to do for one Align home. Kept apart from the gate itself, and on Node built-ins
// only, so a hook process with nothing to gate takes one look at one path and loads nothing more.
import fs from "node:fs";
import path from "node:path";

/** True when v3 is on for this Align home, or its directory exists: the switch and the keys are kept in it. */
export function gateArmed(alignHomeDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ALIGN_V3 === "1") return true;
  try { return fs.existsSync(path.join(alignHomeDir, "v3")); } catch { return false; }
}

/**
 * Where `align on` notes the supervision directory it turned Align on in, inside the workspace agent's Align home. The
 * workspace hook of Claude Code and Codex reads it when ALIGN_SUPERVISION_HOME is not in the coding app's environment,
 * so a supervision directory set up somewhere else is gated the same as the default one.
 */
export const supervisionHomeNote = (workspaceHome: string): string => path.join(workspaceHome, "supervision-home");

/**
 * The supervision directory `align on` noted in this workspace home, or null when there is none to use. A noted
 * directory whose v3 folder is gone is not used, so a folder tried once and deleted never turns the gate off.
 */
export function recordedSupervisionHome(workspaceHome: string): string | null {
  try {
    const noted = fs.readFileSync(supervisionHomeNote(workspaceHome), "utf8").trim();
    if (!noted || !path.isAbsolute(noted) || noted.includes("\0")) return null;
    return fs.existsSync(path.join(noted, "v3")) ? noted : null;
  } catch { return null; }
}

/** Note the supervision directory in the workspace home. Never throws: without the note, the default is used. */
export function recordSupervisionHome(workspaceHome: string, supervisionHome: string): void {
  try {
    const file = supervisionHomeNote(workspaceHome);
    if (recordedSupervisionHome(workspaceHome) === supervisionHome) return;
    fs.mkdirSync(workspaceHome, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${supervisionHome}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* the hook falls back to ALIGN_SUPERVISION_HOME or the default */ }
}

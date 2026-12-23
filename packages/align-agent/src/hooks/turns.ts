// When a shared session's turns ran. The git pass (`activity.ts`) finds files that changed in the repo but cannot see
// who changed them, and a call that ends without a word from the app (`evidence.ts`) may have been refused: a change
// counts for a session only when it was made while one of that session's turns was running, so what the person changes
// at any other time is not recorded or uploaded. One short line per hook, appended, so hooks that run at once lose
// nothing: a time and the end of the turn's id. The file never leaves this machine.
// Local files only: hook-safe.
import fs from "node:fs";
import { readJson } from "../shared/fsx.ts";
import { layout, localId } from "../shared/layout.ts";
import type { Harness, HotState } from "../shared/types.ts";
import type { HookInput } from "./handlers.ts";
import { activityHot } from "./siblings.ts";

const MAX_BYTES = 64 * 1024;

export interface Turn {
  id: string;
  from: number;
  /** When its last hook ran; its end, once it ended. */
  to: number;
  open: boolean;
}

/** `start`: a prompt began a turn. `run`: a tool call shows that one is running. `end`: it ended. */
export function noteTurn(home: string, harness: Harness, input: HookInput, mark: "start" | "run" | "end"): void {
  if (!input.session_id) return;
  const lid = localId(harness, input.session_id);
  const file = layout.activityTurns(home, lid);
  // What a session did while it was not shared is no part of a later share.
  if (activityHot(home, lid, readJson<HotState>(layout.hot(home, lid)))?.share?.state !== "shared") return fs.rmSync(file, { force: true });
  fs.mkdirSync(layout.activityDir(home), { recursive: true, mode: 0o700 });
  if (mark === "start" && (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) {
    const kept = fs.readFileSync(file, "utf8").slice(-MAX_BYTES / 2);
    fs.writeFileSync(file, kept.slice(kept.indexOf("\n") + 1), { mode: 0o600 });
  }
  fs.appendFileSync(file, `${mark} ${Date.now()} ${(input.prompt_id || input.turn_id || "").slice(-8)}\n`, { mode: 0o600 });
}

/** The session's turns, oldest first. One cut short (no end came before the next prompt) ended at its last hook. A tool
 *  hook with another turn id belongs to another turn beside the open one: a Codex subagent's hooks carry the parent's
 *  session id and a turn id of their own. */
export function turnsOf(home: string, lid: string): Turn[] {
  let text = "";
  try {
    text = fs.readFileSync(layout.activityTurns(home, lid), "utf8");
  } catch {
    /* none */
  }
  const out: Turn[] = [];
  let open: Turn[] = [];
  for (const line of text.split("\n")) {
    const [mark, ms, id = ""] = line.split(" ");
    const at = Number(ms);
    if (!at) continue;
    const turn = mark === "start" ? undefined : open.findLast((t) => !id || !t.id || t.id === id);
    if (turn) {
      turn.to = Math.max(turn.to, at);
      turn.id ||= id;
    }
    if (mark !== "run") {
      for (const t of open) t.open = false;
      open = [];
    }
    if (mark === "end" || turn) continue;
    open.push({ id, from: at, to: at, open: true });
    out.push(open.at(-1)!);
  }
  return out;
}

/** Whether one turn was running from `since` until `at` (ms). Null: one that is still open had no hook after `at`, so its
 *  next hook decides. */
export function inTurn(turns: Turn[], at: number, since = at): boolean | null {
  const begun = turns.filter((t) => t.from <= since);
  return begun.some((t) => at <= t.to) || (begun.some((t) => t.open) ? null : false);
}

/** When the file, its name or its mode last changed (ms), null when it is gone. A rename or a copy can keep the old
 *  modification time. */
export function lastChange(file: string): number | null {
  try {
    const st = fs.statSync(file);
    return Math.floor(Math.max(st.mtimeMs, st.ctimeMs));
  } catch {
    return null;
  }
}

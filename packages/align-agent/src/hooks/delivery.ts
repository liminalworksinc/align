// What a hook records as told (the goal version in the model's context, an `applied` receipt, a notice seen) counts
// only once the output that carries it is what the coding app receives. A local pause, a guardrail, a stop that arrives
// while the hook waits, or a closed stdout can replace that output after the handler made it. So a handler registers
// its records here, and hook.ts settles them right after the write. Hook-safe: no imports.

/** Who the output reached: the model (`context`) and the person (`message`). */
export interface Told {
  context: boolean;
  message: boolean;
}

/** `now`: outside a handler, a record counts at once. `call`: until the handler returns (a handler used without
 *  hook.ts). `hook`: until hook.ts has written its output. */
let mode: "now" | "call" | "hook" = "now";
let records: { part: keyof Told; commit: () => void }[] = [];
let ends: (() => void)[] = [];
let urgent = false;

/** hook.ts: keep every record until `settleRecords`. */
export function holdRecords(): void {
  mode = "hook";
}

/** Run a handler: without hook.ts, what it returns is what is told. */
export function telling<T>(run: () => T): T {
  if (mode !== "now") return run();
  mode = "call";
  let returned = false;
  try {
    const out = run();
    returned = true;
    return out;
  } finally {
    settleRecords({ context: returned, message: returned });
  }
}

/** `commit` runs once this hook's output reached the model (or, for `message`, the person), and never otherwise. */
export function whenTold(commit: () => void, part: keyof Told = "context"): void {
  if (mode === "now") commit();
  else records.push({ part, commit });
}

/** A record of this hook is one somebody is waiting to see: hook.ts has a pass send it once the hook has answered. */
export const sendSoon = (): void => void (urgent = true);
export const sendsSoon = (): boolean => urgent;

/** `end` runs after the records, whether they counted or not (a lock is released). */
export function whenSettled(end: () => void): void {
  if (mode === "now") end();
  else ends.push(end);
}

export function settleRecords(told: Told): void {
  const [commits, after] = [records, ends];
  records = [];
  ends = [];
  mode = "now";
  for (const { part, commit } of commits) if (told[part]) quietly(commit);
  for (const end of after) quietly(end);
}

/** Bookkeeping never changes what the hook already said. */
function quietly(run: () => void): void {
  try {
    run();
  } catch {
    /* told again next time */
  }
}

// The options of `align supervise up`, and the ones the service of a home last ran with. `align open` starts the service
// in the background with those, so a person who turned guardrail rules or message delivery on does not lose them there.
import path from "node:path";
import { readJson, writeJsonAtomic } from "../shared/fsx.ts";

/**
 * Keeps the Mission Control worker (watches, alerts, the Slack remote) off for a service, even while mission mode is on:
 * on `up`, and on `install` for the managed service. Without mission mode it is off anyway, and the flag changes nothing.
 */
export const NO_MISSION_CONTROL_FLAG = "--no-mission-control";
export const UP_FLAGS: readonly string[] = ["--guardrails", "--steering", "--wake", "--proxy", "--otlp", NO_MISSION_CONTROL_FLAG];

const file = (home: string): string => path.join(home, "up-flags.json");

/** Never fails: a service that cannot keep its options still runs. */
export function noteUpFlags(home: string, flags: readonly string[]): void {
  try {
    writeJsonAtomic(file(home), { v: 1, flags: UP_FLAGS.filter((f) => flags.includes(f)) });
  } catch {
    /* the next background start runs without options, and Mission Control says which parts are off */
  }
}

/** Null when no service has run in this home since the options are kept. */
export function lastUpFlags(home: string): string[] | null {
  const kept = readJson<{ flags?: unknown }>(file(home))?.flags;
  return Array.isArray(kept) ? UP_FLAGS.filter((f) => kept.includes(f)) : null;
}

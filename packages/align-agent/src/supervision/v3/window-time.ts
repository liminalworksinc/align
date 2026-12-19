// How long a person waited for an approval window. The window is asked for within one tool call and must be on
// screen quickly, and no test can time that: a test never shows a window. So the window program says when it put
// its window in front, and the time from the request to that moment is kept here for the last window shown.
// `align v3 status` prints it. Nothing here decides anything.
import { AsyncLocalStorage } from "node:async_hooks";
import { relayMeta, setRelayMeta } from "./store.ts";
import type { V3Db } from "./store.ts";
import type { DecisionKind, WindowTiming } from "./types.ts";

const LAST_WINDOW_KEY = "last_window";
/** A window is given up on long before this. A longer time means the clock moved, and the figure is not kept. */
const MAX_WAIT_MS = 15 * 60_000;
const KINDS: readonly DecisionKind[] = ["enroll", "repo_rule", "person_rule", "raise_limit", "scope", "resume", "relax"];

const requestStart = new AsyncLocalStorage<number>();

/** Run one tool call's work knowing when the call arrived, on this Mac's clock. */
export function sinceRequest<T>(startedAt: number, work: () => T): T {
  return requestStart.run(startedAt, work);
}

export interface LastWindow {
  readonly kind: DecisionKind;
  /** When the window was put in front, in epoch milliseconds. */
  readonly at: number;
  /** What the times are counted from: the tool call that needed the window, or the moment the window was asked for. */
  readonly since: "request" | "asked";
  readonly shown_ms: number;
  /** When the window program became the active one. Null when it did not say. */
  readonly in_front_ms: number | null;
}

const waited = (from: number, to: number): number | null => {
  const ms = to - from;
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_WAIT_MS ? ms : null;
};

/**
 * Keep the time the window took. `askedAt` is when the window program was started, on the wall clock, which is the
 * clock that program reports on. Does nothing when the program reported no time. Never throws.
 */
export function noteWindow(db: V3Db, kind: DecisionKind, askedAt: number, timing: WindowTiming | undefined): void {
  try {
    if (!timing) return;
    const started = requestStart.getStore();
    const from = started ?? askedAt;
    const shown = waited(from, timing.shownAt);
    if (shown === null) return;
    const last: LastWindow = {
      kind, at: timing.shownAt, since: started === undefined ? "asked" : "request", shown_ms: shown,
      in_front_ms: timing.activeAt === null ? null : waited(from, timing.activeAt),
    };
    setRelayMeta(db, LAST_WINDOW_KEY, JSON.stringify(last));
  } catch {
    // A figure that could not be kept changes nothing about the decision.
  }
}

/** The last window's time, or null when none was kept. */
export function lastWindow(db: V3Db): LastWindow | null {
  try {
    const raw = relayMeta(db, LAST_WINDOW_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as Partial<LastWindow> | null;
    if (typeof value !== "object" || value === null) return null;
    const { kind, at, since, shown_ms: shown, in_front_ms: inFront } = value;
    const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind) || !count(at) || !count(shown) ||
      (since !== "request" && since !== "asked") || (inFront !== null && !count(inFront))) return null;
    return { kind: kind as DecisionKind, at, since, shown_ms: shown, in_front_ms: inFront };
  } catch {
    return null;
  }
}

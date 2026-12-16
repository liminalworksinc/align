// All stored times are integer epoch milliseconds (UTC). Tool output renders them as ISO-8601.

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** A compact duration ("15m", "2h", "24h", "7d", "30d", between 1 minute and 365 days) or an explicit range. */
export type WindowSpec = string | { from: string; to: string };

export interface ResolvedWindow {
  label: string;
  from: number;
  to: number;
}

const UNIT: Record<string, number> = { m: MIN, h: HOUR, d: DAY };
export const WINDOW_PATTERN = "^\\d+[mhd]$";

export function resolveWindow(w: WindowSpec | undefined, now = Date.now()): ResolvedWindow {
  const spec = w ?? "24h";
  if (typeof spec === "string") {
    const m = /^(\d{1,6})([mhd])$/.exec(spec);
    const span = m ? Number(m[1]) * UNIT[m[2]] : 0;
    if (!m || span < MIN || span > 365 * DAY) throw new Error(`invalid window "${spec}": expected a duration from 1m to 365d such as 30m, 2h, 24h, 7d, or {from, to}`);
    return { label: spec, from: now - span, to: now };
  }
  const from = Date.parse(spec.from);
  const to = Date.parse(spec.to);
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error("invalid window: from/to must be ISO-8601 timestamps");
  if (to <= from) throw new Error("invalid window: to must be after from");
  return { label: "custom", from, to };
}

export function iso(ms: number | null | undefined): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}

export function toMs(ts: string | number | undefined, fallback = Date.now()): number {
  if (ts == null) return fallback;
  if (typeof ts === "number") return Number.isFinite(ts) ? Math.trunc(ts) : fallback;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : fallback;
}

// Re-export the canonical shared price table so supervision and workspace spend metering share one source of truth.
export * from "../../shared/prices.ts";

/** US-only inference costs 1.1 times the list price of every token (platform.claude.com/docs/en/about-claude/pricing,
 *  "Data residency pricing", read 2026-12-23). A model that has no such price refuses the request. */
export const usOnlyPrice = (micros: number): number => Math.round((micros * 11) / 10);

// What Home and the Spend page both say about a team's month (specs/align/budgets.md). Plain module, so client components
// can load it. The terminal and the notes in sessions word the same facts in packages/align-agent (src/budgets.ts,
// src/shared/budget-notes.ts).
import { usd } from "./money.mts";

export const monthName = (month: string, year?: "numeric") =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year }).format(new Date(`${month}-01T00:00:00Z`));

/** "$10", or "$10.50" with cents. */
export const plainUsd = (micros: number) => usd(micros).replace(/\.00$/, "");

/** "Platform has no budget for January. December's was $10." */
export const noBudgetWords = (team: string, month: string, previous: { month: string; amount_usd_micros: number }) =>
  `${team} has no budget for ${monthName(month)}. ${monthName(previous.month)}'s was ${plainUsd(previous.amount_usd_micros)}.`;

/** "Platform used $8.00 of $10.00 (80%) of its team budget for December 2026, estimated at list price." */
export const usedWords = (team: string, month: string, spent: number, bound: string, budget: number) =>
  `${team} used ${bound === "lower" ? "at least " : ""}${usd(spent)} of ${usd(budget)} (${Math.floor(spent * 100 / budget)}%) of its team budget for ${monthName(month, "numeric")}, estimated at list price.`;

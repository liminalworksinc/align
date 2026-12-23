import { count, plural } from "./plural.mts";

// The words for how far a goal's hold got to the agents on it (lib/v2/requests.ts holdAgents), from the receipts their
// computers sent. "Has the hold" only once a computer confirmed it; an agent is never said to have stopped.

/** How far a hold got to one agent. has: its computer confirmed it blocks the agent's tools. next: not yet, and Align
 *  heard from the agent in the last 15 minutes. quiet: not yet, and not heard from. cannot: its app gives Align no way to
 *  block a tool. */
export type HoldReach = "has" | "next" | "quiet" | "cannot";
export type HoldAgents = Record<HoldReach | "total", number>;

export const HOLD_REACH_WORDS: Record<HoldReach, string> = {
  has: "On hold: its next tool call is blocked",
  next: "Gets the hold at its next step",
  quiet: "Gets the hold when its computer next asks Align",
  cannot: "Align can't stop this app",
};

/** "2 of 5 agents have the hold: their next tool call is blocked. 3 get it at their next step." */
export function holdSentence(a: HoldAgents): string {
  if (!a.total) return "No agent is on this goal now. One that starts on it gets the hold.";
  const its = (n: number) => plural(n, "its", "their");
  const s: string[] = [];
  if (a.has) s.push(`${a.has === a.total ? (a.total === 1 ? "The agent on this goal has" : `All ${a.total} agents on this goal have`) : `${a.has} of ${count(a.total, "agent")} ${plural(a.has, "has", "have")}`} the hold: ${its(a.has)} next tool call is blocked.`);
  if (a.next) s.push(`${a.has ? a.next : count(a.next, "agent")} ${plural(a.next, "gets", "get")} ${a.has ? "it" : "the hold"} at ${its(a.next)} next step.`);
  if (a.quiet) s.push(`Align has not heard from ${s.length ? a.quiet : count(a.quiet, "agent")} in the last 15 minutes; ${plural(a.quiet, "it gets the hold when its computer next asks", "they get the hold when their computers next ask")} Align.`);
  if (a.cannot) s.push(`${s.length ? a.cannot : count(a.cannot, "agent")} ${plural(a.cannot, "runs", "run")} in an app Align can't stop.`);
  return s.join(" ");
}

/** The agents a hold would reach, before it is pressed. */
export function agentsOnGoal(a: HoldAgents): string {
  if (!a.total) return "No agent is on this goal now.";
  const s = [`${count(a.total, "agent")} ${plural(a.total, "is", "are")} on this goal.`];
  if (a.quiet) s.push(`Align has not heard from ${a.quiet === a.total ? plural(a.total, "it", "them") : a.quiet} in the last 15 minutes.`);
  if (a.cannot) s.push(`${a.cannot} ${plural(a.cannot, "runs", "run")} in an app Align can't stop.`);
  return s.join(" ");
}

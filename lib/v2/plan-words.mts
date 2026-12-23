import { formatCodingApp } from "./coding-app.mts";
import { count, plural } from "./plural.mts";
import { iso } from "./text-core.mts";

// The words for which version of a goal its shared sessions have (lib/v2/plan-reach.ts). "Has" is as far as they go: the
// version is in the agent's context, from Align's own records. Whether the agent follows it is never said.

/** Which version the agents Align heard from have: "2 have version 5 · 1 still has version 4 and gets version 5 at its
 *  next prompt or tool call"; on several older ones, "3 still have an older one (2 version 4, 1 version 3) and get
 *  version 5 at their next prompt or tool call". */
export function planSentence({ version, have, older }: { version: number; have: number; older: { version: number | null; sessions: number }[] }): string {
  const behind = older.reduce((n, o) => n + o.sessions, 0);
  const now = `version ${version}`;
  const has = (n: number) => plural(n, "has", "have");
  if (!behind) return have === 1 ? `It has ${now}` : `All ${have} have ${now}`;
  const name = (o: { version: number | null }) => (o.version === null ? "none yet" : `version ${o.version}`);
  const one = older.length === 1 ? older[0] : null;
  const others = one ? `${behind} ${one.version === null ? "" : "still "}${has(behind)} ${name(one)}` : `${behind} still ${has(behind)} an older one (${older.map((o) => `${o.sessions} ${name(o)}`).join(", ")})`;
  return `${have ? `${have} ${has(have)} ${now} · ` : ""}${others} and ${plural(behind, "gets", "get")} ${now} at ${plural(behind, "its", "their")} next prompt or tool call`;
}

/** Where the goal's version now (`now`) is on its way to one session's agent, or null once the agent has it. `quiet`:
 *  Align has not heard from the agent lately, so its session may be over and have no next prompt. */
export function onItsWay(reach: "in_context" | "received" | "sent", now: number, quiet = false): string | null {
  if (reach === "in_context") return null;
  if (reach === "sent") return `Version ${now} is sent; its computer has not confirmed it yet.`;
  return `Version ${now} is on its computer; ${quiet ? "if the agent works again, it gets it then" : "the agent gets it at its next prompt or tool call"}.`;
}

/** A shared session's app and folder: "Claude Code in checkout-web", "Codex". */
export const agentApp = (s: { harness: string; repo_alias: string | null }) => `${formatCodingApp(s.harness)}${s.repo_alias ? ` in ${iso(s.repo_alias)}` : ""}`;
/** Its agent as a person knows it: "Priya Natarajan's Claude Code in checkout-web", "your Codex". */
export const agentName = (s: { owner: { name: string }; mine: boolean; harness: string; repo_alias: string | null }, whose = s.mine ? "your" : `${iso(s.owner.name)}'s`) => `${whose} ${agentApp(s)}`;

/** The order a goal's agents are named in where only the first few are: the reader's own, then the newest. */
export function agentOrder(a: { mine: boolean; started_at: string; session_key: string }, b: { mine: boolean; started_at: string; session_key: string }): number {
  if (a.mine !== b.mine) return a.mine ? -1 : 1;
  if (a.started_at !== b.started_at) return a.started_at > b.started_at ? -1 : 1;
  return a.session_key < b.session_key ? -1 : 1;
}

/** The reader's own agents something happened to, `n` of `all`: "your agent", "your 2 agents", "1 of your 2 agents". */
export function yourAgents(n: number, all: number): string {
  if (n < all) return `${n} of your ${count(all, "agent")}`;
  return all === 1 ? "your agent" : `your ${count(all, "agent")}`;
}

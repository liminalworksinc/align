import { AGENT_STATES, listAgents, type AgentState } from "@/lib/v2/agents";
import { badRequest } from "@/lib/v2/errors";
import { idParam, route, webAuth } from "@/lib/v2/http";
import { released } from "@/lib/v2/transfer-release";
import { ID_RE } from "@/lib/v2/validate";
import { enter } from "@/lib/v2/workspaces";

const MAX = 500;
const number = (v: string | null, name: string, least: number, dflt: number) => {
  if (v === null) return dflt;
  if (!/^\d{1,4}$/.test(v) || Number(v) < least || Number(v) > MAX) throw badRequest(`${name} must be a whole number from ${least} to ${MAX}`);
  return Number(v);
};

// GET (cookie): the shared sessions this person may see (their own; for a workspace owner, everyone's), last heard from
// first. ?q (words), ?person, ?goal (an id, or "none"), ?app, ?state narrow it; ?limit is how many heard from in the last
// day to list, ?older how many of the others (0, the default, only counts them).
export const GET = route<{ ws: string }>(async (req, params) => {
  const pp = enter(await webAuth(req), idParam(params.ws, ID_RE));
  const p = new URL(req.url).searchParams;
  const state = p.get("state") || null;
  if (state && !AGENT_STATES.includes(state as AgentState)) throw badRequest(`state must be one of ${AGENT_STATES.join(", ")}`);
  const list = listAgents(pp, {
    q: (p.get("q") ?? "").slice(0, 200),
    person: p.get("person") || null,
    goal: p.get("goal") || null,
    app: p.get("app") || null,
    state: state as AgentState | null,
    limit: number(p.get("limit"), "limit", 1, 50),
    older: number(p.get("older"), "older", 0, 0),
  });
  // Whether this server lets a person turn on file names and labels for a session at all.
  return { ...list, names_available: released("activity_names") };
});

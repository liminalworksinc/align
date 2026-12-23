import { allocation } from "./allocation";
import { changeRequestDecision, type ChangeRequestAction } from "./changes";
import { testIdpEnabled } from "./config";
import { all, previewTx, type RowChange } from "./db";
import { goalSamples } from "./directives";
import { goalObj, goalRow, goalsDependingOn, type GoalRow } from "./goals";
import { take } from "./limits";
import { usd } from "./money.mts";
import { agentName, agentOrder } from "./plan-words.mts";
import { count } from "./plural.mts";
import { canReadGoal, type PolicyPrincipal } from "./policy";
import { reallocationDecision, type ReallocationAction } from "./reallocations";
import { canSend, holdRow } from "./requests";
import type { Body } from "./validate";
import { memberName, memberPrincipal } from "./workspaces";
import { goalList, inline, iso } from "./text-core.mts";

// Approve with foresight (Lane B): what a decision on a change request, or on a target change, would do before anyone
// makes it. POST …/change-requests/<id>/preview { action, revision, … } (and …/reallocations/<id>/preview) runs the
// decision's own body (changeRequestDecision in
// lib/v2/changes.ts, the one tx() runs) inside previewTx (lib/v2/db.ts): every row it would write is recorded, then
// rolled back, and nothing it would send (product events, mail) leaves. The same checks apply as for the decision
// itself, in the same order: 404 for a request the caller can't read (an outsider), 403 for a viewer or someone who
// can't make this decision, and any refusal (409 stale_revision, cycle, …) is the one the decision would get.
// The answer is in the reader's terms: a goal they can't read is never named (counted, "a goal you can't see"), and
// sessions are never keyed. The agents that get a version are named by person, app and folder to someone who may send to
// that goal, as its page names them (lib/v2/requests.ts); anyone else gets their number. Each proposal and target change
// the decision puts out of date is named, with whose it is: they find it on their Home (home/needs.ts), so nobody who
// can't read the goal any more is said to be told. With the test identity provider only (never hosted), `tables` counts
// rows per table and operation, so test-v2 can hold the preview against what the decision then does, row for row. 30
// previews a minute per person: each takes the write lock.

export const PREVIEWS_PER_MINUTE = 30;
/** How many agents a line names before it counts the rest. */
export const AGENTS_NAMED = 5;
/** How many proposals put out of date are named, each on its own line, before the rest are counted. */
export const OUT_OF_DATE_NAMED = 5;

type GoalFields = { title: string; measures: unknown[]; limits: unknown[]; status: string; depends_on: string[] };

export interface ForesightLine {
  kind: "agents" | "pause" | "goal" | "dependents" | "spend" | "requests" | "record";
  text: string;
  /** Before and after, for the reader to expand (compare.tsx). */
  compare?: { before: Partial<GoalFields>; after: Partial<GoalFields>; before_label: string; after_label: string; hidden: { before: number; after: number } };
  /** More lines when expanded. */
  detail?: string[];
  /** The agents the line is about, by person, app and folder, for a reader who may send to the goal: the first
   *  AGENTS_NAMED of them, and how many more there are. */
  agents?: { names: string[]; more: number };
}

export interface Foresight {
  action: ChangeRequestAction | ReallocationAction;
  /** Nothing reaches an agent and no spend target moves. */
  quiet: boolean;
  lines: ForesightLine[];
  /** Names of the goals the lines and compares mention by id, readable by the reader only. */
  titles: Record<string, string>;
  /** What the decision would send, captured and not sent: the product event rows it would add (a first-time event already
   *  recorded adds none), and mail. */
  held_back: { events: number; mail: number };
  /** Tests only (ALIGN_TEST_IDP=1, never hosted). */
  tables?: Record<string, { insert: number; update: number; delete: number }>;
}

const fieldsOf = (r: Record<string, unknown>): GoalFields => ({
  title: String(r.title),
  measures: JSON.parse(String(r.measures_json ?? "[]")),
  limits: JSON.parse(String(r.limits_json ?? "[]")),
  status: String(r.status),
  depends_on: JSON.parse(String(r.depends_on_json ?? "[]")),
});

const pct = (n: unknown) => (n === null || n === undefined ? "no target" : `${n}%`);

type Self = { table: "v2_change_requests" | "v2_reallocations"; id: string };

/** The lines a set of row changes amounts to for this reader (inside the preview, before the rollback). `self` is the
 *  request or target change being decided. */
function describe(pp: PolicyPrincipal, self: Self, changes: RowChange[]): Omit<Foresight, "action" | "held_back" | "tables"> & { tables: NonNullable<Foresight["tables"]> } {
  const lines: ForesightLine[] = [];
  const titles: Record<string, string> = {};
  const tables: NonNullable<Foresight["tables"]> = {};
  for (const c of changes) (tables[c.table] ??= { insert: 0, update: 0, delete: 0 })[c.op]++;

  // A goal is named as the reader knows it now: its title before this decision (a launch may rename it).
  const titleBefore = new Map(changes.filter((c) => c.table === "v2_goals" && c.op === "update").map((c) => [String(c.before!.id), String(c.before!.title)]));
  const readable = (id: string): GoalRow | null => {
    const g = goalRow(pp.wsId, id);
    if (!g || !canReadGoal(pp, goalObj(g))) return null;
    titles[g.id] = titleBefore.get(g.id) ?? g.title;
    return g;
  };
  const nameOf = (id: string | null) => (id ? (readable(id) ? `“${iso(titles[id])}”` : "a goal you can't see") : "no goal");

  // Directives: what reaches agents, counted per kind and goal.
  const dirs = changes.filter((c) => c.table.startsWith("v2_directives") && c.op === "insert").map((c) => c.after!);
  const targets = changes.filter((c) => c.table === "v2_directive_targets" && c.op === "insert").map((c) => c.after!);
  const keysOf = (dirId: unknown) => new Set(targets.filter((t) => t.directive_id === dirId).map((t) => String(t.session_key)));
  const agentsOf = (dirId: unknown, goalId: string | null): Pick<ForesightLine, "agents"> => {
    const g = goalId ? readable(goalId) : null;
    if (!g || !canSend(pp, g)) return {};
    const rows = all<{ session_key: string; user_id: string; harness: string; repo_alias: string | null; started_at: string }>(
      "SELECT session_key, user_id, harness, repo_alias, started_at FROM v2_sessions WHERE ws_id = ? AND session_key IN (SELECT value FROM json_each(?))",
      pp.wsId,
      JSON.stringify([...keysOf(dirId)]),
    ).map((s) => ({ ...s, mine: s.user_id === pp.userId })).sort(agentOrder);
    const names = rows.slice(0, AGENTS_NAMED).map((s) => agentName({ ...s, owner: { name: memberName(s.user_id) } }));
    return { agents: { names, more: rows.length - names.length } };
  };
  for (const d of dirs) {
    const n = keysOf(d.id).size;
    const goalId = d.goal_id ? String(d.goal_id) : null;
    const agents = count(n, "agent");
    switch (d.kind) {
      case "goal_version": {
        const v = d.goal_json ? (JSON.parse(String(d.goal_json)) as { version: number; status: string }) : null;
        const closed = v && v.status !== "active";
        lines.push({ kind: "agents", text: closed ? `${agents} ${n === 1 ? "learns" : "learn"} ${nameOf(goalId)} is ${v!.status}` : `${agents} ${n === 1 ? "switches" : "switch"} to version ${v?.version ?? "?"} of ${nameOf(goalId)}`, ...agentsOf(d.id, goalId) });
        break;
      }
      case "binding_suspended":
        lines.push({ kind: "pause", text: `${agents} ${n === 1 ? "pauses" : "pause"} until ${n === 1 ? "its owner picks" : "their owners pick"} a goal` });
        break;
      case "release":
        lines.push({ kind: "agents", text: `${agents} on ${nameOf(goalId)} ${n === 1 ? "is" : "are"} no longer on hold` });
        break;
      default:
        lines.push({ kind: "agents", text: `${agents} ${n === 1 ? "gets" : "get"} a message from Align` });
    }
  }

  // A goal on hold stays on hold, and nothing is sent to the sample workspace's agents (goalTargets): the reader is told.
  for (const c of changes.filter((c) => c.table === "v2_goals" && c.op === "update")) {
    const id = String(c.after!.id);
    if (holdRow(pp.wsId, id)) lines.push({ kind: "agents", text: `${nameOf(id)} is on hold: its agents get the new version and wait until someone releases them` });
    const n = goalSamples(pp.wsId, id).length;
    if (n) lines.push({ kind: "agents", text: `${count(n, "sample agent")} on ${nameOf(id)} ${n === 1 ? "gets" : "get"} nothing: no agent runs behind ${n === 1 ? "it" : "them"}` });
  }

  // Goals: a new version of each, compared field by field; a target share, as spend.
  let weekly: number | null = null;
  for (const c of changes.filter((c) => c.table === "v2_goals" && c.op === "update")) {
    const id = String(c.after!.id);
    const g = readable(id);
    const from = Number(c.before!.version);
    const to = Number(c.after!.version);
    if (!g) {
      lines.push({ kind: "goal", text: "A goal you can't see gets a new version" });
      continue;
    }
    const before = fieldsOf(c.before!);
    const after = fieldsOf(c.after!);
    const hiddenOf = (ids: string[]) => ids.filter((d) => !readable(d)).length;
    const shown = (f: GoalFields): Partial<GoalFields> => ({ ...f, depends_on: f.depends_on.filter((d) => readable(d)) });
    const changed = (Object.keys(before) as (keyof GoalFields)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    const words = changed.map((k) => ({ title: "title", measures: "measures", limits: "limits", status: "status", depends_on: "dependencies" })[k]);
    if (changed.length)
      lines.push({
        kind: "goal",
        text: `${nameOf(id)}: version ${from} → version ${to}, changing ${words.join(", ")}`,
        compare: { before: shown(before), after: shown(after), before_label: `Version ${from}`, after_label: `Version ${to}`, hidden: { before: hiddenOf(before.depends_on), after: hiddenOf(after.depends_on) } },
      });
    if (changed.length) {
      const dependents = [...goalsDependingOn(pp.wsId, id)];
      const seen = dependents.filter((d) => readable(d));
      if (dependents.length) {
        const closed = after.status !== "active" && before.status === "active";
        lines.push({
          kind: "dependents",
          text: `${count(dependents.length, "dependent goal")} ${closed ? `${dependents.length === 1 ? "depends" : "depend"} on a goal that is now ${after.status}` : `${dependents.length === 1 ? "sees" : "see"} version ${to}`}`,
          detail: [...seen.map((d) => `“${iso(titles[d])}”`), ...(dependents.length > seen.length ? [count(dependents.length - seen.length, "goal you can't see", "goals you can't see")] : [])],
        });
      }
    }
    const t0 = c.before!.target_share ?? null;
    const t1 = c.after!.target_share ?? null;
    if (t0 !== t1) {
      if (weekly === null) weekly = allocation(pp, new Date(Date.now() - 7 * 86_400_000).toISOString(), null).total_est_list_usd_micros;
      const delta = (Number(t1 ?? 0) - Number(t0 ?? 0)) / 100;
      const moved = Math.round(Math.abs(delta) * weekly);
      const toward = delta > 0;
      lines.push({
        kind: "spend",
        text: weekly > 0 ? `About ${usd(moved)} a week of agent time moves ${toward ? `from the rest of the workspace to ${nameOf(id)}` : `from ${nameOf(id)} to the rest of the workspace`}` : `${nameOf(id)}'s target share changes`,
        detail: [`Target share: ${pct(t0)} → ${pct(t1)}`, weekly > 0 ? `At last week's ${usd(weekly)} of shared agent time, list price` : "No shared agent time in the last 7 days to price it"],
      });
    }
  }

  // What this decision puts out of date, each named with whose it is, and the alignments it ends.
  const closes = (table: string) => changes.filter((c) => c.table === table && c.op === "update" && !(table === self.table && String(c.after!.id) === self.id) && c.before!.state !== c.after!.state);
  /** "Priya's open proposal on “X” goes out of date: “<her reason>” Priya is told." */
  const outOfDate = ({ before, after }: RowChange, what: string, goals: string[], written: string | null) => {
    const id = String(after!.requester_id);
    const name = iso(memberName(id));
    const reason = written && goals.some(readable) ? inline(written, 120) : "";
    const theirs = memberPrincipal(pp.wsId, id);
    const told = id !== pp.userId && goals.some((g) => canReadGoal(theirs, goalObj(goalRow(pp.wsId, g)!)));
    return `${id === pp.userId ? "Your" : `${name}'s`} ${before!.state === "approved" ? "approved" : "open"} ${what} goes out of date${reason ? `: “${reason}”${/[.!?…]$/.test(reason) ? "" : "."}` : "."}${told ? ` ${name} is told.` : ""}`;
  };
  const outdated = [
    ...closes("v2_change_requests").map((c) => outOfDate(c, `proposal on ${nameOf(String(c.after!.goal_id))}`, [String(c.after!.goal_id)], String(c.after!.reason))),
    ...closes("v2_reallocations").map((c) => {
      // What it asks for now is in its newest revision; why, in its first, which its requester wrote.
      const written = all<{ targets_json: string; note: string | null }>("SELECT targets_json, note FROM v2_reallocation_revisions WHERE reallocation_id = ? ORDER BY revision", String(c.after!.id));
      const on = (JSON.parse(written.at(-1)!.targets_json) as { goal_id: string }[]).map((t) => t.goal_id);
      const seen = on.filter(readable);
      return outOfDate(c, `target change for ${goalList(seen.map(nameOf), on.length - seen.length).join("")}`, on, written[0]!.note);
    }),
  ];
  for (const text of outdated.slice(0, OUT_OF_DATE_NAMED)) lines.push({ kind: "requests", text });
  if (outdated.length > OUT_OF_DATE_NAMED) lines.push({ kind: "requests", text: `${count(outdated.length - OUT_OF_DATE_NAMED, "more proposal")} ${outdated.length - OUT_OF_DATE_NAMED === 1 ? "goes" : "go"} out of date too` });
  const ended = closes("v2_alignments").length;
  if (ended) lines.push({ kind: "requests", text: count(ended, "alignment to this goal ends", "alignments to this goal end") });
  const expired = changes.filter((c) => c.table === "v2_request_targets" && c.op === "update" && c.after!.state === "expired").length;
  if (expired) lines.push({ kind: "requests", text: `${count(expired, "open agent request")} ${expired === 1 ? "expires" : "expire"}` });

  // The decision itself, as it is recorded.
  const me = changes.find((c) => c.table === self.table && String((c.after ?? c.before)!.id) === self.id);
  if (me?.after) {
    const a = me.after;
    const text =
      self.table === "v2_reallocations" && a.state === "approved"
        ? a.launch === "launched"
          ? "Recorded as launched"
          : a.launch === "not_yet"
            ? "Recorded as not yet: it stays approved, waiting for launch"
            : "Recorded as approved, not launched: agents keep the old targets"
        : self.table === "v2_reallocations" && a.state === "pending"
          ? "Recorded as your approval. Other goals in it still need one"
          : a.state === "approved"
        ? a.launch === "launched"
          ? `Recorded as approved and launched as version ${a.version}`
          : a.launch === "not_yet"
            ? "Recorded as not yet: it stays approved, waiting for launch"
            : "Recorded as approved, not launched: agents keep the current version"
        : a.state === "rejected"
          ? "Recorded as declined, with your reason"
          : a.state === "withdrawn"
            ? "Recorded as withdrawn"
            : `Recorded as ${a.state}`;
    lines.push({ kind: "record", text });
  }

  const quiet = !dirs.length && !lines.some((l) => l.kind === "spend");
  return { quiet, lines, titles, tables };
}

/** The preview of one decision on a change request, or on a target change. Throws exactly what the decision would throw. */
export const previewChangeRequest = (pp: PolicyPrincipal, goalId: string, id: string, action: ChangeRequestAction, b: Body) =>
  preview(pp, { table: "v2_change_requests", id }, action, () => changeRequestDecision(pp, goalId, id, action, b));
export const previewReallocation = (pp: PolicyPrincipal, id: string, action: ReallocationAction, b: Body) =>
  preview(pp, { table: "v2_reallocations", id }, action, () => reallocationDecision(pp, id, action, b));

async function preview(pp: PolicyPrincipal, self: Self, action: Foresight["action"], decision: () => () => void): Promise<Foresight> {
  take(`foresight:${pp.userId}`, PREVIEWS_PER_MINUTE, 60_000);
  const p = await previewTx(decision(), (changes) => describe(pp, self, changes));
  if (!p.ok) throw p.error;
  const { tables, ...seen } = p.observed!;
  // Events: the rows the decision would add, not every call (a first-time event already recorded adds none).
  const held = { events: tables.v2_events?.insert ?? 0, mail: p.outbound.filter((o) => o.kind === "mail").length };
  return { action, ...seen, held_back: held, ...(testIdpEnabled() ? { tables } : {}) };
}

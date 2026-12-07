import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { noteGoalsSent, noteGrantRead } from "../../oauth/grants";
import type { AskState, AskView } from "../../v2/asks";
import type { Condition, EvidenceLink } from "../../v2/changes-read";
import { get } from "../../v2/db";
import type { DevicePrincipal } from "../../v2/devices";
import { noteFirstMcpRead } from "../../v2/events";
import { EVIDENCE_KINDS, type SnapshotView } from "../../v2/evidence";
import { limitsOf, type Limit } from "../../v2/goal-limits";
import { goalObj, goalRow, type GoalRow, type Measure } from "../../v2/goals";
import { usd } from "../../v2/money.mts";
import { count } from "../../v2/plural.mts";
import { canReadGoal, type PolicyPrincipal } from "../../v2/policy";
import { latestMeasureReadings } from "../../v2/readings";
import { personName } from "../../v2/retention";
import { dropControls } from "../../v2/text-core.mts";
import { principalIn } from "../../v2/workspaces";

export const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;
/** The one tool that writes: it adds a link and changes nothing else (not destructive, not idempotent). */
export const ADDS_EVIDENCE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

/** Who is calling, from the token (route.ts puts it in authInfo.extra). */
export interface Caller {
  uid: string;
  /** The workspaces this token may read: the grant's one, or the device's granted ones. */
  workspaces: string[];
  kind: "app" | "device";
  /** An app's grant (lib/oauth/grants.ts); a device has none. */
  grant: string | null;
}

export function callerOf(ctx: ServerContext): Caller {
  const info = ctx.http?.authInfo;
  // Defense in depth: withMcpAuth already rejected unauthenticated requests.
  if (!info?.scopes.includes("goals:read")) throw new Error("Not authorized to read Align goals");
  const e = info.extra ?? {};
  if (typeof e.uid !== "string" || !Array.isArray(e.workspaces) || (e.kind !== "app" && e.kind !== "device")) throw new Error("Not authorized to read Align goals");
  return { uid: e.uid, workspaces: e.workspaces.filter((w): w is string => typeof w === "string"), kind: e.kind, grant: e.kind === "app" && typeof e.grant === "string" ? e.grant : null };
}

/**
 * An app read the goals: note it on its grant (`last_read_at`, "Last read the goals" on the Apps tab and a delivery
 * receipt on the Home), at most every 5 minutes. Only the four tools whose answer is the goals themselves call this,
 * and only when it holds at least one goal: align_list_goals, align_get_goal, align_get_brief (goals with their
 * measures and limits) and align_get_limits (goals with their limits), each at the launched version. A decision record
 * is not one (it holds one request's before and after, and the "after" of a rejected or unlaunched request is not the
 * goal agents read), nor are directives (their delivery has its own receipts), change requests (not agreed), asks or
 * activity. Connecting, initialize and tools/list are never reads (app/api/mcp/route.ts notes those as last_used_at).
 * Device tokens have no grant, so nothing is noted for them. The same call records which goal versions Align sent the
 * app (lib/oauth/grants.ts noteGoalsSent, main #56): the decision value card names the apps Align sent the version a
 * launch made. align_get_goal for an older version records that version: it is what Align sent.
 */
export function readGoals(ctx: ServerContext, pp: PolicyPrincipal, goals: { id: string; version: number }[]) {
  const c = callerOf(ctx);
  if (!goals.length || !c.grant) return;
  noteGrantRead(c.grant);
  noteGoalsSent(c.grant, pp.wsId, goals);
}

/** The one workspace this call reads, as a policy principal (the person's current role and teams). A read tool's call
 *  notes the workspace's first MCP read (a product event); the evidence tool, a write, passes `read: false`. */
export function enter(ctx: ServerContext, workspace: string | undefined, { read = true }: { read?: boolean } = {}): PolicyPrincipal {
  const c = callerOf(ctx);
  let ws: string;
  if (workspace !== undefined) {
    if (!c.workspaces.includes(workspace)) throw new Error("Workspace not found");
    ws = workspace;
  } else if (c.workspaces.length === 1) ws = c.workspaces[0];
  else if (c.kind === "device" && c.workspaces.length > 1) throw new Error("Name a workspace: this device can read several");
  else if (c.kind === "device") throw new Error("This device has no workspaces. Approve it for one in Align.");
  else throw new Error("Workspace not found");
  // principalIn reads the membership now: a person who left or was removed is no longer in it.
  const who: DevicePrincipal = { kind: "device", user: { id: c.uid, name: "", email: "" }, deviceId: "", deviceName: "", grants: new Set([ws]) };
  const pp = principalIn(who, ws);
  if (!pp.wsRole) throw new Error("Workspace not found");
  if (read) noteFirstMcpRead(ws, c.uid, c.kind);
  return pp;
}

// ---- people's text, marked as data ----

export const UT = z.object({ untrusted_text: z.string() });
export type UT = z.infer<typeof UT>;
/** People's text as stored is cleaned already (lib/v2/text-core.mts); control characters are dropped again here (but
 *  tabs and line breaks), so none reaches an AI app from text stored before that rule (E2E-WEB cycle 14 C14-1). */
export const ut = (s: string): UT => ({ untrusted_text: dropControls(s) });
export const utOrNull = (s: string | null) => (s === null ? null : ut(s));
/** For the text summary: control characters dropped as in `ut`, < and > escaped, so the text can't close its tag. */
export const tag = (s: string) => `<untrusted-text>${dropControls(s).replace(/</g, "&lt;").replace(/>/g, "&gt;")}</untrusted-text>`;
/** A person in a summary: "you" for the person the token acts for, as the web app says it (c9 W3), else their name as
 *  people's text. */
export const who = (p: { id: string; name: { untrusted_text: string } }, me: string) => (p.id === me ? "you" : tag(p.name.untrusted_text));
/** A change request's state in the app's words: "declined" for `rejected` (the state value stays), as the web app and
 *  the decision record say it (c9 W2). */
export const crStateWord = (state: string) => (state === "rejected" ? "declined" : state);

export function result<T extends Record<string, unknown>>(structured: T, summary: string) {
  return { content: [{ type: "text" as const, text: summary }], structuredContent: structured };
}

export const wsInput = { workspace: z.string().max(64).optional().describe("The workspace ID (ws_...). Only needed when your computer can access multiple workspaces.") };

// ---- shared shapes ----

export const Person = z.object({ id: z.string(), name: UT });
export const Team = z.object({ id: z.string(), name: UT }).nullable();
export const WorkspaceOut = z.object({ id: z.string(), name: UT });
export const MeasureOut = z.object({ id: z.string(), text: UT, target: UT.nullable() });
export const ReadingOut = z.object({ value: UT.nullable(), source: z.enum(["self", "ci", "command"]), observed_at: z.string() });
export const MeasureWithReadingOut = MeasureOut.extend({ latest_reading: ReadingOut.nullable() });
export const Level = z.enum(["company", "team"]);
export const VisibilityOut = z.enum(["private", "team", "workspace"]);
export const StatusOut = z.enum(["active", "achieved", "dropped"]);
export const Parent = z.object({ id: z.string(), title: UT, version: z.number(), reviewed_version: z.number().nullable(), stale: z.boolean() });

export const userName = (id: string) => personName(id, get<{ name: string }>("SELECT name FROM ba_user WHERE id = ?", id)?.name);
export const person = (id: string, name = userName(id)) => ({ id, name: ut(name) });
export const personOut = (p: { id: string; name: string }) => person(p.id, p.name);
export const teamOf = (podId: string | null) => {
  const t = podId ? get<{ id: string; name: string }>("SELECT id, name FROM v2_pods WHERE id = ?", podId) : undefined;
  return t ? { id: t.id, name: ut(t.name) } : null;
};
export const measuresOut = (ms: Measure[]) => ms.map((m) => ({ id: m.id, text: ut(m.text), target: m.target === null || m.target === undefined ? null : ut(m.target) }));
export function measuresWithReadings(g: GoalRow, ms: Measure[]): z.infer<typeof MeasureWithReadingOut>[] {
  const readings = latestMeasureReadings(g.ws_id, g.id, ms);
  return measuresOut(ms).map((measure) => {
    const reading = readings[measure.id];
    return { ...measure, latest_reading: reading ? { value: reading.value_text === null ? null : ut(reading.value_text), source: reading.source, observed_at: reading.observed_at } : null };
  });
}

export const clipped = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);
export const readingLine = (r: z.infer<typeof ReadingOut>, clip = 80) =>
  `${r.value ? tag(clipped(r.value.untrusted_text, clip)) : "unknown"}, ${{ self: "self-reported", ci: "reported with a CI credential", command: "reported from a machine" }[r.source]}, ${r.observed_at}`;

export const workspaceOf = (pp: PolicyPrincipal) => ({ id: pp.wsId, name: ut(get<{ name: string }>("SELECT name FROM v2_workspaces WHERE id = ?", pp.wsId)?.name ?? "") });
/** Only goal ids this person can read. */
export const readableIds = (pp: PolicyPrincipal, ids: string[]) =>
  ids.filter((id) => {
    const d = goalRow(pp.wsId, id);
    return !!d && canReadGoal(pp, goalObj(d));
  });

// ---- limits, shared with apps by the 2026-10-29 ruling in v2 terms ----

/**
 * Whether a connected app or device reads this goal's limits (the founder's 2026-10-29 ruling, restated for v2 people
 * and teams): a workspace owner reads every readable goal's; anyone else reads the limits of goals owned by a team they
 * are in, and of goals they own themselves; a person in no team reads company goals' limits (and their own). In the web
 * app limits follow goal visibility; through MCP they are narrower, so one team's apps don't carry another team's
 * limits. Every other tool output that holds limits uses this too (`limits: null` when they are not shared).
 */
export function limitsShared(pp: PolicyPrincipal, g: GoalRow): boolean {
  if (!canReadGoal(pp, goalObj(g))) return false;
  if (pp.wsRole === "owner" || g.owner_id === pp.userId) return true;
  if (pp.pods.size === 0) return g.level === "company";
  return !!g.pod_id && pp.pods.has(g.pod_id);
}

export const LIMIT_TYPES = ["must", "must_not", "out_of_scope"] as const;
export const LIMIT_WORDS: Record<(typeof LIMIT_TYPES)[number], string> = { must: "Must", must_not: "Must not", out_of_scope: "Out of scope" };
export const LimitOut = z.object({
  id: z.string(),
  type: z.enum(LIMIT_TYPES),
  text: UT,
  source: z.object({ kind: z.enum(["meeting", "manual"]), title: UT, date: z.string() }).nullable(),
});
export const limitOut = (l: Limit): z.infer<typeof LimitOut> => ({ id: l.id, type: l.type, text: ut(l.text), source: l.source ? { kind: l.source.kind, title: ut(l.source.title ?? ""), date: l.source.date } : null });
/** The goal's (or a stored version's) limits as MCP shows them, or null when they are not shared with this caller. */
export const limitsFor = (pp: PolicyPrincipal, g: GoalRow, stored: { limits_json: string } = g) => (limitsShared(pp, g) ? limitsOf(stored).map(limitOut) : null);
/** One limit in a text summary; `clip` shortens its text there (structuredContent always has it whole). */
export const limitLine = (l: z.infer<typeof LimitOut>, indent = "  ", clip = 160) =>
  `${indent}- ${LIMIT_WORDS[l.type]}: ${tag(clipped(l.text.untrusted_text, clip))}${l.source ? ` (${l.source.kind}${l.source.title.untrusted_text ? ` ${tag(clipped(l.source.title.untrusted_text, 40))}` : ""}, ${l.source.date})` : ""}`;

/** A text summary of at most `max` characters: `head`, as many `lines` as fit (then how many were left out), `tail`. */
export function capped(head: string, lines: string[], tail: string, max: number): string {
  const out = [head];
  let len = head.length + tail.length + 2;
  let i = 0;
  for (; i < lines.length; i++) {
    if (len + lines[i].length + 1 > max - 90) break;
    out.push(lines[i]);
    len += lines[i].length + 1;
  }
  if (i < lines.length) out.push(`(${count(lines.length - i, "more line")} not shown here; structuredContent has everything.)`);
  out.push(tail);
  return out.join("\n").slice(0, max);
}

// ---- evidence, snapshots, conditions ----

export const EvidenceOut = z.object({
  id: z.string(),
  revision: z.number(),
  kind: z.enum(EVIDENCE_KINDS),
  url: UT,
  label: UT,
  source: z.enum(["person", "agent"]),
  reported_as: z.enum(["self-reported", "agent-reported"]),
  added_by: Person,
  added_at: z.string(),
});
const NUM_KEYS = ["requests", "input", "output", "cache_read", "cache_write_5m", "cache_write_1h", "cache_write_unsplit", "est_list_usd_micros", "unpriced_requests"] as const;
export const NumsOut = z
  .object(Object.fromEntries(NUM_KEYS.map((k) => [k, z.number()])) as Record<(typeof NUM_KEYS)[number], z.ZodNumber>)
  .extend({ cost_usd: z.string().describe("Human-readable estimated cost in USD, for example \"$0.06\".") });
export const SumsOut = NumsOut.extend({ by_basis: z.record(z.string(), NumsOut) });
export const SnapshotOut = z.object({
  revision: z.number(),
  recorded_by: z.literal("align"),
  recorded_at: z.string(),
  window: z.object({ from: z.string(), to: z.string(), days: z.number() }),
  /** null when this person may not read spend (spend_hidden). */
  spend: z.object({ total: SumsOut, by_model: z.array(SumsOut.extend({ model: UT })) }).nullable(),
  spend_hidden: z.boolean(),
  bound_sessions: z.number(),
  last_activity_at: z.string().nullable(),
});

export const evidenceOut = (e: EvidenceLink): z.infer<typeof EvidenceOut> => ({
  id: e.id,
  revision: e.revision,
  kind: e.kind,
  url: ut(e.url),
  label: ut(e.label),
  source: e.source,
  reported_as: e.reported_as,
  added_by: person(e.added_by.id, e.added_by.name),
  added_at: e.added_at,
});
type Sums = { [K in (typeof NUM_KEYS)[number]]: number } & { by_basis: Record<string, { [K in (typeof NUM_KEYS)[number]]: number }> };
export const numsOut = (n: { [K in (typeof NUM_KEYS)[number]]: number }) => ({
  ...(Object.fromEntries(NUM_KEYS.map((k) => [k, n[k]])) as { [K in (typeof NUM_KEYS)[number]]: number }),
  cost_usd: usd(n.est_list_usd_micros),
});
export const sumsOut = (s: Sums) => ({ ...numsOut(s), by_basis: Object.fromEntries(Object.entries(s.by_basis).map(([b, n]) => [b, numsOut(n)])) });
export const snapshotOut = (s: SnapshotView | null): z.infer<typeof SnapshotOut> | null =>
  s && {
    revision: s.revision,
    recorded_by: "align",
    recorded_at: s.recorded_at,
    window: { from: s.window.from, to: s.window.to, days: s.window.days },
    spend: s.spend && { total: sumsOut(s.spend.total), by_model: s.spend.by_model.map((m) => ({ ...sumsOut(m), model: ut(m.model) })) },
    spend_hidden: s.spend_hidden,
    bound_sessions: s.bound_sessions,
    last_activity_at: s.last_activity_at,
  };
export const evidenceLine = (me: string) => (e: z.infer<typeof EvidenceOut>) => `  - revision ${e.revision} ${e.kind}, ${e.reported_as} by ${who(e.added_by, me)}: ${tag(e.label.untrusted_text)} ${tag(e.url.untrusted_text)}`;
export const snapshotLine = (s: z.infer<typeof SnapshotOut> | null) =>
  !s
    ? "  No Align snapshot for this revision."
    : `  Recorded by Align at revision ${s.revision} (${s.recorded_at}): ${s.spend ? `${usd(s.spend.total.est_list_usd_micros)} estimated over ${s.window.days} days in ${count(s.spend.total.requests, "request")}` : "spend hidden"}, ${count(s.bound_sessions, "bound session")}, last activity ${s.last_activity_at ?? "none"}.`;

/** A counter's "Accept if…" condition: the approver's words, and whether the requester acknowledged it (never verified). */
export const ConditionOut = z.object({ revision: z.number(), text: UT, acknowledged_by: Person.nullable(), acknowledged_at: z.string().nullable() });
export const conditionOut = (c: Condition | null): z.infer<typeof ConditionOut> | null =>
  c && { revision: c.revision, text: ut(c.text), acknowledged_by: c.acknowledged_by ? person(c.acknowledged_by.id, c.acknowledged_by.name) : null, acknowledged_at: c.acknowledged_at };
export const conditionLine = (c: z.infer<typeof ConditionOut>, me: string, indent = "  ") =>
  `${indent}Accept if (revision ${c.revision}): ${tag(c.text.untrusted_text)}; ${c.acknowledged_by ? `acknowledged by ${who(c.acknowledged_by, me)} at ${c.acknowledged_at}` : "not confirmed yet"}.`;

// ---- asks (shared between align_get_asks and align_get_brief) ----

export const ASK_STATES = ["open", "accepted", "done", "declined", "withdrawn"] as const satisfies readonly AskState[];
export const AskOut = z.object({
  id: z.string(),
  state: z.enum(ASK_STATES),
  team: z.object({ id: z.string(), name: UT }),
  goal: z.object({ id: z.string(), title: UT }).nullable(),
  text: UT,
  from_label: UT.nullable(),
  requester: Person,
  source: z.object({ kind: z.enum(["meeting", "manual"]), title: UT.nullable(), date: z.string() }),
  mentions: z.array(z.object({ n: z.number(), date: z.string(), text: UT, source_title: UT, added_by: Person })),
  decided_by: Person.nullable(),
  decided_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  waiting_on_me: z.boolean(),
});

/** Asks are read by the person who recorded them, the asked team's members and leads, and workspace owners (checked
 *  here again, after lib/v2/asks.ts); a goal the caller can't read is shown as null. */
export const askReadable = (pp: PolicyPrincipal, a: AskView) => pp.wsRole === "owner" || a.requester.id === pp.userId || pp.pods.has(a.team.id);

export function askOut(pp: PolicyPrincipal, a: AskView): z.infer<typeof AskOut> {
  const g = a.goal ? goalRow(pp.wsId, a.goal.id) : undefined;
  return {
    id: a.id,
    state: a.state,
    team: { id: a.team.id, name: ut(a.team.name) },
    goal: g && canReadGoal(pp, goalObj(g)) ? { id: g.id, title: ut(a.goal!.title) } : null,
    text: ut(a.text),
    from_label: a.from_label === null ? null : ut(a.from_label),
    requester: person(a.requester.id, a.requester.name),
    source: { kind: a.source.kind, title: a.source.title === null ? null : ut(a.source.title), date: a.source.date },
    mentions: a.mentions.map((m) => ({ n: m.n, date: m.date, text: ut(m.text), source_title: ut(m.source_title), added_by: person(m.added_by.id, m.added_by.name) })),
    decided_by: a.decided_by ? person(a.decided_by.id, a.decided_by.name) : null,
    decided_at: a.decided_at,
    created_at: a.created_at,
    updated_at: a.updated_at,
    waiting_on_me: a.waiting_on_me,
  };
}

// ---- brief overflow formatting ----

export const BRIEF_MAX = 1800;
export type BriefSection = { heading: string; lines: string[]; item?: string };

export function briefText(head: string, sections: BriefSection[], tail: string, visible: number[]) {
  const lines = sections.flatMap(({ heading, lines, item = "line" }, index) => {
    const omitted = lines.length - visible[index];
    return [heading, ...lines.slice(0, visible[index]), ...(omitted ? [`- and ${count(omitted, `more ${item}`)} in the structured result`] : [])];
  });
  return [head, ...lines, tail].join("\n");
}

export function briefWithOverflow(head: string, sections: BriefSection[], tail: string, visible: number[]) {
  let added = true;
  while (added) {
    added = false;
    for (const [index, section] of sections.entries()) {
      if (visible[index] === section.lines.length) continue;
      visible[index]++;
      if (briefText(head, sections, tail, visible).length <= BRIEF_MAX) added = true;
      else visible[index]--;
    }
  }
  return briefText(head, sections, tail, visible);
}

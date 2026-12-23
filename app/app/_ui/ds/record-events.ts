import type { Part, RecordKind } from "@/lib/v2/record";
import { iso } from "@/lib/v2/text-core.mts";
import type { ChangeFields, ChangeRequest } from "../types";
import { deliveryStatement, type Delivery } from "./evidence-facts.mts";

// The decision record's events (LIM-2472 workstream S, item 1): who did what, when, to which object, from which
// source, built only from what Align recorded and the reader may read:
//  - a change request (GET …/goals/<goal>/change-requests/<id>, or the workspace list): its revisions, evidence,
//    condition acknowledgement, decision and launch decision, each with the person the server names;
//  - the workspace audit log (GET …/audit, workspace owners only): one row per recorded action, with the sentence the
//    server writes for it (lib/v2/record.ts).
// The source of an event is said only as far as Align records it. The audit log keeps no channel: a row is a person's
// when it names one ("Recorded in Align") and Align's when it doesn't, never the browser's or an app's.

export type Source = "person" | "app" | "device" | "align";

export const KIND_WORDS: Record<RecordKind, string> = {
  proposal: "Proposals",
  counter: "Suggested changes",
  evidence: "Evidence",
  condition: "Conditions",
  decision: "Decisions",
  launch: "Launches",
  goal: "Goals",
  budget: "Budgets",
  access: "People and access",
  session: "Agents",
  other: "Other",
};

export interface RecordEvent {
  id: string;
  at: string;
  kind: RecordKind;
  actor: { id: string; name: string } | null;
  source: Source;
  /** The sentence after the person's name, with a link for each thing it names. */
  what: string | Part[];
  /** For change-request events: the request, so a card can show what the plan was and what it became. */
  cr?: ChangeRequest;
  /** A counter: the fields before and after this revision. */
  compare?: { before: ChangeFields; after: ChangeFields; beforeLabel: string; afterLabel: string };
  /** Free text the person wrote (a reason, a note, a condition), shown quoted. */
  quote?: string;
  /** Evidence: a link and how it is classed (never verified by Align). */
  link?: { url: string; label: string; reported: "self-reported" | "agent-reported" };
  tone?: "pending" | "approved" | "launched" | "declined" | "retry" | "neutral" | "accent";
  /** Where the time comes from when it isn't the event's own recorded time (said on the card). */
  timeNote?: string;
  /** The reads carry no time for it: `at` only orders it (right after what it answers); the card shows no time. */
  noTime?: boolean;
  /** Counts as Align has them now, not an event with its own time (a launch's delivery): the card says so. */
  asOfNow?: boolean;
  /** The event's evidence class, when it is evidence rather than an action: the timeline shows it as its source. */
  evidence?: "receipt" | "unobserved";
}

/** Every event one change request recorded, oldest first, in words for `me`. `audit`: the workspace audit rows when the
 *  reader may read them (owners), used only for times the request read doesn't carry (accepting a suggested change). */
export function changeRequestEvents(ws: string, cr: ChangeRequest, me: string, audit: AuditRow[] = []): RecordEvent[] {
  const goal: Part = { text: cr.goal.title, href: `/app/w/${ws}/goals/${cr.goal.id}` };
  const link = (text: string): Part => ({ text, href: `/app/w/${ws}/record?cr=${cr.id}` });
  /** "Mei's proposal on <goal>", in a sentence that opens with `actor` (lib/v2/record.ts says the same of an audit row). */
  const it = (actor: { id: string } | null): Part[] => [
    link(`${cr.requester.id === me ? "your" : cr.requester.id === actor?.id ? "their" : `${iso(cr.requester.name)}'s`} proposal`),
    " on ",
    goal,
  ];
  const out: RecordEvent[] = [];
  const revs = [...cr.revisions].sort((a, b) => a.revision - b.revision);
  // The plan as it was before the request: the diff's before side (the fields the request touches).
  const base = cr.diff.before;
  revs.forEach((r, i) => {
    if (i === 0) {
      out.push({
        id: `${cr.id}:r${r.revision}`,
        at: r.created_at,
        kind: "proposal",
        actor: r.author,
        // Change requests are created only from a signed-in browser (no MCP tool or device route creates one).
        source: "person",
        what: ["proposed ", link("a change"), " to ", goal, `, then at version ${r.base_version}`],
        compare: { before: base, after: { ...base, ...r.changes }, beforeLabel: `Version ${r.base_version}`, afterLabel: "Proposed" },
        quote: cr.reason || undefined,
        tone: "neutral",
        cr,
      });
    } else {
      const prev = revs[i - 1];
      out.push({
        id: `${cr.id}:r${r.revision}`,
        at: r.created_at,
        kind: "counter",
        actor: r.author,
        source: "person",
        what: [r.author.id === cr.requester.id ? "updated " : "suggested a change to ", ...it(r.author), ` (revision ${r.revision})`],
        compare: { before: { ...base, ...prev.changes }, after: { ...base, ...r.changes }, beforeLabel: `Revision ${prev.revision}`, afterLabel: `Revision ${r.revision}` },
        quote: r.condition ? `Accept if: ${r.condition}` : (r.note ?? undefined),
        tone: "accent",
      });
    }
    for (const e of r.evidence) {
      out.push({
        id: `${cr.id}:ev:${e.id}`,
        at: e.added_at,
        kind: "evidence",
        actor: e.added_by,
        // Evidence records its source: "agent" arrives only through the MCP tool align_add_change_request_evidence.
        source: e.source === "agent" ? "app" : "person",
        what: ["added evidence to ", ...it(e.added_by), ` (revision ${e.revision})`],
        link: { url: e.url, label: e.label, reported: e.reported_as },
        tone: "neutral",
      });
    }
    if (r.acknowledged_by && r.acknowledged_at) {
      out.push({
        id: `${cr.id}:ack:${r.revision}`,
        at: r.acknowledged_at,
        kind: "condition",
        actor: r.acknowledged_by,
        source: "person",
        what: ["confirmed the condition on ", ...it(r.acknowledged_by), ` (revision ${r.revision})`],
        quote: r.condition ?? undefined,
        tone: "neutral",
      });
    }
  });
  // Accepting a suggested change writes no revision and no time on the request: the latest revision being someone
  // else's counter while the request has left "countered" (pending again, then approved or declined) says it was
  // accepted. Its time is the audit row's for owners; anyone else's read has none (a server ask).
  const last = revs[revs.length - 1];
  if (last && revs.length > 1 && last.author.id !== cr.requester.id && ["pending", "approved", "rejected"].includes(cr.state)) {
    const row = audit.filter((a) => a.action === "change_request.counter_accepted" && a.object_id === cr.id).sort((a, b) => b.at.localeCompare(a.at))[0];
    out.push({
      id: `${cr.id}:accepted:${last.revision}`,
      at: row?.at ?? last.created_at,
      noTime: !row,
      kind: "counter",
      actor: cr.requester,
      source: "person",
      what: ["accepted the suggested change to ", ...it(cr.requester), ` (revision ${last.revision})`],
      tone: "neutral",
    });
  }
  // Withdrawn and superseded record no decided_at; withdrawing or superseding closes the request, so its last update
  // (updated_at) is when that happened. Said as such on the card.
  if (!cr.decided_at && (cr.state === "withdrawn" || (cr.state === "superseded" && !cr.out_of_date))) {
    out.push({
      id: `${cr.id}:closed`,
      at: cr.updated_at,
      timeNote: `Time of the proposal's last change: ${cr.state === "withdrawn" ? "withdrawing it" : "going out of date"} closed it, so nothing changed after.`,
      kind: "decision",
      actor: cr.state === "withdrawn" ? cr.requester : null,
      source: cr.state === "withdrawn" ? "person" : "align",
      what: cr.state === "withdrawn" ? ["withdrew ", ...it(cr.requester)] : ["closed ", ...it(null), ": the goal changed another way first"],
      tone: "neutral",
    });
  }
  // Approved, and then the goal changed another way before a launch: the approval above stands in the record, and this is
  // who changed the goal and how.
  if (cr.state === "superseded" && cr.out_of_date) {
    const o = cr.out_of_date;
    const did = { closed: `marked the goal ${o.status}`, proposal: `launched another proposal as version ${o.version}`, targets: `launched a target change as version ${o.version}`, edit: `saved version ${o.version} of the goal` }[o.how];
    out.push({
      id: `${cr.id}:out-of-date`,
      at: o.at,
      kind: "decision",
      actor: o.by,
      source: "person",
      what: [`${did}, so `, ...it(o.by), " went out of date"],
      tone: "neutral",
    });
  }
  if (cr.decided_at && (cr.state !== "superseded" || cr.approved_by)) {
    const decided = {
      approved: { actor: cr.approved_by, did: "approved ", tone: "approved" as const },
      rejected: { actor: cr.rejected_by, did: "declined ", tone: "declined" as const },
      withdrawn: { actor: cr.requester, did: "withdrew ", tone: "neutral" as const },
      superseded: { actor: cr.approved_by, did: "approved ", tone: "approved" as const },
    }[cr.state as "approved" | "rejected" | "withdrawn" | "superseded"];
    if (decided) {
      out.push({
        id: `${cr.id}:decided`,
        at: cr.decided_at,
        kind: "decision",
        actor: decided.actor,
        source: decided.actor ? "person" : "align",
        what: [decided.did, ...it(decided.actor), ...(decided.did === "approved " ? [` (revision ${cr.revision})`] : [])],
        cr,
        quote: cr.state === "rejected" ? (cr.rejection_reason ?? undefined) : (cr.decision_note ?? undefined),
        tone: decided.tone,
      });
    }
  }
  if (cr.launch_decided_at && (cr.launch === "launched" || cr.launch === "not_yet")) {
    out.push({
      id: `${cr.id}:launch`,
      at: cr.launch_decided_at,
      kind: "launch",
      actor: cr.launch_decided_by,
      source: cr.launch_decided_by ? "person" : "align",
      what:
        cr.launch === "launched"
          ? ["launched ", ...it(cr.launch_decided_by), cr.version ? ` as version ${cr.version}` : "", cr.condition?.open_at_launch ? ", with the condition still open" : ""]
          : ["decided not to launch ", ...it(cr.launch_decided_by), " yet"],
      tone: cr.launch === "launched" ? "launched" : "retry",
    });
  }
  return out;
}

/**
 * A launched request's delivery as the last event of its record (LIM-2472 round 2): the same sentence as the review's
 * and Work's delivery statement, from …/value. The read carries counts, not a time per receipt, so the event is placed
 * right after the launch (its `at` only orders it) and says it is as of now. A Receipt when a session sent one or an app
 * was sent the version; Not observed when neither; null `d` (the read failed) is said as such.
 */
export function deliveryEvent(cr: ChangeRequest, d: Delivery | null): RecordEvent {
  const s = d?.delivery;
  const got = !!d && ((s?.received ?? 0) > 0 || (d.apps?.items.length ?? 0) > 0);
  // Not observed only when the reader sees every app (an owner): a non-owner's empty list is only their own apps.
  const cls = !d ? undefined : got ? ("receipt" as const) : d.apps?.everyone ? ("unobserved" as const) : undefined;
  return {
    id: `${cr.id}:delivery`,
    at: new Date(new Date(cr.launch_decided_at ?? cr.updated_at).getTime() + 1).toISOString(),
    kind: "launch",
    actor: null,
    source: "align",
    // The timeline names Align as the actor, so the statement's own "Align …" starts lower case after it.
    what: deliveryStatement(cr.version!, d).replace(/^Align /, ""),
    asOfNow: true,
    evidence: cls,
  };
}

export interface AuditRow {
  at: string;
  actor: { id: string; name: string } | null;
  action: string;
  object_id: string | null;
  kind: RecordKind;
  /** What follows the person's name, with a link for each thing it names (lib/v2/record.ts). */
  say: Part[];
}

/** Audit rows as events. Rows about a change request already shown from its own record (`shown`) are left out. */
export function auditEvents(rows: AuditRow[], shown: Set<string>): RecordEvent[] {
  return rows
    .filter((r) => !(r.action.startsWith("change_request.") && r.object_id && shown.has(r.object_id)))
    .map((r, i) => ({
      id: `audit:${i}:${r.at}`,
      at: r.at,
      kind: r.kind,
      actor: r.actor,
      source: r.actor ? "person" : "align",
      what: r.say,
      tone: "neutral",
    }));
}

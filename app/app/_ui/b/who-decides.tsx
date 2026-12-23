"use client";
import { Disclosure, LaneMap, NeedAction, type LaneCard, type LaneCardState, type LaneLink } from "../ds";
import { when } from "../kit";
import type { ChangeRequest } from "../types";
import type { Act } from "./act";
import { nameList, outOfDateLine, proposedVersion, PUT_OFF } from "./model";

// Role-lane decision map built on canonical ds/lane-map.tsx. Lanes are columns: the person asking, the approvers,
// and the people who can launch. Cards are the states lib/v2/changes.ts has; the request's own is "Now", the way it
// came is "Done", and the states one step away are "next". A step is this person's exactly when its `cr.can` flag
// says so, and pressing it hands the choice to ReviewActions (`onAct`), which confirms and sends.

type Node = "asked" | "update" | "suggested" | "withdrawn" | "deciding" | "declined" | "approved" | "launched";

interface Edge {
  from: Node;
  to: Node;
  label: string;
  act?: Act;
  can: boolean;
  who: { id: string; name: string }[];
}

// Rows chosen so most steps are straight lines between neighbours: from "Waiting for a decision" (row 1) the suggested
// change sits beside it on the left, "Approved, not launched" beside it on the right, "Declined" right under it, and
// "Launched" under "Approved". Only "Approve and launch" and the way in from "Asked" run through a gutter.
const ROW: Record<Node, number> = { asked: 0, suggested: 1, deciding: 1, approved: 1, update: 2, declined: 2, launched: 2, withdrawn: 3 };
const LANE: Record<Node, "asking" | "approvers" | "launch"> = {
  asked: "asking",
  update: "asking",
  suggested: "asking",
  withdrawn: "asking",
  deciding: "approvers",
  declined: "approvers",
  approved: "launch",
  launched: "launch",
};
const ORDER: Node[] = ["asked", "suggested", "deciding", "approved", "update", "declined", "launched", "withdrawn"];

function currentNode(cr: ChangeRequest): Node | null {
  if (cr.state === "pending") return cr.behind ? "update" : "deciding";
  if (cr.state === "countered") return "suggested";
  if (cr.state === "withdrawn") return "withdrawn";
  if (cr.state === "rejected") return "declined";
  if (cr.state === "approved") return cr.launch === "launched" ? "launched" : cr.launch === "superseded" ? null : "approved";
  return null;
}

function cardsFor(cr: ChangeRequest, me: string): Record<Node, { title: string; meaning: string }> {
  const v = proposedVersion(cr);
  const req = cr.requester.id === me ? "You" : cr.requester.name;
  return {
    asked: { title: "Asked", meaning: `${req} asked to change v${cr.base_version} into v${v}.` },
    update: {
      title: "Needs an update",
      meaning: cr.behind ? `The goal moved on to v${cr.goal.version}. The proposal must be updated before anyone can approve it.` : "If the goal gets a newer version first, the proposal must be updated before anyone can approve it.",
    },
    suggested: { title: "Change suggested", meaning: "An approver suggested a different change; the person asking accepts it or withdraws." },
    withdrawn: { title: "Withdrawn", meaning: "The person asking withdrew it. The goal doesn't change." },
    deciding: { title: "Waiting for a decision", meaning: "An approver approves it, suggests a change, or declines it." },
    declined: { title: "Declined", meaning: "Declined with a reason. The goal doesn't change." },
    approved: {
      title: cr.launch === "not_yet" ? PUT_OFF : "Approved, not yet launched",
      meaning:
        cr.launch === "not_yet" && cr.launch_decided_by
          ? `${cr.launch_decided_by.id === me ? "You" : cr.launch_decided_by.name} put it off ${when(cr.launch_decided_at)}. Agents keep v${cr.base_version}; v${v} can still be launched.`
          : `Approval is recorded. Agents keep v${cr.base_version} until someone launches v${v}.`,
    },
    launched: { title: cr.launch === "launched" ? `Launched as v${cr.version}` : "Launched", meaning: "It is the goal's version now. Align sends it to the agents on this goal and to any connected app that reads it." },
  };
}

function edgesFor(cr: ChangeRequest): Edge[] {
  const c = cr.can;
  const req = [cr.requester];
  return [
    { from: "asked", to: "deciding", label: "Ask", can: false, who: req },
    { from: "update", to: "deciding", label: `Update to v${cr.goal.version}`, act: "rebase", can: c.rebase && cr.behind, who: req },
    { from: "deciding", to: "launched", label: "Approve and launch", act: "approve_and_launch", can: c.approve_and_launch, who: cr.approvers },
    { from: "deciding", to: "approved", label: "Approve only", act: "approve", can: c.approve, who: cr.approvers },
    { from: "deciding", to: "suggested", label: "Suggest a change", act: "counter", can: c.counter, who: cr.approvers },
    { from: "deciding", to: "declined", label: "Decline", act: "reject", can: c.reject && cr.state === "pending", who: cr.approvers },
    { from: "deciding", to: "withdrawn", label: "Withdraw", act: "withdraw", can: c.withdraw && cr.state === "pending", who: req },
    { from: "suggested", to: "deciding", label: "Accept the change", act: "accept_counter", can: c.accept_counter, who: req },
    { from: "suggested", to: "declined", label: "Decline", act: "reject", can: c.reject && cr.state === "countered", who: cr.approvers },
    { from: "suggested", to: "withdrawn", label: "Withdraw", act: "withdraw", can: c.withdraw && cr.state === "countered", who: req },
    { from: "approved", to: "launched", label: "Launch", act: "launch", can: c.launch, who: cr.launchers },
    { from: "approved", to: "approved", label: "Not yet", act: "not_yet", can: c.not_yet && cr.launch !== "not_yet", who: cr.launchers },
  ];
}

function passed(cur: Node | null, cr: ChangeRequest): Set<Node> {
  const s = new Set<Node>(["asked"]);
  if (cur === "approved" || cur === "launched" || cur === "declined" || cur === "suggested" || cr.approved_by) s.add("deciding");
  if (cr.launch === "superseded") s.add("approved");
  if (cur === "launched" && cr.launch_decided_at && cr.decided_at && cr.launch_decided_at !== cr.decided_at) s.add("approved");
  s.delete(cur as Node);
  return s;
}

const who = (ps: { id: string; name: string }[], me: string) => (ps.length ? ps.map((p) => (p.id === me ? "You" : p.name)).join(", ") : "Nobody yet");

/** Open role-lane map for a single change request, rendered via canonical ds/lane-map.tsx. */
export function WhoDecidesMap({ cr, me, onAct, picked = null }: { cr: ChangeRequest; me: string; onAct?: (a: Act) => void; picked?: Act | null }) {
  const cur = currentNode(cr);
  const done = passed(cur, cr);
  const words = cardsFor(cr, me);
  const all = edgesFor(cr);
  const out = all.filter((e) => e.from === cur && e.to !== e.from);
  const next = new Set(out.map((e) => e.to));

  const stateOf = (n: Node): LaneCardState => (n === cur ? "now" : done.has(n) ? "done" : next.has(n) ? "next" : "idle");

  const steps = (es: Edge[]) => (
    <ul className="flex flex-col gap-1" data-steps>
      {es.map((e) => (
        <li key={e.label} className="flex flex-wrap items-baseline gap-x-1.5 text-[12px]">
          {e.can && e.act && onAct ? (
            <NeedAction quiet dense onClick={() => onAct(e.act!)}>
              {picked === e.act ? `${e.label} (selected)` : e.label}
            </NeedAction>
          ) : (
            <span className={e.can ? "font-medium text-(--text-1)" : "text-(--text-2)"}>{e.label}</span>
          )}
          <span className="sr-only">, </span>
          <span className="text-(--text-3)">{e.can ? "(you)" : `${nameList(e.who, me)} can`}</span>
        </li>
      ))}
    </ul>
  );

  const laneCards: LaneCard[] = ORDER.map((n) => ({
    id: n,
    lane: LANE[n],
    row: ROW[n],
    title: words[n].title,
    body: words[n].meaning,
    state: stateOf(n),
    action:
      n === cur
        ? (() => {
            const own = all.filter((e) => e.from === n);
            return own.length ? steps(own) : undefined;
          })()
        : undefined,
  }));

  const links: LaneLink[] = [
    ...all.filter((e) => e.to !== e.from && done.has(e.from) && (done.has(e.to) || e.to === cur)).map((e) => ({ from: e.from, to: e.to, kind: "done" as const })),
    ...out.map((e) => ({ from: e.from, to: e.to, kind: e.can ? ("live" as const) : ("muted" as const) })),
  ];

  const lanes = [
    { id: "asking", label: "Asking", role: "The person who asked", people: who([cr.requester], me) },
    { id: "approvers", label: "Approvers", role: "Approve, suggest a change or decline", people: who(cr.approvers, me) },
    { id: "launch", label: "Launch", role: "Approvers and workspace owners", people: who(cr.launchers, me) },
  ];

  return (
    <div data-who-decides data-lane-map>
      {!cur && <p className="mb-2 text-[13px] text-(--text-2)">This proposal is out of date. {outOfDateLine(cr, me)} Nobody can act on it now.</p>}
      <LaneMap
        caption={`Who decides on ${cr.requester.name}'s proposal to change ${cr.goal.title}: asked by ${cr.requester.name}; approvers ${nameList(cr.approvers, me)}; can launch ${nameList(cr.launchers, me)}.${cur ? ` It is now: ${words[cur].title}.` : ""}`}
        lanes={lanes}
        cards={laneCards}
        links={links}
      />
    </div>
  );
}

/** Closed-by-default disclosure wrapping WhoDecidesMap for the review drawer (desktop only). */
export function WhoDecides({ cr, me, onAct }: { cr: ChangeRequest; me: string; onAct?: (a: Act) => void }) {
  return (
    <Disclosure className="hidden md:block" summary="See who decides">
      <WhoDecidesMap cr={cr} me={me} onAct={onAct} />
    </Disclosure>
  );
}

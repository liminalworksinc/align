import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { EVIDENCE_SCOPE } from "../../oauth/server";
import { diffWords, type FieldDiff } from "../../v2/change-words.mts";
import { addEvidence, changeRequestPrecedents, LAUNCH_STATES, PRECEDENT_STATES } from "../../v2/changes";
import { CHANGE_REQUEST_STATES, getChangeRequest, listChangeRequests, type ChangeDiff, type ChangeRequestSummary } from "../../v2/changes-read";
import { OUTCOMES } from "../../v2/core.mts";
import { V2Error } from "../../v2/errors";
import { EVIDENCE_KINDS } from "../../v2/evidence";
import type { ExpectationView } from "../../v2/expectations";
import { goalObj, goalRow } from "../../v2/goals";
import { launchWords, OUTCOME_WORDS } from "../../v2/launch-words";
import { count } from "../../v2/plural.mts";
import { canReadGoal, type PolicyPrincipal } from "../../v2/policy";
import {
  ADDS_EVIDENCE, ConditionOut, conditionLine, conditionOut, crStateWord, enter, EvidenceOut, evidenceLine, evidenceOut,
  MeasureOut, measuresOut, Person, person, READ_ONLY, readableIds, result, SnapshotOut, snapshotLine, snapshotOut,
  StatusOut, tag, UT, ut, who, WorkspaceOut, workspaceOf, wsInput,
} from "./format";

// ---------- align_list_change_requests ----------

/** Where an approved change request stands toward agents; null before approval. */
const LaunchOut = z.enum(LAUNCH_STATES).nullable();

const ChangeRequestOut = z.object({
  id: z.string(),
  goal: z.object({ id: z.string(), title: UT }),
  state: z.enum(CHANGE_REQUEST_STATES),
  launch: LaunchOut,
  requested_by: Person,
  base_version: z.number(),
  revision: z.number(),
  reason: UT,
  condition: ConditionOut.nullable(),
  evidence: z.array(EvidenceOut),
  snapshot: SnapshotOut.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
const ListChangesOut = z.object({ workspace: WorkspaceOut, state: z.enum(CHANGE_REQUEST_STATES).nullable(), change_requests: z.array(ChangeRequestOut) });

/** A change request is shown only on a goal this person can read (checked here as well as by the reader). */
const onReadableGoal = (pp: PolicyPrincipal, cr: { goal: { id: string } }) => {
  const g = goalRow(pp.wsId, cr.goal.id);
  return !!g && canReadGoal(pp, goalObj(g));
};

const changeOut = (cr: ChangeRequestSummary): z.infer<typeof ChangeRequestOut> => ({
  id: cr.id,
  goal: { id: cr.goal.id, title: ut(cr.goal.title) },
  state: cr.state,
  launch: cr.launch,
  requested_by: person(cr.requested_by.id, cr.requested_by.name),
  base_version: cr.base_version,
  revision: cr.revision,
  reason: ut(cr.reason),
  condition: conditionOut(cr.condition),
  evidence: cr.evidence.map(evidenceOut),
  snapshot: snapshotOut(cr.snapshot),
  created_at: cr.created_at,
  updated_at: cr.updated_at,
});

// ---------- align_get_decision_record ----------

const DiffOut = z.object({
  title: z.object({ before: UT, after: UT }).optional(),
  measures: z.object({ before: z.array(MeasureOut), after: z.array(MeasureOut) }).optional(),
  /** `hidden`: how many dependencies on each side the caller can't read (left out of the lists), or null. */
  depends_on: z.object({ before: z.array(z.string()), after: z.array(z.string()), hidden: z.object({ before: z.number(), after: z.number() }).nullable() }).optional(),
  status: z.object({ before: StatusOut, after: StatusOut }).optional(),
});
const ExpectationOut = z.object({
  goal_version: z.number(),
  measure_id: z.string(),
  measure_text: UT,
  expected: UT,
  due_on: z.string(),
  evidence: UT.nullable(),
  assignee: Person,
  created_at: z.string(),
  outcome: z.object({
    outcome: z.enum(OUTCOMES),
    note: UT.nullable(),
    evidence_url: UT.nullable(),
    reported_by: Person,
    reported_at: z.string(),
  }).nullable(),
});
function expectationOut(e: ExpectationView): z.infer<typeof ExpectationOut> {
  return {
    goal_version: e.goal_version,
    measure_id: e.measure_id,
    measure_text: ut(e.measure_text),
    expected: ut(e.expected),
    due_on: e.due_on,
    evidence: e.evidence === null ? null : ut(e.evidence),
    assignee: person(e.assignee.id, e.assignee.name),
    created_at: e.created_at,
    outcome: e.outcome ? {
      outcome: e.outcome.outcome,
      note: e.outcome.note === null ? null : ut(e.outcome.note),
      evidence_url: e.outcome.evidence_url === null ? null : ut(e.outcome.evidence_url),
      reported_by: person(e.outcome.reported_by.id, e.outcome.reported_by.name),
      reported_at: e.outcome.reported_at,
    } : null,
  };
}
function expectationLines(e: z.infer<typeof ExpectationOut>, me: string): string[] {
  const o = e.outcome;
  return [
    `Expected ${tag(e.expected.untrusted_text)} by ${e.due_on} for ${tag(e.measure_text.untrusted_text)} (self-reported by ${who(e.assignee, me)}).`,
    o ? `Reported ${OUTCOME_WORDS[o.outcome]} by ${who(o.reported_by, me)}, ${o.reported_at} (self-reported).` : "Not answered yet.",
  ];
}

const PrecedentOut = z.object({
  id: z.string(),
  state: z.enum(PRECEDENT_STATES),
  launch: z.enum(LAUNCH_STATES).nullable(),
  base_version: z.number(),
  resulting_version: z.number().nullable(),
  decided_at: z.string().nullable(),
  decided_by: Person.nullable(),
  shared_elements: z.array(z.object({
    kind: z.enum(["limit", "dependency", "measure", "field"]),
    element_key: z.string(),
    change: z.enum(["added", "removed", "changed"]),
    label: UT.nullable(),
  })),
  decision_note: UT.nullable(),
  rejection_reason: UT.nullable(),
  outcome: z.literal("never_assessed"),
});
const RecordOut = ChangeRequestOut.omit({ revision: true, created_at: true, updated_at: true }).extend({
  expectation: ExpectationOut.nullable(),
  decided_by: Person.nullable(),
  decision_note: UT.nullable(),
  diff: DiffOut,
  resulting_version: z.number().nullable(),
  launch_decided_by: Person.nullable(),
  launch_decided_at: z.string().nullable(),
  approved_without_evidence: z.boolean().nullable(),
  decided_at: z.string().nullable(),
  precedents: z.array(PrecedentOut).max(5),
});
const DecisionOut = z.object({ found: z.boolean(), decided: z.boolean(), record: RecordOut.nullable() });

function diffOut(pp: PolicyPrincipal, d: ChangeDiff): z.infer<typeof DiffOut> {
  const out: z.infer<typeof DiffOut> = {};
  if (d.title) out.title = { before: ut(d.title.before), after: ut(d.title.after) };
  if (d.measures) out.measures = { before: measuresOut(d.measures.before), after: measuresOut(d.measures.after) };
  if (d.depends_on) out.depends_on = { before: readableIds(pp, d.depends_on.before), after: readableIds(pp, d.depends_on.after), hidden: d.depends_on.hidden };
  if (d.status) out.status = { before: d.status.before, after: d.status.after };
  return out;
}

// ---------- align_add_change_request_evidence ----------

const AddEvidenceOut = z.object({
  evidence: EvidenceOut,
  change_request: z.object({ id: z.string(), goal: z.object({ id: z.string(), title: UT }), state: z.enum(CHANGE_REQUEST_STATES), revision: z.number(), evidence_count: z.number() }),
});

export function registerProposalTools(server: McpServer, { evidence }: { evidence: boolean }) {
  server.registerTool(
    "align_list_change_requests",
    {
      title: "List change requests",
      description: "Goal proposals you can read, newest first, showing whether an approved proposal has been launched to coding apps yet, any \"Accept if\" condition and whether the requester confirmed it, any supporting links (self-reported or agent-reported, never verified), and the activity snapshot recorded at its current revision. Optionally filter by state.",
      inputSchema: z.object({ state: z.enum(CHANGE_REQUEST_STATES).optional(), ...wsInput }),
      outputSchema: ListChangesOut,
      annotations: READ_ONLY,
    },
    async ({ state, workspace }, ctx) => {
      const pp = enter(ctx, workspace);
      const list = listChangeRequests(pp, state ?? null, 100)
        .filter((cr) => (!state || cr.state === state) && onReadableGoal(pp, cr))
        .slice(0, 100)
        .map(changeOut);
      const out = { workspace: workspaceOf(pp), state: state ?? null, change_requests: list };
      const lines = list.flatMap((cr) => [
        `- ${cr.id} ${crStateWord(cr.state)} on goal ${cr.goal.id} ${tag(cr.goal.title.untrusted_text)} from ${who(cr.requested_by, pp.userId)} (base version ${cr.base_version}, revision ${cr.revision}, ${count(cr.evidence.length, "evidence link")}): ${tag(cr.reason.untrusted_text)}`,
        ...(cr.launch ? [`  ${launchWords(cr.launch, cr.base_version, null)}`] : []),
        ...(cr.condition ? [conditionLine(cr.condition, pp.userId)] : []),
        ...cr.evidence.map(evidenceLine(pp.userId)),
        snapshotLine(cr.snapshot),
      ]);
      return result(out, [`${count(list.length, "change request")}${state ? ` (${crStateWord(state)})` : ""}.`, ...lines].join("\n"));
    },
  );

  server.registerTool(
    "align_get_decision_record",
    {
      title: "Get a decision record",
      description: "A decided goal proposal: who proposed it, who approved or declined it, the reason, what changed, whether it was launched and what version it became, any condition, supporting links, activity snapshot, and related earlier decisions.",
      inputSchema: z.object({ change_request_id: z.string().max(64), ...wsInput }),
      outputSchema: DecisionOut,
      annotations: READ_ONLY,
    },
    async ({ change_request_id, workspace }, ctx) => {
      const pp = enter(ctx, workspace);
      const cr = getChangeRequest(pp, change_request_id);
      if (!cr || !onReadableGoal(pp, cr)) return result({ found: false, decided: false, record: null }, `No change request ${change_request_id}.`);
      if (cr.state === "pending" || cr.state === "countered") return result({ found: true, decided: false, record: null }, `Change request ${cr.id} is ${cr.state}; it has no decision yet.`);
      if (cr.state === "withdrawn" || (cr.state === "superseded" && !cr.decided_by)) return result({ found: true, decided: false, record: null }, `Change request ${cr.id} was ${cr.state} without a decision.`);
      const base = changeOut(cr);
      const record: z.infer<typeof RecordOut> = {
        id: base.id,
        goal: base.goal,
        state: base.state,
        launch: base.launch,
        requested_by: base.requested_by,
        base_version: base.base_version,
        reason: base.reason,
        condition: base.condition,
        expectation: cr.expectation ? expectationOut(cr.expectation) : null,
        decided_by: cr.decided_by ? person(cr.decided_by.id, cr.decided_by.name) : null,
        decision_note: cr.decision_note === null ? null : ut(cr.decision_note),
        diff: diffOut(pp, cr.diff),
        evidence: base.evidence,
        snapshot: base.snapshot,
        resulting_version: cr.resulting_version,
        launch_decided_by: cr.launch_decided_by ? person(cr.launch_decided_by.id, cr.launch_decided_by.name) : null,
        launch_decided_at: cr.launch_decided_at,
        approved_without_evidence: cr.approved_without_evidence,
        decided_at: cr.decided_at,
        precedents: changeRequestPrecedents(pp, cr.id, cr.goal.id).map((earlier) => ({
          ...earlier,
          decided_by: earlier.decided_by ? person(earlier.decided_by.id, earlier.decided_by.name) : null,
          shared_elements: earlier.shared_elements.map((item) => ({ ...item, label: item.label === null ? null : ut(item.label) })),
          decision_note: earlier.decision_note === null ? null : ut(earlier.decision_note),
          rejection_reason: earlier.rejection_reason === null ? null : ut(earlier.rejection_reason),
        })),
      };
      const lines = [
        // "declined", the app's word for a rejected request (its state stays "rejected" in the record); the person the
        // token acts for is "you" (c9 W3).
        `Change request ${cr.id} on goal ${cr.goal.id} ${tag(cr.goal.title)} was ${crStateWord(cr.state)}${record.decided_by ? ` by ${who(record.decided_by, pp.userId)}` : ""}${cr.decided_at ? ` at ${cr.decided_at}` : ""}.`,
        `Asked by ${who(record.requested_by, pp.userId)} against version ${cr.base_version}: ${tag(cr.reason)}`,
        cr.decision_note !== null ? `Decision note: ${tag(cr.decision_note)}` : "No decision note.",
        // Each changed field in words, as the web app's value card says it ("<measure> target 500 -> 600").
        ...diffWords(cr.diff as Record<string, FieldDiff | undefined>, { q: tag, arrow: "->" }),
        ...(cr.state === "superseded" ? [`Approved, then superseded before launch: it never reached agents. ${record.requested_by.id === pp.userId ? "You" : tag(cr.requested_by.name)} can propose it again.`] : []),
        ...(cr.state === "approved" ? [`${launchWords(cr.launch, cr.base_version, cr.resulting_version)}.${cr.launch === "not_yet" && record.launch_decided_by ? ` ${record.launch_decided_by.id === pp.userId ? "You" : tag(cr.launch_decided_by!.name)} decided not yet at ${cr.launch_decided_at}.` : ""}${cr.launch === "launched" && record.launch_decided_by ? ` Launched by ${who(record.launch_decided_by, pp.userId)} at ${cr.launch_decided_at}.` : ""}`] : []),
        ...(record.condition ? [conditionLine(record.condition, pp.userId, "")] : []),
        ...(record.expectation ? expectationLines(record.expectation, pp.userId) : []),
        record.resulting_version !== null ? `Resulting goal version: ${record.resulting_version}.` : "No goal version was created.",
        record.approved_without_evidence ? "Approved without evidence." : `${count(record.evidence.length, "evidence link")} (self-reported or agent-reported, none verified):`,
        ...record.evidence.map(evidenceLine(pp.userId)),
        snapshotLine(record.snapshot),
      ];
      return result({ found: true, decided: true, record }, lines.join("\n"));
    },
  );

  if (evidence) {
    server.registerTool(
      "align_add_change_request_evidence",
      {
        title: "Add evidence to a change request",
        description:
          "Attach a supporting link (pull request, CI run, incident, dashboard, doc, or other https URL, with a label up to 120 characters) to the current revision of an open goal proposal you can act on (one you proposed or can approve). Align labels it agent-reported. Up to 10 links per revision; duplicates are refused. It changes nothing else.",
        inputSchema: z.object({
          change_request_id: z.string().max(64),
          kind: z.enum(EVIDENCE_KINDS),
          url: z.string().max(2048),
          label: z.string().max(120),
          revision: z.number().int().positive().optional().describe("The revision you looked at; refused if the request has moved on."),
          ...wsInput,
        }),
        outputSchema: AddEvidenceOut,
        annotations: ADDS_EVIDENCE,
      },
      async ({ change_request_id, kind, url, label, revision, workspace }, ctx) => {
        // Defense in depth: route.ts registers this tool only for such a token, and refuses calls without the scope.
        if (!ctx.http?.authInfo?.scopes.includes(EVIDENCE_SCOPE)) throw new Error("Not authorized to add evidence to Align change requests");
        const pp = enter(ctx, workspace, { read: false });
        let added: Awaited<ReturnType<typeof addEvidence>>;
        try {
          added = await addEvidence(pp, undefined, change_request_id, { kind, url, label, revision }, "agent");
        } catch (e) {
          if (e instanceof V2Error) throw new Error(e.status === 404 ? "Change request not found" : e.message);
          throw e;
        }
        const cr = getChangeRequest(pp, change_request_id)!;
        const ev = evidenceOut(cr.evidence.find((x) => x.id === added.evidence.id)!);
        const out: z.infer<typeof AddEvidenceOut> = { evidence: ev, change_request: { id: cr.id, goal: { id: cr.goal.id, title: ut(cr.goal.title) }, state: cr.state, revision: cr.revision, evidence_count: cr.evidence.filter((x) => x.revision === cr.revision).length } };
        return result(out, `Added agent-reported ${ev.kind} evidence to change request ${cr.id} revision ${cr.revision}: ${tag(ev.label.untrusted_text)} ${tag(ev.url.untrusted_text)}`);
      },
    );
  }
}

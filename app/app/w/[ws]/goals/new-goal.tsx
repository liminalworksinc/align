"use client";
import Link from "next/link";
import { useRef, useState, type SyntheticEvent } from "react";
import { api, Btn, Card, Err, Field, Input, scrollToLinkedSection, Select, useAction } from "../../../_ui/kit";
import { AnchorsEditor, LimitEditor, MeasureSourceFields, MeasuresEditor, TargetShareField, VISIBILITY_LABEL, anchorsDraft, anchorsOut, focusFirstError, limitsOut, measuresDraft, measuresOut, missingMeasureLabel, takenBy, targetOut, type LimitDraft } from "../../../_ui/goalform";
import type { Goal, WsDetail } from "../../../_ui/types";
import { count } from "@/lib/v2/plural.mts";
import { isBlankText } from "@/lib/v2/text-core.mts";

// The New goal form. It asks for what a goal needs: the outcome, one measure with its target, and who approves changes
// to it. The rest is optional and sits under More, closed. More only folds: every value lives in this form's state, so
// nothing typed is lost, and closed it says what it holds.

const EXAMPLE = { title: "Cut checkout errors in half before the January launch", text: "Failed checkouts per 1,000 orders", target: "under 5" };

const names = (people: string[]) => (people.length < 2 ? people.join("") : `${people.slice(0, -1).join(", ")} or ${people.at(-1)}`);

/** For someone in no team: their goal would be theirs alone, and how to change that before it is made. */
function InNoTeam({ ws, detail, onJoined }: { ws: string; detail: WsDetail; onJoined: (team: string) => void }) {
  const act = useAction();
  const people = (
    <Link href={`/app/w/${ws}/people`} className="font-medium text-(--text-1) underline underline-offset-2">
      People
    </Link>
  );
  const join = detail.role === "owner" ? detail.teams.slice(0, 3) : [];
  return (
    <div className="mb-3 flex flex-col gap-2 rounded-(--radius-s) border border-(--line-strong) px-3 py-2.5 text-[14px] text-(--text-2)" data-in-no-team>
      <p>
        You are in no team, so only your own agents could work toward this goal without asking you.{" "}
        {detail.role !== "owner" ? (
          <>A workspace owner or a team&apos;s lead can add you to one, on {people}.</>
        ) : detail.teams.length === 0 ? (
          <>To work on it together, first create a team on {people}.</>
        ) : (
          detail.teams.length > join.length && <>Every team is on {people}.</>
        )}
      </p>
      {join.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {join.map((t) => (
            <Btn
              key={t.id}
              kind="secondary"
              disabled={act.busy}
              onClick={() =>
                void act.run(() => api(`/api/v2/workspaces/${ws}/teams/${t.id}/members`, { body: { user_id: detail.me, role: "lead" } }), () => onJoined(t.id), { said: `You lead ${t.name} now, and this goal is for it.` })
              }
            >
              Join {t.name} as lead
            </Btn>
          ))}
        </div>
      )}
      <Err>{act.error}</Err>
    </div>
  );
}

export function NewGoal({
  ws,
  detail,
  goals,
  focus,
  first: setup = false,
  onTeams,
  onCreated,
}: {
  ws: string;
  detail: WsDetail;
  goals: Goal[] | undefined;
  focus: boolean;
  /** Step 2 of the setup: the page's heading says what this is, and a person alone in the workspace is not asked who
   *  approves changes, which can only be them (it is under More). */
  first?: boolean;
  /** The person joined a team here: the workspace's teams are read again. */
  onTeams: () => void;
  onCreated: (g: { id: string; title: string; first: boolean }) => void;
}) {
  const owner = detail.role === "owner";
  const alone = setup && detail.members.length === 1 && detail.teams.length === 0;
  const teams = detail.teams.filter((t) => t.my_role);
  const [title, setTitle] = useState("");
  const [measures, setMeasures] = useState(measuresDraft());
  /** "me", "company" or a team's id: whoever it names approves changes, with the person making the goal. */
  const [approver, setApprover] = useState(teams.length === 1 ? teams[0].id : "me");
  const [visibility, setVisibility] = useState<Goal["visibility"]>("workspace");
  const [limits, setLimits] = useState<LimitDraft[]>([]);
  const [target, setTarget] = useState("");
  const [anchors, setAnchors] = useState(anchorsDraft());
  const [missingLabel, setMissingLabel] = useState(false);
  const more = useRef<HTMLDetailsElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const act = useAction();
  const company = approver === "company";
  const team = teams.find((t) => t.id === approver) ?? null;
  const [first] = measures;
  const set = (patch: Partial<typeof first>) => setMeasures((ms) => ms.map((m, i) => (i === 0 ? { ...m, ...patch } : m)));
  const untouched = !title && !first.text && !first.target;
  const leads = (t: WsDetail["teams"][number]) => t.members.filter((m) => m.role === "lead" && m.id !== detail.me).map((m) => m.name);
  const teamWords = (t: WsDetail["teams"][number]) => (leads(t).length ? `You or ${names(leads(t))}, for the team ${t.name}` : `You, for the team ${t.name}`);
  const needsTeam = visibility === "team" && !team && !company;
  const labelError = missingLabel && missingMeasureLabel(first) ? `Say what you will measure. ${first.source ? "You chose where its value comes from, under More." : "You gave it a target."}` : null;
  const proposers = visibility === "private" ? "Nobody else sees this goal." : "Members who can see it can propose a change.";
  const list = [anchors.repos, anchors.branch_patterns, anchors.issues].filter((x) => !isBlankText(x)).length;
  const filled = [
    alone && company && "a company goal",
    measures.length > 1 && count(measures.length - 1, "more measure"),
    first.source && "where the value comes from",
    limits.length && count(limits.length, "limit"),
    visibility !== "workspace" && !company && `seen by “${VISIBILITY_LABEL[visibility]}”`,
    target.trim() && `${target}% of agent time`,
    list && "repositories and folders",
  ].filter(Boolean);
  // A field under a closed More can't show the browser's own "fill in this field", so More opens on the first one.
  const reveal = (e: SyntheticEvent) => {
    if (more.current && !more.current.open && more.current.contains(e.target as Node)) more.current.open = true;
  };
  const approvers = teams.length || owner ? (
      <Field
        label="Who approves changes to it"
        hint={
          company
            ? "A company goal has no team, and everyone in the workspace sees it."
            : visibility === "private"
              ? proposers
              : team
                ? `${proposers} Members of ${team.name} can count their work toward this goal without asking.`
                : `${proposers} Someone else's work counts toward this goal only after you say yes.`
        }
      >
        <Select name="approver" value={approver} onChange={(e) => setApprover(e.target.value)}>
          <option value="me">Only you</option>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {teamWords(t)}
            </option>
          ))}
          {owner && <option value="company">You or any workspace owner, as a company goal</option>}
        </Select>
      </Field>
    ) : (
      <p className="mb-3 text-[14px] text-(--text-2)" data-approver="me">
        You approve changes to it. {proposers}
      </p>
    );
  return (
    <section id="new-goal" ref={scrollToLinkedSection}>
      <Card title={setup ? undefined : "New goal"}>
        <p className="mb-3 max-w-prose text-[15px] text-(--text-2)">
          {setup ? "A goal is one outcome you want. Your coding agents start with it, and get the new version when you change it." : "A goal is the outcome your team agreed on: Align sends it to every agent that works on it, and again each time it changes."}
        </p>
        {/* In the setup the example is a hint at each field: one button to press, and no made-up goal to save by mistake. */}
        {!setup && (
        <div data-goal-example className="mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 rounded-(--radius-s) border border-(--line) bg-(--bg-inset) px-3 py-2.5 text-[14px]">
          <dl className="grid min-w-0 flex-[1_1_18rem] grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 max-sm:grid-cols-1">
            <dt className="text-(--text-3)">For example</dt>
            <dd className="text-(--text-1)">{EXAMPLE.title}</dd>
            <dt className="text-(--text-3)">Done looks like</dt>
            <dd className="text-(--text-1)">
              {EXAMPLE.text}: {EXAMPLE.target}
            </dd>
          </dl>
          {/* Works while the form is empty, so it never replaces something a person typed. */}
          <Btn
            kind="secondary"
            disabled={!untouched}
            onClick={() => {
              setTitle(EXAMPLE.title);
              set({ text: EXAMPLE.text, target: EXAMPLE.target });
              titleRef.current?.querySelector("input")?.focus();
            }}
          >
            Use this example
          </Btn>
        </div>
        )}
        <form
          onInvalidCapture={reveal}
          onSubmit={(e) => {
            e.preventDefault();
            if (measures.some(missingMeasureLabel)) {
              setMissingLabel(true);
              if (more.current && measures.slice(1).some(missingMeasureLabel)) more.current.open = true;
              focusFirstError(e.currentTarget);
              return;
            }
            const sent = title.trim();
            void act.run(async () => {
              const g = await api<{ id: string }>(`/api/v2/workspaces/${ws}/goals`, {
                body: {
                  title,
                  ...(company ? { level: "company", visibility: "workspace" } : { level: "team", visibility, team_id: team?.id ?? null }),
                  measures: measuresOut(measures, true),
                  anchors: anchorsOut(anchors),
                  limits: limitsOut(limits),
                  target_share: targetOut(target),
                },
              });
              // The workspace's first active goal gets "Connect one agent" as its next step (founder ruling, PR 68 pass 1
              // item 7). Unknown until the goals are read: then it is not called the first (PR 68 audit Low 4).
              onCreated({ id: g.id, title: sent, first: !!goals && !goals.some((x) => x.status === "active") });
              // In the setup the next step says that the goal is saved: no second notice over it.
            }, undefined, setup ? { said: null } : {});
          }}
        >
          <div ref={titleRef}>
            <Field label="Goal" hint={setup ? `For example: ${EXAMPLE.title}` : undefined}>
              <Input dir="auto" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required autoFocus={focus} placeholder="The outcome, in one sentence" />
            </Field>
          </div>
          <div className="grid gap-x-3 sm:grid-cols-[minmax(0,1fr)_180px]">
            <Field label="What done looks like (optional)" hint={setup ? `For example: ${EXAMPLE.text}` : "One thing you can measure. You can add more under More."} error={labelError}>
              <Input dir="auto" name="measure" value={first.text} onChange={(e) => set({ text: e.target.value })} maxLength={300} placeholder="What you will measure" />
            </Field>
            <Field label="Target (optional)" hint={setup ? `For example: ${EXAMPLE.target}` : undefined}>
              <Input dir="auto" name="target" value={first.target} onChange={(e) => set({ target: e.target.value })} maxLength={100} placeholder="The number you want" />
            </Field>
          </div>
          {!alone && approvers}
          {!teams.length && (detail.teams.length > 0 || detail.members.length > 1) && (
            <InNoTeam
              ws={ws}
              detail={detail}
              onJoined={(id) => {
                setApprover(id);
                onTeams();
              }}
            />
          )}
          {needsTeam && (
            <p role="status" className="mb-3 text-[14px] text-(--st-declined)" data-needs-team>
              Only a team is set to see this goal, and no team is chosen. Choose one above, or change who can see it under More.
            </p>
          )}
          <details ref={more} data-more className="group/more mb-4 rounded-(--radius-s) border border-(--line)">
            <summary className="flex min-h-[44px] cursor-pointer list-none flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2.5 text-[14px] [&::-webkit-details-marker]:hidden">
              <span className="inline-flex items-center gap-1.5 font-medium text-(--text-1) underline decoration-(--line-strong) underline-offset-4">
                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 group-open/more:rotate-90">
                  <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
                </svg>
                More
              </span>
              <span className="min-w-0 text-[13px] text-(--text-2)" data-more-holds={filled.length}>
                {filled.length ? `Filled in: ${filled.join(", ")}` : `Limits, ${alone ? "who approves changes, " : ""}who can see it, share of agent time, repositories. All optional.`}
              </span>
            </summary>
            <div className="border-t border-(--line) px-3 pt-3">
              {alone && approvers}
              <MeasureSourceFields label={isBlankText(first.text) ? "Where the first measure's value comes from" : `Where the value of “${first.text.trim()}” comes from`} source={first.source} onChange={(source) => set({ source })} />
              <MeasuresEditor value={measures} onChange={setMeasures} from={1} configureSource showLabelErrors={missingLabel} />
              <LimitEditor value={limits} onChange={setLimits} />
              <Field label="Who can see it">
                <Select name="visibility" value={company ? "workspace" : visibility} disabled={company} onChange={(e) => setVisibility(e.target.value as Goal["visibility"])}>
                  <option value="workspace">{VISIBILITY_LABEL.workspace}</option>
                  <option value="team" disabled={!team}>
                    {team ? `Members of ${team.name}` : "My team (choose a team above first)"}
                  </option>
                  <option value="private">{VISIBILITY_LABEL.private}</option>
                </Select>
              </Field>
              <TargetShareField value={target} onChange={setTarget} taken={takenBy(goals)} />
              <AnchorsEditor value={anchors} onChange={setAnchors} open />
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Btn type="submit" disabled={act.busy || isBlankText(title) || needsTeam}>
              Create goal
            </Btn>
            {setup && (
              <Link href={`/app/w/${ws}`} className="inline-flex min-h-[44px] items-center text-[15px] font-medium text-(--text-1) underline underline-offset-2 sm:min-h-[36px]" data-first-skip>
                Skip for now
              </Link>
            )}
          </div>
          <Err>{act.error}</Err>
        </form>
      </Card>
    </section>
  );
}

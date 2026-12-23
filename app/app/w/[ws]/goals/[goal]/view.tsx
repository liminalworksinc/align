"use client";
import { OutcomePeriods } from "../../../../_ui/outcome-periods";
import { PAGE_H1 } from "@/app/app/_ui/page-title";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, Btn, Card, Err, Field, Input, Loading, Note, Pill, scrollToLinkedSection, Select, Shell, TextArea, useAction, useApi, when } from "../../../../_ui/kit";
import { AnchorsEditor, LimitEditor, MeasuresEditor, TargetShareField, VISIBILITY_LABEL, anchorsDraft, anchorsOut, hasUnlabelledSource, limitsDraft, limitsOut, measuresDraft, measuresOut, takenBy, targetOut, type LimitDraft } from "../../../../_ui/goalform";
import type { Me } from "../../../../_ui/server";
import { useLiveReload } from "../../../../_ui/live";
import { ReviewActions, ReviewBody } from "../../../../_ui/ds";
import { useGoalTitles } from "../../../../_ui/goal-titles";
import { ProposeChange } from "../../../../_ui/propose-change";
import { ValueCard } from "../../../../_ui/value";
import { dependsOnFull, hiddenGoals } from "@/lib/v2/change-words.mts";
import { GoalLimits, useStashedLimits } from "../../../../_ui/limits";
import { GoalActivityCard } from "../../../../_ui/activity";
import { AgentsOnGoalCard, HoldBanner, type HoldState } from "../../../../_ui/requests";
import { MeasureReadings } from "../../../../_ui/measure-readings";
import type { MeasureReading } from "@/lib/v2/readings";
import type { ChangeRequest, Goal, MySession } from "../../../../_ui/types";

interface Detail {
  goal: Goal;
  versions: { version: number; title: string; status: string; target_share: number | null; content_hash: string; created_at: string }[];
  contributions: { goal: { id: string; title: string } | null }[];
  can_edit: boolean;
  measure_readings: Record<string, MeasureReading | null>;
  can_record_readings: boolean;
  /** The server's answer to "may this reader propose a change?" (not the owner, not a viewer, an active goal). */
  can_propose: boolean;
  /** How many dependencies the reader can't see (never which); a new version keeps them. */
  hidden_depends_on?: number;
  /** The goals a change request from the reader may add as a dependency (null when they can't propose). */
  dependency_choices?: string[] | null;
  /** Goals left out of dependency_choices because they already depend on this goal (adding one would make a loop). */
  dependency_loops?: string[] | null;
  /** The same goals for the New version form (null for anyone who can't save a version). */
  version_loops?: string[] | null;
}

/** The owner's New version form. Depends on leaves out the goals that already depend on this one (`loops`, the goal
 *  read's version_loops: saving one would be refused as a loop) and says so, as the propose form does (X5). */
/** "Drop this goal" for its owner (founder ruling, PR 68 pass 1 item 13): its own action, with a confirmation that says
 *  what happens. It saves the next version with status dropped and every other field as it is, the same write as the
 *  New version form's Status select. */
function DropGoal({ ws, goal, onDone }: { ws: string; goal: Goal; onDone: () => void }) {
  const [asking, setAsking] = useState(false);
  // Gone the moment the drop is recorded, so a second Confirm is never offered on the version it replaced (founder
  // review of e780d842: the confirmation stayed on screen until a reload).
  const [dropped, setDropped] = useState(false);
  const act = useAction();
  if (dropped) return null;
  if (!asking)
    return (
      <div id="drop-goal" ref={scrollToLinkedSection} className="mb-5">
        <Btn kind="secondary" onClick={() => setAsking(true)}>
          Drop this goal
        </Btn>
      </div>
    );
  return (
    <div id="drop-goal" role="region" aria-label="Drop this goal" data-drop-goal className="mb-5 flex flex-col gap-2 rounded-(--radius-m) border border-(--line-strong) bg-(--bg-raised) p-3 text-[15px]">
      <p className="font-semibold text-(--text-1)">Drop “{goal.title}”?</p>
      <p className="text-(--text-2)">
        It becomes version {goal.version + 1}, marked dropped. Sessions bound to it get that at their next turn, nobody can bind new sessions to it, and people can no longer ask to change it. To bring it back, save a new
        version marked active.
      </p>
      <div className="flex flex-wrap gap-2">
        <Btn
          kind="danger"
          disabled={act.busy}
          onClick={() =>
            void act.run(
              () =>
                api(`/api/v2/workspaces/${ws}/goals/${goal.id}/versions`, {
                  body: {
                    version: goal.version,
                    title: goal.title,
                    status: "dropped",
                    measures: measuresOut(measuresDraft(goal)),
                    anchors: anchorsOut(anchorsDraft(goal)),
                    depends_on: goal.depends_on ?? [],
                    limits: limitsOut(limitsDraft(goal.limits)),
                    target_share: goal.target_share ?? null,
                  },
                }),
              () => {
                setDropped(true);
                onDone();
              },
            )
          }
        >
          Confirm: drop the goal
        </Btn>
        <Btn kind="secondary" onClick={() => setAsking(false)}>
          Cancel
        </Btn>
      </div>
      <Err>{act.error}</Err>
    </div>
  );
}

/** The editor's way in from under the title: moves to the New version form and focuses its first field. */
function EditThisGoal() {
  return (
    <div className="mb-5">
      <Btn
        onClick={() => {
          const form = document.getElementById("new-version");
          form?.scrollIntoView({ behavior: "smooth", block: "start" });
          form?.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
        }}
      >
        Edit this goal
      </Btn>
    </div>
  );
}

function NewVersion({
  ws,
  goal,
  hiddenDeps,
  loops,
  onDone,
  latest,
  onDirty,
  onRestart,
}: {
  ws: string;
  goal: Goal;
  hiddenDeps: number;
  loops: string[] | null;
  onDone: () => void;
  /** The goal's version now: above `goal.version` when someone saved one while this form held an edit. */
  latest: number;
  /** Whether the form holds an edit (LIM-2516): the page keeps an edited form on the version it started from. */
  onDirty: (dirty: boolean) => void;
  /** Throw the edit away and start again from the goal as it is now. */
  onRestart: () => void;
}) {
  const [title, setTitle] = useState(goal.title);
  const [status, setStatus] = useState(goal.status);
  const [measures, setMeasures] = useState(measuresDraft(goal));
  const [showMeasureLabelErrors, setShowMeasureLabelErrors] = useState(false);
  const [anchors, setAnchors] = useState(anchorsDraft(goal));
  const [deps, setDeps] = useState<string[]>(goal.depends_on ?? []);
  const [limits, setLimits] = useState<LimitDraft[]>(limitsDraft(goal.limits));
  const [target, setTarget] = useState(goal.target_share === null || goal.target_share === undefined ? "" : String(goal.target_share));
  // "Add to a new version" from suggested limits fills this form in.
  useStashedLimits(goal.id, useCallback((d: LimitDraft[]) => setLimits(d), []));
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const listed = feed.data?.goals.filter((g) => g.id !== goal.id && g.status === "active") ?? [];
  const others = listed.filter((g) => !loops?.includes(g.id) || (goal.depends_on ?? []).includes(g.id));
  const looping = listed.length - others.length;
  const them = (n: number) => (n === 1 ? "it" : "them");
  // At most 5 dependencies, the ones the owner can't see included: the rest can't be ticked (W4).
  const full = dependsOnFull(deps.length, hiddenDeps);
  const act = useAction();
  // An edit is anything that differs from what the form opened with.
  const draft = JSON.stringify([title, status, measures, anchors, deps, limits, target]);
  const [opened] = useState(draft);
  const dirty = draft !== opened;
  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);
  const behind = latest > goal.version;
  // Arriving by …#new-version (the Propose drawer's Edit link), the form renders after the goal is read, too late for
  // the browser's own jump: move here and focus the first field once it exists.
  const here = useRef<HTMLElement>(null);
  useEffect(() => {
    if (window.location.hash !== "#new-version" || !here.current) return;
    here.current.scrollIntoView({ block: "start" });
    here.current.querySelector<HTMLElement>("input, select, textarea")?.focus({ preventScroll: true });
  }, []);
  return (
    <section id="new-version" ref={here}>
      <Card title="New version">
        <Note>Each change is a new version. Saving sends it to every session bound to this goal, for its agent to pick up at its next turn.</Note>
        {/* Always here, so a screen reader hears the words when they arrive. */}
        <div role="status">
          {behind && (
            <div data-version-behind className="mb-3 rounded-(--radius-s) border border-(--st-retry)/50 bg-(--st-retry-soft) px-3 py-2 text-[14px] text-(--text-1)">
              <p>
                This goal is now version {latest}. Your edit started from version {goal.version}, so Align won&apos;t save it over the newer one. Your text stays here to copy.
              </p>
              <button type="button" onClick={onRestart} className="mt-1 inline-flex min-h-[44px] items-center font-medium text-(--accent-text) underline underline-offset-4 sm:min-h-0">
                Start again from version {latest}
              </button>
            </div>
          )}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (hasUnlabelledSource(measures)) {
              setShowMeasureLabelErrors(true);
              return;
            }
            void act.run(
              () => api(`/api/v2/workspaces/${ws}/goals/${goal.id}/versions`, { body: { version: goal.version, title, status, measures: measuresOut(measures, true), anchors: anchorsOut(anchors), depends_on: deps, limits: limitsOut(limits), target_share: targetOut(target) } }),
              onDone,
            );
          }}
        >
          <Field label="Goal">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required />
          </Field>
          <MeasuresEditor value={measures} onChange={setMeasures} configureSource showLabelErrors={showMeasureLabelErrors} />
          <LimitEditor value={limits} onChange={setLimits} />
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value as Goal["status"])}>
              <option value="active">Active</option>
              <option value="achieved">Achieved</option>
              <option value="dropped">Dropped</option>
            </Select>
          </Field>
          <TargetShareField value={target} onChange={setTarget} taken={takenBy(feed.data?.goals, goal.id)} />
          <AnchorsEditor value={anchors} onChange={setAnchors} />
          {(others.length > 0 || hiddenDeps > 0 || looping > 0) && (
            <div className="mb-3">
              <p className="mb-1 text-[14px] text-zinc-600">Depends on (agents on this goal hear when these change)</p>
              {others.map((g) => (
                <label key={g.id} className="mb-1 flex items-center gap-2 text-[15px]">
                  <input
                    type="checkbox"
                    checked={deps.includes(g.id)}
                    disabled={!deps.includes(g.id) && !!full}
                    onChange={(e) => setDeps((d) => (e.target.checked ? [...d, g.id] : d.filter((x) => x !== g.id)))}
                  />
                  {g.title}
                </label>
              ))}
              {full && (
                <p className="text-[14px] text-zinc-500" data-deps-full>
                  {full}
                </p>
              )}
              {hiddenDeps > 0 && (
                <p className="text-[14px] text-zinc-500" data-hidden-deps>
                  Also depends on {hiddenGoals(hiddenDeps)}. Saving keeps {hiddenDeps === 1 ? "it" : "them"}; only someone who can see {hiddenDeps === 1 ? "it" : "them"} can remove {hiddenDeps === 1 ? "it" : "them"}.
                </p>
              )}
              {looping > 0 && (
                <p className="text-[14px] text-zinc-500" data-deps-looping>
                  {looping === 1 ? "1 goal isn't offered: it already depends on this goal" : `${looping} goals aren't offered: they already depend on this goal`}, so adding {them(looping)} would make a loop.
                </p>
              )}
            </div>
          )}
          <Btn type="submit" disabled={act.busy || behind}>
            Save version {goal.version + 1}
          </Btn>
          <Err>{act.error}</Err>
        </form>
        {/* Dropping is a version too, so it lives with the other way to make one, after Save, never above the goal's
            content (LIM-2513 journey pass: it was the first control under the title). */}
        {goal.status === "active" && !behind && (
          <div className="mt-5 border-t border-(--line) pt-4">
            <p className="mb-2 text-[14px] text-(--text-2)">Or end this goal</p>
            <DropGoal ws={ws} goal={goal} onDone={onDone} />
          </div>
        )}
      </Card>
    </section>
  );
}

function RequestAlignment({ ws, goal, me }: { ws: string; goal: Goal; me: Me }) {
  const sessions = useApi<{ mine: MySession[] }>(`/api/v2/workspaces/${ws}/sessions`);
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const [choice, setChoice] = useState<"contribution" | "work_toward">("contribution");
  const [keys, setKeys] = useState<string[]>([]);
  const [source, setSource] = useState("");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const act = useAction();
  // A session already on this goal (following it through an alignment, or bound to it) is not offered again (A1-cross-4).
  const live = sessions.data?.mine.filter((s) => s.state !== "stopped") ?? [];
  const onGoal = (s: MySession) => s.governing_goal?.id === goal.id || s.current_epoch?.goal?.id === goal.id;
  const shared = live.filter((s) => !onGoal(s));
  const already = live.length - shared.length;
  const mineGoals = feed.data?.goals.filter((g) => g.id !== goal.id && g.bindable && g.owner.id === me.id) ?? [];
  if (goal.status !== "active") return null;
  return (
    <Card title="Align with this goal">
      <p className="mb-3 text-[15px] text-zinc-600">Ask {goal.owner.id === me.id ? "yourself" : goal.owner.name} to approve. Choose what it should do:</p>
      <label className="mb-2 flex items-start gap-2 text-[15px]">
        <input type="radio" name="choice" checked={choice === "contribution"} onChange={() => setChoice("contribution")} className="mt-1" />
        <span>
          <strong className="text-zinc-900">Recognize contribution only.</strong> Records that your work contributes to this goal. Your usage stays where it is.
        </span>
      </label>
      <label className="mb-4 flex items-start gap-2 text-[15px]">
        <input type="radio" name="choice" checked={choice === "work_toward"} onChange={() => setChoice("work_toward")} className="mt-1" />
        <span>
          <strong className="text-zinc-900">Work toward this goal and count future usage here.</strong> The sessions you pick follow this goal, and their future usage counts under it. Past usage does not move.
        </span>
      </label>
      {choice === "contribution" && (
        <Field label="Your goal that contributes (optional)">
          <Select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">None, just the sessions below</option>
            {mineGoals.map((g) => (
              <option key={g.id} value={g.id}>
                {g.title}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <p className="mb-1 text-[14px] text-zinc-600">Your shared sessions{choice === "work_toward" ? " (pick at least one)" : ""}</p>
      {sessions.loading && <Loading />}
      {live.length === 0 && !sessions.loading && <Note>{sessions.error ? "Couldn't read your sessions just now. Reload to try again." : "You have no shared sessions in this workspace. Share one with align share."}</Note>}
      {/* Each session as the Alignments tab names it, "started <time> · …<key end>", so two of one person in one
          repository can be told apart before one is ticked (A1-cross-4). */}
      {shared.map((s) => (
        <label key={s.session_key} className="mb-1 flex items-start gap-2 text-[15px]" data-align-session={s.session_key.slice(-6)}>
          <input type="checkbox" className="mt-1" checked={keys.includes(s.session_key)} onChange={(e) => setKeys((k) => (e.target.checked ? [...k, s.session_key] : k.filter((x) => x !== s.session_key)))} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {s.title || s.repo_alias || `${s.harness} session`}
            <span className="text-zinc-500">
              {" "}
              · started {when(s.started_at)} · …{s.session_key.slice(-6)} · {s.current_epoch?.goal ? `now on ${s.current_epoch.goal.private ? "a goal you can't see" : s.current_epoch.goal.title}` : "no goal yet"}
            </span>
          </span>
        </label>
      ))}
      {already > 0 && (
        <p className="mb-2 text-[14px] text-zinc-500" data-align-already>
          {already === 1 ? "1 of your sessions is already on this goal, so it isn't offered." : `${already} of your sessions are already on this goal, so they aren't offered.`}
        </p>
      )}
      <Field label="Note for the approvers (never sent to agents)">
        <TextArea rows={2} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Btn
        disabled={act.busy || (choice === "work_toward" && !keys.length) || (choice === "contribution" && !keys.length && !source)}
        onClick={() =>
          void act.run(
            () => api(`/api/v2/workspaces/${ws}/alignments`, { body: { target_goal_id: goal.id, source_goal_id: source || null, choice, session_keys: keys, note: note || null } }),
            () => setSent(true),
          )
        }
      >
        Send request
      </Btn>
      {sent && (
        <Note>
          Sent. Follow it on <Link href={`/app/w/${ws}/alignments`} className="underline">Alignments</Link>.
        </Note>
      )}
      <Err>{act.error}</Err>
    </Card>
  );
}

function Tree({ ws, goal, canEdit, hiddenDeps, onDone }: { ws: string; goal: Goal; canEdit: boolean; hiddenDeps: number; onDone: () => void }) {
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const act = useAction();
  const deps = (goal.depends_on ?? []).map((id) => feed.data?.goals.find((g) => g.id === id)).filter((g): g is Goal => !!g);
  if (!goal.contributes_to?.length && !deps.length && !hiddenDeps) return null;
  return (
    <Card title="Goal tree">
      {goal.contributes_to.map((p) => (
        <div key={p.id} className="mb-2 flex flex-wrap items-center gap-2 text-[15px]">
          <span>
            Contributes to{" "}
            <Link href={`/app/w/${ws}/goals/${p.id}`} className="underline">
              {p.title}
            </Link>{" "}
            (version {p.version})
          </span>
          {p.stale ? <Pill tone="amber">{p.reviewed_version ? `reviewed against version ${p.reviewed_version}` : "not reviewed yet"}</Pill> : <Pill tone="green">reviewed</Pill>}
          {p.stale && canEdit && (
            <Btn kind="secondary" disabled={act.busy} onClick={() => void act.run(() => api(`/api/v2/workspaces/${ws}/goals/${goal.id}/review`, { body: { parent_id: p.id } }), onDone)}>
              Still fits version {p.version}
            </Btn>
          )}
        </div>
      ))}
      {(deps.length > 0 || hiddenDeps > 0) && (
        <p className="text-[15px]">
          Depends on:{" "}
          {deps.map((g, i) => (
            <span key={g.id}>
              {i > 0 && ", "}
              <Link href={`/app/w/${ws}/goals/${g.id}`} className="underline">
                {g.title}
              </Link>{" "}
              (version {g.version})
            </span>
          ))}
          {/* After named ones, "and 1 other goal you can't see" (X1): never read as if a named goal were hidden. */}
          {hiddenDeps > 0 && (deps.length ? ` and ${hiddenDeps === 1 ? "1 other goal" : `${hiddenDeps} other goals`} you can't see` : hiddenGoals(hiddenDeps))}
        </p>
      )}
      {/* The review prompt is the owner's alone (whoever can edit it); everyone else sees the amber pill. Sessions on this
          goal are only told about the parent's new version by the align CLI, so nothing here says they have it. */}
      {canEdit && goal.contributes_to.some((p) => p.stale) && (
        <Note>A goal this one contributes to has a new version, and this goal hasn&apos;t changed. Check that it still fits: press Still fits, or save a new version.</Note>
      )}
      <Err>{act.error}</Err>
    </Card>
  );
}

/** "Propose a change" (when the server says `can_propose`: active goals, not the owner, not a viewer) and the goal's
 *  change requests (everyone who reads it). A decision on a card reloads the list once, then the goal: the list's own
 *  reload already shows the version its launch made, so that version doesn't reload it again (C2 N3). Only a version
 *  the list hasn't seen (a new version saved above) reloads it, keeping what is on screen meanwhile (never a remount
 *  and its "Loading…"). */
function ChangeRequests({
  ws,
  goal,
  me,
  canPropose,
  choices,
  loops,
  hiddenDeps,
  onGoalChanged,
}: {
  ws: string;
  goal: Goal;
  me: Me;
  canPropose: boolean;
  choices: string[] | null;
  loops: string[] | null;
  hiddenDeps: number;
  onGoalChanged: () => void;
}) {
  const list = useApi<{ change_requests: ChangeRequest[] }>(`/api/v2/workspaces/${ws}/goals/${goal.id}/change-requests`);
  // Live (LIM-2516): a request sent, answered or decided elsewhere shows here without a reload. Each request keeps
  // its place (keyed by its id), so the read changes it where it is.
  useLiveReload(ws, ["changes"], list.reload);
  const titles = useGoalTitles(ws);
  const { reload } = list;
  // After a decision: the list first, then the goal, once the list has answered.
  const goalAfterList = useRef(false);
  const decided = useCallback(() => {
    goalAfterList.current = true;
    reload();
  }, [reload]);
  useEffect(() => {
    if (!goalAfterList.current || (!list.data && !list.error)) return;
    goalAfterList.current = false;
    onGoalChanged();
  }, [list.data, list.error, onGoalChanged]);
  // A goal version the list doesn't reflect yet (its requests carry the goal's version as they read it).
  const seenVersion = useRef(goal.version);
  const listVersion = list.data?.change_requests[0]?.goal.version;
  useEffect(() => {
    if (seenVersion.current === goal.version) return;
    seenVersion.current = goal.version;
    if (listVersion !== undefined && listVersion !== goal.version) reload();
  }, [goal.version, listVersion, reload]);
  // A link to #change-requests (the Propose drawer's, a declined request's) lands here once the list has loaded: the
  // section renders after the goal and the list are read, so the browser's own jump finds nothing (DEFECT 3, PR 68 pass 1).
  const jumped = useRef(false);
  useEffect(() => {
    if (jumped.current || !list.data || window.location.hash !== "#change-requests") return;
    jumped.current = true;
    document.getElementById("change-requests")?.scrollIntoView({ block: "start" });
  }, [list.data]);
  // The person's own open request (pending or countered): one per person and goal, so the form is not offered while it
  // is open, and the page says so before anything is typed (founder ruling, PR 68 pass 1 item 1).
  const myOpen = list.data?.change_requests.find((cr) => cr.requester.id === me.id && (cr.state === "pending" || cr.state === "countered")) ?? null;
  if (!canPropose && !list.data?.change_requests.length) return null;
  return (
    <section id="change-requests">
      <Card title="Change requests">
        {canPropose && myOpen && (
          <p className="mb-4 text-[14px] text-(--text-2)" data-my-open-request={myOpen.id}>
            You already have an open request on this goal, below. Align takes one open request per person and goal: add to it or withdraw it, then ask again.
          </p>
        )}
        {canPropose && !myOpen && (
          <div className="mb-4">
            <ProposeChange ws={ws} goal={goal} choices={choices} loops={loops} hiddenDeps={hiddenDeps} onDone={reload} />
          </div>
        )}
        {list.loading && <Loading />}
        <Err>{list.error}</Err>
        {list.data?.change_requests.length === 0 && <Note>No change requests yet.</Note>}
        {list.data?.change_requests.map((cr) => {
          const open = cr.state === "pending" || cr.state === "countered";
          return (
            <div key={cr.id} data-cr={cr.id} data-cr-view={open ? "open" : "record"} className="mb-4 flex min-w-0 flex-col gap-4 rounded-(--radius-m) border border-(--line) bg-(--bg-panel) p-4">
              <ReviewBody ws={ws} cr={cr} me={me.id} titleOf={(id) => titles.get(id) ?? "a goal"} onDone={decided} embedded />
              {cr.state === "approved" && <ValueCard ws={ws} cr={cr} me={me.id} titles={titles} />}
              <div className="border-t border-(--line) pt-3">
                <ReviewActions ws={ws} cr={cr} me={me.id} onDone={decided} fullCounter titles={titles} />
              </div>
            </div>
          );
        })}
      </Card>
    </section>
  );
}

export default function GoalPage({ me, ws, goal }: { me: Me; ws: string; goal: string }) {
  const d = useApi<Detail>(`/api/v2/workspaces/${ws}/goals/${goal}`);
  // A limit proposed from the Limits card is a new change request: the list below reloads with it.
  const [proposed, setProposed] = useState(0);
  const reloadDetail = d.reload;
  const limitsDone = useCallback(() => {
    reloadDetail();
    setProposed((n) => n + 1);
  }, [reloadDetail]);
  const ws0 = useApi<{ role: string }>(`/api/v2/workspaces/${ws}`);
  const hold = useApi<HoldState>(`/api/v2/workspaces/${ws}/goals/${goal}/hold`);
  const g = d.data?.goal;
  // Live (LIM-2516): the goal and its hold read again when the workspace's stream says they moved (a hold shows as
  // presence: the goal's sessions count as paused). The reads keep what is on screen until they land, so nothing
  // blanks.
  const { reload: reloadHold } = hold;
  const reloadLive = useCallback(() => {
    reloadDetail();
    reloadHold();
  }, [reloadDetail, reloadHold]);
  useLiveReload(ws, ["goals", "changes", "sessions", "presence"], reloadLive);
  // The New version form, once it holds an edit, stays on the version it opened on (`pinned`). A version saved
  // meanwhile, here by a launch or elsewhere by anyone, would otherwise mount the form again and throw the edit away,
  // or slip under it and let the edit be saved over the newer version. The form says so and offers to start again.
  // An untouched form simply follows the goal.
  const [pinned, setPinned] = useState<Goal | null>(null);
  const gNow = useRef(g);
  useEffect(() => {
    gNow.current = g;
  });
  const formDirty = useCallback((dirty: boolean) => setPinned((p) => (dirty ? (p ?? gNow.current ?? null) : null)), []);
  const formRestart = useCallback(() => setPinned(null), []);
  const formDone = useCallback(() => {
    setPinned(null);
    reloadDetail();
  }, [reloadDetail]);
  const formGoal = pinned && g && pinned.id === g.id ? pinned : g;
  return (
    <Shell me={me} ws={ws} tab="Goals">
      {d.loading && <Loading />}
      {d.error && <Err>{d.error === "Not found" ? "This goal does not exist or you can't see it." : d.error}</Err>}
      {g && (
        <>
          <HoldBanner hold={hold.data?.held ?? null} me={me.id} />
          <h1 className={`${PAGE_H1} mb-2`}>{g.title}</h1>
          <div className="mb-5 flex flex-wrap gap-2">
            <Pill tone="violet">{g.status}</Pill>
            <Pill>{g.level === "company" ? "company goal" : "team goal"}</Pill>
            <Pill>{VISIBILITY_LABEL[g.visibility]}</Pill>
            {g.team && <Pill>team {g.team.name}</Pill>}
            <Pill>version {g.version}</Pill>
            {g.target_share !== null && g.target_share !== undefined && <Pill tone="violet">target {g.target_share}% of agent time</Pill>}
            <span className="text-[14px] text-zinc-500">Owner: {g.owner.id === me.id ? "you" : g.owner.name}</span>
          </div>
          {d.data!.can_edit && g.status === "active" && <EditThisGoal />}
          <section id="goal-measures" ref={scrollToLinkedSection}>
          <Card title="Measures">
            {g.measures.length === 0 && <Note>No measures.</Note>}
            <ul className="list-disc pl-5 text-[15px]">
              {g.measures.map((m) => (
                <li key={m.id} className="mb-3 min-w-0 [overflow-wrap:anywhere]">
                  {m.text}
                  {m.target && <span className="text-zinc-500"> (target: {m.target})</span>}
                  <MeasureReadings ws={ws} goal={g.id} measure={m.id} me={me.id} latest={d.error ? undefined : d.data!.measure_readings[m.id]}
                    canRecord={!d.error && d.data!.can_record_readings} onDone={d.reload} />
                </li>
              ))}
            </ul>
            {(g.anchors.repos.length > 0 || g.anchors.branch_patterns.length > 0 || g.anchors.issues.length > 0) && (
              <p className="mt-3 text-[14px] text-zinc-500">
                Anchors: {[...g.anchors.repos, ...g.anchors.branch_patterns, ...g.anchors.issues].join(", ")}
              </p>
            )}
            {d.data!.contributions.length > 0 && <p className="mt-3 text-[14px] text-zinc-500">Contributing goals: {d.data!.contributions.map((c) => c.goal!.title).join(", ")}</p>}
          </Card>
          </section>
          <OutcomePeriods ws={ws} me={me.id} goal={g.id} />
          <GoalLimits ws={ws} goal={g} canEdit={d.data!.can_edit} onDone={limitsDone} />
          <Tree ws={ws} goal={g} canEdit={d.data!.can_edit} hiddenDeps={d.data!.hidden_depends_on ?? 0} onDone={d.reload} />
          {/* The plan, then what is being decided about it, then the agents, then the editing form (specs/align/interface.md,
              "Goal page details and new version"; LIM-2513): an approved request's "What this decision gave you" sits
              right after the plan, and the two forms (Align with this goal, New version) come last. */}
          {/* Keyed by limit proposals only (a new request to list): a goal version, a launch's included, reloads the list
              in place (C2 N3). */}
          <ChangeRequests
            key={proposed}
            ws={ws}
            goal={g}
            me={me}
            canPropose={d.data!.can_propose}
            choices={d.data!.dependency_choices ?? null}
            loops={d.data!.dependency_loops ?? null}
            hiddenDeps={d.data!.hidden_depends_on ?? 0}
            onGoalChanged={d.reload}
          />
          <GoalActivityCard ws={ws} goal={g} me={me} />
          {/* Not keyed by the goal's version: a new version reloads the card in place (C3-4). Keyed, it shared its key with
              the New version form below, and a launch left a second card beside the first. */}
          <AgentsOnGoalCard ws={ws} goal={g} me={me} onHoldChanged={hold.reload} />
          {ws0.data && ws0.data.role !== "viewer" && g.owner.id !== me.id && <RequestAlignment ws={ws} goal={g} me={me} />}
          {d.data!.can_edit && formGoal && (
            <NewVersion
              key={formGoal.version}
              ws={ws}
              goal={formGoal}
              hiddenDeps={d.data!.hidden_depends_on ?? 0}
              loops={d.data!.version_loops ?? null}
              onDone={formDone}
              latest={g.version}
              onDirty={formDirty}
              onRestart={formRestart}
            />
          )}
          <Card title="Versions">
            <ul className="text-[14px] text-zinc-600">
              {d.data!.versions.map((v) => (
                <li key={v.version} className="py-1">
                  Version {v.version}: {v.title} ({v.status}
                  {v.target_share !== null && v.target_share !== undefined ? `, target ${v.target_share}%` : ""}), {when(v.created_at)} <span className="font-mono text-zinc-500">{v.content_hash.slice(0, 12)}</span>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </Shell>
  );
}

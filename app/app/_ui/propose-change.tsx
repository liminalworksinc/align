"use client";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, Btn, Err, Field, Input, Loading, Select, TextArea, useAction, useApi, when } from "./kit";
import { LimitEditor, MeasuresEditor, focusFirstError, limitsDraft, limitsOut, measuresDraft, measuresOut, missingMeasureLabel, sameLimits, type LimitDraft, type MeasureDraft } from "./goalform";
import { DraftPrecedents } from "./precedents";
import type { ChangeFields, ChangeRequest, Goal } from "./types";
import { changesOnto, counterSameAsBase, counterSameAsRequest, dependsOnFull, hiddenGoals, limitChanged } from "@/lib/v2/change-words.mts";
import { goalList, inline, isBlankText } from "@/lib/v2/text-core.mts";

const sameMeasures = (a: { id?: string; text: string; target: string | null }[], b: Goal["measures"]) =>
  JSON.stringify(a.map((m) => [m.id ?? null, m.text, m.target ?? null])) === JSON.stringify(b.map((m) => [m.id, m.text, m.target ?? null]));
const sameIds = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join();

/** Whether a field's value as the form would send it is the value it already has (so sending it changes nothing). */
function sameField(k: keyof ChangeFields, a: ChangeFields[keyof ChangeFields], b: ChangeFields[keyof ChangeFields]): boolean {
  if (k === "depends_on") return sameIds((a as string[] | undefined) ?? [], (b as string[] | undefined) ?? []);
  if (k === "measures") {
    const m = (v: unknown) => JSON.stringify(((v as Goal["measures"] | undefined) ?? []).map((x) => [x.id ?? null, x.text, x.target ?? null]));
    return m(a) === m(b);
  }
  if (k === "limits") {
    const before = (a as Goal["limits"] | undefined) ?? [];
    const after = (b as Goal["limits"] | undefined) ?? [];
    return before.length === after.length && before.every((item, i) => item.id === after[i].id && !limitChanged(item, after[i]));
  }
  return a === b;
}

/** Goal, measures, limits, Status and Depends on, pre-filled from `start`. Used for full change proposals and
 *  approver counters on the goal detail page. `onSend` gets only the fields that differ from `goal` (plus any in
 *  `keep`, for a counter that restates the request's fields). */
export function ChangesForm({
  ws,
  goal,
  start,
  keep = [],
  hiddenDeps = 0,
  choices = null,
  notOfferedWho = "someone who decides on this goal",
  loops = null,
  base = null,
  versions,
  hiddenChange = false,
  requesterName,
  noteLabel,
  noteRequired,
  startNote = "",
  withCondition = false,
  showDraftPrecedents = false,
  sendLabel,
  busy,
  onSend,
  onCancel,
}: {
  ws: string;
  goal: Goal;
  start: ChangeFields;
  keep?: (keyof ChangeFields)[];
  hiddenDeps?: number;
  choices?: string[] | null;
  notOfferedWho?: string;
  loops?: string[] | null;
  base?: Required<ChangeFields> | null;
  versions?: { base: number; goal: number };
  hiddenChange?: boolean;
  requesterName?: string;
  noteLabel: string;
  noteRequired: boolean;
  startNote?: string;
  withCondition?: boolean;
  showDraftPrecedents?: boolean;
  sendLabel: string;
  busy: boolean;
  onSend: (changes: ChangeFields, note: string, condition: string) => void;
  onCancel?: () => void;
}) {
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  const [title, setTitle] = useState(start.title ?? goal.title);
  const [status, setStatus] = useState<Goal["status"]>(start.status ?? goal.status);
  const [measures, setMeasures] = useState<MeasureDraft[]>(measuresDraft({ ...goal, measures: start.measures ?? goal.measures }));
  const [missingLabel, setMissingLabel] = useState(false);
  // A dependency the request has that now depends on this goal would close a loop, which the server refuses (409 cycle):
  // the counter form leaves it unticked and unoffered, and says so (C6-1). A goal's own dependencies never loop.
  const [looped] = useState<string[]>(() => (start.depends_on ?? []).filter((id) => loops?.includes(id)));
  const [startDeps] = useState<string[]>(() => (start.depends_on ?? goal.depends_on ?? []).filter((id) => !looped.includes(id)));
  const [deps, setDeps] = useState<string[]>(startDeps);
  const [limits, setLimits] = useState<LimitDraft[]>(limitsDraft(start.limits ?? goal.limits ?? []));
  const [note, setNote] = useState(startNote);
  const [condition, setCondition] = useState("");
  const listed = feed.data?.goals.filter((g) => g.id !== goal.id && (g.status === "active" || deps.includes(g.id))) ?? [];
  const offered = (id: string) => !choices || choices.includes(id) || startDeps.includes(id);
  const leftOut = (id: string): "dropped" | "looping" | "hidden" | null => (offered(id) ? null : looped.includes(id) ? "dropped" : loops?.includes(id) ? "looping" : "hidden");
  const others = listed.filter((g) => offered(g.id));
  const looping = listed.filter((g) => leftOut(g.id) === "looping").length;
  const titleOf = (id: string) => `“${feed.data?.goals.find((g) => g.id === id)?.title ?? "a goal"}”`;
  const notOffered = listed.filter((g) => leftOut(g.id) === "hidden").length;
  const them = (n: number) => (n === 1 ? "it" : "them");
  const full = dependsOnFull(deps.length, hiddenDeps);
  const out = measuresOut(measures);
  const changes: ChangeFields = {};
  if (title.trim() !== goal.title || keep.includes("title")) changes.title = title.trim();
  if (!sameMeasures(out, goal.measures) || keep.includes("measures")) changes.measures = out as Goal["measures"];
  if (status !== goal.status || keep.includes("status")) changes.status = status;
  if (!sameIds(deps, goal.depends_on ?? []) || keep.includes("depends_on") || looped.length) changes.depends_on = deps;
  const limitsChanged = !sameLimits(limits, goal.limits ?? []);
  if (limitsChanged || keep.includes("limits")) changes.limits = limitsOut(limits) as Goal["limits"];
  const sent = Object.keys(changes) as (keyof ChangeFields)[];
  const differs = hiddenChange || sent.some((k) => !sameField(k, changes[k], (base ?? (goal as ChangeFields))[k]));
  const nothingLeft = !differs && looped.length > 0;
  const asked: ChangeFields | null = base ? { ...base, ...start } : null;
  const sameAsRequest = !!asked && differs && isBlankText(condition) && sent.every((k) => sameField(k, changes[k], asked[k]));
  const v = versions ?? { base: goal.version, goal: goal.version };
  const why = !base || nothingLeft ? null : !differs ? counterSameAsBase(v.base, v.goal) : sameAsRequest ? counterSameAsRequest(requesterName ?? "the requester", v.base, v.goal) : null;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (measures.some(missingMeasureLabel)) {
          setMissingLabel(true);
          focusFirstError(e.currentTarget);
          return;
        }
        onSend(changes, note.trim(), condition.trim());
      }}
    >
      <Field label="Goal">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required />
      </Field>
      <MeasuresEditor value={measures} onChange={setMeasures} liveMeasures={goal.measures} showLabelErrors={missingLabel} />
      <LimitEditor value={limits} onChange={setLimits} />
      <Field label="Status">
        <Select value={status} onChange={(e) => setStatus(e.target.value as Goal["status"])}>
          <option value="active">Active</option>
          <option value="achieved">Achieved</option>
          <option value="dropped">Dropped</option>
        </Select>
      </Field>
      {(others.length > 0 || hiddenDeps > 0 || notOffered > 0 || looping > 0 || looped.length > 0) && (
        <div className="mb-3">
          <p className="mb-1 text-[14px] text-zinc-600">Depends on</p>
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
              Also depends on {hiddenGoals(hiddenDeps)}. Sending keeps {them(hiddenDeps)}; only someone who can see {them(hiddenDeps)} can remove {them(hiddenDeps)}.
            </p>
          )}
          {notOffered > 0 && (
            <p className="text-[14px] text-zinc-500" data-deps-not-offered>
              {notOffered === 1 ? "1 goal you can see isn't offered" : `${notOffered} goals you can see aren't offered`}: {notOfferedWho} can&apos;t see {them(notOffered)}.
            </p>
          )}
          {looping > 0 && (
            <p className="text-[14px] text-zinc-500" data-deps-looping>
              {looping === 1 ? "1 goal isn't offered: it already depends on this goal" : `${looping} goals aren't offered: they already depend on this goal`}, so adding {them(looping)} would make a loop.
            </p>
          )}
          {looped.length > 0 && feed.data && (
            <p className="text-[14px] text-zinc-500" data-deps-loop-dropped>
              {looped.length === 1
                ? `The proposal's dependency on ${titleOf(looped[0])} is left out: it already depends on this goal`
                : `The proposal's dependencies on ${looped.map(titleOf).join(", ")} are left out: they already depend on this goal`}
              , so keeping {them(looped.length)} would make a loop.
            </p>
          )}
        </div>
      )}
      {showDraftPrecedents && differs && title.trim() && <DraftPrecedents ws={ws} goal={goal.id} version={goal.version} changes={changes} />}
      <Field label={noteLabel} hint="Never sent to agents. 1 to 2000 characters.">
        <TextArea rows={3} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} required={noteRequired} />
      </Field>
      {withCondition && (
        <Field label="Accept if… (optional condition the requester confirms)" hint="Never sent to agents, and never a gate on approval or launch. At most 2000 characters.">
          <TextArea rows={2} value={condition} maxLength={2000} onChange={(e) => setCondition(e.target.value)} />
        </Field>
      )}
      {nothingLeft && feed.data && (
        <p className="mb-2 text-[15px] text-zinc-700" data-counter-nothing-left>
          Without {looped.length === 1 ? `its dependency on ${titleOf(looped[0])}` : "the dependencies that would make a loop"}, this proposal changes nothing, so there is nothing left to
          suggest. To close it, choose <strong>Decline</strong> above{requesterName ? ` (or ${requesterName} can withdraw it)` : ""}; to suggest something else, change a field
          here.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Btn type="submit" disabled={busy || !differs || sameAsRequest || (noteRequired && isBlankText(note)) || isBlankText(title)}>
          {sendLabel}
        </Btn>
        {onCancel && (
          <Btn kind="secondary" onClick={onCancel}>
            Cancel
          </Btn>
        )}
        {why && (
          <p className="min-w-0 text-[14px] text-zinc-600" data-counter-reason>
            {why}
          </p>
        )}
      </div>
    </form>
  );
}

/** "Full change form" on a goal detail page: for a member who can read an active goal but doesn't own it. `again`: this
 *  person's own closed proposal, whose changes and reason the form opens with. */
export function ProposeChange({
  ws,
  goal,
  choices = null,
  loops = null,
  hiddenDeps = 0,
  again = null,
  onDone,
}: {
  ws: string;
  goal: Goal;
  choices?: string[] | null;
  loops?: string[] | null;
  hiddenDeps?: number;
  again?: ChangeRequest | null;
  /** Sent: the new proposal's id. */
  onDone: (id: string) => void;
}) {
  const [open, setOpen] = useState(!!again);
  // What opened the form is gone by then (its own button, or a link on another page), so the focus goes to the form.
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (open) box.current?.focus();
  }, [open]);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const act = useAction();
  if (!open)
    return (
      <Btn kind="secondary" onClick={() => setOpen(true)}>
        Full change form
      </Btn>
    );
  const { changes: start, gone } = again ? changesOnto<ChangeFields>(again.diff, goal) : { changes: {}, gone: [] };
  const left = (Object.keys(start) as (keyof ChangeFields)[]).some((k) => !sameField(k, start[k], goal[k]));
  return (
    <div ref={box} tabIndex={-1} role="group" aria-label={again ? "Propose again" : "Propose a change"} className="rounded-[12px] border border-zinc-300 p-4 focus:outline-none" data-propose-change={again ? "again" : "new"}>
      {again && (
        <p className="mb-3 text-[15px] font-medium text-(--text-1)" data-propose-again-from={again.id}>
          Filled in from your proposal of {when(again.created_at)}
          {again.base_version !== goal.version ? `, written for version ${again.base_version}. This is version ${goal.version} with your changes in it` : ""}.
          {gone.length > 0 && ` ${goalList(gone.map((t) => `“${inline(t)}”`), 0).join("")} ${gone.length === 1 ? "is no longer on this goal, so your change to it is" : "are no longer on this goal, so your changes to them are"} left out.`}
          {left ? " It goes out as a new proposal." : gone.length ? " Nothing else it asked for is left to change." : " The goal already says what you asked for, so there is nothing to send."}
        </p>
      )}
      <p className="mb-3 text-[15px] text-zinc-600">
        Edit what should change. The goal&apos;s owner or a lead of its team decides. Once approved and launched it becomes version {goal.version + 1}; agents switch at launch.
      </p>
      <ChangesForm
        key={goal.version}
        ws={ws}
        goal={goal}
        start={start}
        startNote={again?.reason}
        choices={choices}
        loops={loops}
        hiddenDeps={hiddenDeps}
        noteLabel="Why this change"
        noteRequired
        showDraftPrecedents
        sendLabel="Send for approval"
        busy={act.busy}
        onSend={(changes, reason) => {
          setError(null);
          void act.run(async () => {
            try {
              const { id } = await api<ChangeRequest>(`/api/v2/workspaces/${ws}/goals/${goal.id}/change-requests`, { body: { base_version: goal.version, changes, reason } });
              setOpen(false);
              onDone(id);
            } catch (e) {
              if (e instanceof ApiError) setError({ code: e.code, message: e.message });
              else throw e;
            }
          });
        }}
      />
      {error?.code === "stale_version" && <Err>{error.message}</Err>}
      {error?.code === "already_open" && (
        <Err>
          You already have an open proposal on this goal. <a href="#change-requests" className="underline">See it below.</a>
        </Err>
      )}
      {error && error.code !== "stale_version" && error.code !== "already_open" && <Err>{error.message}</Err>}
      <Err>{act.error}</Err>
    </div>
  );
}

/** Full counter-proposal form loader: loads the goal's counter_base, dependency choices, and loop set so an approver
 *  can suggest changes to any field (title, measures, limits, status, dependencies) plus an optional condition. */
export function CounterInput({
  ws,
  cr,
  focus = true,
  onReview,
  onCancel,
}: {
  ws: string;
  cr: ChangeRequest;
  focus?: boolean;
  onReview: (changes: ChangeFields, note: string, condition: string, hidden: number) => void;
  onCancel?: () => void;
}) {
  const g = useApi<{ goal: Goal; hidden_depends_on?: number; dependency_choices?: string[] | null; dependency_loops?: string[] | null; counter_base?: Required<ChangeFields> | null }>(
    `/api/v2/workspaces/${ws}/goals/${cr.goal.id}?counter=${cr.id}`,
  );
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (g.data && focus) box.current?.querySelector<HTMLElement>("input, textarea, select")?.focus();
  }, [g.data, focus]);
  if (g.loading) return <Loading />;
  if (!g.data) return <Err>{g.error}</Err>;
  const hidden = cr.diff.hidden_depends_on ? cr.diff.hidden_depends_on.after : (g.data.hidden_depends_on ?? 0);
  return (
    <div ref={box}>
      <p className="mb-2 text-[14px] text-(--text-2)">Edit what should change. {cr.requester.name} can accept your suggestion, and then it can be approved.</p>
      <ChangesForm
        ws={ws}
        goal={g.data.goal}
        start={cr.changes}
        keep={Object.keys(cr.changes) as (keyof ChangeFields)[]}
        choices={g.data.dependency_choices ?? null}
        loops={g.data.dependency_loops ?? null}
        base={g.data.counter_base ?? null}
        versions={{ base: cr.base_version, goal: g.data.goal.version }}
        hiddenChange={!!cr.diff.hidden_depends_on && cr.diff.hidden_depends_on.after !== cr.diff.hidden_depends_on.before}
        requesterName={cr.requester.name}
        notOfferedWho={`${cr.requester.name} or someone who decides on this goal`}
        hiddenDeps={hidden}
        noteLabel="Note"
        noteRequired
        withCondition
        sendLabel="Review this decision"
        busy={false}
        onSend={(changes, note, condition) => onReview(changes, note, condition, hidden)}
        onCancel={onCancel}
      />
    </div>
  );
}

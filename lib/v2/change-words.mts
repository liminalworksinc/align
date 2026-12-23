// What an accepted change changed, field by field, in words: shared by the web app's decision value card and the MCP
// decision record's text summary, so a person and an agent read the same lines ("Arms shipped target 500 → 600", never
// "Measures: 1 → 1"). Plain module (no server imports), so client components can load it. People's text goes through
// `q` (the MCP layer marks it untrusted); dependencies are named by `title` (an id when the reader has no title).

interface MeasureLike {
  id: string;
  text: string;
  target: string | null;
}
interface LimitLike {
  id: string;
  type: string;
  text: string;
  source?: { kind: "meeting" | "manual"; title: string; date: string } | null;
  path_anchors?: string[];
  example_crossing?: string;
  example_within?: string;
}
export interface FieldDiff {
  before: unknown;
  after: unknown;
  /** depends_on only: how many dependencies on each side the reader can't read (they are left out of before and
   *  after), so the words still count them (C5-3). */
  hidden?: { before: number; after: number } | null;
}

/** How many goals one goal may depend on (lib/v2/goals.ts refuses more; the goal forms stop at it: E2E-WEB cycle 13 W4). */
export const DEPENDS_ON_MAX = 5;

/** The goal forms' note once Depends on is full (`ticked` plus the `hidden` ones the reader can't see, which stay and
 *  count), null before: said before the person presses anything, so the server's refusal is never how they learn it. */
export function dependsOnFull(ticked: number, hidden: number): string | null {
  if (ticked + hidden < DEPENDS_ON_MAX) return null;
  const also = hidden ? ` (${hidden === 1 ? "1 of them a goal you can't see, which stays" : `${hidden} of them goals you can't see, which stay`})` : "";
  return `A goal can depend on at most ${DEPENDS_ON_MAX} other goals${also}. Untick one to choose another.`;
}

/** "a goal you can't see" / "2 goals you can't see": dependencies the reader can't read, never named. */
export const hiddenGoals = (n: number) => (n === 1 ? "a goal you can't see" : `${n} goals you can't see`);

/** Named dependencies, then the ones the reader can't see, counted after "and": "Growth dashboard and 1 other goal you
 *  can't see", never "Growth dashboard, a goal you can't see", which reads as if the named goal were the hidden one
 *  (X1). With nothing named, just the count ("a goal you can't see"). */
export function withHidden(names: string[], hidden: number): string {
  if (!hidden) return names.join(", ");
  if (!names.length) return hiddenGoals(hidden);
  return `${names.join(", ")} and ${hidden === 1 ? "1 other goal" : `${hidden} other goals`} you can't see`;
}

const LIMIT_WORDS: Record<string, string> = { must: "Must", must_not: "Must not", out_of_scope: "Out of scope" };

export interface ChangeWordsOptions {
  /** Wraps a person's text (default: as is). */
  q?: (s: string) => string;
  /** A dependency's name (default: its id). */
  title?: (id: string) => string;
  arrow?: string;
}

const list = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export function keyedChanges<T>(
  before: T[],
  after: T[],
  key: (item: T) => string,
  differs: (before: T, after: T) => boolean,
): { before?: T; after?: T; change: "added" | "removed" | "changed" }[] {
  const previous = new Map(before.map((item) => [key(item), item]));
  const changes: ReturnType<typeof keyedChanges<T>> = [];
  for (const item of after) {
    const id = key(item);
    const was = previous.get(id);
    previous.delete(id);
    if (was === undefined) changes.push({ after: item, change: "added" });
    else if (differs(was, item)) changes.push({ before: was, after: item, change: "changed" });
  }
  for (const item of previous.values()) changes.push({ before: item, change: "removed" });
  return changes;
}

export const measureChanged = (before: MeasureLike, after: MeasureLike) =>
  before.text !== after.text || (before.target ?? null) !== (after.target ?? null);

export function limitDetails(limit?: LimitLike): [string, string[]][] {
  const source = limit?.source;
  return [
    ["File paths", limit?.path_anchors ?? []],
    ["Example that crosses the limit", limit?.example_crossing ? [limit.example_crossing] : []],
    ["Example within the limit", limit?.example_within ? [limit.example_within] : []],
    ["Source", source ? [source.title || (source.kind === "manual" ? "Written by hand" : "Meeting"), source.date] : []],
  ];
}

export const limitChanged = (before: LimitLike, after: LimitLike) =>
  before.text !== after.text || before.type !== after.type
  || JSON.stringify(before.source ?? null) !== JSON.stringify(after.source ?? null)
  || JSON.stringify(limitDetails(before)) !== JSON.stringify(limitDetails(after));

/** One line per change in one field of a diff (title, measures, depends_on, status, limits). */
export function changeWords(field: string, d: FieldDiff, o: ChangeWordsOptions = {}): string[] {
  const q = o.q ?? ((s: string) => s);
  const arrow = o.arrow ?? "→";
  const title = o.title ?? ((id: string) => id);
  if (field === "measures") {
    const b = list<MeasureLike>(d.before);
    const a = list<MeasureLike>(d.after);
    const t = (x: string | null) => (x === null || x === undefined || x === "" ? "none" : q(x));
    const out: string[] = [];
    for (const { before: was, after: m } of keyedChanges(b, a, (x) => x.id, measureChanged)) {
      if (!m) out.push(`Removed measure ${q(was!.text)}`);
      else if (!was) out.push(`Added measure ${q(m.text)}${m.target ? ` (target ${q(m.target)})` : ""}`);
      else if (was.text !== m.text && (was.target ?? null) !== (m.target ?? null)) out.push(`Measure ${q(was.text)} became ${q(m.text)}, target ${t(was.target)} ${arrow} ${t(m.target)}`);
      else if (was.text !== m.text) out.push(`Measure ${q(was.text)} became ${q(m.text)}`);
      else if ((was.target ?? null) !== (m.target ?? null)) out.push(`${q(m.text)} target ${t(was.target)} ${arrow} ${t(m.target)}`);
    }
    return out.length ? out : ["Measures reordered"];
  }
  if (field === "limits") {
    const b = list<LimitLike>(d.before);
    const a = list<LimitLike>(d.after);
    const w = (l: LimitLike) => `${LIMIT_WORDS[l.type] ?? l.type}: ${q(l.text)}`;
    const out: string[] = [];
    for (const { before: was, after: l } of keyedChanges(b, a, (x) => x.id, limitChanged)) {
      if (!l) out.push(`Removed limit ${w(was!)}`);
      else if (!was) out.push(`Added limit ${w(l)}`);
      else {
        if (was.text !== l.text || was.type !== l.type) out.push(`Limit ${w(was)} became ${w(l)}`);
        const previous = limitDetails(was);
        for (const [index, [label, values]] of limitDetails(l).entries()) {
          const oldValues = previous[index][1];
          if (JSON.stringify(oldValues) === JSON.stringify(values)) continue;
          const display = (parts: string[]) => parts.length ? parts.map(q).join(", ") : "none";
          out.push(`${label} for ${w(l)} changed from ${display(oldValues)} to ${display(values)}`);
        }
      }
    }
    return out.length ? out : ["Limits reordered"];
  }
  if (field === "depends_on") {
    const b = list<string>(d.before);
    const a = list<string>(d.after);
    const keys = keyedChanges(b, a, (id) => id, () => false);
    const added = keys.flatMap(({ after }) => after === undefined ? [] : [after]);
    const removed = keys.flatMap(({ before }) => before === undefined ? [] : [before]);
    // The ones the reader can't read are counted, never named, after any named ones, as on the rest of the card (C5-3).
    const more = Math.max(0, (d.hidden?.after ?? 0) - (d.hidden?.before ?? 0));
    const fewer = Math.max(0, (d.hidden?.before ?? 0) - (d.hidden?.after ?? 0));
    const out: string[] = [];
    if (added.length || more) out.push(`Now depends on ${withHidden(added.map((id) => q(title(id))), more)}`);
    if (removed.length || fewer) out.push(`No longer depends on ${withHidden(removed.map((id) => q(title(id))), fewer)}`);
    // The reader sees only the dependencies they can read: the change was to one they can't (one swapped for another).
    return out.length ? out : ["Dependencies you can't see changed"];
  }
  if (field === "target_share") {
    const t = (v: unknown) => (typeof v === "number" ? `${v}%` : "none");
    return [`Share of agent time ${t(d.before)} ${arrow} ${t(d.after)}`];
  }
  if (field === "anchors") {
    const of = (v: unknown) => Object.values((v ?? {}) as Record<string, string[]>).flat();
    const [b, a] = [of(d.before), of(d.after)];
    const [added, removed] = [a.filter((x) => !b.includes(x)), b.filter((x) => !a.includes(x))];
    const out = [added.length && `Added ${added.map(q).join(", ")}`, removed.length && `Removed ${removed.map(q).join(", ")}`].filter((x): x is string => !!x);
    return out.length ? out : ["Repositories and folders reordered"];
  }
  if (field === "title") return [`Title ${q(String(d.before ?? ""))} ${arrow} ${q(String(d.after ?? ""))}`];
  if (field === "status") return [`Status ${String(d.before ?? "—")} ${arrow} ${String(d.after ?? "—")}`];
  return [`${field}: ${String(d.before ?? "—")} ${arrow} ${String(d.after ?? "—")}`];
}

interface ChangeSet {
  title?: string;
  status?: string;
  measures?: MeasureLike[];
  limits?: LimitLike[];
  depends_on?: string[];
}
/** A closed proposal's own changes, made again on `now`, the goal as it is today: what the proposal itself did not change
 *  stays as others have it since. `gone`: the measures and limits it changed that the goal no longer has. */
export function changesOnto<T extends ChangeSet>(diff: { before: T; after: T }, now: T): { changes: T; gone: string[] } {
  const { before, after } = diff;
  const gone: string[] = [];
  const items = <I extends { id: string; text: string }>(was: I[] = [], asked: I[] = [], have: I[] = [], differs: (a: I, b: I) => boolean) => {
    let out = have;
    for (const { before: b, after: a } of keyedChanges(was, asked, (x) => x.id, differs)) {
      if (!b) out = [...out, a!];
      else if (!a) out = out.filter((x) => x.id !== b.id);
      else if (!out.some((x) => x.id === a.id)) gone.push(b.text);
      else {
        const own = (Object.keys({ ...b, ...a }) as (keyof I)[]).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
        out = out.map((x) => (x.id === a.id ? { ...x, ...Object.fromEntries(own.map((k) => [k, a[k]])) } : x));
      }
    }
    return out;
  };
  const without = (a: string[] = [], b: string[] = []) => a.filter((x) => !b.includes(x));
  const kept = without(now.depends_on, without(before.depends_on, after.depends_on));
  return {
    changes: {
      ...after,
      ...(after.measures ? { measures: items(before.measures, after.measures, now.measures, measureChanged) } : {}),
      ...(after.limits ? { limits: items(before.limits, after.limits, now.limits, limitChanged) } : {}),
      ...(after.depends_on ? { depends_on: [...kept, ...without(without(after.depends_on, before.depends_on), kept)] } : {}),
    },
    gone,
  };
}

/** Every changed field's lines, in the record's field order. */
export function diffWords(diff: Record<string, FieldDiff | undefined>, o: ChangeWordsOptions = {}): string[] {
  return ["title", "measures", "limits", "status", "depends_on"].flatMap((k) => (diff[k] ? changeWords(k, diff[k]!, o) : []));
}

// ---- why a counter has nothing to send: the server's 409 no_change and the Suggest a change form's reason ----
// A counter is a revision of the request, so it is compared with the version the request was made against (its base),
// never with the goal as it is now: on a request behind its goal the two differ, and the words say which one (C8-2).

/** The server's 409 no_change for a counter that changes nothing on the request's base version (C7-2). On a request
 *  behind its goal it names that version, so removing what only the goal's newer version has never reads as changing
 *  "nothing on the goal" (C8-2). */
export function counterNoChange(baseVersion: number, goalVersion: number): string {
  return baseVersion === goalVersion
    ? "This suggestion changes nothing on the goal, so there is nothing to suggest. Change a field to suggest something else, or decline the proposal."
    : `This suggestion changes nothing on version ${baseVersion}, the version this proposal was made against (the goal is now at version ${goalVersion}), so there is nothing to suggest. Change a field to suggest something else, or decline the proposal.`;
}

/** Why the counter form's Review this decision is disabled: what it would send is the request's base (W3, C8-2). */
export function counterSameAsBase(baseVersion: number, goalVersion: number): string {
  return baseVersion === goalVersion
    ? "This suggestion is the same as the version the proposal was made against; change a field to suggest something."
    : `This suggestion is the same as version ${baseVersion}, the version the proposal was made against (the goal is now at version ${goalVersion}); change a field to suggest something.`;
}

/** A counter identical to the request with no "Accept if…" condition: the server's 409 no_change and the form's reason
 *  (W4). A request behind its goal is approved once its requester updates it. */
/** A target-change counter that asks for exactly the proposal's targets (409 no_change; the counter form says it before
 *  sending): approving the proposal is what it means (E2E-WEB cycle 13 W5). */
export const COUNTER_SAME_AS_PROPOSAL = "That's what the proposal already asks for: approve it instead.";

export function counterSameAsRequest(requester: string, baseVersion: number, goalVersion: number): string {
  return baseVersion === goalVersion ? "That's what the proposal already asks for: approve it instead." : `That's what the proposal already asks for: approve it once ${requester} updates it to version ${goalVersion}.`;
}

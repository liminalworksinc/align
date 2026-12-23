"use client";
import type { ReactNode } from "react";
import { changeWords, limitChanged, limitDetails, withHidden } from "@/lib/v2/change-words.mts";
import type { ChangeFields, Goal, Limit } from "../types";
import { useRead } from "./read";

// Version compare (LIM-2472 workstream S, item 4): a plan before and after, field by field, the changed parts marked.
// Built once for both concepts: B's decision detail and A's drawer import `Compare` with a change request's diff
// (GET …/change-requests/<id> → diff.before / diff.after, or two of its revisions' `changes`), and `VersionsCompare`
// with two of a goal's versions (GET …/goals/<goal>/versions?from=&to=), which also carry the target share and the
// repositories and folders. The columns follow the table's own width (a container query), not the window's: beside the
// goal list at 1024 the table is as narrow as on a phone, and three columns there broke words into letters.

const FIELDS = ["title", "measures", "limits", "status", "depends_on", "target_share", "anchors"] as const;
type Field = (typeof FIELDS)[number];
const FIELD_LABEL: Record<Field, string> = { title: "Title", measures: "Measures", limits: "Limits", status: "Status", depends_on: "Depends on", target_share: "Share of agent time", anchors: "Repositories and folders" };
const LIMIT_LABEL: Record<Limit["type"], string> = { must: "Must", must_not: "Must not", out_of_scope: "Out of scope" };
const STATUS_LABEL: Record<Goal["status"], string> = { active: "Active", achieved: "Achieved", dropped: "Dropped" };

type Mark = "added" | "removed" | "changed" | null;

const MARK_WORD = { added: "Added", removed: "Removed", changed: "Changed" } as const;

/** Said in words, never by colour alone: a small bordered label in the text colours. */
function MarkTag({ m }: { m: Mark }) {
  if (!m) return null;
  return (
    <span data-mark-label={m} className={`shrink-0 rounded-(--radius-s) border px-1.5 text-[12px] leading-5 font-medium ${m === "removed" ? "border-(--edge) text-(--text-2)" : "border-(--accent-text) text-(--accent-text)"}`}>
      {MARK_WORD[m]}
    </span>
  );
}

function Item({ m, children }: { m: Mark; children: ReactNode }) {
  return (
    <li
      data-mark={m ?? "same"}
      className={`flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-(--radius-s) px-2 py-1 text-[14px] [overflow-wrap:anywhere] ${
        m === "removed" ? "text-(--text-2) line-through decoration-(--edge)" : m ? "bg-(--accent-soft) text-(--text-1) [--text-3:var(--text-2)]" : "text-(--text-2)"
      }`}
    >
      <span className="min-w-0 flex-1">{children}</span>
      <MarkTag m={m} />
    </li>
  );
}

const None = () => <p className="px-2 py-1 text-[14px] text-(--text-3)">None</p>;

/** One side of one field. `other` is the opposite side, to mark what was added, removed or changed. */
function Side({ field, v, other, side, titleOf, hidden }: { field: Field; v: unknown; other: unknown; side: "before" | "after"; titleOf: (id: string) => string; hidden: number }) {
  if (field === "measures") {
    const list = (Array.isArray(v) ? v : []) as Goal["measures"];
    const o = (Array.isArray(other) ? other : []) as Goal["measures"];
    if (!list.length) return <None />;
    return (
      <ul className="flex flex-col gap-0.5">
        {list.map((m) => {
          const twin = o.find((x) => x.id === m.id);
          const mark: Mark = !twin ? (side === "after" ? "added" : "removed") : twin.text !== m.text || (twin.target ?? null) !== (m.target ?? null) ? (side === "after" ? "changed" : null) : null;
          return (
            <Item key={m.id} m={mark}>
              <bdi>{m.text}</bdi>
              {m.target ? (
                <span className="text-(--text-3)">
                  {" "}
                  · target <bdi>{m.target}</bdi>
                </span>
              ) : null}
            </Item>
          );
        })}
      </ul>
    );
  }
  if (field === "limits") {
    const list = (Array.isArray(v) ? v : []) as Limit[];
    const o = (Array.isArray(other) ? other : []) as Limit[];
    if (!list.length) return <None />;
    return (
      <ul className="flex flex-col gap-0.5">
        {list.map((l) => {
          const twin = o.find((x) => x.id === l.id);
          const mark: Mark = !twin ? (side === "after" ? "added" : "removed") : side === "after" && limitChanged(twin, l) ? "changed" : null;
          const otherDetails = limitDetails(twin);
          const details = limitDetails(l).filter(([, values], i) => values.length || otherDetails[i][1].length);
          return (
            <Item key={l.id} m={mark}>
              <span className="font-medium">{LIMIT_LABEL[l.type] ?? l.type}:</span> <bdi>{l.text}</bdi>
              {details.length > 0 && <span className="mt-1 block space-y-1">
                {details.map(([label, values]) => <span key={label} className="block">
                  <span className="block font-medium">{label}</span>
                  <span className="block">{values.length ? values.join(", ") : "None"}</span>
                </span>)}
              </span>}
            </Item>
          );
        })}
      </ul>
    );
  }
  if (field === "depends_on") {
    const list = (Array.isArray(v) ? v : []) as string[];
    const o = (Array.isArray(other) ? other : []) as string[];
    if (!list.length && !hidden) return <None />;
    return (
      <ul className="flex flex-col gap-0.5">
        {list.map((id) => (
          <Item key={id} m={o.includes(id) ? null : side === "after" ? "added" : "removed"}>
            <bdi>{titleOf(id)}</bdi>
          </Item>
        ))}
        {hidden > 0 && <Item m={null}>{list.length ? `and ${hidden === 1 ? "1 other goal" : `${hidden} other goals`} you can't see` : withHidden([], hidden)}</Item>}
      </ul>
    );
  }
  if (field === "anchors") {
    const of = (x: unknown) => Object.values((x ?? {}) as Goal["anchors"]).flat();
    const list = of(v);
    const o = of(other);
    if (!list.length) return <None />;
    return (
      <ul className="flex flex-col gap-0.5">
        {list.map((x) => (
          <Item key={x} m={o.includes(x) ? null : side === "after" ? "added" : "removed"}>
            {x}
          </Item>
        ))}
      </ul>
    );
  }
  const text = field === "status" ? (STATUS_LABEL[v as Goal["status"]] ?? String(v ?? "")) : field === "target_share" && v !== null ? `${v}%` : String(v ?? "");
  if (!text) return <None />;
  return (
    <ul>
      <Item m={side === "after" && v !== other ? "changed" : null}>
        <span dir="auto" className="block">
          {text}
        </span>
      </Item>
    </ul>
  );
}

export interface CompareProps {
  before: ChangeFields;
  after: ChangeFields;
  /** Column headings, e.g. "Version 3 (approved)" / "Proposed". */
  beforeLabel?: string;
  afterLabel?: string;
  /** depends_on only: dependencies on each side the reader can't see (the diff's hidden_depends_on). */
  hidden?: { before: number; after: number } | null;
  /** A dependency's name (default: its id). */
  titleOf?: (id: string) => string;
  /** A line above the table (where the two sides come from). */
  caption?: ReactNode;
}

/** Before and after, field by field: two columns from a table 576px wide, one above the other below, the changed parts marked
 *  (Added / Removed / Changed, never colour alone), and the same change lines in words the decision record uses. */
export function Compare({ before, after, beforeLabel = "Before", afterLabel = "After", hidden = null, titleOf = (id) => id, caption }: CompareProps) {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  // A field the same on both sides (two revisions that both carry it) isn't a change: left out, never "X → X".
  const fields = FIELDS.filter((f) => (f in before || f in after) && (JSON.stringify(b[f] ?? null) !== JSON.stringify(a[f] ?? null) || (f === "depends_on" && hidden && hidden.before !== hidden.after)));
  if (!fields.length) return <p className="text-[14px] text-(--text-3)">Nothing changes.</p>;
  return (
    <div data-compare className="@container min-w-0">
      {caption && <p className="mb-2 text-[13px] text-(--text-3)">{caption}</p>}
      <div className="overflow-hidden rounded-(--radius-m) border border-(--line)">
        <div className="grid grid-cols-[minmax(0,1fr)] border-b border-(--line) bg-(--bg-inset) text-[12.5px] font-medium tracking-wide text-(--text-3) uppercase @xl:grid-cols-[9rem_minmax(0,1fr)_minmax(0,1fr)]">
          <span className="hidden px-3 py-2 @xl:block">Field</span>
          <span className="hidden px-3 py-2 @xl:block">{beforeLabel}</span>
          <span className="hidden px-3 py-2 @xl:block">{afterLabel}</span>
          <span className="px-3 py-2 @xl:hidden">Change</span>
        </div>
        {fields.map((f) => {
          const words = changeWords(f, { before: b[f], after: a[f], hidden: f === "depends_on" ? hidden : null }, { title: titleOf });
          return (
            <div key={f} data-field={f} className="grid grid-cols-[minmax(0,1fr)] border-b border-(--line) last:border-b-0 @xl:grid-cols-[9rem_minmax(0,1fr)_minmax(0,1fr)]">
              <div className="px-3 pt-2.5 @xl:py-2.5">
                <p className="text-[14px] font-medium text-(--text-1)">{FIELD_LABEL[f]}</p>
              </div>
              <div data-side="approved" className="px-3 py-1.5 @xl:border-l @xl:border-(--line) @xl:py-2">
                <p className="px-2 text-[12.5px] text-(--text-3) @xl:hidden">{beforeLabel}</p>
                <Side field={f} v={b[f]} other={a[f]} side="before" titleOf={titleOf} hidden={hidden?.before ?? 0} />
              </div>
              <div data-side="proposed" className="px-3 py-1.5 @xl:border-l @xl:border-(--line) @xl:py-2">
                <p className="px-2 text-[12.5px] text-(--text-3) @xl:hidden">{afterLabel}</p>
                <Side field={f} v={a[f]} other={b[f]} side="after" titleOf={titleOf} hidden={hidden?.after ?? 0} />
              </div>
              {/* In words where the columns stack; at two columns the table says it, so the words are for screen
                  readers only. */}
              <ul className="col-span-full flex flex-col gap-0.5 border-t border-dashed border-(--line) px-5 py-1.5 text-[13px] text-(--text-2) @xl:sr-only" aria-label={`${FIELD_LABEL[f]} change in words`}>
                {words.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A row of GET …/goals/<goal> → versions. */
export interface VersionRow {
  version: number;
  title: string;
  status: string;
  target_share: number | null;
  created_at: string;
}

/** Two of a goal's versions, on everything a version holds: only what differs is listed. */
export function VersionsCompare({ ws, goalId, a, b, titleOf }: { ws: string; goalId: string; a: number; b: number; titleOf: (id: string) => string }) {
  const [from, to] = a <= b ? [a, b] : [b, a];
  const d = useRead<{ before: ChangeFields; after: ChangeFields; hidden: { before: number; after: number } }>(`/api/v2/workspaces/${ws}/goals/${goalId}/versions?from=${from}&to=${to}`);
  if (d.status !== 0) return <p className="text-[14px] text-(--text-2)">Align couldn&apos;t read these two versions just now.</p>;
  if (!d.data) return <p className="text-[14px] text-(--text-2)">Reading both versions…</p>;
  return (
    <div data-versions-compare={`${from}-${to}`} className="min-w-0">
      <Compare before={d.data.before} after={d.data.after} hidden={d.data.hidden} beforeLabel={`Version ${from}`} afterLabel={`Version ${to}`} titleOf={titleOf} caption="Only what changed between them is listed." />
    </div>
  );
}

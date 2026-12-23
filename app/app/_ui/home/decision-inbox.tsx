import { NeedList, NeedRow } from "../ds";
import type { Fresh } from "../fresh";
import { decisionBrief, sourceTime } from "./decision-brief.mts";
import { NeedEvidence, needHref } from "./need-context";
import type { Need } from "./needs";
import { iso } from "@/lib/v2/text-core.mts";

interface Props {
  ws: string;
  rows: readonly Need[];
  handled?: ReadonlySet<string>;
  partial: boolean;
  orderFallback: boolean;
  reviewBase: string;
  selected?: string | null;
  /** What to do as this row's link is followed, if anything. */
  onOpen?: (row: Need) => (() => void) | undefined;
  /** Rows a live re-read just added or changed (../fresh.ts). */
  fresh?: ReadonlyMap<string, Fresh>;
}

function Context({ row }: { row: Need }) {
  const time = sourceTime(row.since);
  const revision = row.cr && `Revision ${row.cr.revision}`;
  const heldBy = row.cr?.launch === "not_yet" ? row.cr.launch_decided_by?.name : null;
  const reason = row.goal ? row.cause : null;
  const ask = row.kind === "team_ask" && row.quote ? `“${iso(row.quote)}”` : null;
  const responsibility = row.tone === "held"
    ? (heldBy ? `Put off by ${iso(heldBy)}` : "Launch put off")
    : "Waiting on you";
  return (
    <>
      {[responsibility, reason, ask, row.who].filter(Boolean).join(" · ")}
      <span className="mt-1 block text-xs text-(--text-3)">
        {revision && <>{revision} · </>}
        {time && row.since ? (
          <>{row.outcome ? "Due " : "Waiting since "}<time dateTime={row.since.at}>{time}</time></>
        ) : "Time not recorded"}
      </span>
    </>
  );
}

/** The short list only links back to existing source views. It never submits a decision. */
export function DecisionInbox({ ws, rows, handled, partial, orderFallback, reviewBase, selected, onOpen, fresh }: Props) {
  const { priorities, due, held, waiting, remaining } = decisionBrief(rows, handled);
  const groups = [
    { title: "Outcomes due", items: due },
    { title: "Review next", items: priorities },
    { title: "Put off", items: held },
  ];
  const hasRows = groups.some(({ items }) => items.length);
  return (
    <div data-decision-brief className="space-y-3">
      <p role="status" className="text-sm text-(--text-2)">
        {partial ? "Some decisions may be missing. " : ""}
        {hasRows ? "Open an item to see its source." : !partial ? "No decisions are waiting on you." : ""}
        {remaining > 0 && ` ${remaining} more for you in the full list.`}
        {waiting > 0 && ` ${waiting} waiting on others.`}
        {orderFallback && " Showing the approver order because your role could not be confirmed."}
      </p>
      {groups.map(({ title, items }) => items.length > 0 && (
        <section key={title} aria-label={title} className="space-y-1">
          <h3 className="text-sm font-medium text-(--text-2)">{title}</h3>
          <NeedList>
            {items.map((row) => (
              <NeedRow
                key={row.key}
                kind={row.word}
                fresh={fresh?.get(row.key)}
                tone={row.tone}
                title={row.goal?.title ?? <span dir="ltr">{row.cause}</span>}
                sub={<Context row={row} />}
                sample={row.sample}
                wrapText
                evidence={<NeedEvidence ws={ws} need={row} />}
                selected={row.key === selected}
                href={needHref(ws, row, reviewBase)}
                onOpen={onOpen?.(row)}
              />
            ))}
          </NeedList>
        </section>
      ))}
    </div>
  );
}

export function ConflictNotice({ count }: { count: number }) {
  return (
    <p role="alert" className="rounded-(--radius-s) border border-(--st-retry)/50 bg-(--st-retry-soft) px-3 py-2 text-sm text-(--text-1)">
      {count === 1 ? "One item has" : `${count} items have`} conflicting records. Reload before deciding.
    </p>
  );
}

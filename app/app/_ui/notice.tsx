"use client";
import { useCallback, useEffect, useRef, useState } from "react";

// A decision's outcome, kept across the reload (and remount) that follows it.

/** "done": recorded. "stale": the request changed before sending, so nothing was sent. "refused": the server said no. */
export type Notice = { kind: "done" | "stale" | "refused"; text: string };

const notices = new Map<string, { n: Notice; at: number }>();
/** How long a notice outlives its card: the reload after a decision can remount the card more than once, and each mount shows it; later visits don't. */
const NOTICE_MS = 10_000;

/** Request `id`'s notice. Setting one also keeps it for the card's next mounts, since the reload after a decision re-keys (remounts) the card. */
export function useNotice(id: string): [Notice | null, (n: Notice | null) => void] {
  const [notice, setLocal] = useState<Notice | null>(() => {
    const e = notices.get(id);
    return e && Date.now() - e.at < NOTICE_MS ? e.n : null;
  });
  const set = useCallback(
    (n: Notice | null) => {
      if (n) notices.set(id, { n, at: Date.now() });
      else notices.delete(id);
      setLocal(n);
    },
    [id],
  );
  return [notice, set];
}

/** A decision's outcome. "Not recorded" ones are alerts and take focus, so a keyboard or screen reader user hears why. A
 *  recorded one takes it when the pressed button went away and left the focus nowhere. */
export function NoticeBox({ notice }: { notice: Notice }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (notice.kind !== "done" || document.activeElement === document.body) ref.current?.focus();
  }, [notice]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role={notice.kind === "done" ? "status" : "alert"}
      data-notice={notice.kind}
      className={`mb-3 rounded-[10px] px-3 py-2 text-[15px] text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-600 ${notice.kind === "done" ? "border border-zinc-300 bg-zinc-50" : "border border-red-700 bg-red-50"}`}
    >
      {notice.text}
    </div>
  );
}

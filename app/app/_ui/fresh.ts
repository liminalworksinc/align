"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ownWriteRecent } from "./kit";

// "Say what changed" (LIM-2516): which rows a live re-read added or changed, so a list can mark them for a moment and
// say so once to a screen reader. A list arms it just before it reads again because the workspace's stream said its
// view moved; the rows it is given next are compared with the rows as they were when it was armed. Every other read
// (the first one, a reload, one after the person's own action) only becomes the new baseline, so nothing is marked on
// arrival and nothing is marked for what the person did themself. The stream reports the person's own writes like
// anyone else's, so a re-read that follows one of the page's own writes (kit's ownWriteRecent) marks nothing either:
// when the two can't be told apart, a row goes unmarked rather than blamed on someone else.
// A list built from several reads (Home's Needs list) lands in pieces. The comparison stays open while those pieces
// arrive, always against the same rows from before, so a row is marked whichever read brought it.

export type Fresh = "new" | "changed";

/** How long a mark stays. */
export const FRESH_MS = 8000;
/** An armed re-read that hasn't landed by now is forgotten (it failed, or the list went away). */
const ARM_MS = 15_000;
/** After a piece of an armed re-read lands, later pieces still count as the same re-read for this long. */
const SETTLE_MS = 1500;

interface Mark {
  kind: Fresh;
  until: number;
  /** The re-read that set it. */
  read: number;
}
/** One armed re-read: the rows before it, and when its first and latest pieces landed. */
interface Read {
  id: number;
  at: number;
  before: ReadonlyMap<string, string>;
  landed: number | null;
  until: number;
  /** The list said it was mid-read since the last piece: the next piece belongs to this re-read however long it took. */
  reading: boolean;
}

const NONE: ReadonlyMap<string, Mark> = new Map();

/**
 * `rows`: the list as read now, or undefined while a read is in flight (nothing is compared then). `key` and `sig` say
 * which row is which and what about it counts as a change; they are read through a ref, so they needn't be stable.
 * Returns the marks showing now, `said` (the marks of the latest re-read that marked anything, with that re-read's id,
 * for one announcement per re-read) and `arm`, to call just before reading again for a live change. `arm` answers
 * whether the next read will be compared: false before the first read and right after the page's own write.
 */
export function useFresh<T>(rows: readonly T[] | null | undefined, key: (r: T) => string, sig: (r: T) => string) {
  const fns = useRef({ key, sig });
  useEffect(() => {
    fns.current = { key, sig };
  });
  const base = useRef<ReadonlyMap<string, string> | null>(null);
  const read = useRef<Read | null>(null);
  const ids = useRef(0);
  const [marks, setMarks] = useState<ReadonlyMap<string, Mark>>(NONE);

  useEffect(() => {
    const r = read.current;
    if (!rows) {
      if (r) r.reading = true;
      return;
    }
    const now = new Map(rows.map((x) => [fns.current.key(x), fns.current.sig(x)]));
    const t = Date.now();
    base.current = now;
    const open = !!r && !ownWriteRecent() && (r.landed === null ? t - r.at < ARM_MS : t < r.until && (r.reading || t - r.landed < SETTLE_MS));
    const found = new Map<string, Fresh>();
    if (r && open) {
      if (r.landed === null) r.until = t + FRESH_MS;
      r.landed = t;
      r.reading = false;
      for (const [id, sg] of now) {
        const was = r.before.get(id);
        if (was === undefined) found.set(id, "new");
        else if (was !== sg) found.set(id, "changed");
      }
    } else read.current = null;
    // A row that left takes its mark with it. This re-read's own marks are worked out again from the rows before it,
    // so a row that an early piece changed and a later piece changed back ends unmarked.
    const h = setTimeout(
      () =>
        setMarks((old) => {
          const next = new Map<string, Mark>();
          for (const [id, m] of old) if (now.has(id) && !(r && open && m.read === r.id)) next.set(id, m);
          if (r && open) for (const [id, kind] of found) next.set(id, { kind, until: r.until, read: r.id });
          const same = next.size === old.size && [...next].every(([id, m]) => old.get(id)?.kind === m.kind && old.get(id)?.read === m.read);
          return same ? old : next;
        }),
      0,
    );
    return () => clearTimeout(h);
  }, [rows]);

  // Each mark goes when its own time is up, so a second change inside the 8 seconds never cuts the first one short or
  // keeps it longer.
  useEffect(() => {
    if (!marks.size) return;
    const first = Math.min(...[...marks.values()].map((m) => m.until));
    const h = setTimeout(
      () =>
        setMarks((old) => {
          const t = Date.now();
          const next = new Map([...old].filter(([, m]) => m.until > t));
          return next.size === old.size ? old : next;
        }),
      Math.max(0, first - Date.now()) + 20,
    );
    return () => clearTimeout(h);
  }, [marks]);

  const arm = useCallback(() => {
    if (!base.current || ownWriteRecent()) return false;
    read.current = { id: ++ids.current, at: Date.now(), before: base.current, landed: null, until: 0, reading: false };
    return true;
  }, []);

  const shown = useMemo<ReadonlyMap<string, Fresh>>(() => new Map([...marks].map(([id, m]) => [id, m.kind])), [marks]);
  const said = useMemo<{ id: number; marks: ReadonlyMap<string, Fresh> } | null>(() => {
    if (!marks.size) return null;
    const id = Math.max(...[...marks.values()].map((m) => m.read));
    return { id, marks: new Map([...marks].filter(([, m]) => m.read === id).map(([k, m]) => [k, m.kind])) };
  }, [marks]);
  return { marks: shown, said, arm };
}

/** One sentence for assistive tech about what a live re-read marked, or "" for nothing. */
export function freshSentence(marks: ReadonlyMap<string, Fresh>, newWord: (n: number) => string, changedWord: (n: number) => string): string {
  let n = 0;
  let c = 0;
  for (const v of marks.values()) {
    if (v === "new") n++;
    else c++;
  }
  return [n ? newWord(n) : "", c ? changedWord(c) : ""].filter(Boolean).join(" ");
}

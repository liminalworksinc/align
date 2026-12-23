"use client";
import { useEffect } from "react";
import { useApi } from "./kit";
import { useLiveReload } from "./live";
import type { MenuCounts } from "./workspace-subnav";

/** The numbers in the menu: what needs this person (the number in Home's heading) and the teammate requests that wait for
 *  their answer. Read when a page opens, when Home's list would be read again (the live stream), and when the person
 *  comes back to the window. `returned` are declined proposals that count until they have opened them, which only this
 *  browser knows (_ui/home/needs-list.tsx). */
export function useMenuCounts(ws: string | undefined, me: string | undefined): MenuCounts | null {
  const d = useApi<{ needs_you: number; returned: string[]; partial: boolean; no_goals: boolean; teammate_requests: number | null }>(ws ? `/api/v2/workspaces/${ws}/menu` : null);
  const { reload } = d;
  useLiveReload(ws ?? null, ["home", "changes", "goals", "alignments", "asks"], reload);
  useEffect(() => {
    if (!ws) return;
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [ws, reload]);
  if (!d.data) return null;
  let opened: string[] = [];
  try {
    opened = JSON.parse(localStorage.getItem(`align.declinedSeen:${ws}:${me}`) ?? "[]") as string[];
  } catch {}
  return { needs: d.data.needs_you - d.data.returned.filter((id) => opened.includes(id)).length, partial: d.data.partial, noGoals: d.data.no_goals, teammates: d.data.teammate_requests };
}

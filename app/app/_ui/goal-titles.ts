"use client";
import { useApi } from "./kit";
import type { Goal } from "./types";

/** Titles of the goals this person can read, for dependency names in diffs. */
export function useGoalTitles(ws: string) {
  const feed = useApi<{ goals: Goal[] }>(`/api/v2/workspaces/${ws}/goals`);
  return new Map((feed.data?.goals ?? []).map((g) => [g.id, g.title]));
}

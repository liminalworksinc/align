import type { Need, NeedsInput } from "./needs";

const PRIORITY_LIMIT = 3;

/** useApi retains the last successful response after a failed refresh. It is no longer
 * evidence of what the current reader can see or decide. */
export function readableData<T>(read: { data: T | null; error: string | null }): T | null {
  return read.error === null ? read.data : null;
}

type InboxFeeds = Pick<NeedsInput, "crs" | "asks" | "alignments" | "apps" | "outcomes" | "budgets" | "requests">;

/** A successful empty feed still counts. Failed per-goal reads also return
 * an empty array, so distinguish those from a workspace with no active goals. */
export function hasReadableSource(input: InboxFeeds, failedGoals: number): boolean {
  const { crs, asks, alignments, apps, outcomes, budgets, requests } = input;
  if ([crs, asks, alignments, apps, outcomes, budgets].some(Array.isArray)) return true;
  return Array.isArray(requests) && (requests.length > 0 || failedGoals === 0);
}

const day = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const instant = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  timeZone: "UTC", timeZoneName: "short",
});

export function sourceTime(since: Need["since"]): string | null {
  if (!since) return null;
  const date = new Date(since.at);
  if (!Number.isFinite(date.getTime())) return null;
  return (since.field === "due_on" ? day : instant).format(date);
}

// Compare only when a key repeats. JSON object order is immaterial, but the
// order of revisions and the source's actual fields must agree.
function snapshot(row: Need): string {
  return JSON.stringify(row, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  });
}

/** Resolve repeated keys before filtering by phase, so a closed copy cannot
 * silently compete with an actionable one. Keys are scoped to this Home read. */
export function reconcileNeeds(rows: readonly Need[]) {
  const byKey = new Map<string, Need>();
  const conflicts = new Set<string>();
  for (const row of rows) {
    const previous = byKey.get(row.key);
    if (!previous) byKey.set(row.key, row);
    else if (snapshot(previous) !== snapshot(row)) conflicts.add(row.key);
  }

  return {
    rows: [...byKey.values()].filter((row) => !conflicts.has(row.key)),
    conflicts: conflicts.size,
  };
}

/** Preserve Home's role-dependent ordering and capability decisions. */
export function decisionBrief(rows: readonly Need[], handled?: ReadonlySet<string>) {
  const priorities: Need[] = [];
  const due: Need[] = [];
  const held: Need[] = [];
  let remaining = 0;
  let waiting = 0;
  for (const row of rows) {
    if (row.phase === "done" || handled?.has(row.key)) continue;
    if (row.tone === "held") held.push(row);
    else if (row.phase === "waiting_on_others") waiting++;
    else if (row.kind === "outcome") due.push(row);
    else if (priorities.length < PRIORITY_LIMIT) priorities.push(row);
    else remaining++;
  }
  return { priorities, due, held, remaining, waiting };
}

/** A review URL has one goal and one change request. Ignore unrelated parameters. */
export function parseReview(value: string | null) {
  const [goal, id, extra] = (value ?? "").split(".");
  return goal && id && extra === undefined ? { goal, id } : null;
}

/** A due outcome and its underlying change request share the review URL. */
export function reviewRowKey(id: string, keys: readonly string[] | null) {
  const change = `cr:${id}`;
  const outcome = `outcome:${id}`;
  return keys?.includes(outcome) && !keys.includes(change) ? outcome : change;
}

/** After closing the drawer prefer its exact link. If it disappeared, follow
 * the previous ordering to the next surviving review, then the preceding one.
 * A filtered list may have no overlap, in which case focus the inbox heading. */
export function reviewReturnTarget<T extends { search: string }>(
  links: readonly T[],
  review: { goal: string; id: string },
  snapshotKeys: readonly string[] | null,
): T | undefined {
  const visible = new Map<string, T>();
  for (const link of links) {
    const target = parseReview(new URLSearchParams(link.search).get("review"));
    if (!target) continue;
    if (target.goal === review.goal && target.id === review.id) return link;
    if (!visible.has(target.id)) visible.set(target.id, link);
  }
  if (!snapshotKeys) return;
  const at = snapshotKeys.indexOf(reviewRowKey(review.id, snapshotKeys));
  if (at < 0) return;
  for (const key of [...snapshotKeys.slice(at + 1), ...snapshotKeys.slice(0, at).reverse()]) {
    if (!key.startsWith("cr:") && !key.startsWith("outcome:")) continue;
    const id = key.slice(key.indexOf(":") + 1);
    if (id === review.id) continue;
    const next = visible.get(id);
    if (next) return next;
  }
}

/** The inbox stays mounted but hidden while an empty workspace shows first steps. */
export function restoreReviewFocus(
  page: Document,
  review: { goal: string; id: string },
  snapshotKeys: readonly string[] | null,
) {
  const links = [...page.querySelectorAll<HTMLAnchorElement>("[data-needs] ol > li a[href]")];
  const target = reviewReturnTarget(links.filter((a) => a.getClientRects().length), review, snapshotKeys);
  const heading = page.getElementById("decision-inbox-title");
  const fallback = heading?.getClientRects().length ? heading : page.querySelector<HTMLElement>("h1[data-home-count]");
  (target ?? fallback)?.focus();
}

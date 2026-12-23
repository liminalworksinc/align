import assert from "node:assert/strict";
import test from "node:test";
import { decisionBrief, hasReadableSource, parseReview, readableData, reconcileNeeds, reviewReturnTarget, reviewRowKey, sourceTime } from "../app/app/_ui/home/decision-brief.mts";
import { onItsWay, planSentence, yourAgents } from "../lib/v2/plan-words.mts";

function request(key, changes = {}) {
  return {
    key, kind: "decide", phase: "needs_you", word: "Decision", tone: "pending",
    goal: { id: "goal", title: "Same title" }, cause: "Proposed a revision", quote: null,
    review: "?review=goal." + key, action: { label: "Review", opens: "review" },
    since: { field: "created_at", at: "2026-12-15T11:00:00-08:00" },
    evidence: { receipt: 0, self_reported: 0, agent_reported: 0, not_observed: 0 },
    who: null, ...changes,
  };
}
const keys = (rows) => rows.map((n) => n.key);

test("respects supplied rank, preserves same-title records and counts overflow", () => {
  const rows = Object.freeze(["b", "d", "a", "c"].map((id) => request(id)));
  const brief = decisionBrief(rows);
  assert.deepEqual(keys(brief.priorities), ["b", "d", "a"]);
  assert.equal(brief.remaining, 1);
  assert.equal(brief.priorities[1].review, "?review=goal.d");
  assert.deepEqual(keys(rows), ["b", "d", "a", "c"]);
});

test("due outcomes and held launches stay visible outside the three priorities", () => {
  const ordinary = ["a", "b", "c"].map((id) => request(id));
  const result = decisionBrief([
    request("hold", { kind: "launch", tone: "held" }), ...ordinary,
    request("due", { kind: "outcome" }),
    request("loop", { kind: "launch", tone: "held", phase: "waiting_on_others", action: null }),
  ]);
  assert.deepEqual(result.priorities, ordinary);
  assert.deepEqual(keys(result.due), ["due"]);
  assert.deepEqual(keys(result.held), ["hold", "loop"]);
  assert.equal(result.remaining, 0);
});

test("routine, closed and already handled rows never reappear as priorities", () => {
  const result = decisionBrief([
    request("past", { phase: "done", tone: "held" }),
    request("other", { phase: "waiting_on_others", action: null }),
    request("decided"),
  ], new Set(["decided"]));
  assert.deepEqual(result.priorities, []);
  assert.deepEqual(result.held, []);
  assert.equal(result.waiting, 1);
});

test("same key in different states is withheld even if the closed row comes first", () => {
  const open = request("a");
  const closed = request("a", { phase: "done" });
  for (const rows of [[open, closed], [closed, open]]) {
    const result = reconcileNeeds(rows);
    assert.equal(result.conflicts, 1);
    assert.deepEqual(result.rows, []);
  }
});

test("a repeated identical observation is counted once", () => {
  const row = request("a");
  const reordered = Object.fromEntries(Object.entries(row).reverse());
  assert.deepEqual(reconcileNeeds([row, reordered, structuredClone(row)]), { rows: [row], conflicts: 0 });
});

test("a failed refresh cannot reuse a previously readable response", () => {
  const data = [request("a")];
  assert.equal(readableData({ data, error: "denied" }), null);
  assert.equal(readableData({ data, error: null }), data);
  assert.equal(readableData({ data: null, error: null }), null);
});

test("date-only deadlines do not shift time zone and bad dates stay unknown", () => {
  assert.equal(sourceTime({ field: "due_on", at: "2026-12-15" }), "Dec 15, 2026");
  assert.match(sourceTime(request("a").since), /Dec 15, 2026.*7:00 PM UTC/);
  assert.equal(sourceTime(null), null);
  assert.equal(sourceTime({ field: "updated_at", at: "invalid" }), null);
});

test("rendered brief uses real Home decisions, separates held launches and never acts", async () => {
  const { buildNeeds, render } = await componentHarness();
  const me = { id: "person", name: "Reader" };
  const other = { id: "lead", name: "Lead" };
  const at = "2026-12-15T09:00:00Z";
  const pending = {
    id: "cr1", goal: { id: "g1", title: "Update handbook", version: 1 }, reason: "New language",
    state: "pending", requester: other, approvers: [me], launchers: [me], behind: false,
    revision: 1, base_version: 1, revisions: [{ revision: 1, created_at: at, evidence: [] }],
    diff: { before: {}, after: { title: "First steps" } }, can: { approve: true }, created_at: at,
  };
  const held = { ...pending, id: "cr2", state: "approved", launch: "not_yet", approved_by: other,
    approved_without_evidence: true, can: { launch: true }, launch_decided_at: at };
  const { rows } = buildNeeds({
    ws: "ws1", me: me.id, crs: [held, pending], asks: [], alignments: [], requests: [],
    apps: [], budgets: [], sends: [], outcomes: [{ goal: pending.goal, measure_text: "Reader count",
      expected: "20", change_request_id: "cr3", due_on: "2026-12-15", days_due: 0 }],
  });
  const html = render(rows);
  for (const id of ["cr1", "cr2", "cr3"]) assert.match(html, new RegExp('href="\\?review=g1\\.' + id + '"'));
  assert.match(html, /No evidence attached/);
  assert.match(html, /Approved without evidence/);
  assert.match(html, /Put off/);
  assert.match(html, /Due <time dateTime="2026-12-15">Dec 15, 2026/i);
  assert.match(html, /Revision 1/);
  assert.match(html, /Lead/);
  assert.doesNotMatch(html, /<button|<form|Launch v2/);
});

test("a proposal that came back says why: a suggested change, a condition to confirm, or a goal that moved on", async () => {
  const { buildNeeds } = await componentHarness();
  const me = { id: "person", name: "Reader" };
  const lead = { id: "lead", name: "Lead" };
  const at = "2026-12-15T09:00:00Z";
  const mine = (id, changes) => ({
    id, goal: { id: `goal-${id}`, title: "Update handbook", version: 3 }, reason: "New language", state: "pending", requester: me,
    approvers: [lead], launchers: [lead], behind: false, revision: 2, base_version: 3, condition: null, waiting_on_me: false,
    revisions: [{ revision: 2, created_at: at, evidence: [] }], diff: { before: {}, after: { title: "First steps" } }, can: {}, created_at: at, updated_at: at, ...changes,
  });
  const { rows } = buildNeeds({
    ws: "ws1", me: me.id, asks: [], alignments: [], apps: [], budgets: [], outcomes: [],
    crs: [
      mine("counter", { state: "countered", can: { accept_counter: true } }),
      mine("condition", { can: { acknowledge: true }, condition: { revision: 2, text: "Legal signs off", acknowledged_by: null, acknowledged_at: null } }),
      mine("behind", { behind: true, base_version: 2, can: { rebase: true } }),
    ],
  });
  const row = (id) => rows.find((n) => n.key === `cr:${id}`);
  assert.deepEqual([row("counter").cause, row("counter").action.label], ["An approver suggested a change", "See the change"]);
  assert.deepEqual([row("condition").cause, row("condition").action.label], ["It has a condition nobody has confirmed yet: “Legal signs off”", "See the condition"]);
  assert.deepEqual([row("behind").cause, row("behind").action.label], ["The goal moved on to v3", "Update to v3"]);
  assert.ok(rows.every((n) => n.phase === "needs_you" && n.word === "Your proposal came back"));
});

test("an app that was not sent several launched versions is one row, dated from the oldest", async () => {
  const { buildNeeds } = await componentHarness();
  const me = { id: "person", name: "Reader" };
  const unsent = (n, app = "a1") => ({ app: { id: app, name: app === "a1" ? "Notes" : "Drafts" }, connected_by: me, goal: { id: `g${n}`, title: `Goal ${n}` }, version: n + 1, current_version: n + 1, launched_at: `2026-12-0${9 - n}T09:00:00Z` });
  const input = { ws: "ws1", me: me.id, crs: [], asks: [], alignments: [], apps: [], budgets: [], outcomes: [] };
  const { rows } = buildNeeds({ ...input, unsent: [unsent(1), unsent(2), unsent(3), unsent(4), unsent(5, "a2")] });
  assert.deepEqual(rows.map((n) => [n.goal?.title ?? null, n.cause, n.who, n.since.at]), [
    ["Goal 5", "Align has not sent v6 to the app Drafts.", null, "2026-12-04T09:00:00Z"],
    [null, "Align has not sent 4 launched versions to the app Notes", "v2 of “Goal 1”, v3 of “Goal 2” and 2 more", "2026-12-05T09:00:00Z"],
  ]);
});

test("unknown coverage, empty and conflicting results have distinct messages", async () => {
  const { render } = await componentHarness();
  assert.match(render([]), /No decisions/);
  const partial = render([], { partial: true });
  assert.match(partial, /Some decisions may be missing/);
  assert.doesNotMatch(partial, /No decisions/);
  const conflict = render([request("a"), request("a", { phase: "done" })]);
  assert.match(conflict, /conflicting records/);
  assert.doesNotMatch(conflict, /No decisions|href=/);
});

test("a held change stays visible for a non-launcher without offering an action", async () => {
  const { render } = await componentHarness();
  const html = render([request("a", {
    kind: "launch", phase: "waiting_on_others", tone: "held", action: null,
    who: "A lead can launch it", since: null,
  })]);
  assert.match(html, /A lead can launch it/);
  assert.match(html, /Time not recorded/);
  assert.doesNotMatch(html, /Waiting on you|<button/);
});

async function componentHarness() {
  const { createJiti } = await import("jiti");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const load = createJiti(import.meta.url, {
    jsx: { runtime: "automatic" }, fsCache: false, alias: { "@/": new URL("../", import.meta.url).pathname },
  });
  const { DecisionInbox, ConflictNotice } = await load.import("../app/app/_ui/home/decision-inbox.tsx");
  const { buildNeeds } = await load.import("../app/app/_ui/home/needs.ts");
  return {
    buildNeeds,
    render: (input, props = {}) => {
      const { rows, conflicts } = reconcileNeeds(input);
      const warning = conflicts ? renderToStaticMarkup(createElement(ConflictNotice, { count: conflicts })) : "";
      return warning + renderToStaticMarkup(createElement(DecisionInbox, {
        ws: "ws1", rows, values: new Map(), partial: conflicts > 0, orderFallback: false, ...props,
      }));
    },
  };
}


test("the same underlying request can have a distinct due outcome", () => {
  const pending = request("cr:x");
  const due = request("outcome:x", { kind: "outcome", review: pending.review });
  const result = reconcileNeeds([pending, due]);
  assert.equal(result.conflicts, 0);
  assert.deepEqual(decisionBrief(result.rows).due, [due]);
  assert.deepEqual(decisionBrief(result.rows).priorities, [pending]);
});

test("brief keeps budget, agent and app destinations scoped to their source", async () => {
  const { render } = await componentHarness();
  const html = render([
    request("budget:1", { kind: "budget_request", review: null, href: "/app/w/ws1/spend?request=b1" }),
    request("req:2", { kind: "agent_declined", review: null }),
    request("app:3", { kind: "app_behind", review: null }),
    request("additional"),
  ]);
  assert.ok(html.includes('href="/app/w/ws1/spend?request=b1"'));
  assert.ok(html.includes('href="/app/w/ws1/goals/goal#agents-on-goal"'));
  assert.ok(html.includes('href="/app/w/ws1/apps"'));
  assert.match(html, /1 more for you in the full list/);
  assert.doesNotMatch(html, /review=goal.additional/);
});

test("return focus uses the exact decoded goal and review, even after reordering", () => {
  const links = ["?review=g.123", "?review=x.12", "?choice=yes&review=g%2E12"].map(search => ({ search }));
  const review = { goal: "g", id: "12" };
  assert.equal(reviewReturnTarget(links, review, ["cr:12", "cr:123"]), links[2]);
  assert.equal(reviewReturnTarget(links.toReversed(), review, null), links[2]);
});

test("return focus follows surviving review keys, skipping non-review rows", () => {
  const snapshot = ["cr:a", "ask:1", "cr:b", "cr:c", "cr:d"];
  const review = { goal: "g", id: "b" };
  const [a, c, d] = ["a", "c", "d"].map(id => ({ search: "?review=g." + id }));
  assert.equal(reviewReturnTarget([d, a, c], review, snapshot), c);
  assert.equal(reviewReturnTarget([a], review, snapshot), a);
  assert.equal(reviewReturnTarget([], review, snapshot), undefined);
  assert.equal(reviewReturnTarget([d], review, null), undefined);
});

test("an outcome uses its original place when the report removes its row", () => {
  const snapshot = ["cr:a", "outcome:b", "outcome:c"];
  const next = { search: "?review=g.c" };
  assert.equal(reviewRowKey("b", snapshot), "outcome:b");
  assert.equal(reviewRowKey("a", snapshot), "cr:a");
  assert.equal(reviewReturnTarget([{ search: "?review=g.a" }, next], { goal: "g", id: "b" }, snapshot), next);
});

test("a malformed route cannot steal focus from the next surviving review", () => {
  const malformed = { search: "?review=g.c.extra" };
  const next = { search: "?review=g.d" };
  assert.equal(reviewReturnTarget(
    [malformed, next], { goal: "g", id: "b" }, ["cr:b", "cr:c", "cr:d"],
  ), next);
});

test("drawer selection and return focus share a single route format", () => {
  for (const invalid of [null, "", "g", ".id", "g.", "g.id.", "g.id.extra"]) {
    assert.equal(parseReview(invalid), null);
  }
  assert.deepEqual(parseReview("a.b"), { goal: "a", id: "b" });
});

test("one feed that could be read is enough to show the list, even an empty one", () => {
  const failed = { crs: null, asks: null, alignments: null, apps: null, outcomes: null, budgets: null };
  assert.equal(hasReadableSource(failed), false);
  for (const key of Object.keys(failed)) {
    assert.equal(hasReadableSource({ ...failed, [key]: [] }), true, key);
  }
});

test("which version the sessions on a goal have: one, all, some still on older ones, and one with none recorded", () => {
  assert.equal(planSentence({ version: 5, have: 1, older: [] }), "It has version 5");
  assert.equal(planSentence({ version: 5, have: 3, older: [] }), "All 3 have version 5");
  assert.equal(planSentence({ version: 5, have: 2, older: [{ version: 4, sessions: 1 }] }), "2 have version 5 · 1 still has version 4 and gets version 5 at its next prompt or tool call");
  assert.equal(planSentence({ version: 5, have: 0, older: [{ version: 4, sessions: 2 }] }), "2 still have version 4 and get version 5 at their next prompt or tool call");
  assert.equal(
    planSentence({ version: 5, have: 1, older: [{ version: 4, sessions: 2 }, { version: 3, sessions: 1 }, { version: null, sessions: 1 }] }),
    "1 has version 5 · 4 still have an older one (2 version 4, 1 version 3, 1 none yet) and get version 5 at their next prompt or tool call",
  );
  assert.equal(planSentence({ version: 5, have: 1, older: [{ version: null, sessions: 1 }] }), "1 has version 5 · 1 has none yet and gets version 5 at its next prompt or tool call");
  // one session: nothing once its agent has the version, and no promise about a computer Align has not heard back from
  assert.equal(onItsWay("in_context", 5), null);
  assert.equal(onItsWay("received", 5), "Version 5 is on its computer; the agent gets it at its next prompt or tool call.");
  assert.equal(onItsWay("received", 5, true), "Version 5 is on its computer; if the agent works again, it gets it then.");
  assert.equal(onItsWay("sent", 5), "Version 5 is sent; its computer has not confirmed it yet.");
  assert.deepEqual([yourAgents(1, 1), yourAgents(2, 2), yourAgents(1, 2)], ["your agent", "your 2 agents", "1 of your 2 agents"]);
});

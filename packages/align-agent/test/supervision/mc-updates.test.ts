// Mission updates, engine half (engine/updates.ts, engine/gh-comment.ts, platform/exec.ts input; PLAN PR 6 tasks 2
// and 3). Facts are read from a temporary ledger seeded with raw rows; the sticky comment runs against fakeExec only, so
// no gh program starts and nothing reaches GitHub; the one real child is Node itself, with an env from mcChildEnv. Every
// repo, mission, person, address, comment, term and payload in this file is SYNTHETIC (example.test addresses,
// /synthetic/... folders, the synthetic-org/relay repository, planted secrets assembled by v3-corpus/planted.ts).
import "./mc-support/no-network.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { tmpDb } from "./helpers.ts";
import { fakeExec, MC_T0, seedEscalation, seedEvent, seedMission, seedPendingSend, seedSession, seedSpan, type ExecCall } from "./mc-support/fixtures.ts";
import { plantedCorpus } from "./v3-corpus/planted.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { DAY, MIN } from "../../src/supervision/time.ts";
import { finalCheck, humanVoice, type HygieneOptions, type UpdateAudience } from "../../src/supervision/engine/human-voice.ts";
import {
  actionKey, gatherUpdateFacts, missionRefFor, nextSteps, noMention, openDecisions, PR_RECEIPT_FOOTER, PR_RECEIPT_MARKER, renderCofounder, renderJira, renderPrReceipt,
  renderTeam, type MissionRef, type UpdateFacts,
} from "../../src/supervision/engine/updates.ts";
import { COMMENT_BODY_MAX, GH_FORBIDDEN_NOTE, jsonValues, upsertStickyComment } from "../../src/supervision/engine/gh-comment.ts";
import { GH_NOTES, GH_OTHER_HOST_NOTE } from "../../src/supervision/platform/gh.ts";
import { realExec, type ExecFileFn, type ExecOpts } from "../../src/supervision/platform/exec.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tmpDir } from "./helpers.ts";
import { fakeApprovalPort, fakeVerifier, fakeWorktreeRepo } from "./mc-support/fixtures.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { needsKeyText, relaxWhat, windowsOverrideText } from "../../src/supervision/engine/confirm.ts";
import { AUDIT_RECEIPT_FOOTER, AUDIT_RECEIPT_MARKER, repoSessionIds } from "../../src/supervision/engine/audit.ts";
import { repoMissionKey } from "../../src/supervision/engine/missions.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";
import { clearCommonDirCache } from "../../src/supervision/workstream.ts";
import { HOUR } from "../../src/supervision/time.ts";
import {
  archiveJira, cleanForPeople, cleanJiraReview, finalCheckText, githubRepoOf, postPrReceipt, UPDATE_ARCHIVE_DIR, UPDATE_USAGE, updateCommand, type UpdateCliDeps,
} from "../../src/supervision/update-cli.ts";
import { McStop } from "../../src/supervision/mc-person.ts";
import { AUDIT_NOT_IN_REPO, AUDIT_RECEIPT_NEEDS_LEDGER, auditCommand, type AuditCliDeps } from "../../src/supervision/audit-cli.ts";

const NOW = MC_T0 + 60 * MIN;
const WINDOW = { label: "7d", from: NOW - 7 * DAY, to: NOW };
const REPO = "/synthetic/relay-refactor";
const WS = "relay-refactor@main";
const SID = "ses_updates_1";
const planted = plantedCorpus().find((c) => c.id.startsWith("anthropic-"))!;

const hygiene = (audience: UpdateAudience, home: string | null): HygieneOptions => ({ audience, home, platform: "darwin", stripTerms: [], blocked: null, redactBlocked: false });

function spend(db: Db, key: string, over: { ts: number; cost: number | null; basis: "metered" | "estimated" | "unpriced"; model?: string }): void {
  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, workstream_id, repo_root, provider, model, query_source, cost_micros, pricing_basis, unpriced_reason)
              VALUES (?, ?, ?, 'claude-code', ?, ?, 'anthropic', ?, 'main', ?, ?, ?)`)
    .run(key, over.ts, SID, WS, REPO, over.model ?? "claude-sonnet-4-5", over.cost, over.basis, over.basis === "unpriced" ? "unknown_model" : null);
}

/** The seeded mission of PLAN pr6.md 8.1: 2 code edits, npm test ok after the last edit, 1 commit, 1 sent email, 1 held send, 1 open question, priced and unpriced spend. */
function seeded(over: { assistant?: { ts: number; text: string }[]; goal?: string; pr?: number | null } = {}): { db: Db; home: string; m: MissionRef } {
  const { db, home } = tmpDb();
  const row = seedMission(db, { title: "relay-refactor", repo_root: REPO, git_branch: "main", verify_cmd: "npm test", pr_number: over.pr ?? null });
  const mission_id = String(row.mission_id);
  seedSession(db, {
    session_id: SID, mission_id, workstream_id: WS, repo_root: REPO, last_active_at: MC_T0 + 30 * MIN,
    session_goal: over.goal ?? "Bound the relay retries (synthetic goal)",
    recent_assistant_json: JSON.stringify(over.assistant ?? [{ ts: MC_T0 + 8 * MIN, text: "Retries are bounded now (synthetic summary)." }]),
  });
  const edit = { session_id: SID, workstream_id: WS, kind: "file_edit", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 };
  seedEvent(db, { ...edit, ts: MC_T0 + 1 * MIN, target: `${REPO}/src/a.ts` });
  seedEvent(db, { ...edit, ts: MC_T0 + 2 * MIN, target: `${REPO}/src/b.ts` });
  seedEvent(db, { ...edit, ts: MC_T0 + 3 * MIN, target: "/synthetic/elsewhere/outside.ts" });
  seedEvent(db, { session_id: SID, workstream_id: WS, ts: MC_T0 + 5 * MIN, target: "npm test", span_id: "sp_updates_check" });
  seedSpan(db, {
    span_id: "sp_updates_check", session_id: SID, workstream_id: WS, ended_at: MC_T0 + 5 * MIN, commands_run: 3, commands_failed: 1,
    outcome_tail: "> relay@0.0.0 test\n\nok 12 tests passed in /Users/otheruser/relay (synthetic)\n",
  });
  seedSpan(db, {
    session_id: SID, workstream_id: WS, ended_at: MC_T0 + 4 * MIN, commands_run: 1,
    git_milestones_json: JSON.stringify([{ sha: "abc1234def5678abc1234def5678abc1234def56", subject: "Add retry budget \u2014 bounded", stat: null, branch: "main", at: MC_T0 + 4 * MIN }]),
  });
  seedPendingSend(db, {
    mission_id, session_id: SID, ts: MC_T0 + 2 * MIN, status: "sent", blocked_reason: null, approval_expires_at: null,
    subject_or_summary: "Relay notes (synthetic)", receipt_url: "https://mail.example.test/sent/1",
  });
  seedPendingSend(db, { mission_id, session_id: SID, ts: MC_T0 + 6 * MIN });
  seedEscalation(db, { session_id: SID, workstream_id: WS, created_at: MC_T0 + 7 * MIN });
  spend(db, "rk_1", { ts: MC_T0 + 1 * MIN, cost: 1_000_000, basis: "estimated" });
  spend(db, "rk_2", { ts: MC_T0 + 2 * MIN, cost: 250_000, basis: "estimated" });
  spend(db, "rk_3", { ts: MC_T0 + 3 * MIN, cost: null, basis: "unpriced" });
  const m = missionRefFor(db, mission_id);
  assert.ok(m);
  return { db, home, m };
}

const facts = (db: Db, m: MissionRef, home: string): UpdateFacts => gatherUpdateFacts(db, m, { now: NOW, window: WINDOW, home, platform: "darwin" });
const clean = (text: string, audience: UpdateAudience, home: string): string => {
  const out = humanVoice(text, hygiene(audience, home));
  assert.deepEqual(finalCheck(out.text, hygiene(audience, home)), [], `${audience} passes finalCheck`);
  return out.text;
};
const NO_IDS = [/workstream/i, /exec_spans/, /\bms_/, /\bea_/, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, /\b[0-9a-f]{40}\b/i];
const NO_PATHS = [/\/Users\//, /\/home\//, /C:\\Users/i];

test("facts: verification, checks, commits, files inside the repository, spend, sends, holds and the question", () => {
  const { db, home, m } = seeded();
  const f = facts(db, m, home);
  assert.equal(f.verification.state, "check_passed");
  assert.equal(f.verification.check, "npm test");
  assert.deepEqual(f.checks.map((c) => [c.label, c.status, c.afterLastEdit]), [["npm test", "passed", true]]);
  assert.deepEqual(f.commits.map((c) => [c.sha7, c.subject]), [["abc1234", "Add retry budget, bounded"]]);
  assert.deepEqual(f.files.map((x) => x.path), ["src/b.ts", "src/a.ts"]);
  assert.equal(f.files_total, 2, "the file outside the repository is left out");
  assert.deepEqual(f.spend, { priced_micros: 1_250_000, unpriced_requests: 1, basis: "estimated" });
  // displayModel("claude-sonnet-4-5") is the id itself; a cleaning bug would give "unnamed model".
  assert.deepEqual(f.models, [{ harness: "Claude Code", model: "claude-sonnet-4-5", requests: 3 }]);
  assert.equal(f.external.sent.length, 1);
  assert.equal(f.external.sent[0].target, "p***@example.test");
  assert.equal(f.external.sent[0].url, "https://mail.example.test/sent/1");
  assert.equal(f.external.pending.length, 1);
  assert.deepEqual(f.unresolved.map((u) => u.kind), ["pending_approval", "question"]);
  assert.equal(f.mission.verify_label, "npm test");
  assert.equal(f.mission.repo_label, "relay-refactor");
  assert.deepEqual(f.agentReported.map((a) => [a.harness, a.kind]), [["Claude Code", "goal"], ["Claude Code", "summary"]]);
  // narrativeFacts gives the tally; latestOutcome gives the deciding check's own output, last line, cleaned.
  assert.equal(f.verification.tally, "4 commands run, 1 failed");
  assert.equal(f.check_evidence, "ok 12 tests passed in <local path> (synthetic)");
  const { json } = renderJira(f, NOW);
  assert.equal(json.source_verified.find((s) => s.kind === "verification")?.evidence, f.check_evidence);
  assert.equal(json.source_verified.find((s) => s.kind === "activity")?.text, "4 commands run, 1 failed");
  // The model name people read, in the receipt and the review.
  assert.equal(json.source_verified.find((s) => s.kind === "models")?.text, "Claude Code: claude-sonnet-4-5, 3 requests");
  const receiptText = renderPrReceipt(f, NOW);
  assert.ok(receiptText.includes("**Models**\n- Claude Code: claude-sonnet-4-5, 3 requests\n"), receiptText);
  assert.doesNotMatch(receiptText, /unnamed model/);
});

test("facts: edits made in the mission's lane worktrees count, relative to the lane; a lane collision names the file; folders that are no lane of the mission stay out", () => {
  const { db, home, m } = seeded();
  const laneA = `${REPO}.worktrees/lane-a`;
  const laneB = `${REPO}.worktrees/lane-b`;
  // lane-a has a lanes row (engine/lanes.ts createLane writes one); lane-b is known only from its session's folder.
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, created_at, updated_at)
              VALUES ('ln_lane-a', ?, ?, ?, 'lane/lane-a', 'main', 41000, 41009, ?, ?)`).run(m.id, REPO, laneA, MC_T0, MC_T0);
  seedSession(db, { session_id: "ses_lane_a", mission_id: m.id, workstream_id: "lane-a@lane/lane-a", repo_root: laneA, cwd: laneA, git_branch: "lane/lane-a", last_active_at: MC_T0 + 30 * MIN });
  seedSession(db, { session_id: "ses_lane_b", mission_id: m.id, workstream_id: "lane-b@lane/lane-b", repo_root: laneB, cwd: laneB, git_branch: "lane/lane-b", last_active_at: MC_T0 + 30 * MIN });
  const edit = { kind: "file_edit", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 };
  seedEvent(db, { ...edit, session_id: "ses_lane_a", workstream_id: "lane-a@lane/lane-a", repo_root: laneA, ts: MC_T0 + 10 * MIN, target: `${laneA}/src/c.ts` });
  seedEvent(db, { ...edit, session_id: "ses_lane_a", workstream_id: "lane-a@lane/lane-a", repo_root: laneA, ts: MC_T0 + 11 * MIN, target: `${laneA}/src/a.ts` });
  seedEvent(db, { ...edit, session_id: "ses_lane_b", workstream_id: "lane-b@lane/lane-b", repo_root: laneB, ts: MC_T0 + 12 * MIN, target: `${laneB}/docs/d.md` });
  // A managed lane folder this mission has no lane or session in, and another repository's lane folder: left out.
  seedEvent(db, { ...edit, session_id: "ses_lane_a", workstream_id: "lane-a@lane/lane-a", repo_root: laneA, ts: MC_T0 + 13 * MIN, target: `${REPO}.worktrees/lane-z/src/z.ts` });
  seedEvent(db, { ...edit, session_id: "ses_lane_a", workstream_id: "lane-a@lane/lane-a", repo_root: laneA, ts: MC_T0 + 14 * MIN, target: "/synthetic/other.worktrees/lane-a/src/o.ts" });
  db.prepare("INSERT INTO collisions (repo_root, target, session_a, session_b, workstream_id, first_ts, last_ts) VALUES (?, ?, 'ses_lane_a', 'ses_lane_b', NULL, ?, ?)")
    .run(laneA, `${laneA}/src/shared/c.ts`, MC_T0 + 10 * MIN, MC_T0 + 12 * MIN);
  const f = facts(db, m, home);
  assert.deepEqual(f.files.map((x) => [x.path, x.edits]), [["docs/d.md", 1], ["src/a.ts", 2], ["src/c.ts", 1], ["src/b.ts", 1]]);
  assert.equal(f.files_total, 4);
  assert.ok(f.unresolved.some((u) => u.kind === "collision" && u.text === "src/shared/c.ts was edited by 2 sessions at the same time"), JSON.stringify(f.unresolved));
  const receipt = renderPrReceipt(f, NOW);
  assert.ok(receipt.includes("**Files touched (4)**"), receipt);
  assert.ok(!receipt.includes("z.ts") && !receipt.includes("o.ts"));
});

test("facts: a hold made before the window and approved or denied inside it is resolved and signed off; one decided before the window is not", () => {
  const { db, home, m } = seeded();
  const hold = { mission_id: m.id, session_id: SID, approval_proof_id: "hc_0123456789abcdef", approval_method: "touch_id" };
  seedPendingSend(db, { ...hold, ts: WINDOW.from - 2 * HOUR, status: "sent", approved_by: "human_cli", approved_at: WINDOW.from + HOUR, updated_at: WINDOW.from + HOUR, recipient_or_target: "early@example.test", receipt_url: null });
  seedPendingSend(db, { mission_id: m.id, session_id: SID, ts: WINDOW.from - 3 * HOUR, status: "denied", updated_at: WINDOW.from + 2 * HOUR, recipient_or_target: "denied@example.test" });
  seedPendingSend(db, { ...hold, ts: WINDOW.from - 5 * HOUR, status: "sent", approved_by: "human_cli", approved_at: WINDOW.from - HOUR, updated_at: WINDOW.from - HOUR, recipient_or_target: "older@example.test", receipt_url: null });
  const f = facts(db, m, home);
  assert.deepEqual(f.resolved.filter((r) => r.startsWith("The held")), [
    "The held email to e***@example.test was approved",
    "The held email to d***@example.test was denied",
  ]);
  assert.deepEqual(f.signoffs.map((s) => [s.what, s.method]), [["Approved the held email to e***@example.test", "Touch ID"]]);
  assert.ok(!JSON.stringify(f).includes("o***@example.test"), "decided before the window: not in this update");
});

test("cofounder: one paragraph, Next with exactly two steps (the held send first), open decisions, compute, no jargon", () => {
  const { db, home, m } = seeded();
  const out = clean(renderCofounder(facts(db, m, home), NOW), "cofounder", home);
  const blocks = out.trimEnd().split("\n\n");
  assert.equal(blocks.length, 3, out);
  assert.ok(!blocks[0].includes("\n"), "the progress is one paragraph");
  assert.match(blocks[1], /^Next: 1\) Decide on the held email \(Weekly status \(synthetic\)\)\. 2\) Open a pull request for main\.$/);
  assert.equal((blocks[1].match(/\d\) /g) ?? []).length, 2);
  assert.match(blocks[2], /^Open decisions: 1\) The held email to p\*\*\*@example\.test .*waiting for approval\. 2\) Claude Code asked a question/);
  assert.ok(out.includes("Agent compute: about $1.25 (estimated), plus 1 request Align could not price."), out);
  assert.ok(out.includes("npm test passed after the latest change."));
  assert.ok(!/[\u2013\u2014]/.test(out));
  assert.ok(!/\p{Extended_Pictographic}/u.test(out));
  for (const re of [...NO_IDS, ...NO_PATHS]) assert.doesNotMatch(out, re);
});

test("team: the same facts without spend", () => {
  const { db, home, m } = seeded();
  const out = clean(renderTeam(facts(db, m, home), NOW), "team", home);
  assert.ok(!out.includes("$"), out);
  assert.ok(!out.includes("Agent compute"));
  assert.match(out, /Next: 1\) Decide on the held email/);
});

test("pr: marker first, check table, repository-relative files, short sha, footer; never the share-card marker", () => {
  const { db, home, m } = seeded();
  const raw = renderPrReceipt(facts(db, m, home), NOW);
  const out = clean(raw, "pr", home);
  const lines = out.trimEnd().split("\n");
  assert.equal(lines[0], PR_RECEIPT_MARKER);
  assert.ok(!out.includes("align-receipt:v1"));
  assert.ok(out.includes("| Check | Result | When (UTC) |"));
  assert.ok(out.includes("| npm test | passed | 2026-11-20 10:05 |"), out);
  assert.ok(out.includes("- src/a.ts (1 edit)"));
  assert.ok(!out.includes("outside.ts"));
  assert.ok(out.includes("abc1234"));
  assert.ok(out.includes("**External actions:** 1 sent, 0 drafted, 0 failed, 1 waiting for approval"));
  assert.ok(out.includes("<summary>Unresolved (2)</summary>"));
  assert.equal(lines[lines.length - 1], PR_RECEIPT_FOOTER);
  assert.equal(PR_RECEIPT_FOOTER, "Generated locally by Align from recorded tool results. No source code or prompts are included.");
  for (const re of NO_PATHS) assert.doesNotMatch(out, re);
  // The audit receipt reuses the renderer with its own marker.
  assert.equal(renderPrReceipt(facts(db, m, home), NOW, "<!-- align-audit:v1 -->").split("\n")[0], "<!-- align-audit:v1 -->");
});

test("pr: at most 15 files by name, then +N more", () => {
  const { db, home, m } = seeded();
  for (let i = 0; i < 18; i++) {
    seedEvent(db, { session_id: SID, workstream_id: WS, kind: "file_edit", status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0 + 10 * MIN + i, target: `${REPO}/src/many/f${String(i).padStart(2, "0")}.ts` });
  }
  const f = facts(db, m, home);
  assert.equal(f.files_total, 20);
  const out = renderPrReceipt(f, NOW);
  const listed = out.split("\n").filter((l) => /^- \S+\.ts \(\d+ edits?\)$/.test(l));
  assert.equal(listed.length, 15);
  assert.ok(out.includes("**Files touched (20)**"));
  assert.ok(out.includes("- +5 more"));
});

test("counts are the window's full counts, not the 20 each list shows: commits, sends by channel, and +N more in the receipt and the review", () => {
  const { db, home, m } = seeded();
  // 24 more commits (25 in all) and 24 more sent emails (25 in all), all inside the window.
  seedSpan(db, {
    session_id: SID, workstream_id: WS, ended_at: MC_T0 + 20 * MIN, commands_run: 1,
    git_milestones_json: JSON.stringify(Array.from({ length: 24 }, (_, i) => ({ sha: `${String(i).padStart(2, "0")}${"c".repeat(38)}`, subject: `Step ${i}`, stat: null, branch: "main", at: MC_T0 + 10 * MIN + i }))),
  });
  for (let i = 0; i < 24; i++) {
    seedPendingSend(db, { mission_id: m.id, session_id: SID, ts: MC_T0 + 10 * MIN + i, status: "sent", blocked_reason: null, approval_expires_at: null, receipt_url: `https://mail.example.test/sent/x${i}` });
  }
  const f = facts(db, m, home);
  assert.equal(f.commits.length, 20);
  assert.equal(f.commits_total, 25);
  assert.equal(f.external.sent.length, 20);
  assert.deepEqual(f.external_totals.sent, { email: 25 });
  assert.deepEqual(f.external_totals.pending, { email: 1 });
  const cof = renderCofounder(f, NOW);
  assert.match(cof, /made 25 commits/);
  assert.match(cof, /Sent 25 emails\./);
  const pr = renderPrReceipt(f, NOW);
  const commitsBlock = pr.slice(pr.indexOf("**Commits"), pr.indexOf("**Agent compute:**"));
  assert.equal(commitsBlock.split("\n").filter((l) => /^- [0-9a-f]{7} /.test(l)).length, 20);
  assert.ok(commitsBlock.includes("- +5 more\n"), commitsBlock);
  assert.ok(pr.includes("**External actions:** 25 sent, 0 drafted, 0 failed, 1 waiting for approval"), pr);
  const { json, markdown } = renderJira(f, NOW);
  assert.equal(json.source_verified.find((x) => x.kind === "commits_more")?.text, "+5 more commits");
  assert.equal(json.source_verified.find((x) => x.kind === "external_sent_more")?.text, "+5 more sent");
  assert.ok(markdown.includes("- +5 more commits\n"));
});

test("a send is dated by its result: held before the window and sent inside it, it is this window's send at the send time; one sent before the window is not", () => {
  const { db, home, m } = seeded();
  // recordActionResult keeps the hold's ts on the row its approved retry settles and moves updated_at to the result.
  const held = seedPendingSend(db, {
    mission_id: m.id, session_id: SID, ts: WINDOW.from - 20 * HOUR, updated_at: MC_T0 + 9 * MIN, status: "sent", blocked_reason: null,
    approval_expires_at: null, subject_or_summary: "Held then sent (synthetic)", receipt_url: "https://mail.example.test/sent/held",
  });
  seedPendingSend(db, {
    mission_id: m.id, session_id: SID, ts: WINDOW.from - 20 * HOUR, updated_at: WINDOW.from - HOUR, status: "sent", blocked_reason: null,
    approval_expires_at: null, subject_or_summary: "Sent before the window (synthetic)", receipt_url: "https://mail.example.test/sent/old",
  });
  const f = facts(db, m, home);
  assert.deepEqual(f.external.sent.map((x) => [x.summary, x.at]), [["Held then sent (synthetic)", MC_T0 + 9 * MIN], ["Relay notes (synthetic)", MC_T0 + 2 * MIN]]);
  assert.deepEqual(f.external_totals.sent, { email: 2 });
  assert.match(renderTeam(f, NOW), /Sent 2 emails\./);
  assert.equal(held.status, "sent");
});

test("pr: no @name in a commit subject, title or file name notifies anyone, and no owner/repo#n links the pull request elsewhere", () => {
  const { db, home, m } = seeded();
  const subjects = [
    "Fix **@octocat** crash", "thanks [@octocat]", "cc:@octocat", "\"@octocat\" review", "/@octocat", "(@octocat)", "@octocat first", "ask @org-name/team-x",
    "`x @octocat`", "`abc @octocat", "plain `@octocat` ok", "see other-org/other-repo#45", "mail user@example.test", "_@octocat wrapped",
  ];
  seedSpan(db, {
    session_id: SID, workstream_id: WS, ended_at: MC_T0 + 20 * MIN, commands_run: 1,
    git_milestones_json: JSON.stringify(subjects.map((subject, i) => ({ sha: `${String(i).padStart(2, "0")}${"d".repeat(38)}`, subject, stat: null, branch: "main", at: MC_T0 + 10 * MIN + i }))),
  });
  db.prepare("UPDATE missions SET title = ? WHERE mission_id = ?").run("relay *@octocat* refactor", m.id);
  const out = clean(renderPrReceipt(facts(db, missionRefFor(db, m.id)!, home), NOW), "pr", home);
  for (const want of ["Fix **`@octocat`** crash", "thanks [`@octocat`]", "cc:`@octocat`", "/`@octocat`", "ask `@org-name/team-x`", "see `other-org/other-repo#45`", "'x `@octocat`'", "_`@octocat` wrapped",
    // A masked address (u***@example.test) is a mention too: GitHub links @example after the `*`.
    "mail u***`@example`.test"]) {
    assert.ok(out.includes(want), `${want}\n${out}`);
  }
  assert.ok(out.includes("## Align receipt: relay *`@octocat`* refactor"), out);
  assert.deepEqual(liveMentions(out), []);
});

/**
 * What GitHub reads as a mention or a cross-repository reference outside inline code (backticks pair left to right; a
 * code span's end starts a new text node). An underscore counts as a boundary (it can close emphasis right before the
 * token), and a backtick after an odd run of backslashes is a literal backtick that opens no code span.
 */
function liveMentions(out: string): string[] {
  const live: string[] = [];
  for (const line of out.split("\n")) {
    if (/(?:^|[^\\])(?:\\\\)*\\`/.test(line)) live.push(`escaped backtick in: ${line}`);
    const plainText = line.split("`").filter((_, i) => i % 2 === 0).join(" ");
    for (const hit of plainText.matchAll(/(?:^|[^A-Za-z0-9])(@[A-Za-z0-9][A-Za-z0-9-]*|[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+#[0-9]+)/g)) live.push(`${hit[1]} in: ${line}`);
  }
  return live;
}

test("R2-41: a backslash before @name, emphasis closing right before it, and names written together all stay inert", () => {
  const { db, home, m } = seeded();
  const subjects = [
    "cc @first@octocat", "Fix \\@octocat crash", "_x_@octocat emphasis", "see \\other-org/other-repo#45", "ref other-org/other-repo#45@octocat",
    "team @org-name/team-x#7 ask", "two \\\\@octocat backslashes", "dir work/_x_@acme-synthetic",
  ];
  seedSpan(db, {
    session_id: SID, workstream_id: WS, ended_at: MC_T0 + 20 * MIN, commands_run: 1,
    git_milestones_json: JSON.stringify(subjects.map((subject, i) => ({ sha: `${String(i).padStart(2, "0")}${"d".repeat(38)}`, subject, stat: null, branch: "main", at: MC_T0 + 10 * MIN + i }))),
  });
  db.prepare("UPDATE missions SET title = ? WHERE mission_id = ?").run("relay \\@octocat refactor", m.id);
  const out = clean(renderPrReceipt(facts(db, missionRefFor(db, m.id)!, home), NOW), "pr", home);
  assert.deepEqual(liveMentions(out), []);
  for (const want of [
    "cc `@first@octocat`", "Fix \\\\`@octocat` crash", "_x_`@octocat` emphasis", "see \\\\`other-org/other-repo#45`", "ref `other-org/other-repo#45@octocat`",
    "team `@org-name/team-x#7` ask", "two \\\\\\\\`@octocat` backslashes", "dir work/_x_`@acme-synthetic`", "## Align receipt: relay \\\\`@octocat` refactor",
  ]) assert.ok(out.includes(want), `${want}\n${out}`);
  // The same rule straight through noMention, which audit.ts reuses.
  assert.equal(noMention("a\\b"), "a\\\\b", "every backslash is doubled, so Markdown shows the text as written");
});

/** GitHub issue, pull request, discussion and commit URLs outside inline code (the timeline cross-reference R3-66 names). */
function liveUrls(out: string): string[] {
  return out.split("\n").flatMap((line) => [...line.split("`").filter((_, i) => i % 2 === 0).join(" ")
    .matchAll(/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:issues|pulls?|discussions|commits?)\//gi)].map((m) => `${m[0]} in: ${line}`));
}

test("R3-66: a full GitHub issue, pull request, discussion or commit URL in a receipt is wrapped as inline code, as owner/repo#n is", () => {
  const { db, home, m } = seeded();
  const subjects = [
    "see https://github.com/other-org/other-repo/issues/45 crash", "fix github.com/other-org/other-repo/pull/7", "per HTTPS://GitHub.com/other-org/other-repo/discussions/3",
    "after http://www.github.com/other-org/other-repo/commit/1a2b3c4d.", "(https://github.com/other-org/other-repo/pull/9#issuecomment-1)", "home https://github.com/other-org",
    "docs https://example.invalid/other-org/other-repo/issues/45",
  ];
  seedSpan(db, {
    session_id: SID, workstream_id: WS, ended_at: MC_T0 + 20 * MIN, commands_run: 1,
    git_milestones_json: JSON.stringify(subjects.map((subject, i) => ({ sha: `${String(i).padStart(2, "0")}${"d".repeat(38)}`, subject, stat: null, branch: "main", at: MC_T0 + 10 * MIN + i }))),
  });
  db.prepare("UPDATE missions SET title = ? WHERE mission_id = ?").run("relay see https://github.com/other-org/other-repo/issues/12", m.id);
  const out = clean(renderPrReceipt(facts(db, missionRefFor(db, m.id)!, home), NOW), "pr", home);
  assert.deepEqual(liveUrls(out), []);
  assert.deepEqual(liveMentions(out), []);
  for (const want of [
    "see `https://github.com/other-org/other-repo/issues/45` crash", "fix `github.com/other-org/other-repo/pull/7`", "per `HTTPS://GitHub.com/other-org/other-repo/discussions/3`",
    "after `http://www.github.com/other-org/other-repo/commit/1a2b3c4d.`", "(`https://github.com/other-org/other-repo/pull/9#issuecomment-1)`",
    "## Align receipt: relay see `https://github.com/other-org/other-repo/issues/12`",
    // A link to an account, or to another host, makes no cross-reference and stays as written.
    "home https://github.com/other-org", "docs https://example.invalid/other-org/other-repo/issues/45",
  ]) assert.ok(out.includes(want), `${want}\n${out}`);
  assert.equal(noMention("see github.com/o/r/issues/1 and @octocat"), "see `github.com/o/r/issues/1` and `@octocat`");
});

test("GitHub actions are worded by what was done: only opening a pull request reads as a pull request", () => {
  const { db, home, m } = seeded();
  const sent = { mission_id: m.id, session_id: SID, status: "sent", blocked_reason: null, approval_expires_at: null, channel: "github_pr", recipient_or_target: "sample-org/relay #12" };
  const ops = ["pr_comment", "pr_comment", "add_issue_comment", "pr_create", "merge_pull_request", "pr_review", "api_post"];
  ops.forEach((operation, i) => seedPendingSend(db, { ...sent, ts: MC_T0 + 10 * MIN + i, operation, receipt_url: `https://github.example.test/x${i}` }));
  seedPendingSend(db, { mission_id: m.id, session_id: SID, ts: MC_T0 + 20 * MIN, channel: "github_pr", operation: "pr_comment", recipient_or_target: "sample-org/relay #12" });
  const f = facts(db, m, home);
  assert.deepEqual(f.external_totals.sent, { email: 1, github_pr_comment: 3, github_pr: 1, github_pr_merge: 1, github_pr_review: 1, github_pr_change: 1 });
  const team = renderTeam(f, NOW);
  assert.match(team, /Sent 3 GitHub comments, 1 email, 1 GitHub pull request, 1 GitHub change, 1 pull request merge and 1 pull request review\./, team);
  assert.doesNotMatch(team, /GitHub pull requests/);
  assert.match(team, /Decide on the held GitHub comment/, team);
  const { json } = renderJira(f, NOW);
  const lines = json.source_verified.filter((x) => x.kind === "external_sent").map((x) => x.text);
  assert.ok(lines.some((t) => t.startsWith("Sent GitHub comment to ")), lines.join("\n"));
  assert.ok(lines.some((t) => t.startsWith("Sent pull request merge to ")), lines.join("\n"));
  assert.equal(lines.filter((t) => t.startsWith("Sent GitHub pull request to ")).length, 1, lines.join("\n"));
  assert.ok(json.unresolved.some((u) => u.text.startsWith("The held GitHub comment to ")), JSON.stringify(json.unresolved));
  // The rows the list read (when the grouped count cannot run) are counted the same way.
  assert.deepEqual(actionKey("github_pr", "pr comment"), "github_pr_comment");
  assert.deepEqual(["pr_create", "create_pull_request", "pr_close", "update_pull_request", "create_pull_request_review"].map((op) => actionKey("github_pr", op)), ["github_pr", "github_pr", "github_pr_change", "github_pr_change", "github_pr_review"]);
  assert.equal(actionKey("email", "pr_comment"), "email");
});

test("check labels name no place: a path in a check is relative to the repository or its last folder, and a posted text drops the ssh host", () => {
  const { db, home, m } = seeded();
  const check = (ts: number, target: string) => seedEvent(db, { session_id: SID, workstream_id: WS, ts, target, cmd_prefix: target.split(" ").slice(0, 2).join(" ") });
  check(MC_T0 + 10 * MIN, "pytest /data/clients/acme-synthetic/tests");
  check(MC_T0 + 11 * MIN, `pytest ${REPO}/tests/unit`);
  check(MC_T0 + 12 * MIN, "/opt/acme-synthetic/bin/verify-all");
  check(MC_T0 + 13 * MIN, "ssh -n buildhost.acme-synthetic.test 'cd /data/clients/acme-synthetic && npm test'");
  const forPr = gatherUpdateFacts(db, m, { now: NOW, window: WINDOW, home, platform: "darwin", audience: "pr" });
  const labels = forPr.checks.map((x) => x.label);
  assert.deepEqual(labels.slice(0, 4), ["npm test", "verify-all", "pytest tests/unit", "pytest tests"]);
  assert.equal(forPr.verification.check, "npm test");
  const receipt = renderPrReceipt(forPr, NOW);
  const review = renderJira(gatherUpdateFacts(db, m, { now: NOW, window: WINDOW, home, platform: "darwin", audience: "jira" }), NOW).markdown;
  for (const text of [receipt, review]) {
    assert.doesNotMatch(text, /acme-synthetic|\/data\/|\/opt\/|\/synthetic\//, text);
  }
  // The team and the cofounder read where a remote check ran.
  const forTeam = gatherUpdateFacts(db, m, { now: NOW, window: WINDOW, home, platform: "darwin", audience: "team" });
  assert.equal(forTeam.checks[0].label, "npm test on buildhost.acme-synthetic.test");
  assert.equal(forTeam.checks[1].label, "verify-all", "a path is shortened for every audience");
});

test("jira: the title, exactly three ### sections in order, and the JSON rubric", () => {
  const { db, home, m } = seeded();
  const { markdown, json } = renderJira(facts(db, m, home), NOW);
  const out = clean(markdown, "jira", home);
  assert.ok(out.startsWith("## Security and Ops Review: relay-refactor\n"));
  const headings = out.split("\n").filter((l) => l.startsWith("### "));
  assert.deepEqual(headings, ["### Source-Verified", "### Agent-Reported (not checked by Align)", "### Unresolved"]);
  assert.equal(json.schema, "align.update.jira.v1");
  assert.ok(Array.isArray(json.source_verified) && Array.isArray(json.agent_reported) && Array.isArray(json.unresolved));
  assert.equal(json.generated_at, new Date(NOW).toISOString());
  assert.equal(json.mission.id, m.id);
  assert.deepEqual(json.unresolved.map((u) => u.kind), ["pending_approval", "question"]);
  assert.ok(json.source_verified.some((s) => s.kind === "commit" && s.text.startsWith("abc1234")));
  const text = JSON.stringify(json);
  assert.deepEqual(finalCheck(humanVoice(text, hygiene("jira", home)).text, hygiene("jira", home)), []);
});

test("jira: agent text with a planted secret, an escape sequence and a Markdown link stays in the agent bucket, made inert", () => {
  const said = `Synthetic report: see [the notes](https://example.test/n) \x1b[31m${planted.fragment}\x1b[0m done`;
  const { db, home, m } = seeded({ assistant: [{ ts: MC_T0 + 9 * MIN, text: said }] });
  const f = facts(db, m, home);
  const { markdown, json } = renderJira(f, NOW);
  const agent = json.agent_reported.find((a) => a.kind === "summary");
  assert.ok(agent && agent.text.includes("Synthetic report: see the notes"), JSON.stringify(json.agent_reported));
  for (const bucket of [json.source_verified, json.unresolved]) assert.ok(!JSON.stringify(bucket).includes("Synthetic report"));
  for (const s of [markdown, JSON.stringify(json)]) {
    for (const secret of planted.secrets) assert.ok(!s.includes(secret), "no planted secret");
    assert.ok(!s.includes("\x1b") && !s.includes("\\u001b"), "no escape byte");
    assert.ok(!s.includes("]("), "no Markdown link");
  }
  // The agent's words never reach the cofounder, team or PR text.
  for (const r of [renderCofounder(f, NOW), renderTeam(f, NOW), renderPrReceipt(f, NOW)]) assert.ok(!r.includes("Synthetic report"));
});

test("agent bucket: at most 4 items of at most 200 characters, the goal first, duplicates once", () => {
  const assistant = Array.from({ length: 10 }, (_, i) => ({ ts: MC_T0 + (10 + i) * MIN, text: `${i % 2 ? "same synthetic line" : `line ${i} `}${"x".repeat(i % 2 ? 0 : 500)}` }));
  const { db, home, m } = seeded({ assistant, goal: `goal ${"g".repeat(400)}` });
  const f = facts(db, m, home);
  assert.equal(f.agentReported.length, 4);
  assert.equal(f.agentReported[0].kind, "goal");
  for (const a of f.agentReported) assert.ok([...a.text].length <= 200, `${a.text.length}`);
  assert.equal(f.agentReported.filter((a) => a.text === "same synthetic line").length, 1);
});

test("determinism: the same ledger and now give byte-identical output for every audience", () => {
  const { db, home, m } = seeded();
  const a = facts(db, m, home);
  const b = facts(db, m, home);
  assert.deepEqual(a, b);
  assert.equal(renderCofounder(a, NOW), renderCofounder(b, NOW));
  assert.equal(renderTeam(a, NOW), renderTeam(b, NOW));
  assert.equal(renderPrReceipt(a, NOW), renderPrReceipt(b, NOW));
  assert.equal(JSON.stringify(renderJira(a, NOW)), JSON.stringify(renderJira(b, NOW)));
});

test("a pull request with failing CI: the watch's state is read and becomes an alert and the next step", () => {
  const { db, home, m: base } = seeded({ pr: 12 });
  assert.equal(base.pr_number, 12);
  db.prepare(`INSERT INTO watches (watch_id, mission_id, kind, label, target_json, created_by, created_at, expires_at, last_state_hash, last_checked_at)
              VALUES ('wt_0123456789abcdef', ?, 'github_pr', 'PR 12', ?, 'human_cli', ?, ?, ?, ?)`)
    .run(base.id, JSON.stringify({ repo: "synthetic-org/relay", pr: 12 }), MC_T0, MC_T0 + DAY, `fail:${"a".repeat(40)}`, MC_T0 + 20 * MIN);
  const f = facts(db, base, home);
  assert.equal(f.pr_ci, "failing");
  assert.ok(f.unresolved.some((u) => u.kind === "alert" && u.text === "CI is failing on PR #12"));
  assert.deepEqual(nextSteps(f), ["Decide on the held email (Weekly status (synthetic))", "Fix CI on PR #12"]);
});

// ---- nextSteps and openDecisions over built facts ---------------------------------------------------------------------

function built(over: Partial<UpdateFacts> & { state?: UpdateFacts["verification"]["state"]; pr?: number | null } = {}): UpdateFacts {
  const { state = "idle", pr = null, ...rest } = over;
  return {
    mission: {
      id: "ms_0123456789abcdef", title: "relay-refactor", repo_root: REPO, git_branch: "main", pr_number: pr, ticket_id: null, status: "active",
      verify_cmd: "npm test", created_at: MC_T0, repo_label: "relay-refactor", verify_label: "npm test",
    },
    window: { from: WINDOW.from, to: WINDOW.to },
    verification: { state, check: "npm test", at: MC_T0, tally: null },
    checks: [], commits: [], commits_total: 0, files: [], files_total: 0, models: [],
    spend: { priced_micros: 0, unpriced_requests: 0, basis: "none" },
    external: { sent: [], drafted: [], failed: [], pending: [] },
    external_totals: { sent: {}, drafted: {}, failed: {}, pending: {} },
    resolved: [], unresolved: [], agentReported: [], signoffs: [], pr_ci: null, stuck_file: null, check_evidence: null,
    ...rest,
  };
}
const HELD = { channel: "slack", operation: "send", target: "#relay-synthetic", summary: "Deploy notice", at: MC_T0, url: null };

test("nextSteps: the rule table, first two that apply, the fallback last", () => {
  assert.deepEqual(nextSteps(built({ state: "failing", external: { sent: [], drafted: [], failed: [], pending: [HELD] } })),
    ["Decide on the held Slack message (Deploy notice)", "Fix the failing npm test run"]);
  assert.deepEqual(nextSteps(built({ state: "failing" })), ["Fix the failing npm test run", "Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "stuck_loop", stuck_file: "src/relay/a.ts" })), ["Break the repeated failure in a.ts", "Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "unverified" })), ["Run npm test on the latest changes", "Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "check_passed", pr: 12, pr_ci: "failing" })), ["Fix CI on PR #12", "Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "check_passed" })), ["Open a pull request for main", "Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "check_passed", pr: 12, pr_ci: "passing" })), ["Get PR #12 reviewed and merged", "Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "idle" })), ["Pick the next task for relay-refactor"]);
  assert.deepEqual(nextSteps(built({ state: "unverified", pr: 12, pr_ci: "failing", external: { sent: [], drafted: [], failed: [], pending: [HELD] } })),
    ["Decide on the held Slack message (Deploy notice)", "Run npm test on the latest changes"]);
});

test("openDecisions lists held sends and open questions only; the cofounder text omits the line when there are none", () => {
  const f = built({ unresolved: [
    { kind: "failing_check", text: "npm test failed" },
    { kind: "pending_approval", text: "The held Slack message to #relay-synthetic is waiting for approval" },
    { kind: "question", text: "Codex asked a question that has no answer yet" },
  ] });
  assert.deepEqual(openDecisions(f), ["The held Slack message to #relay-synthetic is waiting for approval", "Codex asked a question that has no answer yet"]);
  assert.ok(!renderCofounder(built(), NOW).includes("Open decisions"));
  assert.ok(renderCofounder(built(), NOW).includes("Agent compute: none recorded."));
});

// ---- upsertStickyComment against fakeExec ----------------------------------------------------------------------------

const BODY = `${PR_RECEIPT_MARKER}\n## Align receipt: relay-refactor\nSynthetic body text that must never be an argument.\n`;
const REPO_VIEW = JSON.stringify({ nameWithOwner: "synthetic-org/relay", url: "https://github.com/synthetic-org/relay" });
const commentsOf = (list: { id: number; login: string; created_at: string; head: string }[]): string => list.map((c) => JSON.stringify(c)).join("\n");

function gh(comments: string, over: { user?: object; write?: { code?: number; stdout?: string; stderr?: string }; view?: string } = {}) {
  return fakeExec(({ file, args }) => {
    if (file !== "gh") return undefined;
    if (args[0] === "repo" && args[1] === "view") return { stdout: over.view ?? REPO_VIEW };
    if (args.join(" ") === "api --hostname github.com user") return { stdout: JSON.stringify(over.user ?? { login: "sample-bot" }) };
    if (args.includes("--paginate")) return { stdout: comments };
    if (args.includes("-X")) return { code: 0, stdout: JSON.stringify({ html_url: "https://github.com/synthetic-org/relay/pull/12#issuecomment-99" }), stderr: "", ...over.write };
    return undefined;
  });
}
const argvOf = (calls: ExecCall[]): string[] => calls.map((c) => [c.file, ...c.args].join(" "));

test("sticky comment: no marker comment by this account, so it is created; the body goes on stdin only", async () => {
  const exec = gh(commentsOf([{ id: 3, login: "someone-else", created_at: "2026-11-20T09:00:00Z", head: "Looks good (synthetic)" }]));
  const r = await upsertStickyComment(exec, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin", GH_HOST: "synthetic.example.test", GH_REPO: "x/y" } });
  assert.deepEqual(r, { ok: true, url: "https://github.com/synthetic-org/relay/pull/12#issuecomment-99", action: "created" });
  const argv = argvOf(exec.calls);
  assert.equal(argv[0], "gh repo view --json nameWithOwner,url");
  assert.equal(argv[1], "gh api --hostname github.com user");
  assert.match(argv[2], /^gh api --hostname github\.com --paginate repos\/synthetic-org\/relay\/issues\/12\/comments\?per_page=100 --jq /);
  assert.equal(argv[3], "gh api --hostname github.com -X POST repos/synthetic-org/relay/issues/12/comments --input -");
  assert.equal(exec.calls.length, 4);
  for (const c of exec.calls) {
    assert.ok(!c.args.some((a) => a.includes("Synthetic body text")), "the body is never an argument");
    assert.equal(c.opts.env.GH_PROMPT_DISABLED, "1");
    assert.equal(c.opts.env.GH_HOST, undefined);
    assert.equal(c.opts.env.GH_REPO, undefined);
  }
  const sent = exec.calls[3].opts.input;
  assert.equal(typeof sent, "string");
  assert.equal(JSON.parse(sent!).body, BODY);
  assert.ok(JSON.parse(sent!).body.startsWith(PR_RECEIPT_MARKER));
});

test("sticky comment: only the account's own newest marker comment is updated, never another account's or one without the marker", async () => {
  const exec = gh(commentsOf([
    { id: 5, login: "sample-bot", created_at: "2026-11-18T09:00:00Z", head: `${PR_RECEIPT_MARKER}\nold` },
    { id: 7, login: "Sample-Bot", created_at: "2026-11-19T09:00:00Z", head: `${PR_RECEIPT_MARKER}\nnewer` },
    { id: 9, login: "someone-else", created_at: "2026-11-20T09:00:00Z", head: `${PR_RECEIPT_MARKER}\nforeign copy` },
    { id: 11, login: "sample-bot", created_at: "2026-11-20T09:30:00Z", head: "A plain comment (synthetic)" },
  ]));
  const r = await upsertStickyComment(exec, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.equal(r.ok && r.action, "updated");
  const writes = argvOf(exec.calls).filter((a) => a.includes(" -X "));
  assert.deepEqual(writes, ["gh api --hostname github.com -X PATCH repos/synthetic-org/relay/issues/comments/7 --input -"]);
  assert.equal(JSON.parse(exec.calls[exec.calls.length - 1].opts.input!).body, BODY);
});

test("sticky comment: pages written back to back as arrays (older gh) are read too", async () => {
  const pages = `[${JSON.stringify({ id: 1, login: "x", created_at: "2026-11-01T00:00:00Z", head: "a" })}]\n[${JSON.stringify({ id: 2, login: "sample-bot", created_at: "2026-11-02T00:00:00Z", head: `${PR_RECEIPT_MARKER} b ] [ "x" }` })}]`;
  assert.equal(jsonValues(pages)?.length, 2);
  assert.equal(jsonValues("not json"), null);
  assert.equal(jsonValues('{"a":1}{"a":2}')?.length, 2);
  const exec = gh(pages);
  const r = await upsertStickyComment(exec, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.equal(r.ok && r.action, "updated");
  assert.ok(argvOf(exec.calls).some((a) => a.endsWith("issues/comments/2 --input -")));
});

test("sticky comment: refused input runs nothing", async () => {
  for (const o of [
    { pr: 0, marker: PR_RECEIPT_MARKER, body: BODY },
    { pr: 1.5, marker: PR_RECEIPT_MARKER, body: BODY },
    { pr: 12, marker: PR_RECEIPT_MARKER, body: "No marker here (synthetic)" },
    { pr: 12, marker: "align-pr-receipt", body: "align-pr-receipt body" },
    { pr: 12, marker: PR_RECEIPT_MARKER, body: PR_RECEIPT_MARKER + "x".repeat(COMMENT_BODY_MAX) },
  ]) {
    const exec = gh("");
    const r = await upsertStickyComment(exec, { cwd: REPO, env: { PATH: "/usr/bin" }, ...o });
    assert.equal(r.ok, false);
    assert.equal(exec.calls.length, 0, JSON.stringify(o).slice(0, 80));
  }
});

test("sticky comment: failures carry gh.ts's fixed sentences, never gh's own output", async () => {
  const other = gh("", { view: JSON.stringify({ nameWithOwner: "synthetic-org/relay", url: "https://git.synthetic.example.test/synthetic-org/relay" }) });
  const r1 = await upsertStickyComment(other, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.ok(!r1.ok && r1.error.endsWith(GH_OTHER_HOST_NOTE));
  assert.equal(other.calls.length, 1, "nothing is asked of github.com for a repository on another host");

  const noGh = fakeExec({});
  const r2 = await upsertStickyComment(noGh, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.ok(!r2.ok && r2.error.endsWith(GH_NOTES.not_installed));

  const signedOut = fakeExec(({ args }) => (args[0] === "repo" ? { stdout: REPO_VIEW } : { code: 4, stderr: "synthetic: run gh auth login" }));
  const r3 = await upsertStickyComment(signedOut, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.ok(!r3.ok && r3.error.endsWith(GH_NOTES.not_signed_in));

  const forbidden = gh("", { write: { code: 1, stdout: "", stderr: "gh: Resource not accessible (HTTP 403) synthetic-detail" } });
  const r4 = await upsertStickyComment(forbidden, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.ok(!r4.ok && r4.error.endsWith(GH_FORBIDDEN_NOTE));
  assert.ok(!r4.ok && !r4.error.includes("synthetic-detail"));

  const unreadable = gh("", { write: { code: 0, stdout: "not json" } });
  const r5 = await upsertStickyComment(unreadable, { cwd: REPO, pr: 12, marker: PR_RECEIPT_MARKER, body: BODY, env: { PATH: "/usr/bin" } });
  assert.deepEqual(r5, { ok: true, url: "https://github.com/synthetic-org/relay/pull/12", action: "created" });
});

// ---- platform/exec.ts input ------------------------------------------------------------------------------------------

test("realExec writes opts.input to stdin before closing it, and closes it with nothing written otherwise", async () => {
  const ends: unknown[][] = [];
  const execFile: ExecFileFn = (_file, _args, _options, callback) => {
    setImmediate(() => callback(null, "", ""));
    return { stdin: { on: () => undefined, end: (...a: unknown[]) => void ends.push(a) } };
  };
  const exec = realExec(mcChildEnv(), { execFile, isDirectory: () => true });
  const base: ExecOpts = { timeoutMs: 5_000, maxBuffer: 1 << 16, env: mcChildEnv() };
  await exec("gh", ["api"], { ...base, input: '{"body":"synthetic"}' });
  await exec("gh", ["api"], base);
  assert.deepEqual(ends, [['{"body":"synthetic"}'], []]);
  const bad = await exec("gh", ["api"], { ...base, input: 5 as unknown as string });
  assert.equal(bad.code, 126);
  assert.match(bad.stderr, /input must be text/);
});

test("realExec input reaches a real child's stdin (Node itself, env from mcChildEnv)", async () => {
  const exec = realExec(mcChildEnv());
  const r = await exec(process.execPath, ["-e", "let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => process.stdout.write('got ' + s))"], {
    timeoutMs: 20_000, maxBuffer: 1 << 16, env: mcChildEnv(), input: "synthetic stdin \u00e9",
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "got synthetic stdin \u00e9");
});

// ---- the CLI: align update and align audit --pr-receipt|--rubric|--post-pr (PLAN PR 6 task 4) ------------------------
// Everything below runs the commands in this process with injected ports: gh is fakeExec (nothing starts), the approval
// window is fakeApprovalPort and the key fakeVerifier, the folder is a temporary fake repository whose origin names the
// SYNTHETIC github.com/synthetic-org/relay. Terms, titles, folders and amounts are SYNTHETIC.

interface Ran { code: number; out: string; err: string }

/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

/** A fake checkout of synthetic-org/relay on github.com (a real folder with .git, never a real repository). */
function relayRepo(base: string = fs.realpathSync(tmpDir("align-mc-relay-"))): { main: string; gitDir: string } {
  const r = fakeWorktreeRepo("relay", "main", base);
  fs.writeFileSync(path.join(r.gitDir, "config"), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:synthetic-org/relay.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  clearCommonDirCache();
  return { main: fs.realpathSync(r.main), gitDir: r.gitDir };
}

/** The environment a seeded ledger is read with: ALIGN_HOME is the supervision home, HOME the folder above it. */
const envOf = (home: string): NodeJS.ProcessEnv => ({ HOME: path.dirname(home), ALIGN_HOME: home });

async function update(home: string, argv: string[], deps: UpdateCliDeps = {}): Promise<Ran> {
  const o = { out: "", err: "" };
  const code = await updateCommand(argv, envOf(home), {
    out: (s) => void (o.out += s), err: (s) => void (o.err += s), now: () => NOW, platform: "darwin", verifier: fakeVerifier(), cwd: path.dirname(home), ...deps,
  });
  return { code, ...o };
}

const externalRows = (db: Db) => db.prepare(
  "SELECT channel, operation, recipient_or_target, subject_or_summary, status, receipt_url, payload_sha256, mission_id, approved_by FROM external_actions WHERE operation = 'pr_comment' ORDER BY ts, action_id",
).all().map((r) => ({ ...r }));
const sha = (s: string): string => crypto.createHash("sha256").update(s, "utf8").digest("hex");
/** What gh was given on stdin for the comment write: the posted body. */
const postedBody = (calls: ExecCall[]): string | null => {
  const w = calls.find((c) => c.args.includes("-X"));
  return w?.opts.input ? (JSON.parse(w.opts.input) as { body: string }).body : null;
};

test("updateCommand: bare and usage errors exit 2 with the usage; nothing is printed on stdout", async () => {
  const { db, home } = seeded();
  db.close();
  const bare = await update(home, []);
  assert.deepEqual([bare.code, bare.out, bare.err], [2, "", `${UPDATE_USAGE}\n`]);
  assert.ok(UPDATE_USAGE.includes("This writes a status update for a mission. It does not update Align."));
  assert.ok(UPDATE_USAGE.includes("[--post-pr <n> [--allow-software-key]]"), "the usage names every option the command takes");
  assert.match(UPDATE_USAGE, /--allow-software-key sets one up/);
  assert.deepEqual([(await update(home, ["relay-refactor"])).code, (await update(home, ["relay-refactor"])).err], [2, `${UPDATE_USAGE}\n`], "no --for");
  const cases: [string[], RegExp][] = [
    [["relay-refactor", "--for", "boss"], /--for takes cofounder, team, pr or jira \(got boss\)/],
    [["relay-refactor", "--for", "team", "--post-pr", "3"], /--post-pr works with --for pr\./],
    [["relay-refactor", "--for", "pr", "--json"], /--json works with --for jira\./],
    [["relay-refactor", "--for", "pr", "--allow-software-key"], /--allow-software-key works with --post-pr\./],
    [["relay-refactor", "--for", "pr", "--window", "400d"], /invalid window "400d"/],
    [["relay-refactor", "--for", "pr", "--post-pr", "twelve"], /--post-pr takes a pull request number such as 12 \(got twelve\)/],
    [["relay-refactor", "--for", "pr", "--post-pr", "0"], /--post-pr takes a pull request number/],
    // Above GH_PR_MAX (10,000,000), which upsertStickyComment refuses: refused here, before any approval is asked.
    [["relay-refactor", "--for", "pr", "--post-pr", "12345678"], /--post-pr takes a pull request number such as 12 \(got 12345678\)/],
    [["relay-refactor", "--for", "pr", "--post-pr", "10000001"], /--post-pr takes a pull request number such as 12 \(got 10000001\)/],
    [["relay-refactor", "other", "--for", "team"], /takes one mission \(got 2\)/],
    [["--for", "team"], /needs a mission/],
    [["relay-refactor", "--for", "team", "--frobnicate"], /Unknown option --frobnicate/],
    [["relay-refactor", "--for", "team", "--for", "pr"], /--for was given twice/],
  ];
  for (const [argv, re] of cases) {
    const r = await update(home, argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.out, "", argv.join(" "));
    assert.match(r.err, /^align update: /, argv.join(" "));
    assert.match(r.err, re, argv.join(" "));
    assert.ok(r.err.endsWith(`${UPDATE_USAGE}\n`));
  }
  assert.deepEqual(await update(home, ["--help"]), { code: 0, out: `${UPDATE_USAGE}\n`, err: "" });
});

test("updateCommand: a mission by id, title, slug prefix or folder; an unknown or ambiguous one lists at most 5 candidates (exit 2)", async () => {
  const { db, home, m } = seeded();
  const folder = fs.realpathSync(tmpDir("align-mc-update-folder-"));
  const docs = String(seedMission(db, { title: "relay-docs", created_at: MC_T0 - 5 * MIN, updated_at: MC_T0 - 5 * MIN }).mission_id);
  for (let i = 0; i < 6; i++) seedMission(db, { title: `billing sync ${i}`, created_at: MC_T0 - (10 + i) * MIN, updated_at: MC_T0 - (10 + i) * MIN });
  seedSession(db, { session_id: "ses_updates_folder", mission_id: docs, cwd: folder, repo_root: null, workstream_id: "nogit@folder", last_active_at: NOW - MIN });
  db.close();
  const team = async (ref: string, cwd?: string) => update(home, [ref, "--for", "team"], cwd ? { cwd } : {});
  for (const ref of [m.id, "RELAY-REFACTOR", "relay-r", "Relay Refactor"]) {
    const r = await team(ref);
    assert.equal(r.code, 0, `${ref}: ${r.err}`);
    assert.match(r.out, /Next: 1\) Decide on the held email/, ref);
  }
  const here = await team(".", folder);
  assert.equal(here.code, 0, here.err);
  assert.ok(here.out.includes("relay-docs"), here.out);
  // Ambiguous: both relay missions, and nothing else.
  const both = await team("relay");
  assert.equal(both.code, 2);
  assert.equal(both.out, "");
  assert.match(both.err, /^align update: no single mission matches "relay"\. Missions Align knows:\n/);
  assert.equal((both.err.match(/^ {2}ms_[0-9a-f]{16} {2}/gm) ?? []).length, 2, both.err);
  assert.ok(both.err.includes(`  ${m.id}  relay-refactor\n`) && both.err.includes(`  ${docs}  relay-docs\n`), both.err);
  assert.ok(both.err.endsWith("Run align mission list to see them all.\n"));
  // Unknown (a title, an id the ledger does not hold, `.` in a folder with no mission): the 5 most recent, no more.
  for (const [ref, cwd] of [["nothing-like-this", undefined], ["ms_0000000000000000", undefined], [".", fs.realpathSync(tmpDir("align-mc-update-none-"))]] as const) {
    const r = await team(ref, cwd);
    assert.equal(r.code, 2, ref);
    assert.equal(r.out, "");
    assert.equal((r.err.match(/^ {2}ms_[0-9a-f]{16} {2}/gm) ?? []).length, 5, r.err);
  }
  // No ledger at all.
  const empty = path.join(fs.realpathSync(tmpDir("align-mc-update-empty-")), ".align");
  const none = await update(empty, ["relay-refactor", "--for", "team"]);
  assert.deepEqual([none.code, none.out], [2, ""]);
  assert.match(none.err, /Align has no missions recorded yet\./);
  assert.equal(fs.existsSync(empty), false, "nothing is created");
});

test("updateCommand: a blocked term exits 3 naming only the matched term, nothing printed; --redact-blocked prints [removed]; an observe-only list does not stop it", async () => {
  const { db, home } = seeded();
  const id = String(seedMission(db, { title: "Example Corp rollout", created_at: MC_T0, updated_at: MC_T0 }).mission_id);
  addBoundary(db, "deny_outbound_terms", { terms: ["Example Corp", "Hidden Synthetic Term"] }, "block", "human_cli", MC_T0);
  addBoundary(db, "deny_outbound_terms", { terms: ["rollout"] }, "observe", "human_cli", MC_T0);
  db.close();
  for (const aud of ["cofounder", "team", "pr", "jira"]) {
    const r = await update(home, [id, "--for", aud]);
    assert.equal(r.code, 3, aud);
    assert.equal(r.out, "", aud);
    const what = aud === "pr" ? "receipt" : aud === "jira" ? "review" : "update";
    assert.equal(r.err, `align: This ${what} mentions a blocked term ("Example Corp"). Nothing was printed or posted. Remove it at the source or run again with --redact-blocked.\n`);
    assert.ok(!r.err.includes("Hidden Synthetic Term") && !r.err.includes("rollout"));
  }
  assert.equal(fs.existsSync(path.join(home, UPDATE_ARCHIVE_DIR)), false, "a refused jira review saves nothing");
  const red = await update(home, [id, "--for", "team", "--redact-blocked"]);
  assert.equal(red.code, 0, red.err);
  assert.ok(red.out.includes("[removed] rollout"), red.out);
  assert.ok(!red.out.includes("Example Corp"));
  const json = await update(home, [id, "--for", "jira", "--json", "--redact-blocked"]);
  assert.equal(json.code, 0, json.err);
  assert.ok(!json.out.includes("Example Corp") && json.out.includes("[removed]"), json.out);
  // Operator jargon from updates.json is stripped; a file that is not that shape stops the command (exit 2).
  fs.writeFileSync(path.join(home, "updates.json"), JSON.stringify({ strip_terms: ["rollout"] }), { mode: 0o600 });
  const stripped = await update(home, [id, "--for", "team", "--redact-blocked"]);
  assert.equal(stripped.code, 0, stripped.err);
  assert.ok(!/rollout/i.test(stripped.out), stripped.out);
  fs.writeFileSync(path.join(home, "updates.json"), JSON.stringify({ strip_terms: "rollout" }));
  const bad = await update(home, [id, "--for", "team"]);
  assert.equal(bad.code, 2);
  assert.equal(bad.out, "");
  assert.match(bad.err, /updates\.json is not \{ "strip_terms": \["\.\.\."\] \}\./);
});

test("updateCommand --for jira: Markdown printed, JSON saved 0600 in a 0700 folder; --json prints it; reviews older than 90 days are pruned", async () => {
  const { db, home, m } = seeded();
  db.close();
  const dir = path.join(home, UPDATE_ARCHIVE_DIR, m.id);
  fs.mkdirSync(dir, { recursive: true });
  const name = (t: number) => `${new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "")}-jira.json`;
  const old = name(NOW - 91 * DAY);
  const recent = name(NOW - 89 * DAY);
  for (const f of [old, recent, "notes.txt"]) fs.writeFileSync(path.join(dir, f), "{}");
  const md = await update(home, [m.id, "--for", "jira"]);
  assert.equal(md.code, 0, md.err);
  assert.match(md.out, /^## Security and Ops Review: relay-refactor\n/);
  const saved = path.join(dir, name(NOW));
  // The archive path is printed (PLAN PR 6 acceptance: "prints three buckets and an archive path"), on stderr with the
  // home as ~, so stdout stays the review itself.
  assert.equal(md.err, `Saved the review's JSON to ~${path.sep}${path.relative(path.dirname(home), saved)}\n`);
  assert.ok(md.err.includes(path.join(UPDATE_ARCHIVE_DIR, m.id, name(NOW))));
  assert.ok(!md.out.includes(UPDATE_ARCHIVE_DIR + path.sep), "stdout holds no path");
  assert.deepEqual(fs.readdirSync(dir).sort(), [name(NOW), recent, "notes.txt"].sort(), "the 91-day-old review is gone, the rest stay");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(home, UPDATE_ARCHIVE_DIR)).mode & 0o777, 0o700);
  }
  const rubric = JSON.parse(fs.readFileSync(saved, "utf8")) as { schema: string; mission: { id: string } };
  assert.equal(rubric.schema, "align.update.jira.v1");
  assert.equal(rubric.mission.id, m.id, "ids are kept for jira");
  const json = await update(home, [m.id, "--for", "jira", "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.equal(json.out, fs.readFileSync(saved, "utf8"), "--json prints exactly what is saved");
  assert.match(json.err, /^Saved the review's JSON to ~.*-jira\.json\n$/, "--json keeps the path on stderr");
  for (const re of NO_PATHS) assert.doesNotMatch(json.out, re);
  // A later run prunes by the time in the name: 2 days on, the 89-day-old review is past 90 days.
  const later = await update(home, [m.id, "--for", "jira"], { now: () => NOW + 2 * DAY });
  assert.equal(later.code, 0, later.err);
  assert.ok(!fs.readdirSync(dir).includes(recent));
  assert.ok(fs.readdirSync(dir).includes("notes.txt"), "only Align's own review files are pruned");
  assert.equal(archiveJira(home, m.id, "{}\n", NOW + 3 * DAY), path.join(dir, name(NOW + 3 * DAY)));
});

test("the Jira archive prune removes only old review files: a folder with an old review's name stays, and the run still exits 0 with the review saved", async () => {
  const { db, home, m } = seeded();
  db.close();
  const dir = path.join(home, UPDATE_ARCHIVE_DIR, m.id);
  fs.mkdirSync(dir, { recursive: true });
  const name = (t: number) => `${new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "")}-jira.json`;
  const oldFolder = path.join(dir, name(NOW - 120 * DAY));
  fs.mkdirSync(oldFolder);
  fs.writeFileSync(path.join(oldFolder, "kept.txt"), "synthetic");
  const oldFile = path.join(dir, name(NOW - 95 * DAY));
  fs.writeFileSync(oldFile, "{}");
  const run = await update(home, [m.id, "--for", "jira"]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^## Security and Ops Review: relay-refactor\n/);
  assert.equal(run.err, `Saved the review's JSON to ~${path.sep}${path.relative(path.dirname(home), path.join(dir, name(NOW)))}\n`, "no failure line: a folder is skipped, not an error");
  assert.ok(fs.existsSync(path.join(dir, name(NOW))));
  assert.ok(fs.statSync(oldFolder).isDirectory(), "a folder is never pruned");
  assert.ok(fs.existsSync(path.join(oldFolder, "kept.txt")));
  assert.ok(!fs.existsSync(oldFile), "the old review file is pruned");
  // A prune that fails is one warning line; the saved file is still returned.
  if (process.platform !== "win32") {
    const another = path.join(dir, name(NOW - 100 * DAY));
    fs.writeFileSync(another, "{}");
    fs.chmodSync(dir, 0o500);
    const warned: string[] = [];
    let file = "";
    try {
      // archiveDir puts the folder back to 0700 before the write; make it read-only again from inside the write.
      const origRename = fs.renameSync;
      (fs as { renameSync: typeof fs.renameSync }).renameSync = (a, b) => {
        origRename(a, b);
        fs.chmodSync(dir, 0o500);
      };
      try {
        file = archiveJira(home, m.id, "{}\n", NOW + MIN, (t) => warned.push(t));
      } finally {
        (fs as { renameSync: typeof fs.renameSync }).renameSync = origRename;
      }
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.equal(file, path.join(dir, name(NOW + MIN)));
    assert.equal(warned.length, 1, warned.join(""));
    assert.match(warned[0], /^align update: the review was saved, but Align could not remove an older saved review \(.+\)\.\n$/);
    assert.ok(fs.existsSync(another));
  }
});

test("the Jira archive never writes through a link planted in the supervision home: at the file's name, at updates/<mission> or at updates/", { skip: process.platform === "win32" ? "symlinks need extra rights on Windows" : false }, async () => {
  const { db, home, m } = seeded();
  db.close();
  const name = `${new Date(NOW).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "")}-jira.json`;
  const victim = path.join(path.dirname(home), "victim-rc");
  const reset = () => {
    fs.writeFileSync(victim, "ORIGINAL\n", { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
  };
  const unchanged = (what: string) => {
    assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL\n", `${what}: the link's target keeps its bytes`);
    assert.equal(fs.statSync(victim).mode & 0o777, 0o644, `${what}: and its mode`);
  };
  // 1. A link at the archive's exact name, pointing at a file of the person's.
  reset();
  const dir = path.join(home, UPDATE_ARCHIVE_DIR, m.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(victim, path.join(dir, name));
  const atName = await update(home, [m.id, "--for", "jira"]);
  assert.equal(atName.code, 1, atName.err);
  assert.match(atName.err, /^align update: Align could not save the review's JSON \(something other than a saved review is at .*-jira\.json, so Align did not write there\)\.\n$/);
  unchanged("a link at the name");
  assert.throws(() => archiveJira(home, m.id, '{"x":1}', NOW), /something other than a saved review is at/);
  unchanged("archiveJira called directly");
  assert.ok(fs.lstatSync(path.join(dir, name)).isSymbolicLink(), "the planted link is left as it was");
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".align-tmp-")), [], "no temporary file is left behind");
  // 2. updates/<mission> is a link to another folder: refused, nothing is written there.
  fs.rmSync(path.join(home, UPDATE_ARCHIVE_DIR), { recursive: true, force: true });
  const elsewhere = path.join(path.dirname(home), "elsewhere");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(path.join(home, UPDATE_ARCHIVE_DIR), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(home, UPDATE_ARCHIVE_DIR, m.id));
  const atMission = await update(home, [m.id, "--for", "jira"]);
  assert.equal(atMission.code, 1);
  assert.match(atMission.err, /is a link or not a folder, so Align did not write there/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  // 3. updates/ itself is a link.
  fs.rmSync(path.join(home, UPDATE_ARCHIVE_DIR), { recursive: true, force: true });
  fs.symlinkSync(elsewhere, path.join(home, UPDATE_ARCHIVE_DIR));
  assert.throws(() => archiveJira(home, m.id, "{}", NOW), /is a link or not a folder/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.rmSync(path.join(home, UPDATE_ARCHIVE_DIR));
  // An older review saved in the same second is a plain file: it is replaced, as before.
  const again = path.join(home, UPDATE_ARCHIVE_DIR, m.id, name);
  assert.equal(archiveJira(home, m.id, '{"n":1}', NOW), again);
  assert.equal(archiveJira(home, m.id, '{"n":2}', NOW), again);
  assert.equal(fs.readFileSync(again, "utf8"), '{"n":2}');
  assert.equal(fs.statSync(again).mode & 0o777, 0o600);
});

test("last check: a violation humanVoice leaves behind exits 3 naming only the violation, for text, the Jira JSON and the receipt post (no gh, no approval)", async () => {
  // A strip term that matches what the paths step writes ("<local path>") is the seam: step 2 strips nothing, step 4
  // writes the phrase, and finalCheck then finds a strip term in the finished text.
  const o: HygieneOptions = { ...hygiene("team", "/Users/sample"), stripTerms: ["local path"] };
  const text = "Tests passed in /Users/otheruser/relay (synthetic).";
  assert.deepEqual(finalCheck(humanVoice(text, o).text, o), ["internal term"], "the seam gives a violation");
  const stop = (fn: () => unknown, what: string) => assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof McStop);
    assert.equal(e.code, 3);
    assert.equal(e.message, `This ${what} did not pass Align's last check before it is shown to other people (internal term). Nothing was printed or posted.`);
    assert.ok(!e.message.includes("otheruser") && !e.message.includes("relay"), "never the text");
    return true;
  });
  stop(() => cleanForPeople(text, o, "update"), "update");
  assert.equal(cleanForPeople("Tests passed in /Users/sample/relay.", o, "update"), "Tests passed in ~/relay.", "clean text passes");
  // The Jira review: a violation in one JSON string, or only in the Markdown, stops both.
  const jo: HygieneOptions = { ...o, audience: "jira" };
  stop(() => cleanJiraReview({ markdown: "## Security and Ops Review: relay\n", json: { schema: "align.update.jira.v1", unresolved: [{ text }] } }, jo), "review");
  stop(() => cleanJiraReview({ markdown: `## Security and Ops Review: relay\n${text}\n`, json: { schema: "align.update.jira.v1" } }, jo), "review");
  const ok = cleanJiraReview({ markdown: "## Security and Ops Review: relay\n", json: { schema: "align.update.jira.v1", n: 1 } }, jo);
  assert.deepEqual(ok, { markdown: "## Security and Ops Review: relay\n", jsonText: `${JSON.stringify({ schema: "align.update.jira.v1", n: 1 }, null, 2)}\n` });
  // A receipt body that does not start with its marker is never posted: exit 3 before any approval or gh.
  const { db, home } = seeded();
  db.close();
  const repo = relayRepo();
  const exec = gh("");
  const port = fakeApprovalPort({ now: () => NOW });
  const out: string[] = [];
  await assert.rejects(postPrReceipt({
    env: envOf(home), home, folder: repo.main, pr: 12, marker: PR_RECEIPT_MARKER, body: `Not the marker\n${PR_RECEIPT_MARKER}\n`, command: "update_post_pr",
    mission_id: null, allowSoftwareKey: false, out: (s) => void out.push(s), err: (s) => void out.push(s), now: () => NOW, platform: "darwin",
    approvalPort: port, verifier: fakeVerifier(), exec,
  }), (e: unknown) => e instanceof McStop && e.code === 3 && e.message === finalCheckText("receipt", ["marker"]));
  assert.deepEqual([exec.calls.length, port.requests.length, out.length], [0, 0, 0], "no gh, no approval asked, nothing printed");
  const after = openDb(path.join(home, "align.db"));
  assert.deepEqual(externalRows(after), [], "no ledger row");
  after.close();
});

test("updateCommand --for pr --post-pr: approval of the exact text, repository and pull request, then gh (argv in order), then a sent row; a failed write is a failed row", async () => {
  const { db, home, m } = seeded();
  db.close();
  const repo = relayRepo();
  const port = fakeApprovalPort({ now: () => NOW });
  const exec = gh(commentsOf([{ id: 3, login: "someone-else", created_at: "2026-11-20T09:00:00Z", head: `${PR_RECEIPT_MARKER} theirs` }]));
  const r = await asTerminal(() => update(home, [m.id, "--for", "pr", "--post-pr", "12"], { personPresent: true, approvalPort: port, exec, cwd: repo.main }));
  assert.equal(r.code, 0, r.err);
  const printed = r.out.slice(0, r.out.indexOf("Posted to pull request"));
  assert.ok(printed.startsWith(`${PR_RECEIPT_MARKER}\n`), printed);
  assert.equal(r.out.slice(printed.length), "Posted to pull request #12 of synthetic-org/relay (new comment): https://github.com/synthetic-org/relay/pull/12#issuecomment-99\n");
  // The approval names the command, the repository and pull request, and the SHA-256 of exactly the printed text.
  assert.equal(port.requests.length, 1);
  assert.equal(port.requests[0].what, relaxWhat("cli_override", { command: "update_post_pr", target: "synthetic-org/relay#12", sha256: sha(printed) }));
  assert.match(port.requests[0].statement, /pull request #12 of synthetic-org\/relay/);
  // gh: no repo view (the repository came from the folder's git settings), the account, the comments, one POST.
  assert.deepEqual(exec.calls.map((c) => c.args.slice(0, 5)), [
    ["api", "--hostname", "github.com", "user"],
    ["api", "--hostname", "github.com", "--paginate", "repos/synthetic-org/relay/issues/12/comments?per_page=100"],
    ["api", "--hostname", "github.com", "-X", "POST"],
  ]);
  assert.ok(exec.calls.every((c) => c.file === "gh" && c.opts.cwd === repo.main));
  assert.equal(postedBody(exec.calls), printed, "the posted body is the printed text");
  assert.ok(exec.calls.every((c) => !c.args.some((a) => a.includes("Synthetic") || a.includes("Retries"))), "the body is never an argument");
  const after = openDb(path.join(home, "align.db"));
  assert.deepEqual(externalRows(after), [{
    channel: "github_pr", operation: "pr_comment", recipient_or_target: "synthetic-org/relay#12", subject_or_summary: "Align PR receipt", status: "sent",
    // The ledger keeps a link without its fragment (actions.ts cleans every receipt link).
    receipt_url: "https://github.com/synthetic-org/relay/pull/12", payload_sha256: sha(printed), mission_id: m.id, approved_by: null,
  }]);
  assert.deepEqual(after.prepare("SELECT bound_to FROM human_confirmations WHERE bound_to LIKE 'update_post_pr:%'").all().map((x) => ({ ...x })), [{ bound_to: "update_post_pr:synthetic-org/relay#12" }]);
  after.close();
  // GitHub refuses the write: exit 1, the reason, a failed row with no link.
  const refused = gh("", { write: { code: 1, stderr: "gh: HTTP 403 (synthetic)" } });
  // (A minute later: the same signed approval is never accepted twice.)
  const later = () => NOW + MIN;
  const f = await asTerminal(() => update(home, [m.id, "--for", "pr", "--post-pr", "12"], { personPresent: true, now: later, approvalPort: fakeApprovalPort({ now: later }), exec: refused, cwd: repo.main }));
  assert.equal(f.code, 1);
  assert.match(f.err, /^align: The receipt was not posted to pull request #12 of synthetic-org\/relay: .*GitHub refused this for the signed-in account/);
  const ledger = openDb(path.join(home, "align.db"));
  try {
    const rows = externalRows(ledger);
    assert.deepEqual(rows.map((x) => [x.status, x.receipt_url, x.recipient_or_target]), [["sent", "https://github.com/synthetic-org/relay/pull/12", "synthetic-org/relay#12"], ["failed", null, "synthetic-org/relay#12"]]);
  } finally {
    ledger.close();
  }
});

test("updateCommand --post-pr without a confirmation is refused and runs no gh; an agent, Windows and a folder with no GitHub remote are refused too", async () => {
  const { db, home, m } = seeded();
  db.close();
  const repo = relayRepo();
  const argv = [m.id, "--for", "pr", "--post-pr", "12"];
  // The person closes the approval window: the receipt was printed for them to read, nothing was posted or recorded.
  const exec = gh("");
  const port = fakeApprovalPort({ refuse: "cancelled" });
  const cancelled = await asTerminal(() => update(home, argv, { personPresent: true, approvalPort: port, exec, cwd: repo.main }));
  assert.equal(cancelled.code, 1);
  assert.match(cancelled.err, /^align: .*align update --post-pr/);
  assert.equal(port.requests.length, 1);
  assert.deepEqual(exec.calls, [], "no gh");
  // No approval key on this machine (nothing verifies): refused the same way.
  const unkeyed = await asTerminal(() => update(home, argv, { personPresent: true, approvalPort: fakeApprovalPort({ now: () => NOW }), verifier: fakeVerifier({ deviceId: null }), exec, cwd: repo.main }));
  assert.equal(unkeyed.code, 1);
  assert.equal(unkeyed.err, `align: ${needsKeyText("align update --post-pr")} The approval did not verify, so nothing changed. Run the command again.\n`);
  assert.deepEqual(exec.calls, []);
  // An agent: refused before anything is read or printed.
  const agent = await update(home, argv, { personPresent: false, approvalPort: fakeApprovalPort(), exec, cwd: repo.main });
  assert.deepEqual([agent.code, agent.out], [1, ""]);
  assert.match(agent.err, /^align: align update --post-pr can only be run by a person in their own terminal\./);
  // Windows has no approval key: refused before anything is printed.
  const win = await asTerminal(() => update(home, argv, { personPresent: true, approvalPort: fakeApprovalPort({ platform: "win32" }), exec, cwd: repo.main }));
  assert.deepEqual([win.code, win.out], [1, ""]);
  assert.equal(win.err, `align: ${windowsOverrideText("align update --post-pr")}\n`, "the Windows sentence, not a key prompt");
  // A folder whose git settings name no github.com repository: nothing asked, nothing run.
  const plainFolder = fs.realpathSync(tmpDir("align-mc-update-nogit-"));
  const nogitPort = fakeApprovalPort({ now: () => NOW });
  const nogit = await asTerminal(() => update(home, argv, { personPresent: true, approvalPort: nogitPort, exec, cwd: plainFolder }));
  assert.equal(nogit.code, 1);
  assert.match(nogit.err, /could not tell which GitHub repository this folder belongs to/);
  assert.deepEqual([nogitPort.requests.length, exec.calls.length], [0, 0]);
  const after = openDb(path.join(home, "align.db"));
  assert.deepEqual(externalRows(after), [], "no ledger row for a post that never ran");
  after.close();
  // githubRepoOf: gh's own choice first, then upstream, github and origin, then the only github.com remote.
  const cfg = (text: string) => {
    fs.writeFileSync(path.join(repo.gitDir, "config"), text);
    clearCommonDirCache();
    return githubRepoOf(repo.main);
  };
  assert.equal(cfg('[remote "origin"]\n\turl = https://github.com/synthetic-org/fork.git\n[remote "upstream"]\n\turl = https://github.com/synthetic-org/relay\n'), "synthetic-org/relay");
  assert.equal(cfg('[remote "origin"]\n\turl = https://github.com/synthetic-org/fork.git\n\tgh-resolved = base\n[remote "upstream"]\n\turl = https://github.com/synthetic-org/relay\n'), "synthetic-org/fork");
  assert.equal(cfg('[remote "mirror"]\n\turl = ssh://git@ssh.github.com:443/synthetic-org/relay.git\n'), "synthetic-org/relay");
  assert.equal(cfg('[remote "origin"]\n\turl = https://git.example.test/synthetic-org/relay.git\n'), null, "not github.com");
  assert.equal(githubRepoOf(plainFolder), null);
});

/** Two synthetic projects in one ledger: the fake relay checkout (synthetic-org/relay) and /synthetic/other-project. */
function twoProjects(): { home: string; env: NodeJS.ProcessEnv; repo: { main: string; gitDir: string }; db: Db; relayMission: string } {
  const root = fs.realpathSync(tmpDir("align-mc-audit-receipt-"));
  const userHome = path.join(root, "home");
  const home = path.join(userHome, ".align-local");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const repo = relayRepo(path.join(root, "code"));
  const db = openDb(path.join(home, "align.db"));
  const relayMission = String(seedMission(db, { title: "relay", repo_root: repo.main, git_branch: "main" }).mission_id);
  seedSession(db, { session_id: "ses_receipt_relay", mission_id: relayMission, repo_root: repo.main, cwd: repo.main, workstream_id: "relay@main", started_at: NOW - 3 * DAY, last_active_at: NOW - 2 * MIN });
  seedSession(db, { session_id: "ses_receipt_other", repo_root: "/synthetic/other-project", cwd: "/synthetic/other-project/src", workstream_id: "other-project@main", started_at: NOW - 3 * DAY, last_active_at: NOW - 3 * MIN });
  const row = (key: string, sid: string, repoRoot: string, ws: string, cost: number, ts: number) =>
    db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, workstream_id, repo_root, provider, model, query_source, cost_micros, pricing_basis, unpriced_reason)
                VALUES (?, ?, ?, 'claude-code', ?, ?, 'anthropic', 'claude-sonnet-4-5', 'main', ?, 'estimated', NULL)`).run(key, ts, sid, ws, repoRoot, cost);
  for (let d = 1; d <= 3; d++) {
    row(`rk_relay_${d}`, "ses_receipt_relay", repo.main, "relay@main", 410_000, NOW - d * DAY + HOUR);
    row(`rk_other_${d}`, "ses_receipt_other", "/synthetic/other-project", "other-project@main", 3_330_000, NOW - d * DAY + 2 * HOUR);
  }
  // Polling in both projects (a finding each): 12 waits in relay, 15 in the other project.
  const poll = { kind: "shell", target: "sleep 5", cmd_prefix: "sleep", is_test: 0, is_verify: 0, git_branch: "main" };
  for (let i = 0; i < 12; i++) seedEvent(db, { ...poll, session_id: "ses_receipt_relay", workstream_id: "relay@main", repo_root: repo.main, ts: NOW - HOUR + i * MIN });
  for (let i = 0; i < 15; i++) seedEvent(db, { ...poll, session_id: "ses_receipt_other", workstream_id: "other-project@main", repo_root: "/synthetic/other-project", ts: NOW - HOUR + i * MIN });
  return { home, env: { HOME: userHome, ALIGN_HOME: home }, repo, db, relayMission };
}

async function auditRun(p: { env: NodeJS.ProcessEnv }, argv: string[], deps: AuditCliDeps = {}): Promise<Ran> {
  const o = { out: "", err: "" };
  const io = { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) };
  const home = String(p.env.HOME);
  // No temp roots: the fake checkout lives in the system temp folder, and a real person's repository does not.
  const platform = { ...platformAdapter({ env: p.env, homedir: () => home }), tempRoots: () => [], tempRootOf: () => null };
  const code = await auditCommand(argv, p.env, { io, now: () => NOW, platform, verifier: fakeVerifier(), ...deps });
  return { code, ...o };
}

const OTHER = [/other-project/, /\/synthetic\//, /\$9\.99/, /\$10\.\d\d/, /\$11\.\d\d/, /temp\//];

test("align audit --pr-receipt and --rubric count only this repository's sessions: the other project's name, folder and cost are absent from the text and the posted body", async () => {
  const p = twoProjects();
  p.db.close();
  const all = await auditRun(p, ["--json"], { cwd: p.repo.main });
  assert.equal(all.code, 0, all.err);
  assert.ok(all.out.includes("other-project"), "the plain audit sees both projects");
  const receipt = await auditRun(p, ["--pr-receipt"], { cwd: p.repo.main });
  assert.equal(receipt.code, 0, receipt.err);
  assert.ok(receipt.out.startsWith(`${AUDIT_RECEIPT_MARKER}\n## Align audit: relay\n`), receipt.out);
  assert.ok(receipt.out.includes("$1.23 priced across 1 session."), receipt.out);
  assert.ok(receipt.out.trimEnd().endsWith(AUDIT_RECEIPT_FOOTER));
  assert.ok(receipt.out.includes("| relay | $1.23 | 100.0% | 1 |"), receipt.out);
  assert.ok(receipt.out.includes("- MEDIUM: relay: 12 sleep or wait commands in 1 session"), receipt.out);
  assert.ok(all.out.includes("15 sleep or wait commands"), "the other project's finding exists in the plain audit");
  for (const re of [...OTHER, ...NO_PATHS, /code\/relay/, /15 sleep/]) assert.doesNotMatch(receipt.out, re);
  assert.doesNotMatch(receipt.out, /[\u2013\u2014]/);
  // From a worktree folder of the same repository: the same sessions.
  const sub = path.join(p.repo.main, "src");
  fs.mkdirSync(sub);
  assert.equal((await auditRun(p, ["--pr-receipt"], { cwd: sub })).out, receipt.out);
  const rubric = await auditRun(p, ["--rubric"], { cwd: p.repo.main });
  assert.equal(rubric.code, 0, rubric.err);
  assert.deepEqual(rubric.out.split("\n").filter((l) => l.startsWith("#")), [
    "## Security and Ops Review: relay", "### Source-Verified", "### Agent-Reported (not checked by Align)", "### Unresolved",
  ]);
  assert.ok(rubric.out.includes("- MEDIUM: relay: 12 sleep or wait commands"), rubric.out);
  for (const re of [...OTHER, /code\/relay/, /15 sleep/]) assert.doesNotMatch(rubric.out, re);
  // --mission gives that mission's sessions from any folder.
  const byMission = await auditRun(p, ["--pr-receipt", "--mission", p.relayMission], { cwd: fs.realpathSync(tmpDir("align-mc-audit-elsewhere-")) });
  assert.equal(byMission.code, 0, byMission.err);
  assert.ok(byMission.out.includes("Counts only the agent sessions of this mission."), byMission.out);
  for (const re of OTHER) assert.doesNotMatch(byMission.out, re);
  // Posted: approval of the exact text for synthetic-org/relay#7, then gh, then a sent row with no mission.
  const port = fakeApprovalPort({ now: () => NOW });
  const exec = gh("");
  const posted = await asTerminal(() => auditRun(p, ["--pr-receipt", "--post-pr", "7"], { cwd: p.repo.main, personPresent: true, approvalPort: port, exec }));
  assert.equal(posted.code, 0, posted.err);
  assert.equal(posted.out, `${receipt.out}Posted to pull request #7 of synthetic-org/relay (new comment): https://github.com/synthetic-org/relay/pull/12#issuecomment-99\n`);
  const body = postedBody(exec.calls)!;
  assert.equal(body, receipt.out);
  for (const re of OTHER) assert.doesNotMatch(body, re);
  assert.equal(port.requests[0].what, relaxWhat("cli_override", { command: "audit_post_pr", target: "synthetic-org/relay#7", sha256: sha(body) }));
  const db = openDb(path.join(p.home, "align.db"));
  assert.deepEqual(externalRows(db).map((x) => [x.status, x.recipient_or_target, x.subject_or_summary, x.mission_id, x.payload_sha256]), [["sent", "synthetic-org/relay#7", "Align PR receipt", null, sha(body)]]);
  db.close();
  // The rubric posted carries the audit marker first, so it replaces the same sticky comment.
  const rubricPost = gh(commentsOf([{ id: 41, login: "sample-bot", created_at: "2026-11-20T10:30:00Z", head: `${AUDIT_RECEIPT_MARKER}\n## Align audit` }]));
  const r2 = await asTerminal(() => auditRun(p, ["--rubric", "--post-pr", "7"], { cwd: p.repo.main, personPresent: true, approvalPort: fakeApprovalPort({ now: () => NOW }), exec: rubricPost }));
  assert.equal(r2.code, 0, r2.err);
  assert.ok(r2.out.startsWith(`${AUDIT_RECEIPT_MARKER}\n## Security and Ops Review: relay\n`), r2.out);
  assert.deepEqual(rubricPost.calls.at(-1)!.args.slice(0, 6), ["api", "--hostname", "github.com", "-X", "PATCH", "repos/synthetic-org/relay/issues/comments/41"]);
});

test("align audit --cold --pr-receipt or --rubric with no ledger exits 1: no ledger knows this repository's sessions, so nothing could be counted", async () => {
  const root = fs.realpathSync(tmpDir("align-mc-audit-noledger-"));
  const userHome = path.join(root, "home");
  const home = path.join(userHome, ".align-local");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const repo = relayRepo(path.join(root, "code"));
  const p = { env: { HOME: userHome, ALIGN_HOME: home } };
  const exec = gh("");
  for (const argv of [["--cold", "--pr-receipt"], ["--cold", "--rubric"], ["--cold", "--pr-receipt", "--post-pr", "7"]]) {
    const r = await asTerminal(() => auditRun(p, argv, { cwd: repo.main, personPresent: true, approvalPort: fakeApprovalPort({ now: () => NOW }), exec }));
    assert.deepEqual(r, { code: 1, out: "", err: `align audit: ${AUDIT_RECEIPT_NEEDS_LEDGER}\n` }, argv.join(" "));
  }
  assert.equal(exec.calls.length, 0, "gh never ran");
  assert.equal(fs.existsSync(path.join(home, "align.db")), false, "no ledger was made");
  // The plain cold audit still runs without a ledger.
  assert.equal((await auditRun(p, ["--cold"], { cwd: repo.main })).code, 0);
});

test("align audit --pr-receipt: a blocked term exits 3 with nothing printed or posted; a term only the other project holds does not stop it; outside a repository exits 2", async () => {
  const p = twoProjects();
  // A term only the other project's text would hold: absent from this receipt, so it prints.
  addBoundary(p.db, "deny_outbound_terms", { terms: ["other-project"] }, "block", "human_cli", MC_T0);
  p.db.close();
  const fine = await auditRun(p, ["--pr-receipt"], { cwd: p.repo.main });
  assert.equal(fine.code, 0, fine.err);
  // A term in this repository's name: refused before anything is printed, asked or run.
  const db = openDb(path.join(p.home, "align.db"));
  addBoundary(db, "deny_outbound_terms", { terms: ["Relay", "Hidden Synthetic Term"] }, "approve", "human_cli", MC_T0);
  db.close();
  const port = fakeApprovalPort({ now: () => NOW });
  const exec = gh("");
  for (const argv of [["--pr-receipt"], ["--rubric"], ["--pr-receipt", "--post-pr", "7"]]) {
    const r = await asTerminal(() => auditRun(p, argv, { cwd: p.repo.main, personPresent: true, approvalPort: port, exec }));
    assert.equal(r.code, 3, argv.join(" "));
    assert.equal(r.out, "", argv.join(" "));
    assert.match(r.err, /^align: This (receipt|review) mentions a blocked term \("Relay"\)\. Nothing was printed or posted\./, r.err);
    assert.ok(!r.err.includes("Hidden Synthetic Term") && !r.err.includes("other-project"));
  }
  assert.deepEqual([port.requests.length, exec.calls.length], [0, 0], "nothing asked, gh never ran");
  const red = await auditRun(p, ["--pr-receipt", "--redact-blocked"], { cwd: p.repo.main });
  assert.equal(red.code, 0, red.err);
  assert.ok(red.out.includes("## Align audit: [removed]"), red.out);
  // Outside a git repository and without --mission.
  const outside = await auditRun(p, ["--pr-receipt"], { cwd: fs.realpathSync(tmpDir("align-mc-audit-outside-")) });
  assert.deepEqual(outside, { code: 2, out: "", err: `align audit: ${AUDIT_NOT_IN_REPO}\n` });
  assert.equal(AUDIT_NOT_IN_REPO, "Run this inside the repository the pull request belongs to, or pass --mission <id>.");
  // Usage: --post-pr needs a receipt, --json is not one, and an agent may not post.
  assert.equal((await auditRun(p, ["--post-pr", "7"], { cwd: p.repo.main })).code, 2);
  assert.equal((await auditRun(p, ["--pr-receipt", "--json"], { cwd: p.repo.main })).code, 2);
  const agent = await auditRun(p, ["--pr-receipt", "--post-pr", "7"], { cwd: p.repo.main, personPresent: false, exec });
  assert.deepEqual([agent.code, agent.out], [1, ""]);
  assert.match(agent.err, /^align: align audit --post-pr can only be run by a person in their own terminal\./);
  assert.equal(exec.calls.length, 0);
  // Windows has no approval key: refused with its own sentence before anything is printed, and no gh runs.
  const winPort = fakeApprovalPort({ platform: "win32" });
  const win = await asTerminal(() => auditRun(p, ["--pr-receipt", "--post-pr", "7"], { cwd: p.repo.main, personPresent: true, approvalPort: winPort, exec }));
  assert.deepEqual(win, { code: 1, out: "", err: `align: ${windowsOverrideText("align audit --post-pr")}\n` });
  assert.deepEqual([exec.calls.length, winPort.requests.length], [0, 0]);
});

test("repoSessionIds: sessions whose folder has this git common dir, and those filed under the repository's missions; none for other folders", () => {
  const p = twoProjects();
  const common = fs.realpathSync(p.repo.gitDir);
  assert.deepEqual(repoSessionIds(p.db, common), ["ses_receipt_relay"]);
  // A removed worktree's session is still the repository's when its mission key names the common dir.
  const key = repoMissionKey(common, "", "feature-x");
  seedMission(p.db, { mission_id: key.mission_id, title: "relay feature-x", repo_root: "/synthetic/gone-worktree", git_branch: "feature-x" });
  seedSession(p.db, { session_id: "ses_receipt_gone", mission_id: key.mission_id, repo_root: "/synthetic/gone-worktree", git_branch: "feature-x", workstream_id: "gone@feature-x" });
  assert.deepEqual(repoSessionIds(p.db, common), ["ses_receipt_gone", "ses_receipt_relay"]);
  assert.deepEqual(repoSessionIds(p.db, "/synthetic/not-a-repo/.git"), []);
  p.db.close();
});

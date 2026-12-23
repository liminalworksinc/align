// Align 0.3.2: follow-ups from the live 0.3.1 audit. All sessions, repos, commands and outputs here are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { put, tmpDb, tmpHome, T0 } from "./helpers.ts";
import { commandPrefix, commandWords, endsInMatchFilter, judgeCheck } from "../../src/supervision/engine/commands.ts";
import { checkLabel } from "../../src/supervision/engine/status.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { brief, fitBudget, sinceLastBrief } from "../../src/supervision/engine/brief.ts";
import { headCommit } from "../../src/supervision/engine/outcomes.ts";
import { MIN } from "../../src/supervision/time.ts";

// ---- 1. A real failure behind a pipe stays an error -----------------------------------------------------------------

test("a masked check's error is downgraded only when a trailing match filter may simply have matched nothing", () => {
  const remote = "ssh -o BatchMode=yes box 'cd /synthetic/build && ctest 2>&1 | tail -4'";
  assert.equal(judgeCheck(remote, "error", "Exit code 255\nssh: connect to host box port 22: Operation timed out").status, "error");
  assert.equal(judgeCheck("npm test 2>&1 | tail -5", "error", "").status, "error");
  assert.equal(judgeCheck("npm test 2>&1 | grep FAIL", "error", "").status, "unconfirmed");
  assert.equal(judgeCheck("npm test 2>&1 | grep FAIL", "error", "bash: npm: command not found").status, "error");
  assert.equal(judgeCheck("ssh box 'pytest -q | grep -E \"failed|error\"'", "error", "").status, "unconfirmed");
  assert.equal(endsInMatchFilter("pytest | grep x | head -3"), false);
  assert.equal(endsInMatchFilter("pytest | head -3 | grep x"), true);
});

// ---- 3. Labels and prefixes -----------------------------------------------------------------------------------------

test("redirections are not words of a command; ssh prefixes and labels name the host, never an option value", () => {
  assert.deepEqual(commandWords("ctest 2>&1"), ["ctest"]);
  assert.deepEqual(commandWords("pytest -q > out.log 2>/dev/null"), ["pytest", "-q"]);
  assert.equal(checkLabel("ssh -o BatchMode=yes gatech-box 'cd /synthetic/build && ctest 2>&1 | tail -4'"), "ctest on gatech-box");
  assert.equal(commandPrefix("ssh -o BatchMode=yes -p 2222 dev@gatech-box 'ctest'"), "ssh gatech-box");
  assert.equal(commandPrefix("ssh -n gatech-box uptime"), "ssh gatech-box");
  assert.equal(commandPrefix("npm test 2>&1 | tail"), "npm test");
});

// ---- 2. Crowded wide briefs keep the latest output of the busiest projects ------------------------------------------

test("a crowded wide brief (12 groups, attention, since_last_brief) drops counts, projections and quiet projects before latest output", () => {
  const env = (src: string, n: number) => `<untrusted-text source="${src}">${"x".repeat(n)}</untrusted-text>`;
  const group = (i: number) => ({
    id: `synthetic-project-${i}`, workstreams: [`synthetic-project-${i}@main`],
    narrative: `Check passed: 1 live session, 10 files edited, 226 commands (1 failed) in 15 work spans, last 1m ago; npm test passed 14m ago, after the last edit; latest check output: "${"o".repeat(80)}".`,
    projection: "npm test passed after the last edit; still working", latest_pivot: env("user_prompt", 140), verification_state: "check_passed",
    sessions: { total: 1, live: 1 }, actual_work: { file_edits: 13, shell: 221, shell_failed: 1, git: 5, subagent_spawn: 2 },
    spend: { usd: 16.2259, requests: 238 }, max_context_tokens: 261176, latest_output: env("assistant_output", 240),
  });
  const o: any = {
    window: { label: "2h", from: "2026-11-25T19:00:00.000Z", to: "2026-11-25T21:00:00.000Z" }, generated_at: "2026-11-25T21:00:00.000Z",
    summary: { filler: "s".repeat(420) }, since_last_brief: { since: "2026-11-25T20:00:00.000Z", went_idle: Array.from({ length: 5 }, (_, i) => ({ session_id: `synthetic-${i}`, workstream_id: `w${i}@main` })) },
    attention: Array.from({ length: 6 }, (_, i) => ({ type: "spend_spike", severity: "medium", ts: "2026-11-25T20:00:00.000Z", session_id: `synthetic-${i}`, detail: { peak_30m_usd: 30, threshold_usd: 25 } })),
    workstreams: Array.from({ length: 12 }, (_, i) => group(i)), workstreams_more: 2,
  };
  fitBudget(o, 12_000);
  const trims = o.trimmed_to_fit as string[];
  assert.ok(JSON.stringify(o).length <= 12_000);
  assert.ok(!trims.includes("latest_output<=0"), JSON.stringify(trims));
  assert.ok(o.workstreams.length >= 8 && o.workstreams.every((g: any) => g.latest_output), JSON.stringify(trims));
  assert.ok(trims.indexOf("actual_work<=0") < trims.indexOf("workstreams<=10") || !trims.includes("workstreams<=10"));
});

test("a real wide brief over 14 busy projects stays within budget and keeps workers' latest output", () => {
  const { db } = tmpDb();
  const now = T0 + 60 * MIN;
  for (let p = 0; p < 14; p++) {
    const s = `synthetic-s${p}`;
    const repo = `/synthetic/projects/project-${p}`;
    for (let i = 0; i < 6; i++) put(db, { at: T0 + p * MIN + i, session_id: s, repo_root: repo, kind: "file_edit", target: `${repo}/src/f${i}.ts` });
    for (let i = 0; i < 4; i++) put(db, { at: T0 + 30 * MIN + p + i, session_id: s, repo_root: repo, kind: "shell", target: "npm test", status: i ? "ok" : "error" });
    db.prepare("UPDATE sessions SET status = 'active', latest_user_prompt = ?, latest_user_prompt_at = ?, session_goal = ?, last_assistant_summary = ?, last_assistant_at = ?, context_tokens = ? WHERE session_id = ?")
      .run(`Synthetic pivot ${p}: ${"p".repeat(250)}`, T0, `Synthetic goal ${p}: ${"g".repeat(250)}`, `Synthetic reply ${p}: ${"r".repeat(560)}`, T0 + 40 * MIN, 200_000 + p, s);
  }
  sinceLastBrief(db, "synthetic-viewer", T0);
  const b = brief(db, { window: "2h", viewer: "synthetic-viewer", group_by: "workstream" }, now) as any;
  assert.ok(JSON.stringify(b).length <= 12_000, `${JSON.stringify(b).length}`);
  assert.ok(!(b.trimmed_to_fit ?? []).includes("latest_output<=0"), JSON.stringify(b.trimmed_to_fit));
  assert.ok(b.workstreams.length >= 8);
  assert.ok(b.workstreams.every((g: any) => g.latest_output), JSON.stringify(b.trimmed_to_fit));
});

// ---- 4. Commits made quietly (`git commit -q`) are milestones ----------------------------------------------------------

function gitRepo(): string {
  const dir = fs.realpathSync(tmpHome());
  const repo = path.join(dir, "synthetic-repo");
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
  const g = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore", env });
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "f.txt"), "x");
  g("add", "f.txt");
  g("commit", "-q", "-m", "Synthetic: first commit");
  return repo;
}

test("a quiet git commit (no output) is recorded from the repository's new HEAD and shows in since_last_brief", () => {
  const repo = gitRepo();
  const { db } = tmpDb();
  const now = Date.now();
  sinceLastBrief(db, "v", now - MIN);
  const r = ingestEvent(db, { ts: now, session_id: "c1", harness: "claude-code", cwd: "/synthetic/elsewhere", kind: "git", target: `cd ${repo} && git commit -q -m "Synthetic: first commit"`, status: "ok", output: "" }, now);
  const span = db.prepare("SELECT git_milestones_json, milestone_at FROM exec_spans WHERE span_id = ?").get(r.span_id) as any;
  const ms = JSON.parse(span.git_milestones_json);
  assert.deepEqual([ms.length, ms[0].subject, ms[0].branch, ms[0].sha.length], [1, "Synthetic: first commit", "main", 40]);
  const delta = sinceLastBrief(db, "v", now + 1) as any;
  assert.equal(delta.commits.length, 1);
  // Codex's unconfirmed commits count too; a commit read long after it was made never credits today's HEAD.
  const late = ingestEvent(db, { ts: now + 3_600_000, session_id: "c2", harness: "codex", kind: "git", target: `git -C ${repo} commit -q -m late`, status: "unconfirmed" }, now + 3_600_000);
  assert.equal((db.prepare("SELECT git_milestones_json FROM exec_spans WHERE span_id = ?").get(late.span_id) as any).git_milestones_json, null);
  assert.equal(headCommit(repo, now + 3_600_000), null);
  const cx = ingestEvent(db, { ts: now + 2, session_id: "c3", harness: "codex", kind: "git", target: `git -C ${repo} commit -q -m x`, status: "unconfirmed" }, now + 2);
  assert.ok((db.prepare("SELECT git_milestones_json FROM exec_spans WHERE span_id = ?").get(cx.span_id) as any).git_milestones_json);
});

test("a failed commit is never a milestone; printed commit lines still win over HEAD", () => {
  const repo = gitRepo();
  const { db } = tmpDb();
  const now = Date.now();
  const failed = ingestEvent(db, { ts: now, session_id: "f1", harness: "claude-code", kind: "git", target: `cd ${repo} && git commit -q -m nothing`, status: "error", output: "nothing to commit" }, now);
  assert.equal((db.prepare("SELECT git_milestones_json FROM exec_spans WHERE span_id = ?").get(failed.span_id) as any).git_milestones_json, null);
  const printed = ingestEvent(db, { ts: now, session_id: "p1", harness: "claude-code", kind: "git", target: "git commit -m 'Synthetic printed'", status: "ok", output: "[main abc1234] Synthetic printed\n 1 file changed, 1 insertion(+)" }, now);
  const ms = JSON.parse((db.prepare("SELECT git_milestones_json FROM exec_spans WHERE span_id = ?").get(printed.span_id) as any).git_milestones_json);
  assert.deepEqual([ms[0].sha, ms[0].stat], ["abc1234", "1 file changed, 1 insertion(+)"]);
});

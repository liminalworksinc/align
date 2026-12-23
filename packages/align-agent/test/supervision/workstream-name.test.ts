// Two different repositories whose folders share a name keep separate ids; the first one keeps the plain name.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { blockRuleMayApply } from "../../src/supervision/block-rules.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { writeBlockRecord } from "../../src/supervision/engine/block-record.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { addGuardrail, checkGuardrails, listGuardrails } from "../../src/supervision/engine/guardrails.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { drain, steer } from "../../src/supervision/engine/mailbox.ts";
import { bind, classifyPass, createProject } from "../../src/supervision/engine/projects.ts";
import { watchOnce } from "../../src/supervision/workers/watcher.ts";
import { fakeRepo, T0, tmpDb } from "./helpers.ts";

const work = (db: Db, session_id: string, cwd: string, at = T0, target = "git push origin main") =>
  ingestEvent(db, { ts: at, session_id, harness: "synthetic-test", cwd, kind: "git", tool_name: "Bash", target, status: "ok" }, at);
const idOf = (db: Db, s: string) => (db.prepare("SELECT workstream_id FROM sessions WHERE session_id = ?").get(s) as { workstream_id: string }).workstream_id;
const noPush = (target_id: string) => ({ scope: "workstream" as const, target_id, enforcement: "block" as const, rule_type: "deny_git_push" as const });

/** A linked worktree of `repo` in its own parent folder, with the folder name `name`. */
function worktree(repo: string, name: string, branch: string): string {
  const root = path.join(path.dirname(fakeRepo("unused", branch)), name);
  const gitDir = path.join(repo, ".git", "worktrees", name);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
  fs.writeFileSync(path.join(gitDir, "commondir"), "../..\n");
  fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitDir}\n`);
  return root;
}

test("two repositories with one folder name and branch share neither work, projects, rules nor steering", async () => {
  const { db } = tmpDb();
  const [a, b] = [fakeRepo("website", "main"), fakeRepo("website", "main")];
  work(db, "a1", a);
  addGuardrail(db, noPush("website@main"));
  const second = work(db, "b1", b);
  assert.equal(idOf(db, "a1"), "website@main");
  assert.match(idOf(db, "b1"), /^website~[0-9a-f]{8}@main$/);
  assert.equal(second.guardrail?.decision, "allow", "a rule on the first repository says nothing about the second");
  assert.equal(work(db, "a1", a, T0 + 1000).guardrail?.decision, "deny");
  steer(db, { target: { workstream_id: "website@main" }, mode: "next_turn", message: "for the first repository" }, T0 + 2000);
  const got = (s: string) => drain(db, s, ["next_turn"], "test", T0 + 3000).length;
  assert.deepEqual([got("b1"), got("a1")], [0, 1]);
  const groups = (brief(db, { window: "1h", group_by: "workstream" }, T0 + 4000) as any).workstreams;
  assert.equal(groups.length, 2);
  await classifyPass(db, { env: {}, maxCallsPerDay: 0 } as never, T0 + 5000, false);
  assert.equal((brief(db, { window: "1h", group_by: "project" }, T0 + 6000) as any).workstreams.length, 2);
});

test("ids stay put after a restart, when the first repository goes quiet, and in the watcher", () => {
  const { db, home } = tmpDb();
  const [a, b] = [fakeRepo("website", "main"), fakeRepo("website", "main")];
  work(db, "a1", a);
  work(db, "b1", b);
  const other = idOf(db, "b1");
  db.prepare("DELETE FROM sessions WHERE session_id = 'a1'").run(); // the first repository has long been quiet
  db.close();
  const again = openDb(path.join(home, "align.db"));
  work(again, "b2", b, T0 + 90 * 86_400_000);
  work(again, "a2", a, T0 + 90 * 86_400_000);
  assert.deepEqual([idOf(again, "b2"), idOf(again, "a2")], [other, "website@main"]);
  again.prepare("UPDATE sessions SET status = 'active'").run();
  watchOnce(again);
  assert.deepEqual([idOf(again, "b2"), idOf(again, "a2")], [other, "website@main"]);
});

test("linked worktrees of one repository share an id even when their folders have one name", () => {
  const { db } = tmpDb();
  const main = fakeRepo("website", "main");
  work(db, "m", main);
  work(db, "w1", worktree(main, "website", "main"));
  assert.equal(idOf(db, "w1"), "website@main");
});

test("a repository that shared the plain name before keeps the rules that covered it and its project", () => {
  const { db } = tmpDb();
  const [a, b] = [fakeRepo("website", "main"), fakeRepo("website", "main")];
  work(db, "a1", a);
  // The ledger as an earlier version left it: both repositories under one id.
  db.prepare("INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, started_at, last_active_at) VALUES ('b1','synthetic-test','native',?,'main','website@main',?,?,?)").run(b, b, T0 + 1, T0 + 1);
  db.prepare("DELETE FROM meta WHERE key LIKE 'workstream_name:%'").run();
  addGuardrail(db, noPush("website@main"));
  createProject(db, { project_id: "client-x", label: "Client X", description: "Synthetic." }, "human");
  bind(db, "website@main", "client-x", "human", null);
  const r = work(db, "b1", b, T0 + 5000);
  assert.equal((db.prepare("SELECT project_id FROM workstream_projects WHERE workstream_id = ?").get(r.workstream_id) as any)?.project_id, "client-x");
  assert.match(r.workstream_id, /^website~/);
  assert.equal(r.guardrail?.decision, "deny", "still refused after the split");
  assert.equal(work(db, "a1", a, T0 + 6000).guardrail?.decision, "deny");
  work(db, "b1", b, T0 + 7000);
  assert.equal(listGuardrails(db).length, 2, "copied once");
});

test("a repository that moved keeps the plain name and its rules", () => {
  const { db } = tmpDb();
  const a = fakeRepo("website", "main");
  work(db, "a1", a);
  addGuardrail(db, noPush("website@main"));
  const moved = path.join(path.dirname(fakeRepo("unused", "main")), "website");
  fs.renameSync(a, moved);
  assert.equal(work(db, "a2", moved, T0 + 10_000).guardrail?.decision, "deny");
});

test("with the service stopped, a hook still asks about a rule on the second repository", () => {
  const { db, home } = tmpDb();
  const [a, b] = [fakeRepo("website", "main"), fakeRepo("website", "main")];
  work(db, "a1", a);
  work(db, "b1", b);
  addGuardrail(db, noPush(idOf(db, "b1")));
  writeBlockRecord(db, home, T0);
  assert.equal(blockRuleMayApply(home, "a-new-session", [b]), true);
  assert.equal(checkGuardrails(db, { session_id: "x", workstream_id: idOf(db, "b1"), repo_root: b, harness: "h", model: null, kind: "git", tool_name: "Bash", target: "git push" }).decision, "deny");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { put, tmpDb, T0 } from "./helpers.ts";
import { addGuardrail, checkGuardrails, listGuardrails, removeGuardrail } from "../../src/supervision/engine/guardrails.ts";
import { isGitPush, commandPrefix, isTestCommand } from "../../src/supervision/engine/commands.ts";
import { brief } from "../../src/supervision/engine/brief.ts";

const base = { session_id: "s1", workstream_id: "repo@main", repo_root: "/synthetic/repo", harness: "synthetic-test" };

test("git push detection handles options, chains and wrappers, and ignores look-alikes", () => {
  for (const c of ["git push", "git push origin main", "git -C ../x push -f", "cd /r && git push", "FOO=1 git push", "sudo git -c a=b push", "npm test; git push --tags"]) {
    assert.ok(isGitPush(c), c);
  }
  for (const c of ["git status", "echo git push", "git pushx", "git log --grep push", "gh pr create"]) assert.ok(!isGitPush(c), c);
});

test("command prefix and test detection", () => {
  assert.equal(commandPrefix("cd /r && FOO=1 npm test -- --watch"), "npm test");
  assert.equal(commandPrefix("pytest -x tests/a.py"), "pytest tests/a.py");
  assert.equal(commandPrefix("/usr/bin/make"), "make");
  for (const c of ["npm test", "pnpm run test:unit", "pytest", "go test ./...", "cargo test", "node --test test/*.ts", "npx vitest run"]) assert.ok(isTestCommand(c), c);
  for (const c of ["npm run build", "ls tests", "cat test.txt"]) assert.ok(!isTestCommand(c), c);
});

test("block guardrail denies a matching event; observe only reports it", () => {
  const { db } = tmpDb();
  addGuardrail(db, { scope: "workstream", target_id: "repo@main", enforcement: "block", rule_type: "deny_git_push", label: "no pushes" });
  addGuardrail(db, { scope: "repo", target_id: "/synthetic/repo", enforcement: "observe", rule_type: "deny_cmd_pattern", rule_spec: { pattern: "rm\\s+-rf", match: "regex" } });
  const push = checkGuardrails(db, { ...base, kind: "shell", target: "git push origin main" });
  assert.equal(push.decision, "deny");
  assert.equal(push.reason, "no pushes: git push is denied by guardrail");
  const rm = checkGuardrails(db, { ...base, kind: "shell", target: "rm -rf build" });
  assert.equal(rm.decision, "allow");
  assert.equal(rm.matches.length, 1);
  assert.equal(rm.matches[0].enforcement, "observe");
  // Out of scope: another workstream and repo.
  const other = checkGuardrails(db, { ...base, workstream_id: "other@main", repo_root: "/synthetic/other", kind: "shell", target: "git push" });
  assert.equal(other.matches.length, 0);
});

test("path globs match absolute and repo-relative paths, for the configured ops", () => {
  const { db } = tmpDb();
  addGuardrail(db, { scope: "session", target_id: "s1", enforcement: "block", rule_type: "deny_path_glob", rule_spec: { globs: ["**/.env*", "migrations/**"] } });
  assert.equal(checkGuardrails(db, { ...base, kind: "file_edit", target: "/synthetic/repo/.env.local" }).decision, "deny");
  assert.equal(checkGuardrails(db, { ...base, kind: "file_edit", target: "/synthetic/repo/migrations/001.sql" }).decision, "deny");
  assert.equal(checkGuardrails(db, { ...base, kind: "file_read", target: "/synthetic/repo/.env" }).decision, "allow"); // ops default to edit
  assert.equal(checkGuardrails(db, { ...base, kind: "file_edit", target: "/synthetic/repo/src/a.ts" }).decision, "allow");
});

test("harness/model rules, intent notes, and push remote/branch filters", () => {
  const { db } = tmpDb();
  addGuardrail(db, { scope: "repo", target_id: "/synthetic/repo", enforcement: "block", rule_type: "deny_harness_or_model", rule_spec: { models: ["synthetic-model-x"] } });
  addGuardrail(db, { scope: "repo", target_id: "/synthetic/repo", rule_type: "intent_note", rule_spec: { note: "Stay inside src/parser." } });
  addGuardrail(db, { scope: "repo", target_id: "/synthetic/repo", enforcement: "block", rule_type: "deny_git_push", rule_spec: { branches: ["main", "release/*"] } });
  const r = checkGuardrails(db, { ...base, model: "synthetic-model-x", kind: "file_read", target: "/a" });
  assert.equal(r.decision, "deny");
  assert.deepEqual(r.notes.map((n) => n.note), ["Stay inside src/parser."]);
  assert.equal(checkGuardrails(db, { ...base, kind: "shell", target: "git push origin feature/x" }).decision, "allow");
  assert.equal(checkGuardrails(db, { ...base, kind: "shell", target: "git push origin release/1.2" }).decision, "deny");
});

test("invalid specs are rejected; remove deactivates", () => {
  const { db } = tmpDb();
  assert.throws(() => addGuardrail(db, { scope: "repo", target_id: "/r", rule_type: "deny_cmd_pattern", rule_spec: { pattern: "(", match: "regex" } }));
  assert.throws(() => addGuardrail(db, { scope: "repo", target_id: "/r", rule_type: "deny_path_glob", rule_spec: {} }));
  assert.throws(() => addGuardrail(db, { scope: "team" as any, target_id: "/r", rule_type: "deny_git_push" }));
  const g = addGuardrail(db, { scope: "repo", target_id: "/r", rule_type: "deny_git_push" });
  assert.equal(listGuardrails(db).length, 1);
  assert.ok(removeGuardrail(db, g.guardrail_id));
  assert.equal(listGuardrails(db).length, 0);
});

test("ingested events record guardrail hits once per call and surface a guardrail_violation", () => {
  const { db } = tmpDb();
  addGuardrail(db, { scope: "repo", target_id: "/synthetic/repo", enforcement: "observe", rule_type: "deny_git_push", label: "watch pushes" });
  const a = put(db, { at: T0, kind: "shell", target: "git push", status: "started", call_id: "c1" });
  put(db, { at: T0 + 100, kind: "shell", target: "git push", status: "ok", call_id: "c1" });
  assert.equal(a.guardrail?.matches.length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM guardrail_hits").get().n, 1);
  // A hook-denied event records a "blocked" decision.
  put(db, { at: T0 + 200, kind: "shell", target: "git push -f", status: "denied", call_id: "c2" });
  const b = brief(db, { window: "2h", group_by: "workstream" }, T0 + 1000) as any;
  const v = b.attention.find((x: any) => x.type === "guardrail_violation");
  assert.equal(v.detail.hits, 2);
  assert.equal(v.detail.label, '<untrusted-text source="label">watch pushes</untrusted-text>');
  assert.match(v.detail.last_target, /^<untrusted-text source="exec_log">git push -f<\/untrusted-text>$/);
});

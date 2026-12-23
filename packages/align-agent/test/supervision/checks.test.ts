// What a passing check stands on (F1): a run that checked nothing is no check, a linter is shown as a linter, a
// narrower pass never hides a wider failure, and the check command a person chose is the only one that counts. With
// several checkouts (F3) the one that needs the person most is shown, with counts. All sessions, commands, files and
// outputs are SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN, put, T0, tmpDb } from "./helpers.ts";
import { statusFields, verificationFor } from "../../src/supervision/engine/status.ts";
import { plain } from "../../src/supervision/brief-cli.ts";
import { judgeCheck } from "../../src/supervision/engine/commands.ts";
import { noTestsRan } from "../../src/supervision/engine/check-words.ts";
import { buildHandoff } from "../../src/supervision/engine/handoff.ts";
import { gatherUpdateFacts, missionWhere, renderCofounder } from "../../src/supervision/engine/updates.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { missionIdFor, seedMission } from "./mc-support/fixtures.ts";

const ALL = { sql: "1 = 1", args: [] };
const day = (now: number) => ({ label: "24h", from: now - 24 * 60 * MIN, to: now + 1 });

/** One session's work, a minute apart: `edit()` changes a file, `run()` is a finished command. */
function work(o: { db?: Db; root?: string; branch?: string; session_id?: string; at?: number } = {}) {
  const db = o.db ?? tmpDb().db;
  const session_id = o.session_id ?? "w";
  const root = o.root ?? "/synthetic/repo";
  let at = o.at ?? T0;
  const step = () => ({ at: (at += MIN), session_id, repo_root: root, git_branch: o.branch ?? "main" });
  const w = {
    db, session_id,
    now: () => at + MIN,
    edit: (file = "src/a.ts") => (put(db, { ...step(), kind: "file_edit", target: `${root}/${file}` }), w),
    run: (cmd: string, exit = 0, output = "") => (put(db, { ...step(), kind: "shell", target: cmd, status: exit ? "error" : "ok", exit_code: exit, output }), w),
    state: (where = ALL) => verificationFor(db, where, day(w.now()), w.now()),
    line: (where = ALL) => plain(statusFields(db, where, day(w.now()), w.now(), 1, 1).narrative),
  };
  return w;
}
const at = (w: ReturnType<typeof work>) => [w.state().state, w.state().last_check?.command ?? null];

/** A mission for the session, with a check command and who chose it. */
function mission(db: Db, session_id: string, verify_cmd: string | null, by: string | null): string {
  const id = missionIdFor(`checks:${session_id}`);
  seedMission(db, { mission_id: id, title: "relay-refactor", repo_root: "/synthetic/repo", verify_cmd, verify_cmd_set_by: by, verify_cmd_proof_id: by?.startsWith("human") ? "cf_synthetic" : null, updated_at: T0 });
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = ?").run(id, session_id);
  return id;
}

test("a command that only describes itself, lists or collects checked nothing", () => {
  for (const [cmd, output] of [
    ["npx tsc --version", "Version 5.9.2"], ["pytest --version", "pytest 8.3.2"], ["pytest --collect-only", "87 tests collected in 0.10s"], ["pytest --co -q tests", "tests/test_a.py::test_b"],
    ["npx jest --listTests", "/synthetic/a.test.ts"], ["npx vitest list", "a > b"], ["make -n test", "pytest"], ["npx eslint --help", "eslint [options]"], ["cargo test --help", ""], ["go test -list . ./...", "TestA"],
    ["ruff format .", "3 files reformatted"], ["npm test -- --help", "usage"], ["cd web && npx tsc --showConfig", "{}"], ["playwright test --list", "Total: 4 tests"],
  ] as const) {
    const w = work().edit().run(cmd, 0, output);
    assert.deepEqual([w.state().state, w.state().last_check, w.state().open_check], ["unverified", null, null], cmd);
    assert.match(w.line(), /; no test, build or type check after the edits\.$/, cmd);
  }
  // The same programs, checking.
  for (const cmd of ["npx tsc --noEmit", "pytest -q", "npx jest", "make test", "cargo test", "go test ./...", "npm run build"]) {
    assert.deepEqual(at(work().edit().run(cmd, 0, "ok"))[0], "check_passed", cmd);
  }
});

test("a test run that ran no tests is neither a pass nor a failure, and is named", () => {
  for (const [cmd, output, exit] of [
    ["npm test", "\nNo tests found, exiting with code 0\n", 0], ["npx vitest run --passWithNoTests nothing", "No test files found, exiting with code 0", 0], ["npm test", "No tests found, exiting with code 1", 1],
    ["pytest -k nothing", "collected 40 items / 40 deselected / 0 selected\n==== 40 deselected in 0.1s ====\nno tests ran in 0.12s", 5], ["go test ./...", "?   \tsynthetic/a\t[no test files]", 0],
    ["cargo test nothing", "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 12 filtered out", 0],
    ["node --test test/none.test.ts", "ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0", 0],
  ] as const) {
    const w = work().edit().run(cmd, exit, output);
    assert.equal(w.state().state, "unverified", `${cmd}: ${output}`);
    assert.equal(w.state().last_check, null, cmd);
    assert.equal(w.state().open_check?.why, "no_tests", cmd);
    assert.match(w.line(), /; no test, build or type check result after the edits; .*ran no tests 1m ago\.$/, cmd);
  }
  // Tests that did not run answer no failure, and hide no pass.
  const failed = work().edit().run("npm test", 1, "Tests: 3 failed, 9 passed").edit().run("npm test", 0, "No tests found, exiting with code 0");
  assert.deepEqual(at(failed), ["failing", "npm test"]);
  assert.match(failed.line(), /npm test failed \(exit 1\) 3m ago; npm test ran no tests 1m ago; latest check output: "Tests: 3 failed, 9 passed"\.$/);
  // An update to a colleague says what the last run was, too.
  const told = (output: string) => {
    const w = work().edit().run("npm test", 0, output);
    const id = mission(w.db, "w", null, null);
    const ref = { id, title: "relay-refactor", repo_root: "/synthetic/repo", git_branch: "main", pr_number: null, ticket_id: null, status: "active", verify_cmd: null, created_at: T0 };
    return renderCofounder(gatherUpdateFacts(w.db, ref, { now: w.now(), window: day(w.now()), home: null, platform: "darwin" }), w.now());
  };
  assert.match(told("No tests found, exiting with code 0"), /No test, build or type check has run on the latest changes yet\. The latest npm test run ran no tests\./);
  assert.match(told("Tests: 3 failed, 9 passed"), /The latest npm test run exited 0, but its output reports failures\./);
  // Some packages of a workspace have no tests; the others ran theirs.
  assert.equal(work().edit().run("go test ./...", 0, "ok  \tsynthetic/a\t0.01s\n?   \tsynthetic/b\t[no test files]").state().state, "check_passed");
  assert.equal(work().edit().run("cargo test", 0, "running 12 tests\ntest result: ok. 12 passed; 0 failed\n\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed").state().state, "check_passed");
});

test("a run in which other tests ran, or something broke, is never called one that ran no tests", () => {
  // The record keeps the last ten lines of a run; here they are all packages without tests.
  const none = Array.from({ length: 12 }, (_, i) => `?   \tsynthetic/z${i}\t[no test files]`).join("\n");
  for (const [cmd, output] of [
    ["go test ./...", `ok  \tsynthetic/a\t0.01s\n${none}`], ["bats test", "5 tests, 0 failures, 1 skipped"], ["mix test", "12 tests, 0 failures, 2 excluded, 3 skipped"],
    ["./gradlew test", "> Task :a:test NO-SOURCE\n> Task :b:testClasses\n> Task :b:test\n\nBUILD SUCCESSFUL in 5s"], ["./gradlew test", "> Task :a:test NO-SOURCE\n> Task :b:test UP-TO-DATE\n\nBUILD SUCCESSFUL in 1s"],
    ["dotnet test", "No test is available in /synthetic/a.dll.\nPassed!  - Failed:     0, Passed:    12, Skipped:     0, Total:    12"],
    ["swift test", "Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.000) seconds\nTest run with 12 tests in 0 suites passed after 0.001 seconds."],
    ["pytest", "==== 12 xfailed, 3 skipped in 0.10s ===="], ["npm test", "12 ok, 3 skipped"],
    // With colour codes, from a repository in which one package has no tests.
    ["npm test", "No test files found, exiting with code 0\n\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m12 passed\u001b[39m\u001b[22m\u001b[90m (12)\u001b[39m"],
  ] as const) assert.deepEqual(at(work().edit().run(cmd, 0, output))[0], "check_passed", `${cmd}: ${output.slice(0, 60)}`);
  for (const [cmd, exit, output] of [
    ["pytest", 2, "collected 0 items / 1 error\n\nERROR collecting tests/test_a.py\nE   ImportError: cannot import name 'total'\n==== 1 error in 0.12s ===="],
    ["go test ./...", 1, `--- FAIL: TestTotal (0.00s)\nFAIL\nFAIL\tsynthetic/a\t0.01s\n${none}\nFAIL`], ["./gradlew test", 1, "> Task :a:test NO-SOURCE\n> Task :b:test FAILED\n\nBUILD FAILED in 5s"],
    ["mvn test", 1, "[INFO] No tests to run.\n[ERROR] COMPILATION ERROR :\n[ERROR] /synthetic/A.java:[3,1] ';' expected"],
    ["cargo test --no-fail-fast", 101, "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored\n\nerror: 1 target failed:\n    `-p synthetic --lib`"],
  ] as const) assert.equal(at(work().edit().run(cmd, exit, output))[0], "failing", `${cmd}: ${output.slice(0, 60)}`);
  // It exited 0 and says that tests failed: no pass, and named as what it is.
  const both = work().edit().run("npm test", 0, "Tests: 3 failed, 9 passed");
  assert.deepEqual([both.state().state, both.state().open_check?.why], ["unverified", "failures_in_output"]);
  assert.match(both.line(), /; npm test exited 0 1m ago, but its output reports failures\.$/);
  // Nothing ran, whatever the exit status and the words around it.
  for (const [cmd, exit, output] of [
    ["bats test", 0, "0 tests, 0 failures"], ["mix test", 0, "3 tests, 0 failures, 3 skipped"], ["./gradlew test", 0, "> Task :app:testDebugUnitTest NO-SOURCE\n\nBUILD SUCCESSFUL in 1s"], ["pytest", 0, "==== 3 skipped in 0.01s ===="],
    ["npx vitest run", 0, " Test Files  1 skipped (1)\n      Tests  3 skipped (3)"], ["npx jest", 0, "\u001b[1mTests:       \u001b[22m\u001b[1m\u001b[33m3 skipped\u001b[39m\u001b[22m, 3 total"], ["npx playwright test nothing", 1, "Error: No tests found.\nMake sure that arguments are regular expressions matching test files."],
    ["npm test", 1, "No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0\n  testMatch: **/*.test.ts - 0 matches\nnpm ERR! Test failed.  See above for more details."],
    ["yarn test", 1, "No tests found, exiting with code 1\nerror Command failed with exit code 1.\ninfo Visit https://yarnpkg.com/en/docs/cli/run for documentation about this command."],
  ] as const) {
    const w = work().edit().run(cmd, exit, output);
    assert.deepEqual([w.state().state, w.state().open_check?.why], ["unverified", "no_tests"], `${cmd}: ${output.slice(0, 60)}`);
  }
});

test("an output of many blank lines is judged in one pass, so it never holds the service", () => {
  const used = process.cpuUsage();
  assert.equal(noTestsRan(`${"\n".repeat(60_000)}done`), false);
  assert.ok(process.cpuUsage(used).user < 1_000_000);
});

test("each app's own way to say how a command ended decides the check; with no exit status its output does", () => {
  const shell = {
    cursor: ["preToolUse", "postToolUse", "Shell", (r: unknown) => ({ tool_use_id: "c1", tool_output: JSON.stringify(r) })],
    "gemini-cli": ["BeforeTool", "AfterTool", "run_shell_command", (r: unknown) => ({ tool_response: r })],
    opencode: ["PreToolUse", "PostToolUse", "bash", (r: unknown) => ({ call_id: "o1", tool_response: r })],
    claude: ["PreToolUse", "PostToolUse", "Bash", (r: unknown) => ({ tool_use_id: "t1", tool_response: r })],
  } as const;
  const gemini = (llmContent: string, more = {}) => ({ llmContent, returnDisplay: "", ...more });
  const failed = "Tests  3 failed | 9 passed (12)", passed = "Tests  12 passed (12)", exit1 = /npm test failed \(exit 1\) 1m ago; latest check output: "Tests 3 failed \| 9 passed \(12\)"\.$/;
  for (const [app, result, state, line] of [
    ["cursor", { exitCode: 1, output: failed }, "failing", exit1], ["cursor", { exitCode: 0, stdout: passed }, "check_passed", /npm test passed/],
    ["cursor", { output: failed }, "failing", /npm test failed 1m ago/], ["cursor", { output: passed }, "check_passed", /npm test passed/],
    ["gemini-cli", gemini(`Output: ${failed}\nExit Code: 1\nProcess Group PGID: 4242`), "failing", exit1], ["gemini-cli", gemini(`Output: ${passed}\nProcess Group PGID: 4242`), "check_passed", /npm test passed/],
    ["gemini-cli", gemini(`Command: npm test\nDirectory: (root)\nStdout: ${failed}\nStderr: (empty)\nError: (none)\nExit Code: 1\nSignal: (none)\nBackground PIDs: (none)\nProcess Group PGID: 4242`), "failing", /npm test failed \(exit 1\)/],
    ["gemini-cli", gemini("Output: (empty)\nSignal: SIGKILL"), "failing", /npm test failed 1m ago/], ["gemini-cli", gemini("Command was automatically cancelled because it exceeded the timeout of 5.0 minutes."), "failing", /npm test failed/],
    ["gemini-cli", gemini("Output: (empty)", { error: { message: "spawn ENOENT", type: "shell_execute_error" } }), "failing", /npm test failed/],
    ["gemini-cli", gemini("Command moved to background (PID: 4242). Output hidden."), "unverified", /npm test started 1m ago and Align has no result for it/],
    ["opencode", { output: failed, metadata: { exit: 1 } }, "failing", exit1], ["opencode", { output: passed, metadata: { exit: 0 } }, "check_passed", /npm test passed/], ["opencode", { output: failed }, "failing", /npm test failed 1m ago/],
    ["claude", { stdout: failed }, "unverified", /npm test exited 0 1m ago, but its output reports failures/],
  ] as [keyof typeof shell, unknown, string, RegExp][]) {
    const w = work().edit();
    const [before, after, tool_name, body] = shell[app];
    const call = { session_id: "w", cwd: "/synthetic/repo", tool_name, tool_input: { command: "npm test" } };
    for (const [event, over] of [[before, body({})], [after, body(result)]] as const) handleHook(w.db, null, parseHookInput(app, event, { ...call, ...over }, new Map())!, w.now());
    const now = w.now() + MIN;
    assert.equal(verificationFor(w.db, ALL, day(now), now).state, state, `${app} ${JSON.stringify(result)}`);
    assert.match(plain(statusFields(w.db, ALL, day(now), now, 1, 1).narrative), line, `${app} ${JSON.stringify(result)}`);
  }
});

test("a linter or formatter that passed is shown as that, and does not count as the change having been checked", () => {
  for (const [cmd, label, words] of [
    ["npx eslint src", "eslint src", "linter only"], ["shellcheck scripts/deploy.sh", "shellcheck scripts/deploy.sh", "linter only"],
    ["npx prettier --check .", "prettier", "formatting only"], ["ruff check .", "ruff check", "linter only"], ["ruff format --check .", "ruff format", "formatting only"],
  ] as const) {
    const w = work().edit().run(cmd);
    assert.deepEqual(at(w), ["unverified", null], cmd);
    assert.ok(w.line().endsWith(`; no test, build or type check after the edits; ${label} passed 1m ago (${words}).`), w.line());
  }
  // A failing linter is a failing check, and a test run does not answer it.
  assert.deepEqual(at(work().edit().run("npx eslint src", 1, "✖ 2 problems").run("npm test")), ["failing", "eslint src"]);
  // A linter in one line with the tests is the test run.
  assert.deepEqual(at(work().edit().run("npx eslint src && npm test")), ["check_passed", "eslint src && npm test"]);
});

test("a narrower or another check never clears a failure: the same command, or one that covers it, does", () => {
  const broken = () => work().edit().run("npm test", 1, "Tests: 3 failed, 209 passed").edit();
  for (const cmd of [
    "npx prettier --check docs/readme.md", "npx eslint src/one.ts", "npx tsc --noEmit", "npm run build", "npx vitest run src/one.test.ts", "npm test -- src/one.test.ts", "npm test -- -t login",
    "npm run test:unit", "pytest", "cd packages/web && npm test", "npm test --workspace web",
    "npm test -- --config quick.json", // an option Align does not know could leave tests out
  ]) {
    const w = broken().run(cmd);
    assert.deepEqual(at(w), ["failing", "npm test"], cmd);
    assert.match(w.line(), /^Failing: .*npm test failed \(exit 1\) 3m ago/, cmd);
  }
  for (const cmd of ["npm test", "npm t", "npm run test", "npm test -- --silent", "npm run build && npm test", "CI=1 npm test 2>&1"]) assert.equal(broken().run(cmd, 0, "Tests: 212 passed").state().state, "check_passed", cmd);
  // The other way round: the whole suite answers for a part of it.
  assert.equal(work().edit().run("pytest tests/test_a.py::test_x -x", 1, "1 failed").edit().run("pytest -q", 0, "212 passed").state().state, "check_passed");
  assert.equal(work().edit().run("npx vitest run src/a.test.ts", 1, "1 failed").edit().run("npm test", 0, "212 passed").state().state, "check_passed");
  assert.equal(work().edit().run("pytest tests/api", 1, "1 failed").edit().run("pytest tests/web", 0, "9 passed").state().state, "failing");
  // Two failures: each needs its own answer.
  const two = work().edit().run("npx tsc --noEmit", 1, "error TS2345").run("npm test", 1, "1 failed").edit().run("npm test", 0, "212 passed");
  assert.deepEqual(at(two), ["failing", "tsc"]);
  assert.match(two.line(), /tsc failed \(exit 1\) 4m ago; npm test passed 1m ago; latest check output: "error TS2345"\.$/, "the pass is shown beside it, and the output is the failure's own");
  assert.equal(two.run("npx tsc --noEmit").state().state, "check_passed");
});

test("an option is read as its own program means it: the same check written another way clears a failure, a part of it does not", () => {
  // Each line: a check that fails, then after an edit one that passes. A linter that passes clears a linter's failure and proves nothing more.
  const after = (failed: string, passed: string) => work().edit().run(failed, 1, "3 failed").edit().run(passed, 0, "12 passed").state().state;
  for (const [failed, passed] of [
    ["pytest", "pytest -ra -p no:cacheprovider -n 4"], ["pytest -x tests/a.py", "pytest"], ["go test ./...", "go test -v -count 1 -timeout 60s -coverprofile=c.out -p 1 ./..."], ["go test ./pkg/a", "go test ./..."],
    ["go test -race ./...", "go test ./... -race"], ["cargo test", "cargo test --workspace"], ["cargo test", "cargo test --all -q"], ["cargo test -p core", "cargo test --workspace"], ["cargo test parser", "cargo test"],
    ["mvn test", "mvn -q test"], ["mvn test", "mvn -B -ntp clean test"], ["mvn test -Dtest=FooTest", "mvn test"], ["./gradlew test", "./gradlew test --info"], ["./gradlew test --tests Foo", "./gradlew clean test"],
    ["dotnet test", "dotnet test --no-build"], ["npx tsc --noEmit", "npx tsc --noEmit -p ."], ["npx tsc -p tsconfig.json", "npx tsc --noEmit"], ["make test", "make -j4 test"], ["npx jest", "npx jest -w 2 -i"], ["npx playwright test -g login", "npx playwright test"],
  ]) assert.equal(after(failed, passed), "check_passed", `${failed} -> ${passed}`);
  assert.equal(after("npm run lint", "npm run lint -- --fix"), "unverified");
  for (const [failed, passed] of [
    ["go test ./...", "go test ./... -run TestA"], ["go test ./...", "go test -run=TestA ./..."], ["go test ./...", "go test -short ./..."], ["go test ./...", "go test"], ["go test -race ./...", "go test ./..."],
    ["pytest", "pytest -k login"], ["pytest", "pytest -m fast -ra"], ["cargo test --workspace", "cargo test"], ["cargo test", "cargo test parser"], ["cargo test", "cargo test --lib"], ["cargo test --all-features", "cargo test"],
    ["mvn test", "mvn -q test -Dtest=FooTest"], ["mvn test", "mvn -pl core test"], ["./gradlew check", "./gradlew check -x test"], ["./gradlew test", "./gradlew test --tests Foo"], ["dotnet test", "dotnet test --filter Foo"],
    ["npx tsc --noEmit", "npx tsc --noEmit -p tsconfig.app.json"], ["npx tsc", "npx tsc -b"], ["npm test", "npm test -w web"], ["npx jest", "npx jest -t login"], ["npx playwright test", "npx playwright test -g login"],
  ]) assert.equal(after(failed, passed), "failing", `${failed} -> ${passed}`);
  // The line tells such runs apart, and says nothing of an option that changes nothing.
  for (const [failed, passed, named] of [
    ["go test -race ./...", "go test -v ./...", /; go test -race failed \(exit 1\) 2m ago; go test passed 1m ago;/], ["cargo test --workspace", "cargo test", /; cargo test --workspace failed \(exit 1\) 2m ago; cargo test passed 1m ago;/],
    ["npx tsc -p tsconfig.app.json", "npx tsc", /; tsc -p tsconfig\.app\.json failed \(exit 1\) 2m ago; tsc passed 1m ago;/],
  ] as const) assert.match(work().edit().run(failed, 1, "3 failed").run(passed, 0, "12 passed").line(), named);
});

test("the check command a person chose is the only one that makes the checks pass; others are shown beside it", () => {
  const start = (by: string) => {
    const w = work().edit();
    const id = mission(w.db, "w", "npm test", by);
    return { w, id };
  };
  const { w, id } = start("human_cli");
  w.run("npx tsc --noEmit").run("npx prettier --check .");
  assert.deepEqual(at(w), ["unverified", null]);
  assert.match(w.line(), /; npm test, this mission's check command, has not passed since the last edit 3m ago; prettier passed 1m ago \(formatting only\), tsc passed 2m ago\.$/);
  w.run("npm test", 1, "3 failed").edit().run("npx prettier --check .");
  assert.deepEqual(at(w), ["failing", "npm test"], "another check does not clear it");
  w.run("npx vitest run src/one.test.ts", 1, "1 failed").run("npm test", 0, "212 passed");
  assert.deepEqual(at(w), ["check_passed", "npm test"], "the chosen one answers every failure before it");
  w.run("npx tsc --noEmit", 1, "error TS2345").run("npm test", 0, "212 passed");
  assert.deepEqual(at(w), ["check_passed", "npm test"], "also one of another kind");
  w.edit().run("npm run build");
  assert.equal(w.state().state, "unverified");

  // The handoff, the update and mission show stand on the same reading.
  const packet = buildHandoff(w.db, id, w.now(), "/synthetic/home/.align")!;
  assert.equal(JSON.parse(packet.json).source_verified.verification_state, "unverified");
  assert.match(packet.md, /Other checks ran and do not change that/);
  assert.match(packet.md, /Other checks: npm run build passed at \d\d:\d\d UTC/);
  const ref = { id, title: "relay-refactor", repo_root: "/synthetic/repo", git_branch: "main", pr_number: null, ticket_id: null, status: "active", verify_cmd: "npm test", created_at: T0 };
  const facts = gatherUpdateFacts(w.db, ref, { now: w.now(), window: day(w.now()), home: null, platform: "darwin" });
  assert.match(renderCofounder(facts, w.now()), /npm test, this mission's check command, has not passed since the latest changes\. Other checks: npm run build passed at/);

  // A command an agent or the repository's file chose changes nothing here: every check that checks code counts.
  for (const by of ["agent_mcp", "agent_cli", "repo_file"]) assert.deepEqual(at(start(by).w.run("npx tsc --noEmit")), ["check_passed", "tsc"], by);
});

test("a project with several checkouts shows the one that needs the person most, with counts", () => {
  const { db } = tmpDb();
  const [one, two, three, four, five, six, read] = ["pay-one", "pay-two", "pay-three", "pay-four", "pay-five", "pay-six", "pay-read"]
    .map((name, i) => work({ db, root: `/synthetic/${name}`, branch: name, session_id: name, at: T0 + i * 1000 }));
  one.edit().run("npm test", 1, "3 failed");
  two.edit().run("npm test", 1, "1 failed");
  for (let i = 0; i < 4; i++) three.run("npm run deploy:preview", 1);
  for (const w of [four, five]) w.edit().run("npm test", 0, "212 passed");
  six.edit();
  read.run("git status");
  const now = T0 + 10 * MIN;
  const v = verificationFor(db, ALL, day(now), now);
  assert.equal(v.state, "failing", "a newer pass elsewhere does not hide it");
  assert.deepEqual(v.checkouts?.counts, { failing: 2, stuck_loop: 1, unverified: 1, check_passed: 2 }, "a folder with neither edits nor checks is left out");
  assert.equal(v.checkouts?.branch, "pay-two");
  const s = statusFields(db, ALL, day(now), now, 6, 7);
  assert.match(plain(s.narrative), /^Failing: 2 failing, 1 stuck, 1 not checked, 2 with checks passed, 7 live sessions, .*; npm test failed \(exit 1\) 8m ago in pay-two/);
  assert.match(plain(s.projection), /^2 failing, 1 stuck, 1 not checked, 2 with checks passed; /);
  assert.equal((s.verification as any).checkouts.note, "2 failing, 1 stuck, 1 not checked, 2 with checks passed");
});

test("a lane's passing check says nothing about the main checkout of the same mission", () => {
  const { db } = tmpDb();
  const main = work({ db, root: "/synthetic/storefront", session_id: "main" }).edit().edit("src/b.ts");
  const lane = work({ db, root: "/synthetic/storefront-tax-ui", branch: "lane/tax-ui", session_id: "lane", at: T0 + 2 * MIN }).edit().run("npm test", 0, "212 passed");
  const id = mission(db, "main", null, null);
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = 'lane'").run(id);
  const v = verificationFor(db, missionWhere(id), day(lane.now()), lane.now());
  assert.deepEqual([v.state, v.last_check, v.checkouts?.counts, v.checkouts?.branch], ["unverified", null, { unverified: 1, check_passed: 1 }, "main"]);
  main.run("npm test", 0, "212 passed");
  const after = verificationFor(db, missionWhere(id), day(T0 + 9 * MIN), T0 + 9 * MIN);
  assert.deepEqual([after.state, after.checkouts?.counts], ["check_passed", { check_passed: 2 }]);
});

test("one pass on a line with several hidden checks does not stand for the others", () => {
  const tsc = "src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.";
  const line = "npx tsc --noEmit 2>&1 | head -20; npx vitest run 2>&1 | tail -20";
  assert.equal(judgeCheck(line, "ok", `${tsc}\n Tests  4 passed (4)`).status, "error");
  assert.equal(judgeCheck(line, "ok", " Tests  4 passed (4)").status, "unconfirmed");
  assert.equal(judgeCheck("npx vitest run 2>&1 | tail -20", "ok", " Tests  4 passed (4)").status, "ok");
  assert.equal(judgeCheck("npx tsc --noEmit && npx vitest run", "ok", " Tests  4 passed (4)").status, "ok");
});

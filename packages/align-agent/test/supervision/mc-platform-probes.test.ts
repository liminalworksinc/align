// The GitHub and Google Cloud ports (platform/gh.ts, platform/gcloud.ts; PLAN PR 5 task 4): the exact command line,
// environment, time limit and output limit of every call, how failures map to reasons, and that a refused value never
// reaches a command line. Every repository, pull request, commit, run, machine, zone, project, title and log line in
// this file is SYNTHETIC. No program is started: every call goes to a recording fake (the gh and gcloud shims of the
// test guard would fail this file if one ran).
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { GCE_NAME, GCE_ZONE, GCP_PROJECT, addWatch, isGithubRepo } from "../../src/supervision/engine/watches.ts";
import {
  GCLOUD_ENV, GCLOUD_INVALID_NOTE, GCLOUD_MAX_BUFFER, GCLOUD_NOTES, GCLOUD_NO_ZONE_NOTE, GCLOUD_SIGN_IN_NOTE, GCLOUD_TIMEOUT_MS, GCLOUD_TIMEOUT_NOTE, GCLOUD_UNREADABLE_NOTE,
  describeArgs, gcloudPort, type CloudSpec, type CloudState,
} from "../../src/supervision/platform/gcloud.ts";
import {
  GH_ENV, GH_ENV_DROPPED, GH_FAILED_MAX, GH_HOST_NAME, GH_INVALID_NOTE, GH_LOG_LINES_MAX, GH_LOG_MAX_BUFFER, GH_MAX_BUFFER, GH_NOTES, GH_OTHER_HOST_NOTE, GH_PAGES_MAX, GH_PAGE_SIZE,
  GH_PR_MAX, GH_TIMEOUT_MS, GH_UNREADABLE_NOTE, ghPort, type GhResult,
} from "../../src/supervision/platform/gh.ts";
import { MC_T0, seedSession } from "./mc-support/fixtures.ts";
import { execLines, fakeCloud, fakeExec, fakeGithub, fakeNotify, routedExec, FAKE_GH_UNSCRIPTED, type ExecResult } from "./mc-support/fake-ports.ts";
import { tmpDb } from "./helpers.ts";

const REPO = "sample-org/demo-repo";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const ENV = { PATH: "/synthetic/bin", HOME: "/synthetic/home", SYNTHETIC_KEEP: "kept" };
const STDERR_SECRET = "synthetic-stderr-marker-7f3a";
const json = (v: unknown): Partial<ExecResult> => ({ stdout: JSON.stringify(v) });
const failed = <T>(r: GhResult<T>): { reason: string; note: string } => {
  assert.equal(r.ok, false);
  return r.ok ? { reason: "", note: "" } : { reason: r.reason, note: r.note };
};
const GH_FIXED_NOTES = new Set<string>([...Object.values(GH_NOTES), GH_INVALID_NOTE, GH_UNREADABLE_NOTE, GH_OTHER_HOST_NOTE]);
/** The start of every `gh api` line: the host is always named. */
const API = "gh api --hostname github.com";
/** What `gh repo view --json nameWithOwner,url` prints for a repository on a host. */
const repoView = (name: string, host = "github.com"): Partial<ExecResult> => json({ nameWithOwner: name, url: `https://${host}/${name}` });
const GCLOUD_FIXED_NOTES = new Set<string>([...Object.values(GCLOUD_NOTES), GCLOUD_INVALID_NOTE, GCLOUD_SIGN_IN_NOTE, GCLOUD_NO_ZONE_NOTE, GCLOUD_TIMEOUT_NOTE, GCLOUD_UNREADABLE_NOTE]);

// ---- gh: command lines ----

test("gh: each call is one gh run with a fixed argument list that names github.com, the caller's environment plus three variables, 20 s and 1 MB", async () => {
  const exec = routedExec({
    [`${API} repos/${REPO}/pulls/12`]: json({ state: "open", merged: false, title: "Synthetic change", head: { sha: SHA, ref: "feature/synthetic" } }),
    [`${API} repos/${REPO}/actions/runs/9001`]: json({ status: "completed", conclusion: "failure", head_sha: SHA, name: "CI" }),
    "gh repo view": repoView(REPO),
  });
  const gh = ghPort({ env: ENV, exec });
  assert.deepEqual(await gh.pull(REPO, 12), { ok: true, value: { state: "open", merged: false, head_sha: SHA, head_ref: "feature/synthetic", title: "Synthetic change" } });
  assert.deepEqual(await gh.run(REPO, 9001), { ok: true, value: { status: "completed", conclusion: "failure", head_sha: SHA, name: "CI" } });
  assert.deepEqual(await gh.whoRepo("/synthetic/relay-refactor"), { ok: true, value: REPO });
  assert.deepEqual(exec.calls.map((c) => [c.file, c.args]), [
    ["gh", ["api", "--hostname", "github.com", `repos/${REPO}/pulls/12`]],
    ["gh", ["api", "--hostname", "github.com", `repos/${REPO}/actions/runs/9001`]],
    ["gh", ["repo", "view", "--json", "nameWithOwner,url"]],
  ]);
  for (const c of exec.calls) {
    assert.equal(c.opts.timeoutMs, GH_TIMEOUT_MS);
    assert.equal(c.opts.maxBuffer, GH_MAX_BUFFER);
    assert.deepEqual(c.opts.env, { ...ENV, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" });
  }
  assert.equal(GH_TIMEOUT_MS, 20_000);
  assert.equal(GH_MAX_BUFFER, 1024 * 1024);
  assert.deepEqual({ ...GH_ENV }, { GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" });
  // Only whoRepo runs in a folder; the caller's own environment object is not changed.
  assert.deepEqual(exec.calls.map((c) => c.opts.cwd), [undefined, undefined, "/synthetic/relay-refactor"]);
  assert.deepEqual(ENV, { PATH: "/synthetic/bin", HOME: "/synthetic/home", SYNTHETIC_KEEP: "kept" });
  // The caller's own values never replace the three variables.
  const forced = fakeExec(() => json({}));
  await ghPort({ env: { ...ENV, GH_PROMPT_DISABLED: "0", NO_COLOR: "" }, exec: forced, timeoutMs: 1_500 }).pull(REPO, 1);
  assert.equal(forced.calls[0].opts.env.GH_PROMPT_DISABLED, "1");
  assert.equal(forced.calls[0].opts.env.NO_COLOR, "1");
  assert.equal(forced.calls[0].opts.timeoutMs, 1_500);
});

test("gh: every question goes to github.com whatever host the shell or the service points gh at, and a folder on another host is refused", async () => {
  // The service was started from a shell that points gh at an enterprise host and at another repository.
  const pointed = { ...ENV, GH_HOST: "ghe.example.test", GH_REPO: "other-org/other-repo", GH_ENTERPRISE_TOKEN: "synthetic-kept" };
  const exec = routedExec({
    [`${API} repos/${REPO}/pulls/12`]: json({ state: "open", merged: false, title: "Synthetic change", head: { sha: SHA, ref: "main" } }),
    [`${API} repos/${REPO}/commits/${SHA}/check-runs`]: json({ total_count: 0, check_runs: [] }),
    [`${API} repos/${REPO}/commits/${SHA}/status`]: json({ total_count: 0, statuses: [] }),
    [`${API} repos/${REPO}/actions/runs/9001`]: json({ status: "completed", conclusion: "success", head_sha: SHA, name: "CI" }),
    [`gh run view 9001 --repo github.com/${REPO} --log-failed`]: { stdout: "synthetic log\n" },
    "gh repo view": repoView(REPO),
  });
  const gh = ghPort({ env: pointed, exec });
  assert.ok((await gh.pull(REPO, 12)).ok);
  assert.ok((await gh.checks(REPO, SHA)).ok);
  assert.ok((await gh.run(REPO, 9001)).ok);
  assert.ok((await gh.failedLogTail(REPO, 9001, 10)).ok);
  assert.ok((await gh.whoRepo("/synthetic/relay-refactor")).ok);
  assert.equal(exec.calls.length, 6);
  for (const c of exec.calls) {
    // The host is in the argument list of every call that names a repository.
    if (c.args[0] === "api") assert.deepEqual(c.args.slice(0, 3), ["api", "--hostname", "github.com"], c.args.join(" "));
    if (c.args[0] === "run") assert.deepEqual(c.args, ["run", "view", "9001", "--repo", `github.com/${REPO}`, "--log-failed"]);
    // And gh is never told another host or repository through its environment.
    assert.equal("GH_HOST" in c.opts.env, false, c.args.join(" "));
    assert.equal("GH_REPO" in c.opts.env, false, c.args.join(" "));
    assert.equal(c.opts.env.GH_ENTERPRISE_TOKEN, "synthetic-kept", "nothing else is taken out");
  }
  assert.deepEqual([GH_HOST_NAME, [...GH_ENV_DROPPED]], ["github.com", ["GH_HOST", "GH_REPO"]]);
  assert.deepEqual([pointed.GH_HOST, pointed.GH_REPO], ["ghe.example.test", "other-org/other-repo"], "the caller's own environment object is not changed");

  // A clone from another GitHub host: the name alone would be asked about on github.com, where it is another
  // repository (or none). whoRepo refuses it with one fixed sentence.
  for (const host of ["ghe.example.test", "github.com.example.test", "example.test/github.com"]) {
    const other = ghPort({ env: ENV, exec: routedExec({ "gh repo view": json({ nameWithOwner: REPO, url: `https://${host}/${REPO}` }) }) });
    assert.deepEqual(failed(await other.whoRepo("/synthetic/enterprise-clone")), { reason: "error", note: GH_OTHER_HOST_NOTE }, host);
  }
  assert.equal(GH_OTHER_HOST_NOTE, "This folder's repository is not on github.com. Align watches pull requests and CI runs on github.com only.");
  // An answer with no address, or one that is not JSON, is not read as github.com.
  for (const out of [json({ nameWithOwner: REPO }), json({ nameWithOwner: REPO, url: 5 }), { stdout: `${REPO}\n` }, json({ url: `https://github.com/${REPO}` })]) {
    assert.deepEqual(failed(await ghPort({ env: ENV, exec: fakeExec(() => out) }).whoRepo("/synthetic/relay-refactor")), { reason: "error", note: GH_UNREADABLE_NOTE });
  }
});

test("gh: a merged pull request, and an answer that is not a pull request", async () => {
  const merged = ghPort({ env: ENV, exec: fakeExec(() => json({ state: "closed", merged: true, title: "A\u001b[31m title\nwith\u202e marks " + "x".repeat(400), head: { sha: SHA.toUpperCase(), ref: "main" } })) });
  const r = await merged.pull(REPO, 3);
  assert.ok(r.ok);
  assert.equal(r.value.state, "closed");
  assert.equal(r.value.merged, true);
  assert.equal(r.value.head_sha, SHA, "the commit id is lower case");
  assert.ok(Array.from(r.value.title).length <= 200);
  assert.ok(!/[\u001b\u202e\n]/.test(r.value.title), "one clean line");
  for (const bad of [{ state: "draft", head: { sha: SHA } }, { state: "open", head: { sha: "not-a-sha" } }, { state: "open" }, [1, 2]]) {
    assert.deepEqual(failed(await ghPort({ env: ENV, exec: fakeExec(() => json(bad)) }).pull(REPO, 3)), { reason: "error", note: GH_UNREADABLE_NOTE });
  }
  assert.deepEqual(failed(await ghPort({ env: ENV, exec: fakeExec(() => ({ stdout: "not json" })) }).pull(REPO, 3)), { reason: "error", note: GH_UNREADABLE_NOTE });
});

test("gh: checks reads check runs and commit statuses, and finds the Actions run of a failed check", async () => {
  const runs = {
    total_count: 5,
    check_runs: [
      { name: "unit", status: "completed", conclusion: "success", details_url: "https://github.example.test/sample-org/demo-repo/actions/runs/9001/job/1" },
      { name: "lint", status: "completed", conclusion: "failure", details_url: "https://github.example.test/sample-org/demo-repo/actions/runs/9002/job/7" },
      { name: "e2e", status: "in_progress", conclusion: null },
      { name: "docs", status: "completed", conclusion: "skipped" },
      { name: "outside app\u0007", status: "completed", conclusion: "timed_out", details_url: "https://ci.example.test/builds/55" },
    ],
  };
  const status = { state: "failure", total_count: 3, statuses: [{ context: "deploy/preview", state: "error", target_url: "javascript:alert(1)" }, { context: "license", state: "success" }, { context: "queue", state: "pending" }] };
  const exec = routedExec({
    [`${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: json(runs),
    [`${API} repos/${REPO}/commits/${SHA}/status?per_page=100`]: json(status),
  });
  const r = await ghPort({ env: ENV, exec }).checks(REPO, SHA);
  assert.deepEqual(execLines(exec.calls), [`${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`, `${API} repos/${REPO}/commits/${SHA}/status?per_page=100`]);
  assert.deepEqual(r, {
    ok: true,
    value: {
      total: 8, pending: 2, passed: 3, unread: 0, calls: 2,
      failed: [
        { name: "lint", run_id: 9002, url: "https://github.example.test/sample-org/demo-repo/actions/runs/9002/job/7", conclusion: "failure" },
        { name: "outside app", run_id: null, url: "https://ci.example.test/builds/55", conclusion: "timed_out" },
        { name: "deploy/preview", run_id: null, url: null, conclusion: "error" },
      ],
    },
  });
});

test("gh: every conclusion that is not a pass counts as failed and carries its conclusion; success, neutral and skipped are passes", async () => {
  // One finished check run per conclusion GitHub gives, and one commit status per state. A set that lost a member
  // (say timed_out) would report that commit as passed.
  const FAILING_RUNS = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];
  const PASSING_RUNS = ["success", "neutral", "skipped"];
  const FAILING_STATES = ["failure", "error"];
  const run = (conclusion: string, i: number) => ({ name: `run-${conclusion}`, status: "completed", conclusion, details_url: `https://github.example.test/sample-org/demo-repo/actions/runs/${8100 + i}/job/1` });
  const exec = routedExec({
    [`${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: json({ total_count: 8, check_runs: [...FAILING_RUNS, ...PASSING_RUNS].map(run) }),
    [`${API} repos/${REPO}/commits/${SHA}/status?per_page=100`]: json({ state: "failure", total_count: 3, statuses: [...FAILING_STATES, "success"].map((state) => ({ context: `status-${state}`, state })) }),
  });
  const r = await ghPort({ env: ENV, exec }).checks(REPO, SHA);
  assert.ok(r.ok);
  assert.deepEqual({ total: r.value.total, pending: r.value.pending, passed: r.value.passed, unread: r.value.unread }, { total: 11, pending: 0, passed: 4, unread: 0 });
  assert.deepEqual(r.value.failed.map((c) => [c.name, c.conclusion]), [
    ["run-failure", "failure"], ["run-timed_out", "timed_out"], ["run-cancelled", "cancelled"], ["run-action_required", "action_required"], ["run-startup_failure", "startup_failure"],
    ["status-failure", "failure"], ["status-error", "error"],
  ]);
  assert.deepEqual(r.value.failed.slice(0, 5).map((c) => c.run_id), [8100, 8101, 8102, 8103, 8104]);
  // Each one alone, so no member hides behind another: a commit whose only check has this conclusion is not passed.
  for (const conclusion of FAILING_RUNS) {
    const one = routedExec({
      [`${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: json({ total_count: 1, check_runs: [run(conclusion, 0)] }),
      [`${API} repos/${REPO}/commits/${SHA}/status?per_page=100`]: json({ state: "success", total_count: 0, statuses: [] }),
    });
    const got = await ghPort({ env: ENV, exec: one }).checks(REPO, SHA);
    assert.ok(got.ok);
    assert.deepEqual([got.value.passed, got.value.failed.map((c) => c.conclusion)], [0, [conclusion]], conclusion);
  }
  for (const state of FAILING_STATES) {
    const one = routedExec({
      [`${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: json({ total_count: 0, check_runs: [] }),
      [`${API} repos/${REPO}/commits/${SHA}/status?per_page=100`]: json({ state, total_count: 1, statuses: [{ context: "license", state }] }),
    });
    const got = await ghPort({ env: ENV, exec: one }).checks(REPO, SHA);
    assert.ok(got.ok);
    assert.deepEqual([got.value.passed, got.value.failed.map((c) => c.conclusion)], [0, [state]], state);
  }
  for (const conclusion of PASSING_RUNS) {
    const one = routedExec({
      [`${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: json({ total_count: 1, check_runs: [run(conclusion, 0)] }),
      [`${API} repos/${REPO}/commits/${SHA}/status?per_page=100`]: json({ state: "success", total_count: 0, statuses: [] }),
    });
    const got = await ghPort({ env: ENV, exec: one }).checks(REPO, SHA);
    assert.ok(got.ok);
    assert.deepEqual([got.value.passed, got.value.failed.length], [1, 0], conclusion);
  }
});

test("gh: both lists of checks are read page by page; what is past the last page read counts as pending and unread, never as passed", async () => {
  const done = (n: number, from = 0, conclusion = "success") =>
    Array.from({ length: n }, (_, i) => ({ name: `job-${from + i}`, status: "completed", conclusion, details_url: `https://github.example.test/sample-org/demo-repo/actions/runs/${7000 + from + i}/job/1` }));
  const ok = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ context: `status-${from + i}`, state: "success" }));
  const runsPath = `${API} repos/${REPO}/commits/${SHA}/check-runs?per_page=100`;
  const statusPath = `${API} repos/${REPO}/commits/${SHA}/status?per_page=100`;

  // 35 commit statuses, number 33 failed, every check run passed. Read 100 at a time (GitHub's own default is 30 a
  // page): the failure is seen, so this commit is not reported as passed.
  const statuses35 = ok(35).map((x, i) => (i === 32 ? { context: "license", state: "failure" } : x));
  const a = routedExec({ [runsPath]: json({ total_count: 2, check_runs: done(2) }), [statusPath]: json({ state: "failure", total_count: 35, statuses: statuses35 }) });
  const first = await ghPort({ env: ENV, exec: a }).checks(REPO, SHA);
  assert.ok(first.ok);
  assert.deepEqual({ ...first.value, failed: first.value.failed.map((x) => x.name) }, { total: 37, pending: 0, passed: 36, unread: 0, calls: 2, failed: ["license"] });
  assert.deepEqual(execLines(a.calls), [runsPath, statusPath]);
  // An answer that holds only the first 30 of them (a GitHub that ignored the page size): the 5 it did not send are
  // pending and unread, so the commit is not "all green".
  const short = routedExec({ [runsPath]: json({ total_count: 2, check_runs: done(2) }), [statusPath]: json({ state: "failure", total_count: 35, statuses: ok(30) }) });
  const cut = await ghPort({ env: ENV, exec: short }).checks(REPO, SHA);
  assert.ok(cut.ok);
  assert.deepEqual({ total: cut.value.total, pending: cut.value.pending, passed: cut.value.passed, unread: cut.value.unread }, { total: 37, pending: 5, passed: 32, unread: 5 });

  // 120 check runs, all finished, one of the last 20 failed: the second page is read, nothing is left pending.
  const b = routedExec({
    [runsPath]: json({ total_count: 120, check_runs: done(100) }),
    [`${runsPath}&page=2`]: json({ total_count: 120, check_runs: [...done(19, 100), ...done(1, 119, "failure")] }),
    [statusPath]: json({ state: "success", total_count: 0, statuses: [] }),
  });
  const second = await ghPort({ env: ENV, exec: b }).checks(REPO, SHA);
  assert.ok(second.ok);
  assert.deepEqual({ ...second.value, failed: second.value.failed.map((x) => x.name) }, { total: 120, pending: 0, passed: 119, unread: 0, calls: 3, failed: ["job-119"] });
  assert.deepEqual(execLines(b.calls), [runsPath, `${runsPath}&page=2`, statusPath]);

  // More than the port reads (5 pages of 100): the rest is pending and unread, and at most 50 failed checks are listed.
  const pages = Object.fromEntries(Array.from({ length: GH_PAGES_MAX }, (_, i) => [i === 0 ? runsPath : `${runsPath}&page=${i + 1}`, json({ total_count: 530, check_runs: done(100, i * 100, "failure") })]));
  const c = routedExec({ ...pages, [statusPath]: json({ state: "pending", total_count: 0, statuses: [] }) });
  const third = await ghPort({ env: ENV, exec: c }).checks(REPO, SHA);
  assert.ok(third.ok);
  assert.equal(third.value.failed.length, GH_FAILED_MAX);
  assert.deepEqual({ total: third.value.total, pending: third.value.pending, passed: third.value.passed, unread: third.value.unread }, { total: 530, pending: 30, passed: 0, unread: 30 });
  assert.equal(c.calls.length, GH_PAGES_MAX + 1, "no sixth page is asked for");
  assert.equal(third.value.calls, c.calls.length, "the answer says how many runs of gh it took");
  assert.deepEqual([GH_PAGE_SIZE, GH_PAGES_MAX], [100, 5]);
  // A page that fails is a failure of the whole question, never a shorter list.
  const broken = routedExec({ [runsPath]: json({ total_count: 120, check_runs: done(100) }), [`${runsPath}&page=2`]: { code: 1, stderr: "gh: Not Found (HTTP 404)" } });
  assert.deepEqual(failed(await ghPort({ env: ENV, exec: broken }).checks(REPO, SHA)), { reason: "not_found", note: GH_NOTES.not_found });
  // An answer with no list is not read as "all green".
  const none = routedExec({ "gh api": json({ message: "synthetic" }) });
  assert.deepEqual(failed(await ghPort({ env: ENV, exec: none }).checks(REPO, SHA)), { reason: "error", note: GH_UNREADABLE_NOTE });
});

test("gh: the failed log is read with the 8 MB limit and cut to its last lines", async () => {
  const log = Array.from({ length: 300 }, (_, i) => `job\tstep\t\u001b[31mline ${i + 1}\u001b[0m`).join("\r\n") + "\r\n\r\n";
  const exec = fakeExec(() => ({ stdout: log }));
  const r = await ghPort({ env: ENV, exec }).failedLogTail(REPO, 9002, 3);
  assert.deepEqual(r, { ok: true, value: "job\tstep\tline 298\njob\tstep\tline 299\njob\tstep\tline 300" });
  assert.deepEqual(exec.calls.map((c) => [c.file, c.args, c.opts.maxBuffer, c.opts.timeoutMs]), [["gh", ["run", "view", "9002", "--repo", `github.com/${REPO}`, "--log-failed"], GH_LOG_MAX_BUFFER, GH_TIMEOUT_MS]]);
  assert.equal(GH_LOG_MAX_BUFFER, 8 * 1024 * 1024);
  const all = await ghPort({ env: ENV, exec }).failedLogTail(REPO, 9002, GH_LOG_LINES_MAX);
  assert.ok(all.ok && all.value.split("\n").length === 300);
});

// ---- gh: failures ----

test("gh: failures map to fixed reasons and fixed notes, and nothing from stderr is ever returned", async () => {
  const cases: readonly (readonly [Partial<ExecResult>, string])[] = [
    [{ code: 127, stderr: `spawn gh ENOENT ${STDERR_SECRET}` }, "not_installed"],
    [{ code: 4, stderr: `To get started with GitHub CLI, please run:  gh auth login ${STDERR_SECRET}` }, "not_signed_in"],
    [{ code: 1, stderr: `gh: Bad credentials (HTTP 401) ${STDERR_SECRET}` }, "not_signed_in"],
    [{ code: 1, stderr: `gh: Not Found (HTTP 404) ${STDERR_SECRET}`, stdout: `{"message":"Not Found ${STDERR_SECRET}"}` }, "not_found"],
    [{ code: 1, stderr: `GraphQL: Could not resolve to a Repository ${STDERR_SECRET}` }, "not_found"],
    [{ code: null, timedOut: true, stderr: STDERR_SECRET }, "timeout"],
    [{ code: null, overflow: true, stdout: "x".repeat(64), stderr: STDERR_SECRET }, "too_large"],
    [{ code: 1, stderr: `failed to get run: HTTP 404: Not Found (https://api.github.example.test/repos/sample-org/demo-repo/actions/runs/9001) ${STDERR_SECRET}` }, "not_found"],
    // A network failure is never "not found": the thing may well still be there.
    [{ code: 1, stderr: `Get "https://api.github.example.test/": dial tcp: lookup api.github.example.test: no such host ${STDERR_SECRET}` }, "error"],
    [{ code: 1, stderr: `error connecting to api.github.example.test: could not resolve host ${STDERR_SECRET}` }, "error"],
    [{ code: 1, stderr: `gh: API rate limit exceeded (HTTP 403) ${STDERR_SECRET}` }, "error"],
    [{ code: 1, stderr: `no git remotes found ${STDERR_SECRET}` }, "error"],
    [{ code: 1, stderr: `something else went wrong ${STDERR_SECRET}` }, "error"],
    [{ code: 126, stderr: `gh: could not start: EACCES ${STDERR_SECRET}` }, "error"],
    [{ code: null, stderr: STDERR_SECRET }, "error"],
  ];
  for (const [result, reason] of cases) {
    const gh = ghPort({ env: ENV, exec: fakeExec(() => result) });
    const answers = [await gh.pull(REPO, 12), await gh.checks(REPO, SHA), await gh.run(REPO, 9001), await gh.failedLogTail(REPO, 9001, 50), await gh.whoRepo("/synthetic/relay-refactor")];
    for (const a of answers) {
      const f = failed(a);
      assert.equal(f.reason, reason, JSON.stringify(result));
      assert.equal(f.note, GH_NOTES[reason as keyof typeof GH_NOTES]);
      assert.ok(!JSON.stringify(a).includes(STDERR_SECRET), "stderr text never leaves the port");
    }
  }
  assert.equal(GH_NOTES.not_signed_in, "Sign in with `gh auth login`.");
  // An unscripted call to the fake is the same as a missing program.
  assert.equal(failed(await ghPort({ env: ENV, exec: fakeExec() }).pull(REPO, 12)).reason, "not_installed");
  for (const note of GH_FIXED_NOTES) assert.ok(!/[\u2014\u2013]/.test(note) && note.endsWith("."), note);
});

test("gh: a value that is not a repository, a number or a commit id never reaches a command line", async () => {
  const exec = fakeExec(() => json({}));
  const gh = ghPort({ env: ENV, exec });
  const badRepos: unknown[] = [
    "", "demo-repo", "sample-org/demo-repo/extra", "sample-org/..", "sample-org/.", "-lead/demo-repo", "sample org/demo-repo", "sample-org/demo repo",
    "sample-org/demo-repo --jq .", "sample-org/demo-repo;id", "../../etc", "sample-org/demo-repo?x=1", "sample.org/demo-repo", `${"a".repeat(40)}/demo-repo`, null, 42, ["sample-org/demo-repo"],
  ];
  for (const repo of badRepos) {
    const r = repo as string;
    for (const a of [await gh.pull(r, 12), await gh.checks(r, SHA), await gh.run(r, 9001), await gh.failedLogTail(r, 9001, 50)]) {
      assert.deepEqual(failed(a), { reason: "error", note: GH_INVALID_NOTE }, String(repo));
    }
  }
  for (const pr of [0, -1, 1.5, GH_PR_MAX + 1, Number.NaN, "12", null]) assert.deepEqual(failed(await gh.pull(REPO, pr as number)), { reason: "error", note: GH_INVALID_NOTE }, String(pr));
  for (const sha of ["", "main", "HEAD", SHA.slice(1), `${SHA}0`, `${SHA.slice(0, 39)}g`, `${SHA}/../x`, null, 7]) assert.deepEqual(failed(await gh.checks(REPO, sha as string)), { reason: "error", note: GH_INVALID_NOTE }, String(sha));
  for (const id of [0, -3, 2.5, Number.MAX_SAFE_INTEGER + 1, "9001", null]) {
    assert.deepEqual(failed(await gh.run(REPO, id as number)), { reason: "error", note: GH_INVALID_NOTE }, String(id));
    assert.deepEqual(failed(await gh.failedLogTail(REPO, id as number, 50)), { reason: "error", note: GH_INVALID_NOTE }, String(id));
  }
  for (const lines of [0, -1, 1.5, GH_LOG_LINES_MAX + 1, "50", null]) assert.deepEqual(failed(await gh.failedLogTail(REPO, 9001, lines as number)), { reason: "error", note: GH_INVALID_NOTE }, String(lines));
  for (const cwd of ["", "a\0b", "x".repeat(4_097), null, 5]) assert.deepEqual(failed(await gh.whoRepo(cwd as string)), { reason: "error", note: GH_INVALID_NOTE }, String(cwd));
  assert.equal(exec.calls.length, 0, "no program ran for any refused value");
  // whoRepo refuses an answer that is not a repository name.
  for (const out of ["", "not a repo", "sample-org/demo-repo extra", "sample-org/.."]) {
    assert.deepEqual(failed(await ghPort({ env: ENV, exec: fakeExec(() => repoView(out)) }).whoRepo("/synthetic/relay-refactor")), { reason: "error", note: GH_UNREADABLE_NOTE }, out);
  }
  // An upper case commit id is the same commit: it is asked about in lower case.
  const upper = fakeExec(() => json({ total_count: 0, check_runs: [], statuses: [] }));
  assert.ok((await ghPort({ env: ENV, exec: upper }).checks(REPO, SHA.toUpperCase())).ok);
  assert.ok(execLines(upper.calls).every((l) => l.includes(SHA) && !l.includes(SHA.toUpperCase())));
});

test("the repository rule is the watch rule: what addWatch stores is what the port accepts", () => {
  const { db } = tmpDb();
  const session = String(seedSession(db).session_id);
  const tryAdd = (repo: string): boolean => {
    try {
      addWatch(db, { kind: "github_pr", target: { repo, pr: 12 }, created_by: "human_cli", created_session_id: session }, MC_T0);
      return true;
    } catch {
      return false;
    }
  };
  for (const repo of ["sample-org/demo-repo", "a/b", "sample-org/.github", "Sample-Org/Demo_Repo.js", "sample-org/..", "sample-org/.", "sample.org/demo-repo", "-x/y", "sample-org/demo repo", "sample-org", "a/b/c", ""]) {
    assert.equal(isGithubRepo(repo), tryAdd(repo), repo);
  }
  for (const v of [null, undefined, 3, {}, ["a/b"]]) assert.equal(isGithubRepo(v), false);
});

// ---- gcloud ----

const VM: CloudSpec = { resource: "instance", name: "gpu-test-1", zone: "us-central1-a", project: "demo-project-1" };
const cloudFailed = (r: CloudState): { reason: string; note: string } => {
  assert.equal(r.ok, false);
  return r.ok ? { reason: "", note: "" } : { reason: r.reason, note: r.note };
};

test("gcloud: one describe run per question, with the state and the creation time read from one line", async () => {
  const exec = fakeExec((c) => (c.args.includes("tpus") ? { stdout: "READY\t2026-12-09T08:30:00.123456789Z\n" } : { stdout: "RUNNING\t2026-12-09T01:00:00.000-08:00\n" }));
  const cloud = gcloudPort({ env: ENV, platform: "linux", exec });
  assert.deepEqual(await cloud.state(VM), { ok: true, state: "RUNNING", created_at_ms: Date.parse("2026-12-09T09:00:00.000Z") });
  assert.deepEqual(await cloud.state({ resource: "tpu", name: "tpu-test-1", zone: "us-central2-b", project: null }), { ok: true, state: "READY", created_at_ms: Date.parse("2026-12-09T08:30:00.123Z") });
  // A lease with no zone is asked about with no --zone: gcloud's default applies.
  await cloud.state({ ...VM, zone: null, project: null });
  assert.deepEqual(exec.calls.map((c) => [c.file, c.args]), [
    ["gcloud", ["compute", "instances", "describe", "gpu-test-1", "--zone", "us-central1-a", "--project", "demo-project-1", "--format=value(status,creationTimestamp)"]],
    ["gcloud", ["compute", "tpus", "tpu-vm", "describe", "tpu-test-1", "--zone", "us-central2-b", "--format=value(state,createTime)"]],
    ["gcloud", ["compute", "instances", "describe", "gpu-test-1", "--format=value(status,creationTimestamp)"]],
  ]);
  for (const c of exec.calls) {
    assert.equal(c.opts.timeoutMs, GCLOUD_TIMEOUT_MS);
    assert.equal(c.opts.maxBuffer, GCLOUD_MAX_BUFFER);
    assert.equal(c.opts.cwd, undefined);
    assert.deepEqual(c.opts.env, { ...ENV, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" });
  }
  assert.deepEqual({ ...GCLOUD_ENV }, { CLOUDSDK_CORE_DISABLE_PROMPTS: "1" });
  // A state with no time is still a state; the caller sees that the time is unknown.
  assert.deepEqual(await gcloudPort({ env: ENV, platform: "darwin", exec: fakeExec(() => ({ stdout: "TERMINATED\n" })) }).state(VM), { ok: true, state: "TERMINATED", created_at_ms: null });
  assert.deepEqual(await gcloudPort({ env: ENV, platform: "darwin", exec: fakeExec(() => ({ stdout: "TERMINATED\tnot-a-time\n" })) }).state(VM), { ok: true, state: "TERMINATED", created_at_ms: null });
});

test("gcloud: on Windows nothing runs and the answer is unsupported", async () => {
  const exec = fakeExec(() => ({ stdout: "RUNNING\t2026-12-09T01:00:00Z\n" }));
  const cloud = gcloudPort({ env: ENV, platform: "win32", exec });
  assert.deepEqual(await cloud.state(VM), { ok: false, reason: "unsupported", note: "Align could not check the VM state on Windows." });
  assert.deepEqual(await cloud.state({ ...VM, resource: "tpu", zone: null }), { ok: false, reason: "unsupported", note: GCLOUD_NOTES.unsupported });
  assert.equal(exec.calls.length, 0);
  // With no exec given, the Windows answer still starts nothing (the gcloud shim would record a run).
  assert.equal(cloudFailed(await gcloudPort({ env: ENV, platform: "win32" }).state(VM)).reason, "unsupported");
  assertNoShimRun();
});

test("gcloud: failures map to fixed reasons and fixed notes, and nothing from stderr is ever returned", async () => {
  const cases: readonly (readonly [Partial<ExecResult>, string, string])[] = [
    [{ code: 127, stderr: `spawn gcloud ENOENT ${STDERR_SECRET}` }, "not_installed", GCLOUD_NOTES.not_installed],
    [{ code: 1, stderr: `ERROR: (gcloud.compute.instances.describe) Could not fetch resource:\n - The resource 'projects/demo-project-1/zones/us-central1-a/instances/gpu-test-1' was not found ${STDERR_SECRET}` }, "not_found", GCLOUD_NOTES.not_found],
    // Another machine, a longer name, the project itself, or a missing permission: this machine may still be running.
    [{ code: 1, stderr: `ERROR: Could not fetch resource:\n - The resource 'projects/demo-project-1/zones/us-central1-a/instances/gpu-test-10' was not found ${STDERR_SECRET}` }, "error", GCLOUD_NOTES.error],
    [{ code: 1, stderr: `ERROR: Could not fetch resource:\n - The resource 'projects/demo-project-1' was not found ${STDERR_SECRET}` }, "error", GCLOUD_NOTES.error],
    [{ code: 1, stderr: `ERROR: Required permission for 'projects/demo-project-1/zones/us-central1-a/instances/gpu-test-1'\n - The resource 'projects/demo-project-1' was not found ${STDERR_SECRET}` }, "error", GCLOUD_NOTES.error],
    [{ code: 1, stderr: `ERROR: Could not fetch resource:\n - Required 'compute.instances.get' permission for 'projects/demo-project-1/zones/us-central1-a/instances/gpu-test-1' ${STDERR_SECRET}` }, "error", GCLOUD_NOTES.error],
    [{ code: 1, stderr: `ERROR: (gcloud.compute.instances.describe) You do not currently have an active account selected. ${STDERR_SECRET}` }, "error", GCLOUD_SIGN_IN_NOTE],
    [{ code: 1, stderr: `ERROR: (gcloud.compute.instances.describe) Underspecified resource [gpu-test-1]. Specify the [--zone] flag. ${STDERR_SECRET}` }, "error", GCLOUD_NO_ZONE_NOTE],
    [{ code: 1, stderr: `ERROR: something else ${STDERR_SECRET}` }, "error", GCLOUD_NOTES.error],
    [{ code: 126, stderr: `gcloud: could not start ${STDERR_SECRET}` }, "error", GCLOUD_NOTES.error],
    [{ code: null, timedOut: true, stderr: STDERR_SECRET }, "error", GCLOUD_TIMEOUT_NOTE],
    [{ code: null, overflow: true, stdout: "RUNNING", stderr: STDERR_SECRET }, "error", GCLOUD_UNREADABLE_NOTE],
    [{ code: 0, stdout: `running quietly ${STDERR_SECRET}` }, "error", GCLOUD_UNREADABLE_NOTE],
    [{ code: 0, stdout: "" }, "error", GCLOUD_UNREADABLE_NOTE],
  ];
  for (const [result, reason, note] of cases) {
    const r = await gcloudPort({ env: ENV, platform: "linux", exec: fakeExec(() => result) }).state(VM);
    assert.deepEqual(cloudFailed(r), { reason, note }, JSON.stringify(result));
    assert.ok(!JSON.stringify(r).includes(STDERR_SECRET), "program output never leaves the port in a failure");
  }
  assert.equal(cloudFailed(await gcloudPort({ env: ENV, platform: "linux", exec: fakeExec() }).state(VM)).reason, "not_installed");
  // A TPU VM is named by its node path.
  const tpu: CloudSpec = { resource: "tpu", name: "tpu-test-1", zone: "us-central2-b", project: null };
  const gone = fakeExec(() => ({ code: 1, stderr: "ERROR: (gcloud.compute.tpus.tpu-vm.describe) NOT_FOUND: Resource 'projects/demo-project-1/locations/us-central2-b/nodes/tpu-test-1' was not found" }));
  assert.deepEqual(cloudFailed(await gcloudPort({ env: ENV, platform: "linux", exec: gone }).state(tpu)), { reason: "not_found", note: GCLOUD_NOTES.not_found });
  assert.deepEqual(cloudFailed(await gcloudPort({ env: ENV, platform: "linux", exec: gone }).state({ ...tpu, name: "tpu-test-2" })), { reason: "error", note: GCLOUD_NOTES.error });
  for (const note of GCLOUD_FIXED_NOTES) assert.ok(!/[\u2014\u2013]/.test(note) && note.endsWith("."), note);
});

test("gcloud: a name, zone or project that a lease could not hold never reaches a command line", async () => {
  const exec = fakeExec(() => ({ stdout: "RUNNING\n" }));
  const cloud = gcloudPort({ env: ENV, platform: "linux", exec });
  const bad: unknown[] = [
    { ...VM, name: "--project=other" }, { ...VM, name: "gpu-test-1;id" }, { ...VM, name: "GPU-1" }, { ...VM, name: "" }, { ...VM, name: "a".repeat(64) }, { ...VM, name: "gpu test" },
    { ...VM, zone: "us-central1-a --project other" }, { ...VM, zone: "--format=json" }, { ...VM, zone: "" }, { ...VM, zone: "us-central1" }, { ...VM, zone: 5 },
    { ...VM, project: "x" }, { ...VM, project: "Demo-Project" }, { ...VM, project: "demo-project-1 --quiet" }, { ...VM, project: "" }, { ...VM, project: 7 },
    { ...VM, resource: "disk" }, { ...VM, resource: undefined }, { ...VM, name: undefined }, null, "gpu-test-1",
  ];
  for (const spec of bad) {
    assert.deepEqual(cloudFailed(await cloud.state(spec as CloudSpec)), { reason: "error", note: GCLOUD_INVALID_NOTE }, JSON.stringify(spec));
    assert.equal(describeArgs(spec as CloudSpec), null);
  }
  assert.equal(exec.calls.length, 0, "no program ran for any refused value");
  // The patterns are the ones a lease watch is stored under.
  for (const [re, good, wrong] of [[GCE_NAME, "gpu-test-1", "Gpu"], [GCE_ZONE, "us-central1-a", "us-central1"], [GCP_PROJECT, "demo-project-1", "x"]] as const) {
    assert.equal(re.test(good), true);
    assert.equal(re.test(wrong), false);
  }
  assert.deepEqual(describeArgs({ resource: "tpu", name: "tpu-test-1", zone: null, project: "demo-project-1" }), ["compute", "tpus", "tpu-vm", "describe", "tpu-test-1", "--project", "demo-project-1", "--format=value(state,createTime)"]);
});

// ---- the fakes later tests build on ----

test("the fake ports answer from their script and record what they were asked", async () => {
  const gh = fakeGithub({ pull: { ok: true, value: { state: "open", merged: false, head_sha: SHA, head_ref: "main", title: "Synthetic" } }, run: (_repo, id) => ({ ok: false, reason: "not_found", note: `run ${id}` }) });
  assert.equal((await gh.pull(REPO, 12)).ok, true);
  assert.deepEqual(await gh.run(REPO, 9), { ok: false, reason: "not_found", note: "run 9" });
  assert.deepEqual(await gh.checks(REPO, SHA), { ok: false, reason: "error", note: FAKE_GH_UNSCRIPTED });
  gh.set({ checks: { ok: true, value: { total: 1, pending: 0, failed: [], passed: 1, unread: 0 } } });
  assert.equal((await gh.checks(REPO, SHA)).ok, true);
  assert.deepEqual(gh.calls.map((c) => c.method), ["pull", "run", "checks", "checks"]);
  assert.deepEqual(gh.calls[0].args, [REPO, 12]);

  const cloud = fakeCloud();
  assert.deepEqual(await cloud.state(VM), { ok: true, state: "TERMINATED", created_at_ms: null });
  cloud.set((spec) => ({ ok: true, state: spec.zone ? "RUNNING" : "STOPPING", created_at_ms: MC_T0 }));
  assert.deepEqual(await cloud.state(VM), { ok: true, state: "RUNNING", created_at_ms: MC_T0 });
  assert.deepEqual(cloud.calls, [VM, VM]);

  const notify = fakeNotify();
  assert.equal(notify.available(), true);
  assert.deepEqual(await notify.show("Synthetic title", "Synthetic body", "high"), { ok: true, note: "Shown (synthetic)." });
  assert.deepEqual(notify.shown, [{ title: "Synthetic title", body: "Synthetic body", severity: "high" }]);
  assert.equal((await fakeNotify({ ok: false }).show("t", "b", "low")).ok, false);
  assert.equal(fakeNotify({ available: false, name: "none" }).available(), false);

  const exec = routedExec({ "gh api": { stdout: "{}" }, "gh api repos/sample-org/demo-repo/pulls": { stdout: "[]" } });
  assert.equal((await exec("gh", ["api", "repos/sample-org/demo-repo/pulls/1"], { timeoutMs: 1, maxBuffer: 1, env: {} })).stdout, "[]", "the longest route wins");
  assert.equal((await exec("gh", ["api", "user"], { timeoutMs: 1, maxBuffer: 1, env: {} })).stdout, "{}");
  assert.equal((await exec("gcloud", ["version"], { timeoutMs: 1, maxBuffer: 1, env: {} })).code, 127);
  assert.deepEqual(execLines(exec.calls), ["gh api repos/sample-org/demo-repo/pulls/1", "gh api user", "gcloud version"]);
  assertNoShimRun();
});

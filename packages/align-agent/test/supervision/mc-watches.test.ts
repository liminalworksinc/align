// Zero-token watches (engine/watches.ts): validation, limits, agent path rules, safe patterns, and the row lifecycle.
// Every repo, folder, session, mission, pull request, VM and label in this file is SYNTHETIC; folders are temporary
// and the clock is injected (MC_T0), so nothing here waits or touches the real home.
import "./mc-support/no-network.ts";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tx, type Db } from "../../src/supervision/db/open.ts";
import { AUTO_HEAL_MAX_PER_SHA, AUTO_HEAL_MAX_TOTAL } from "../../src/supervision/engine/mc-thresholds.ts";
import {
  AGENT_KINDS, CMD_EXIT_UNSUPPORTED, DEFAULT_TTL_MS, DUE_WATCHES_SQL, GITHUB_POLL_MS, HARD_LINK_REFUSED, LEASE_POLL_MS, LOCAL_POLL_MS, MAX_ACTIVE_WATCHES, MAX_AGENT_WATCHES, MAX_AUTO_WATCHES,
  CANCEL_LEASE_PERSON_ONLY, CANCEL_PERSON_ONLY, MAX_GITHUB_WATCHES, WatchError, addWatch, agentDenyDirs, agentPathAllowed, agentRealPathAllowed, agentWatchPathOk, cancelWatch, clipText,
  dueWatches, expireWatches, failWatch, fileMtimeState, fileWatchState, listWatches, openWatchedFile, recordCheck, recordHeal, regexCost, remoteRepo, safeRegex, triggerWatch,
  type AddWatchInput,
  type WatchCreator, type WatchKind, type WatchPathHost, type WatchRow,
} from "../../src/supervision/engine/watches.ts";
import { MC_T0, missionIdFor, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CREATORS: WatchCreator[] = ["human_cli", "human_ui", "human_remote", "agent_mcp", "agent_cli", "auto_watcher"];
const posixOnly = { skip: process.platform === "win32" ? "symlinks need extra rights on Windows (no Windows runner)" : false };

/** The WatchError code fn throws, or "no error". */
function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof WatchError, `expected a WatchError, got ${String(e)}`);
    return e.code;
  }
  return "no error";
}

function errOf(fn: () => unknown): WatchError {
  try {
    fn();
  } catch (e) {
    if (e instanceof WatchError) return e;
    throw e;
  }
  throw new Error("expected a WatchError");
}

/** A git config file (no git run) whose remotes have these URLs, at <dir>/.git/config. */
function gitRemotes(dir: string, urls: Record<string, string>): void {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  const text = Object.entries(urls).map(([name, url]) => `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`).join("");
  fs.writeFileSync(path.join(dir, ".git", "config"), `[core]\n\tbare = false\n${text}`);
}

/** A database plus a real temporary repository folder (remote sample-org/demo-repo) and one agent session working in it. */
function setup(): { db: Db; home: string; repo: string; elsewhere: string; session: string } {
  const { db, home } = tmpDb();
  const base = tmpDir("align-mc-watch-");
  const repo = path.join(base, "repo");
  const elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(path.join(repo, "logs"), { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  gitRemotes(repo, { origin: "git@github.com:sample-org/demo-repo.git" });
  const session = String(seedSession(db, { repo_root: repo, cwd: repo }).session_id);
  return { db, home, repo, elsewhere, session };
}

const pidWatch = (created_by: WatchCreator, pid = 4242, over: Partial<AddWatchInput> = {}): AddWatchInput => ({ kind: "pid", target: { pid }, created_by, ...over });

test("cmd_exit is refused for every creator, a person in the CLI included", () => {
  const { db } = setup();
  for (const by of CREATORS) {
    const e = errOf(() => addWatch(db, { kind: "cmd_exit", target: {}, created_by: by }, MC_T0));
    assert.equal(e.code, "not_allowed", by);
    assert.equal(e.message, "Command watches are not supported yet.");
  }
  assert.equal(listWatches(db, { limit: 10 }).length, 0);
});

test("cloud_vm_lease and colab_lease are refused for every creator but auto_watcher", () => {
  const { db, session } = setup();
  const vm = { provider: "gcp" as const, resource: "instance" as const, names: ["gpu-test-1"], zone: "us-central1-a", project: "demo-project-1" };
  for (const by of CREATORS.filter((c) => c !== "auto_watcher")) {
    assert.equal(errCode(() => addWatch(db, { kind: "cloud_vm_lease", target: vm, created_by: by }, MC_T0)), "not_allowed", by);
    assert.equal(errCode(() => addWatch(db, { kind: "colab_lease", target: { colab_url_sha: "a".repeat(16) }, created_by: by }, MC_T0)), "not_allowed", by);
  }
  const row = addWatch(db, { kind: "cloud_vm_lease", target: vm, created_by: "auto_watcher", created_session_id: session, wake_session_id: session, ttl_ms: 7 * DAY }, MC_T0);
  assert.equal(row.created_by, "auto_watcher");
  assert.equal(row.poll_interval_ms, LEASE_POLL_MS);
  assert.deepEqual(JSON.parse(row.target_json), vm);
  assert.equal(row.label, "Cloud VM gpu-test-1");
  assert.equal(row.wake_target_session_id, session);
  assert.equal(row.created_session_id, session);
  const tpu = addWatch(db, { kind: "cloud_vm_lease", target: { ...vm, resource: "tpu", project: null }, created_by: "auto_watcher" }, MC_T0);
  assert.equal(JSON.parse(tpu.target_json).project, null);
  assert.equal(tpu.label, "TPU VM gpu-test-1");
  const colab = addWatch(db, { kind: "colab_lease", target: { colab_url_sha: "0123456789abcdef" }, created_by: "auto_watcher" }, MC_T0);
  assert.equal(colab.poll_interval_ms, LEASE_POLL_MS);
  // Lease targets carry only validated names.
  for (const bad of [{ ...vm, names: ["Bad_Name"] }, { ...vm, names: [] }, { ...vm, zone: "us central" }, { ...vm, project: "x" }, { ...vm, provider: "aws" }]) {
    assert.equal(errCode(() => addWatch(db, { kind: "cloud_vm_lease", target: bad as never, created_by: "auto_watcher" }, MC_T0)), "invalid", JSON.stringify(bad));
  }
  assert.equal(errCode(() => addWatch(db, { kind: "colab_lease", target: { colab_url_sha: "https://colab.example.test/x" }, created_by: "auto_watcher" }, MC_T0)), "invalid");
});

test("AGENT_KINDS lists the seven kinds agents may add", () => {
  assert.deepEqual([...AGENT_KINDS].sort(), ["file_mtime", "file_regex", "github_ci", "github_pr", "pid", "session_done", "session_idle"]);
  assert.ok(Object.isFrozen(AGENT_KINDS));
});

test("agent file_regex: a regex is refused, literal contains inside the repo root is accepted", () => {
  const { db, repo, session } = setup();
  const file = path.join(repo, "logs", "build.log");
  const e = errOf(() => addWatch(db, { kind: "file_regex", target: { path: file, regex: "ERROR" }, created_by: "agent_mcp", created_session_id: session }, MC_T0));
  assert.equal(e.code, "invalid");
  assert.match(e.message, /literal text/);
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file, regex: "ERROR" }, created_by: "agent_cli", repo_root: repo, cwd: repo }, MC_T0)), "invalid");
  const row = addWatch(db, { kind: "file_regex", target: { path: file, contains: "DONE" }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.equal(row.status, "active");
  assert.equal(row.created_by, "agent_mcp");
  assert.equal(row.poll_interval_ms, LOCAL_POLL_MS);
  assert.deepEqual(JSON.parse(row.target_json), { path: file, contains: "DONE" });
  assert.equal(row.repo_root, repo, "repo root from the creating session");
  assert.equal(row.label, "Text in build.log");
  // Exactly one of contains and regex; contains is one line of at most 200 characters.
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file, contains: "a", regex: "b" }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file, contains: "x".repeat(201) }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file, contains: "a\nb" }, created_by: "human_cli" }, MC_T0)), "invalid");
});

test("people may watch with a safe regex; an unsafe one is refused as unsafe_regex", () => {
  const { db, repo } = setup();
  const file = path.join(repo, "logs", "build.log");
  const row = addWatch(db, { kind: "file_regex", target: { path: file, regex: "ERROR: .*timeout" }, created_by: "human_cli" }, MC_T0);
  assert.equal(JSON.parse(row.target_json).regex, "ERROR: .*timeout");
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file, regex: "(a+)+$" }, created_by: "human_cli" }, MC_T0)), "unsafe_regex");
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: file, regex: 42 as never }, created_by: "human_cli" }, MC_T0)), "invalid");
});

test("safeRegex refuses backreferences, lookbehinds, nested quantifiers, alternation under a repeat, and long patterns", () => {
  for (const bad of ["(a+)+$", "(\\w*)*", "(a|aa)+", "(x)\\1", "(?<n>x)\\k<n>", "(?<=a)b", "(?<!a)b", "((a+)b)+", "(a{2,})*", "(?:a?)+", "(?<g>a+){2,}",
    "x".repeat(201), "", "(unclosed"]) {
    assert.equal(errCode(() => safeRegex(bad)), "unsafe_regex", JSON.stringify(bad));
  }
  for (const ok of ["ERROR: .*timeout", "^\\d+ passed$", "(foo)+", "(a+)?", "[(a+)+]", "\\(a+\\)+", "a\\\\1", "(?<name>done)", "(?=x)x", "(ab){1}", "x".repeat(200),
    "\\u{1F600}+", "\\p{L}+"]) {
    const re = safeRegex(ok);
    assert.ok(re instanceof RegExp, ok);
    assert.equal(re.flags, "u");
  }
  assert.ok(safeRegex("ERROR: .*timeout").test("ERROR: request timeout after 30 s"));
  // A bounded repeat of alternatives that start alike is refused as an exponential form, and the cost check alone
  // would refuse it too (each pass multiplies the paths: 4 alternatives, 9 passes).
  const alt = errOf(() => safeRegex("(?:a|ab|abc|abcd){1,9}x"));
  assert.match(alt.message, /repeated group that itself repeats or has alternatives/);
  assert.ok(regexCost("(?:a|ab|abc|abcd){1,9}x").ways > 256, JSON.stringify(regexCost("(?:a|ab|abc|abcd){1,9}x")));
  assert.deepEqual(regexCost("(?:ab|cd){1,9}x"), regexCost("(?:ab){1,9}x"), "alternatives that cannot start alike add no paths");
});

test("safeRegex refuses the slow polynomial forms: two unbounded repeats that can trade characters, or too many optional paths", () => {
  for (const bad of [".*.*x", ".*.*.*x", "a*a*b", "\\s+\\s+$", "\\d+\\w+x", "[\\s\\S]*[\\s\\S]*x", ".*ERROR.*timeout.*",
    ".*a.*b", "\\w+\\s*\\w+", "(?:ab)+(?:ab)+x", "x\\p{L}+\\p{L}+y", "a?".repeat(30) + "a".repeat(30), "(a|a)".repeat(12),
    // A bounded or optional part next to an unbounded repeat multiplies its scan by every length it can take.
    ".*(?:a{0,15})x", ".*a?a?a?a?x", ".*a{0,200}x", ".*\\d{0,10}%", "a{1,200}a{1,200}x", "\\d+\\.?\\d*s"]) {
    const e = errOf(() => safeRegex(bad));
    assert.equal(e.code, "unsafe_regex", JSON.stringify(bad));
    assert.match(e.message, /slow/);
    assert.doesNotMatch(e.message, /repeated group/, `${bad}: refused by the cost check, not the exponential one`);
    const cost = regexCost(bad);
    assert.ok(cost.deg > 1 || cost.ways > (cost.deg > 0 ? 4 : 256), `${bad} ${JSON.stringify(cost)}`);
  }
  // A repeat followed by a character it cannot match, or one at the very end, stays linear per start: accepted. So
  // does an optional part that every next character stops (`(\.\d+)?s`), and `\w+\s*=\s*\w+x`, whose first `\w+`
  // only the space or "=" can follow (quadratic per line at worst, like `\d+ passed`).
  for (const ok of ["\\d+ passed, \\d+ failed", "[^\"]+\"[^\"]+\"", "^Epoch \\d+/\\d+", "loss=\\d+\\.\\d+", "\\bFAILED\\b", "(?:error|warning): .*",
    "\\w+$", "^\\s*\\d+%", "foo|bar|baz", "Step \\d+/\\d+: loss \\d+", "a{1,3}b", "x.*", "\\(a+\\)+", "\\d+(\\.\\d+)?s", "\\d+(\\.\\d+)s",
    "\\d+/\\d+ \\[=+>?\\.*\\]", "step \\d{1,6}", "\\w+\\s*=\\s*\\w+x", "[A-Z]+-\\d+"]) {
    assert.ok(safeRegex(ok) instanceof RegExp, ok);
    // Linear per start position (at most one unbounded repeat that matters) with few extra paths: quadratic per line at worst.
    const cost = regexCost(ok);
    assert.ok(cost.deg <= 1 && cost.ways <= 4, `${ok} ${JSON.stringify(cost)}`);
  }
});

test("safeRegex says what is slow and how to fix it, in plain words", () => {
  const two = errOf(() => safeRegex(".*a.*b"));
  assert.equal(two.message, "The pattern has two repeats without a limit (*, + or {n,}) that can match the same text, as in .*a.*b or \\w+\\s*\\w+, which can make matching very slow. A watch already matches anywhere in a line, so a leading .* is not needed. Use a simpler pattern.");
  const paths = errOf(() => safeRegex(".*a?a?a?a?x"));
  assert.equal(paths.message, "The pattern has too many optional parts, ranges like {0,9} or {1,200}, or alternatives that can match the same text, which can make matching very slow. Use a simpler pattern.");
  for (const e of [two, paths]) assert.doesNotMatch(e.message, /deg|ways|polynomial|backtrack/);
});

test("safeRegex refuses repeats hidden behind a lookahead, \\b or \\B (each split reruns the lookahead, and an assertion can still fail)", () => {
  // Each of these was accepted before as deg 0 or 1, and takes seconds on one 4 KB line (cubic in the line).
  for (const bad of [".*(?=.*x)", "a.*(?=.*b)", "\\w+(?=.*!)", "(?=.*a).*(?=.*b)", "\\s*(?=\\s*x)", ".*.*\\b", "a*?.*?(?=b)", ".*.*(?=x)",
    "\\d+(?=.*x)", "\\s*\\s*\\b", " * *\\b", "(?=.{2,}\\s{2,}\\b)[^a]+x$", "\\d+(?=.* failed)", "\\S+(?=.*\\.log)",
    // Inside a lookahead a trailing repeat is no free end: the lookahead runs again at every split before it.
    "\\S*?(?!.*)", "b*(?!\\w+)\\B", "7*\\d[a-z]?(?!\\w*)", "!+?(?=(?=.+)b)\\b"]) {
    const e = errOf(() => safeRegex(bad));
    assert.equal(e.code, "unsafe_regex", bad);
    assert.match(e.message, /slow/, bad);
    assert.ok(regexCost(bad).deg >= 2, `${bad} ${JSON.stringify(regexCost(bad))}`);
  }
  // Lookaheads and boundaries that add no splits stay allowed.
  for (const ok of ["(?=x)x", "\\bFAILED\\b", "\\w+\\b", "^(?=.*ERROR).*timeout", "(?=.*x)", "ERROR\\b.*", "\\d+\\b passed", "(?!WARN)\\w+:"]) {
    assert.ok(safeRegex(ok) instanceof RegExp, ok);
    assert.ok(regexCost(ok).deg <= 1, `${ok} ${JSON.stringify(regexCost(ok))}`);
  }
});

test("agent paths must stay inside the session's repository or working folder", () => {
  const { db, repo, elsewhere, session } = setup();
  const outside = path.join(elsewhere, "x.log");
  for (const by of ["agent_mcp", "agent_cli"] as const) {
    assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: outside }, created_by: by, created_session_id: session }, MC_T0)), "forbidden_path", by);
  }
  // A relative path resolves against the working folder; "../" cannot climb out.
  const rel = addWatch(db, { kind: "file_mtime", target: { path: "logs/out.txt" }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.equal(JSON.parse(rel.target_json).path, path.join(repo, "logs", "out.txt"));
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: "../elsewhere/x.log" }, created_by: "agent_mcp", created_session_id: session }, MC_T0)), "forbidden_path");
  // No repository and no folder known: nothing is inside.
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: path.join(repo, "a.log") }, created_by: "agent_cli" }, MC_T0)), "forbidden_path");
  // A working folder that is a whole disk does not count.
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: path.join(repo, "a.log") }, created_by: "agent_cli", cwd: path.parse(repo).root }, MC_T0)), "forbidden_path");
  // The cwd given by the surface counts as well as the repo root.
  const viaCwd = addWatch(db, { kind: "file_mtime", target: { path: outside }, created_by: "agent_cli", cwd: elsewhere }, MC_T0);
  assert.equal(viaCwd.created_by, "agent_cli");
  // A person may watch any absolute path; a relative path with no folder to resolve against is refused for everyone.
  assert.equal(addWatch(db, { kind: "file_mtime", target: { path: outside }, created_by: "human_cli" }, MC_T0).status, "active");
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: "x.log" }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: "/synthetic/a\0b" }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: "/" + "x".repeat(1024) }, created_by: "human_cli" }, MC_T0)), "invalid");
});

test("agent paths are refused under the supervision home and under ~/.ssh, ~/.aws and ~/.config/gcloud", () => {
  const { db, home } = setup();
  // A session working in the folder that holds the supervision home (the test database's folder).
  const parent = path.dirname(home);
  const s1 = String(seedSession(db, { repo_root: parent, cwd: parent }).session_id);
  assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: path.join(home, "align.db") }, created_by: "agent_mcp", created_session_id: s1 }, MC_T0)), "forbidden_path");
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: path.join(home, "mission-mode.json"), contains: "true" }, created_by: "agent_cli", created_session_id: s1 }, MC_T0)), "forbidden_path");
  assert.equal(addWatch(db, { kind: "file_mtime", target: { path: path.join(home, "align.db") }, created_by: "human_cli" }, MC_T0).status, "active", "a person may");

  // ALIGN_SUPERVISION_HOME, when set, is refused too.
  const configured = path.join(parent, "configured-home");
  const saved = process.env.ALIGN_SUPERVISION_HOME;
  process.env.ALIGN_SUPERVISION_HOME = configured;
  try {
    assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: path.join(configured, "status.json") }, created_by: "agent_mcp", created_session_id: s1 }, MC_T0)), "forbidden_path");
  } finally {
    if (saved === undefined) delete process.env.ALIGN_SUPERVISION_HOME;
    else process.env.ALIGN_SUPERVISION_HOME = saved;
  }

  // A session working in the (temporary) home folder still cannot watch credential or agent-configuration folders.
  const userHome = os.homedir();
  const s2 = String(seedSession(db, { repo_root: userHome, cwd: userHome }).session_id);
  for (const rel of [".ssh/id_synthetic", ".aws/credentials", ".config/gcloud/credentials.db", ".align-local/align.db", ".align/credentials.json",
    ".claude/settings.json", ".claude.json", ".codex/auth.json", ".gemini/settings.json", ".cursor/mcp.json", ".config/gh/hosts.yml", ".netrc",
    ".docker/config.json", ".kube/config", ".gnupg/private-keys-v1.d/x.key", ".git-credentials", ".npmrc", ".pypirc", ".azure/accessTokens.json",
    ".local/share/opencode/auth.json", ".local/state/opencode/x.json", ".config/opencode/opencode.json", ".config/openai/auth.json",
    ".antigravity/settings.json", ".config/align/config.json"]) {
    assert.equal(errCode(() => addWatch(db, { kind: "file_mtime", target: { path: path.join(userHome, rel) }, created_by: "agent_mcp", created_session_id: s2 }, MC_T0)), "forbidden_path", rel);
  }
  assert.equal(addWatch(db, { kind: "file_mtime", target: { path: path.join(userHome, ".config", "other", "x.toml") }, created_by: "agent_mcp", created_session_id: s2 }, MC_T0).status, "active");
});

test("an agent path that leads out of the repository through a symlink is refused", posixOnly, () => {
  const { db, repo, elsewhere, session } = setup();
  const ssh = path.join(os.homedir(), ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, "id_synthetic"), "synthetic key text");
  fs.symlinkSync(ssh, path.join(repo, "keys"));
  fs.symlinkSync(elsewhere, path.join(repo, "out"));
  fs.symlinkSync(path.join(repo, "logs"), path.join(repo, "logs-link"));
  for (const p of [path.join(repo, "keys", "id_synthetic"), path.join(repo, "out", "x.log"), path.join(repo, "out", "not-yet", "x.log")]) {
    assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: p, contains: "BEGIN" }, created_by: "agent_mcp", created_session_id: session }, MC_T0)), "forbidden_path", p);
  }
  // A link that stays inside the repository is fine.
  assert.equal(addWatch(db, { kind: "file_mtime", target: { path: path.join(repo, "logs-link", "a.log") }, created_by: "agent_mcp", created_session_id: session }, MC_T0).status, "active");
});

test("an agent file watch is checked again when read: a symlink swapped in after it was added is refused", posixOnly, () => {
  const { db, repo, elsewhere, session } = setup();
  const ssh = path.join(os.homedir(), ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, "id_synthetic"), "synthetic key text");
  const file = path.join(repo, "logs", "build.log");
  fs.writeFileSync(file, "synthetic build log\n");
  const row = addWatch(db, { kind: "file_regex", target: { path: file, contains: "BEGIN" }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.equal(row.repo_root, repo, "the root the path was accepted under");
  assert.equal(agentWatchPathOk(db, row), true);
  const opened = openWatchedFile(db, row);
  assert.ok(opened.ok);
  if (opened.ok) {
    assert.equal(fs.readFileSync(opened.fd, "utf8"), "synthetic build log\n");
    fs.closeSync(opened.fd);
  }

  // The file becomes a link to a key; then the folder becomes a link out of the repository.
  fs.rmSync(file);
  fs.symlinkSync(path.join(ssh, "id_synthetic"), file);
  assert.equal(agentWatchPathOk(db, row), false);
  assert.deepEqual(openWatchedFile(db, row), { ok: false, state: "refused" });
  fs.rmSync(path.join(repo, "logs"), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "build.log"), "outside\n");
  fs.symlinkSync(elsewhere, path.join(repo, "logs"));
  assert.deepEqual(openWatchedFile(db, row), { ok: false, state: "refused" });

  // A person's watch on the same path is read as given; a missing file is absent; a file that became a folder is unreadable.
  const human = addWatch(db, { kind: "file_mtime", target: { path: file }, created_by: "human_cli" }, MC_T0);
  const h = openWatchedFile(db, human);
  assert.ok(h.ok);
  if (h.ok) fs.closeSync(h.fd);
  const gone = addWatch(db, { kind: "file_mtime", target: { path: path.join(repo, "nothing-here.log") }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.deepEqual(openWatchedFile(db, gone), { ok: false, state: "absent" });
  const later = path.join(repo, "later.log");
  fs.writeFileSync(later, "synthetic\n");
  const turned = addWatch(db, { kind: "file_mtime", target: { path: later }, created_by: "human_cli" }, MC_T0);
  fs.rmSync(later);
  fs.mkdirSync(later);
  assert.deepEqual(openWatchedFile(db, turned), { ok: false, state: "unreadable" });
  assert.equal(fileWatchState(db, turned), "unreadable");
  // Rows that are not an agent's file watch pass the read-time path check.
  assert.equal(agentWatchPathOk(db, addWatch(db, pidWatch("agent_mcp", 77), MC_T0)), true);
});

test("an agent watch accepted under its working folder stores that folder, and the read check confines it there", () => {
  const { db, elsewhere } = setup();
  const row = addWatch(db, { kind: "file_mtime", target: { path: path.join(elsewhere, "x.log") }, created_by: "agent_cli", cwd: elsewhere }, MC_T0);
  assert.equal(row.repo_root, elsewhere);
  assert.equal(agentWatchPathOk(db, row), true);
  assert.equal(agentWatchPathOk(db, { ...row, repo_root: null }), false, "no root, nothing is inside");
  assert.equal(agentWatchPathOk(db, { ...row, target_json: "{not json" }), false);
});

test("the path as given is refused before the file system is asked about it", () => {
  const calls: string[] = [];
  const host: WatchPathHost = { platform: "linux", homedir: () => "/synthetic/home/sampleuser", env: {}, realpath: (p) => (calls.push(p), p) };
  assert.equal(agentRealPathAllowed("/synthetic/elsewhere/secret.log", ["/synthetic/repo"], host), false);
  assert.ok(!calls.some((c) => c.startsWith("/synthetic/elsewhere")), JSON.stringify(calls));
  assert.equal(agentRealPathAllowed("/synthetic/home/sampleuser/.ssh/id_synthetic", ["/synthetic/home/sampleuser"], host), false);
  assert.ok(!calls.some((c) => c.includes("id_synthetic")), JSON.stringify(calls));
  // A path that passes is then checked on its real path.
  assert.equal(agentRealPathAllowed("/synthetic/repo/logs/a.log", ["/synthetic/repo"], host), true);
  assert.ok(calls.includes("/synthetic/repo/logs/a.log"));
  const leaky: WatchPathHost = { ...host, realpath: (p) => (p.startsWith("/synthetic/repo/link") ? p.replace("/synthetic/repo/link", "/synthetic/home/sampleuser/.aws") : p) };
  assert.equal(agentRealPathAllowed("/synthetic/repo/link/credentials", ["/synthetic/repo"], leaky), false);
});

test("deny folders on win32 and from the environment, with an injected host", () => {
  const win: WatchPathHost = {
    platform: "win32",
    homedir: () => "C:\\Users\\sampleuser",
    env: { appdata: "C:\\Users\\sampleuser\\AppData\\Roaming", CLOUDSDK_CONFIG: "D:\\synthetic\\gcloud-config", Path: "C:\\Windows" },
    realpath: (p) => p,
  };
  const deny = agentDenyDirs(win);
  for (const d of ["C:\\Users\\sampleuser\\.ssh", "C:\\Users\\sampleuser\\.claude", "C:\\Users\\sampleuser\\AppData\\Roaming\\gcloud",
    "C:\\Users\\sampleuser\\AppData\\Roaming\\GitHub CLI", "D:\\synthetic\\gcloud-config"]) assert.ok(deny.includes(d), d);
  const home = ["C:\\Users\\sampleuser"];
  assert.equal(agentRealPathAllowed("C:\\Users\\sampleuser\\project\\a.log", home, win), true);
  for (const p of ["C:\\Users\\sampleuser\\AppData\\Roaming\\gcloud\\credentials.db", "c:/users/SAMPLEUSER/.SSH/id_synthetic",
    "C:\\Users\\sampleuser\\AppData\\Roaming\\GitHub CLI\\hosts.yml", "C:\\Users\\sampleuser\\.codex\\auth.json"]) {
    assert.equal(agentRealPathAllowed(p, home, win), false, p);
  }
  assert.equal(agentRealPathAllowed("D:\\synthetic\\gcloud-config\\x", ["D:\\synthetic"], win), false);
  // linux: CLOUDSDK_CONFIG, GH_CONFIG_DIR and XDG_CONFIG_HOME move the folders; case counts.
  const lin: WatchPathHost = { platform: "linux", homedir: () => "/synthetic/home/sampleuser", env: { CLOUDSDK_CONFIG: "/synthetic/gc", GH_CONFIG_DIR: "/synthetic/ghc", XDG_CONFIG_HOME: "/synthetic/xdg" }, realpath: (p) => p };
  for (const p of ["/synthetic/gc/credentials.db", "/synthetic/ghc/hosts.yml", "/synthetic/xdg/gcloud/x", "/synthetic/xdg/gh/hosts.yml"]) {
    assert.equal(agentRealPathAllowed(p, ["/synthetic"], lin), false, p);
  }
  // opencode keeps its config, data and state under the XDG folders when they are set.
  const xdg: WatchPathHost = { ...lin, env: { XDG_CONFIG_HOME: "/synthetic/xc", XDG_DATA_HOME: "/synthetic/xd", XDG_STATE_HOME: "/synthetic/xs" } };
  for (const p of ["/synthetic/xc/opencode/opencode.json", "/synthetic/xd/opencode/auth.json", "/synthetic/xs/opencode/x.json", "/synthetic/xc/openai/auth.json"]) {
    assert.equal(agentRealPathAllowed(p, ["/synthetic"], xdg), false, p);
  }
  assert.equal(agentRealPathAllowed("/synthetic/xd/other/x.json", ["/synthetic"], xdg), true);
  assert.equal(agentRealPathAllowed("/synthetic/xdg/other/x", ["/synthetic"], lin), true);
  assert.equal(agentRealPathAllowed("/synthetic/home/sampleuser/.SSH/x", ["/synthetic/home/sampleuser"], lin), true, "linux compares case");
});

test("darwin: /System/Volumes/Data is the same disk, so the deny folders and roots are compared without it", () => {
  const mac: WatchPathHost = { platform: "darwin", homedir: () => "/Users/sampleuser", env: {}, realpath: (p) => p };
  const data = "/System/Volumes/Data";
  // A root spelled through the data volume still keeps the agent out of ~/.ssh and ~/.aws.
  assert.equal(agentRealPathAllowed(`${data}/Users/sampleuser/.ssh/id_synthetic`, [`${data}/Users/sampleuser`], mac), false);
  assert.equal(agentRealPathAllowed(`${data}/users/SAMPLEUSER/.aws/credentials`, [`${data}/Users/sampleuser`], mac), false);
  const home = os.homedir(); // agentPathAllowed reads this machine's home folder
  assert.equal(agentPathAllowed(`${data}${home}/.ssh/id_synthetic`, { repo_root: `${data}${home}`, cwd: null }, "darwin"), false);
  // The data volume itself is a whole disk, not a usable root.
  assert.equal(agentRealPathAllowed(`${data}/Users/sampleuser/project/a.log`, [data], mac), false);
  assert.equal(agentRealPathAllowed(`${data}/Users/sampleuser/project/a.log`, [`${data}/`], mac), false);
  // A real path that comes back through the data volume is compared the same way.
  const leaky: WatchPathHost = { ...mac, realpath: (p) => p.replace("/Users/sampleuser/project/link", `${data}/Users/sampleuser/.ssh`) };
  assert.equal(agentRealPathAllowed("/Users/sampleuser/project/link/id_synthetic", ["/Users/sampleuser/project"], leaky), false);
  // Both spellings of a folder inside the root are inside it.
  assert.equal(agentRealPathAllowed(`${data}/Users/sampleuser/project/a.log`, ["/Users/sampleuser/project"], mac), true);
  assert.equal(agentRealPathAllowed("/Users/sampleuser/project/a.log", [`${data}/Users/sampleuser/project`], mac), true);
  // Other platforms have no such folder: the prefix is just a folder name there.
  assert.equal(agentRealPathAllowed(`${data}/home/sampleuser/project/a.log`, [`${data}/home/sampleuser/project`], { ...mac, platform: "linux", homedir: () => "/home/sampleuser" }), true);
});

test("darwin, real file system: a credential file named through /System/Volumes/Data is refused", { skip: process.platform === "darwin" && fs.existsSync("/System/Volumes/Data") ? false : "macOS only" }, () => {
  const { db } = setup();
  const home = os.homedir();
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id_synthetic"), "synthetic key text");
  const aliasHome = `/System/Volumes/Data${fs.realpathSync(home)}`;
  const s = String(seedSession(db, { repo_root: aliasHome, cwd: aliasHome }).session_id);
  assert.equal(errCode(() => addWatch(db, { kind: "file_regex", target: { path: path.join(aliasHome, ".ssh", "id_synthetic"), contains: "BEGIN" }, created_by: "agent_mcp", created_session_id: s }, MC_T0)), "forbidden_path");
  const row = { kind: "file_regex" as WatchKind, created_by: "agent_mcp" as WatchCreator, repo_root: aliasHome, target_json: JSON.stringify({ path: path.join(aliasHome, ".ssh", "id_synthetic"), contains: "BEGIN" }) };
  assert.deepEqual(openWatchedFile(db, row), { ok: false, state: "refused" });
});

test("a second name for a deny folder that realpath does not resolve (a bind mount) is refused by device and inode", posixOnly, () => {
  const { db, repo, session } = setup();
  const ssh = path.join(os.homedir(), ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, "id_synthetic"), "synthetic key text");
  fs.symlinkSync(ssh, path.join(repo, "mounted"));
  // This realpath leaves the link alone, as realpath does for a bind mount: by name the file is inside the repository.
  const host: WatchPathHost = { realpath: (p) => path.resolve(p) };
  const p = path.join(repo, "mounted", "id_synthetic");
  assert.equal(agentRealPathAllowed(p, [repo], host), false);
  const row = { kind: "file_regex" as WatchKind, created_by: "agent_mcp" as WatchCreator, repo_root: repo, target_json: JSON.stringify({ path: p, contains: "BEGIN" }) };
  assert.deepEqual(openWatchedFile(db, row, host), { ok: false, state: "refused" });
  // A file that is not under a deny folder passes the same host.
  fs.writeFileSync(path.join(repo, "logs", "ok.log"), "synthetic\n");
  assert.equal(agentRealPathAllowed(path.join(repo, "logs", "ok.log"), [repo], host), true);
  void session;
});

test("openWatchedFile opens exactly the real path it checked: whichever resolution lies, a file outside is never returned", () => {
  const { db, repo, elsewhere } = setup();
  const file = path.join(repo, "logs", "build.log");
  const secret = path.join(elsewhere, "secret.log");
  fs.writeFileSync(file, "synthetic build log\n");
  fs.writeFileSync(secret, "synthetic secret\n");
  const realFile = fs.realpathSync.native(file), realSecret = fs.realpathSync.native(secret);
  const fileIno = fs.statSync(file).ino;
  const row = { kind: "file_regex" as WatchKind, created_by: "agent_mcp" as WatchCreator, repo_root: repo, target_json: JSON.stringify({ path: file, contains: "x" }) };
  const opened: number[] = [];
  // The watched path is resolved twice (the check, then the re-check after the open; the next test pins that count).
  // Either resolution may name the outside file (a folder above it swapped for a link and back at that moment); every
  // combination is tried, and only the one with no lie opens.
  for (let mask = 0; mask < 4; mask++) {
    let n = 0;
    const host: WatchPathHost = {
      realpath: (q) => {
        if (q !== file) return fs.realpathSync.native(q);
        n++;
        return mask & (1 << (n - 1)) ? realSecret : realFile;
      },
    };
    const o = openWatchedFile(db, row, host);
    if (!o.ok) {
      assert.equal(o.state, "refused", `mask ${mask}`);
      continue;
    }
    opened.push(mask);
    assert.equal(fs.fstatSync(o.fd).ino, fileIno, `mask ${mask}: the outside file was opened`);
    assert.equal(o.path, realFile);
    fs.closeSync(o.fd);
  }
  assert.deepEqual(opened, [0], "with no lie the file opens; any lie is refused");
});

test("openWatchedFile, real file system: a folder swapped for a link around the open is refused, swapped back or not", posixOnly, () => {
  const { db, repo, elsewhere } = setup();
  const logs = path.join(repo, "logs"), parked = path.join(repo, "logs-parked");
  const file = path.join(logs, "build.log");
  fs.writeFileSync(file, "synthetic build log\n");
  fs.writeFileSync(path.join(elsewhere, "build.log"), "synthetic secret\n");
  const row = { kind: "file_regex" as WatchKind, created_by: "agent_mcp" as WatchCreator, repo_root: repo, target_json: JSON.stringify({ path: file, contains: "x" }) };
  // Right after the first resolution, logs/ becomes a link to a folder outside, so the open (which follows folder
  // links; O_NOFOLLOW covers only the last component) gets the outside file. Then either the link stays (only the
  // re-resolution sees it) or logs/ is swapped back before the re-resolution (only the device and inode compare sees it).
  for (const swapBack of [false, true]) {
    let n = 0;
    const host: WatchPathHost = {
      realpath: (q) => {
        if (q !== file) return fs.realpathSync.native(q);
        n++;
        const r = fs.realpathSync.native(q);
        if (n === 1) {
          fs.renameSync(logs, parked);
          fs.symlinkSync(elsewhere, logs);
        }
        if (n === 2 && swapBack) {
          fs.rmSync(logs);
          fs.renameSync(parked, logs);
          return fs.realpathSync.native(q);
        }
        return r;
      },
    };
    assert.deepEqual(openWatchedFile(db, row, host), { ok: false, state: "refused" }, `swapBack ${swapBack}`);
    assert.equal(n, 2, `swapBack ${swapBack}`);
    if (fs.lstatSync(logs).isSymbolicLink()) {
      fs.rmSync(logs);
      fs.renameSync(parked, logs);
    }
    const plain = openWatchedFile(db, row);
    assert.ok(plain.ok, "with no swap the file opens");
    if (plain.ok) {
      assert.equal(fs.readFileSync(plain.fd, "utf8"), "synthetic build log\n");
      fs.closeSync(plain.fd);
    }
  }
});

test("files are opened without blocking (a named pipe cannot hang the watchdog), and an agent's without following a last-component link", { skip: process.platform === "win32" ? "O_NONBLOCK and O_NOFOLLOW are POSIX flags" : false }, () => {
  const { db, repo, session } = setup();
  const file = path.join(repo, "logs", "build.log");
  fs.writeFileSync(file, "synthetic build log\n");
  const seen: { p: string; flags: number }[] = [];
  const real = fs.openSync;
  const spy = mock.method(fs, "openSync", (p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    seen.push({ p: String(p), flags: Number(flags) });
    return real(p, flags ?? "r", mode);
  });
  try {
    const person = addWatch(db, { kind: "file_regex", target: { path: file, contains: "x" }, created_by: "human_cli" }, MC_T0);
    const agent = addWatch(db, { kind: "file_regex", target: { path: file, contains: "x" }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
    const check = (what: string, fn: () => void, noFollow: boolean): void => {
      seen.length = 0;
      fn();
      const opens = seen.filter((o) => o.p === file || o.p === fs.realpathSync.native(file));
      assert.ok(opens.length >= 1, `${what}: opened`);
      for (const o of opens) {
        assert.ok(o.flags & fs.constants.O_NONBLOCK, `${what}: O_NONBLOCK`);
        assert.equal(Boolean(o.flags & fs.constants.O_NOFOLLOW), noFollow, `${what}: O_NOFOLLOW`);
        assert.equal(o.flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR), 0, `${what}: read only`);
      }
    };
    const close = (o: ReturnType<typeof openWatchedFile>): void => { if (o.ok) fs.closeSync(o.fd); };
    check("person row", () => close(openWatchedFile(db, person)), false);
    check("agent row", () => close(openWatchedFile(db, agent)), true);
    check("fileMtimeState", () => void fileMtimeState(file), false);
    check("fileWatchState, agent row", () => void fileWatchState(db, { ...agent, kind: "file_mtime" }), true);
  } finally {
    spy.mock.restore();
  }
});

test("openWatchedFile resolves the watched path at most twice and the root once (deny folders are reused between checks)", () => {
  const { db, repo } = setup();
  const file = path.join(repo, "logs", "build.log");
  fs.writeFileSync(file, "synthetic build log\n");
  const row = { kind: "file_regex" as WatchKind, created_by: "agent_mcp" as WatchCreator, repo_root: repo, target_json: JSON.stringify({ path: file, contains: "x" }) };
  const calls: string[] = [];
  const host: WatchPathHost = { realpath: (q) => (calls.push(q), fs.realpathSync.native(q)) };
  const first = openWatchedFile(db, row, host);
  assert.ok(first.ok);
  if (first.ok) fs.closeSync(first.fd);
  calls.length = 0;
  for (let i = 0; i < 3; i++) {
    const o = openWatchedFile(db, row, host);
    assert.ok(o.ok);
    if (o.ok) fs.closeSync(o.fd);
  }
  assert.ok(calls.length <= 9, `${calls.length} realpath calls for 3 reads: ${JSON.stringify(calls)}`);
  assert.equal(calls.filter((c) => c === file).length, 6, "the watched path twice per read");
});

test("a file watch needs a file: a folder is refused when the watch is added, for people and agents", () => {
  const { db, repo, session } = setup();
  const folder = path.join(repo, "logs");
  for (const [kind, by, extra] of [["file_mtime", "human_cli", {}], ["file_regex", "human_cli", { regex: "ERROR" }], ["file_mtime", "agent_mcp", {}], ["file_regex", "agent_cli", { contains: "x" }]] as const) {
    const e = errOf(() => addWatch(db, { kind, target: { path: folder, ...extra }, created_by: by, created_session_id: session }, MC_T0));
    assert.equal(e.code, "invalid", `${kind} ${by}`);
    assert.equal(e.message, "A file watch needs a file, not a folder or a device.");
  }
  // Nothing there yet is fine: the watch waits for the file.
  assert.equal(addWatch(db, { kind: "file_mtime", target: { path: path.join(folder, "later.log") }, created_by: "agent_mcp", created_session_id: session }, MC_T0).last_state_hash, "absent");
});

const modesOnly = { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs file modes and a user that is not root" : false };

test("the file_mtime baseline is the watchdog's own reading of the file, so the first check compares like with like", modesOnly, () => {
  const { db, repo, session } = setup();
  const locked = path.join(repo, "logs", "locked.log");
  fs.writeFileSync(locked, "synthetic\n");
  fs.chmodSync(locked, 0o000);
  try {
    const st = fs.statSync(locked);
    for (const by of ["human_cli", "agent_mcp"] as const) {
      const row = addWatch(db, { kind: "file_mtime", target: { path: locked }, created_by: by, created_session_id: session }, MC_T0);
      assert.equal(row.last_state_hash, `${st.mtimeMs}:${st.size}`, `${by}: a file that cannot be read still has a time and a size`);
      assert.equal(row.last_state_hash, fileWatchState(db, row), by);
    }
    assert.equal(fileMtimeState(locked), `${st.mtimeMs}:${st.size}`);
    // Reading it is still refused: openWatchedFile is for file_regex, which needs the text.
    const row = addWatch(db, { kind: "file_regex", target: { path: locked, contains: "x" }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
    assert.deepEqual(openWatchedFile(db, row), { ok: false, state: "unreadable" });
  } finally {
    fs.chmodSync(locked, 0o600);
  }
  const plain = path.join(repo, "logs", "plain.log");
  fs.writeFileSync(plain, "synthetic\n");
  const row = addWatch(db, { kind: "file_mtime", target: { path: plain }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  const st = fs.statSync(plain);
  assert.equal(row.last_state_hash, `${st.mtimeMs}:${st.size}`);
  assert.equal(row.last_state_hash, fileWatchState(db, row));
});

test("file_mtime on a file that may be stat'ed but not read (a write-only flag file) sees every change", modesOnly, () => {
  const { db, repo, session } = setup();
  const flag = path.join(repo, "logs", "flag.txt");
  fs.writeFileSync(flag, "one\n");
  fs.chmodSync(flag, 0o200);
  try {
    for (const by of ["human_cli", "agent_mcp"] as const) {
      const row = addWatch(db, { kind: "file_mtime", target: { path: flag }, created_by: by, created_session_id: session }, MC_T0);
      assert.notEqual(row.last_state_hash, "unreadable", by);
      const before = fileWatchState(db, row);
      assert.equal(before, row.last_state_hash, by);
      fs.appendFileSync(flag, "two\n");
      fs.utimesSync(flag, new Date(MC_T0 + 60_000), new Date(MC_T0 + 60_000));
      const after = fileWatchState(db, row);
      assert.notEqual(after, before, `${by}: the change is seen`);
      assert.equal(after, `${fs.statSync(flag).mtimeMs}:${fs.statSync(flag).size}`, by);
    }
  } finally {
    fs.chmodSync(flag, 0o600);
  }
});

test("file_mtime by stat keeps the agent path checks: a swap between the stat and the re-check is refused", { skip: modesOnly.skip }, () => {
  const { db, repo, elsewhere, session } = setup();
  const flag = path.join(repo, "logs", "flag.txt");
  const outside = path.join(elsewhere, "flag.txt");
  for (const swap of ["link", "replace", "same-inode"] as const) {
    fs.rmSync(flag, { force: true });
    fs.writeFileSync(flag, "one\n");
    fs.chmodSync(flag, 0o200);
    fs.writeFileSync(outside, "outside\n");
    const row = addWatch(db, { kind: "file_mtime", target: { path: flag }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
    assert.notEqual(row.last_state_hash, "unreadable");
    // The open fails (no read permission) and the stat path runs: the second resolution of the watched path is its
    // re-check. Then the file becomes a link out of the repository (the re-check resolves elsewhere), or another file
    // (the re-check resolves the same path, but the device and inode differ from the first stat).
    let n = 0;
    const host: WatchPathHost = {
      realpath: (q) => {
        const r = fs.realpathSync.native(q);
        if (q === flag && ++n === 2) {
          // Exercise metadata changes even when the identity fields stay the same.
          if (swap !== "same-inode") fs.rmSync(flag);
          if (swap === "link") fs.symlinkSync(outside, flag);
          else fs.writeFileSync(flag, "another file\n");
          if (swap === "link") return fs.realpathSync.native(q);
        }
        return r;
      },
    };
    assert.equal(fileWatchState(db, row, host), "refused", swap);
    assert.equal(n, 2, `${swap}: the watched path is resolved twice`);
    fs.rmSync(flag, { force: true });
  }
  // The file becomes a link right after the open fails, before the stat: the stat does not follow it ("refused", as
  // O_NOFOLLOW would say for the open).
  fs.writeFileSync(flag, "one\n");
  fs.chmodSync(flag, 0o200);
  const row = addWatch(db, { kind: "file_mtime", target: { path: flag }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  const realFlag = fs.realpathSync.native(flag);
  const open = fs.openSync;
  const spy = mock.method(fs, "openSync", (q: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    try {
      return open(q, flags ?? "r", mode);
    } catch (err) {
      if (String(q) === realFlag) {
        fs.rmSync(flag);
        fs.symlinkSync(outside, flag);
      }
      throw err;
    }
  });
  try {
    assert.equal(fileWatchState(db, row), "refused");
  } finally {
    spy.mock.restore();
  }
});

test("agentPathAllowed: containment, credential folders, and case rules per platform", () => {
  const home = os.homedir();
  assert.equal(agentPathAllowed("/synthetic/repo/logs/a.log", { repo_root: "/synthetic/repo", cwd: null }, "linux"), true);
  assert.equal(agentPathAllowed("/synthetic/repo", { repo_root: "/synthetic/repo", cwd: null }, "linux"), true);
  assert.equal(agentPathAllowed("/synthetic/repo-other/a.log", { repo_root: "/synthetic/repo", cwd: null }, "linux"), false, "whole folder names only");
  assert.equal(agentPathAllowed("/synthetic/work/a.log", { repo_root: "/synthetic/repo", cwd: "/synthetic/work" }, "linux"), true);
  assert.equal(agentPathAllowed("relative/a.log", { repo_root: "/synthetic/repo", cwd: null }, "linux"), false);
  assert.equal(agentPathAllowed("/synthetic/repo/../x", { repo_root: "/synthetic/repo", cwd: null }, "linux"), false);
  assert.equal(agentPathAllowed("/etc/passwd", { repo_root: "/", cwd: null }, "linux"), false, "a disk root is not a usable root");
  assert.equal(agentPathAllowed("/synthetic/REPO/a.log", { repo_root: "/synthetic/repo", cwd: null }, "linux"), false, "linux compares case");
  assert.equal(agentPathAllowed("/synthetic/REPO/a.log", { repo_root: "/synthetic/repo", cwd: null }, "darwin"), true);
  assert.equal(agentPathAllowed("c:/users/sampleuser/REPO/logs/a.log", { repo_root: "C:\\Users\\sampleuser\\repo", cwd: null }, "win32"), true, "win32 ignores case and slash style");
  assert.equal(agentPathAllowed("C:\\Users\\sampleuser\\other\\a.log", { repo_root: "C:\\Users\\sampleuser\\repo", cwd: null }, "win32"), false);
  assert.equal(agentPathAllowed("C:\\x", { repo_root: "C:\\", cwd: null }, "win32"), false);
  for (const platform of ["linux", "darwin"] as NodeJS.Platform[]) {
    assert.equal(agentPathAllowed(path.join(home, ".ssh", "id_synthetic"), { repo_root: home, cwd: home }, platform), false);
    assert.equal(agentPathAllowed(path.join(home, ".aws", "config"), { repo_root: home, cwd: null }, platform), false);
    assert.equal(agentPathAllowed(path.join(home, ".config", "gcloud", "x"), { repo_root: home, cwd: null }, platform), false);
    assert.equal(agentPathAllowed(path.join(home, "project", "a.log"), { repo_root: home, cwd: null }, platform), true);
  }
  // darwin folds case, so ~/.SSH is the same folder as ~/.ssh there.
  assert.equal(agentPathAllowed(path.join(home, ".SSH", "id_synthetic"), { repo_root: home, cwd: null }, "darwin"), false);
});

test("linux under WSL: a Windows drive is a whole disk, and the Windows home's credential folders are denied in any case", () => {
  const winHome = "/mnt/c/Users/sampleuser";
  const roots = { repo_root: winHome, cwd: null };
  // /mnt/<letter> is a whole Windows drive: it confines nothing, like "/" or "C:\".
  for (const drive of ["/mnt/c", "/mnt/c/", "/mnt/D"]) {
    assert.equal(agentPathAllowed(`${drive.replace(/\/$/, "")}/Windows/System32/config/SAM`, { repo_root: drive, cwd: null }, "linux"), false, drive);
  }
  assert.equal(agentPathAllowed("/mnt/c/work/repo/a.log", { repo_root: "/mnt/c/work/repo", cwd: null }, "linux"), true, "a folder on the drive is a usable root");
  assert.equal(agentPathAllowed("/mnt/data/a.log", { repo_root: "/mnt/data", cwd: null }, "linux"), true, "only one-letter mounts are drives");
  for (const p of [
    `${winHome}/.ssh/id_ed25519`, `${winHome}/.SSH/id_ed25519`, "/mnt/c/users/SampleUser/.aws/credentials", `${winHome}/.config/gcloud/x`,
    `${winHome}/AppData/Roaming/gcloud/credentials.db`, `${winHome}/appdata/roaming/GitHub CLI/hosts.yml`, `${winHome}/.claude/settings.json`,
    `${winHome}/.git-credentials`, "/mnt/d/Users/another/.kube/config",
  ]) {
    assert.equal(agentPathAllowed(p, { repo_root: "/mnt/c/users", cwd: "/mnt/d/Users" }, "linux"), false, p);
    assert.equal(agentRealPathAllowed(p, ["/mnt/c/users", "/mnt/d/Users"], { platform: "linux", homedir: () => "/home/sampleuser", env: {}, realpath: (q) => q }), false, p);
  }
  for (const p of [`${winHome}/projects/repo/build.log`, `${winHome}/.sshkeys-notes.txt`, `${winHome}/AppData/Roaming/other/x.log`]) {
    assert.equal(agentPathAllowed(p, roots, "linux"), true, p);
  }
  // On darwin, /mnt/c is an ordinary folder.
  assert.equal(agentPathAllowed("/mnt/c/a.log", { repo_root: "/mnt/c", cwd: null }, "darwin"), true);
});

test("limits: 20 agent watches, then the 21st is refused; mcp and cli count together; a person can still add", () => {
  // The number the plan gives, written out: the loop below reads the constant.
  assert.equal(MAX_AGENT_WATCHES, 20);
  const { db } = setup();
  for (let i = 0; i < MAX_AGENT_WATCHES; i++) addWatch(db, pidWatch(i % 2 ? "agent_cli" : "agent_mcp", 1000 + i), MC_T0);
  const e = errOf(() => addWatch(db, pidWatch("agent_mcp", 2000), MC_T0));
  assert.equal(e.code, "limit");
  assert.equal(errCode(() => addWatch(db, pidWatch("agent_cli", 2001), MC_T0)), "limit");
  assert.equal(addWatch(db, pidWatch("human_cli", 2002), MC_T0).status, "active");
  // A cancelled or expired agent watch frees a place.
  const first = listWatches(db, { created_by: ["agent_mcp"], limit: 1 })[0];
  cancelWatch(db, first.watch_id, "agent_mcp", MC_T0);
  assert.equal(addWatch(db, pidWatch("agent_mcp", 2003), MC_T0).status, "active");
  assert.equal(errCode(() => addWatch(db, pidWatch("agent_mcp", 2004), MC_T0)), "limit");
  assert.equal(addWatch(db, pidWatch("agent_mcp", 2005), MC_T0 + DEFAULT_TTL_MS).status, "active", "rows past their end time do not count");
});

test("limits: 100 active watches in all, then the 101st is refused", () => {
  const { db } = setup();
  for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) addWatch(db, pidWatch(i < 10 ? "agent_mcp" : "human_cli", 3000 + i), MC_T0);
  assert.equal(listWatches(db, { status: ["active"], limit: 1000 }).length, 100);
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 4000), MC_T0)), "limit");
  assert.equal(errCode(() => addWatch(db, { kind: "colab_lease", target: { colab_url_sha: "ab".repeat(8) }, created_by: "auto_watcher" }, MC_T0)), "limit");
});

test("limits: 30 watches from Align itself, then the 31st is refused; people and agents can still add", () => {
  const { db } = setup();
  for (let i = 0; i < MAX_AUTO_WATCHES; i++) {
    addWatch(db, { kind: "colab_lease", target: { colab_url_sha: i.toString(16).padStart(16, "0") }, created_by: "auto_watcher" }, MC_T0);
  }
  const e = errOf(() => addWatch(db, { kind: "cloud_vm_lease", target: { provider: "gcp", resource: "instance", names: ["vm-31"], zone: "us-central1-a" }, created_by: "auto_watcher" }, MC_T0));
  assert.equal(e.code, "limit");
  assert.equal(addWatch(db, pidWatch("human_cli", 5000), MC_T0).status, "active");
  assert.equal(addWatch(db, pidWatch("agent_mcp", 5001), MC_T0).status, "active");
  assert.ok(MAX_AUTO_WATCHES < MAX_ACTIVE_WATCHES);
});

test("cloud_vm_lease: the zone may be left out (gcloud's default zone); a zone given must be a Google Cloud zone", () => {
  const { db } = setup();
  const base = { provider: "gcp" as const, resource: "instance" as const, names: ["vm-a"], project: "demo-project-1" };
  const row = addWatch(db, { kind: "cloud_vm_lease", target: base, created_by: "auto_watcher" }, MC_T0);
  assert.deepEqual(JSON.parse(row.target_json), base);
  assert.ok(!("zone" in JSON.parse(row.target_json)));
  assert.equal(addWatch(db, { kind: "cloud_vm_lease", target: { ...base, zone: null as never }, created_by: "auto_watcher" }, MC_T0).status, "active");
  for (const zone of ["US-central1-a", "us-central1", "", "us-central1-a;id", 7 as never]) {
    assert.equal(errCode(() => addWatch(db, { kind: "cloud_vm_lease", target: { ...base, zone }, created_by: "auto_watcher" }, MC_T0)), "invalid", String(zone));
  }
});

test("limits: 20 GitHub watches, then the 21st is refused for anyone", () => {
  const { db, session } = setup();
  for (let i = 0; i < MAX_GITHUB_WATCHES; i++) {
    addWatch(db, i % 2
      ? { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: i + 1 }, created_by: "human_cli" }
      : { kind: "github_ci", target: { repo: "sample-org/demo-repo", run_id: 9_000_000_000 + i }, created_by: "human_cli" }, MC_T0);
  }
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 99 }, created_by: "human_cli" }, MC_T0)), "limit");
  assert.equal(errCode(() => addWatch(db, { kind: "github_ci", target: { repo: "sample-org/demo-repo", run_id: 5 }, created_by: "agent_mcp", created_session_id: session }, MC_T0)), "limit");
  assert.equal(addWatch(db, pidWatch("agent_mcp"), MC_T0).status, "active", "other kinds still go in");
});

test("sessions named by a watch must exist", () => {
  const { db, session } = setup();
  assert.equal(errCode(() => addWatch(db, { kind: "session_done", target: { session_id: "ses_synthetic_missing" }, created_by: "agent_mcp" }, MC_T0)), "unknown_session");
  assert.equal(errCode(() => addWatch(db, pidWatch("agent_mcp", 4242, { wake_session_id: "ses_synthetic_missing" }), MC_T0)), "unknown_session");
  assert.equal(errCode(() => addWatch(db, pidWatch("agent_mcp", 4242, { created_session_id: "ses_synthetic_missing" }), MC_T0)), "unknown_session");
  const done = addWatch(db, { kind: "session_done", target: { session_id: session }, created_by: "agent_mcp" }, MC_T0);
  assert.deepEqual(JSON.parse(done.target_json), { session_id: session });
  assert.equal(done.label, `Session ${session} finishes`);
  const idle = addWatch(db, { kind: "session_idle", target: { session_id: session }, created_by: "human_cli" }, MC_T0);
  assert.deepEqual(JSON.parse(idle.target_json), { session_id: session, idle_minutes: 10 }, "default idle time stored");
  assert.equal(errCode(() => addWatch(db, { kind: "session_idle", target: { session_id: session, idle_minutes: 2 }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(JSON.parse(addWatch(db, { kind: "session_idle", target: { session_id: session, idle_minutes: 30 }, created_by: "human_cli" }, MC_T0).target_json).idle_minutes, 30);
});

test("GitHub repo names: dot segments and dotted owners refused, '.github' and dotted names accepted", () => {
  const { db } = setup();
  for (const repo of ["a/..", "a/.", "../b", ".x/b", "a.b/c", "a/b/c", "a", "/b", "a/", "-a/b", "a_b/c", "a/" + "x".repeat(101), "a".repeat(40) + "/b", "a/b c"]) {
    assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo, pr: 12 }, created_by: "human_cli" }, MC_T0)), "invalid", repo);
  }
  for (const repo of ["sample-org/.github", "sample-org/repo.name", "Sample-Org/demo_repo-2", "a".repeat(39) + "/b"]) {
    const row = addWatch(db, { kind: "github_pr", target: { repo, pr: 12 }, created_by: "human_cli" }, MC_T0);
    assert.equal(JSON.parse(row.target_json).repo, repo);
    assert.equal(row.poll_interval_ms, GITHUB_POLL_MS);
  }
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 0 }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 10_000_001 }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 1.5 }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "github_ci", target: { repo: "sample-org/demo-repo", run_id: -1 }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { pr: 12 }, created_by: "human_cli" }, MC_T0)), "invalid");
});

test("pid range, and target fields that do not belong to the kind are refused", () => {
  const { db } = setup();
  for (const pid of [0, -1, 4_194_305, 1.5, "42" as never]) assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", pid), MC_T0)), "invalid", String(pid));
  assert.equal(addWatch(db, pidWatch("human_cli", 4_194_304), MC_T0).label, "Process 4194304");
  assert.equal(errCode(() => addWatch(db, { kind: "pid", target: { pid: 42, path: "/synthetic/x" }, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "pid", target: null as never, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "nope" as WatchKind, target: {}, created_by: "human_cli" }, MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, { kind: "pid", target: { pid: 42 }, created_by: "admin" as WatchCreator }, MC_T0)), "invalid");
  // Absent and null fields are the same thing.
  assert.equal(addWatch(db, { kind: "pid", target: { pid: 42, path: undefined, regex: null as never }, created_by: "human_cli" }, MC_T0).status, "active");
});

test("lifetime: default 24 h; agents through MCP up to 72 h; everyone up to 7 days; at least a minute", () => {
  const { db } = setup();
  assert.equal(addWatch(db, pidWatch("agent_mcp"), MC_T0).expires_at, MC_T0 + DEFAULT_TTL_MS);
  assert.equal(DEFAULT_TTL_MS, 24 * HOUR);
  assert.equal(addWatch(db, pidWatch("agent_mcp", 1, { ttl_ms: 72 * HOUR }), MC_T0).expires_at, MC_T0 + 72 * HOUR);
  assert.equal(errCode(() => addWatch(db, pidWatch("agent_mcp", 1, { ttl_ms: 72 * HOUR + 1 }), MC_T0)), "invalid");
  for (const by of ["human_cli", "human_ui", "human_remote", "agent_cli"] as WatchCreator[]) {
    assert.equal(addWatch(db, pidWatch(by, 2, { ttl_ms: 7 * DAY }), MC_T0).expires_at, MC_T0 + 7 * DAY, by);
    assert.equal(errCode(() => addWatch(db, pidWatch(by, 2, { ttl_ms: 7 * DAY + 1 }), MC_T0)), "invalid", by);
  }
  const lease = (ttl_ms: number): AddWatchInput => ({ kind: "colab_lease", target: { colab_url_sha: "ef".repeat(8) }, created_by: "auto_watcher", ttl_ms });
  assert.equal(addWatch(db, lease(7 * DAY), MC_T0).expires_at, MC_T0 + 7 * DAY, "leases are registered for 7 days");
  assert.equal(errCode(() => addWatch(db, lease(7 * DAY + 1), MC_T0)), "invalid");
  for (const ttl of [0, 59_999, -HOUR, 1.5 * HOUR + 0.5, Number.NaN]) assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 3, { ttl_ms: ttl }), MC_T0)), "invalid", String(ttl));
});

test("created_by, status, heal counters and ids never come from the caller's input", () => {
  const { db } = setup();
  const sneaky = {
    ...pidWatch("agent_mcp", 4242),
    status: "triggered", heal_attempts: 9, heal_sha: "abc1234", heal_sha_attempts: 2, last_state_hash: "x", trigger_reason: "y",
    watch_id: "wt_0000000000000000", created_at: 1, expires_at: 2, poll_interval_ms: 1, wake_target_mission_id: "ms_0000000000000000",
  } as unknown as AddWatchInput;
  const row = addWatch(db, sneaky, MC_T0);
  assert.equal(row.created_by, "agent_mcp");
  assert.equal(row.status, "active");
  assert.equal(row.heal_attempts, 0);
  assert.equal(row.heal_sha, null);
  assert.equal(row.heal_sha_attempts, 0);
  assert.equal(row.last_state_hash, null);
  assert.equal(row.trigger_reason, null);
  assert.equal(row.wake_target_mission_id, null);
  assert.notEqual(row.watch_id, "wt_0000000000000000");
  assert.equal(row.created_at, MC_T0);
  assert.equal(row.expires_at, MC_T0 + DEFAULT_TTL_MS);
  assert.equal(row.poll_interval_ms, LOCAL_POLL_MS);
  // A target carrying a creator or a status is refused outright.
  for (const extra of [{ created_by: "human_cli" }, { status: "triggered" }, { heal_attempts: 0 }, { cmd: "rm -rf /synthetic" }]) {
    assert.equal(errCode(() => addWatch(db, { kind: "pid", target: { pid: 1, ...extra } as never, created_by: "agent_mcp" }, MC_T0)), "invalid", JSON.stringify(extra));
  }
});

test("ids are wt_ plus 16 hex digits and unique", () => {
  const { db } = setup();
  const ids = new Set<string>();
  for (let i = 0; i < 30; i++) {
    const row = addWatch(db, pidWatch("human_cli", 100 + i), MC_T0);
    assert.match(row.watch_id, /^wt_[0-9a-f]{16}$/);
    ids.add(row.watch_id);
  }
  assert.equal(ids.size, 30);
});

test("labels are scrubbed, made one line, and capped at 120 characters; the default comes from kind and target", () => {
  const { db, repo } = setup();
  const secret = `sk-ant-api03-${"S".repeat(40)}`;
  const row = addWatch(db, pidWatch("agent_mcp", 77, { label: `build with ${secret}\n\u202eevil\u0007 ${"x".repeat(300)}` }), MC_T0);
  assert.ok(!row.label.includes("sk-ant"), row.label);
  assert.ok(row.label.includes("[REDACTED]"));
  assert.ok(!/[\n\u0007\u202e]/.test(row.label));
  assert.equal(Array.from(row.label).length, 120);
  assert.equal(addWatch(db, pidWatch("human_cli", 4242), MC_T0).label, "Process 4242");
  assert.equal(addWatch(db, pidWatch("human_cli", 4243, { label: " \u0000 " }), MC_T0).label, "Process 4243", "an empty label falls back to the default");
  // A secret split by an invisible or control character is joined before the scrub, so it is still caught.
  for (const split of ["\u200e", "\u200b", "\u0000", "\u2066", "\u{E0020}"]) {
    const l = addWatch(db, pidWatch("agent_mcp", 78, { label: `key sk-ant-${split}api03-${"K".repeat(40)} end` }), MC_T0).label;
    assert.ok(!/api03|KKKK/.test(l), `${JSON.stringify(split)}: ${l}`);
    assert.ok(l.includes("[REDACTED]"));
  }
  // Characters that show nothing but are not format characters: variation selectors (a payload can be spelled in
  // them), the combining grapheme joiner, Hangul and Khmer fillers, the braille blank. One U+FE0F after an emoji stays.
  const selectors = Array.from({ length: 16 }, (_, i) => String.fromCodePoint(0xfe00 + i)).join("") + "\u{E0100}\u{E01EF}".repeat(8);
  assert.equal(addWatch(db, pidWatch("agent_mcp", 81, { label: `Build log${selectors}` }), MC_T0).label, "Build log");
  assert.equal(addWatch(db, pidWatch("agent_mcp", 82, { label: "Build\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0 log" }), MC_T0).label, "Build log");
  assert.equal(addWatch(db, pidWatch("human_cli", 83, { label: "Done \u2705\ufe0f\ufe0f\ufe0f and \ufe0f\ufe0fok" }), MC_T0).label, "Done \u2705\ufe0f and ok");
  const tags = Array.from("hidden", (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
  assert.equal(addWatch(db, pidWatch("human_cli", 79, { label: `Build\u200b done${tags}\u00ad` }), MC_T0).label, "Build done");
  // The cap cuts between grapheme clusters: a flag on the edge is dropped whole.
  const flagged = addWatch(db, pidWatch("human_cli", 80, { label: `${"a".repeat(116)}\u{1F1FA}\u{1F1F8}xyz` }), MC_T0).label;
  assert.equal(flagged, `${"a".repeat(116)}...`);
  assert.equal(clipText("short", 120), "short");
  assert.equal(clipText(`${"e\u0301".repeat(80)}`, 120), `${"e\u0301".repeat(58)}...`, "a letter and its combining mark stay together");
  assert.equal(addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, created_by: "human_cli" }, MC_T0).label, "Pull request #12 in sample-org/demo-repo");
  assert.equal(addWatch(db, { kind: "github_ci", target: { repo: "sample-org/demo-repo", run_id: 77 }, created_by: "human_cli" }, MC_T0).label, "CI run 77 in sample-org/demo-repo");
  assert.equal(addWatch(db, { kind: "file_mtime", target: { path: path.join(repo, "out.bin") }, created_by: "human_cli" }, MC_T0).label, "Changes to out.bin");
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 1, { label: 5 as never }), MC_T0)), "invalid");
});

test("file_mtime records the file's state at creation as its baseline", () => {
  const { db, repo, session } = setup();
  const file = path.join(repo, "logs", "result.json");
  fs.writeFileSync(file, "{\"synthetic\":true}\n");
  const st = fs.statSync(file);
  const row = addWatch(db, { kind: "file_mtime", target: { path: file }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.equal(row.last_state_hash, `${st.mtimeMs}:${st.size}`);
  assert.equal(row.last_state_hash, fileMtimeState(file));
  const missing = addWatch(db, { kind: "file_mtime", target: { path: path.join(repo, "logs", "later.json") }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.equal(missing.last_state_hash, "absent");
  assert.equal(fileMtimeState(path.join(repo, "logs", "result.json", "under-a-file")), "absent");
  const regex = addWatch(db, { kind: "file_regex", target: { path: file, contains: "true" }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  assert.equal(regex.last_state_hash, null, "only file_mtime keeps a baseline");
});

test("mission, workstream, wake target, notify channels and auto_heal", () => {
  const { db, repo } = setup();
  const mission = missionIdFor("slug:relay-refactor");
  const s = String(seedSession(db, { repo_root: repo, cwd: repo, mission_id: mission, workstream_id: "repo@feat-x" }).session_id);
  const other = String(seedSession(db, { repo_root: repo, cwd: repo }).session_id);
  // A person may point a watch, and its automatic fixes, at any session (agents may not: see the next test).
  const row = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, created_by: "human_cli", created_session_id: s, wake_session_id: other, auto_heal: true, notify: ["slack", "desktop", "desktop"] }, MC_T0);
  assert.equal(row.mission_id, mission, "mission from the creating session");
  assert.equal(row.workstream_id, "repo@feat-x");
  assert.equal(row.wake_target_session_id, other);
  assert.equal(row.auto_heal, 1);
  assert.equal(row.notify_channels_json, '["desktop","slack"]');
  assert.equal(addWatch(db, pidWatch("human_cli"), MC_T0).notify_channels_json, '["desktop","terminal"]');
  // Mission from the watched session when nothing else names one; an explicit id must look like a mission id.
  assert.equal(addWatch(db, { kind: "session_done", target: { session_id: s }, created_by: "human_cli" }, MC_T0).mission_id, mission);
  const explicit = missionIdFor("slug:another-mission");
  assert.equal(addWatch(db, pidWatch("human_cli", 9, { mission_id: explicit, created_session_id: s }), MC_T0).mission_id, explicit);
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 9, { mission_id: "mission-1" }), MC_T0)), "invalid");
  assert.equal(addWatch(db, pidWatch("human_cli", 9), MC_T0).mission_id, null);
  // Precedence: the creating session's mission, else the wake session's, else the watched session's.
  const missionB = missionIdFor("slug:wake-mission");
  const waker = String(seedSession(db, { repo_root: repo, cwd: repo, mission_id: missionB }).session_id);
  assert.equal(addWatch(db, pidWatch("human_cli", 10, { created_session_id: s, wake_session_id: waker }), MC_T0).mission_id, mission, "creating session first");
  assert.equal(addWatch(db, pidWatch("human_cli", 11, { created_session_id: other, wake_session_id: waker }), MC_T0).mission_id, missionB, "then the wake session");
  assert.equal(addWatch(db, pidWatch("human_cli", 12, { wake_session_id: waker }), MC_T0).mission_id, missionB, "wake session alone");
  assert.equal(addWatch(db, { kind: "session_done", target: { session_id: s }, created_by: "human_cli", wake_session_id: waker }, MC_T0).mission_id, missionB, "the wake session before the watched one");
  // auto_heal applies only to pull request and CI watches; channels must be known and not empty.
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 9, { auto_heal: true }), MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 9, { notify: [] }), MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 9, { notify: ["email" as never] }), MC_T0)), "invalid");
  assert.equal(errCode(() => addWatch(db, pidWatch("human_cli", 9, { repo_root: "relative/repo" }), MC_T0)), "invalid");
});

test("agents: a watch wakes only the agent's own session or its own mission's; automatic fixes go to the agent's own session", () => {
  const { db, repo } = setup();
  const mission = missionIdFor("slug:relay-refactor");
  const s = String(seedSession(db, { repo_root: repo, cwd: repo, mission_id: mission }).session_id);
  const peer = String(seedSession(db, { repo_root: repo, cwd: repo, mission_id: mission }).session_id);
  const stranger = String(seedSession(db, { repo_root: repo, cwd: repo, mission_id: missionIdFor("slug:another-mission") }).session_id);
  const loner = String(seedSession(db, { repo_root: repo, cwd: repo }).session_id);
  const pr = (over: Partial<AddWatchInput>): AddWatchInput => ({ kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, created_by: "agent_mcp", ...over });
  for (const by of ["agent_mcp", "agent_cli"] as const) {
    // Another mission's session, a session in no mission, or any session when the agent names no session of its own.
    for (const [created, wake] of [[s, stranger], [s, loner], [loner, s], [undefined, s]] as const) {
      const e = errOf(() => addWatch(db, pidWatch(by, 7, { created_session_id: created, wake_session_id: wake }), MC_T0));
      assert.equal(e.code, "not_allowed", `${by} ${created} -> ${wake}`);
      assert.equal(e.message, "An agent can wake only its own session or another session of its own mission.");
    }
    assert.equal(addWatch(db, pidWatch(by, 7, { created_session_id: s, wake_session_id: s }), MC_T0).wake_target_session_id, s);
    assert.equal(addWatch(db, pidWatch(by, 7, { created_session_id: s, wake_session_id: peer }), MC_T0).wake_target_session_id, peer, "same mission");
    assert.equal(addWatch(db, pidWatch(by, 7, { created_session_id: loner, wake_session_id: loner }), MC_T0).wake_target_session_id, loner);
    assert.equal(addWatch(db, pidWatch(by, 7, { created_session_id: s }), MC_T0).wake_target_session_id, null, "no wake target given");
    // Automatic fixes: only for the agent's own session, which the row names as the wake target.
    const heal = addWatch(db, pr({ created_by: by, created_session_id: s, auto_heal: true }), MC_T0);
    assert.equal(heal.auto_heal, 1);
    assert.equal(heal.wake_target_session_id, s, "stored so the watchdog never picks another session");
    assert.equal(addWatch(db, pr({ created_by: by, created_session_id: s, wake_session_id: s, auto_heal: true }), MC_T0).wake_target_session_id, s);
    const toPeer = errOf(() => addWatch(db, pr({ created_by: by, created_session_id: s, wake_session_id: peer, auto_heal: true }), MC_T0));
    assert.equal(toPeer.code, "not_allowed");
    assert.equal(toPeer.message, "An agent can ask for automatic fixes only for its own session.");
    assert.equal(errCode(() => addWatch(db, pr({ created_by: by, repo_root: repo, cwd: repo, auto_heal: true }), MC_T0)), "not_allowed", "no session of its own");
    // Without auto_heal the same mission's session may be woken.
    assert.equal(addWatch(db, pr({ created_by: by, created_session_id: s, wake_session_id: peer }), MC_T0).wake_target_session_id, peer);
  }
  // People and Align itself are not limited this way.
  assert.equal(addWatch(db, pidWatch("human_ui", 7, { created_session_id: s, wake_session_id: stranger }), MC_T0).wake_target_session_id, stranger);
  assert.equal(addWatch(db, pidWatch("auto_watcher", 7, { wake_session_id: loner }), MC_T0).wake_target_session_id, loner);
  assert.equal(addWatch(db, pr({ created_by: "human_remote", wake_session_id: stranger, auto_heal: true }), MC_T0).wake_target_session_id, stranger);
});

test("agents: a pull request or CI watch must name a repository that a git remote of the agent's repository names", () => {
  const { db, repo, elsewhere, session } = setup();
  const ci = (repoName: string, over: Partial<AddWatchInput> = {}): AddWatchInput =>
    ({ kind: "github_ci", target: { repo: repoName, run_id: 9_000_000_001 }, created_by: "agent_mcp", created_session_id: session, ...over });
  // The session's own remote (scp form), in any letter case.
  assert.equal(addWatch(db, ci("sample-org/demo-repo"), MC_T0).status, "active");
  assert.equal(addWatch(db, ci("Sample-Org/Demo-Repo", { created_by: "agent_cli" }), MC_T0).status, "active");
  // Any other repository is refused for agents, with or without a session, and allowed for people.
  for (const over of [{}, { created_session_id: undefined }, { created_session_id: undefined, repo_root: elsewhere, cwd: elsewhere }] as Partial<AddWatchInput>[]) {
    const e = errOf(() => addWatch(db, ci("other-org/private-repo", over), MC_T0));
    assert.equal(e.code, "not_allowed", JSON.stringify(over));
    assert.equal(e.message, "Agents can watch pull requests and CI runs only of a repository that a git remote of their own repository names.");
  }
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo: "other-org/private-repo", pr: 3 }, created_by: "agent_mcp", created_session_id: session }, MC_T0)), "not_allowed");
  assert.equal(addWatch(db, ci("other-org/private-repo", { created_by: "human_cli", created_session_id: undefined }), MC_T0).status, "active");
  assert.equal(listWatches(db, { limit: 10 }).length, 3, "nothing written for the refused ones");

  // A fork: the upstream remote counts too. URL forms: https (with and without .git), ssh://, git://, scp.
  const fork = path.join(elsewhere, "fork");
  gitRemotes(fork, {
    origin: "https://github.com/sample-user/demo-fork.git",
    upstream: "ssh://git@github.com/sample-upstream/demo-repo",
    mirror: "git://github.com/sample-mirror/mirror-repo.git",
    extra: "git@github.com:sample-extra/extra-repo",
  });
  fs.mkdirSync(path.join(fork, "src", "deep"), { recursive: true });
  const forkSession = String(seedSession(db, { repo_root: fork, cwd: path.join(fork, "src", "deep") }).session_id);
  for (const name of ["sample-user/demo-fork", "sample-upstream/demo-repo", "sample-mirror/mirror-repo", "sample-extra/extra-repo"]) {
    assert.equal(addWatch(db, ci(name, { created_session_id: forkSession }), MC_T0).status, "active", name);
  }
  assert.equal(errCode(() => addWatch(db, ci("sample-org/demo-repo", { created_session_id: forkSession }), MC_T0)), "not_allowed");
  // The working folder alone (no repository root) is walked up to its .git.
  const deepOnly = String(seedSession(db, { repo_root: null as never, cwd: path.join(fork, "src", "deep") }).session_id);
  assert.equal(addWatch(db, ci("sample-upstream/demo-repo", { created_session_id: deepOnly }), MC_T0).status, "active");

  // A linked worktree: .git is a file naming its git folder, whose commondir points at the main repository's.
  const wt = path.join(elsewhere, "wt");
  fs.mkdirSync(wt, { recursive: true });
  const wtGit = path.join(repo, ".git", "worktrees", "wt");
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
  const wtSession = String(seedSession(db, { repo_root: wt, cwd: wt }).session_id);
  assert.equal(addWatch(db, ci("sample-org/demo-repo", { created_session_id: wtSession }), MC_T0).status, "active", "the main repository's remote");
  assert.equal(errCode(() => addWatch(db, ci("sample-user/demo-fork", { created_session_id: wtSession }), MC_T0)), "not_allowed");

  // A remote named only in another section (not [remote ...]) does not count; neither does a folder with no git.
  const plain = path.join(elsewhere, "plain");
  fs.mkdirSync(path.join(plain, ".git"), { recursive: true });
  fs.writeFileSync(path.join(plain, ".git", "config"), '[branch "main"]\n\turl = git@github.com:other-org/private-repo.git\n[submodule "x"]\n\turl = https://github.com/other-org/private-repo\n');
  const plainSession = String(seedSession(db, { repo_root: plain, cwd: plain }).session_id);
  assert.equal(errCode(() => addWatch(db, ci("other-org/private-repo", { created_session_id: plainSession }), MC_T0)), "not_allowed");
});

test("agents: only a github.com remote counts; the same owner/name on any other host is refused", () => {
  // The host is compared whole. Accepted forms, each naming sample-org/demo-repo.
  for (const url of [
    "https://github.com/sample-org/demo-repo", "https://github.com/sample-org/demo-repo.git", "https://GitHub.com/Sample-Org/Demo-Repo.git/",
    "https://person@github.com/sample-org/demo-repo.git", "http://github.com/sample-org/demo-repo", "git://github.com/sample-org/demo-repo.git",
    "ssh://git@github.com/sample-org/demo-repo.git", "ssh://git@github.com:22/sample-org/demo-repo", "ssh://git@ssh.github.com:443/sample-org/demo-repo.git",
    "git+ssh://git@github.com/sample-org/demo-repo", "git@github.com:sample-org/demo-repo.git", "github.com:sample-org/demo-repo", "git@ssh.github.com:sample-org/demo-repo.git",
    '"git@github.com:sample-org/demo-repo.git"',
  ]) assert.equal(remoteRepo(url), "sample-org/demo-repo", url);
  // Refused: another host, a look-alike host, a host that only starts or ends with github.com, github.com as the user
  // part or as a path segment, a scheme git does not fetch a GitHub repository with, and a local path.
  const refused = [
    "https://git.example.test/sample-org/demo-repo.git", "git@git.example.test:sample-org/demo-repo.git", "ssh://git@git.example.test/sample-org/demo-repo",
    "https://github.com.example.test/sample-org/demo-repo", "https://notgithub.com/sample-org/demo-repo", "https://www.github.com/sample-org/demo-repo",
    "https://github.example.test/sample-org/demo-repo", "https://github.com@git.example.test/sample-org/demo-repo", "https://github.com:pw@git.example.test/sample-org/demo-repo",
    "https://git.example.test/github.com/sample-org/demo-repo", "git@git.example.test:github.com/sample-org/demo-repo", "git@github.com.example.test:sample-org/demo-repo",
    "https://github.com./sample-org/demo-repo", "https://github.com:abc/sample-org/demo-repo", "file://github.com/sample-org/demo-repo", "ftp://github.com/sample-org/demo-repo",
    "/synthetic/github.com/sample-org/demo-repo", "../sample-org/demo-repo", "sample-org/demo-repo", "https://github.com/demo-repo", "",
  ];
  for (const url of refused) assert.equal(remoteRepo(url), null, url);

  // Through addWatch: a repository whose only remotes are on other hosts gives an agent no repository to watch.
  const { db, elsewhere } = setup();
  const other = path.join(elsewhere, "other-host");
  gitRemotes(other, {
    origin: "https://git.example.test/sample-org/demo-repo.git",
    backup: "git@github.com.example.test:sample-org/demo-repo.git",
    tricky: "https://github.com@git.example.test/sample-org/demo-repo",
  });
  const s = String(seedSession(db, { repo_root: other, cwd: other }).session_id);
  const ci = (over: Partial<AddWatchInput> = {}): AddWatchInput =>
    ({ kind: "github_ci", target: { repo: "sample-org/demo-repo", run_id: 9_000_000_001 }, created_by: "agent_mcp", created_session_id: s, ...over });
  const e = errOf(() => addWatch(db, ci(), MC_T0));
  assert.equal(e.code, "not_allowed");
  assert.equal(e.message, "Agents can watch pull requests and CI runs only of a repository that a git remote of their own repository names.");
  assert.equal(errCode(() => addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, created_by: "agent_cli", created_session_id: s }, MC_T0)), "not_allowed");
  assert.equal(listWatches(db, { limit: 10 }).length, 0, "nothing written");
  // A person is not held to the remotes. Once the repository has a github.com remote (pushurl counts), the agent may.
  assert.equal(addWatch(db, ci({ created_by: "human_cli", created_session_id: undefined }), MC_T0).status, "active");
  fs.appendFileSync(path.join(other, ".git", "config"), '[remote "gh"]\n\tpushurl = git@github.com:sample-org/demo-repo.git\n');
  assert.equal(addWatch(db, ci(), MC_T0).status, "active");
});

test("agents: a file with more than one hard link is refused when the watch is added and at every read; a person's watch reads it", () => {
  const { db, repo, elsewhere, session } = setup();
  const outside = path.join(elsewhere, "id_synthetic");
  fs.writeFileSync(outside, "SYNTHETIC KEY MATERIAL\n");
  const agent = (kind: "file_mtime" | "file_regex", p: string): AddWatchInput =>
    ({ kind, target: kind === "file_regex" ? { path: p, contains: "KEY" } : { path: p }, created_by: "agent_mcp", created_session_id: session });

  // Added while it already has a second name: refused at once, in words that name no path.
  const linked = path.join(repo, "logs", "linked.log");
  fs.linkSync(outside, linked);
  for (const kind of ["file_mtime", "file_regex"] as const) {
    const e = errOf(() => addWatch(db, agent(kind, linked), MC_T0));
    assert.equal(e.code, "forbidden_path", kind);
    assert.equal(e.message, HARD_LINK_REFUSED);
    assert.ok(!e.message.includes(elsewhere));
  }
  assert.equal(listWatches(db, { limit: 10 }).length, 0);

  // Added while it is an ordinary file, then swapped for a hard link to a file outside: every read is refused.
  const log = path.join(repo, "logs", "build.log");
  fs.writeFileSync(log, "synthetic build log\n");
  const mtime = addWatch(db, agent("file_mtime", log), MC_T0);
  const regex = addWatch(db, agent("file_regex", log), MC_T0);
  assert.match(String(mtime.last_state_hash), /^\d+(\.\d+)?:\d+$/);
  const before = openWatchedFile(db, regex);
  assert.ok(before.ok);
  if (before.ok) fs.closeSync(before.fd);
  fs.rmSync(log);
  fs.linkSync(outside, log);
  assert.equal(agentWatchPathOk(db, regex), true, "the path rules alone cannot see a hard link");
  assert.deepEqual(openWatchedFile(db, regex), { ok: false, state: "refused" });
  assert.equal(fileWatchState(db, mtime), "refused");
  // A harmless second name inside the repository is refused the same way: the count is all that can be read.
  const twin = path.join(repo, "logs", "twin.log");
  fs.writeFileSync(twin, "synthetic\n");
  const twinRow = addWatch(db, agent("file_regex", twin), MC_T0);
  fs.linkSync(twin, path.join(repo, "logs", "twin-2.log"));
  assert.deepEqual(openWatchedFile(db, twinRow), { ok: false, state: "refused" });
  fs.rmSync(path.join(repo, "logs", "twin-2.log"));
  const again = openWatchedFile(db, twinRow);
  assert.ok(again.ok, "one name again: readable");
  if (again.ok) fs.closeSync(again.fd);

  // A person's watch has no path rules and reads the file under either name.
  const human = addWatch(db, { kind: "file_regex", target: { path: log, regex: "KEY" }, created_by: "human_cli" }, MC_T0);
  const h = openWatchedFile(db, human);
  assert.ok(h.ok);
  if (h.ok) {
    assert.ok(h.stat.nlink > 1, "the same file under more than one name");
    fs.closeSync(h.fd);
  }
  assert.match(fileWatchState(db, addWatch(db, { kind: "file_mtime", target: { path: log }, created_by: "human_cli" }, MC_T0)), /^\d+(\.\d+)?:\d+$/);
});

test("agents: a hard-linked file that may be stat'ed but not read is refused by the stat path too", modesOnly, () => {
  const { db, repo, elsewhere, session } = setup();
  const flag = path.join(repo, "logs", "flag");
  fs.writeFileSync(flag, "synthetic\n");
  const row = addWatch(db, { kind: "file_mtime", target: { path: flag }, created_by: "agent_mcp", created_session_id: session }, MC_T0);
  fs.chmodSync(flag, 0o200);
  assert.match(fileWatchState(db, row), /^\d+(\.\d+)?:\d+$/, "no read permission: the state comes from a stat");
  fs.linkSync(flag, path.join(elsewhere, "flag-elsewhere"));
  assert.equal(fileWatchState(db, row), "refused");
  assert.deepEqual(openWatchedFile(db, row), { ok: false, state: "unreadable" }, "the open itself fails for lack of permission, as before");
});

test("wake_target_mission_id is never written: every creator's row stores NULL, with or without a mission", () => {
  const { db, session } = setup();
  const mission = missionIdFor("slug:relay-refactor");
  db.prepare("UPDATE sessions SET mission_id = ? WHERE session_id = ?").run(mission, session);
  const rows = [
    addWatch(db, pidWatch("human_cli", 11, { mission_id: mission, wake_session_id: session }), MC_T0),
    addWatch(db, pidWatch("human_remote", 12), MC_T0),
    addWatch(db, pidWatch("agent_mcp", 13, { created_session_id: session, wake_session_id: session }), MC_T0),
    addWatch(db, pidWatch("auto_watcher", 14, { created_session_id: session }), MC_T0),
    addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, auto_heal: true, created_by: "agent_mcp", created_session_id: session }, MC_T0),
  ];
  for (const r of rows) assert.equal(r.wake_target_mission_id, null, r.created_by);
  assert.equal(rows[0].mission_id, mission);
  assert.equal(rows[4].wake_target_session_id, session);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM watches WHERE wake_target_mission_id IS NOT NULL").get() as { n: number }).n), 0);
});

test("failWatch: an active row the watchdog cannot check is marked failed with a scrubbed reason; other rows are left alone", () => {
  const { db } = setup();
  const row = addWatch(db, pidWatch("human_cli", 77), MC_T0);
  // A cmd_exit row written straight into the table (addWatch refuses them; the schema allows a person's).
  db.prepare("UPDATE watches SET kind = 'cmd_exit', target_json = ? WHERE watch_id = ?").run(JSON.stringify({ cmd: "make synthetic" }), row.watch_id);
  assert.equal(failWatch(db, row.watch_id, CMD_EXIT_UNSUPPORTED, MC_T0 + 5_000), true);
  const failed = listWatches(db, { limit: 10 }).find((w) => w.watch_id === row.watch_id) as WatchRow;
  assert.equal(failed.status, "failed");
  assert.equal(failed.trigger_reason, "Command watches are not supported yet.");
  assert.equal(failed.triggered_at, MC_T0 + 5_000);
  assert.equal(failed.last_checked_at, MC_T0 + 5_000);
  assert.equal(failWatch(db, row.watch_id, "again", MC_T0 + 6_000), false, "only an active row");
  assert.equal((listWatches(db, { limit: 10 }).find((w) => w.watch_id === row.watch_id) as WatchRow).trigger_reason, CMD_EXIT_UNSUPPORTED);
  const other = addWatch(db, pidWatch("human_cli", 78), MC_T0);
  cancelWatch(db, other.watch_id, "human_cli", MC_T0);
  assert.equal(failWatch(db, other.watch_id, "x", MC_T0), false);
  assert.equal(failWatch(db, "wt_0000000000000000", "x", MC_T0), false);
  const third = addWatch(db, pidWatch("human_cli", 79), MC_T0);
  assert.equal(failWatch(db, third.watch_id, "Line one\nline two\u0007 " + "x".repeat(400), MC_T0), true);
  const reason = (listWatches(db, { limit: 10 }).find((w) => w.watch_id === third.watch_id) as WatchRow).trigger_reason as string;
  assert.ok(!/[\n\u0007]/.test(reason) && reason.length <= 300 && reason.startsWith("Line one line two"), reason);
});

test("recordHeal: at most AUTO_HEAL_MAX_PER_SHA fixes per head commit and AUTO_HEAL_MAX_TOTAL per watch, counted in one update", () => {
  const { db, session } = setup();
  assert.equal(AUTO_HEAL_MAX_PER_SHA, 2);
  assert.equal(AUTO_HEAL_MAX_TOTAL, 4);
  const w = addWatch(db, { kind: "github_ci", target: { repo: "sample-org/demo-repo", run_id: 9_000_000_002 }, created_by: "agent_mcp", created_session_id: session, auto_heal: true }, MC_T0);
  const shaA = "a".repeat(40), shaB = "B".repeat(40), shaC = "c".repeat(40);
  assert.deepEqual(recordHeal(db, w.watch_id, shaA, MC_T0), { allowed: true, sha_attempts: 1, total: 1 });
  assert.deepEqual(recordHeal(db, w.watch_id, shaA, MC_T0), { allowed: true, sha_attempts: 2, total: 2 });
  assert.deepEqual(recordHeal(db, w.watch_id, shaA, MC_T0), { allowed: false, sha_attempts: 2, total: 2 }, "third fix on one commit");
  // A new head commit starts its own count (stored lower case).
  assert.deepEqual(recordHeal(db, w.watch_id, shaB, MC_T0), { allowed: true, sha_attempts: 1, total: 3 });
  assert.deepEqual(recordHeal(db, w.watch_id, shaB.toLowerCase(), MC_T0), { allowed: true, sha_attempts: 2, total: 4 });
  // The watch's total is reached: even a new commit is refused, and the row keeps the last commit.
  assert.deepEqual(recordHeal(db, w.watch_id, shaC, MC_T0), { allowed: false, sha_attempts: 0, total: 4 });
  const row = listWatches(db, { limit: 10 }).find((x) => x.watch_id === w.watch_id) as WatchRow;
  assert.equal(row.heal_sha, shaB.toLowerCase());
  assert.equal(row.heal_sha_attempts, 2);
  assert.equal(row.heal_attempts, 4);
  // Going back to an older commit is a new count for it, within the total.
  const w2 = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 41 }, created_by: "human_cli", auto_heal: true }, MC_T0);
  recordHeal(db, w2.watch_id, shaA, MC_T0);
  recordHeal(db, w2.watch_id, shaA, MC_T0);
  assert.equal(recordHeal(db, w2.watch_id, shaB, MC_T0).allowed, true);
  assert.deepEqual(recordHeal(db, w2.watch_id, shaA, MC_T0), { allowed: true, sha_attempts: 1, total: 4 });
  // A steer that fails inside the same transaction takes the count back.
  const w3 = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 42 }, created_by: "human_cli", auto_heal: true }, MC_T0);
  assert.throws(() => tx(db, () => {
    assert.equal(recordHeal(db, w3.watch_id, shaA, MC_T0).allowed, true);
    throw new Error("synthetic steer failure");
  }), /synthetic steer failure/);
  assert.deepEqual(recordHeal(db, w3.watch_id, shaA, MC_T0), { allowed: true, sha_attempts: 1, total: 1 });
  // Refused: no auto_heal, not active, not a GitHub watch; a bad commit id; an unknown watch.
  const plain = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 43 }, created_by: "human_cli" }, MC_T0);
  assert.deepEqual(recordHeal(db, plain.watch_id, shaA, MC_T0), { allowed: false, sha_attempts: 0, total: 0 });
  const gone = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 44 }, created_by: "human_cli", auto_heal: true }, MC_T0);
  cancelWatch(db, gone.watch_id, "human_cli", MC_T0);
  assert.equal(recordHeal(db, gone.watch_id, shaA, MC_T0).allowed, false);
  const pid = addWatch(db, pidWatch("human_cli", 80), MC_T0);
  db.prepare("UPDATE watches SET auto_heal = 1 WHERE watch_id = ?").run(pid.watch_id);
  assert.equal(recordHeal(db, pid.watch_id, shaA, MC_T0).allowed, false, "only pull request and CI watches");
  for (const bad of ["", "abc12", "g".repeat(40), "a".repeat(65), `${"a".repeat(40)}\n`, 7 as never]) {
    assert.equal(errCode(() => recordHeal(db, w3.watch_id, bad, MC_T0)), "invalid", String(bad));
  }
  assert.equal(errCode(() => recordHeal(db, "wt_0000000000000000", shaA, MC_T0)), "not_found");
});

test("cancelWatch: agents cancel only watches agents added, never a person's and never one Align keeps on a paid machine; people cancel anything", () => {
  const { db } = setup();
  const human = addWatch(db, pidWatch("human_cli", 1), MC_T0);
  const agent = addWatch(db, pidWatch("agent_mcp", 2), MC_T0);
  const auto = addWatch(db, { kind: "colab_lease", target: { colab_url_sha: "cd".repeat(8) }, created_by: "auto_watcher" }, MC_T0);
  const e = errOf(() => cancelWatch(db, human.watch_id, "agent_mcp", MC_T0));
  assert.equal(e.code, "not_allowed");
  assert.equal(errCode(() => cancelWatch(db, human.watch_id, "agent_cli", MC_T0)), "not_allowed");
  assert.equal(errCode(() => cancelWatch(db, human.watch_id, "auto_watcher", MC_T0)), "not_allowed");
  assert.equal(e.message, CANCEL_PERSON_ONLY);
  // The watch Align keeps on a notebook or a cloud VM is the person's oversight of a paid machine: an agent that
  // cancels it leaves the machine running with nobody told, and nothing registers the watch again.
  const vm = addWatch(db, { kind: "cloud_vm_lease", target: { provider: "gcp", resource: "instance", names: ["gpu-test-1"], zone: "us-central1-a", project: null }, created_by: "auto_watcher" }, MC_T0);
  for (const lease of [auto, vm]) {
    for (const by of ["agent_mcp", "agent_cli"] as const) {
      const refused = errOf(() => cancelWatch(db, lease.watch_id, by, MC_T0));
      assert.deepEqual([refused.code, refused.message], ["not_allowed", CANCEL_LEASE_PERSON_ONLY], `${lease.kind} ${by}`);
    }
  }
  assert.equal(listWatches(db, { status: ["active"], limit: 10 }).length, 4, "nothing changed");
  const mine = cancelWatch(db, agent.watch_id, "agent_mcp", MC_T0);
  assert.equal(mine.status, "cancelled");
  assert.equal(mine.last_state_summary, "Cancelled by an agent.");
  // The person, and Align itself, can end a lease watch.
  assert.equal(cancelWatch(db, vm.watch_id, "human_cli", MC_T0).status, "cancelled");
  assert.equal(cancelWatch(db, auto.watch_id, "auto_watcher", MC_T0).status, "cancelled");
  const byPerson = cancelWatch(db, human.watch_id, "human_cli", MC_T0);
  assert.equal(byPerson.status, "cancelled");
  assert.equal(byPerson.last_state_summary, "Cancelled by a person.");
  assert.equal(cancelWatch(db, human.watch_id, "human_cli", MC_T0).status, "cancelled", "cancelling twice returns the row");
  assert.equal(errCode(() => cancelWatch(db, "wt_ffffffffffffffff", "human_cli", MC_T0)), "not_found");
  assert.equal(errCode(() => cancelWatch(db, "not-an-id", "human_cli", MC_T0)), "not_found");
  // A finished human watch is still refused to an agent, so the answer does not depend on state.
  assert.equal(errCode(() => cancelWatch(db, human.watch_id, "agent_mcp", MC_T0)), "not_allowed");
  // Align itself cancels only its own watches; a person in the app or from a phone cancels anything.
  const agent2 = addWatch(db, pidWatch("agent_cli", 3), MC_T0);
  const human2 = addWatch(db, pidWatch("human_remote", 4), MC_T0);
  for (const target of [agent2, human2]) {
    const refused = errOf(() => cancelWatch(db, target.watch_id, "auto_watcher", MC_T0));
    assert.equal(refused.code, "not_allowed", target.created_by);
    assert.equal(refused.message, "Align can only cancel watches it added itself.");
  }
  const auto2 = addWatch(db, { kind: "colab_lease", target: { colab_url_sha: "ef".repeat(8) }, created_by: "auto_watcher" }, MC_T0);
  assert.equal(cancelWatch(db, auto2.watch_id, "auto_watcher", MC_T0).last_state_summary, "Cancelled by Align.");
  for (const [by, target] of [["human_ui", agent2], ["human_remote", human2]] as const) {
    const done = cancelWatch(db, target.watch_id, by, MC_T0);
    assert.equal(done.status, "cancelled", by);
    assert.equal(done.last_state_summary, "Cancelled by a person.", by);
  }
});

test("dueWatches: never-checked first, poll interval respected, expired rows left out, through index watches_active", () => {
  const { db } = setup();
  const local = addWatch(db, pidWatch("human_cli", 1), MC_T0);
  const gh = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, created_by: "human_cli" }, MC_T0);
  const short = addWatch(db, pidWatch("human_cli", 2, { ttl_ms: 10 * 60_000 }), MC_T0);
  assert.deepEqual(dueWatches(db, MC_T0, 10).map((r) => r.watch_id).sort(), [local.watch_id, gh.watch_id, short.watch_id].sort());
  for (const r of [local, gh, short]) recordCheck(db, r.watch_id, { state_hash: "alive", summary: "Running.", now: MC_T0 });
  assert.deepEqual(dueWatches(db, MC_T0 + 14_999, 10), []);
  assert.deepEqual(dueWatches(db, MC_T0 + LOCAL_POLL_MS, 10).map((r) => r.watch_id).sort(), [local.watch_id, short.watch_id].sort());
  assert.deepEqual(dueWatches(db, MC_T0 + GITHUB_POLL_MS, 10).map((r) => r.watch_id).sort(), [local.watch_id, gh.watch_id, short.watch_id].sort());
  assert.deepEqual(dueWatches(db, MC_T0 + 10 * 60_000, 10).map((r) => r.watch_id).sort(), [local.watch_id, gh.watch_id].sort(), "past its end time");
  assert.equal(dueWatches(db, MC_T0 + GITHUB_POLL_MS, 1).length, 1);
  const fresh = addWatch(db, pidWatch("human_cli", 3), MC_T0 + 30_000);
  assert.equal(dueWatches(db, MC_T0 + 30_000, 1)[0].watch_id, fresh.watch_id, "a never-checked watch comes first");
  // The plan of the very query dueWatches runs.
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${DUE_WATCHES_SQL}`).all(MC_T0, MC_T0, 10) as { detail: string }[];
  assert.ok(plan.some((p) => /USING INDEX watches_active/.test(p.detail)), JSON.stringify(plan));
  assert.ok(!plan.some((p) => /TEMP B-TREE/.test(p.detail)), JSON.stringify(plan));
  assert.equal(errCode(() => dueWatches(db, MC_T0, 0)), "invalid");
});

test("expireWatches marks active rows past their end time as expired, and only those", () => {
  const { db } = setup();
  const a = addWatch(db, pidWatch("human_cli", 1, { ttl_ms: HOUR }), MC_T0);
  const b = addWatch(db, pidWatch("human_cli", 2, { ttl_ms: 2 * HOUR }), MC_T0);
  const c = addWatch(db, pidWatch("human_cli", 3, { ttl_ms: HOUR }), MC_T0);
  cancelWatch(db, c.watch_id, "human_cli", MC_T0);
  assert.equal(expireWatches(db, MC_T0 + HOUR - 1), 0);
  assert.equal(expireWatches(db, MC_T0 + HOUR), 1);
  const byId = new Map(listWatches(db, { limit: 10 }).map((r) => [r.watch_id, r] as const));
  assert.equal(byId.get(a.watch_id)?.status, "expired");
  assert.equal(byId.get(b.watch_id)?.status, "active");
  assert.equal(byId.get(c.watch_id)?.status, "cancelled");
  assert.equal(expireWatches(db, MC_T0 + HOUR), 0, "idempotent");
});

test("recordCheck and triggerWatch: terminal and non-terminal transitions; finished rows are left alone", () => {
  const { db } = setup();
  const w = addWatch(db, { kind: "github_pr", target: { repo: "sample-org/demo-repo", pr: 12 }, created_by: "human_cli", auto_heal: true }, MC_T0);
  const get = (): WatchRow => listWatches(db, { limit: 50 }).find((r) => r.watch_id === w.watch_id)!;
  recordCheck(db, w.watch_id, { state_hash: "sha:abc1234", summary: "2 of 5 checks still running\nsk-ant-api03-" + "Q".repeat(30), now: MC_T0 + 60_000 });
  let r = get();
  assert.equal(r.last_state_hash, "sha:abc1234");
  assert.equal(r.last_checked_at, MC_T0 + 60_000);
  assert.ok(!r.last_state_summary!.includes("sk-ant") && !r.last_state_summary!.includes("\n"), r.last_state_summary!);
  assert.ok(r.last_state_summary!.startsWith("2 of 5 checks still running"));
  recordCheck(db, w.watch_id, { state_hash: "h".repeat(500), summary: "s".repeat(500), now: MC_T0 + 61_000 });
  r = get();
  assert.equal(r.last_state_hash!.length, 200);
  assert.equal(Array.from(r.last_state_summary!).length, 200);

  triggerWatch(db, w.watch_id, "CI failed on pull request #12: build", false, MC_T0 + 120_000);
  r = get();
  assert.equal(r.status, "active", "non-terminal keeps the watch running");
  assert.equal(r.trigger_reason, "CI failed on pull request #12: build");
  assert.equal(r.triggered_at, MC_T0 + 120_000);
  assert.equal(r.last_checked_at, MC_T0 + 120_000);
  assert.equal(r.heal_attempts, 0, "triggering never touches the heal counters");

  triggerWatch(db, w.watch_id, "Pull request #12 was merged", true, MC_T0 + 180_000);
  r = get();
  assert.equal(r.status, "triggered");
  assert.equal(r.trigger_reason, "Pull request #12 was merged");
  assert.equal(r.triggered_at, MC_T0 + 180_000);
  assert.deepEqual(dueWatches(db, MC_T0 + DAY / 2, 10).map((x) => x.watch_id), []);

  // Once finished, later checks and triggers change nothing.
  recordCheck(db, w.watch_id, { state_hash: "later", summary: "later", now: MC_T0 + 240_000 });
  triggerWatch(db, w.watch_id, "later", true, MC_T0 + 240_000);
  const after = get();
  assert.equal(after.last_state_hash, r.last_state_hash);
  assert.equal(after.trigger_reason, "Pull request #12 was merged");
  assert.equal(after.triggered_at, MC_T0 + 180_000);

  // A long or multi-line reason is cleaned and capped.
  const p = addWatch(db, pidWatch("human_cli", 4242), MC_T0);
  triggerWatch(db, p.watch_id, `Process 4242 has exited.\n${"z".repeat(400)}`, true, MC_T0 + 1);
  const pr = listWatches(db, { status: ["triggered"], limit: 10 }).find((x) => x.watch_id === p.watch_id)!;
  assert.ok(!pr.trigger_reason!.includes("\n"));
  assert.equal(Array.from(pr.trigger_reason!).length, 300);
  // Unknown ids are a quiet no-op.
  recordCheck(db, "wt_ffffffffffffffff", { state_hash: "x", summary: "x", now: MC_T0 });
  triggerWatch(db, "wt_ffffffffffffffff", "x", true, MC_T0);
});

test("listWatches filters by status and creator, newest first, and an empty filter matches nothing", () => {
  const { db } = setup();
  const a = addWatch(db, pidWatch("human_cli", 1), MC_T0);
  const b = addWatch(db, pidWatch("agent_mcp", 2), MC_T0 + 1);
  const c = addWatch(db, pidWatch("agent_cli", 3), MC_T0 + 2);
  cancelWatch(db, c.watch_id, "agent_cli", MC_T0 + 3);
  assert.deepEqual(listWatches(db, { limit: 10 }).map((r) => r.watch_id), [c.watch_id, b.watch_id, a.watch_id]);
  assert.deepEqual(listWatches(db, { status: ["active"], limit: 10 }).map((r) => r.watch_id), [b.watch_id, a.watch_id]);
  assert.deepEqual(listWatches(db, { created_by: ["agent_mcp", "agent_cli"], limit: 10 }).map((r) => r.watch_id), [c.watch_id, b.watch_id]);
  assert.deepEqual(listWatches(db, { status: ["cancelled"], created_by: ["agent_cli"], limit: 10 }).map((r) => r.watch_id), [c.watch_id]);
  assert.deepEqual(listWatches(db, { status: [], limit: 10 }), []);
  assert.deepEqual(listWatches(db, { created_by: [], limit: 10 }), []);
  assert.equal(listWatches(db, { limit: 1 }).length, 1);
  assert.equal(errCode(() => listWatches(db, { status: ["paused"], limit: 10 })), "invalid");
  assert.equal(errCode(() => listWatches(db, { created_by: ["root" as WatchCreator], limit: 10 })), "invalid");
  assert.equal(errCode(() => listWatches(db, { limit: 0 })), "invalid");
});

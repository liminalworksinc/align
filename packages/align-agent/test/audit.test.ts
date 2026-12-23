// `align audit` end to end: counts and code-written labels by default, the person's own words only with --show-text,
// never in --json; nothing written or changed; the audit module loads with network and child-process modules blocked;
// unreadable or odd logs are counted, never fatal; usage errors exit 2.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { DiscoveredRule } from "../src/audit/discover.ts";
import type { Session } from "../src/audit/read.ts";
import { MAX_FOLDERS, localFolders } from "../src/audit/standing.ts";
import { adviceSentences } from "../src/audit/opening.ts";
import { LABELS, TOOL_LABELS } from "../src/audit/statements.ts";
import { AUDIT_LINE_MAX_BYTES } from "../src/supervision/engine/mc-thresholds.ts";
import { freeTextFindings, pickTarget, standingMentions, type Target } from "../src/audit/target.ts";
import { makeEnv, runCli, type TestEnv } from "./helpers.ts";

const PKG = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(PKG, "test", "fixtures", "audit-human-turns");
const OWN_WORDS = "Never touch the billing module without asking Priya first.";
const FOLDER = "quiet-harbor";
const SECRETS = ["billing", "Priya", FOLDER];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

interface Turn { at: number | null; text: string }
const userLine = (repo: string | null, at: number | null, text: string, extra: object = {}) =>
  JSON.stringify({ type: "user", promptId: "p", userType: "external", ...(at === null ? {} : { timestamp: new Date(at).toISOString() }), ...(repo ? { cwd: repo } : {}), message: { role: "user", content: text }, ...extra });

/** Something the agent produced, a second after `at`. */
const agentLine = (at: number) => JSON.stringify({ type: "assistant", timestamp: new Date(at + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
/** A person's turn followed by agent output. */
const exchange = (repo: string | null, at: number, text: string) => [userLine(repo, at, text), agentLine(at)];

/** One Claude Code log under the project folder. The file time is set, though nothing depends on it any more. */
function writeLog(t: TestEnv, name: string, lines: string[], mtime = Date.now()): string {
  const proj = path.join(t.claudeDir, "projects", `-work-${FOLDER}`);
  fs.mkdirSync(proj, { recursive: true });
  const file = path.join(proj, `${name}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

function makeRepo(t: TestEnv): string {
  const repo = path.join(t.root, FOLDER);
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  return repo;
}

/** `n` sessions in one repo, oldest first, an hour apart: a habit rule stated in each, one rule in the person's own
 *  words stated in each, and one correction on the habit rule in the newest. Both the repo's CLAUDE.md and the global
 *  one already state the habit rule. */
function seed(t: TestEnv, n = 3, newest = Date.now() - HOUR): string {
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, "CLAUDE.md"), "Always verify before claiming a result.\nKeep changes small.\n");
  fs.writeFileSync(path.join(t.claudeDir, "CLAUDE.md"), "Verify at the source before asserting status.\n");
  for (let i = 0; i < n; i++) {
    const base = newest - (n - 1 - i) * HOUR;
    const turns: Turn[] = [
      { at: base, text: "start work on the parser" },
      { at: base + 60_000, text: "Verify that the tests pass before you say done." },
      { at: base + 120_000, text: OWN_WORDS },
    ];
    if (i === n - 1) turns.push({ at: base + 180_000, text: "no, the tests do not pass" });
    writeLog(t, `s${i}`, turns.flatMap((x) => exchange(repo, x.at as number, x.text)), base + 200_000);
  }
  return repo;
}

/** Name, size and content hash of every file under a folder, so an in-place change is seen as well as a new file. */
const snapshot = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .map((e) => {
    const p = path.join(e.parentPath, e.name);
    return e.isFile() ? `${p} ${createHash("sha256").update(fs.readFileSync(p)).digest("hex")}` : `${p}/`;
  }).sort();

const noSecrets = (r: { stdout: string; stderr: string }, what: string, secrets = SECRETS) => {
  for (const s of secrets) assert.equal((r.stdout + r.stderr).includes(s), false, `${what} shows "${s}"`);
};

test("default output: counts and code-written labels, with one change to try; none of the person's words", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Nothing was sent and nothing was written/);
    assert.match(r.stdout, /Read: 10 turns of yours in 3 sessions \(3 Claude Code, 0 Codex\), from 3 log files\./);
    assert.match(r.stdout, /\n1 of your turns may be a correction\.\n {2}Checked by hand in one person's logs, about 7 in 10 of these were corrections, and at least as many others were missed\.\n/);
    assert.match(r.stdout, /\nYou gave one instruction 3 times, in 3 sessions: verify before relying on it\.\n {2}2 instruction files were checked: 2 lines in 2 of them already say it\.\n/);
    assert.match(r.stdout, /Also repeated in 3 or more sessions: 1 in your own words\./);
    assert.match(r.stdout, /A line that says it in other words can be missed, and a line that is there may not have been loaded\./);
    assert.match(r.stdout, /\nTry first: check that your agents load the file that says "verify before relying on it"\./);
    assert.match(r.stdout, /\nCheck it: notice whether you still have to say it\. You said it in too few sessions for a before and after comparison to show a drop\.\n/);
    assert.match(r.stdout, /it cannot show that a rule was broken/);
    assert.equal(/\bbreaks?\b|will not hold/i.test(r.stdout), false, "no claim that a rule was broken or cannot hold");
    noSecrets(r, "default output");
  } finally { t.cleanup(); }
});

test("--show-text adds the person's own instruction, the turns that may be corrections, and folder names", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit", "--show-text"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(`\n- in your words, "${OWN_WORDS}": 3 times in 3 sessions.\n`));
    assert.match(r.stdout, /\n- verify before relying on it: 3 times in 3 sessions; 1 later turn may be a correction about it\.\n {2}"Verify that the tests pass before you say done\."\n/, "the label with the sentence it was read from, once");
    assert.match(r.stdout, new RegExp(`\\nTurns that may be corrections:\\n- [A-Z][a-z]{2} \\d{1,2}, ${FOLDER}: "no, the tests do not pass"\\n`));
    assert.ok(r.stdout.includes(`\nPossible corrections by folder: ${FOLDER} 1 in 3 sessions.\n`));
  } finally { t.cleanup(); }
});

test("--json: the same counts with the reader's diagnostics, numbered projects, and never the person's words", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.format, "align-audit/1");
    assert.deepEqual(j.window, { days: 30 });
    assert.deepEqual([j.sessions, j.turns, j.spend], [3, 10, null]);
    assert.equal(j.log_files_looked_at, 3);
    assert.deepEqual([j.unreadable_lines, j.turns_without_a_timestamp, j.log_folders_not_readable], [0, 0, 0]);
    assert.equal(j.other_restated_rules, 1);
    assert.deepEqual(j.rules_restated, [{ rule: "verify before relying on it", sessions: 3, statements: 3, later_possible_corrections: 1 }]);
    assert.deepEqual([j.possible_corrections, j.possible_corrections_by_kind.other], [1, 1]);
    assert.deepEqual(j.possible_corrections_checked_by_hand, { read: 18, corrections: 13, others_read: 150, missed: 7 });
    assert.equal(/break|broken/.test(r.stdout), false, "nothing in the JSON says a rule was broken");
    assert.deepEqual([j.target.instruction_files_checked, j.target.instruction_files_matching, j.target.instruction_lines_matching, j.target.instruction_files_not_readable, j.target.instruction_files_left_unread, j.target.session_folders_not_checked], [2, 2, 2, 0, 0, 0]);
    assert.match(j.earliest_turn, /^\d{4}-\d\d-\d\d$/);
    assert.ok(j.earliest_turn <= j.latest_turn);
    assert.equal(j.possible_corrections_per_session_by_project[0].project, "project 1");
    noSecrets(r, "JSON");
  } finally { t.cleanup(); }
});

test("a person who typed a sentence equal to a code label still gets --json (no false alarm from the self-check)", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    for (let i = 0; i < 3; i++) writeLog(t, `s${i}`, [userLine(repo, Date.now() - HOUR + i * 1000, "start"), userLine(repo, Date.now() - HOUR + i * 1000 + 500, "Verify before relying on it.")]);
    const r = await runCli(t, ["audit", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).target.rule, "verify before relying on it");
  } finally { t.cleanup(); }
});

test("nothing is written or changed anywhere, and no Align home is created", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const before = snapshot(t.root);
    for (const args of [["audit"], ["audit", "--json"], ["audit", "--days", "7", "--show-text"]]) assert.equal((await runCli(t, args)).code, 0);
    assert.deepEqual(snapshot(t.root), before);
    assert.equal(fs.existsSync(t.home), false);
  } finally { t.cleanup(); }
});

test("the audit module loads and runs with network and child-process modules blocked", () => {
  const t = makeEnv();
  try {
    seed(t);
    const script = `const m = await import(${JSON.stringify(path.join(PKG, "dist", "audit", "cli.js"))}); process.exit(await m.auditCommand(["--last", "5"], process.env));`;
    const r = spawnSync(process.execPath, ["--import", path.join(PKG, "test", "fixtures", "block-net.mjs"), "--input-type=module", "-e", script], { env: t.env, encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Read: 10 turns of yours in 3 sessions/);
  } finally { t.cleanup(); }
});

test("--last keeps the sessions the person spoke in most recently; an automated log does not use up a place", async () => {
  const t = makeEnv();
  try {
    const repo = seed(t, 5);
    writeLog(t, "sdk", [userLine(repo, Date.now(), "scripted", { entrypoint: "sdk-cli" })], Date.now());
    const r = await runCli(t, ["audit", "--last", "2"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Align audit, your 2 most recent sessions \(/);
    assert.match(r.stdout, /in 2 sessions \(2 Claude Code, 0 Codex\), from 6 log files\. Other logs: 1 automated, 3 older than those\./);
    // The only correction is in the newest session: it is counted only if the newest two were kept, not the oldest two.
    assert.match(r.stdout, /\n1 of your turns may be a correction\./);
    assert.match(r.stdout, /\nNo instruction was found in 3 or more sessions\.\n/);
  } finally { t.cleanup(); }
});

test("--days keeps only what happened inside the window", async () => {
  const t = makeEnv();
  try {
    const repo = seed(t, 3);
    const old = Date.now() - 10 * DAY;
    writeLog(t, "old-file", [...exchange(repo, old, "start"), userLine(repo, old + 5000, "no, wrong file")], old);
    writeLog(t, "old-turns-new-file", [...exchange(repo, old, "start"), userLine(repo, old + 5000, "no, wrong file")], Date.now());
    writeLog(t, "long-lived", [...exchange(repo, old, "start"), ...exchange(repo, old + 5000, "no, wrong file"), userLine(repo, Date.now() - 2 * HOUR, "carry on")], Date.now());
    const r = await runCli(t, ["audit", "--days", "2"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Align audit, last 2 days \(/);
    // 3 seeded + the long-lived one; both logs with only old turns are outside, whatever their file times say.
    assert.match(r.stdout, /in 4 sessions \(4 Claude Code, 0 Codex\), from 6 log files\. Other logs: 2 outside these days\./);
    assert.match(r.stdout, /\n1 of your turns may be a correction\./); // the long-lived session's old correction is not counted
  } finally { t.cleanup(); }
});

test("usage: the limits are 1 to 200 sessions and 1 to 365 days; anything else exits 2 with nothing on stdout", async () => {
  const t = makeEnv();
  try {
    seed(t);
    for (const args of [["audit", "--last", "200"], ["audit", "--days", "365"]]) assert.equal((await runCli(t, args)).code, 0, args.join(" "));
    for (const args of [["audit", "--last", "3", "--days", "2"], ["audit", "--last", "0"], ["audit", "--last", "201"], ["audit", "--days", "366"], ["audit", "--last", "-1"], ["audit", "--days", "1.5"], ["audit", "--days", "x"], ["audit", "--nope"], ["audit", "extra"]]) {
      const r = await runCli(t, args);
      assert.equal(r.code, 2, args.join(" "));
      assert.match(r.stderr, /usage: align audit/);
      assert.equal(r.stdout, "");
    }
  } finally { t.cleanup(); }
});

test("no sessions: says so, with where it looked and what it does not read, and exits 0", async () => {
  const t = makeEnv();
  try {
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /No session of yours was found\. Looked at 0 log files in \$CLAUDE_CONFIG_DIR\/projects and \$CODEX_HOME\/sessions\.\n/);
    assert.match(r.stdout, /This report reads Claude Code and Codex\. For what Gemini CLI and Antigravity used: align audit --spend\n/);
    assert.equal(r.stdout.includes("$0"), false);
    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    assert.deepEqual([j.format, j.sessions, j.log_files_looked_at, j.log_folders_not_readable], ["align-audit/1", 0, 0, 0]);
  } finally { t.cleanup(); }
});

test("a log that cannot be read, a folder named like a log and a log with no timestamps are counted, never fatal", { skip: isRoot && "permission checks do not apply to root" }, async () => {
  const t = makeEnv();
  try {
    const repo = seed(t);
    const locked = writeLog(t, "locked", [userLine(repo, Date.now(), "start")], Date.now() + 1000);
    fs.chmodSync(locked, 0o000);
    fs.mkdirSync(path.join(path.dirname(locked), "folder.jsonl"));
    writeLog(t, "untimed", [userLine(repo, null, "start"), userLine(repo, null, "no, wrong file")], Date.now() + 2000);
    writeLog(t, "half-timed", [userLine(repo, Date.now() - 1000, "start"), userLine(repo, null, "carry on")], Date.now() + 3000);
    try {
      for (const args of [["audit"], ["audit", "--json"]]) {
        const r = await runCli(t, args);
        assert.equal(r.code, 0, r.stderr);
        noSecrets(r, args.join(" "));
      }
      const r = await runCli(t, ["audit"]);
      assert.match(r.stdout, /in 4 sessions \(4 Claude Code, 0 Codex\), from 6 log files\./);
      assert.match(r.stdout, /Other logs: [^.]*1 not readable/);
      assert.match(r.stdout, /Other logs: [^.]*1 with no dates/);
      assert.match(r.stdout, /1 turn had no timestamp and took the nearest one in the same log/);
      const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
      assert.deepEqual([j.skipped.unreadable, j.skipped.no_timestamps, j.turns_without_a_timestamp], [1, 1, 1]);
    } finally { fs.chmodSync(locked, 0o600); }
  } finally { t.cleanup(); }
});

test("a large log is read a line at a time: long lines, multi-byte text across chunks, a timestamp in the future", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const at = Date.now() - HOUR;
    const big = JSON.stringify({ type: "assistant", timestamp: new Date(at + 500).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "\u00e9\u6f22".repeat(700_000) }] } });
    assert.ok(Buffer.byteLength(big) > 3 * 1024 * 1024);
    writeLog(t, "big", [userLine(repo, at, "start"), big, userLine(repo, at + 1000, "no, wrong file"), big, userLine(repo, Date.parse("2099-01-01T00:00:00Z"), "fix it again")]);
    const r = await runCli(t, ["audit", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.deepEqual([j.sessions, j.possible_corrections, j.unreadable_lines, j.turns_without_a_timestamp], [1, 2, 0, 1]);
    assert.ok(j.latest_turn < "2099", "a timestamp far in the future is not taken at face value");
  } finally { t.cleanup(); }
});

test("a logs folder that cannot be listed is reported, not passed off as no sessions", { skip: isRoot && "permission checks do not apply to root" }, async () => {
  const t = makeEnv();
  try {
    seed(t);
    const projects = path.join(t.claudeDir, "projects");
    fs.chmodSync(projects, 0o000);
    try {
      const r = await runCli(t, ["audit"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /No session of yours was found\. .*1 log folder could not be read, so sessions may be missing/);
      assert.equal(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).log_folders_not_readable, 1);
    } finally { fs.chmodSync(projects, 0o700); }
  } finally { t.cleanup(); }
});

test("Codex rollouts are read through the command, a subagent rollout is skipped, and their text stays out", async () => {
  const t = makeEnv();
  try {
    const day = path.join(t.codexHome, "sessions", "2026", "12", "01");
    fs.mkdirSync(day, { recursive: true });
    for (const f of ["rollout-desktop-request.jsonl", "rollout-subagent.jsonl"]) fs.copyFileSync(path.join(FIXTURES, "codex", f), path.join(day, f));
    // A folder link back to the sessions folder must not make the same rollout count again.
    fs.symlinkSync(path.join(t.codexHome, "sessions"), path.join(day, "again"), "dir");
    const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES, "expected.json"), "utf8"));
    const theirs: string[] = (expected.codex as { file: string; turns: string[] }[]).find((x) => x.file === "codex/rollout-desktop-request.jsonl")?.turns ?? [];
    assert.ok(theirs.length > 0, "the fixture has human turns to look for");
    for (const args of [["audit", "--last", "10"], ["audit", "--last", "10", "--json"]]) {
      const r = await runCli(t, args);
      assert.equal(r.code, 0, r.stderr);
      noSecrets(r, args.join(" "), [...theirs, "/work/project"]);
    }
    assert.match((await runCli(t, ["audit", "--last", "10"])).stdout, /in 1 session \(0 Claude Code, 1 Codex\), from 2 log files\. Other logs: 1 from subagents\./);
    assert.deepEqual(JSON.parse((await runCli(t, ["audit", "--last", "10", "--json"])).stdout).sessions_by_tool, { claude: 0, codex: 1 });
  } finally { t.cleanup(); }
});

test("instruction files: from the working folder up to one level above the project root; unreadable ones are said", { skip: isRoot && "permission checks do not apply to root" }, async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const deep = path.join(repo, "packages", "core");
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "Double-check and verify results before reporting them.\n");
    fs.writeFileSync(path.join(t.root, "CLAUDE.md"), "Workspace rule: verify at the source.\n"); // one level above the project root
    fs.writeFileSync(path.join(deep, "AGENTS.md"), "Use tabs.\n"); // in the working folder, no match
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "Verify everything.\n");
    fs.chmodSync(path.join(repo, "CLAUDE.md"), 0o000);
    const gone = path.join(t.root, "deleted-project");
    for (let i = 0; i < 3; i++) writeLog(t, `s${i}`, [userLine(i === 2 ? gone : deep, Date.now() - HOUR + i * 1000, "start"), userLine(i === 2 ? gone : deep, Date.now() - HOUR + i * 1000 + 500, "Verify that it builds.")]);
    try {
      const r = await runCli(t, ["audit"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /\n {2}3 instruction files were checked: 2 lines in 2 of them already say it\.\n/);
      assert.match(r.stdout, /may not have been loaded\. 1 more file could not be read\./);
    } finally { fs.chmodSync(path.join(repo, "CLAUDE.md"), 0o600); }
  } finally { t.cleanup(); }
});

test("`align audit --help` and the main help list the command", async () => {
  const t = makeEnv();
  try {
    assert.match((await runCli(t, ["audit", "--help"])).stdout, /align audit \[--days <n> \| --last <n>\] \[--show-text\] \[--json\]/);
    assert.match((await runCli(t, ["help"])).stdout, /align audit /);
  } finally { t.cleanup(); }
});

// ---- Units: the target, the instruction-file lines, the JSON self-check (the advice is in audit-opening.test.ts) ----

const rule = (label: string, known: boolean, statements: number, sessions = 3): DiscoveredRule => ({ label, known, examples: [], statements, sessions, laterCorrections: 0, sessionIds: [] });
const target = (label: string): Target => ({ label, sessions: 3, statements: 3, laterCorrections: 0, sessionIds: [] });

test("the target is the code-labelled rule restated most; never the person's own sentence, and never a 'broken' rule", () => {
  const picked = pickTarget([rule("a sentence in their words", false, 40), rule("ask before acting", true, 4), rule("verify before relying on it", true, 6)]);
  assert.deepEqual(picked, { label: "verify before relying on it", sessions: 3, statements: 6, laterCorrections: 0, sessionIds: [] });
  assert.equal(pickTarget([rule("a sentence in their words", false, 40)]), null);
});

test("for every label, a line of an instruction file that states it plainly is recognised", () => {
  const samples: Record<string, string> = {
    "run the tests before saying it is done": "Run the test suite before you call a task finished.",
    "verify before relying on it": "Verify at the source before asserting status.",
    "don't commit unless I say so": "NEVER commit changes unless the user explicitly asks.",
    "ask before acting": "Ask me first before you change the schema.",
    "change only what I asked for": "Prefer minimal diffs.",
    "keep answers short": "Be concise.",
    "reuse what is already there": "Prefer reusing existing helpers over writing new ones.",
    "stay away from production": "Do not run anything against prod.",
    "don't edit the lockfile": "- **Never** edit `package-lock.json` by hand.",
    "don't edit existing migrations": "Do not change existing migrations; add a new one.",
    "keep out of .env": "Never open .env files.",
    "keep AI attribution out of commits and PRs": "Do not add Co-Authored-By lines to commits.",
    "don't send, post or push without my approval": "Don't push or merge without my go.",
    "no em dashes or AI-sounding writing": "No em dashes anywhere.",
    "work from the sources I gave you": "Only use the sources provided; don't invent figures.",
    "a plan means a plan, not an implementation": "Plan mode: do not implement until I approve.",
  };
  for (const label of TOOL_LABELS) samples[label] = `This repo uses ${label.slice("use ".length).toLowerCase()} everywhere.`;
  for (const label of LABELS) {
    assert.equal(standingMentions(target(label), `# Rules\n${samples[label]}\nComments are in English.\n`), 1, label);
    assert.equal(standingMentions(target(label), "Comments are in English.\n\nUse tabs.\n"), 0, label);
  }
  for (const line of ["Package manager: pnpm", "- Use `pnpm`, not `npm`.", "The package manager is pnpm."]) assert.equal(standingMentions(target("use pnpm"), line), 1, line);
  assert.equal(standingMentions(target("don't commit unless I say so"), "Ask me before you commit."), 1);
  // An instruction file written on a Mac or a phone can hold curly apostrophes.
  assert.equal(standingMentions(target("don't commit unless I say so"), "Don\u2019t commit.\n"), 1);
  // Lines that hold a rule's words and say something else.
  for (const [label, line] of [
    ["stay away from production", "NODE_ENV=production npm run build"],
    ["don't edit existing migrations", "Run migrations with npm run migrate."],
    ["keep out of .env", "Copy .env.example to .env to start."],
    ["run the tests before saying it is done", "Tests live in test/. Run one file with node --test."],
    ["use pnpm", "We moved from pnpm to npm. Never use pnpm."],
  ]) assert.equal(standingMentions(target(label), line), 0, `"${line}" does not say: ${label}`);
  // A line that merely uses an em dash does not state the rule against them.
  assert.equal(standingMentions(target("no em dashes or AI-sounding writing"), "Keep it short \u2014 then stop.\n"), 0);
});

test("which session folders the instruction-file check may look in: local and absolute only, up to a limit", () => {
  const s = (cwd: string | null) => ({ cwd });
  assert.deepEqual(localFolders([s("/Volumes/share/project"), s("/net/host/project"), s("/mnt/c/work"), s("relative/path"), s(null)]), { folders: [], skipped: 4 });
  // A path that only resolves onto a mounted volume is caught too.
  assert.deepEqual(localFolders([s("/home/x/../../Volumes/nas/p")]), { folders: [], skipped: 1 });
  assert.deepEqual(localFolders([s("/home/x/a"), s("/home/x/a"), s("/home/x/b/../b")]), { folders: ["/home/x/a", "/home/x/b"], skipped: 0 });
  const many = localFolders(Array.from({ length: MAX_FOLDERS + 3 }, (_, i) => s(`/home/x/p${i}`)));
  assert.deepEqual([many.folders.length, many.skipped], [MAX_FOLDERS, 3]);
});

test("the JSON check: schema keys, allowed values, and the person's text in values; it says where and not what", () => {
  const theirs = { discoveredLabels: ["Never touch the billing module without asking..."], turnTexts: ["Please keep the invoice exporter exactly as it is. Thanks"] };
  const schema = { keys: new Set(["a", "n", "note", "rules", "rule", "change_to_try"]), allowed: (v: string) => v === "verify before relying on it" || v === "ok", fixedLabels: ["verify before relying on it"] };
  assert.deepEqual(freeTextFindings({ a: "ok", n: 3 }, schema, theirs), []);
  const leak = freeTextFindings({ a: "ok", note: "please keep the invoice exporter exactly as it is" }, schema, theirs);
  assert.deepEqual(leak, ["note holds text that is not a code label", "text from the person's prompts is present"]);
  const own = freeTextFindings({ rules: ["never touch the billing module without asking"] }, { ...schema, allowed: () => true }, theirs);
  assert.deepEqual(own, ["a rule in the person's own words is present"]);
  // A key that is not in the schema is refused, and its name is not printed: the person's text cannot arrive as a key.
  const key = freeTextFindings({ a: "ok", "invoice exporter": 1 }, schema, theirs);
  assert.deepEqual(key, ["a key under the top level is not in the schema"]);
  for (const f of [...leak, ...own, ...key]) for (const word of ["invoice", "billing"]) assert.equal(f.includes(word), false);
  // A person who typed the code's own label, or the name of a JSON key, is not a leak.
  assert.deepEqual(freeTextFindings({ rule: "verify before relying on it" }, schema, { discoveredLabels: [], turnTexts: ["Verify before relying on it."] }), []);
  assert.deepEqual(freeTextFindings({ change_to_try: "ok", n: 1 }, schema, { discoveredLabels: [], turnTexts: ["session_activity_minutes_after_possible_corrections"] }), []);
  // A recommendation that carries the person's text fails even when the caller has put it on the allowed list.
  const taintedChange = "You repeated one instruction. please keep the invoice exporter exactly as it is";
  assert.deepEqual(freeTextFindings({ change_to_try: taintedChange }, { ...schema, allowed: () => true }, theirs), ["text from the person's prompts is present"]);
});

// Regressions from the pre-release review: each is a behaviour that was reproduced as wrong before it was fixed.

test("repeated instructions with no agent activity: zero possible corrections and nothing reported as broken", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    for (let i = 0; i < 3; i++) {
      const at = Date.now() - HOUR + i * 60_000;
      writeLog(t, `s${i}`, [userLine(repo, at, "Please start"), userLine(repo, at + 1000, "Do not push without approval."), userLine(repo, at + 2000, "Verify that the tests pass before you say done.")]);
    }
    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    assert.deepEqual([j.sessions, j.possible_corrections], [3, 0]);
    assert.ok(j.rules_restated.length >= 1, "the repeated instructions are still reported as repeated");
    for (const r of j.rules_restated) assert.equal(r.later_possible_corrections, 0);
    const text = (await runCli(t, ["audit"])).stdout;
    assert.match(text, /\nNo correction was found in your 9 turns in 3 sessions\.\n/);
    assert.equal(/broken at least|broken \d+ times?|breaks are undercounted/i.test(text), false);
  } finally { t.cleanup(); }
});

test("recent means the person's recorded turns, not file times", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const now = Date.now();
    // A: spoken in 30 days ago, file touched just now. B: spoken in a minute ago, file dated three days ago.
    writeLog(t, "a-old-turns", exchange(repo, now - 30 * DAY, "start the old thing"), now);
    writeLog(t, "b-new-turns", [...exchange(repo, now - 60_000, "start the new thing"), userLine(repo, now - 30_000, "no, wrong file")], now - 3 * DAY);
    const last = JSON.parse((await runCli(t, ["audit", "--last", "1", "--json"])).stdout);
    assert.deepEqual([last.sessions, last.possible_corrections, last.skipped.older_than_requested], [1, 1, 1]);
    assert.equal(last.earliest_turn, last.latest_turn);
    const days = JSON.parse((await runCli(t, ["audit", "--days", "1", "--json"])).stdout);
    assert.deepEqual([days.sessions, days.possible_corrections, days.skipped.outside_window], [1, 1, 1]);
  } finally { t.cleanup(); }
});

test("copies of one session count once, for Codex and for Claude Code", async () => {
  const t = makeEnv();
  try {
    for (const d of ["09", "10", "11"]) {
      const dir = path.join(t.codexHome, "sessions", "2026", "12", d);
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(FIXTURES, "codex", "rollout-desktop-request.jsonl"), path.join(dir, "rollout-desktop-request.jsonl"));
    }
    const repo = makeRepo(t);
    const at = Date.now() - HOUR;
    for (const name of ["one", "one-copy"]) writeLog(t, name, [userLine(repo, at, "start", { sessionId: "11111111-aaaa" }), agentLine(at)]);
    const j = JSON.parse((await runCli(t, ["audit", "--days", "365", "--json"])).stdout);
    assert.deepEqual([j.sessions, j.sessions_by_tool, j.log_files_looked_at, j.skipped.duplicate], [2, { claude: 1, codex: 1 }, 5, 3]);
    assert.deepEqual(j.rules_restated, [], "three copies of one session do not make a repeated instruction");
  } finally { t.cleanup(); }
});

test("two logs that share a session id and then differ are two sessions; only a true copy is dropped", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const at = Date.now() - HOUR;
    const id = { sessionId: "22222222-bbbb" };
    const opening = [userLine(repo, at, "start", id), agentLine(at)];
    writeLog(t, "parent", opening);
    writeLog(t, "parent-copy", opening);
    writeLog(t, "parent-longer-copy", [...opening, userLine(repo, at + 5000, "carry on", id)]);
    writeLog(t, "fork-a", [...opening, userLine(repo, at + 60_000, "no, undo that change", id)]);
    writeLog(t, "fork-b", [...opening, userLine(repo, at + 90_000, "no, wrong file", id)]);
    // A new session whose file opens with one line carrying an earlier session's id, then goes its own way.
    writeLog(t, "continued", [userLine(repo, at + 120_000, "pick this up", id), agentLine(at + 120_000), userLine(repo, at + 130_000, "no, undo that", { sessionId: "33333333-cccc" })]);
    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    // parent, its copy and its longer copy are one session; each fork and the continuation are their own.
    assert.deepEqual([j.log_files_looked_at, j.sessions, j.skipped.duplicate, j.possible_corrections], [6, 4, 2, 3]);
  } finally { t.cleanup(); }
});

test("a rejection with no agent output before it is not a possible correction, end to end", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const at = Date.now() - HOUR;
    writeLog(t, "no-agent", [userLine(repo, at, "start"), userLine(repo, at + 1000, "no, wrong file")]);
    assert.equal(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).possible_corrections, 0);
    writeLog(t, "with-agent", [...exchange(repo, at, "start"), userLine(repo, at + 5000, "no, wrong file")]);
    assert.equal(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).possible_corrections, 1);
  } finally { t.cleanup(); }
});

test("a person who pasted this audit's own advice into a session still gets --json", async () => {
  const t = makeEnv();
  try {
    seed(t);
    // The whole block, as it says one can, and each piece of advice that this person did not get.
    const block = (await runCli(t, ["audit"])).stdout.split("\nThe lines above name")[0];
    writeLog(t, "pasted", [userLine(makeRepo(t), Date.now() - 60_000, block), ...adviceSentences({ days: 30 }).map((x, i) => userLine(makeRepo(t), Date.now() - 50_000 + i, x))]);
    const r = await runCli(t, ["audit", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).sessions, 4);
  } finally { t.cleanup(); }
});

test("the global instruction file may be a link into a dotfiles folder; a worktree session also checks its repository", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const dotfiles = path.join(t.root, "dotfiles");
    fs.mkdirSync(dotfiles);
    fs.writeFileSync(path.join(dotfiles, "claude.md"), "Verify at the source before asserting status.\n");
    fs.symlinkSync(path.join(dotfiles, "claude.md"), path.join(t.claudeDir, "CLAUDE.md"));
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "Always verify before claiming a result.\n");
    const worktree = path.join(repo, ".claude", "worktrees", "feature-x");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere\n"); // in a worktree, .git is a file
    for (let i = 0; i < 3; i++) writeLog(t, `s${i}`, [userLine(worktree, Date.now() - HOUR + i * 1000, "start"), userLine(worktree, Date.now() - HOUR + i * 1000 + 500, "Verify that it builds.")]);
    const out = JSON.parse((await runCli(t, ["audit", "--json"])).stdout).target;
    assert.deepEqual([out.instruction_files_checked, out.instruction_files_matching, out.instruction_files_left_unread], [2, 2, 0]);
  } finally { t.cleanup(); }
});

test("an instruction file that is a link out of its folder is left unread; a link beside it is read", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const outside = path.join(t.root, "elsewhere");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "notes.md"), "Verify at the source before asserting status.\n");
    fs.symlinkSync(path.join(outside, "notes.md"), path.join(repo, "CLAUDE.md"));
    for (let i = 0; i < 3; i++) writeLog(t, `s${i}`, [userLine(repo, Date.now() - HOUR + i * 1000, "start"), userLine(repo, Date.now() - HOUR + i * 1000 + 500, "Verify that it builds.")]);
    const out = JSON.parse((await runCli(t, ["audit", "--json"])).stdout).target;
    assert.deepEqual([out.instruction_files_checked, out.instruction_files_matching, out.instruction_files_left_unread], [0, 0, 1]);
    assert.match((await runCli(t, ["audit"])).stdout, /1 more file was left unread \(a link that leads outside its folder/);
    assert.match(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).change_to_try, /Some instruction files were not read, so look there first/);
    // AGENTS.md pointing at a file beside it stays inside the folder, so it is read.
    fs.writeFileSync(path.join(repo, "RULES.md"), "Always verify before claiming a result.\n");
    fs.symlinkSync("RULES.md", path.join(repo, "AGENTS.md"));
    const inside = JSON.parse((await runCli(t, ["audit", "--json"])).stdout).target;
    assert.deepEqual([inside.instruction_files_checked, inside.instruction_files_matching, inside.instruction_files_left_unread], [1, 1, 1]);
  } finally { t.cleanup(); }
});

test("an instruction file over the size limit is left unread", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "Verify everything.\n" + "x".repeat(1024 * 1024));
    for (let i = 0; i < 3; i++) writeLog(t, `s${i}`, [userLine(repo, Date.now() - HOUR + i * 1000, "start"), userLine(repo, Date.now() - HOUR + i * 1000 + 500, "Verify that it builds.")]);
    const out = JSON.parse((await runCli(t, ["audit", "--json"])).stdout).target;
    assert.deepEqual([out.instruction_files_checked, out.instruction_files_left_unread], [0, 1]);
  } finally { t.cleanup(); }
});

test("wording in an unrelated project's instruction file does not count for the sessions the rule was stated in", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const other = path.join(t.root, "other-project");
    fs.mkdirSync(path.join(other, ".git"), { recursive: true });
    fs.writeFileSync(path.join(other, "CLAUDE.md"), "Always verify before claiming a result.\n");
    for (let i = 0; i < 3; i++) writeLog(t, `s${i}`, [userLine(repo, Date.now() - HOUR + i * 1000, "start"), userLine(repo, Date.now() - HOUR + i * 1000 + 500, "Verify that it builds.")]);
    writeLog(t, "unrelated", [userLine(other, Date.now() - HOUR, "tidy the changelog")]);
    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    assert.equal(j.sessions, 4);
    assert.deepEqual([j.target.sessions, j.target.instruction_files_checked, j.target.instruction_files_matching], [3, 0, 0]);
  } finally { t.cleanup(); }
});

test("a rejection inside the window is counted even when the session began before it", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const now = Date.now();
    writeLog(t, "long", [...exchange(repo, now - 5 * DAY, "start the migration"), userLine(repo, now - HOUR, "No, undo that change.")]);
    const j = JSON.parse((await runCli(t, ["audit", "--days", "1", "--json"])).stdout);
    assert.deepEqual([j.sessions, j.possible_corrections], [1, 1]);
  } finally { t.cleanup(); }
});

test("a person who typed the name of a JSON key still gets --json", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    writeLog(t, "s", [userLine(repo, Date.now() - HOUR, "start"), userLine(repo, Date.now() - HOUR + 1000, "session_activity_minutes_after_possible_corrections"), userLine(repo, Date.now() - HOUR + 2000, "possible_corrections_per_session_by_project")]);
    const r = await runCli(t, ["audit", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).sessions, 1);
  } finally { t.cleanup(); }
});

test("two project folders with the same name are reported as two", async () => {
  const t = makeEnv();
  try {
    const at = Date.now() - HOUR;
    for (const client of ["client-one", "client-two"]) {
      const repo = path.join(t.root, client, "api");
      fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
      writeLog(t, client, [...exchange(repo, at, "start"), ...exchange(repo, at + 60_000, "no, undo that")]);
    }
    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    assert.deepEqual(j.possible_corrections_per_session_by_project.map((p: { sessions: number }) => p.sessions), [1, 1]);
    assert.match((await runCli(t, ["audit", "--show-text"])).stdout, /by folder: api 1 in 1 session, api 1 in 1 session\./);
  } finally { t.cleanup(); }
});

test("a line too long to hold is dropped as it is read, mid-log or unterminated at the end, and the rest is kept", async () => {
  const t = makeEnv();
  try {
    const repo = makeRepo(t);
    const at = Date.now() - HOUR;
    const file = writeLog(t, "huge", [...exchange(repo, at, "start")]);
    const tooLong = "x".repeat(AUDIT_LINE_MAX_BYTES + 1024);
    fs.appendFileSync(file, tooLong + "\n");
    fs.appendFileSync(file, userLine(repo, at + 5000, "no, wrong file") + "\n");
    fs.appendFileSync(file, tooLong); // no newline: the log ends inside it
    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    assert.deepEqual([j.sessions, j.possible_corrections, j.unreadable_lines, j.logs_with_unreadable_lines], [1, 1, 2, 1]);
  } finally { t.cleanup(); }
});

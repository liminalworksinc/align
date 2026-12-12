// `align audit` end to end: counts and code-written labels by default, the person's own words only with --show-text,
// never in --json; nothing written or changed; the audit module loads with network and child-process modules blocked;
// unreadable or odd logs are counted, never fatal; usage errors exit 2.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { FAMILIES, type DiscoveredRule } from "../src/audit/discover.ts";
import type { Measures } from "../src/audit/measures.ts";
import type { Session } from "../src/audit/read.ts";
import { RULE_LABELS } from "../src/audit/rules.ts";
import { MAX_FOLDERS, localFolders } from "../src/audit/standing.ts";
import { STANDING_LABELS, changeToTry, freeTextFindings, pickTarget, standingMentions, type Target } from "../src/audit/target.ts";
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

/** One Claude Code log under the project folder, with its file time set so "most recent" is not left to chance. */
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
    if (i === n - 1) turns.push({ at: base + 180_000, text: "no, did you verify that? its unverified" });
    writeLog(t, `s${i}`, turns.map((x) => userLine(repo, x.at, x.text)), base + 200_000);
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
    assert.match(r.stdout, /Sessions read: 3 \(3 Claude Code, 0 Codex\) from 3 log files\./);
    assert.match(r.stdout, /Your turns in them run from \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d \(each session is read whole/);
    assert.match(r.stdout, /"verify before relying on it": stated 3 times across 3 sessions; corrected on it at least 1 time afterwards/);
    assert.match(r.stdout, /1 more instruction in your own words/);
    assert.match(r.stdout, /matches 2 lines in 2 of the 2 instruction files checked/);
    assert.match(r.stdout, /One change to try: "verify before relying on it" already matches 2 lines/);
    noSecrets(r, "default output");
  } finally { t.cleanup(); }
});

test("--show-text adds the person's own instruction and folder names", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit", "--show-text"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(`In your words, "${OWN_WORDS}": 3 times across 3 sessions`));
    assert.ok(r.stdout.includes(FOLDER));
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
    assert.deepEqual(j.window, { last: 10 });
    assert.equal(j.sessions, 3);
    assert.equal(j.log_files_looked_at, 3);
    assert.deepEqual([j.unreadable_lines, j.turns_without_a_timestamp, j.log_folders_not_readable], [0, 0, 0]);
    assert.equal(j.other_restated_rules, 1);
    assert.deepEqual(j.rules_restated, [{ rule: "verify before relying on it", sessions: 3, statements: 3, later_breaks_at_least: 1 }]);
    assert.deepEqual([j.target.instruction_files_checked, j.target.instruction_files_matching, j.target.instruction_lines_matching, j.target.instruction_files_not_readable, j.target.session_folders_not_checked], [2, 2, 2, 0, 0]);
    assert.match(j.earliest_turn, /^\d{4}-\d\d-\d\d$/);
    assert.ok(j.earliest_turn <= j.latest_turn);
    assert.equal(j.corrections_per_session_by_project[0].project, "project 1");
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
    assert.match(r.stdout, /Sessions read: 3/);
  } finally { t.cleanup(); }
});

test("--last keeps the newest sessions with a person in them; an automated log does not use up a place", async () => {
  const t = makeEnv();
  try {
    const repo = seed(t, 5);
    writeLog(t, "sdk", [userLine(repo, Date.now(), "scripted", { entrypoint: "sdk-cli" })], Date.now());
    const r = await runCli(t, ["audit", "--last", "2"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /your 2 most recent sessions\n/);
    assert.match(r.stdout, /Sessions read: 2 \(2 Claude Code, 0 Codex\) from 3 log files\. Skipped: 1 automated\./);
    // The only correction is in the newest session: it is counted only if the newest two were kept, not the oldest two.
    assert.match(r.stdout, /Corrections: 1 /);
    assert.match(r.stdout, /Rules you keep stating: none found in 3 or more sessions/);
  } finally { t.cleanup(); }
});

test("--days keeps only what happened inside the window", async () => {
  const t = makeEnv();
  try {
    const repo = seed(t, 3);
    const old = Date.now() - 10 * DAY;
    writeLog(t, "old-file", [userLine(repo, old, "start"), userLine(repo, old + 1000, "no, wrong file")], old);
    writeLog(t, "old-turns-new-file", [userLine(repo, old, "start"), userLine(repo, old + 1000, "no, wrong file")], Date.now());
    writeLog(t, "long-lived", [userLine(repo, old, "no, wrong file"), userLine(repo, Date.now() - 2 * HOUR, "carry on")], Date.now());
    const r = await runCli(t, ["audit", "--days", "2"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /the last 2 days\n/);
    // 3 seeded + the long-lived one; the old file is never opened; the new file with only old turns is outside.
    assert.match(r.stdout, /Sessions read: 4 \(4 Claude Code, 0 Codex\) from 5 log files\. Skipped: 1 outside window\./);
    assert.match(r.stdout, /Corrections: 1 /); // the long-lived session's old correction is not counted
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

test("no sessions: says so, with what it looked at, and exits 0", async () => {
  const t = makeEnv();
  try {
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /No coding-agent sessions with a person in them were found .*0 log files looked at/);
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
      assert.match(r.stdout, /Sessions read: 4 \(4 Claude Code, 0 Codex\) from 6 log files\./);
      assert.match(r.stdout, /Skipped: [^.]*1 unreadable/);
      assert.match(r.stdout, /Skipped: [^.]*1 no timestamps/);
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
    assert.deepEqual([j.sessions, j.corrections, j.unreadable_lines, j.turns_without_a_timestamp], [1, 2, 0, 1]);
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
      assert.match(r.stdout, /No coding-agent sessions .*1 log folder could not be read, so sessions may be missing/);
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
    for (const args of [["audit"], ["audit", "--json"]]) {
      const r = await runCli(t, args);
      assert.equal(r.code, 0, r.stderr);
      noSecrets(r, args.join(" "), [...theirs, "/work/project"]);
    }
    assert.match((await runCli(t, ["audit"])).stdout, /Sessions read: 1 \(0 Claude Code, 1 Codex\) from 2 log files\. Skipped: 1 subagent\./);
    assert.deepEqual(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).sessions_by_tool, { claude: 0, codex: 1 });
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
      assert.match(r.stdout, /Already written down: "verify before relying on it" matches 2 lines in 2 of the 3 instruction files checked \([^)]*\)\. 1 more file could not be read\./);
    } finally { fs.chmodSync(path.join(repo, "CLAUDE.md"), 0o600); }
  } finally { t.cleanup(); }
});

test("`align audit --help` and the main help list the command", async () => {
  const t = makeEnv();
  try {
    assert.match((await runCli(t, ["audit", "--help"])).stdout, /align audit \[--last <n> \| --days <n>\] \[--show-text\] \[--json\]/);
    assert.match((await runCli(t, ["help"])).stdout, /align audit /);
  } finally { t.cleanup(); }
});

// ---- Units: the target, the instruction-file keywords, the fixed table, the JSON self-check ----

const rule = (label: string, known: boolean, statements: number, sessions = 3, laterBreaks = 0): DiscoveredRule => ({ label, known, statements, sessions, laterBreaks, breakSessions: [] });
const knownRule = (label: string, laterBreaks: number): Measures["rules"][number] => ({ rule: "no-unapproved-outbound", label, sessions: 3, laterBreaks, breakSessions: [] });
const target = (label: string): Target => ({ label, why: "restated", sessions: 3, statements: 3, laterBreaks: 0 });

test("the target is a restated code-labelled rule first, then a broken known rule; never the person's own sentence", () => {
  const picked = pickTarget([rule("a sentence in their words", false, 40), rule("verify before relying on it", true, 6)], [knownRule("don't send, post or push without a go", 2)]);
  assert.deepEqual(picked, { label: "verify before relying on it", why: "restated", sessions: 3, statements: 6, laterBreaks: 0 });
  assert.equal(pickTarget([rule("a sentence in their words", false, 40)], [knownRule("don't send, post or push without a go", 2)])?.why, "broken_external");
  assert.equal(pickTarget([rule("a sentence in their words", false, 40)], [knownRule("no em dashes or AI-sounding writing", 0)]), null);
});

test("every label that can be a target has instruction-file keywords, and they match a plain statement of the rule", () => {
  const labels = [...Object.values(RULE_LABELS), ...FAMILIES.map((f) => f.label)];
  assert.deepEqual([...STANDING_LABELS].sort(), [...labels].sort());
  const samples: Record<string, string> = {
    "verify before relying on it": "Verify at the source before asserting status.",
    "ask before acting": "Ask me first before you change the schema.",
    "keep AI attribution out of commits and PRs": "Do not add Co-Authored-By lines to commits.",
    "don't send, post or push without a go": "Don't push or merge without my go.",
    "no em dashes or AI-sounding writing": "No em dashes anywhere.",
    "work from the sources I gave you": "Only use the sources provided; don't invent figures.",
    "a plan means a plan, not an implementation": "Plan mode: do not implement until I approve.",
  };
  for (const label of labels) {
    assert.equal(standingMentions(target(label), `# Rules\n${samples[label]}\nKeep changes small.\n`), 1, label);
    assert.equal(standingMentions(target(label), "Keep changes small.\n\nUse tabs.\n"), 0, label);
  }
  assert.equal(standingMentions(target("a label with no pattern"), "\n\nanything\n"), 0);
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

test("the change to try comes from a fixed table", () => {
  const restated: Target = { label: "verify before relying on it", why: "restated", sessions: 5, statements: 14, laterBreaks: 0 };
  assert.match(changeToTry(restated, { files: 9, mentions: 42, checked: 11, unreadable: 0, foldersSkipped: 0 }), /already matches 42 lines in 9 of your instruction files, and you still restated it 14 times\. Another line will not hold/);
  assert.match(changeToTry(restated, { files: 0, mentions: 0, checked: 4, unreadable: 0, foldersSkipped: 0 }), /was not found in the 4 instruction files checked\. If it is not written down anywhere, write it once/);
  assert.match(changeToTry(restated, { files: 0, mentions: 0, checked: 4, unreadable: 1, foldersSkipped: 0 }), /checked\. Some instruction files could not be checked, so look there first\./);
  assert.match(changeToTry(restated, { files: 0, mentions: 0, checked: 2, unreadable: 0, foldersSkipped: 2 }), /Some instruction files could not be checked/);
  assert.match(changeToTry({ ...restated, why: "broken_external", statements: null, laterBreaks: 1 }, { files: 0, mentions: 0, checked: 0, unreadable: 0, foldersSkipped: 0 }), /broken at least 1 time after you stated it, and it covers actions that leave your machine/);
  assert.match(changeToTry({ ...restated, why: "broken", statements: null, laterBreaks: 3 }, { files: 0, mentions: 0, checked: 0, unreadable: 0, foldersSkipped: 0 }), /broken at least 3 times after you stated it\. Make it a check/);
  assert.match(changeToTry(null, { files: 0, mentions: 0, checked: 0, unreadable: 0, foldersSkipped: 0 }), /No rule stands out/);
});

test("the JSON self-check finds the person's text, says where and not what, and ignores the code's own strings", () => {
  const theirs = { discoveredLabels: ["Never touch the billing module without asking..."], turnTexts: ["Please keep the invoice exporter exactly as it is. Thanks"] };
  const allowed = (s: string) => s === "verify before relying on it" || s === "ok";
  assert.deepEqual(freeTextFindings(JSON.stringify({ a: "ok", n: 3 }), allowed, theirs), []);
  const leak = freeTextFindings(JSON.stringify({ a: "ok", note: "please keep the invoice exporter exactly as it is" }), allowed, theirs);
  assert.deepEqual(leak, ["note holds text that is not a code label", "text from the person's prompts is present"]);
  const rule = freeTextFindings(JSON.stringify({ rules: ["never touch the billing module without asking"] }), () => true, theirs);
  assert.deepEqual(rule, ["a rule in the person's own words is present"]);
  for (const f of [...leak, ...rule]) for (const word of ["invoice", "billing"]) assert.equal(f.includes(word), false);
  // A person who typed the code's own label is not a leak once the code's strings are set aside.
  const typedLabel = { discoveredLabels: [], turnTexts: ["Verify before relying on it."] };
  assert.equal(freeTextFindings(JSON.stringify({ rule: "verify before relying on it" }), allowed, typedLabel).length, 1);
  assert.deepEqual(freeTextFindings(JSON.stringify({ rule: "verify before relying on it" }), allowed, typedLabel, ["verify before relying on it"]), []);
});

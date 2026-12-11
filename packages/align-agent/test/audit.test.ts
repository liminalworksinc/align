// `align audit` end to end: counts and code-written labels by default, the person's own words only with --show-text,
// never in --json; nothing written; no network or child process; usage errors exit 2.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { DiscoveredRule } from "../src/audit/discover.ts";
import type { Measures } from "../src/audit/measures.ts";
import { changeToTry, pickTarget } from "../src/audit/target.ts";
import { makeEnv, runCli, type TestEnv } from "./helpers.ts";

const PKG = path.resolve(import.meta.dirname, "..");
const OWN_WORDS = "Never touch the billing module without asking Priya first.";
const FOLDER = "quiet-harbor";

/** Three Claude Code sessions in one repo: a habit rule stated in each, one rule in the person's own words stated in
 *  each, and one correction on the habit rule in the last. The repo's CLAUDE.md already states the habit rule. */
function seed(t: TestEnv, sessions = 3): string {
  const repo = path.join(t.root, FOLDER);
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "CLAUDE.md"), "Always verify before claiming a result.\nKeep changes small.\n");
  fs.writeFileSync(path.join(t.claudeDir, "CLAUDE.md"), "Verify at the source before asserting status.\n");
  const proj = path.join(t.claudeDir, "projects", "-work-quiet-harbor");
  fs.mkdirSync(proj, { recursive: true });
  const t0 = Date.now() - 3 * 3_600_000;
  const user = (at: number, text: string) => JSON.stringify({ type: "user", promptId: "p", userType: "external", timestamp: new Date(at).toISOString(), cwd: repo, message: { role: "user", content: text } });
  for (let i = 0; i < sessions; i++) {
    const base = t0 + i * 600_000;
    const lines = [
      user(base, "start work on the parser"),
      user(base + 60_000, "Verify that the tests pass before you say done."),
      user(base + 120_000, OWN_WORDS),
    ];
    if (i === sessions - 1) lines.push(user(base + 180_000, "no, did you verify that? its unverified"));
    fs.writeFileSync(path.join(proj, `s${i}.jsonl`), lines.join("\n") + "\n");
  }
  return repo;
}

const tree = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();

test("default output: counts and code-written labels, with one change to try; none of the person's words", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Nothing was sent and nothing was written/);
    assert.match(r.stdout, /Sessions read: 3 \(3 Claude Code, 0 Codex\)/);
    assert.match(r.stdout, /"verify before relying on it": stated 3 times across 3 sessions; corrected on it at least 1 time afterwards/);
    assert.match(r.stdout, /1 more instruction in your own words/);
    assert.match(r.stdout, /appears on 2 lines in 2 of your instruction files/);
    assert.match(r.stdout, /One change to try: "verify before relying on it" is already written on 2 lines in 2 of your instruction files, and you still restated it 3 times/);
    for (const secret of ["billing", "Priya", FOLDER]) assert.equal(r.stdout.includes(secret), false, `default output shows "${secret}"`);
  } finally { t.cleanup(); }
});

test("--show-text adds the person's own instruction and folder names", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit", "--show-text"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /In your words, "Never touch the billing module without asking Priya first\.": 3 times across 3 sessions/);
    assert.ok(r.stdout.includes(FOLDER));
  } finally { t.cleanup(); }
});

test("--json: the same counts, numbered projects, and never the person's words", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const r = await runCli(t, ["audit", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.format, "align-audit/1");
    assert.deepEqual(j.window, { last: 10 });
    assert.equal(j.sessions, 3);
    assert.equal(j.other_restated_rules, 1);
    assert.deepEqual(j.rules_restated, [{ rule: "verify before relying on it", sessions: 3, statements: 3, later_breaks_at_least: 1 }]);
    assert.equal(j.target.instruction_lines_stating_it, 2);
    assert.equal(j.corrections_per_session_by_project[0].project, "project 1");
    for (const secret of ["billing", "Priya", FOLDER]) assert.equal(r.stdout.includes(secret), false, `JSON shows "${secret}"`);
  } finally { t.cleanup(); }
});

test("nothing is written anywhere, and no Align home is created", async () => {
  const t = makeEnv();
  try {
    seed(t);
    const before = tree(t.root);
    for (const args of [["audit"], ["audit", "--json"], ["audit", "--days", "7", "--show-text"]]) assert.equal((await runCli(t, args)).code, 0);
    assert.deepEqual(tree(t.root), before);
    assert.equal(fs.existsSync(t.home), false);
  } finally { t.cleanup(); }
});

test("no network and no child process: the command runs with both blocked", () => {
  const t = makeEnv();
  try {
    seed(t);
    const script = `const m = await import(${JSON.stringify(path.join(PKG, "dist", "audit", "cli.js"))}); process.exit(await m.auditCommand(["--last", "5"], process.env));`;
    const r = spawnSync(process.execPath, ["--import", path.join(PKG, "test", "fixtures", "block-net.mjs"), "--input-type=module", "-e", script], { env: t.env, encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Sessions read: 3/);
  } finally { t.cleanup(); }
});

test("--last keeps the most recent sessions; --days is the other window; both together is a usage error", async () => {
  const t = makeEnv();
  try {
    seed(t, 5);
    assert.match((await runCli(t, ["audit", "--last", "4"])).stdout, /your 4 most recent sessions\n[\s\S]*Sessions read: 4 /);
    assert.match((await runCli(t, ["audit", "--days", "2"])).stdout, /the last 2 days\n[\s\S]*Sessions read: 5 /);
    for (const args of [["audit", "--last", "3", "--days", "2"], ["audit", "--last", "0"], ["audit", "--days", "x"], ["audit", "--nope"], ["audit", "extra"]]) {
      const r = await runCli(t, args);
      assert.equal(r.code, 2, args.join(" "));
      assert.match(r.stderr, /usage: align audit/);
      assert.equal(r.stdout, "");
    }
  } finally { t.cleanup(); }
});

test("no sessions: says so and exits 0", async () => {
  const t = makeEnv();
  try {
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /No coding-agent sessions with a person in them were found/);
    assert.deepEqual(JSON.parse((await runCli(t, ["audit", "--json"])).stdout), { format: "align-audit/1", window: { last: 10 }, sessions: 0 });
  } finally { t.cleanup(); }
});

test("`align audit --help` and the main help list the command", async () => {
  const t = makeEnv();
  try {
    assert.match((await runCli(t, ["audit", "--help"])).stdout, /align audit \[--last <n> \| --days <n>\] \[--show-text\] \[--json\]/);
    assert.match((await runCli(t, ["help"])).stdout, /align audit /);
  } finally { t.cleanup(); }
});

const rule = (label: string, known: boolean, statements: number, sessions = 3, laterBreaks = 0): DiscoveredRule => ({ label, known, statements, sessions, laterBreaks, breakSessions: [] });
const knownRule = (label: string, laterBreaks: number): Measures["rules"][number] => ({ rule: "no-unapproved-outbound", label, sessions: 3, laterBreaks, breakSessions: [] });

test("the target is a restated code-labelled rule first, then a broken known rule; never the person's own sentence", () => {
  const picked = pickTarget([rule("a sentence in their words", false, 40), rule("verify before relying on it", true, 6)], [knownRule("don't send, post or push without a go", 2)]);
  assert.deepEqual(picked, { label: "verify before relying on it", why: "restated", sessions: 3, statements: 6, laterBreaks: 0 });
  assert.equal(pickTarget([rule("a sentence in their words", false, 40)], [knownRule("don't send, post or push without a go", 2)])?.why, "broken_external");
  assert.equal(pickTarget([rule("a sentence in their words", false, 40)], [knownRule("no em dashes or AI-sounding writing", 0)]), null);
});

test("the change to try comes from a fixed table", () => {
  const restated = { label: "verify before relying on it", why: "restated" as const, sessions: 5, statements: 14, laterBreaks: 0 };
  assert.match(changeToTry(restated, { files: 9, mentions: 42 }), /already written on 42 lines in 9 of your instruction files, and you still restated it 14 times\. Another line will not hold/);
  assert.match(changeToTry(restated, { files: 0, mentions: 0 }), /is not in your instruction files\. Write it once/);
  assert.match(changeToTry({ ...restated, why: "broken_external", statements: null, laterBreaks: 1 }, { files: 0, mentions: 0 }), /broken at least 1 time after you stated it, and it covers actions that leave your machine/);
  assert.match(changeToTry({ ...restated, why: "broken", statements: null, laterBreaks: 3 }, { files: 0, mentions: 0 }), /broken at least 3 times after you stated it\. Make it a check/);
  assert.match(changeToTry(null, { files: 0, mentions: 0 }), /No rule stands out/);
});

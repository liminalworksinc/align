// `align audit --since`: equal periods before and after a change, counted the same way; "less" or "more" only when
// chance is an unlikely explanation; a missing earlier period is never read as a low count; nothing written, nothing
// of the person's words printed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CAUTION_SENTENCES, CHANCE, CORRECTIONS_UNTESTED, NOT_A_CAUSE, RESULT_SENTENCES, chanceOfGap, compare, countRules, fullDaysSince, inPeriod, parseDay, periodsAround } from "../src/audit/compare.ts";
import type { Session, SessionTurn } from "../src/audit/read.ts";
import { STANDING_LABELS } from "../src/audit/target.ts";
import { makeEnv, runCli, type TestEnv } from "./helpers.ts";

const PKG = path.resolve(import.meta.dirname, "..");
const VERIFY = "verify before relying on it";
const STATES = "Verify that the tests pass before you say done.";
const PLAIN = "start work on the parser";
const FOLDER = "quiet-harbor";

/** A fixed-offset time zone where it is about noon now, for this file and the CLI it starts. "Today" is read again at
 *  each step of a test, here and in the CLI, so a run that crossed midnight saw two different days (it failed on both
 *  systems in CI at 00:00 UTC). In this zone midnight is about 12 hours away. */
const ZONE = (() => { const east = 12 - new Date().getUTCHours(); return `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`; })();
process.env.TZ = ZONE;
const midday = () => makeEnv({ TZ: ZONE });

/** Local noon, `n` days from today: clear of midnight in any time zone. */
const noon = (n: number) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12).getTime(); };
const ymd = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

const turn = (at: number, text: string): SessionTurn => ({ at, text, detectText: text, first: false, afterAgent: true, long: false, ts: new Date(at).toISOString() }) as unknown as SessionTurn;
let ids = 0;
const session = (...turns: SessionTurn[]): Session => ({ id: `s${ids++}`, tool: "claude", project: "p", cwd: null, turns, activity: turns.map((t) => t.at) });
/** `n` sessions at `at`, the first `stating` of which state the rule. */
const many = (n: number, stating: number, at: number) => Array.from({ length: n }, (_, i) => session(turn(at + i * 60_000, i < stating ? STATES : PLAIN)));

const CHANGE = new Date(2026, 5, 15);
const P = periodsAround(CHANGE, 10);
const on = (d: number) => new Date(2026, 5, d, 12).getTime();
/** A session last used the day before the earlier period, so the logs cover it. It is in neither period. */
const covering = () => session(turn(on(4), PLAIN));

test("this file runs hours away from midnight, and its CLI runs see the same day", () => {
  const hour = new Date().getHours();
  assert.ok(hour >= 11 && hour <= 13, `local hour ${hour} in ${ZONE}`);
  const t = midday();
  try {
    const child = spawnSync(process.execPath, ["-p", "new Date().getTimezoneOffset()"], { env: t.env, encoding: "utf8" });
    assert.equal(Number(child.stdout), new Date().getTimezoneOffset());
  } finally { t.cleanup(); }
});

test("dates: only real calendar dates; whole finished days; the day of the change is in neither period", () => {
  assert.equal(parseDay("2026-06-15")?.getTime(), CHANGE.getTime());
  for (const bad of ["2026-02-30", "2026-13-01", "15-06-2026", "2026-6-5", "yesterday", "", "2026-06-15T10:00"]) assert.equal(parseDay(bad), null, bad);
  assert.equal(fullDaysSince(CHANGE, on(15)), -1);
  assert.equal(fullDaysSince(CHANGE, on(16)), 0);
  assert.equal(fullDaysSince(CHANGE, on(17)), 1);
  process.env.TZ = "America/New_York";
  try {
    assert.equal(fullDaysSince(new Date(2026, 2, 1), new Date(2026, 3, 1, 12).getTime()), 30, "a clock change in between does not lose a day");
  } finally { process.env.TZ = ZONE; }
  assert.equal(P.before.to, CHANGE.getTime());
  assert.equal(P.after.from, new Date(2026, 5, 16).getTime());
  assert.equal(P.before.from, new Date(2026, 5, 5).getTime());
  assert.equal(P.after.to, new Date(2026, 5, 26).getTime());
  const s = [session(turn(on(15), STATES))];
  assert.deepEqual([inPeriod(s, P.before).length, inPeriod(s, P.after).length], [0, 0]);
});

test("a session that runs across the change is in both periods, each with its own turns", () => {
  const s = [session(turn(on(10), STATES), turn(on(15), STATES), turn(on(20), PLAIN))];
  const [b, a] = [inPeriod(s, P.before), inPeriod(s, P.after)];
  assert.deepEqual([b[0].turns.length, a[0].turns.length], [1, 1]);
  assert.deepEqual([countRules(b).get(VERIFY), countRules(a).get(VERIFY)], [{ statements: 1, sessions: 1 }, { statements: 0, sessions: 0 }]);
});

test("an instruction said twice in the later period counts as twice, not as never", () => {
  const c = compare([covering(), ...many(12, 11, on(8)), ...many(12, 2, on(20))], P, null);
  assert.deepEqual([c.rule, c.chosenBy, c.result], [VERIFY, "most_repeated_before", "less"]);
  assert.deepEqual([c.before.sessionsStating, c.before.sessions, c.after.sessionsStating, c.after.sessions, c.after.statements], [11, 12, 2, 12, 2]);
});

test("one long session cannot carry the result: the total falls far and it is still too close to call", () => {
  const chatty = session(...Array.from({ length: 20 }, (_, i) => turn(on(9) + i * 60_000, STATES)));
  const c = compare([covering(), chatty, ...many(19, 7, on(8)), ...many(20, 5, on(20))], P, VERIFY);
  assert.deepEqual([c.before.statements, c.before.sessionsStating, c.before.sessions, c.after.statements, c.after.sessions], [27, 8, 20, 5, 20]);
  assert.equal(c.result, "too_close_to_call");
});

test("results: more, too close to call, too few sessions, nothing to compare", () => {
  assert.equal(compare([covering(), ...many(12, 1, on(8)), ...many(12, 11, on(20))], P, VERIFY).result, "more");
  assert.equal(compare([covering(), ...many(9, 5, on(8)), ...many(10, 3, on(20))], P, null).result, "too_close_to_call");
  assert.equal(compare([covering(), ...many(12, 12, on(8)), ...many(4, 0, on(20))], P, null).result, "too_few_sessions");
  assert.equal(compare([covering(), ...many(12, 2, on(8)), ...many(12, 12, on(20))], P, null).result, "nothing_to_compare", "an instruction only the later period repeats is not picked");
});

test("logs that start after the earlier period begins give no result, however clear the counts look", () => {
  const sessions = [...many(12, 0, on(12)), ...many(12, 12, on(20))];
  assert.equal(compare(sessions, P, VERIFY).result, "logs_start_too_late");
  assert.equal(compare([covering(), ...sessions], P, VERIFY).result, "more");
});

test("one old session resumed later does not stand in for the deleted ones around it; a tool with no old log of its own is left out", () => {
  const resumed = session(turn(on(5), PLAIN), turn(on(20), PLAIN));
  const rest = [...many(12, 12, on(8)), ...many(12, 0, on(20))];
  assert.equal(compare([resumed, ...rest], P, VERIFY).result, "logs_start_too_late");
  assert.equal(compare([covering(), resumed, ...rest], P, VERIFY).result, "less");
  const codex = { ...session(turn(on(9), STATES)), tool: "codex" as const };
  const without = compare([covering(), codex, ...rest], P, VERIFY);
  assert.deepEqual([without.result, without.leftOut, without.before.sessions], ["less", [{ tool: "codex", before: 1, after: 0 }], 12], "the Claude Code log says nothing about Codex's, so Codex is left out");
  const withIt = compare([covering(), codex, { ...covering(), tool: "codex" }, ...rest], P, VERIFY);
  assert.deepEqual([withIt.before.sessions, withIt.leftOut], [13, []]);
  assert.equal(compare([codex, ...many(12, 12, on(8)).map((s) => ({ ...s, tool: "codex" as const }))], P, VERIFY).result, "logs_start_too_late");
});

test("no sessions on one side is too few, and none on either is said as that", () => {
  assert.equal(compare([covering(), ...many(12, 12, on(8))], P, VERIFY).result, "too_few_sessions");
  assert.deepEqual([compare([], P, VERIFY).result, compare([], P, VERIFY).cautions], ["no_logs", []]);
});

test("cautions: a drop for a named instruction, other projects, other tools, other lengths, a session across the change, uneven weeks, unreadable logs", () => {
  const before = many(12, 12, on(8));
  const after = many(12, 0, on(20));
  const cautions = (ss: Session[], p = P, unreadable = false) => compare([covering(), ...ss], p, VERIFY, unreadable).cautions;
  assert.deepEqual(cautions([...before, ...after]), ["picked_when_high", "uneven_weeks"]);
  assert.deepEqual(cautions([...before, ...after], periodsAround(CHANGE, 7)), ["picked_when_high"], "a longer reach back covers it too");
  assert.deepEqual(cautions([...many(12, 0, on(8)), ...many(12, 12, on(20))]), ["uneven_weeks"], "a rise needs no such warning");
  assert.ok(cautions([...before, ...after.map((s) => ({ ...s, cwd: "/elsewhere" }))]).includes("different_projects"));
  const codex = after.map((s) => ({ ...s, tool: "codex" as const }));
  assert.ok(cautions([...before, ...codex, { ...covering(), tool: "codex" }]).includes("different_tools"));
  const long = before.map((s) => session(...s.turns, ...Array.from({ length: 11 }, (_, i) => turn(on(8) + (i + 100) * 60_000, PLAIN))));
  const c = compare([covering(), ...long, ...after], P, VERIFY);
  assert.deepEqual([c.result, c.cautions.includes("different_length"), c.before.turns, c.after.turns], ["less", true, 144, 12]);
  assert.ok(cautions([...before, ...after, session(turn(on(12), PLAIN), turn(on(18), PLAIN))]).includes("counted_twice"));
  assert.ok(cautions([...before, ...after], P, true).includes("unreadable_logs"));
  assert.deepEqual(compare([covering(), ...before], P, VERIFY, true).cautions, ["unreadable_logs"], "said also without a result");
  const moved = (k: number) => cautions([...before, ...after.map((s, i) => (i < k ? { ...s, cwd: "/elsewhere" } : s))]).includes("different_projects");
  assert.deepEqual([moved(2), moved(3), moved(5)], [false, true, true], "a quarter of the sessions elsewhere is said");
});

test("a smaller share never claims the gap is beyond chance without saying how the instruction was chosen", () => {
  assert.doesNotMatch(RESULT_SENTENCES.less, /bigger than chance/);
  assert.match(RESULT_SENTENCES.less, /chosen in advance.*picked because it was coming up a lot/);
});

test("a log last used on the earlier period's first day does not cover it, and an unused tool's old log does not either", () => {
  const rest = [...many(12, 12, on(8)), ...many(12, 0, on(20))];
  assert.equal(compare([session(turn(on(5), PLAIN)), ...rest], P, VERIFY).result, "logs_start_too_late");
  const c = compare([{ ...covering(), tool: "codex" }, ...rest], P, VERIFY);
  assert.deepEqual([c.result, c.leftOut], ["logs_start_too_late", []]);
});

test("the chance calculation matches known values and is symmetric", () => {
  // Fisher's tea-tasting table, and a 10-against-10 split worked by hand: 2 / C(20,10).
  assert.ok(Math.abs(chanceOfGap(3, 4, 1, 4) - 0.485714) < 1e-5);
  assert.ok(Math.abs(chanceOfGap(10, 10, 0, 10) - 2 / 184756) < 1e-10);
  assert.ok(Math.abs(chanceOfGap(2, 9, 7, 11) - chanceOfGap(7, 11, 2, 9)) < 1e-12);
  assert.equal(chanceOfGap(0, 8, 0, 8), 1);
  assert.equal(chanceOfGap(8, 8, 8, 8), 1);
  // With no real difference, "less" or "more" comes up no more often than the stated chance.
  let said = 0;
  const pick = (n: number, k: number) => { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i; return r; };
  for (let a = 0; a <= 12; a++) for (let b = 0; b <= 12; b++) if (chanceOfGap(a, 12, b, 12) < CHANCE) said += (pick(12, a) * pick(12, b)) / 2 ** 24;
  assert.ok(said > 0 && said <= CHANCE, `said a difference ${said} of the time`);
});

// ---- The command ----

const userLine = (repo: string, at: number, text: string) => JSON.stringify({ type: "user", promptId: "p", userType: "external", timestamp: new Date(at).toISOString(), cwd: repo, message: { role: "user", content: text } });
const agentLine = (at: number) => JSON.stringify({ type: "assistant", timestamp: new Date(at + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "done" }] } });

/** Twelve sessions ten days ago that state the rule, twelve two days ago that do not, and one the day before both periods. */
function seed(t: TestEnv): void {
  const proj = path.join(t.claudeDir, "projects", `-work-${FOLDER}`);
  fs.mkdirSync(proj, { recursive: true });
  const repo = path.join(t.root, FOLDER);
  const write = (name: string, at: number, text: string) => fs.writeFileSync(path.join(proj, `${name}.jsonl`), [userLine(repo, at, "Ask Priya about the billing module today please."), agentLine(at), userLine(repo, at + 60_000, text), agentLine(at + 60_000)].join("\n") + "\n");
  write("first", noon(-12), PLAIN);
  for (let i = 0; i < 12; i++) { write(`b${i}`, noon(-9) + i * 120_000, STATES); write(`a${i}`, noon(-2) + i * 120_000, PLAIN); }
}
const SINCE = () => ymd(noon(-6));
const snapshot = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
  const p = path.join(e.parentPath, e.name);
  return e.isFile() ? `${p} ${createHash("sha256").update(fs.readFileSync(p)).digest("hex")}` : `${p}/`;
}).sort();

test("--since prints both periods, the result and its limits; writes nothing and shows none of the person's words", async () => {
  const t = midday();
  try {
    seed(t);
    const before = snapshot(t.root);
    const r = await runCli(t, ["audit", "--since", SINCE()]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(`Align audit: before and after ${SINCE()}`));
    assert.ok(r.stdout.includes(`Instruction: "${VERIFY}" (your most repeated one in the earlier period)`));
    assert.ok(r.stdout.includes(`Before, ${ymd(noon(-11))} to ${ymd(noon(-7))}: you said it in 12 of 12 sessions, 12 times in all; 24 turns of yours.`), r.stdout);
    assert.ok(r.stdout.includes(`After, ${ymd(noon(-5))} to ${ymd(noon(-1))}: you said it in 0 of 12 sessions, 0 times in all; 24 turns of yours.`), r.stdout);
    assert.ok(r.stdout.includes("Each period is 5 days."));
    assert.ok(r.stdout.includes(`Result: ${RESULT_SENTENCES.less}`));
    assert.match(r.stdout, /compares the share of sessions, not the totals/);
    assert.match(r.stdout, /Some drop is expected even if nothing changed/);
    assert.match(r.stdout, /does not show that your change caused a difference/);
    for (const s of ["Priya", "billing", FOLDER]) assert.equal((r.stdout + r.stderr).includes(s), false, s);
    assert.deepEqual(snapshot(t.root), before);
    const named = await runCli(t, ["audit", "--since", SINCE(), "--rule", VERIFY]);
    assert.equal(named.code, 0, named.stderr);
    assert.ok(named.stdout.includes(CAUTION_SENTENCES.picked_when_high), "a named instruction is usually one that was coming up a lot");
    assert.ok(named.stdout.includes(CORRECTIONS_UNTESTED));
  } finally { t.cleanup(); }
});

test("--since --json: counts, dates and fixed words only", async () => {
  const t = midday();
  try {
    seed(t);
    const r = await runCli(t, ["audit", "--since", SINCE(), "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.format, "align-audit-compare/1");
    assert.deepEqual([j.rule, j.chosen_by, j.result, j.days_in_each_period, j.change_date], [VERIFY, "most_repeated_before", "less", 5, SINCE()]);
    const text = (await runCli(t, ["audit", "--since", SINCE()])).stdout;
    assert.ok(j.cautions.includes(CAUTION_SENTENCES.picked_when_high) && j.cautions.includes(NOT_A_CAUSE) && j.cautions.includes(CORRECTIONS_UNTESTED));
    for (const s of j.cautions) assert.ok(text.includes(s), s);
    assert.equal(text.split("\n").filter((l) => l.startsWith("- ")).length, j.cautions.length, "both forms say the same");
    assert.deepEqual([j.before.sessions_stating_it, j.before.sessions, j.after.sessions_stating_it, j.after.sessions], [12, 12, 0, 12]);
    assert.equal(/Priya|billing|quiet-harbor/.test(r.stdout), false);
  } finally { t.cleanup(); }
});

test("--since says so when the logs do not reach back, and when there are no logs at all", async () => {
  const t = midday();
  try {
    const none = await runCli(t, ["audit", "--since", SINCE()]);
    assert.equal(none.code, 0, none.stderr);
    assert.ok(none.stdout.includes(`Result: ${RESULT_SENTENCES.no_logs}`), none.stdout);
    seed(t);
    const far = await runCli(t, ["audit", "--since", ymd(noon(-8))]);
    assert.ok(far.stdout.includes(`Result: ${RESULT_SENTENCES.logs_start_too_late}`), far.stdout);
    const short = await runCli(t, ["audit", "--since", ymd(noon(-8)), "--days", "3"]);
    assert.equal(short.code, 0, short.stderr);
    assert.equal(short.stdout.includes(RESULT_SENTENCES.logs_start_too_late), false, "a shorter period the logs do cover");
  } finally { t.cleanup(); }
});

test("--since usage errors exit 2 and print no result", async () => {
  const t = midday();
  try {
    const ok = SINCE();
    for (const args of [["--since", "soon"], ["--since", "2026-02-30"], ["--since", ymd(noon(0))], ["--since", ymd(noon(-1))], ["--since", ymd(noon(3))], ["--since", ok, "--last", "5"], ["--since", ok, "--show-text"], ["--since", ok, "--days", "6"], ["--since", ok, "--days", "0"], ["--since", ok, "--rule", "be nice"], ["--rule", VERIFY]]) {
      const r = await runCli(t, ["audit", ...args]);
      assert.equal(r.code, 2, args.join(" "));
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /usage: align audit/);
    }
    for (const label of STANDING_LABELS) assert.equal((await runCli(t, ["audit", "--since", ok, "--rule", label])).code, 0, label);
  } finally { t.cleanup(); }
});

test("--since runs with network and child-process modules blocked", () => {
  const t = midday();
  try {
    seed(t);
    const script = `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(s, c, n) { if (/^(node:)?(net|http|https|http2|tls|dgram|dns|child_process|worker_threads)(\\/|$)/.test(s)) throw new Error("blocked " + s); return n(s, c); } });
      globalThis.fetch = () => { throw new Error("blocked fetch"); };
      const m = await import(${JSON.stringify(path.join(PKG, "dist", "audit", "cli.js"))});
      process.exit(await m.auditCommand(["--since", ${JSON.stringify(SINCE())}], process.env));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: t.env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(RESULT_SENTENCES.less));
  } finally { t.cleanup(); }
});

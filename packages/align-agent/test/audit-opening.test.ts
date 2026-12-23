// The block that opens `align audit`: the money and the turns are from the same days, the money equals
// `align audit --spend` for those days, it names no folder and no person and quotes nothing the person typed, the thing
// to try follows from the person's own numbers, and every command it prints runs. Every log here is synthetic.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { DiscoveredRule } from "../src/audit/discover.ts";
import { adviceSentences, openingLines, tryFirst, type Facts } from "../src/audit/opening.ts";
import { pickTarget, type Target } from "../src/audit/target.ts";
import type { Spend } from "../src/audit/usage.ts";
import { PKG, claudeAssistant, claudeUser, codexMeta, codexTur, codexTurnContext, makeEnv, runCli, tok, usage, writeLines, type TestEnv } from "./helpers.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const FOLDER = "quiet-harbor";
const OPUS = "claude-opus-5-6";
const ASTRA = "gpt-6.3-astra";

/** One Claude Code log: what the person typed and what the agent used, in turn. */
function claudeLog(t: TestEnv, id: string, lines: unknown[]): void {
  writeLines(path.join(t.claudeDir, "projects", `-work-${FOLDER}`, `${id}.jsonl`), lines);
}
const typed = (id: string, at: number, text: string) => claudeUser(id, `p-${at}`, iso(at), { cwd: `/work/${FOLDER}`, message: { role: "user", content: text } });
const answered = (id: string, at: number, req: string, input: number) => claudeAssistant(id, req, iso(at), usage(input, 0), { model: OPUS });
const codexUser = (at: number, text: string) => ({ timestamp: iso(at), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const codexLog = (t: TestEnv, id: string) => path.join(t.codexHome, "sessions", "2026", "12", "01", `rollout-${id}.jsonl`);

/** Six sessions with a request in the last 30 days, four of them typed in, and one session from before. */
function seedUsage(t: TestEnv): void {
  const now = Date.now();
  const at = now - 5 * HOUR;
  const first = answered("typed-1", at + 1000, "req-1", 250_000); // $1.00
  claudeLog(t, "typed-1", [typed("typed-1", at, "Ask before you change the schema."), { ...first, message: { ...first.message, stop_reason: null } }, first]);
  // Its subagent sent more than 500,000 tokens: $2.40.
  writeLines(path.join(t.claudeDir, "projects", `-work-${FOLDER}`, "typed-1", "subagents", "agent-1.jsonl"), [claudeAssistant("typed-1", "req-2", iso(at + 2000), usage(600_000, 0), { model: OPUS, sidechain: true })]);
  // A resumed session copies the first one's request into its own log and makes one of its own: $0.50.
  claudeLog(t, "typed-2", [typed("typed-2", at, "Ask before you change the schema."), answered("typed-2", at + 1000, "req-1", 250_000), typed("typed-2", at + HOUR, "Ask before you touch the schema again."), answered("typed-2", at + HOUR + 1000, "req-3", 125_000)]);
  claudeLog(t, "robot", [{ ...typed("robot", at, "scripted"), entrypoint: "sdk-cli" }, answered("robot", at + 1000, "req-4", 25_000)]); // $0.10
  claudeLog(t, "before", [typed("before", now - 40 * DAY, "Ask before you change the schema."), answered("before", now - 40 * DAY + 1000, "req-5", 250_000)]);
  const meta = (id: string, extra: object = {}) => ({ ...codexMeta(id, id, { source: "cli", ...extra }), timestamp: iso(at) });
  writeLines(codexLog(t, "typed-3"), [meta("typed-3"), codexTurnContext("t1", ASTRA, iso(at)), codexUser(at + 500, "Ask before you change the schema."), codexTur("resp-1", "typed-3", "typed-3", "t1", tok(100_000, 0, 0), iso(at + 1000))]); // $0.80
  // Codex reviews its own work with a model that has no list price.
  writeLines(codexLog(t, "review"), [meta("review", { parent: "typed-3", threadSource: "guardian_review", source: { subagent: { other: "guardian" } } }), codexTurnContext("t2", "codex-auto-review", iso(at)), codexTur("resp-2", "review", "typed-3", "t2", tok(1000, 0, 0), iso(at + 1500))]);
  // A finished rollout that Codex has compressed: $0.20.
  const done = [meta("typed-4"), codexTurnContext("t3", ASTRA, iso(at)), codexUser(at + 500, "carry on"), codexTur("resp-3", "typed-4", "typed-4", "t3", tok(25_000, 0, 0), iso(at + 1000))];
  fs.writeFileSync(`${codexLog(t, "typed-4")}.zst`, zstdCompressSync(Buffer.from(done.map((l) => JSON.stringify(l)).join("\n"))));
}

test("the report opens with what the agents used and what the person typed over the same days, and the total is the one --spend gives", async () => {
  const t = makeEnv();
  try {
    seedUsage(t);
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    const [block] = r.stdout.split("\nThe lines above name no folder and no person and quote nothing you wrote, so you can paste them.\n");
    const lines = block.split("\n");
    assert.match(lines[0], /^Align audit, last 30 days \([A-Z][a-z]{2} \d{1,2}(?:, \d{4})? to [A-Z][a-z]{2} \d{1,2}, \d{4}\)$/);
    assert.deepEqual(lines.slice(1, 13), [
      "Read on this computer only. Nothing was sent and nothing was written.",
      "",
      "Your agents used $5.00 at list price in 5 sessions: Claude Code $4.00, Codex $1.00.",
      "  You typed in 4 of those sessions. They hold 98% of the spend.",
      "  $2.40 (48%) went to 1 request that sent more than 500,000 tokens of context.",
      "  1 request (codex-auto-review) has no list price and is not in the total.",
      "You gave one instruction 4 times, in 3 sessions: ask before acting.",
      "  No instruction file was found to check.",
      "No correction was found in your 5 turns in 4 sessions.",
      "",
      "Try first: start a new session, or compact, before the context passes 500,000 tokens.",
      "Check it: a week from now, run align audit --days 7 and compare that share.",
    ]);
    for (const s of [FOLDER, "schema", t.root]) assert.equal(r.stdout.includes(s), false, `the default report shows "${s}"`);

    const j = JSON.parse((await runCli(t, ["audit", "--json"])).stdout);
    assert.deepEqual(j.spend, {
      usd: 5, usd_by_tool: { claude: 4, codex: 1 }, usd_in_sessions_you_typed_in: 4.9, sessions: 5, sessions_you_typed_in: 4,
      requests: 7, requests_without_a_list_price: 1, large_context: { over_tokens: 500_000, requests: 1, usd: 2.4 },
    });
    assert.deepEqual([j.change_to_try, j.check_it], [lines[11].slice("Try first: ".length), lines[12].slice("Check it: ".length)]);
    // The same days, in the report by folder and model.
    const s = JSON.parse((await runCli(t, ["audit", "--spend", "--cold", "--window", "30d", "--json"])).stdout);
    assert.deepEqual([s.totals.priced_usd, s.totals.sessions, s.totals.unpriced_requests], [j.spend.usd, j.spend.sessions, j.spend.requests_without_a_list_price]);
  } finally { t.cleanup(); }
});

test("--last covers the money of the sessions it keeps, their subagents included, and no others", async () => {
  const t = makeEnv();
  try {
    seedUsage(t);
    // Four sessions are from about the same hour; the one from 40 days ago is the fifth.
    const all = JSON.parse((await runCli(t, ["audit", "--last", "5", "--json"])).stdout);
    assert.deepEqual([all.sessions, all.spend.usd, all.spend.sessions], [5, 5.9, 5], "the automated run's $0.10 is left out, the old session's $1.00 is in");
    const one = await runCli(t, ["audit", "--last", "1"]);
    assert.match(one.stdout, /^Align audit, your most recent session \(/);
    assert.match(one.stdout, /\nYour agents used \$0\.50 at list price in 1 session, all in Claude Code\.\n/);
    assert.equal(one.stdout.includes("You typed in"), false);
  } finally { t.cleanup(); }
});

test("logs with no token counts: the block leaves the money out and shows no zero", async () => {
  const t = makeEnv();
  try {
    claudeLog(t, "s", [typed("s", Date.now() - HOUR, "start work on the parser"), { type: "assistant", sessionId: "s", timestamp: iso(Date.now() - HOUR + 1000), message: { role: "assistant", content: [{ type: "text", text: "done" }] } }]);
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.includes("$"), false);
    assert.equal(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).spend, null);
  } finally { t.cleanup(); }
});

test("sessions the person never typed in still show what they used", async () => {
  const t = makeEnv();
  try {
    const at = Date.now() - HOUR;
    claudeLog(t, "robot", [{ ...typed("robot", at, "scripted"), entrypoint: "sdk-cli" }, answered("robot", at + 1000, "req-1", 250_000)]);
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /\nYour agents used \$1\.00 at list price in 1 session, all in Claude Code\.\n {2}You typed in none of them\.\n/);
    assert.match(r.stdout, /\nTry first: see which folders and models it went to with align audit --spend --window 30d\n/);
    assert.equal(r.stdout.includes("It reads your turns"), false, "there are none");
  } finally { t.cleanup(); }
});

test("nothing found: it says how much it read and that it can miss some, and suggests a longer look only when the logs hold one", async () => {
  const t = makeEnv();
  try {
    const now = Date.now();
    for (let i = 0; i < 3; i++) claudeLog(t, `s${i}`, [typed(`s${i}`, now - HOUR + i * 1000, "start work on the parser"), typed(`s${i}`, now - HOUR + i * 1000 + 500, "thanks")]);
    const short = await runCli(t, ["audit"]);
    assert.match(short.stdout, /\nNo repeated instruction and no correction was found in your 6 turns in 3 sessions\. The audit looks for patterns and can miss some\.\n/);
    assert.equal(short.stdout.match(/can miss some/g)?.length, 1, "said once");
    assert.equal(/nothing to change|Try first|--days/.test(short.stdout), false);
    claudeLog(t, "old", [typed("old", now - 45 * DAY + HOUR, "start work on the lexer")]);
    for (const args of [["audit"], ["audit", "--days", "30"], ["audit", "--last", "2"]]) {
      assert.match((await runCli(t, args)).stdout, /\nThe logs hold \d older sessions? of yours too: align audit --days 45\n/, args.join(" "));
    }
    assert.equal((await runCli(t, ["audit", "--days", "45"])).stdout.includes("older session"), false, "no command that leads to the same report");
    assert.equal(JSON.parse((await runCli(t, ["audit", "--json"])).stdout).change_to_try, null);
  } finally { t.cleanup(); }
});

test("logs that start inside the window: the report says from when", async () => {
  const t = makeEnv();
  try {
    const start = Date.now() - 4 * DAY;
    claudeLog(t, "s", [typed("s", start, "start work on the parser")]);
    const from = new Date(start).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    assert.ok((await runCli(t, ["audit"])).stdout.includes(`\nThe oldest log here is from ${from}.\n`));
    assert.equal((await runCli(t, ["audit", "--days", "4"])).stdout.includes("The oldest log here"), false);
  } finally { t.cleanup(); }
});

test("the person's own price file counts here as it does in --spend", async () => {
  const t = makeEnv();
  try {
    const at = Date.now() - HOUR;
    claudeLog(t, "s", [typed("s", at, "start"), claudeAssistant("s", "req-1", iso(at + 1000), usage(1_000_000, 0), { model: "house-model" })]);
    assert.match((await runCli(t, ["audit"])).stdout, /\nYour agents made 1 request in 1 session\. None of them has a list price, so there is no total\.\n/);
    const home = path.join(t.root, "supervision");
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, "prices.json"), JSON.stringify({ "house-model": { provider: "anthropic", input: 3, output: 3, cache_read: 0.3, cache_write_5m: 3, cache_write_1h: 3 } }));
    assert.match((await runCli(t, ["audit"], { ALIGN_SUPERVISION_HOME: home })).stdout, /\nYour agents used \$3\.00 at list price in 1 session/);
    assert.match((await runCli(t, ["audit", "--spend", "--window", "30d"], { ALIGN_SUPERVISION_HOME: home })).stdout, /\nSpend: \$3\.00 priced across 1 session/);
  } finally { t.cleanup(); }
});

test("fast mode, US-only inference and a reply too long for the service's reader cost the same here and in --spend", async () => {
  const t = makeEnv();
  try {
    const at = Date.now() - HOUR;
    const row = (req: string, over: object, text = "ok") => { const r = answered("s", at + 1000, req, 250_000); return { ...r, message: { ...r.message, content: [{ type: "text", text }], usage: { ...r.message.usage, ...over } } }; };
    // $1.00 at list price; twice that; 1.1 times that.
    claudeLog(t, "s", [typed("s", at, "start"), row("req-1", {}, "x".repeat(700 * 1024)), row("req-2", { speed: "fast" }), row("req-3", { inference_geo: "us" })]);
    assert.match((await runCli(t, ["audit"])).stdout, /\nYour agents used \$4\.10 at list price in 1 session/);
    assert.match((await runCli(t, ["audit", "--spend"])).stdout, /\nSpend: \$4\.10 priced across 1 session\. Fees for web search are not included\.\n/);
  } finally { t.cleanup(); }
});

/** The made-up sessions of the README's sample: 24 in 30 days, with the same instruction in every other one. */
function madeUpSessions(t: TestEnv): void {
  const tasks = ["Add a CSV export to the orders page.", "The export times out on large orders.", "Move the export to a background job.", "Show the progress of a running export.", "Clean up the export settings page.", "Let people cancel an export."];
  const says = ["Run the tests before you say it's done.", "don't tell me it works until the tests pass", "always run the tests before you commit", "all tests must pass before you call it done"];
  const wrong = ["No, undo that. The export has to stream.", "That's wrong, the dates are in UTC.", "I meant the settings page, not the profile page."];
  fs.writeFileSync(path.join(t.claudeDir, "CLAUDE.md"), "# Notes\n\nUse tabs.\n");
  for (let i = 0; i < 24; i++) {
    const id = `made-up-${i}`, codex = i % 4 === 3, start = Date.now() - (29.5 - i * 1.25) * DAY, requests = 30 + ((i * 17) % 60);
    const turns = [tasks[i % 6], i % 2 ? "can you also update the help text?" : says[(i / 2) % 4], i % 5 === 1 ? wrong[(i - 1) / 5 % 3] : "looks good, thanks"];
    const lines: object[] = codex ? [{ ...codexMeta(id, id, { source: "cli" }), timestamp: iso(start) }, codexTurnContext("t", ASTRA, iso(start))] : [];
    for (let r = 0; r < requests; r++) {
      const at = start + r * 60_000, turn = turns[r / Math.ceil(requests / turns.length)];
      if (turn) lines.push(codex ? codexUser(at, turn) : typed(id, at, turn));
      // Each request reads the conversation so far from the cache and adds a little to it.
      const context = 60_000 + r * 3_000;
      if (codex) lines.push(codexTur(`r-${i}-${r}`, id, id, "t", tok(context, context - 3_000, 900), iso(at + 9_000)), { timestamp: iso(at + 9_500), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } });
      else lines.push(claudeAssistant(id, `r-${i}-${r}`, iso(at + 9_000), usage(200, 900, context - 3_000, 3_000), { model: OPUS }));
    }
    if (codex) writeLines(codexLog(t, id), lines); else claudeLog(t, id, lines);
  }
}

test("the sample in the README is what the command prints for 24 made-up sessions", async () => {
  const t = makeEnv();
  try {
    madeUpSessions(t);
    const r = await runCli(t, ["audit"]);
    assert.equal(r.code, 0, r.stderr);
    const undated = (s: string) => s.replace(/\([A-Z][a-z]{2} .*?, \d{4}\)/, "(dates)").replace(/ on [A-Z][a-z]{2} \d+,/, " on a day,").replace(/\d{4}-\d\d-\d\d/, "date");
    const readme = fs.readFileSync(path.join(PKG, "..", "..", "README.md"), "utf8");
    const sample = /from 24 made-up sessions:\n\n```text\n([\s\S]*?)```/.exec(readme)?.[1];
    assert.equal(sample && undated(sample), undated(r.stdout.split("\nThe lines above name")[0]), "README.md shows another text than the command prints for these sessions");
  } finally { t.cleanup(); }
});

test("every command the report prints runs as printed, on a computer without the Align service", async () => {
  const t = makeEnv();
  try {
    madeUpSessions(t);
    // What the three forms of the report print, and what they can advise for other numbers than these.
    const text = [...adviceSentences({ days: 45 }), ...adviceSentences({ last: 3 })];
    for (const args of [["audit"], ["audit", "--days", "45"], ["audit", "--last", "3"]]) text.push((await runCli(t, args)).stdout);
    const commands = new Set(text.join("\n").match(/\balign (?:audit|supervise)(?: --[a-z-]+(?: (?:"[^"]+"|\d[\w-]*))?)+/g));
    assert.ok(commands.size >= 10, [...commands].join("\n"));
    // The comparison is for a week after the report.
    const day = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
    for (const c of commands) {
      const args = [...c.replace(day(Date.now()), day(Date.now() - 7 * DAY)).matchAll(/"([^"]+)"|\S+/g)].map((m) => m[1] ?? m[0]).slice(1);
      const r = await runCli(t, args);
      assert.equal(r.code, 0, `${c}: ${r.stderr}`);
    }
  } finally { t.cleanup(); }
});

// ---- Units: which thing to try, and the words ----

const NONE = { files: 0, mentions: 0, checked: 0, unreadable: 0, notRead: 0, foldersSkipped: 0 };
const spend = (over: Partial<Spend> = {}): Spend => ({
  requests: 10, sessions: 4, typedSessions: 4, usd: 100, typedUsd: 100, byTool: { claude: { requests: 10, usd: 100 }, codex: { requests: 0, usd: 0 } },
  large: { requests: 0, usd: 0 }, unpriced: { requests: 0, autoReview: false }, ...over,
});
const TESTS = "run the tests before saying it is done";
const said: Target = { label: TESTS, sessions: 5, statements: 12, laterCorrections: 0, sessionIds: [] };
const facts = (over: Partial<Facts> = {}): Facts => ({ window: { days: 30 }, today: "2026-12-23", sessions: 10, turns: 40, corrections: 0, target: null, standing: NONE, checkOn: null, ownWords: 0, spend: null, ...over });

test("the thing to try follows from the numbers: large contexts, then the repeated instruction, then corrections, then the spend", () => {
  const all = { target: said, ownWords: 1, corrections: 9 };
  assert.match(tryFirst(facts({ ...all, spend: spend({ large: { requests: 3, usd: 5 } }) }))!.change, /^start a new session, or compact, before the context passes 500,000 tokens\.$/);
  // Under a twentieth of the spend it is not the first thing to try.
  assert.equal(tryFirst(facts({ ...all, spend: spend({ large: { requests: 3, usd: 4.9 } }) }))!.change, `read what you said with align audit --show-text, then write "${TESTS}" once in CLAUDE.md or AGENTS.md.`);
  // A date only when a comparison on that day could show a drop.
  assert.equal(tryFirst(facts({ ...all, checkOn: "Jan 7" }))!.check, `on Jan 7, run align audit --since 2026-12-23 --rule "${TESTS}"`);
  assert.equal(tryFirst(facts(all))!.check, "notice whether you still have to say it. You said it in too few sessions for a before and after comparison to show a drop.");
  // The label alone would ask for a question before everything.
  assert.equal(tryFirst(facts({ target: { ...said, label: "ask before acting" }, window: { days: 60 } }))!.change, "read what you said with align audit --days 60 --show-text, then write down in CLAUDE.md or AGENTS.md what to ask you about.");
  // Already written down: writing it again is not the advice.
  assert.match(tryFirst(facts({ ...all, standing: { ...NONE, checked: 3, files: 1, mentions: 2 } }))!.change, /^check that your agents load the file that says "run the tests before saying it is done"\./);
  for (const gap of [{ unreadable: 1 }, { notRead: 1 }, { foldersSkipped: 2 }]) assert.match(tryFirst(facts({ ...all, standing: { ...NONE, checked: 3, ...gap } }))!.change, /AGENTS\.md\. Some instruction files were not read, so look there first\.$/);
  assert.match(tryFirst(facts({ ownWords: 1, corrections: 9 }))!.change, /^read what you keep repeating with align audit --show-text,/);
  assert.match(tryFirst(facts({ corrections: 3 }))!.change, /^read those turns with align audit --show-text,/);
  // The command covers what this report covers.
  assert.match(tryFirst(facts({ corrections: 3, window: { days: 90 } }))!.change, /align audit --days 90 --show-text/);
  assert.match(tryFirst(facts({ corrections: 3, window: { last: 25 } }))!.change, /align audit --last 25 --show-text/);
  // Two corrections, or one in ten sessions, is not a pattern to act on.
  for (const few of [{ corrections: 2 }, { corrections: 3, sessions: 30 }]) {
    assert.equal(tryFirst(facts(few)), null);
    assert.equal(tryFirst(facts({ ...few, spend: spend() }))!.change, "see which folders and models it went to with align audit --spend --window 30d");
  }
  assert.equal(tryFirst(facts({ spend: spend({ usd: 0.4 }) })), null);
});

test("the block reads as sentences for one and for many", () => {
  const lines = (over: Partial<Facts>) => openingLines(facts(over));
  assert.deepEqual(lines({ sessions: 3, turns: 9, corrections: 1, target: { ...said, statements: 3, sessions: 3 }, standing: { ...NONE, checked: 1, files: 1, mentions: 1 } }).slice(0, 4), [
    "You gave one instruction 3 times, in 3 sessions: run the tests before saying it is done.",
    "  1 instruction file was checked: 1 line already says it.",
    "1 of your turns may be a correction.",
    "  Checked by hand in one person's logs, about 7 in 10 of these were corrections, and at least as many others were missed.",
  ]);
  assert.equal(lines({ target: said, standing: { ...NONE, checked: 6, files: 2, mentions: 4 } })[1], "  6 instruction files were checked: 4 lines in 2 of them already say it.");
  assert.equal(lines({ target: said, standing: { ...NONE, checked: 6 } })[1], "  6 instruction files were checked, and no line in them says so.");
  const rate = (corrections: number, sessions: number) => /about (.+) you typed in\.$/.exec(lines({ corrections, sessions })[1])?.[1];
  assert.deepEqual([rate(3, 10), rate(5, 10), rate(9, 10), rate(24, 10)], ["one in every 3 sessions", "one in every 2 sessions", "one in every session", "2 in every session"]);
  assert.equal(lines({ sessions: 2, turns: 4 })[0], "No correction was found in your 4 turns in 2 sessions. The audit looks for patterns and can miss some.", "two sessions cannot show a repeated instruction");
  assert.equal(lines({ ownWords: 2 })[0], "2 instructions in your own words came back in 3 or more sessions.");
  const money = (over: Partial<Spend>) => lines({ spend: spend(over) });
  assert.equal(money({ usd: 2769.75, sessions: 553, typedSessions: 1, typedUsd: 2 })[0], "Your agents used $2,769.75 at list price in 553 sessions, all in Claude Code.");
  assert.equal(money({ usd: 2769.75, sessions: 553, typedSessions: 1, typedUsd: 2 })[1], "  You typed in 1 of those sessions. It holds less than 1% of the spend.");
  assert.equal(money({ sessions: 5, typedUsd: 99.9 })[1], "  You typed in 4 of those sessions. They hold over 99% of the spend.");
  // Prices of zero, from the person's own price file: no share of nothing.
  assert.deepEqual(money({ usd: 0, typedUsd: 0, sessions: 5, byTool: { claude: { requests: 9, usd: 0 }, codex: { requests: 1, usd: 0 } } }).slice(0, 2), ["Your agents used less than $0.01 at list price in 5 sessions.", "  You typed in 4 of those sessions."]);
  // A tool whose requests all lack a price has no $0.00.
  assert.equal(money({ byTool: { claude: { requests: 9, usd: 100 }, codex: { requests: 1, usd: 0 } }, unpriced: { requests: 1, autoReview: false } })[0], "Your agents used $100.00 at list price in 4 sessions: Claude Code $100.00.");
});

test("only a label written in the code can reach the block", () => {
  const rule = (label: string, statements: number): DiscoveredRule => ({ label, known: true, examples: [], statements, sessions: 3, laterCorrections: 0, sessionIds: [] });
  assert.equal(pickTarget([rule("never touch the billing module without asking Priya", 40), rule("ask before acting", 4)])!.label, "ask before acting");
  assert.equal(pickTarget([rule("never touch the billing module without asking Priya", 40)]), null);
  // What the JSON check sets aside is the fixed part of the advice, with no label in it.
  assert.equal(adviceSentences({ days: 30 }).some((s) => s.includes('"')), false);
});

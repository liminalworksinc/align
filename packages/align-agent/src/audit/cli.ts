// `align audit`: read the person's own recent coding-agent sessions on this machine and print what the agents used, what
// the person keeps repeating, where they may have corrected the agent, and one thing to try. Everything is computed
// here. No network connection, no model, no child process, and nothing is written: the result is printed to stdout and
// nowhere else.
//
//   align audit                  the last 30 days
//   align audit --days 14        another number of days (1 to 365)
//   align audit --last 25        the 25 sessions you spoke in most recently, each read whole (1 to 200)
//   align audit --show-text      also print your own repeated instructions, possible corrections and folder names
//   align audit --json           counts, code-written labels and the thing to try, as JSON; never your own words
//   align audit --since 2026-12-01            compare equal periods before and after the day you changed something
//   align audit --since 2026-12-01 --days 7   the same, with 7 days on each side

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolvePaths } from "../paths.ts";
import { clean } from "../shared/envelope.ts";
import { parsePriceFile, setPriceOverrides } from "../shared/prices.ts";
import { BLOAT_TOKENS } from "../supervision/engine/mc-thresholds.ts";
import { BY_SESSION, CAUTION_SENTENCES, CORRECTIONS_UNTESTED, GIVEN, NOT_A_CAUSE, ONE_LOOK, RESULT_SENTENCES, compare, daysCovered, daysToTell, fullDaysSince, parseDay, periodsAround } from "./compare.ts";
import { discoverRules } from "./discover.ts";
import { CHECKED_BY_HAND, corrections, measure } from "./measures.ts";
import { DEFAULT_DAYS, adviceSentences, byFolder, openingLines, plural, sameWindow, tryFirst, type Facts, type Window } from "./opening.ts";
import { readSessions, type ReadDiagnostics } from "./read.ts";
import { standingFor } from "./standing.ts";
import { LABELS, OLD_LABELS, TOOL_LABELS } from "./statements.ts";
import { freeTextFindings, pickTarget, type Standing } from "./target.ts";

export const AUDIT_USAGE = `usage: align audit [--days <n> | --last <n>] [--show-text] [--json]
       align audit --since <YYYY-MM-DD> [--days <n>] [--rule "<instruction>"] [--json]`;

const MAX_LAST = 200;
const MAX_DAYS = 365;
const DAY = 86_400_000;
const NOTHING_LEFT = "Nothing was sent and nothing was written.";

function positiveInt(value: string | undefined, name: string, max: number): number | string {
  if (value === undefined) return NaN;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) return `--${name} takes a whole number from 1 to ${max}`;
  return Number(value);
}

/** The reader's counts as they go into --json: everything a consumer needs to tell a thin result from a real one. */
const diagnosticsJson = (d: ReadDiagnostics) => ({
  log_files_looked_at: d.filesSeen,
  skipped: d.skipped,
  logs_with_unreadable_lines: d.partiallyRead,
  unreadable_lines: d.malformedLines,
  turns_without_a_timestamp: d.untimedTurns,
  log_folders_not_readable: d.unreadableFolders,
});

/** Every key `--json` can print, at any depth. The JSON check refuses a key that is not here. */
const JSON_KEYS: ReadonlySet<string> = new Set([
  "format", "window", "days", "last", "sessions", "sessions_by_tool", "claude", "codex", "turns", "earliest_turn", "latest_turn", "oldest_log_entry",
  "log_files_looked_at", "skipped", "logs_with_unreadable_lines", "unreadable_lines", "turns_without_a_timestamp", "log_folders_not_readable",
  // reasons a log was not counted
  "automated", "subagent", "forked_replay", "no_human_turns", "outside_window", "older_than_requested", "duplicate", "unreadable", "no_timestamps",
  "spend", "usd", "usd_by_tool", "usd_in_sessions_you_typed_in", "sessions_you_typed_in", "requests", "requests_without_a_list_price", "large_context", "over_tokens",
  "possible_corrections", "possible_corrections_by_kind", "style", "facts", "redo", "scope", "other", "possible_corrections_checked_by_hand", "read", "corrections", "others_read", "missed",
  "session_activity_minutes_after_possible_corrections", "rules_restated", "rule", "statements", "later_possible_corrections", "other_restated_rules",
  "target", "instruction_files_checked", "instruction_files_not_readable", "instruction_files_left_unread", "session_folders_not_checked",
  "instruction_files_matching", "instruction_lines_matching", "change_to_try", "check_it", "possible_corrections_per_session_by_project", "project", "per_session",
]);

/** Why a log holds no session of the person's in the days shown, in words. */
const OTHER_LOGS: Readonly<Record<string, string>> = {
  automated: "automated", subagent: "from subagents", forked_replay: "replaying another session", no_human_turns: "with nothing typed", outside_window: "outside these days",
  older_than_requested: "older than those", duplicate: "copies of one already read", unreadable: "not readable", no_timestamps: "with no dates",
};

/** A local calendar date, as the person would name it. */
const day = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const monthDay = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
/** "Nov 23 to Dec 22, 2026", "Dec 23, 2025 to Jan 22, 2026", or one date. */
const datesBetween = (a: number, b: number) => {
  const [y, z] = [new Date(a).getFullYear(), new Date(b).getFullYear()];
  return `${day(a) === day(b) ? "" : `${monthDay(a)}${y === z ? "" : `, ${y}`} to `}${monthDay(b)}, ${z}`;
};

/** Returns the process exit code: 0 on success, 1 on an unexpected error, 2 on a usage error or when the JSON check
 *  finds the person's text. */
export async function auditCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const print = (s = "") => process.stdout.write(s + "\n");
  const fail = (s: string) => { process.stderr.write(`align audit: ${s}\n${AUDIT_USAGE}\n`); return 2; };

  let values: { last?: string; days?: string; since?: string; rule?: string; "show-text"?: boolean; json?: boolean };
  try {
    ({ values } = parseArgs({ args: argv, options: { last: { type: "string" }, days: { type: "string" }, since: { type: "string" }, rule: { type: "string" }, "show-text": { type: "boolean" }, json: { type: "boolean" } }, allowPositionals: false }));
  } catch (e) {
    return fail((e as Error).message);
  }
  if (values.last !== undefined && values.days !== undefined) return fail("use --last or --days, not both");
  const last = positiveInt(values.last, "last", MAX_LAST);
  const days = positiveInt(values.days, "days", MAX_DAYS);
  if (typeof last === "string") return fail(last);
  if (typeof days === "string") return fail(days);
  if (values.rule !== undefined && values.since === undefined) return fail("--rule goes with --since");
  let change: Date | null = null;
  if (values.since !== undefined) {
    if (values.last !== undefined || values["show-text"]) return fail("--since does not go with --last or --show-text");
    change = parseDay(values.since);
    if (!change) return fail("--since takes the date of your change, written YYYY-MM-DD");
    if (values.rule !== undefined) values.rule = OLD_LABELS[values.rule] ?? values.rule;
    if (values.rule !== undefined && !LABELS.includes(values.rule)) return fail(`--rule takes one of: ${LABELS.filter((l) => !TOOL_LABELS.includes(l)).map((l) => `"${l}"`).join(", ")}, or "use " and one of: ${TOOL_LABELS.map((l) => l.slice(4)).join(", ")}`);
    const full = fullDaysSince(change, Date.now());
    if (full < 1) return fail("--since needs at least one full day after the change, not counting today");
    if (Number.isFinite(days) && days > full) return fail(`only ${plural(full, "full day")} ${full === 1 ? "has" : "have"} passed since the change, so --days can be at most ${Math.min(full, MAX_DAYS)}`);
  }
  const window: Window = Number.isFinite(last) ? { last } : { days: Number.isFinite(days) ? days : DEFAULT_DAYS };

  try {
    if (change) return runSince(change, Number.isFinite(days) ? days : Math.min(fullDaysSince(change, Date.now()), MAX_DAYS), values.rule ?? null, !!values.json, env, print);
    return run(window, !!values["show-text"], !!values.json, env, print);
  } catch (e) {
    // An error message can carry a path, and a path carries folder names: print the kind only, unless asked.
    const kind = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.name : "error");
    process.stderr.write(`align audit: stopped on an unexpected ${kind}. ${NOTHING_LEFT} Run it again with ALIGN_DEBUG=1 to see the details.\n`);
    if (env.ALIGN_DEBUG === "1") process.stderr.write(`${e instanceof Error ? e.stack : String(e)}\n`);
    return 1;
  }
}

/** The keys of the comparison's JSON, checked the same way as JSON_KEYS. */
const COMPARE_KEYS: ReadonlySet<string> = new Set([
  ...JSON_KEYS, "change_date", "days_in_each_period", "shortened_from_days", "chosen_by", "before", "after", "from", "to", "sessions_stating_it", "possible_corrections_per_session", "result", "result_in_words", "cautions", "left_out", "tool", "sessions_before", "sessions_after", "why",
]);

/** Print `result` as JSON unless it holds the person's text; the exit code either way. */
function printChecked(result: unknown, schema: Parameters<typeof freeTextFindings>[1], theirWords: Parameters<typeof freeTextFindings>[2], print: (s?: string) => void): number {
  const findings = freeTextFindings(result, schema, theirWords);
  if (findings.length) {
    process.stderr.write("align audit: stopped, because the JSON would contain text from you. Nothing was printed.\n");
    for (const f of findings) process.stderr.write(`- ${f}\n`);
    return 2;
  }
  print(JSON.stringify(result, null, 2));
  return 0;
}

/** Why a coding tool is in neither period. */
const LEFT_OUT = "None of its logs was last used before the earlier period began, so it may be new to you, or its older logs may have been deleted.";

function runSince(change: Date, asked: number, named: string | null, json: boolean, env: NodeJS.ProcessEnv, print: (s?: string) => void): number {
  const paths = resolvePaths(env);
  const { sessions, diagnostics } = readSessions({ claudeProjects: join(paths.claudeDir, "projects"), codexSessions: join(paths.codexHome, "sessions") });
  const days = daysCovered(sessions, change, asked);
  const periods = periodsAround(change, days);
  const unreadable = !!(diagnostics.skipped.unreadable || diagnostics.malformedLines || diagnostics.unreadableFolders);
  const c = compare(sessions, periods, named, unreadable);
  // A period ends at the midnight after its last day, so its last day is the one just before that.
  const dates = { change: day(change.getTime()), before: [day(periods.before.from), day(periods.before.to - 1)], after: [day(periods.after.from), day(periods.after.to - 1)] };
  const words = RESULT_SENTENCES[c.result];
  // The same sentences in both forms, so a script that keeps only the result cannot lose what limits it by accident.
  const leftOut = c.leftOut.map((l) => ({ tool: l.tool === "codex" ? "Codex" : "Claude Code", sessions_before: l.before, sessions_after: l.after, why: LEFT_OUT }));
  const cautions = [...(GIVEN.has(c.result) ? [BY_SESSION, ONE_LOOK] : []), ...c.cautions.map((k) => CAUTION_SENTENCES[k]), NOT_A_CAUSE, ...(c.before.correctionsPerSession === null && c.after.correctionsPerSession === null ? [] : [CORRECTIONS_UNTESTED])];

  if (json) {
    const side = (p: typeof c.before, [from, to]: string[]) => ({ from, to, sessions: p.sessions, turns: p.turns, sessions_stating_it: p.sessionsStating, statements: p.statements, possible_corrections_per_session: p.correctionsPerSession });
    const result = {
      format: "align-audit-compare/1",
      change_date: dates.change,
      days_in_each_period: days,
      shortened_from_days: days < asked ? asked : null,
      ...diagnosticsJson(diagnostics),
      rule: c.rule,
      chosen_by: c.chosenBy,
      before: side(c.before, dates.before),
      after: side(c.after, dates.after),
      left_out: leftOut,
      result: c.result,
      result_in_words: words,
      cautions,
    };
    const vocabulary = new Set<string>([...LABELS, "align-audit-compare/1", "you", "most_repeated_before", "Claude Code", "Codex", LEFT_OUT, c.result, words, ...cautions, dates.change, ...dates.before, ...dates.after]);
    return printChecked(result, { keys: COMPARE_KEYS, allowed: (v) => vocabulary.has(v), fixedLabels: [...LABELS, ...Object.values(RESULT_SENTENCES), LEFT_OUT, ...cautions] }, { discoveredLabels: [], turnTexts: sessions.flatMap((s) => s.turns.map((t) => t.text)) }, print);
  }

  print(`Align audit: before and after ${dates.change}`);
  print(`Read on this computer only. ${NOTHING_LEFT}`);
  print();
  if (c.rule) print(`Instruction: "${c.rule}"${c.chosenBy === "you" ? "" : " (your most repeated one in the earlier period)"}`);
  for (const [name, p, [from, to]] of [["Before", c.before, dates.before], ["After", c.after, dates.after]] as const) {
    const said = c.rule ? `you said it in ${p.sessionsStating} of ${plural(p.sessions, "session")}, ${plural(p.statements, "time")} in all; ${plural(p.turns, "turn")} of yours` : `${plural(p.sessions, "session")}, ${plural(p.turns, "turn")} of yours`;
    print(`${name}, ${from} to ${to}: ${said}.${p.correctionsPerSession === null ? "" : ` Possible corrections per session: ${p.correctionsPerSession}.`}`);
  }
  print(`Each period is ${plural(days, "day")}.${days < asked ? ` The logs here do not go back far enough for ${asked}.` : ""} The day of the change is left out, because it holds turns from both sides of it.`);
  print();
  for (const l of leftOut) print(`Left out: ${l.tool}, ${plural(l.sessions_before, "session")} before and ${l.sessions_after} after. ${l.why}`);
  print(`Result: ${words}`);
  for (const s of cautions) print(`- ${s}`);
  print();
  print("It reads your turns, not what the agent did. Automated and subagent sessions are not read.");
  return 0;
}

/** The person's own price file, which `--spend` uses too, so both give the same total. Without one: list prices. */
function useOwnPrices(env: NodeJS.ProcessEnv, home: string): void {
  try { setPriceOverrides(parsePriceFile(readFileSync(join(env.ALIGN_SUPERVISION_HOME || join(home, ".align-local"), "prices.json"), "utf8")).rows, null); } catch { /* none, or not readable */ }
}

/** How many of the turns that may be corrections --show-text prints. */
const TURNS_SHOWN = 10;

function run(window: Window, showText: boolean, json: boolean, env: NodeJS.ProcessEnv, print: (s?: string) => void): number {
  const paths = resolvePaths(env);
  useOwnPrices(env, paths.home);
  const now = Date.now();
  const { sessions, diagnostics, spend } = readSessions({ ...window, now, spend: true, claudeProjects: join(paths.claudeDir, "projects"), codexSessions: join(paths.codexHome, "sessions") });

  const m = measure(sessions);
  const wrong = sessions.flatMap((s) => corrections(s).map((c) => ({ id: `${s.id}:${c.index}`, at: c.at, project: s.project, text: s.turns[c.index].detectText })));
  const marked = new Set(wrong.map((c) => c.id));
  const discovered = discoverRules(sessions, (id, i) => marked.has(`${id}:${i}`));
  const known = discovered.filter((r) => r.known), ownWords = discovered.filter((r) => !r.known);
  const target = pickTarget(discovered);
  const standing: Standing = target ? standingFor(target, sessions, paths) : { files: 0, mentions: 0, checked: 0, unreadable: 0, notRead: 0, foldersSkipped: 0 };
  const turnTimes = sessions.flatMap((s) => s.turns.map((t) => t.at)).sort((a, b) => a - b);
  const byTool = { claude: sessions.filter((s) => s.tool === "claude").length, codex: sessions.filter((s) => s.tool === "codex").length };
  const logDays = (now - (diagnostics.oldest ?? now)) / DAY;
  const wait = target && daysToTell(target.sessions, m.sessions, "days" in window ? Math.min(window.days, logDays) : (now - turnTimes[0]) / DAY, logDays);
  // The day of the change is in neither period, and the last day has to be over.
  const checkOn = wait ? monthDay(new Date(new Date(now).setDate(new Date(now).getDate() + wait + 1)).getTime()) : null;
  const facts: Facts = { window, today: day(now), sessions: m.sessions, turns: turnTimes.length, corrections: m.corrections, target, standing, checkOn, ownWords: ownWords.length, spend };
  const advice = tryFirst(facts);

  if (json) {
    // Counts and labels the code wrote. A rule in the person's own words is counted, never quoted; projects are numbered.
    const cents = (n: number) => Math.round(n * 100) / 100;
    const dates = { earliest_turn: turnTimes.length ? day(turnTimes[0]) : null, latest_turn: turnTimes.length ? day(turnTimes.at(-1)!) : null, oldest_log_entry: diagnostics.oldest === null ? null : day(diagnostics.oldest) };
    const result = {
      format: "align-audit/1",
      window,
      sessions: m.sessions,
      sessions_by_tool: byTool,
      turns: turnTimes.length,
      ...dates,
      ...diagnosticsJson(diagnostics),
      // Null when the logs hold no token counts, and `usd` when none of the requests has a list price: neither is zero.
      spend: spend && {
        usd: spend.unpriced.requests === spend.requests ? null : cents(spend.usd),
        usd_by_tool: { claude: cents(spend.byTool.claude.usd), codex: cents(spend.byTool.codex.usd) },
        usd_in_sessions_you_typed_in: cents(spend.typedUsd),
        sessions: spend.sessions,
        sessions_you_typed_in: spend.typedSessions,
        requests: spend.requests,
        requests_without_a_list_price: spend.unpriced.requests,
        large_context: { over_tokens: BLOAT_TOKENS, requests: spend.large.requests, usd: cents(spend.large.usd) },
      },
      possible_corrections: m.corrections,
      possible_corrections_by_kind: m.byCategory,
      possible_corrections_checked_by_hand: CHECKED_BY_HAND,
      session_activity_minutes_after_possible_corrections: m.cost.minutes,
      rules_restated: known.map((r) => ({ rule: r.label, sessions: r.sessions, statements: r.statements, later_possible_corrections: r.laterCorrections })),
      other_restated_rules: ownWords.length,
      target: target ? { rule: target.label, sessions: target.sessions, statements: target.statements, later_possible_corrections: target.laterCorrections, instruction_files_checked: standing.checked, instruction_files_not_readable: standing.unreadable, instruction_files_left_unread: standing.notRead, session_folders_not_checked: standing.foldersSkipped, instruction_files_matching: standing.files, instruction_lines_matching: standing.mentions } : null,
      change_to_try: advice?.change ?? null,
      check_it: advice?.check ?? null,
      possible_corrections_per_session_by_project: m.byProject.map((p, i) => ({ project: `project ${i + 1}`, sessions: p.sessions, per_session: p.perSession })),
    };
    // Fixed vocabulary: the labels the code can print. The advice is allowed as a value because tryFirst builds it from
    // these labels, numbers and a date only; it is still scanned for the person's text like any other value.
    const vocabulary = new Set<string | null | undefined>([...LABELS, "align-audit/1", advice?.change, advice?.check, ...Object.values(dates)]);
    return printChecked(result, { keys: JSON_KEYS, allowed: (v) => vocabulary.has(v) || /^project \d+$/.test(v), fixedLabels: [...LABELS, ...adviceSentences(window)] }, {
      discoveredLabels: ownWords.map((r) => r.label),
      turnTexts: sessions.flatMap((s) => s.turns.map((t) => t.text)),
    }, print);
  }

  // The last days a report can be asked for that hold more of the person's sessions than this one.
  const earlier = (diagnostics.skipped.outside_window ?? 0) + (diagnostics.skipped.older_than_requested ?? 0);
  const reach = Math.min(MAX_DAYS, Math.ceil(logDays));
  const further = earlier && reach > ("days" in window ? window.days : 0) ? `The logs hold ${plural(earlier, "older session")} of yours too: align audit --days ${reach}` : "";
  const others = Object.entries(diagnostics.skipped).filter(([, n]) => n > 0).map(([why, n]) => `${n.toLocaleString("en-US")} ${OTHER_LOGS[why]}`);
  const read = [
    others.length ? `Other logs: ${others.join(", ")}.` : "",
    diagnostics.malformedLines ? `${plural(diagnostics.malformedLines, "unreadable line")} ignored.` : "",
    diagnostics.untimedTurns ? `${plural(diagnostics.untimedTurns, "turn")} had no timestamp and took the nearest one in the same log.` : "",
    diagnostics.unreadableFolders ? `${plural(diagnostics.unreadableFolders, "log folder")} could not be read, so sessions may be missing.` : "",
  ].filter(Boolean).join(" ");

  const from = "days" in window ? now - window.days * DAY : turnTimes[0];
  const shown = "days" in window ? `last ${plural(window.days, "day")}` : window.last === 1 ? "your most recent session" : `your ${window.last} most recent sessions`;
  print(`Align audit, ${shown}${from === undefined ? "" : ` (${datesBetween(from, "days" in window ? now : turnTimes.at(-1)!)})`}`);
  print(`Read on this computer only. ${NOTHING_LEFT}`);
  if ("days" in window && diagnostics.oldest !== null && diagnostics.oldest > from! + DAY) print(`The oldest log here is from ${monthDay(diagnostics.oldest)}.`);
  print();
  if (!sessions.length && !spend) {
    print(`No session of yours was found. Looked at ${plural(diagnostics.filesSeen, "log file")} in ${env.CLAUDE_CONFIG_DIR ? "$CLAUDE_CONFIG_DIR" : "~/.claude"}/projects and ${env.CODEX_HOME ? "$CODEX_HOME" : "~/.codex"}/sessions.${read ? ` ${read}` : ""}`);
    if (further) print(further);
    print("This report reads Claude Code and Codex. For what Gemini CLI and Antigravity used: align audit --spend");
    return 0;
  }
  const foundNothing = !discovered.length && !m.corrections;
  for (const line of openingLines(facts)) print(line);
  if (foundNothing && further) print(further);
  print();

  const more: string[] = [];
  if (showText) {
    if (discovered.length) more.push("Instructions you keep repeating:");
    for (const r of discovered) {
      more.push(`- ${r.known ? r.label : `in your words, "${clean(r.label, 100)}"`}: ${plural(r.statements, "time")} in ${plural(r.sessions, "session")}${r.laterCorrections ? `; ${plural(r.laterCorrections, "later turn")} may be ${r.laterCorrections === 1 ? "a correction" : "corrections"} about it` : ""}.`);
      // A label is the code's reading: these are the sentences it was read from.
      if (r.known) for (const s of r.examples) more.push(`  "${clean(s, 160)}"`);
    }
    if (wrong.length) more.push(`Turns that may be corrections${wrong.length > TURNS_SHOWN ? `, the newest ${TURNS_SHOWN} of ${wrong.length}` : ""}:`);
    for (const c of wrong.sort((a, b) => b.at - a.at).slice(0, TURNS_SHOWN)) more.push(`- ${monthDay(c.at)}, ${clean(c.project, 60)}: "${clean(c.text, 100)}"`);
    if (wrong.length) more.push(`Possible corrections by folder: ${m.byProject.filter((p) => p.corrections).map((p) => `${clean(p.project, 60)} ${p.corrections} in ${plural(p.sessions, "session")}`).join(", ")}.`);
  } else {
    const also = [...known.filter((r) => r.label !== target?.label).map((r) => `${r.label} (${plural(r.statements, "time")} in ${plural(r.sessions, "session")})`), ...(target && ownWords.length ? [`${ownWords.length} in your own words`] : [])];
    if (also.length) more.push(`Also repeated in 3 or more sessions: ${also.join("; ")}.`);
    if (spend) more.push(`Folders and models: ${byFolder(window)}`);
    if (discovered.length || wrong.length) more.push(`Your own words, for you to read: align audit${sameWindow(window)} --show-text`);
  }
  if (more.length) print(`${more.join("\n")}\n`);
  if (target) {
    const unread = [
      standing.unreadable ? `${plural(standing.unreadable, "more file")} could not be read.` : "",
      standing.notRead ? `${plural(standing.notRead, "more file")} ${standing.notRead === 1 ? "was" : "were"} left unread (a link that leads outside its folder, not a regular file, or over 1 MB).` : "",
      standing.foldersSkipped ? `${plural(standing.foldersSkipped, "session folder")} on a mounted volume or beyond the limit ${standing.foldersSkipped === 1 ? "was" : "were"} not looked in.` : "",
    ].filter(Boolean).join(" ");
    print(`Instruction files checked: the global ones, and CLAUDE.md and AGENTS.md from the folder of each session you said it in, up to its project. A line that says it in other words can be missed, and a line that is there may not have been loaded.${unread ? ` ${unread}` : ""}`);
  }
  print(`Read: ${plural(turnTimes.length, "turn")} of yours in ${plural(m.sessions, "session")} (${byTool.claude} Claude Code, ${byTool.codex} Codex), from ${plural(diagnostics.filesSeen, "log file")}.${read ? ` ${read}` : ""}`);
  if (spend) print("List price is what the providers charge for these tokens by the API, without their fees for web search. A subscription is billed another way.");
  if (sessions.length) print(`${foundNothing ? "" : "The audit looks for patterns and can miss some. "}It reads your turns, not what the agent did, so it cannot show that a rule was broken.`);
  return 0;
}

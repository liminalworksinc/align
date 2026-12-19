// `align audit`: read the person's own recent coding-agent sessions on this machine and print what they keep
// repeating and where they may have corrected the agent. Everything is computed here. No network connection, no model, no child process, and nothing is written:
// the result is printed to stdout and nowhere else.
//
//   align audit                  the 10 sessions you spoke in most recently
//   align audit --last 25        the 25 most recent (1 to 200)
//   align audit --days 14        every session with a person's turn in the last 14 days (1 to 365)
//   align audit --show-text      also print your own repeated instructions and project folder names
//   align audit --json           counts, code-written labels and the change to try, as JSON; never your own words
//   align audit --since 2026-12-01            compare equal periods before and after the day you changed something
//   align audit --since 2026-12-01 --days 7   the same, with 7 days on each side

import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolvePaths } from "../paths.ts";
import { BY_SESSION, CAUTION_SENTENCES, CORRECTIONS_UNTESTED, GIVEN, NOT_A_CAUSE, ONE_LOOK, RESULT_SENTENCES, compare, fullDaysSince, parseDay, periodsAround } from "./compare.ts";
import { FAMILIES, discoverRules } from "./discover.ts";
import { corrections, measure } from "./measures.ts";
import { readSessions, type ReadDiagnostics } from "./read.ts";
import { RULE_LABELS } from "./rules.ts";
import { standingFor } from "./standing.ts";
import { CHANGE_SENTENCES, DISCOVERY_CAVEAT, STANDING_LABELS, changeToTry, freeTextFindings, pickTarget, type Standing } from "./target.ts";

export const AUDIT_USAGE = `usage: align audit [--last <n> | --days <n>] [--show-text] [--json]
       align audit --since <YYYY-MM-DD> [--days <n>] [--rule "<instruction>"] [--json]`;

const MAX_LAST = 200;
const MAX_DAYS = 365;
const NOTHING_LEFT = "Nothing was sent and nothing was written.";

function positiveInt(value: string | undefined, name: string, max: number): number | string {
  if (value === undefined) return NaN;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) return `--${name} takes a whole number from 1 to ${max}`;
  return Number(value);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
  "format", "window", "days", "last", "sessions", "sessions_by_tool", "claude", "codex", "earliest_turn", "latest_turn",
  "log_files_looked_at", "skipped", "logs_with_unreadable_lines", "unreadable_lines", "turns_without_a_timestamp", "log_folders_not_readable",
  // reasons a log was not counted
  "automated", "subagent", "forked_replay", "no_human_turns", "outside_window", "older_than_requested", "duplicate", "unreadable", "no_timestamps",
  "possible_corrections", "possible_corrections_by_kind", "style", "facts", "redo", "scope", "other",
  "session_activity_minutes_after_possible_corrections", "rules_restated", "rule", "statements", "later_possible_corrections", "other_restated_rules",
  "target", "instruction_files_checked", "instruction_files_not_readable", "instruction_files_left_unread", "session_folders_not_checked",
  "instruction_files_matching", "instruction_lines_matching", "change_to_try", "possible_corrections_per_session_by_project", "project", "per_session",
]);

/** A local calendar date, as the person would name it. */
const day = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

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
    if (values.rule !== undefined && !STANDING_LABELS.includes(values.rule)) return fail(`--rule takes one of: ${STANDING_LABELS.map((l) => `"${l}"`).join(", ")}`);
    const full = fullDaysSince(change, Date.now());
    if (full < 1) return fail("--since needs at least one full day after the change, not counting today");
    if (Number.isFinite(days) && days > full) return fail(`only ${plural(full, "full day")} ${full === 1 ? "has" : "have"} passed since the change, so --days can be at most ${Math.min(full, MAX_DAYS)}`);
  }
  const window: { days: number } | { last: number } = Number.isFinite(days) ? { days } : { last: Number.isFinite(last) ? last : 10 };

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
  ...JSON_KEYS, "change_date", "days_in_each_period", "chosen_by", "before", "after", "from", "to", "turns", "sessions_stating_it", "possible_corrections_per_session", "result", "result_in_words", "cautions", "left_out", "tool", "sessions_before", "sessions_after", "why",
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

function runSince(change: Date, days: number, named: string | null, json: boolean, env: NodeJS.ProcessEnv, print: (s?: string) => void): number {
  const paths = resolvePaths(env);
  const { sessions, diagnostics } = readSessions({ claudeProjects: join(paths.claudeDir, "projects"), codexSessions: join(paths.codexHome, "sessions") });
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
    const vocabulary = new Set<string>([...STANDING_LABELS, "align-audit-compare/1", "you", "most_repeated_before", "Claude Code", "Codex", LEFT_OUT, c.result, words, ...cautions, dates.change, ...dates.before, ...dates.after]);
    return printChecked(result, { keys: COMPARE_KEYS, allowed: (v) => vocabulary.has(v), fixedLabels: [...STANDING_LABELS, ...Object.values(RESULT_SENTENCES), LEFT_OUT, ...cautions] }, { discoveredLabels: [], turnTexts: sessions.flatMap((s) => s.turns.map((t) => t.text)) }, print);
  }

  print(`Align audit: before and after ${dates.change}`);
  print(`Read on this computer only. ${NOTHING_LEFT}`);
  print();
  if (c.rule) print(`Instruction: "${c.rule}"${c.chosenBy === "you" ? "" : " (your most repeated one in the earlier period)"}`);
  for (const [name, p, [from, to]] of [["Before", c.before, dates.before], ["After", c.after, dates.after]] as const) {
    const said = c.rule ? `you said it in ${p.sessionsStating} of ${plural(p.sessions, "session")}, ${plural(p.statements, "time")} in all; ${plural(p.turns, "turn")} of yours` : `${plural(p.sessions, "session")}, ${plural(p.turns, "turn")} of yours`;
    print(`${name}, ${from} to ${to}: ${said}.${p.correctionsPerSession === null ? "" : ` Possible corrections per session: ${p.correctionsPerSession}.`}`);
  }
  print(`Each period is ${plural(days, "day")}. The day of the change is left out, because it holds turns from both sides of it.`);
  print();
  for (const l of leftOut) print(`Left out: ${l.tool}, ${plural(l.sessions_before, "session")} before and ${l.sessions_after} after. ${l.why}`);
  print(`Result: ${words}`);
  for (const s of cautions) print(`- ${s}`);
  print();
  print("It reads your turns, not what the agent did. Automated and subagent sessions are not read.");
  return 0;
}

function run(window: { days: number } | { last: number }, showText: boolean, json: boolean, env: NodeJS.ProcessEnv, print: (s?: string) => void): number {
  const windowLabel = "days" in window ? `the last ${plural(window.days, "day")}` : `your ${window.last} most recent sessions`;
  const paths = resolvePaths(env);
  const { sessions, diagnostics } = readSessions({ ...window, claudeProjects: join(paths.claudeDir, "projects"), codexSessions: join(paths.codexHome, "sessions") });
  const skipped = Object.entries(diagnostics.skipped).filter(([, n]) => n > 0).map(([why, n]) => `${n} ${why.replace(/_/g, " ")}`);
  const notes = [
    skipped.length ? `Skipped: ${skipped.join(", ")}.` : "",
    diagnostics.malformedLines ? `${plural(diagnostics.malformedLines, "unreadable line")} ignored.` : "",
    diagnostics.untimedTurns ? `${plural(diagnostics.untimedTurns, "turn")} had no timestamp and took the nearest one in the same log.` : "",
    diagnostics.unreadableFolders ? `${plural(diagnostics.unreadableFolders, "log folder")} could not be read, so sessions may be missing.` : "",
  ].filter(Boolean).join(" ");

  if (!sessions.length) {
    if (json) print(JSON.stringify({ format: "align-audit/1", window, sessions: 0, ...diagnosticsJson(diagnostics) }, null, 2));
    else print(`No coding-agent sessions with a person in them were found for ${windowLabel} (looked in the Claude Code and Codex log folders; ${plural(diagnostics.filesSeen, "log file")} looked at).${notes ? ` ${notes}` : ""} ${NOTHING_LEFT}`);
    return 0;
  }

  const m = measure(sessions);
  const corr = new Set<string>();
  for (const s of sessions) for (const c of corrections(s)) corr.add(`${s.id}:${c.index}`);
  const discovered = discoverRules(sessions, (id, i) => corr.has(`${id}:${i}`));
  const target = pickTarget(discovered);
  const standing: Standing = target ? standingFor(target, sessions, paths) : { files: 0, mentions: 0, checked: 0, unreadable: 0, notRead: 0, foldersSkipped: 0 };
  const turnTimes = sessions.flatMap((s) => s.turns.map((t) => t.at));
  const span = { earliest: day(Math.min(...turnTimes)), latest: day(Math.max(...turnTimes)) };
  const change = changeToTry(target, standing);
  const ownWords = discovered.filter((r) => !r.known);
  const byTool = { claude: sessions.filter((s) => s.tool === "claude").length, codex: sessions.filter((s) => s.tool === "codex").length };

  if (json) {
    // Counts and labels the code wrote. A rule in the person's own words is counted, never quoted; projects are numbered.
    const result = {
      format: "align-audit/1",
      window,
      sessions: m.sessions,
      sessions_by_tool: byTool,
      earliest_turn: span.earliest,
      latest_turn: span.latest,
      ...diagnosticsJson(diagnostics),
      possible_corrections: m.corrections,
      possible_corrections_by_kind: m.byCategory,
      session_activity_minutes_after_possible_corrections: m.cost.minutes,
      rules_restated: discovered.filter((r) => r.known).map((r) => ({ rule: r.label, sessions: r.sessions, statements: r.statements, later_possible_corrections: r.laterCorrections })),
      other_restated_rules: ownWords.length,
      target: target ? { rule: target.label, sessions: target.sessions, statements: target.statements, later_possible_corrections: target.laterCorrections, instruction_files_checked: standing.checked, instruction_files_not_readable: standing.unreadable, instruction_files_left_unread: standing.notRead, session_folders_not_checked: standing.foldersSkipped, instruction_files_matching: standing.files, instruction_lines_matching: standing.mentions } : null,
      change_to_try: change,
      possible_corrections_per_session_by_project: m.byProject.map((p, i) => ({ project: `project ${i + 1}`, sessions: p.sessions, per_session: p.perSession })),
    };
    // Fixed vocabulary: the labels the code can print. The change to try is allowed as a value because changeToTry
    // builds it from these labels and numbers only; it is still scanned for the person's text like any other value.
    const fixedLabels = [...new Set([...Object.values(RULE_LABELS), ...FAMILIES.map((f) => f.label), ...STANDING_LABELS])];
    const vocabulary = new Set<string>([...fixedLabels, "align-audit/1", change, span.earliest, span.latest]);
    return printChecked(result, { keys: JSON_KEYS, allowed: (v) => vocabulary.has(v) || /^project \d+$/.test(v), fixedLabels: [...fixedLabels, ...CHANGE_SENTENCES] }, {
      discoveredLabels: ownWords.map((r) => r.label),
      turnTexts: sessions.flatMap((s) => s.turns.map((t) => t.text)),
    }, print);
  }

  print(`Align audit: ${windowLabel}`);
  print(`Read on this computer only. ${NOTHING_LEFT}`);
  print();
  print(`Sessions read: ${m.sessions} (${byTool.claude} Claude Code, ${byTool.codex} Codex) from ${plural(diagnostics.filesSeen, "log file")}.${notes ? ` ${notes}` : ""}`);
  print(`Your turns in them run from ${span.earliest} to ${span.latest}${"last" in window ? " (the sessions you spoke in most recently, each read whole)" : ""}.`);
  const kinds = Object.entries(m.byCategory).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  print(`Possible corrections: ${m.corrections}${kinds.length ? ` (${kinds.join(", ")})` : ""}. These are your turns that open by rejecting or redirecting after the agent did something. It is a pattern match on the opening words: some are ordinary replies, and corrections phrased another way are missed.`);
  print(`Session activity after them: about ${plural(m.cost.minutes, "minute")} (an estimate: idle gaps over five minutes dropped). It includes time the agent worked on its own, and sessions that ran at the same time are each counted, so it is not your time.`);
  print();

  const restated = discovered.filter((r) => r.known);
  if (restated.length || ownWords.length) {
    print("Instructions you keep repeating:");
    for (const r of restated) print(`- "${r.label}": stated ${plural(r.statements, "time")} across ${plural(r.sessions, "session")}${r.laterCorrections ? `; ${plural(r.laterCorrections, "later turn")} may have been ${r.laterCorrections === 1 ? "a correction" : "corrections"} about it` : ""}.`);
    if (showText) for (const r of ownWords) print(`- In your words, "${r.label}": ${plural(r.statements, "time")} across ${plural(r.sessions, "session")}.`);
    else if (ownWords.length) print(`- ${plural(ownWords.length, "more instruction")} in your own words, each repeated in 3 or more sessions. Add --show-text to see ${ownWords.length === 1 ? "it" : "them"}.`);
  } else {
    print("Instructions you keep repeating: none found in 3 or more sessions.");
  }
  if (target) {
    const scope = `the ${plural(standing.checked, "instruction file")} checked (global ones, and CLAUDE.md and AGENTS.md from the folder of each session you stated it in, up to its project)`;
    const unread = `${standing.unreadable ? ` ${plural(standing.unreadable, "more file")} could not be read.` : ""}${standing.notRead ? ` ${plural(standing.notRead, "more file")} ${standing.notRead === 1 ? "was" : "were"} left unread (a link that leads outside its folder, not a regular file, or over 1 MB).` : ""}${standing.foldersSkipped ? ` ${plural(standing.foldersSkipped, "session folder")} on a mounted volume or beyond the limit ${standing.foldersSkipped === 1 ? "was" : "were"} not looked in.` : ""}`;
    print();
    if (!standing.checked) print(`Already written down: no instruction files were found to check.${unread}`);
    else if (standing.mentions) print(`Already written down: wording like "${target.label}" is on ${plural(standing.mentions, "line")} in ${standing.files} of ${scope}. This is a keyword match: it does not show that the agent loaded those files.${unread}`);
    else print(`Already written down: wording like "${target.label}" was not found in ${scope}.${unread}`);
  }
  print();
  print(`One change to try: ${change}`);
  print();
  if (showText) print(`Possible corrections per session: ${m.byProject.map((p) => `${p.project} ${p.perSession} (${plural(p.sessions, "session")})`).join(", ")}.`);
  else print(`Where: ${plural(m.byProject.length, "project folder")}; the highest averages ${m.byProject.reduce((x, p) => Math.max(x, p.perSession), 0)} possible corrections per session. Add --show-text for folder names.`);
  print();
  print(DISCOVERY_CAVEAT);
  print("This audit reads your turns, not what the agent did, so it cannot show that a rule was broken. Automated and subagent sessions are not read.");
  return 0;
}

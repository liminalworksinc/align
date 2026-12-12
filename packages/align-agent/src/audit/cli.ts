// `align audit`: read the person's own recent coding-agent sessions on this machine and print what they keep
// correcting. Everything is computed here. No network connection, no model, no child process, and nothing is written:
// the result is printed to stdout and nowhere else.
//
//   align audit                  the 10 most recent sessions with a person in them
//   align audit --last 25        the 25 most recent (1 to 200)
//   align audit --days 14        every session with a person's turn in the last 14 days (1 to 365)
//   align audit --show-text      also print your own repeated instructions and project folder names
//   align audit --json           counts, code-written labels and the change to try, as JSON; never your own words

import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolvePaths } from "../paths.ts";
import { FAMILIES, discoverRules } from "./discover.ts";
import { corrections, measure } from "./measures.ts";
import { readSessions, type ReadDiagnostics } from "./read.ts";
import { RULE_LABELS } from "./rules.ts";
import { standingFor } from "./standing.ts";
import { DISCOVERY_CAVEAT, changeToTry, freeTextFindings, pickTarget, type Standing } from "./target.ts";

export const AUDIT_USAGE = "usage: align audit [--last <n> | --days <n>] [--show-text] [--json]";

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

/** A local calendar date, as the person would name it. */
const day = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

/** Returns the process exit code: 0 on success, 1 on an unexpected error, 2 on a usage error or when the JSON check
 *  finds the person's text. */
export async function auditCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const print = (s = "") => process.stdout.write(s + "\n");
  const fail = (s: string) => { process.stderr.write(`align audit: ${s}\n${AUDIT_USAGE}\n`); return 2; };

  let values: { last?: string; days?: string; "show-text"?: boolean; json?: boolean };
  try {
    ({ values } = parseArgs({ args: argv, options: { last: { type: "string" }, days: { type: "string" }, "show-text": { type: "boolean" }, json: { type: "boolean" } }, allowPositionals: false }));
  } catch (e) {
    return fail((e as Error).message);
  }
  if (values.last !== undefined && values.days !== undefined) return fail("use --last or --days, not both");
  const last = positiveInt(values.last, "last", MAX_LAST);
  const days = positiveInt(values.days, "days", MAX_DAYS);
  if (typeof last === "string") return fail(last);
  if (typeof days === "string") return fail(days);
  const window: { days: number } | { last: number } = Number.isFinite(days) ? { days } : { last: Number.isFinite(last) ? last : 10 };

  try {
    return run(window, !!values["show-text"], !!values.json, env, print);
  } catch (e) {
    // An error message can carry a path, and a path carries folder names: print the kind only, unless asked.
    const kind = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.name : "error");
    process.stderr.write(`align audit: stopped on an unexpected ${kind}. ${NOTHING_LEFT} Run it again with ALIGN_DEBUG=1 to see the details.\n`);
    if (env.ALIGN_DEBUG === "1") process.stderr.write(`${e instanceof Error ? e.stack : String(e)}\n`);
    return 1;
  }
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
  const target = pickTarget(discovered, m.rules);
  const standing: Standing = target ? standingFor(target, sessions, paths) : { files: 0, mentions: 0, checked: 0, unreadable: 0, foldersSkipped: 0 };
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
      corrections: m.corrections,
      corrections_by_kind: m.byCategory,
      active_minutes_after_corrections: m.cost.minutes,
      rules_restated: discovered.filter((r) => r.known).map((r) => ({ rule: r.label, sessions: r.sessions, statements: r.statements, later_breaks_at_least: r.laterBreaks })),
      other_restated_rules: ownWords.length,
      rules_known_broken: m.rules.filter((r) => r.laterBreaks > 0).map((r) => ({ rule: r.label, sessions: r.sessions, later_breaks: r.laterBreaks })),
      target: target ? { rule: target.label, why: target.why, sessions: target.sessions, statements: target.statements, later_breaks_at_least: target.laterBreaks, instruction_files_checked: standing.checked, instruction_files_not_readable: standing.unreadable, session_folders_not_checked: standing.foldersSkipped, instruction_files_matching: standing.files, instruction_lines_matching: standing.mentions } : null,
      change_to_try: change,
      corrections_per_session_by_project: m.byProject.map((p, i) => ({ project: `project ${i + 1}`, sessions: p.sessions, per_session: p.perSession })),
    };
    const serialized = JSON.stringify(result, null, 2);
    const codeStrings = [...Object.values(RULE_LABELS), ...FAMILIES.map((f) => f.label), "align-audit/1", "restated", "broken_external", "broken", change, span.earliest, span.latest];
    const labels = new Set<string>(codeStrings);
    const findings = freeTextFindings(serialized, (s) => labels.has(s) || /^project \d+$/.test(s), {
      discoveredLabels: ownWords.map((r) => r.label),
      turnTexts: sessions.flatMap((s) => s.turns.map((t) => t.text)),
    }, codeStrings);
    if (findings.length) {
      process.stderr.write("align audit: stopped, because the JSON would contain text from you. Nothing was printed.\n");
      for (const f of findings) process.stderr.write(`- ${f}\n`);
      return 2;
    }
    print(serialized);
    return 0;
  }

  print(`Align audit: ${windowLabel}`);
  print(`Read on this computer only. ${NOTHING_LEFT}`);
  print();
  print(`Sessions read: ${m.sessions} (${byTool.claude} Claude Code, ${byTool.codex} Codex) from ${plural(diagnostics.filesSeen, "log file")}.${notes ? ` ${notes}` : ""}`);
  print(`Your turns in them run from ${span.earliest} to ${span.latest}${"last" in window ? " (each session is read whole, however long it ran)" : ""}.`);
  const kinds = Object.entries(m.byCategory).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  print(`Corrections: ${m.corrections}${kinds.length ? ` (${kinds.join(", ")})` : ""}, about ${plural(m.cost.minutes, "active minute")} after them (an estimate: idle gaps over five minutes dropped).`);
  print();

  const restated = discovered.filter((r) => r.known);
  const broken = m.rules.filter((r) => r.laterBreaks > 0);
  if (restated.length || ownWords.length || broken.length) {
    print("Rules you keep stating:");
    for (const r of restated) print(`- "${r.label}": stated ${plural(r.statements, "time")} across ${plural(r.sessions, "session")}; corrected on it at least ${plural(r.laterBreaks, "time")} afterwards.`);
    for (const r of broken.filter((b) => !restated.some((x) => x.label === b.label))) print(`- "${r.label}": stated in ${plural(r.sessions, "session")}; broken ${plural(r.laterBreaks, "time")} after the first statement.`);
    if (showText) for (const r of ownWords) print(`- In your words, "${r.label}": ${plural(r.statements, "time")} across ${plural(r.sessions, "session")}.`);
    else if (ownWords.length) print(`- ${plural(ownWords.length, "more instruction")} in your own words, each repeated in 3 or more sessions. Add --show-text to see ${ownWords.length === 1 ? "it" : "them"}.`);
  } else {
    print("Rules you keep stating: none found in 3 or more sessions.");
  }
  if (target) {
    const scope = `the ${plural(standing.checked, "instruction file")} checked (global ones, and CLAUDE.md and AGENTS.md from each session's folder up to its project)`;
    const unread = `${standing.unreadable ? ` ${plural(standing.unreadable, "more file")} could not be read.` : ""}${standing.foldersSkipped ? ` ${plural(standing.foldersSkipped, "session folder")} on a mounted volume or beyond the limit ${standing.foldersSkipped === 1 ? "was" : "were"} not looked in.` : ""}`;
    print();
    if (!standing.checked) print(`Already written down: no instruction files were found to check.${unread}`);
    else if (standing.mentions) print(`Already written down: "${target.label}" matches ${plural(standing.mentions, "line")} in ${standing.files} of ${scope}.${unread}`);
    else print(`Already written down: "${target.label}" was not found in ${scope}.${unread}`);
  }
  print();
  print(`One change to try: ${change}`);
  print();
  if (showText) print(`Corrections per session: ${m.byProject.map((p) => `${p.project} ${p.perSession} (${plural(p.sessions, "session")})`).join(", ")}.`);
  else print(`Where: ${plural(m.byProject.length, "project")}; the highest averages ${m.byProject.reduce((x, p) => Math.max(x, p.perSession), 0)} corrections per session. Add --show-text for folder names.`);
  print();
  print(DISCOVERY_CAVEAT);
  print("A break is counted only when you corrected the agent on the same rule later, so breaks are undercounted.");
  return 0;
}

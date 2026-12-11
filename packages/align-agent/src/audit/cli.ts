// `align audit`: read the person's own recent coding-agent sessions on this machine and print what they keep
// correcting. Everything is computed here. No network connection, no model, no child process, and nothing is written:
// the result goes to the terminal only.
//
//   align audit                  the 10 most recent sessions with a person in them
//   align audit --last 25        the 25 most recent
//   align audit --days 14        every session with activity in the last 14 days
//   align audit --show-text      also show your own repeated instructions and project folder names (your screen only)
//   align audit --json           the same counts as JSON on stdout; never your own words

import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolvePaths } from "../paths.ts";
import { FAMILIES, discoverRules } from "./discover.ts";
import { corrections, measure } from "./measures.ts";
import { readSessions } from "./read.ts";
import { RULE_LABELS } from "./rules.ts";
import { standingFor } from "./standing.ts";
import { DISCOVERY_CAVEAT, changeToTry, freeTextFindings, pickTarget, type Standing } from "./target.ts";

export const AUDIT_USAGE = "usage: align audit [--last <n> | --days <n>] [--show-text] [--json]";

const MAX_LAST = 200;
const MAX_DAYS = 365;

function positiveInt(value: string | undefined, name: string, max: number): number | string {
  if (value === undefined) return NaN;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) return `--${name} takes a whole number from 1 to ${max}`;
  return Number(value);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Returns the process exit code: 0 on success, 2 on a usage error or when the output check finds the person's text. */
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
  const windowLabel = "days" in window ? `the last ${plural(window.days, "day")}` : `your ${window.last} most recent sessions`;

  const paths = resolvePaths(env);
  const { sessions, diagnostics } = readSessions({ ...window, claudeProjects: join(paths.claudeDir, "projects"), codexSessions: join(paths.codexHome, "sessions") });
  const skipped = Object.entries(diagnostics.skipped).filter(([, n]) => n > 0).map(([why, n]) => `${n} ${why.replace(/_/g, " ")}`);

  if (!sessions.length) {
    if (values.json) print(JSON.stringify({ format: "align-audit/1", window, sessions: 0 }, null, 2));
    else print(`No coding-agent sessions with a person in them were found for ${windowLabel} (looked in ${join(paths.claudeDir, "projects")} and ${join(paths.codexHome, "sessions")}). Nothing was sent or written.`);
    return 0;
  }

  const m = measure(sessions);
  const corr = new Set<string>();
  for (const s of sessions) for (const c of corrections(s)) corr.add(`${s.id}:${c.index}`);
  const discovered = discoverRules(sessions, (id, i) => corr.has(`${id}:${i}`));
  const target = pickTarget(discovered, m.rules);
  const standing: Standing = target ? standingFor(target, sessions, paths.claudeDir) : { files: 0, mentions: 0 };
  const change = changeToTry(target, standing);
  const ownWords = discovered.filter((r) => !r.known);
  const byTool = { claude: sessions.filter((s) => s.tool === "claude").length, codex: sessions.filter((s) => s.tool === "codex").length };

  if (values.json) {
    // Counts and labels the code wrote. A rule in the person's own words is counted, never quoted; projects are numbered.
    const result = {
      format: "align-audit/1",
      window,
      sessions: m.sessions,
      sessions_by_tool: byTool,
      skipped: diagnostics.skipped,
      corrections: m.corrections,
      corrections_by_kind: m.byCategory,
      active_minutes_after_corrections: m.cost.minutes,
      rules_restated: discovered.filter((r) => r.known).map((r) => ({ rule: r.label, sessions: r.sessions, statements: r.statements, later_breaks_at_least: r.laterBreaks })),
      other_restated_rules: ownWords.length,
      rules_known_broken: m.rules.filter((r) => r.laterBreaks > 0).map((r) => ({ rule: r.label, sessions: r.sessions, later_breaks: r.laterBreaks })),
      target: target ? { rule: target.label, why: target.why, sessions: target.sessions, statements: target.statements, later_breaks_at_least: target.laterBreaks, instruction_files_stating_it: standing.files, instruction_lines_stating_it: standing.mentions } : null,
      change_to_try: change,
      corrections_per_session_by_project: m.byProject.map((p, i) => ({ project: `project ${i + 1}`, sessions: p.sessions, per_session: p.perSession })),
    };
    const serialized = JSON.stringify(result, null, 2);
    const labels = new Set<string>([...Object.values(RULE_LABELS), ...FAMILIES.map((f) => f.label), "align-audit/1", "restated", "broken_external", "broken", change]);
    const findings = freeTextFindings(serialized, (s) => labels.has(s) || /^project \d+$/.test(s), {
      discoveredLabels: ownWords.map((r) => r.label),
      turnTexts: sessions.flatMap((s) => s.turns.map((t) => t.text)),
    });
    if (findings.length) {
      process.stderr.write("align audit: stopped, because the JSON would contain text from you. Nothing was printed.\n");
      for (const f of findings) process.stderr.write(`- ${f}\n`);
      return 2;
    }
    print(serialized);
    return 0;
  }

  print(`Align audit: ${windowLabel}`);
  print(`Read on this computer only. Nothing was sent and nothing was written.`);
  print();
  print(`Sessions read: ${m.sessions} (${byTool.claude} Claude Code, ${byTool.codex} Codex) from ${plural(diagnostics.filesSeen, "log file")}.${skipped.length ? ` Skipped: ${skipped.join(", ")}.` : ""}${diagnostics.malformedLines ? ` ${plural(diagnostics.malformedLines, "unreadable line")} ignored.` : ""}`);
  const kinds = Object.entries(m.byCategory).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  print(`Corrections: ${m.corrections}${kinds.length ? ` (${kinds.join(", ")})` : ""}, about ${plural(m.cost.minutes, "active minute")} after them (an estimate: idle gaps over five minutes dropped).`);
  print();

  const restated = discovered.filter((r) => r.known);
  const broken = m.rules.filter((r) => r.laterBreaks > 0);
  if (restated.length || ownWords.length || broken.length) {
    print("Rules you keep stating:");
    for (const r of restated) print(`- "${r.label}": stated ${plural(r.statements, "time")} across ${plural(r.sessions, "session")}; corrected on it at least ${plural(r.laterBreaks, "time")} afterwards.`);
    for (const r of broken.filter((b) => !restated.some((x) => x.label === b.label))) print(`- "${r.label}": stated in ${plural(r.sessions, "session")}; broken ${plural(r.laterBreaks, "time")} after the first statement.`);
    if (values["show-text"]) for (const r of ownWords) print(`- In your words, "${r.label}": ${plural(r.statements, "time")} across ${plural(r.sessions, "session")}.`);
    else if (ownWords.length) print(`- ${plural(ownWords.length, "more instruction")} in your own words, each repeated in 3 or more sessions. Add --show-text to see ${ownWords.length === 1 ? "it" : "them"}.`);
  } else {
    print("Rules you keep stating: none found in 3 or more sessions.");
  }
  if (target) {
    print();
    print(standing.mentions
      ? `Already written down: "${target.label}" appears on ${plural(standing.mentions, "line")} in ${standing.files} of your instruction files (CLAUDE.md, AGENTS.md).`
      : `Already written down: "${target.label}" was not found in your instruction files (CLAUDE.md, AGENTS.md).`);
  }
  print();
  print(`One change to try: ${change}`);
  print();
  if (values["show-text"]) print(`Corrections per session: ${m.byProject.map((p) => `${p.project} ${p.perSession} (${plural(p.sessions, "session")})`).join(", ")}.`);
  else print(`Where: ${plural(m.byProject.length, "project")}; the highest averages ${m.byProject.reduce((x, p) => Math.max(x, p.perSession), 0)} corrections per session. Add --show-text for folder names.`);
  print();
  print(DISCOVERY_CAVEAT);
  print("A break is counted only when you corrected the agent on the same rule later, so breaks are undercounted.");
  return 0;
}

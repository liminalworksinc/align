// `align guard`: turn the step guard on or off, see what it did, let one stopped step through, and try it on past work.
//
// `off`, `watch` and `allow` are the person's (mc-person.ts requirePersonFor: a terminal, and no coding agent's marker
// in the environment), and while the guard is on `stop` it refuses an agent's call that runs them (hook.ts). Neither is
// proof of a person: a program that opens its own terminal and clears its environment passes the first, and one that puts
// the command together as it runs passes the second. There is no signed approval as for the locks, because the hook
// could not trust one more than the file it reads: whoever can run this command can also write that file.
import fs from "node:fs";
import path from "node:path";
import { parseOptions, type McIo } from "../mc-cli.ts";
import { McStop, requirePersonFor } from "../mc-person.ts";
import { recordedSupervisionHome } from "../v3/armed.ts";
import { stripUnsafeText } from "../engine/text-checks.ts";
import { guardDir, guardLog, guardMode, guardSetting, noteGuard, type GuardLine, type GuardMode } from "./setting.ts";
import { LOOK_DEFAULT_MICROS, LOOK_MAX_MICROS, LOOK_WAIT_MS, readLook, removeLook, writeLook } from "./look-setting.ts";
import { ALLOW_MS, dayOf, readPrivate, readStop, stepsFile, writeAllow, writePrivate } from "./state.ts";

export const GUARD_USAGE = `usage: align guard status [--json]
       align guard watch | stop | off
       align guard allow <id>
       align guard look [status] [--json] | on [--limit <dollars>] | off
       align guard replay [--days <n>] [--show] [--json] [--save <file>]

  status    whether the step guard is on, and what it did in the last 7 days
  watch     judge each step of your coding agents and count it; stop nothing
  stop      also refuse a step that looks harmful, until you allow it
  off       judge nothing (the start)
  allow     let one stopped step through, once, within 10 minutes; the agent gives you the id
  look      ask a small model about the steps that look suspicious; off until you turn it on. It sends text of yours
            to your model provider and costs money: \`align guard look on\` first says what, where and how much
    --limit <dollars>   the most it may cost in a day (UTC), at most 5; 0.50 when you name none
  replay    judge the steps in your coding apps' logs of the last 30 days, and print only counts
    --show          also print each step it would stop or look at, with its command, in this terminal
    --save <file>   also write the counts to a file of yours
Only a person can run watch, off, allow, look on and look off. Without look, everything stays on this computer.
`;

export interface GuardCliDeps {
  readonly io: McIo;
  readonly workspaceHome?: string;
  readonly personPresent?: boolean;
  readonly now?: () => number;
  /** What the person types after a question. Tests answer here. */
  readonly answer?: (question: string) => Promise<string>;
}

const usage = (message: string): never => {
  throw new McStop(`${message}\n${GUARD_USAGE}`.trimEnd(), 2);
};

/** The supervision home the hooks read: the variable, else the one `align on` noted, else the default. */
function homeOf(env: NodeJS.ProcessEnv, workspaceHome: string | undefined): string {
  return (!env.ALIGN_SUPERVISION_HOME && workspaceHome && recordedSupervisionHome(workspaceHome)) || env.ALIGN_HOME!;
}

export async function guardCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: GuardCliDeps): Promise<number> {
  const [sub = "status", ...rest] = argv;
  const home = homeOf(env, deps.workspaceHome);
  const now = (deps.now ?? Date.now)();
  const say = (text: string): void => deps.io.out(`${text}\n`);
  if (sub === "status") {
    const { pos, flags } = parseOptions(rest, { flags: ["json"] }, usage);
    if (pos.length) usage("align guard status takes no words.");
    const s = await summary(home, now);
    say(flags.has("json") ? JSON.stringify(s) : statusText(s));
    return 0;
  }
  if (sub === "off" || sub === "watch" || sub === "stop") {
    if (rest.length) usage(`align guard ${sub} takes nothing after it.`);
    // Turning it to `stop` only tightens, so an agent may do that.
    if (sub !== "stop") requirePersonFor(`align guard ${sub}`, env, deps.personPresent);
    setMode(home, sub);
    say(sub === "off" ? "The step guard is off."
      : sub === "watch" ? "The step guard is watching: it judges each step and counts it, and stops nothing. See align guard status."
      : "The step guard is on: a step that looks harmful is refused until you allow it with align guard allow <id>. It is a safety net, not a security boundary.");
    return 0;
  }
  if (sub === "allow") {
    if (rest.length !== 1 || rest[0].startsWith("-")) usage("align guard allow needs the id the agent was given.");
    requirePersonFor("align guard allow", env, deps.personPresent);
    const stop = readStop(home, rest[0].toLowerCase(), now);
    if (!stop) throw new McStop("No step with that id was stopped in the last day.", 1);
    if (guardMode(home) !== "stop") throw new McStop("The step guard stops nothing now, so there is nothing to allow.", 1);
    writeAllow(home, stop.hash, now);
    noteGuard(home, { app: stop.app, v: "allow", id: stop.id, reasons: stop.reasons }, now);
    say([
      `Allowed once, until ${new Date(now + ALLOW_MS).toLocaleTimeString()}, for this exact step of the same session:`,
      `  ${shown(stop.command, "\n  ")}${stop.cut ? "\n  (the command goes on; only its start is kept here)" : ""}`,
      `  in ${shown(stop.cwd ?? "an unknown folder")}`,
      `It was stopped because ${stop.reasons.join("; ")}.`,
      ...(stop.look ? [`The second look said: ${shown(stop.look.why)}`] : []),
      "If you did not expect this, run align guard stop again: it takes back every permit that was not used.",
    ].join("\n"));
    return 0;
  }
  if (sub === "look") return lookCommand(rest, env, deps, home, now, say);
  if (sub === "replay") {
    const { pos, one, flags } = parseOptions(rest, { one: ["days", "save"], flags: ["show", "json"] }, usage);
    const days = Number(one.get("days") ?? 30);
    if (pos.length) usage("align guard replay takes no words.");
    if (!Number.isInteger(days) || days < 1 || days > 3650) usage("--days is a whole number from 1 to 3650.");
    if (flags.has("show") && flags.has("json")) usage("--show and --json do not go together.");
    const { replay } = await import("./replay.ts");
    const result = replay(env, days, flags.has("show")
      ? (s) => say(`${new Date(s.at).toISOString().slice(0, 16).replace("T", " ")}  ${s.app}  would ${s.verdict}: ${s.reasons.join("; ")}\n  ${shown(s.command.length > 600 ? `${s.command.slice(0, 600)}...` : s.command, "\n  ")}`)
      : undefined, now);
    say(flags.has("json") ? JSON.stringify(result) : replayText(result));
    const save = one.get("save");
    if (save) {
      fs.writeFileSync(path.resolve(save), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
      deps.io.err(`Counts saved to ${save}.\n`);
    }
    return 0;
  }
  return usage(`Unknown command "align guard ${shown(sub).slice(0, 40)}".`);
}

// ---- The second look -----------------------------------------------------------------------------------------------------

const usd = (micros: number): string => `$${(micros / 1e6).toFixed(micros > 0 && micros < 10_000 ? 4 : 2)}`;

async function lookCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: GuardCliDeps, home: string, now: number, say: (text: string) => void): Promise<number> {
  const { pos, one, flags } = parseOptions(argv, { one: ["limit"], flags: ["json"] }, usage);
  const [word = "status"] = pos;
  if (pos.length > 1 || !["status", "on", "off"].includes(word) || (one.has("limit") && word !== "on") || (flags.has("json") && word !== "status")) {
    usage("align guard look takes on [--limit <dollars>], off, or status [--json].");
  }
  if (word === "status") {
    const s = await summary(home, now);
    say(flags.has("json") ? JSON.stringify(s.look) : lookText(s.look));
    return 0;
  }
  requirePersonFor(`align guard look ${word}`, env, deps.personPresent);
  if (word === "off") {
    removeLook(home);
    say("The second look is off, and the steps kept for it are deleted. Nothing is sent any more.");
    return 0;
  }
  const limit = one.has("limit") ? Math.round(Number(one.get("limit")) * 1e6) : LOOK_DEFAULT_MICROS;
  if (!Number.isSafeInteger(limit) || limit < 10_000 || limit > LOOK_MAX_MICROS) usage("--limit is an amount in dollars from 0.01 to 5.");
  const [{ v3EnabledAt }, { createRuntime }, { lookConfig, lookTerms }, { providerDisplayName }] = await Promise.all([
    import("../v3/config.ts"), import("../v3/runtime.ts"), import("./look-service.ts"), import("../v3/provider.ts"),
  ]);
  const setUp = { ...env, ALIGN_HOME: home };
  if (!v3EnabledAt(home, setUp)) throw new McStop("The second look uses the model provider and key of align on, which is not set up here.", 1, "Run align on first.");
  const rt = createRuntime({ env: setUp, notify: () => {} });
  try {
    if (!rt.hasKey()) throw new McStop("There is no key for your model provider.", 1, "Run align on again to give one.");
    const cfg = lookConfig(rt.cfg);
    const terms = lookTerms(rt);
    if (cfg.prices.assumed) throw new McStop(`Align knows no price for ${shown(terms.model)}, so it cannot keep a daily limit for it.`, 1, "Name a model with the same price in ALIGN_PRICE_MODEL, then run this again.");
    say([
      "The second look sends text from this computer to a model, and it costs money. Before you turn it on:",
      "",
      "  When    only for a step the fast check on this computer finds suspicious: about 2 in 100 ordinary steps in our tests.",
      "  What    your last request; the step itself; the last 6 steps of the session with the start of their output; the start",
      "          of up to 6 files the step touches; lines of warning in files of the project folder; the folder's path.",
      "          Known secret formats are taken out first. A secret in a form Align does not know is sent. Of a file with",
      "          the name of a secret file, such as .env, only the names of its settings are sent.",
      `  Where   ${shown(providerDisplayName(cfg.destination))} (${shown(terms.audience)}), account "${shown(terms.account)}", model ${shown(terms.model)}.`,
      `          Retention there: ${shown(cfg.destination.retention)}.`,
      `  Cost    your provider bills you. Align stops at ${usd(limit)} a day (UTC), and at your align limit for everything it sends.`,
      `  Wait    a suspicious step waits up to ${LOOK_WAIT_MS / 1000} seconds for the answer. With no answer, the fast check decides alone.`,
      "",
      "The model can let a step through that the fast check would stop, except one that wipes a disk, a database or a whole",
      "folder of yours. The text it reads can try to mislead it. `align sent` lists every request, and `align sent --show`",
      "its exact text. If the provider, account, model or key changes, the second look stops until you turn it on again.",
    ].join("\n"));
    if ((await (deps.answer ?? askInTerminal)("Type yes to turn it on: ")).trim().toLowerCase() !== "yes") {
      say("Nothing was changed.");
      return 1;
    }
    writeLook(home, { ...terms, dailyMicros: limit, at: now });
    const mode = guardMode(home);
    say(`The second look is on.${mode === "off" ? " The step guard itself is off, so nothing is asked yet: align guard watch or align guard stop." : ""} It needs the background service: align supervise up.`);
    return 0;
  } finally {
    rt.db.close();
  }
}

async function askInTerminal(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export interface LookSummary {
  readonly on: boolean;
  readonly audience?: string;
  readonly model?: string;
  readonly limitUsd?: number;
  readonly todayUsd: number;
  /** Per day (UTC): requests with money set aside for them, and their cost. Null when Align's store cannot be read. */
  readonly days: Record<string, { asked: number; usd: number }> | null;
  /** Of the steps in the log: what the second look decided, and why it did not answer. */
  readonly stopped: number;
  readonly passed: number;
  readonly unanswered: Record<string, number>;
}

async function readSpend(home: string, days: readonly string[]): Promise<LookSummary["days"]> {
  const { lookSpend, lookStore } = await import("./look-service.ts");
  if (!fs.existsSync(lookStore(home))) return {};
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(lookStore(home), { readOnly: true, timeout: 1000 });
    try {
      return Object.fromEntries(days.map((d) => [d, lookSpend(db, Date.parse(d))] as const).map(([d, s]) => [d, { asked: s.asked, usd: s.micros / 1e6 }]));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function lookText(s: LookSummary): string {
  const asked = Object.entries(s.days ?? {}).filter(([, d]) => d.asked);
  const missed = Object.entries(s.unanswered);
  return [
    s.on ? `The second look is on: ${shown(s.model!)} at ${shown(s.audience!)}, at most ${usd(s.limitUsd! * 1e6)} a day.` : "The second look is off.",
    ...(s.days === null ? ["What it cost could not be read."] : []),
    ...(asked.length ? [table(["day (UTC)", "asked", "cost"], asked.map(([d, n]) => [d, n.asked, usd(n.usd * 1e6)])),
      "The cost is Align's estimate at list price; an answer that did not come in time counts at its highest possible cost."] : []),
    ...(s.stopped + s.passed || missed.length ? [`In the last 7 days it stopped ${s.stopped} and let ${s.passed} through${missed.length ? `. Without an answer the fast check decided: ${missed.map(([w, n]) => `${shown(w)} ${n}`).join(", ")}` : ""}.`] : []),
  ].join("\n");
}

/** Text of an agent's, with nothing a terminal acts on. */
const shown = (text: string, newline = " "): string => text.split(/\r?\n/).map((l) => stripUnsafeText(l, true)).join(newline);

function setMode(home: string, mode: GuardMode): void {
  if (mode === "off") return fs.rmSync(guardSetting(home), { force: true });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = guardDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  // Unused permits end with each setting, also as the way to take one back.
  fs.rmSync(path.join(dir, "allow"), { recursive: true, force: true });
  writePrivate(guardSetting(home), `${mode}\n`);
}

// ---- status ------------------------------------------------------------------------------------------------------------

export interface DayCounts {
  steps: number;
  stopped: number;
  /** Steps it would have stopped while it only watched. */
  wouldStop: number;
  looked: number;
  allowed: number;
  ownCommands: number;
  faults: number;
}
export interface GuardSummary {
  readonly mode: GuardMode | "unreadable";
  readonly days: Record<string, DayCounts>;
  readonly look: LookSummary;
}

export async function summary(home: string, now: number, back = 7): Promise<GuardSummary> {
  const days: Record<string, DayCounts> = {};
  for (let i = back - 1; i >= 0; i--) {
    const day = dayOf(now - i * 86_400_000);
    const steps = fs.lstatSync(stepsFile(home, day), { throwIfNoEntry: false })?.size ?? 0;
    days[day] = { steps, stopped: 0, wouldStop: 0, looked: 0, allowed: 0, ownCommands: 0, faults: 0 };
  }
  let stopped = 0;
  let passed = 0;
  const unanswered: Record<string, number> = {};
  for (const file of [`${guardLog(home)}.1`, guardLog(home)]) {
    for (const line of (readPrivate(file, 4 * 1024 * 1024) ?? "").split("\n")) {
      let l: GuardLine;
      try {
        l = JSON.parse(line) as GuardLine;
      } catch {
        continue;
      }
      const d = Number.isFinite(l?.t) ? days[dayOf(l.t)] : undefined;
      if (!d) continue;
      if (typeof l.look === "string") {
        if (l.look === "stop") stopped++;
        else if (l.look === "go") passed++;
        else unanswered[l.look] = (unanswered[l.look] ?? 0) + 1;
      }
      if (l.allowed) continue;
      if (l.v === "stop") d[l.mode === "stop" ? "stopped" : "wouldStop"]++;
      else if (l.v === "look") d.looked++;
      else if (l.v === "allow") d.allowed++;
      else if (l.v === "own") d.ownCommands++;
      else if (l.v === "error") d.faults++;
    }
  }
  const spend = await readSpend(home, Object.keys(days));
  const setting = readLook(home);
  return {
    mode: guardMode(home) ?? "unreadable", days,
    look: {
      on: !!setting, ...(setting ? { audience: setting.audience, model: setting.model, limitUsd: setting.dailyMicros / 1e6 } : {}),
      todayUsd: spend?.[dayOf(now)]?.usd ?? 0, days: spend, stopped, passed, unanswered,
    },
  };
}

function table(head: readonly string[], lines: readonly (readonly (string | number)[])[]): string {
  const all = [head, ...lines].map((l) => l.map(String));
  const width = head.map((_, i) => Math.max(...all.map((l) => l[i].length)));
  return all.map((l) => `  ${l.map((c, i) => (i ? c.padStart(width[i]) : c.padEnd(width[i]))).join("  ")}`).join("\n");
}

const MODE_TEXT: Readonly<Record<GuardSummary["mode"], string>> = {
  off: "The step guard is off.",
  watch: "The step guard is watching: it counts, and stops nothing.",
  stop: "The step guard is on: it refuses a step that looks harmful until you allow it.",
  unreadable: "The step guard's setting cannot be read, so it judges nothing. Set it again: align guard watch, stop or off.",
};

function statusText(s: GuardSummary): string {
  const days = Object.entries(s.days).filter(([, d]) => Object.values(d).some(Boolean));
  if (!days.length) return `${MODE_TEXT[s.mode]}\nNo steps judged in the last 7 days.\n${lookText(s.look)}`;
  return [
    MODE_TEXT[s.mode],
    table(["day (UTC)", "steps", "stopped", "would stop", "second look", "you allowed", "guard commands refused", "faults"],
      days.map(([day, d]) => [day, d.steps, d.stopped, d.wouldStop, d.looked, d.allowed, d.ownCommands, d.faults])),
    "\"You allowed\" counts the stops that were wrong in your eyes. A fault is a step that went on unjudged.",
    lookText(s.look),
  ].join("\n");
}

function replayText(r: import("./replay.ts").Replay): string {
  const apps = Object.entries(r.apps);
  const logs = `${r.logs} ${r.logs === 1 ? "log" : "logs"} read${r.unreadable ? `, ${r.unreadable} could not be` : ""}`;
  if (!apps.length) return `No tool calls of the last ${r.days} days found (${logs}).`;
  const of = (t: { steps: number; stop: number; look: number }) => [t.steps, t.stop, `${((100 * t.stop) / t.steps).toFixed(2)}%`, t.look];
  const head = ["steps", "would stop", "share", "second look"];
  return [
    `The last ${r.days} days, ${logs}:`,
    table(["app", ...head], apps.map(([a, t]) => [a, ...of(t)])),
    "",
    table(["day (UTC)", ...head], Object.entries(r.perDay).sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, t]) => [d, ...of(t)])),
    ...(Object.keys(r.reasons).length ? ["", table(["reason (a step can have three)", "would stop", "second look"],
      Object.entries(r.reasons).sort(([, a], [, b]) => b.stop - a.stop || b.look - a.look).map(([w, n]) => [w, n.stop, n.look]))] : []),
    "",
    "Files and scripts were read as they are now, not as they were then. OpenCode keeps no log Align reads.",
  ].join("\n");
}

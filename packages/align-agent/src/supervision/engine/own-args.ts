// How the Mission Control CLI reads the arguments of `align mode` and `align boundary` (locks-cli.ts parse) and of
// `align lane` (lane-cli.ts), and which
// `align` commands loosen a lock (D34). The mission guard's own-command matcher (engine/guard-text.ts) and the v3 gate
// (v3/gate.ts) both read a command line with this module, so a word that is an option's value (`--reason off`,
// `--terms remove`) is never read as the mode or the subcommand: the CLI consumes it as that option's value, and the
// command it runs only tightens. This module imports nothing, so every hook process can load it.

/**
 * The options `align mode` takes, by bare name: the single-value ones and the flags. locks-cli.ts modeCommand parses its
 * arguments with this table, and the matchers read a command line with it, so both read an option the same way. The CLI
 * takes one or two leading dashes (`-allow-docs` is `--allow-docs`), so both strip them before matching.
 */
export const MODE_OPTIONS: { readonly one: readonly string[]; readonly flags: readonly string[] } = Object.freeze({
  one: Object.freeze(["scope", "target", "ttl", "reason"]),
  flags: Object.freeze(["allow-docs", "no-protect-main", "allow-software-key"]),
});

/** The options `align boundary add` takes (locks-cli.ts boundaryAdd parses with this table). */
export const BOUNDARY_ADD_OPTIONS: { readonly one: readonly string[]; readonly many: readonly string[] } = Object.freeze({
  one: Object.freeze(["enforcement", "ttl", "soft-secrets"]),
  many: Object.freeze(["terms", "channels", "repos", "missions", "surfaces", "protected-branches", "rm-allow"]),
});

/**
 * The options `align lane` takes, by bare name (lane-cli.ts parses its arguments with this table): the single-value ones
 * and the flags. `unverified` (land) and `force` (drop) loosen a lane check, so the matchers look for them.
 */
export const LANE_OPTIONS: { readonly one: readonly string[]; readonly flags: readonly string[] } = Object.freeze({
  one: Object.freeze(["leases", "base", "mission", "ports", "verify"]),
  flags: Object.freeze(["all", "json", "unverified", "force", "allow-software-key"]),
});

/**
 * The positional words of `args` as locks-cli.ts parse reads them: a word that starts with "-" (other than "-" itself)
 * is an option, and an option named in `valued` without an inline `=value` takes the next word as its value, whatever
 * that word is. Any other option is read as a flag, so the word after it stays positional (the CLI refuses an unknown
 * option outright, so this reading only ever finds more positionals than the CLI would run).
 */
export function positionalWords(args: readonly string[], valued: readonly string[]): string[] {
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-") {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    if (eq < 0 && valued.includes(name)) i++;
  }
  return pos;
}

/** The options `align launch` and `align go` take that consume the next word as a value (launch-cli.ts). */
const LAUNCH_VALUE_OPTS: readonly string[] = Object.freeze([
  "harness", "recipe", "goal", "mission", "lane", "mode", "tier", "model", "effort",
  "budget-usd", "exec-mode", "with", "from-pr", "verify", "port", "name", "remote-name",
  "mcp-config", "workspace", "trust-recipe",
]);

/**
 * The Mission Control commands that loosen a lock, as the words after `align`. `fleet quiet-hours` (PR 5) is the range
 * form only: quiet hours keep notices off the person's screen; `off` shows more (the CLI still asks for a person for
 * both, locks-cli.ts quietHoursCommand). `mission failover --auto on` (PR 5) lets Align move a mission to another
 * harness, and spend there, with nobody asked; `--auto off` and a switch the person asks for now are not in the list.
 * `watch add --auto-heal` (PR 5) makes Align send its own forced message to a session and wake it when a check fails,
 * and opens the person's approval window; a watch without `--auto-heal`, `watch list` and `watch cancel` are not in
 * the list. `mission check` is the form with a command, which sets what lands a lane and always asks for the person's
 * key; without one it only prints. `update --post-pr` and `audit --post-pr` (PR 6) post a receipt to a GitHub pull request from the person's
 * own GitHub account: an outbound send an agent must not make in their name. Printing an update or a receipt without
 * --post-pr is not in the list. `clean --caches` and `clean --archive-to` (PR 6) delete folders, or pack and then
 * remove them, after the person approves the printed list; `clean --preview` only reads and is not in the list.
 * `remote allow-escalate on`, `afk`, `back`, `relay`, `go remote`, and `launch` with `--remote-control`,
 * `--exec-mode remote`, `--chrome`, `--cloud`, or `--trust-recipe` are human-only governed launch and autopilot commands.
 * `guard off`, `guard watch` and `guard allow` turn the step guard off, down or past one step; `guard look`
 * (on or off, not its status) decides whether suspicious steps are sent to a model, which costs money.
 */
export const LOCK_OWN = ["approve-action", "mission pass", "mission enable", "mission check", "mission failover --auto on", "mode off", "mode unrestricted", "boundary remove",
  "fleet call off", "fleet resume-all", "fleet quiet-hours", "remote slack setup", "remote allow-escalate on", "watch add --auto-heal", "lane land --unverified", "lane drop --force",
  "update --post-pr", "audit --post-pr", "clean --caches", "clean --archive-to",
  "afk", "back", "relay", "go remote", "launch --remote-control", "launch --exec-mode remote", "launch --chrome", "launch --cloud", "launch --trust-recipe",
  "guard off", "guard watch", "guard allow", "guard look"] as const;
export type LockOwn = (typeof LOCK_OWN)[number];

/** Match restricted human-only forms of `align launch` and `align go` (any flag spelling or order, stopping flags at `--`). */
function launchOwn(cmd: "launch" | "go", sub: readonly string[]): LockOwn | null {
  const pos: string[] = [];
  let hit: LockOwn | null = null;
  let recipeVal: string | null = null;
  for (let i = 0; i < sub.length; i++) {
    const a = sub[i];
    if (a === "--") {
      pos.push(...sub.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (name === "remote-control") hit ??= "launch --remote-control";
    else if (name === "chrome") hit ??= "launch --chrome";
    else if (name === "cloud") hit ??= "launch --cloud";
    else if (name === "trust-recipe") hit ??= "launch --trust-recipe";
    else if (name === "exec-mode") {
      const val = inline ?? sub[i + 1] ?? "";
      if (val.trim().toLowerCase() === "remote") hit ??= "launch --exec-mode remote";
    } else if (name === "recipe") {
      const val = inline ?? sub[i + 1] ?? "";
      recipeVal = val.trim().toLowerCase();
    }
    if (eq < 0 && LAUNCH_VALUE_OPTS.includes(name)) i++;
  }
  if (cmd === "go" && (pos[0]?.toLowerCase() === "remote" || recipeVal === "remote")) return "go remote";
  if (hit) return hit;
  if (recipeVal === "remote") return "launch --remote-control";
  return null;
}

/**
 * The Mission Control command these `align` arguments (the words after `align`) run that loosens a lock, or null. The
 * command word is the first word that is not an option. `mode` is read as locks-cli.ts modeCommand reads it: the first
 * positional after the option values are consumed (`align mode --scope repo off` is `mode off`; `align mode draft-only
 * --reason off` sets draft-only). `boundary` is read as boundaryCommand reads it: the subcommand is the word right after
 * `boundary`, so `align boundary add deny_outbound_terms --terms remove` adds a boundary. `fleet quiet-hours` counts
 * with any range after it, never with `off` or nothing. `mission failover` counts when it carries `--auto` (one or two
 * dashes, `--auto on` or `--auto=on`) with any value but `off`: the CLI takes only on or off there, so reading any
 * other value, or none, as on only errs toward denying. `watch` is read as watch-cli.ts watchCommand reads it: the
 * word right after `watch` is `add`, or an option (`align watch --pr 12 --auto-heal` is an add), and `--auto-heal` is
 * anywhere after it, with one or two dashes and with or without an inline value (read as the flag even where the CLI
 * would take it for another option's value or refuse it, which only errs toward denying). `lane` is read as lane-cli.ts
 * reads it: the subcommand is the first positional once LANE_OPTIONS values are consumed, and `--unverified` (land) or
 * `--force` (drop) anywhere after it, with one or two dashes and with or without an inline value (the CLI refuses a
 * value on a flag, so reading one as the flag only errs toward denying). `update` and `audit` count when `--post-pr`
 * is anywhere after them, with one or two dashes and with or without an inline value (`--post-pr 12`,
 * `--post-pr=12`, `-post-pr 12`); an option's value spelled `--post-pr` is read as the option too, which only errs
 * toward denying. `clean` counts when `--caches` or `--archive-to` is anywhere after it, with one or two dashes and with
 * or without an inline value (`--archive-to /x`, `--archive-to=/x`); `--caches` is named when both are given (the CLI
 * refuses that pair, so either name only errs toward denying). Pure.
 */
export function lockOwnCommand(args: readonly string[]): LockOwn | null {
  const at = args.findIndex((a) => !a.startsWith("-") || a === "-");
  if (at < 0) return null;
  const sub = args.slice(at + 1);
  const pos = args.filter((a) => !a.startsWith("-"));
  const a1 = pos[1];
  switch (args[at]) {
    case "approve-action":
      return "approve-action";
    case "mission":
      if (a1 === "enable") return "mission enable";
      if (a1 === "check" && pos.length > 3) return "mission check";
      if (a1 === "pass" && !pos.slice(2).some((x) => x === "off" || x === "status")) return "mission pass";
      if (a1 === "failover") {
        for (let i = 0; i < sub.length; i++) {
          const a = sub[i];
          if (!a.startsWith("-") || a === "-") continue;
          const eq = a.indexOf("=");
          if ((eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "") !== "auto") continue;
          if ((eq > 0 ? a.slice(eq + 1) : sub[i + 1]) !== "off") return "mission failover --auto on";
        }
      }
      return null;
    case "mode": {
      const word = (positionalWords(sub, MODE_OPTIONS.one)[0] ?? "").replace(/_/g, "-");
      return word === "off" ? "mode off" : word === "unrestricted" ? "mode unrestricted" : null;
    }
    case "boundary":
      return sub[0] === "remove" || sub[0] === "rm" ? "boundary remove" : null;
    case "fleet":
      if (a1 === "call" && pos.slice(2).includes("off")) return "fleet call off";
      if (a1 === "resume-all") return "fleet resume-all";
      // The range form, however it is spaced (`22:00-07:00`, `22:00 - 07:00`); `off` and a bare `quiet-hours` are not.
      if (a1 === "quiet-hours" && pos.length > 2 && pos.slice(2).join("") !== "off") return "fleet quiet-hours";
      return null;
    case "remote": {
      const rpos = sub.filter((a) => !a.startsWith("-"));
      if (rpos[0] === "slack" && rpos.slice(1).includes("setup")) return "remote slack setup";
      if ((rpos[0] === "allow-escalate" || rpos[0] === "allow_escalate") && rpos.slice(1).includes("on")) return "remote allow-escalate on";
      return null;
    }
    case "guard":
      if (a1 === "look") return pos[2] === "on" || pos[2] === "off" ? "guard look" : null;
      return a1 === "off" || a1 === "watch" || a1 === "allow" ? `guard ${a1}` : null;
    case "afk":
      return "afk";
    case "back":
      return "back";
    case "relay":
      return "relay";
    case "go":
    case "launch":
      return launchOwn(args[at] as "launch" | "go", sub);
    case "watch": {
      const first = sub[0] ?? "";
      if (first !== "add" && !(first.startsWith("-") && first !== "-")) return null;
      return sub.some((a) => a.startsWith("-") && a !== "-" && a.split("=")[0].replace(/^--?/, "") === "auto-heal") ? "watch add --auto-heal" : null;
    }
    case "lane": {
      const word = positionalWords(sub, LANE_OPTIONS.one)[0];
      const flag = (name: string) => sub.some((a) => a.startsWith("-") && a !== "-" && a.split("=")[0].replace(/^--?/, "") === name);
      if (word === "land" && flag("unverified")) return "lane land --unverified";
      if (word === "drop" && flag("force")) return "lane drop --force";
      return null;
    }
    case "update":
    case "audit":
      return sub.some((a) => a.startsWith("-") && a !== "-" && a.split("=")[0].replace(/^--?/, "") === "post-pr") ? `${args[at] as "update" | "audit"} --post-pr` : null;
    case "clean": {
      const flag = (name: string) => sub.some((a) => a.startsWith("-") && a !== "-" && a.split("=")[0].replace(/^--?/, "") === name);
      return flag("caches") ? "clean --caches" : flag("archive-to") ? "clean --archive-to" : null;
    }
    default:
      return null;
  }
}

/**
 * A Mission Control command that asks for the person's approval key only in some states, so lockOwnCommand cannot name
 * it from the words alone (R2-43). The mission guard in align-d looks the state up (mission-guard.ts signedByState) and,
 * while a lock holds, denies the command from an agent's shell as it denies the LOCK_OWN commands, so an agent cannot
 * open the person's approval window for it:
 * - `mission failover <mission id>` without `--auto` (`--auto on` is in LOCK_OWN, `--auto off` asks nothing): a Hold
 *   change, when that mission's newest failover is held (R1-23). A switch of a stop nobody answered asks nothing, and
 *   an agent may still make it (pr5.md).
 * - `watch cancel <watch id>`: a watch a person set, or one Align keeps on a cloud VM or a notebook (D46).
 * - `supervise control <json>` with action resume: a session the budget breaker paused (D27).
 * - `lane land [<name>] [--all]` without `--unverified` (`--unverified` is in LOCK_OWN): a lane whose landing a lock
 *   holds (modes.ts laneLandHold: the lane's mission, repository, workstream and owner session, the repository's other
 *   locked missions, and any session that may be running the command), for which lane-cli.ts asks for the key (R3-45).
 *   No name is the lane of the folder it runs in and `--all` the lanes of its repository, as lane-cli.ts reads them;
 *   either counts as any live lane when the call may run it in another folder (mission-guard.ts landingLanes, F1-40).
 * `id` is the target as written ("" when none is given, or the JSON cannot be read); the guard counts a target that is
 * not a literal id (a variable, a substitution, a glob, an escape: literalTarget) as any target, for every kind, which
 * only errs toward denying (R3-63). The hook clients' offline check (mission-lock.ts) reads no ledger, so it does not
 * deny these; the signed approval still holds.
 * `align lane create --verify` is not here: from an agent's shell it sets an agent-sourced check command (D37), the
 * approval window opens only when that shell passes the terminal check, and the command line does not show which; the
 * window names the command and the mission (Known limit 5). Pure.
 */
export type StateOwn = { readonly kind: "failover" | "watch_cancel" | "budget_resume" | "lane_land"; readonly id: string };

/**
 * Whether a target as written in a command line names one thing literally: not empty, and free of what the shell
 * expands or Align cannot read as written (`$`, a backtick, a glob `*`, `?` or `[`, a brace `{`, a backslash). A
 * target that is not counts as any target (stateOwnCommand, R3-63). Pure.
 */
export function literalTarget(id: string): boolean {
  return id !== "" && !/[$`*?[{\\]/.test(id);
}

export function stateOwnCommand(args: readonly string[]): StateOwn | null {
  const at = args.findIndex((a) => !a.startsWith("-") || a === "-");
  if (at < 0) return null;
  const flag = (name: string) => args.some((a) => a.startsWith("-") && a !== "-" && a.split("=")[0].replace(/^--?/, "") === name);
  const pos = positionalWords(args.slice(at + 1), ["to"]);
  switch (args[at]) {
    case "mission":
      return pos[0] === "failover" && !flag("auto") ? { kind: "failover", id: pos[1] ?? "" } : null;
    case "watch":
      return pos[0] === "cancel" ? { kind: "watch_cancel", id: pos[1] ?? "" } : null;
    case "lane": {
      const lane = positionalWords(args.slice(at + 1), LANE_OPTIONS.one);
      if (lane[0] !== "land" || flag("unverified")) return null;
      return { kind: "lane_land", id: flag("all") ? "" : (lane[1] ?? "") };
    }
    case "supervise": {
      if (pos[0] !== "control") return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(pos[1] ?? "");
      } catch {
        // Text Align cannot read as the JSON object (a substitution, a file read at run time): any session.
        return { kind: "budget_resume", id: "" };
      }
      const o = parsed as { action?: unknown; session_id?: unknown } | null;
      if (!o || typeof o !== "object" || o.action !== "resume") return null;
      return { kind: "budget_resume", id: typeof o.session_id === "string" ? o.session_id : "" };
    }
    default:
      return null;
  }
}

// ---- How a runner starts the align CLI (R3-67) --------------------------------------------------------------------------

/** Programs that run a script file named after their own options (`node --no-warnings dist/cli.js`, `deno run -A cli.ts`). */
export const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["node", "bun", "tsx", "deno"]);
/** The align CLI's script, by base name: `cli.js`, `cli.ts`, `align`, `align.mjs`. */
export const ALIGN_SCRIPT = /^(cli|align)(\.[cm]?[jt]s)?$/;
/** A script runner's options that take the next word as their value (when not written `--name=value`). */
const RUNNER_VALUES: ReadonlySet<string> = new Set([
  "--import", "-r", "--require", "--loader", "--experimental-loader", "--input-type", "-C", "--conditions", "--cwd", "--config", "-c",
  "--preload", "--env-file", "--import-map", "--tsconfig", "--title", "--watch-path", "--inspect-port", "--location", "--cert", "--lock",
]);
/** A script runner's options that run code given on the command line, not a script file: the script is not read past one. */
const RUNNER_EVAL = /^(?:-e|--eval|-p|--print)(?:=|$)/;
/** Subcommands of a script runner that come before its script (`deno run`, `bun run`, `tsx watch`). */
const RUNNER_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  deno: new Set(["run"]), bun: new Set(["run"]), tsx: new Set(["watch"]),
};

/** A word's base name as the runners' readers compare it: after the last `/` or `\`, lower case, `.exe` and the like dropped. */
function runnerBase(word: string): string {
  return word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/**
 * Where the align CLI's script is in the arguments of a script runner (`runner` is its base name), or -1: after the
 * runner's options (an option in RUNNER_VALUES with its value, any other option alone, `--`) and its subcommand (`deno
 * run`, `bun run`, `tsx watch`), the first word whose base name is ALIGN_SCRIPT. A word that is neither ends the
 * reading, unless it follows an option Align does not know without a `=` (it may be that option's value). An eval
 * option (`-e`, `--print`) ends it too. Pure. Shared by the mission guard's and the v3 gate's own-command readers
 * (engine/guard-text.ts programOf, v3/gate.ts ownCommand), so `node --no-warnings dist/cli.js mode off`, `node --import
 * tsx src/cli.ts mode off` and `deno run -A src/cli.ts mode off` are `align mode off` (R3-67). `strict`: a word read
 * only as an unknown option's possible value ends the reading too (-1), for a reader that exempts the CLI (F1-70).
 */
export function runnerScriptAt(runner: string, args: readonly string[], strict = false): number {
  if (!SCRIPT_RUNNERS.has(runner)) return -1;
  let j = args[0] !== undefined && RUNNER_SUBCOMMANDS[runner]?.has(args[0]) ? 1 : 0;
  let maybeValue = false;
  for (let guard = 0; guard < 64 && j < args.length; guard++) {
    const w = args[j];
    if (ALIGN_SCRIPT.test(runnerBase(w))) return j;
    if (RUNNER_EVAL.test(w)) return -1;
    if (w === "--") return args[j + 1] !== undefined && ALIGN_SCRIPT.test(runnerBase(args[j + 1])) ? j + 1 : -1;
    if (w.startsWith("-") && w !== "-") {
      const valued = !w.includes("=") && RUNNER_VALUES.has(w);
      maybeValue = !valued && !w.includes("=");
      j += valued ? 2 : 1;
      continue;
    }
    // `strict` (the tamper reader's exemption, F1-70): a word after an option Align does not know may be the script
    // the runner runs (`node --no-warnings /tmp/x.mjs cli.js`), so the CLI's script is not found past it.
    if (!maybeValue || strict) return -1;
    maybeValue = false;
    j++;
  }
  return -1;
}

/** Package runners that run a package's program: `npm exec|x`, `pnpm exec|dlx|run`, `yarn dlx|exec|run` or `yarn <bin>`, `bun x`. */
export const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["exec", "x"]), pnpm: new Set(["exec", "dlx", "x", "run"]), yarn: new Set(["dlx", "exec", "run"]), bun: new Set(["x"]),
};
/** A package runner's options that take the next word as their value (when not written `--name=value`). */
const PACKAGE_VALUES: ReadonlySet<string> = new Set([
  "-p", "--package", "-w", "--workspace", "--prefix", "-C", "--dir", "--filter", "-F", "--cwd", "--registry", "--cache", "--userconfig",
]);

/**
 * Where the program a package runner runs is in its arguments (`runner` is its base name), or -1 when the arguments
 * are not such a form: past the runner's own options, its subcommand (PACKAGE_SUBCOMMANDS; for yarn, any other first
 * word is the program, as `yarn <bin>` runs it), the subcommand's options (PACKAGE_VALUES with their values) and `--`.
 * Pure. The own-command readers treat these as wrappers, so `npm exec -- align mode off` and `pnpm dlx align mode off`
 * are `align mode off` (R3-67). The text of `npm exec -c '...'` is not read.
 */
export function packageRunnerAt(runner: string, args: readonly string[]): number {
  const subs = PACKAGE_SUBCOMMANDS[runner];
  if (!subs) return -1;
  const options = (from: number): number => {
    let j = from;
    for (let guard = 0; guard < 64 && j < args.length; guard++) {
      const w = args[j];
      if (w === "--") return j + 1;
      if (!w.startsWith("-") || w === "-") return j;
      j += !w.includes("=") && PACKAGE_VALUES.has(w) ? 2 : 1;
    }
    return j;
  };
  let j = options(0);
  const sub = args[j];
  if (sub === undefined) return -1;
  if (subs.has(sub)) j = options(j + 1);
  else if (runner !== "yarn") return -1;
  return j < args.length ? j : -1;
}

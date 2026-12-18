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

/**
 * The Mission Control commands that loosen a lock, as the words after `align`. `fleet quiet-hours` (PR 5) is the range
 * form only: quiet hours keep notices off the person's screen; `off` shows more (the CLI still asks for a person for
 * both, locks-cli.ts quietHoursCommand). `mission failover --auto on` (PR 5) lets Align move a mission to another
 * harness, and spend there, with nobody asked; `--auto off` and a switch the person asks for now are not in the list.
 * `watch add --auto-heal` (PR 5) makes Align send its own forced message to a session and wake it when a check fails,
 * and opens the person's approval window; a watch without `--auto-heal`, `watch list` and `watch cancel` are not in
 * the list. `update --post-pr` and `audit --post-pr` (PR 6) post a receipt to a GitHub pull request from the person's
 * own GitHub account: an outbound send an agent must not make in their name. Printing an update or a receipt without
 * --post-pr is not in the list. `clean --caches` and `clean --archive-to` (PR 6) delete folders, or pack and then
 * remove them, after the person approves the printed list; `clean --preview` only reads and is not in the list.
 */
export const LOCK_OWN = ["approve-action", "mission pass", "mission enable", "mission failover --auto on", "mode off", "mode unrestricted", "boundary remove",
  "fleet call off", "fleet resume-all", "fleet quiet-hours", "remote slack setup", "watch add --auto-heal", "lane land --unverified", "lane drop --force",
  "update --post-pr", "audit --post-pr", "clean --caches", "clean --archive-to"] as const;
export type LockOwn = (typeof LOCK_OWN)[number];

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
    case "remote":
      return a1 === "slack" && pos.slice(2).includes("setup") ? "remote slack setup" : null;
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

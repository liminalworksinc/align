// Mission Control command registry (D15). src/cli.ts imports this module for every command that reaches its Mission
// Control block (after `align supervise`, before the v3 commands and before ALIGN_HOME is opened), so it imports
// nothing at load time: each command module is imported only when its command runs.
//
// PR 1 commands: align audit, align clean --preview, align mission enable|disable|status, align focus. PR 2 adds
// align mission list|show|archive, align handoff and align audit --mission. PR 3 adds the lock commands align mode,
// align boundary, align fleet, align approve-action and align deny-action (locks-cli.ts; its LOCK_COMMANDS names the
// same five) and align mission pass (routed by mission-cli.ts). PR 4 adds align lane (lane-cli.ts) and the ledger view
// of align sent: src/cli.ts sends `align sent` or `align receipt` here as "sent" (actions-cli.ts sentCommand) when
// sentLedgerFlags finds a ledger flag (--external, --mission, --window, --pending), so `sent` is not in MC_COMMANDS.
// Plain `align sent` and every v3 flag stay the v3 receipt; with v3 off it first prints sentLedgerHint on stderr when
// the ledger holds sends. PR 5 adds align watch (watch-cli.ts), align remote (remote-cli.ts) and align mission
// failover (routed by mission-cli.ts). PR 6 adds align update (update-cli.ts), and align top and align open
// (ui-cli.ts), each with its help lines in commands/common.ts HELP.

import type { ServiceOff } from "./service-off.ts";

/** Where a command writes: whole chunks of text, newlines included. */
export interface McIo {
  out(text: string): void;
  err(text: string): void;
}

export const MC_COMMANDS: ReadonlySet<string> = new Set([
  "audit", "clean", "mission", "handoff", "focus", "mode", "boundary", "fleet", "approve-action", "deny-action", "lane", "watch", "remote",
  "top", "open", "update", "launch", "go", "attach", "relay", "afk", "back", "guard",
]);

/** The options that select the External Action Ledger view of `align sent` (D23). */
const SENT_LEDGER_FLAGS: ReadonlySet<string> = new Set(["--external", "--mission", "--window", "--pending"]);

/**
 * Whether these `align sent` arguments ask for the External Action Ledger (D23): any of --external, --mission,
 * --window or --pending (also as --name=value), before a "--". Plain `align sent` and every v3 flag (--show, --since,
 * --conversation, --share-card, --branch, --json alone) give false and stay the v3 receipt. Pure.
 */
export function sentLedgerFlags(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") return false;
    if (typeof a === "string" && SENT_LEDGER_FLAGS.has(a.split("=")[0])) return true;
  }
  return false;
}

/** Command-line words split by parseOptions: positionals, single-value options and flags, by bare name. */
export interface ParsedOptions {
  pos: string[];
  one: Map<string, string>;
  flags: Set<string>;
}

/**
 * Split a command's words the way the Mission Control commands read them: a word that starts with "-" (other than "-"
 * itself) is an option, with one or two dashes; an option in `spec.one` takes `=value` or the next word as its value,
 * whatever that word is; one in `spec.flags` takes none. An unknown option, a repeat, a missing value or a value on a
 * flag calls `fail` with one sentence (the caller makes it a usage error). Pure: this module imports nothing.
 */
export function parseOptions(args: readonly string[], spec: { one?: readonly string[]; flags?: readonly string[] }, fail: (message: string) => never): ParsedOptions {
  const out: ParsedOptions = { pos: [], one: new Map(), flags: new Set() };
  const shown = (a: string): string => a.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 40);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-") {
      out.pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (spec.flags?.includes(name)) {
      if (inline !== undefined) fail(`--${name} takes no value.`);
      if (out.flags.has(name)) fail(`--${name} was given twice.`);
      out.flags.add(name);
      continue;
    }
    if (!spec.one?.includes(name)) fail(`Unknown option ${shown(a)}.`);
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= args.length) fail(`--${name} needs a value.`);
      value = args[++i];
    }
    if (out.one.has(name)) fail(`--${name} was given twice.`);
    out.one.set(name, value);
  }
  return out;
}

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };

/** What the supervision environment no longer says, for the commands that need it. */
export interface McOptions {
  /**
   * The workspace agent's home (the caller's own ALIGN_HOME, default ~/.align). supervisionEnv replaces ALIGN_HOME with
   * the supervision home, so a command that reads the workspace's stops and holds before it pushes to a session
   * (align mission failover) is given the real one here, as align-d is (supervision/cli.ts).
   */
  workspaceHome?: string;
}

/**
 * Run one Mission Control command as the real CLI does: `parentEnv` is the caller's own environment. The command gets
 * the supervision environment (supervisionEnv), and the workspace home is read from `parentEnv` before that
 * environment replaces ALIGN_HOME. Everything is imported here, on use.
 */
export async function mcMain(cmd: string, argv: readonly string[], parentEnv: NodeJS.ProcessEnv, io: McIo = defaultIo): Promise<number> {
  const [{ supervisionEnv }, { resolvePaths }, path] = await Promise.all([import("./cli.ts"), import("../paths.ts"), import("node:path")]);
  return mcCommand(cmd, argv, supervisionEnv(parentEnv), io, { workspaceHome: path.resolve(resolvePaths(parentEnv).alignHome) });
}

/**
 * Commands that print what align-d recorded, or decide by it: while it is off they say so first, on stderr, and in what
 * they print for others to read. What would act on the record (land a lane, post a receipt) is refused.
 */
function readsRecord(cmd: string, argv: readonly string[]): boolean {
  if (argv.includes("--help") || argv.includes("-h")) return false;
  if (cmd === "mission") return argv[0] === "list" || argv[0] === "show";
  if (cmd === "lane") return argv[0] === "list" || argv[0] === "land";
  return cmd === "audit" || cmd === "handoff" || cmd === "sent" || cmd === "update";
}

/**
 * Run one Mission Control command with the supervision environment (supervisionEnv: ALIGN_HOME is the supervision
 * home). Returns the exit code. A command that stops with McStop (for example the person check) prints
 * "align: <message> <hint>" on stderr and returns its code; any other error is thrown to the caller.
 */
export async function mcCommand(cmd: string, argv: readonly string[], env: NodeJS.ProcessEnv, io: McIo = defaultIo, opts: McOptions = {}): Promise<number> {
  try {
    let off: ServiceOff | null = null;
    if (readsRecord(cmd, argv)) {
      const [{ KNEW_AUDIT, serviceOff, serviceOffText }, { layout }] = await Promise.all([import("./service-off.ts"), import("./paths.ts")]);
      off = await serviceOff(layout(env.ALIGN_HOME).home);
      if (off) io.err(`${serviceOffText(off, Date.now(), ...(cmd === "audit" ? [KNEW_AUDIT] : []))}\n`);
    }
    switch (cmd) {
      case "audit": {
        const { auditCommand } = await import("./audit-cli.ts");
        return await auditCommand([...argv], env, { io, serviceOff: off });
      }
      case "clean": {
        const { cleanCommand } = await import("./clean-cli.ts");
        return await cleanCommand([...argv], env, { io });
      }
      case "mission": {
        const { missionCommand } = await import("./mission-cli.ts");
        return await missionCommand(argv, env, { io, serviceOff: off, ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "handoff": {
        const { handoffCommand } = await import("./mission-cli.ts");
        return await handoffCommand(argv, env, { io, serviceOff: off });
      }
      case "focus": {
        const { focusCommand } = await import("./focus-cli.ts");
        return await focusCommand(argv, env, { io });
      }
      case "lane": {
        const { laneCommand } = await import("./lane-cli.ts");
        return await laneCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), serviceOff: off });
      }
      case "sent": {
        const { sentCommand } = await import("./actions-cli.ts");
        return await sentCommand(argv, env, { io, serviceOff: off });
      }
      case "watch": {
        const { watchCommand } = await import("./watch-cli.ts");
        return await watchCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t) });
      }
      case "remote": {
        const { remoteCommand } = await import("./remote-cli.ts");
        return await remoteCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t) });
      }
      case "update": {
        const { updateCommand } = await import("./update-cli.ts");
        return await updateCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), serviceOff: off });
      }
      case "top": {
        const { topCommand } = await import("./ui-cli.ts");
        // With the default io align top uses the real terminal (process.stdout and process.stdin). With another io it
        // writes there as to a pipe: one snapshot, or the JSON.
        const own = io === defaultIo ? {} : { out: (t: string) => io.out(t), err: (t: string) => io.err(t) };
        return await topCommand(argv, env, { ...own, ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "open": {
        const { openCommand } = await import("./ui-cli.ts");
        return await openCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "launch": {
        const { launchCommand } = await import("./launch-cli.ts");
        return await launchCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "go": {
        const { goCommand } = await import("./launch-cli.ts");
        return await goCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "attach": {
        const { attachCommand } = await import("./launch-cli.ts");
        return await attachCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "relay": {
        const { relayCommand } = await import("./relay-afk-cli.ts");
        return await relayCommand(argv, env, { io, ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "afk": {
        const { afkCommand } = await import("./relay-afk-cli.ts");
        return await afkCommand(argv, env, { io, ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "back": {
        const { backCommand } = await import("./relay-afk-cli.ts");
        return await backCommand(argv, env, { io, ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "guard": {
        const { guardCommand } = await import("./step-guard/cli.ts");
        return await guardCommand(argv, env, { io, ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      case "mode":
      case "boundary":
      case "fleet":
      case "approve-action":
      case "deny-action": {
        const { locksCommand } = await import("./locks-cli.ts");
        return await locksCommand(cmd, argv, env, { out: (t) => io.out(t), err: (t) => io.err(t), ...(opts.workspaceHome ? { workspaceHome: opts.workspaceHome } : {}) });
      }
      default:
        io.err(`align: unknown command "${cmd.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 40)}"\n`);
        return 2;
    }
  } catch (err) {
    // Loaded only here, so a command that runs normally never loads the person check's imports.
    const { McStop } = await import("./mc-person.ts");
    if (err instanceof McStop) {
      io.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n`);
      return err.code;
    }
    const [{ ledgerErrorText }, { layout }] = await Promise.all([import("./install/replace-ledger.ts"), import("./paths.ts")]);
    throw ledgerErrorText(err, layout(env.ALIGN_HOME).db);
  }
}

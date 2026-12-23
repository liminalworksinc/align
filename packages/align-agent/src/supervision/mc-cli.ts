// Mission Control command registry (D15). src/cli.ts imports this module for every command that reaches its Mission
// Control block (after `align supervise`, before the v3 commands and before ALIGN_HOME is opened), so it imports
// nothing at load time: each command module is imported only when its command runs.
//
// Commands: align audit, align mission enable|disable|status|list|show|archive|pass, align handoff, align focus and the
// lock commands align mode, align boundary, align fleet, align approve-action and align deny-action (locks-cli.ts; its
// LOCK_COMMANDS names the same five; align mission pass is routed by mission-cli.ts).

/** Where a command writes: whole chunks of text, newlines included. */
export interface McIo {
  out(text: string): void;
  err(text: string): void;
}

export const MC_COMMANDS: ReadonlySet<string> = new Set([
  "audit", "mission", "handoff", "focus", "mode", "boundary", "fleet", "approve-action", "deny-action",
]);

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

/**
 * Run one Mission Control command as the real CLI does: `parentEnv` is the caller's own environment. The command gets
 * the supervision environment (supervisionEnv). Everything is imported here, on use.
 */
export async function mcMain(cmd: string, argv: readonly string[], parentEnv: NodeJS.ProcessEnv, io: McIo = defaultIo): Promise<number> {
  const { supervisionEnv } = await import("./cli.ts");
  return mcCommand(cmd, argv, supervisionEnv(parentEnv), io);
}

/**
 * Run one Mission Control command with the supervision environment (supervisionEnv: ALIGN_HOME is the supervision
 * home). Returns the exit code. A command that stops with McStop (for example the person check) prints
 * "align: <message> <hint>" on stderr and returns its code; any other error is thrown to the caller.
 */
export async function mcCommand(cmd: string, argv: readonly string[], env: NodeJS.ProcessEnv, io: McIo = defaultIo): Promise<number> {
  try {
    switch (cmd) {
      case "audit": {
        const { auditCommand } = await import("./audit-cli.ts");
        return await auditCommand([...argv], env, { io });
      }
      case "mission": {
        const { missionCommand } = await import("./mission-cli.ts");
        return await missionCommand(argv, env, { io });
      }
      case "handoff": {
        const { handoffCommand } = await import("./mission-cli.ts");
        return await handoffCommand(argv, env, { io });
      }
      case "focus": {
        const { focusCommand } = await import("./focus-cli.ts");
        return await focusCommand(argv, env, { io });
      }
      case "mode":
      case "boundary":
      case "fleet":
      case "approve-action":
      case "deny-action": {
        const { locksCommand } = await import("./locks-cli.ts");
        return await locksCommand(cmd, argv, env, { out: (t) => io.out(t), err: (t) => io.err(t) });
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
    throw err;
  }
}

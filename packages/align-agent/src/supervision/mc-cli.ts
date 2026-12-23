// Mission Control command registry (D15). src/cli.ts imports this module for every command that reaches its Mission
// Control block (after `align supervise`, before the v3 commands and before ALIGN_HOME is opened), so it imports
// nothing at load time: each command module is imported only when its command runs.
//
// Commands: align audit and align focus.

/** Where a command writes: whole chunks of text, newlines included. */
export interface McIo {
  out(text: string): void;
  err(text: string): void;
}

export const MC_COMMANDS: ReadonlySet<string> = new Set(["audit", "focus"]);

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
   * the supervision home, so a command that needs the workspace's own folder is given the real one here.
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
 * Run one Mission Control command with the supervision environment (supervisionEnv: ALIGN_HOME is the supervision
 * home). Returns the exit code. A command that stops with McStop (for example the person check) prints
 * "align: <message> <hint>" on stderr and returns its code; any other error is thrown to the caller.
 */
export async function mcCommand(cmd: string, argv: readonly string[], env: NodeJS.ProcessEnv, io: McIo = defaultIo, opts: McOptions = {}): Promise<number> {
  try {
    switch (cmd) {
      case "audit": {
        const { auditCommand } = await import("./audit-cli.ts");
        return await auditCommand([...argv], env, { io });
      }
      case "focus": {
        const { focusCommand } = await import("./focus-cli.ts");
        return await focusCommand(argv, env, { io });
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

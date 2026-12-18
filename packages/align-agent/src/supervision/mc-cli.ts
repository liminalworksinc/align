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
// the ledger holds sends.

/** Where a command writes: whole chunks of text, newlines included. */
export interface McIo {
  out(text: string): void;
  err(text: string): void;
}

export const MC_COMMANDS: ReadonlySet<string> = new Set([
  "audit", "clean", "mission", "handoff", "focus", "mode", "boundary", "fleet", "approve-action", "deny-action", "lane",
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

const defaultIo: McIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };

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
      case "clean": {
        const { cleanCommand } = await import("./clean-cli.ts");
        return await cleanCommand([...argv], env, { io });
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
      case "lane": {
        const { laneCommand } = await import("./lane-cli.ts");
        return await laneCommand(argv, env, { out: (t) => io.out(t), err: (t) => io.err(t) });
      }
      case "sent": {
        const { sentCommand } = await import("./actions-cli.ts");
        return await sentCommand(argv, env, { io });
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

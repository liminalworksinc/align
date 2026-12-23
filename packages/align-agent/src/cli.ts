#!/usr/bin/env node
// `align` CLI dispatcher. Works offline for local metering; server features need `align login`.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildOf, hooksBuildDiffers, hooksBuildWords, selfBuild, supersededWords } from "./build.ts";
import { openCtx } from "./context.ts";
import { measureCommand } from "./measure.ts";
import { MIN_NODE, unsupportedNode } from "./node-version.ts";
import { resolvePaths } from "./paths.ts";
import { diskFull } from "./shared/fsx.ts";
import { VERSION } from "./version.ts";
import { cmdAsk } from "./commands/ask.ts";
import {
  cmdDoctor,
  cmdInstall,
  cmdLogin,
  cmdLogout,
  cmdStart,
  cmdStatus,
  cmdSync,
  cmdUninstall,
  deviceTag,
  installLines,
  takePairingNote,
} from "./commands/auth.ts";
import { ADVANCED_HELP, commandHelp, distDir, err, HELP, out, personPresent, UsageError } from "./commands/common.ts";
import { cmdConfig, cmdDataSharing, cmdLatch, cmdQuestions, cmdRequests } from "./commands/governance.ts";
import { cmdAnalysis, cmdAsks, cmdExcerpt, cmdGoals, cmdSessions, cmdTeam } from "./commands/sessions.ts";
import { cmdBind, cmdDeleteHistory, cmdRules, cmdShare, cmdStopSharing } from "./commands/sharing.ts";
import { cmdStamp } from "./commands/stamp.ts";
import { cmdAllocation, cmdBudget, cmdSteering, gapWords } from "./commands/spend.ts";
import { cleanTerminal } from "./supervision/terminal-text.ts";

export { deviceTag, gapWords };

export const TOP_LEVEL_V3_COMMANDS = new Set([
  "on", "off", "pause", "resume", "limit",
  "sent", "receipt", "undo",
  "permissions", "revoke",
  "inbox", "approve", "decline", "withdraw", "drafts",
  "sandbox",
]);

const ASK_HELP_LINES = [
  "  align ask <email> [--change | --message] [--workspace <name|id>] [--files <path> --files <path>...] <summary>",
  "                               make a link (/app/h/<token>) to a review, a change or a message for one person;",
  "                               the Align server gets the summary now, and anyone who has the link can read it;",
  "                               the files stay on this computer until the link is accepted",
].join("\n");

const SHARE_CARD_HELP_LINES = [
  "  align sent --share-card [sha256] [--branch [name]]",
  "                               print a copy-ready, zero-code Markdown PR safety receipt",
].join("\n");

const CLI_HELP = (() => {
  let text = HELP;
  const inboxLine = "  align inbox [<id>] [--json]";
  const inboxIdx = text.indexOf(inboxLine);
  if (inboxIdx >= 0) {
    text = `${text.slice(0, inboxIdx)}${ASK_HELP_LINES}\n${text.slice(inboxIdx)}`;
  } else {
    text = `${text}\n${ASK_HELP_LINES}`;
  }
  const showLine = "  align sent --show <sha256>   print the exact bytes of one transfer";
  if (text.includes(showLine)) {
    text = text.replace(showLine, `${showLine}\n${SHARE_CARD_HELP_LINES}`);
  }
  return text;
})();

const ALIASES: Record<string, string> = { pod: "team", receipt: "sent", revoke: "permissions" };

/** One command's own lines of the help. */
export function helpForCommand(name: string): string {
  const cmd = ALIASES[name] ?? name;
  if (cmd === "ask") return ASK_HELP_LINES;
  const base = commandHelp(cmd);
  if (cmd === "sent" && !base.includes("--share-card")) {
    return `${base}\n${SHARE_CARD_HELP_LINES}`;
  }
  return base;
}

/** A custom adapter's tool call on a Node too old to check it: refused where a block rule could cover it. */
async function denyOnOldNode(args: string[], why: string): Promise<boolean> {
  const [{ denyUnreadCall }, { uncheckedOnOldNode }, { supervisionEnv }, { resolvePaths }] = await Promise.all([
    import("./supervision/adapters/unread-call.ts"), import("./supervision/block-rules.ts"), import("./supervision/cli.ts"), import("./paths.ts"),
  ]);
  const at = args.indexOf("--home");
  const home = supervisionEnv(at < 0 ? process.env : { ...process.env, ALIGN_SUPERVISION_HOME: args[at + 1] }).ALIGN_HOME!;
  const fix = `Install Node ${MIN_NODE} or later, then run \`align install\` with it.`;
  return denyUnreadCall(home, resolvePaths(process.env).home, args, uncheckedOnOldNode(why, fix));
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(CLI_HELP);
  if (cmd === "advanced") return out(ADVANCED_HELP);
  if (cmd === "--version" || cmd === "version") return out(VERSION);
  // `align <command> --help` (before any `--`): that command's lines of the help, never "no session matches".
  const opts = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (cmd !== "supervise" && cmd !== "v3" && (opts.includes("--help") || opts.includes("-h"))) return out(helpForCommand(cmd));
  // One clear message on an unsupported Node, before anything else runs (and before node:sqlite loads).
  const old = unsupportedNode(process.env);
  if (old) {
    if (cmd === "supervise" && rest[0] === "adapter-hook" && await denyOnOldNode(rest.slice(1), old)) return;
    process.exitCode = 1;
    return err(`align: ${old}. Install Node ${MIN_NODE} or later, then run \`align install\` with it so the hooks use it too.`);
  }
  if (cmd === "supervise" || cmd === "brief") {
    const { supervise } = await import("./supervision/cli.ts");
    const code = await supervise(cmd === "brief" ? argv : rest);
    if (code) process.exitCode = code;
    return;
  }
  // Mission Control commands (align audit, clean, mission, handoff, focus, lane, ...) keep their state in the
  // supervision directory and, like the v3 commands below, never create ALIGN_HOME. The registry module is tiny; each
  // command loads on use. `align sent` (or its alias `align receipt`) with a ledger flag (--external, --mission,
  // --window, --pending) is the External Action Ledger (D23); plain `align sent` and every v3 flag stay the v3 receipt
  // below.
  const { MC_COMMANDS, sentLedgerFlags } = await import("./supervision/mc-cli.ts");
  const ledgerView = (cmd === "sent" || cmd === "receipt") && sentLedgerFlags(rest);
  // Plain audit retains the session report. Spending and mission filters select the local ledger.
  const spendAudit = cmd === "audit" && rest.some((arg) => /^(?:--spend|--cold|--pr-receipt|--rubric|--(?:window|mission)(?:=.*)?)$/.test(arg));
  if ((cmd !== "audit" && MC_COMMANDS.has(cmd)) || spendAudit || ledgerView) {
    // mcMain gives the command the supervision environment, and the workspace home from this process's own.
    const { mcMain } = await import("./supervision/mc-cli.ts");
    const code = await mcMain(ledgerView ? "sent" : cmd, spendAudit ? rest.filter((arg) => arg !== "--spend") : rest, process.env);
    if (code) process.exitCode = code;
    return;
  }
  // Top-level Align controls (and backwards-compatible `align v3 ...` alias) keep their state in the supervision
  // directory, the one the local background service serves.
  if (cmd === "v3" || TOP_LEVEL_V3_COMMANDS.has(cmd)) {
    const { supervisionEnv } = await import("./supervision/cli.ts");
    const supEnv = supervisionEnv(process.env);
    if (cmd === "sent" || cmd === "receipt") {
      // With v3 off, plain `align sent` only says Align is not on; when Mission Control recorded sends, one stderr line
      // first names the ledger view. stdout and the exit code stay the v3 receipt's.
      const { sentLedgerHint } = await import("./supervision/actions-cli.ts");
      const hint = sentLedgerHint(supEnv);
      if (hint) process.stderr.write(`${hint}\n`);
    }
    const { v3Command } = await import("./supervision/v3/cli.ts");
    const code = await v3Command(cmd === "v3" ? rest : [cmd, ...rest], supEnv, {
      workspaceHome: resolvePaths(process.env).alignHome,
      personPresent: personPresent(),
    });
    if (code) process.exitCode = code;
    return;
  }
  // `align audit` reads session logs in place and prints counts: no workspace, no network, nothing written.
  if (cmd === "audit") {
    const { auditCommand } = await import("./audit/cli.ts");
    const code = await auditCommand(rest, process.env);
    if (code) process.exitCode = code;
    return;
  }
  // `align start` locates and launches the local Align web app without creating ALIGN_HOME.
  if (cmd === "start") return await cmdStart(rest, process.env);
  // `align doctor` inspects all 3 local state stores read-only unless `--fix` is passed.
  if (cmd === "doctor") return await cmdDoctor(process.env, rest);
  // `align install --dry-run` writes nothing, not even ALIGN_HOME.
  if (cmd === "install" && opts.includes("--dry-run")) return installLines(resolvePaths(process.env), process.env, rest);
  const ctx = openCtx(process.env);
  try {
    if (cmd !== "login" && cmd !== "status" && !rest.includes("--hook")) {
      const note = takePairingNote(ctx);
      if (note) err(`align: ${note}`);
    }
    if (cmd !== "install" && cmd !== "uninstall" && cmd !== "doctor" && !rest.includes("--hook")) {
      const differs = hooksBuildDiffers(ctx.home, distDir());
      if (differs) err(`align: ${hooksBuildWords(differs, buildOf(distDir()))}`);
    }
    if (ctx.superseded && cmd !== "doctor") {
      const words = supersededWords(ctx.superseded, selfBuild());
      if (rest.includes("--hook")) ctx.log(words);
      else err(`align: ${words}`);
    }
    switch (cmd) {
      case "login":
        return await cmdLogin(ctx, rest);
      case "logout":
        return await cmdLogout(ctx);
      case "status":
        return await cmdStatus(ctx, rest);
      case "sessions":
        return await cmdSessions(ctx, rest);
      case "goals":
        return await cmdGoals(ctx, rest);
      case "share":
        return await cmdShare(ctx, rest);
      case "stop-sharing":
      case "unshare":
        return await cmdStopSharing(ctx, rest, cmd);
      case "delete-history":
        return await cmdDeleteHistory(ctx, rest);
      case "bind":
        return await cmdBind(ctx, rest);
      case "rules":
        return await cmdRules(ctx);
      case "team":
      case "pod":
        return await cmdTeam(ctx, rest);
      case "measure":
        return out(await measureCommand(ctx, rest));
      case "ask":
        await cmdAsk(ctx, rest);
        return;
      case "asks":
        return await cmdAsks(ctx, rest);
      case "data-sharing":
        return await cmdDataSharing(ctx, rest);
      case "excerpt":
        return await cmdExcerpt(ctx, rest);
      case "analysis":
        return await cmdAnalysis(ctx, rest);
      case "config":
        return await cmdConfig(ctx, rest);
      case "latch":
        return await cmdLatch(ctx, rest);
      case "allocation":
        return await cmdAllocation(ctx, rest);
      case "steering":
        return await cmdSteering(ctx, rest);
      case "budget":
        return await cmdBudget(ctx, rest[0] === "request" ? rest.slice(1) : rest, rest[0] === "request");
      case "requests":
        return await cmdRequests(ctx, rest);
      case "questions":
        return await cmdQuestions(ctx, rest);
      case "install":
        return await cmdInstall(ctx, rest);
      case "uninstall":
        return await cmdUninstall(ctx, rest);
      case "sync":
        return await cmdSync(ctx, rest);
      case "stamp":
        return cmdStamp(ctx, rest);
      default:
        throw new UsageError(`unknown command "${cmd}"\n\n${CLI_HELP}`);
    }
  } finally {
    try {
      if (cmd !== "uninstall") ctx.db.close();
    } catch {
      /* closed */
    }
  }
}

/** Output a program reads byte for byte: the MCP server's messages, and one transfer's bytes sent to a file or a pipe. */
function exactOutput(argv: string[]): boolean {
  return (argv[0] === "supervise" && argv[1] === "mcp-stdio") || (argv.includes("--show") && !process.stdout.isTTY);
}

/** One `align` command as a person runs it: what it prints is cleaned for the terminal, and an error is one line. */
export async function runCli(argv: string[]): Promise<void> {
  cleanTerminal(process.stderr, ...(exactOutput(argv) ? [] : [process.stdout]));
  try {
    await main(argv);
  } catch (e) {
    const why = (e as Error).message;
    const full = !(e instanceof UsageError) && diskFull(resolvePaths(process.env).alignHome);
    err(full ? `align: this computer's disk is full, so Align could not finish (${why}). Free some disk space, then run this again.` : `align: ${why}`);
    process.exitCode = e instanceof UsageError ? 2 : 1;
  }
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1] || "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
      throw e;
    });
  }
  void runCli(process.argv.slice(2));
}

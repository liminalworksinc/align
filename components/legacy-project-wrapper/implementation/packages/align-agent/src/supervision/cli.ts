#!/usr/bin/env node
// align: up | install | doctor | brief | project | retention | compact | uninstall | mcp-stdio | version
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths } from "../paths.ts";
import { briefCommand, projectCommand } from "./brief-cli.ts";
import { startDaemon } from "./daemon.ts";
import { doctor, formatChecks } from "./install/doctor.ts";
import { layout } from "./paths.ts";
import { VERSION } from "./version.ts";

const USAGE = `usage: align supervise <command>

  up [--guardrails] [--steering] [--wake] [--proxy] [--otlp]
                             run the local supervisor in the foreground
  install --dry-run          inspect the existing supervision install and ledger
  install --retire-legacy    save a recovery journal and retire a previous standalone installation
  install [--no-mcp] [--guardrails] [--steering] [--wake] [--proxy] [--otlp] [--start]
                             install local service and MCP; start only with --start
  uninstall                  remove stopped supervision; retain its ledger
  rollback-legacy            restore a retired installation after stopping supervision
  doctor                     check Node, Align background service, the database, MCP and every installed hook
  brief [--window 2h|24h|7d|30d] [--group-by project|workstream|repo|harness] [--json]
                             what is going on: what changed since your last brief, attention items, one block per project
  project list|assign|create|merge
                             see and correct which project each workstream belongs to (align supervise project for details)
  guardrail list|add|remove|check [json]
                             manage local rules from the terminal
  steer <json>               queue a local steering message for a session or workstream
  wake <message-id>          attempt delivery of one queued message through its harness
  control <json>             pause, resume or cancel a session's queued steering
  bridge status              show local journal counts (no worker or transport starts)
  bridge relay --policy <absolute-path>
                             run the local metadata relay in the foreground
  retention status           raw-event retention windows, rows per class, and where raw history is complete from
  compact                    checkpoint the write-ahead log and rewrite the database to return free space
  mcp-stdio                  stdio MCP shim for clients without HTTP MCP support
  adapter-hook <id> <event>  send a mapped custom hook event from stdin
  ingress-url <target>       print a private URL for anthropic, openai, google or otlp
  version
`;
const ACTIVE_FLAGS = ["--guardrails", "--steering", "--wake", "--proxy", "--otlp"];

function physicalPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    return path.join(physicalPath(parent), path.basename(file));
  }
}

function inside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..");
}

export function supervisionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const workspace = resolvePaths(env);
  const directory = physicalPath(path.resolve(env.ALIGN_SUPERVISION_HOME || path.join(workspace.home, ".align-local")));
  for (const workspaceHome of [workspace.alignHome, path.join(workspace.home, ".align")]) {
    const resolved = physicalPath(path.resolve(workspaceHome));
    if (inside(resolved, directory) || inside(directory, resolved)) {
      throw new Error("Supervision needs a directory outside the workspace agent's directory. Set ALIGN_SUPERVISION_HOME.");
    }
  }
  for (const file of ["device_key", "device_secret", "credentials.json"]) {
    if (fs.existsSync(path.join(directory, file))) {
      throw new Error("The supervision directory contains workspace credentials. Set ALIGN_SUPERVISION_HOME.");
    }
  }
  return { ...env, ALIGN_HOME: directory };
}

export async function supervise(argv: string[], parentEnv: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || ["help", "--help", "-h"].includes(cmd) || rest.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cmd === "version" || cmd === "--version") {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  const hasHome = rest.at(-2) === "--home" && (cmd === "up" || cmd === "mcp-stdio" || cmd === "adapter-hook");
  const explicitHome = hasHome ? rest.splice(-2)[1] : undefined;
  const env = supervisionEnv(explicitHome ? { ...parentEnv, ALIGN_SUPERVISION_HOME: explicitHome } : parentEnv);
  const lay = layout(env.ALIGN_HOME);
  if (cmd === "bridge") {
    const state = path.join(lay.home, "coordination");
    if (rest.length === 1 && rest[0] === "status") {
      const { bridgeStatus } = await import("./coordination/journal.ts");
      process.stdout.write(JSON.stringify(bridgeStatus(state)) + "\n");
      return 0;
    }
    if (rest.length !== 3 || rest[0] !== "relay" || rest[1] !== "--policy" || !path.isAbsolute(rest[2])) {
      throw new Error("Usage: align supervise bridge status | bridge relay --policy <absolute-path>");
    }
    const { BridgeRelay } = await import("./coordination/relay.ts");
    // Do not create or reuse a coordination directory under a shared supervision directory.
    const { privateDirectory } = await import("./coordination/worktree.ts");
    privateDirectory(lay.home);
    const relay = new BridgeRelay(rest[2], state);
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try { await relay.run(abort.signal); }
    finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await relay.close();
    }
    return 0;
  }
  const workspaceHome = path.resolve(resolvePaths(parentEnv).alignHome);
  const ingress = { proxy: rest.includes("--proxy"), otlp: rest.includes("--otlp") };
  switch (cmd) {
    case "install": {
      const { previewUpgrade, retireLegacyRegistrations } = await import("./install/upgrade.ts");
      if (rest.length === 1 && rest[0] === "--dry-run") {
        process.stdout.write(JSON.stringify(previewUpgrade(lay.home, env), null, 2) + "\n");
      } else if (rest.length === 1 && rest[0] === "--retire-legacy") {
        const count = retireLegacyRegistrations(lay.home, env);
        process.stdout.write("Retired " + count + " recorded legacy files. The supervision ledger stays in " + lay.home + "\n");
      } else {
        if (rest.some((flag) => !["--start", "--no-mcp", ...ACTIVE_FLAGS].includes(flag))) {
          throw new Error("Usage: align supervise install [--no-mcp] [--guardrails] [--steering] [--wake] [--proxy] [--otlp] [--start] or --dry-run or --retire-legacy");
        }
        const { installUnified } = await import("./install/unified.ts");
        const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const lines = await installUnified(lay.home, env, dist, {
          mcp: !rest.includes("--no-mcp"), start: rest.includes("--start"),
          guardrails: rest.includes("--guardrails"), steering: rest.includes("--steering"), wake: rest.includes("--wake"), workspaceHome, ingress,
        });
        process.stdout.write(lines.join("\n") + "\n");
      }
      return 0;
    }
    case "uninstall": {
      if (rest.length) throw new Error("Usage: align supervise uninstall");
      const { uninstallUnified } = await import("./install/unified.ts");
      await uninstallUnified(lay.home, env);
      process.stdout.write("Supervision registrations removed. The ledger stays in " + lay.home + "\n");
      return 0;
    }
    case "rollback-legacy": {
      if (rest.length) throw new Error("Usage: align supervise rollback-legacy");
      const { restoreLegacyRegistrations } = await import("./install/upgrade.ts");
      const count = restoreLegacyRegistrations(lay.home, env);
      process.stdout.write("Restored " + count + " recorded legacy files.\n");
      return 0;
    }
    case "up": {
      if (rest.some((flag) => !ACTIVE_FLAGS.includes(flag))) throw new Error("Usage: align supervise up [--guardrails] [--steering] [--wake] [--proxy] [--otlp]");
      const d = await startDaemon({
        home: lay.home, env, privateSocket: true, workspaceHome, ingress,
        guardrails: rest.includes("--guardrails"), steering: rest.includes("--steering"), enableWake: rest.includes("--wake"),
      });
      process.stdout.write("Align supervision is listening at " + lay.socket + "\n");
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          void d.close().then(resolve, reject);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }
    case "brief":
      return await briefCommand(rest, env, lay.socket);
    case "project":
      return await projectCommand(rest, env, undefined, lay.socket);
    case "wake": {
      const { wakeMessage } = await import("./wake-cli.ts");
      const receipt = await wakeMessage(lay.socket, rest);
      process.stdout.write(JSON.stringify(receipt) + "\n");
      return 0;
    }
    case "adapter-hook": {
      const { adapterHook } = await import("./adapters/hook-cli.ts");
      await adapterHook(lay.home, resolvePaths(parentEnv).home, rest);
      return 0;
    }
    case "ingress-url": {
      if (rest.length !== 1 || !["anthropic", "openai", "google", "otlp"].includes(rest[0])) {
        throw new Error("Usage: align supervise ingress-url <anthropic|openai|google|otlp>");
      }
      const { ingressUrl } = await import("./ingress.ts");
      process.stdout.write(ingressUrl(lay.home, rest[0]) + "\n");
      return 0;
    }
    case "guardrail":
    case "control":
    case "steer": {
      const guardrail = cmd === "guardrail";
      if (guardrail) {
        if (!["list", "add", "remove", "check"].includes(rest[0]) || rest.length > 2) {
          throw new Error("Usage: align supervise guardrail list|add|remove|check [json]");
        }
      } else if (rest.length !== 1) {
        throw new Error("Usage: align supervise " + cmd + " <json>");
      }
      const args: unknown = JSON.parse(rest[guardrail ? 1 : 0] ?? "{}");
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Arguments must be a JSON object.");
      const [{ openDb }, { callTool }] = await Promise.all([import("./db/open.ts"), import("./mcp/server.ts")]);
      const db = openDb(lay.db);
      try {
        const result = await callTool(
          { db, home: lay.home, mcp_session_id: null, now: Date.now(), wake: null, localTerminal: true },
          "align_" + cmd,
          guardrail ? { ...args, action: rest[0] } : args,
        );
        (result.isError ? process.stderr : process.stdout).write(result.content[0].text + "\n");
        return result.isError ? 1 : 0;
      } finally {
        db.close();
      }
    }
    case "doctor": {
      const checks = await doctor({ env, socketPath: lay.socket });
      process.stdout.write(formatChecks(checks) + "\n");
      return checks.some((c) => c.level === "fail") ? 1 : 0;
    }
    case "retention": {
      if (rest[0] !== "status") {
        process.stderr.write("usage: align supervise retention status\n(set windows in <ALIGN_HOME>/retention.json: light_days, routine_days, forensic_days, enabled)\n");
        return 2;
      }
      const { DatabaseSync } = await import("node:sqlite");
      const { loadPolicy, retentionStatus } = await import("./engine/retention.ts");
      const { policy, error } = loadPolicy(path.join(lay.home, "retention.json"));
      const db = new DatabaseSync(lay.db, { readOnly: true });
      try {
        const st = retentionStatus(db, policy);
        const mb = (f: string) => (fs.existsSync(f) ? (fs.statSync(f).size / 1e6).toFixed(1) : "0.0");
        const pragma = (n: string) => Object.values(db.prepare(`PRAGMA ${n}`).get() as Record<string, number>)[0];
        const free = ((pragma("freelist_count") * pragma("page_size")) / 1e6).toFixed(1);
        const incremental = pragma("auto_vacuum") === 2;
        const out = [
          `retention ${policy.enabled ? "on" : "off"}: light ${policy.light_days}d (reads, searches, control), routine ${policy.routine_days}d (commands that ran ok), forensic ${policy.forensic_days}d (edits, failures, tests and checks); commits, pushes and delivered steering kept`,
          ...(error ? [`  ${error} (defaults in use)`] : []),
          `raw history complete since: ${st.raw_complete_since ? new Date(st.raw_complete_since).toISOString() : "all of it (retention has not run)"}`,
          `database ${mb(lay.db)} MB, write-ahead log ${mb(lay.db + "-wal")} MB, ${free} MB free inside (${incremental ? "Align background service returns it in the background" : "run align supervise compact to return it and turn on background returns"})`,
          ...st.classes.map((c) => `  ${c.class.padEnd(9)} ${String(c.rows).padStart(8)} rows, oldest ${c.oldest}${c.past_window ? " (expiring)" : ""}`),
        ];
        process.stdout.write(out.join("\n") + "\n");
      } finally {
        db.close();
      }
      return 0;
    }
    case "compact": {
      const { openDb, compactDb } = await import("./db/open.ts");
      const db = openDb(lay.db);
      try {
        const r = compactDb(db);
        process.stdout.write(`align supervise compact: ${(r.before_bytes / 1e6).toFixed(1)} MB -> ${(r.after_bytes / 1e6).toFixed(1)} MB\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "mcp-stdio": {
      const { runStdio } = await import("./mcp-stdio.ts");
      await runStdio(lay.socket);
      return 0;
    }
    default:
      process.stderr.write(`align: unknown command "${cmd}"\n${USAGE}`);
      return 2;
  }
}

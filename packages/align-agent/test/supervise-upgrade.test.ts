import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { install as legacyInstall } from "../src/supervision/install/install.ts";
import { openDb } from "../src/supervision/db/open.ts";
import { startDaemon } from "../src/supervision/daemon.ts";
import { ingestEvent } from "../src/supervision/engine/ingest.ts";
import { steer, type Mode } from "../src/supervision/engine/mailbox.ts";

test("legacy upgrade preserves workspace and changed Claude config, and restores the old install exactly", (t) => {
  const home = fs.realpathSync(fs.mkdtempSync("/tmp/align-upgrade-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".align");
  const supervisor = path.join(home, ".align-local");
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: supervisor,
    CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"), ALIGN_NO_SERVICE: "1",
  };
  fs.mkdirSync(workspace, { recursive: true });
  const credentials = path.join(workspace, "device_key");
  fs.writeFileSync(credentials, "synthetic workspace key");
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  fs.mkdirSync(env.CODEX_HOME!, { recursive: true });
  const claude = path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json");
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { unrelated: { type: "stdio", command: "other-tool" } } }));
  const legacyAdapter = path.join(home, "legacy-adapter.json");
  const adapters = path.join(supervisor, "adapters");
  fs.mkdirSync(adapters, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(adapters, "legacy.json"), JSON.stringify({
    id: "legacyfixture", mcp_config: { file: legacyAdapter, key: "mcpServers", entry: { type: "http", url: "{{mcp_url}}" } },
  }));
  fs.writeFileSync(legacyAdapter, JSON.stringify({ mcpServers: { unrelated: { type: "stdio", command: "other-tool" } } }));
  const legacy = legacyInstall({
    env: { ...env, ALIGN_HOME: supervisor }, distDir: path.resolve("dist/supervision"), only: ["claude", "codex"],
    port: 4199, service: false,
  });
  const ledger = path.join(supervisor, "align.db");
  const db = openDb(ledger);
  const now = Date.now();
  ingestEvent(db, { ts: now, session_id: "preserve-me", harness: "codex", kind: "file_read", target: "/synthetic/a", status: "ok" }, now);
  db.close();
  const ledgerBytes = fs.readFileSync(ledger);
  const changed = JSON.parse(fs.readFileSync(claude, "utf8"));
  changed.synthetic_user_setting = true;
  fs.writeFileSync(claude, JSON.stringify(changed));
  const changedAdapter = JSON.parse(fs.readFileSync(legacyAdapter, "utf8"));
  changedAdapter.synthetic_user_setting = true;
  fs.writeFileSync(legacyAdapter, JSON.stringify(changedAdapter));
  const manifest = path.join(supervisor, "install.json");
  const legacyPlugin = path.join(env.CLAUDE_CONFIG_DIR!, "skills", "align");
  fs.chmodSync(legacyPlugin, 0o750);
  const journal = path.join(supervisor, "legacy-recovery.json");
  const legacyFiles = [...legacy.record.files.map((item) => item.path), manifest, legacy.record.service?.file].filter((file): file is string => !!file);
  const before = new Map(legacyFiles.map((file) => [file, fs.readFileSync(file)]));
  const run = (...args: string[]) => execFileSync(process.execPath, ["dist/cli.js", "supervise", ...args], { env, encoding: "utf8", stdio: "pipe" });

  const preview = JSON.parse(run("install", "--dry-run"));
  assert.equal(preview.legacyVersion, "0.3.0");
  assert.equal(preview.recordedService?.state, "unchanged");
  assert.equal(preview.registrations.find((entry: { path: string }) => entry.path === claude).state, "changed");
  assert.equal(preview.registrations.find((entry: { path: string }) => entry.path === legacyAdapter).state, "changed");

  // A live legacy service and an edited service definition both prevent the cutover.
  const pid = path.join(supervisor, "align-d.pid");
  fs.writeFileSync(pid, String(process.pid));
  assert.throws(() => run("install", "--retire-legacy"), /stop the old supervision service/i);
  assert.equal(fs.existsSync(journal), false);
  fs.unlinkSync(pid);
  const service = legacy.record.service?.file;
  assert.ok(service);
  fs.appendFileSync(service, "\n");
  assert.throws(() => run("install", "--retire-legacy"), /does not match its installed definition/);
  assert.equal(fs.existsSync(journal), false);
  fs.writeFileSync(service, before.get(service)!);

  assert.match(run("install", "--retire-legacy"), /Retired \d+ recorded legacy files/);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, "utf8")), {
    mcpServers: { unrelated: { type: "stdio", command: "other-tool" } }, synthetic_user_setting: true,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(legacyAdapter, "utf8")), {
    mcpServers: { unrelated: { type: "stdio", command: "other-tool" } }, synthetic_user_setting: true,
  });
  assert.equal(fs.existsSync(manifest), false);
  assert.equal(fs.existsSync(legacyPlugin), false);
  assert.equal(fs.existsSync(service), false);
  assert.equal(fs.statSync(journal).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(ledger), ledgerBytes);
  assert.equal(fs.readFileSync(credentials, "utf8"), "synthetic workspace key");
  const workspaceCli = (...args: string[]) => execFileSync(process.execPath, ["dist/cli.js", ...args], { env, encoding: "utf8", stdio: "pipe" });
  assert.match(workspaceCli("install", "--claude", "--codex"), /Restart running Claude Code and Codex sessions/);
  run("install");
  run("uninstall");
  workspaceCli("uninstall");
  assert.equal(fs.readFileSync(credentials, "utf8"), "synthetic workspace key");

  const after = fs.readFileSync(claude);
  fs.appendFileSync(claude, "\n");
  assert.throws(() => run("rollback-legacy"), /changed after cutover/);
  assert.equal(fs.existsSync(manifest), false);
  fs.writeFileSync(claude, after);
  assert.match(run("rollback-legacy"), /Restored \d+ recorded legacy files/);
  for (const [file, content] of before) assert.deepEqual(fs.readFileSync(file), content, file);
  assert.equal(fs.statSync(legacyPlugin).mode & 0o777, 0o750);
  assert.deepEqual(fs.readFileSync(ledger), ledgerBytes);
  assert.equal(fs.existsSync(journal), false);
});

test("custom adapters receive restricted MCP and hook routes and keep unrelated registrations", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync("/tmp/align-adapter-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const reservation = net.createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const addr = reservation.address() as net.AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const supervisor = path.join(home, ".local");
  const workspace = path.join(home, ".workspace");
  const env = {
    ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: supervisor, ALIGN_PORT: String(addr.port),
    CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"), XDG_CONFIG_HOME: path.join(home, "config"),
  };
  const adapters = path.join(supervisor, "adapters");
  fs.mkdirSync(adapters, { mode: 0o700, recursive: true });
  fs.chmodSync(supervisor, 0o700);
  const httpCfg = path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json");
  const stdioCfg = path.join(home, "stdio-adapter.json");
  const other = { command: "existing-tool", args: ["--fixture"] };
  fs.mkdirSync(path.dirname(httpCfg), { recursive: true });
  fs.writeFileSync(httpCfg, JSON.stringify({ mcpServers: { align: other }, customServers: { align: other }, existing: true }));
  fs.chmodSync(httpCfg, 0o644);
  fs.writeFileSync(path.join(adapters, "http.json"), JSON.stringify({
    id: "fixture-http", mcp_config: { file: "~/claude/.claude.json", key: "customServers", entry: { type: "http", url: "{{mcp_url}}" } },
  }));
  fs.writeFileSync(path.join(adapters, "stdio.json"), JSON.stringify({
    id: "fixture-stdio",
    mcp_config: { file: "~/stdio-adapter.json", key: "servers", entry: { command: "{{node}}", args: ["{{mcp_stdio}}"] } },
    hooks: { events: { Before: "pre_tool", After: "post_tool", Prompt: "prompt" }, field_map: { session_id: "run.id", tool_name: "call.name", tool_input: "call.args", call_id: "call.id" } },
  }));
  const run = (...args: string[]) => execFileSync(process.execPath, ["dist/cli.js", "supervise", ...args], { env, encoding: "utf8", stdio: "pipe" });
  function input(command: string, args: string[], body: object): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(command, args, { env, timeout: 5000 }, (err, stdout) => err ? reject(err) : resolve(stdout));
      child.stdin!.end(JSON.stringify(body) + "\n");
    });
  }
  assert.match(run("install", "--guardrails"), /Installed local supervision/);
  const httpDoc = JSON.parse(fs.readFileSync(httpCfg, "utf8"));
  const stdio = JSON.parse(fs.readFileSync(stdioCfg, "utf8")).servers["align-supervise"];
  assert.deepEqual(httpDoc.mcpServers.align, other);
  assert.equal(fs.statSync(httpCfg).mode & 0o777, 0o600);
  const secretFile = path.join(supervisor, "adapter-mcp.json");
  assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
  const daemon = await startDaemon({ home: supervisor, env, workers: false, privateSocket: true, guardrails: true, steering: true });
  try {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const url = httpDoc.customServers["align-supervise"].url;
    const post = (address: string, body: object, origin?: string) =>
      fetch(address, { method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
    const listed = await post(url, list);
    assert.equal(listed.status, 200);
    const names = (await listed.json()).result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(names.includes("align_brief"));
    assert.ok(!names.includes("align_control"));
    assert.equal((await post(url, list, "https://synthetic.invalid")).status, 404);
    fs.chmodSync(httpCfg, 0o644);
    assert.equal((await post(url, list)).status, 403);
    fs.chmodSync(httpCfg, 0o600);
    assert.equal((await post(new URL("/mcp", url).href, list)).status, 404);
    assert.equal((await post(new URL("/wake/m_0000000000000000", url).href, list)).status, 404);
    const denied = await post(url, { ...list, method: "tools/call", params: { name: "align_control", arguments: {} } });
    assert.equal((await denied.json()).result.isError, true);
    const stdioResult = JSON.parse(await input(stdio.command, stdio.args, list));
    assert.deepEqual(stdioResult.result.tools.map((tool: { name: string }) => tool.name), names);
    const event = { run: { id: "custom-fixture" }, call: { id: "read", name: "Read", args: { file_path: path.join(home, "sample") } } };
    const args = ["dist/cli.js", "supervise", "adapter-hook", "fixture-stdio"];
    // Where no block rule applies, the hook gives the supervisor 75 ms and then carries on without it, so on a busy machine an event may not be
    // recorded. Each event is reported until the supervisor has it, as a harness reports every call.
    const recorded = () => daemon.ctx.db.prepare("SELECT status FROM exec_events WHERE session_id = ? AND call_id = ?").get("custom-fixture", "read")?.status;
    for (let tries = 0; tries < 20 && recorded() === undefined; tries++) assert.equal(await input(process.execPath, [...args, "Before"], event), "{}");
    assert.equal(recorded(), "started");
    for (let tries = 0; tries < 20 && recorded() !== "ok"; tries++) assert.equal(await input(process.execPath, [...args, "After"], event), "{}");
    assert.equal(recorded(), "ok");
    run("guardrail", "add", JSON.stringify({ scope: "session", target_id: "custom-fixture", enforcement: "block", rule_type: "deny_path_glob", rule_spec: { globs: [path.join(home, "sample")], ops: ["read"] } }));
    let blocked: { decision?: string; reason?: string } = {};
    for (let tries = 0; tries < 20 && !/Align guardrail/.test(blocked.reason ?? ""); tries++) blocked = JSON.parse(await input(process.execPath, [...args, "Before"], { ...event, call: { ...event.call, id: "blocked" } }));
    assert.equal(blocked.decision, "deny");
    assert.match(blocked.reason!, /Align guardrail/);
    const queued = JSON.parse(run("steer", JSON.stringify({ target: "custom-fixture", mode: "next_turn", message: "A custom fixture note." })));
    let prompt: { append_system?: string[] } = {};
    for (let tries = 0; tries < 20 && prompt.append_system === undefined; tries++) prompt = JSON.parse(await input(process.execPath, [...args, "Prompt"], event));
    assert.match(prompt.append_system![0], /A custom fixture note/);
    assert.equal(daemon.ctx.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(queued.messages[0].message_id).status, "delivered");
    const doctor = await promisify(execFile)(process.execPath, ["dist/cli.js", "supervise", "doctor"], { env });
    assert.match(doctor.stdout, /ok\s+fixture-http/);
    assert.doesNotMatch(doctor.stdout, /[a-f0-9]{64}\/mcp/);
  } finally {
    await daemon.close();
  }
  httpDoc.newer = true;
  const changed = structuredClone(httpDoc);
  changed.customServers["align-supervise"].note = "newer change";
  fs.writeFileSync(httpCfg, JSON.stringify(changed));
  assert.throws(() => run("uninstall"), /still references the private MCP bridge/);
  assert.deepEqual(JSON.parse(fs.readFileSync(httpCfg, "utf8")), changed);
  fs.writeFileSync(httpCfg, JSON.stringify(httpDoc));
  run("uninstall");
  assert.deepEqual(JSON.parse(fs.readFileSync(httpCfg, "utf8")), { mcpServers: { align: other }, customServers: { align: other }, existing: true, newer: true });
  assert.equal(fs.statSync(httpCfg).mode & 0o777, 0o644);
  assert.equal(fs.existsSync(stdioCfg), false);
  assert.equal(fs.existsSync(secretFile), false);
});

test("the unified installer keeps hosted MCP and registers passive hooks for Antigravity and OpenCode", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync("/tmp/align-install-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, ".align");
  const supervisor = path.join(home, ".align-local");
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: supervisor,
    CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex"),
    XDG_CONFIG_HOME: path.join(home, "config"),
  };
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  fs.mkdirSync(env.CODEX_HOME!, { recursive: true });
  const gemini = path.join(home, ".gemini", "config", "hooks.json");
  const geminiMcp = path.join(path.dirname(gemini), "mcp_config.json");
  const opencode = path.join(env.XDG_CONFIG_HOME!, "opencode");
  const pluginFile = path.join(opencode, "plugins", "align-supervise.ts");
  fs.mkdirSync(path.dirname(gemini), { recursive: true });
  fs.mkdirSync(opencode, { recursive: true });
  const userHooks = { PreToolUse: [{ hooks: [{ type: "command", command: "user-hook" }] }] };
  fs.writeFileSync(gemini, JSON.stringify({ hooks: userHooks }));
  const claude = path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json");
  const codex = path.join(env.CODEX_HOME!, "config.toml");
  const hosted = { type: "http", url: "https://workspace.synthetic.invalid/mcp" };
  const hostedToml = '[mcp_servers.align]\nurl = "https://workspace.synthetic.invalid/mcp"\n';
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { align: hosted } }));
  fs.writeFileSync(codex, hostedToml);
  const existingGemini = { mcpServers: { align: { url: hosted.url } } };
  fs.writeFileSync(geminiMcp, JSON.stringify(existingGemini));
  const run = (...args: string[]) => execFileSync(process.execPath, ["dist/cli.js", "supervise", ...args], { env, encoding: "utf8", stdio: "pipe" });
  assert.match(run("install", "--guardrails", "--steering", "--wake"), /Start with align supervise up --guardrails --steering --wake/);
  assert.equal(fs.existsSync(workspace), false);
  const mcp = JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers;
  assert.deepEqual(mcp.align, hosted);
  const launch = { command: mcp["align-supervise"].command, args: mcp["align-supervise"].args };
  assert.ok(launch.args.includes("--harness") && launch.args.includes("claude-code"));
  const geminiLaunch = {
    command: launch.command,
    args: launch.args.map(a => (a === "claude-code" ? "antigravity" : a)),
  };
  assert.deepEqual(JSON.parse(fs.readFileSync(geminiMcp, "utf8")), {
    mcpServers: { ...existingGemini.mcpServers, "align-supervise": geminiLaunch },
  });
  assert.match(fs.readFileSync(codex, "utf8"), /\[mcp_servers\.align-supervise\]/);
  const record = JSON.parse(fs.readFileSync(path.join(supervisor, "supervise-install.json"), "utf8"));
  const unit = fs.readFileSync(record.service.file, "utf8");
  // The label is the file's name on both systems. Only a launchd file also carries it inside.
  assert.match(path.basename(record.service.file), /^align-supervise\.(plist|service)$/);
  if (process.platform === "darwin") assert.match(unit, /align-supervise/);
  assert.match(unit, /--guardrails/);
  assert.match(unit, /--steering/);
  assert.match(unit, /--wake/);
  assert.ok(unit.includes(workspace));
  assert.ok(unit.includes(env.CLAUDE_CONFIG_DIR!));
  assert.ok(unit.includes(env.CODEX_HOME!));
  if (process.platform === "darwin") assert.match(unit, /RunAtLoad<\/key><false\/>/);

  const daemon = await startDaemon({ home: supervisor, env, workers: false, privateSocket: true, guardrails: true, steering: true });
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      const child = execFile(launch.command, launch.args, { env: { ...env, ALIGN_SUPERVISION_HOME: "" }, timeout: 4000 }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
      child.stdin!.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    });
    assert.ok(JSON.parse(reply).result.tools.some((tool: { name: string }) => tool.name === "align_brief"));
    const registered = JSON.parse(fs.readFileSync(gemini, "utf8")).hooks;
    const tool = { session_id: "antigravity-passive-test", cwd: home, tool_name: "Read", tool_input: { file_path: path.join(home, "example") }, tool_use_id: "one" };
    const geminiHook = (event: string, input: Record<string, unknown> = tool) => {
      const entry = registered[event].at(-1);
      const toolEvent = event === "PreToolUse" || event === "PostToolUse";
      assert.equal(Array.isArray(entry.hooks), toolEvent, event);
      const handler = toolEvent ? entry.hooks[0] : entry;
      assert.equal(handler.type, "command");
      const command = handler.command;
      return new Promise<string>((resolve, reject) => {
        const child = execFile("/bin/sh", ["-c", command], { env, timeout: 4000 }, (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout);
        });
        child.stdin!.end(JSON.stringify(input));
      });
    };
    assert.equal(await geminiHook("PreToolUse"), "{}");
    assert.equal(await geminiHook("PostToolUse"), "{}");
    const { AlignSupervise } = await import(pathToFileURL(pluginFile).href);
    let acceptStopGate = false;
    const prompts: string[] = [];
    const client = { session: {
      messages: async () => ({ data: [] }),
      promptAsync: async (request: { path: { id: string }; body: { parts: { type: string; text: string }[] } }) => {
        assert.equal(request.path.id, "opencode-passive-test");
        assert.equal(request.body.parts[0].type, "text");
        prompts.push(request.body.parts[0].text);
        return { response: { ok: acceptStopGate } };
      },
    } };
    const plugin = await AlignSupervise({ directory: home, client, serverUrl: "http://127.0.0.1:80" });
    const input = { tool: "read", sessionID: "opencode-passive-test", callID: "one" };
    await plugin["tool.execute.before"](input, { args: { filePath: path.join(home, "example") } });
    await plugin["tool.execute.after"](input, { output: "synthetic" });
    const system = ["original"];
    await plugin["experimental.chat.system.transform"]({ sessionID: input.sessionID }, { system });
    assert.deepEqual(system, ["original"]);
    assert.equal(daemon.ctx.db.prepare("SELECT wake_url FROM sessions WHERE session_id = ?").get(input.sessionID).wake_url, "http://127.0.0.1");
    const events = daemon.ctx.db.prepare("SELECT harness, status FROM exec_events WHERE session_id IN (?, ?) AND kind = 'file_read' ORDER BY harness, event_id");
    assert.deepEqual(events.all(tool.session_id, input.sessionID).map((row) => [row.harness, row.status]), [["antigravity", "ok"], ["opencode", "ok"]]);
    const rule = { enforcement: "block", scope: "session", rule_type: "deny_path_glob", rule_spec: { globs: [path.join(home, "example")], ops: ["read"] } };
    for (const session of [tool.session_id, input.sessionID]) {
      run("guardrail", "add", JSON.stringify({ ...rule, target_id: session }));
    }
    const denied = JSON.parse(await geminiHook("PreToolUse", { ...tool, tool_use_id: "blocked" }));
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /Align guardrail/);
    await assert.rejects(plugin["tool.execute.before"]({ ...input, callID: "blocked" }, { args: { filePath: path.join(home, "example") } }), /Align guardrail/);
    assert.deepEqual(events.all(tool.session_id, input.sessionID).map((row) => [row.harness, row.status]), [
      ["antigravity", "ok"], ["antigravity", "denied"], ["opencode", "ok"], ["opencode", "denied"],
    ]);

    // The person's own steer, stored as `align supervise steer` stores it at their terminal: run here with no terminal,
    // the CLI is an agent's shell and its message would go as an agent's, with no interrupt or stop gate (D50).
    function queue(target: string, mode: Mode, message: string): string {
      return steer(daemon.ctx.db, { target: { session_id: target }, mode, message, force: true }, Date.now()).messages[0].message_id;
    }
    const status = (id: string) => daemon.ctx.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(id).status;
    const geminiNote = queue(tool.session_id, "next_turn", "Antigravity synthetic note.");
    const injected = JSON.parse(await geminiHook("PreInvocation", { conversationId: tool.session_id, cwd: home }));
    assert.match(injected.injectSteps[0].systemMessage.systemMessage, /Antigravity synthetic note/);
    assert.equal(status(geminiNote), "delivered");
    const geminiInterrupt = queue(tool.session_id, "mid_turn_interrupt", "Hold the synthetic tool.");
    const guardrailDenial = JSON.parse(await geminiHook("PreToolUse", { ...tool, tool_use_id: "still-blocked" }));
    assert.match(guardrailDenial.reason, /Align guardrail/);
    assert.equal(status(geminiInterrupt), "pending");
    const unrelatedTool = { ...tool, tool_input: { file_path: path.join(home, "other") }, tool_use_id: "interrupted" };
    assert.match(JSON.parse(await geminiHook("PreToolUse", unrelatedTool)).reason, /Hold the synthetic tool/);
    assert.equal(status(geminiInterrupt), "delivered");
    const geminiStop = queue(tool.session_id, "stop_gate", "Confirm the synthetic result.");
    assert.equal(await geminiHook("Stop", { ...tool, continuationActive: true }), "{}");
    assert.equal(status(geminiStop), "pending");
    assert.match(JSON.parse(await geminiHook("Stop")).reason, /Confirm the synthetic result/);
    assert.equal(status(geminiStop), "delivered");

    const openNote = queue(input.sessionID, "mid_turn_advisory", "OpenCode synthetic note.");
    await plugin["experimental.chat.system.transform"]({ sessionID: input.sessionID }, { system });
    assert.deepEqual(system.slice(0, 1), ["original"]);
    assert.match(system[1], /OpenCode synthetic note/);
    assert.equal(status(openNote), "delivered");
    const openInterrupt = queue(input.sessionID, "mid_turn_interrupt", "Hold the synthetic OpenCode tool.");
    await assert.rejects(plugin["tool.execute.before"]({ ...input, callID: "interrupted" }, { args: { filePath: path.join(home, "other") } }), /Hold the synthetic OpenCode tool/);
    assert.equal(status(openInterrupt), "delivered");
    const openStop = queue(input.sessionID, "stop_gate", "Verify once before stopping.");
    const idle = { event: { type: "session.idle", properties: { sessionID: input.sessionID } } };
    const remotePlugin = await AlignSupervise({ directory: home, client, serverUrl: "https://synthetic.invalid" });
    await remotePlugin.event(idle);
    assert.deepEqual(prompts, []);
    assert.equal(status(openStop), "pending");
    await plugin.event(idle);
    assert.equal(prompts.length, 1);
    assert.equal(status(openStop), "pending");
    await delay(2050);
    acceptStopGate = true;
    await Promise.all([plugin.event(idle), plugin.event(idle)]);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /Verify once before stopping/);
    assert.equal(status(openStop), "delivered");
    const openSecondStop = queue(input.sessionID, "stop_gate", "Wait for another turn.");
    await plugin.event(idle);
    assert.equal(prompts.length, 2);
    assert.equal(status(openSecondStop), "pending");

    for (const session_id of [tool.session_id, input.sessionID]) {
      assert.equal(JSON.parse(run("control", JSON.stringify({ session_id, action: "pause", reason: "Adapter pause" }))).paused, true);
    }
    const geminiPaused = JSON.parse(await geminiHook("PreToolUse", unrelatedTool));
    assert.equal(geminiPaused.decision, "deny");
    assert.match(geminiPaused.reason, /Adapter pause/);
    const pausedInvocation = JSON.parse(await geminiHook("PreInvocation"));
    assert.match(pausedInvocation.injectSteps[0].systemMessage.systemMessage, /Adapter pause/);
    await assert.rejects(plugin["tool.execute.before"]({ ...input, callID: "paused" }, { args: { filePath: path.join(home, "other") } }), /Adapter pause/);
    const pausedSystem: string[] = [];
    await plugin["experimental.chat.system.transform"]({ sessionID: input.sessionID }, { system: pausedSystem });
    assert.match(pausedSystem[0], /Adapter pause/);
    await plugin.event(idle);
    assert.equal(prompts.length, 2);
    assert.equal(status(openSecondStop), "pending");
    for (const session_id of [tool.session_id, input.sessionID]) {
      assert.equal(JSON.parse(run("control", JSON.stringify({ session_id, action: "resume", reason: "Fixture done" }))).paused, false);
    }

    const doctor = () => promisify(execFile)(process.execPath, ["dist/cli.js", "supervise", "doctor"], { env });
    const healthy = await doctor();
    assert.match(healthy.stdout, /ok\s+antigravity\s/);
    assert.match(healthy.stdout, /ok\s+antigravity MCP\s/);
    assert.match(healthy.stdout, /ok\s+opencode\s/);
    const pluginBytes = fs.readFileSync(pluginFile);
    fs.unlinkSync(pluginFile);
    await assert.rejects(doctor(), { stdout: /FAIL\s+opencode\s/ });
    fs.writeFileSync(pluginFile, pluginBytes);
    assert.throws(() => run("uninstall"), /stop supervision/i);
  } finally {
    await daemon.close();
  }
  fs.appendFileSync(codex, "\n# newer user edit\n");
  assert.match(run("uninstall"), /registrations removed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers, { align: hosted });
  assert.equal(fs.readFileSync(codex, "utf8"), hostedToml + "\n# newer user edit\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(gemini, "utf8")).hooks, userHooks);
  assert.deepEqual(JSON.parse(fs.readFileSync(geminiMcp, "utf8")), existingGemini);
  assert.equal(fs.existsSync(pluginFile), false);
  assert.equal(fs.existsSync(record.service.file), false);
  assert.equal(fs.existsSync(path.join(supervisor, "align.db")), true);
  assert.equal(fs.existsSync(path.join(supervisor, "block-rules.json")), false);
});

// Full temp-HOME install -> doctor -> uninstall roundtrip for all four harnesses. The pre-existing config files are
// SYNTHETIC user configs with deliberately unusual formatting, so a re-serialized restore would fail the byte check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tmpHome } from "./helpers.ts";
import { install, uninstall, readRecord } from "../../src/supervision/install/install.ts";
import { doctor } from "../../src/supervision/install/doctor.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";

const DIST = path.resolve("dist/supervision");

function ensureBuilt() {
  if (!fs.existsSync(path.join(DIST, "hook.js"))) execFileSync("npm", ["run", "build"], { stdio: "ignore" });
}

function seedHome() {
  const home = tmpHome();
  const files: Record<string, string> = {
    ".claude.json": '{\n\t"numStartups": 41,\n\t"mcpServers": {"synthetic-other": {"type": "stdio", "command": "x"}}\n}',
    ".codex/hooks.json": '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/usr/bin/true"}]}]}}',
    ".codex/config.toml": 'model = "gpt-5.5"\n\n[mcp_servers.synthetic]\ncommand = "x"   # trailing comment, no final newline',
    ".gemini/config/mcp_config.json": '{ "mcpServers" : { } }',
    ".config/opencode/opencode.json": '{\n    "$schema": "https://opencode.ai/config.json",\n    "theme": "synthetic"\n}\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true }); // Claude installed, but no skills folder yet
  return { home, files };
}

/** Every file (by content) and every directory under root. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out[path.relative(root, p) + "/"] = "dir";
        walk(p);
      } else out[path.relative(root, p)] = fs.readFileSync(p).toString("base64");
    }
  };
  walk(root);
  return out;
}

test("install -> doctor -> uninstall restores every config byte for byte for all four harnesses", async () => {
  ensureBuilt();
  const { home } = seedHome();
  const before = snapshot(home);
  const dirsBefore = new Set(Object.keys(before).map((f) => path.dirname(f)));
  const env = { ...process.env, HOME: home, ALIGN_NO_SERVICE: "1", ALIGN_HOME: "", CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", XDG_CONFIG_HOME: "" };
  for (const k of ["ALIGN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete (env as any)[k];

  const port = 45000 + Math.floor(Math.random() * 10000);
  const r = install({ env, distDir: DIST, port, service: false });
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.record.harnesses.sort(), ["antigravity", "claude", "codex", "opencode"]);

  const hookJs = path.join(home, ".align", "bin", "current", "hook.js");
  assert.ok(fs.existsSync(hookJs));
  // Claude: skills-dir plugin with every event, MCP over HTTP in ~/.claude.json, other servers kept.
  const plugin = JSON.parse(fs.readFileSync(path.join(home, ".claude/skills/align/hooks/hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(plugin.hooks), ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure", "Notification"]);
  assert.ok(plugin.hooks.PreToolUse[0].hooks[0].command.includes(`${hookJs}' claude PreToolUse`));
  const cj = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
  assert.deepEqual(cj.mcpServers.align, { type: "http", url: `http://127.0.0.1:${port}/mcp` });
  assert.ok(cj.mcpServers["synthetic-other"]);
  // Codex: user's Stop hook kept, ours appended with the static path; MCP via the stdio shim in a marked block.
  const cx = JSON.parse(fs.readFileSync(path.join(home, ".codex/hooks.json"), "utf8"));
  assert.equal(cx.hooks.Stop.length, 2);
  assert.match(cx.hooks.PreToolUse[0].hooks[0].command, /bin\/current\/hook\.js' codex PreToolUse$/);
  assert.match(fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8"), /\[mcp_servers\.align\]\ncommand = ".+"\nargs = \[".+mcp-stdio\.js"\]/);
  // Antigravity: camelCase events incl. PreInvocation; MCP via stdio.
  const ag = JSON.parse(fs.readFileSync(path.join(home, ".gemini/config/hooks.json"), "utf8"));
  assert.ok(ag.hooks.PreInvocation && ag.hooks.Stop);
  assert.ok(JSON.parse(fs.readFileSync(path.join(home, ".gemini/config/mcp_config.json"), "utf8")).mcpServers.align.args[0].endsWith("mcp-stdio.js"));
  // OpenCode: plugin under "plugins", MCP under "mcp" (not "mcpServers").
  assert.match(fs.readFileSync(path.join(home, ".config/opencode/plugins/align.ts"), "utf8"), /export \{ AlignPlugin \} from ".+opencode-plugin\.js"/);
  const oc = JSON.parse(fs.readFileSync(path.join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(oc.mcp.align, { type: "remote", url: `http://127.0.0.1:${port}/mcp`, enabled: true });
  assert.equal(oc.mcpServers, undefined);
  // Backups exist for every pre-existing file Align changed.
  assert.equal(r.record.files.filter((f) => f.backup).length, 5);

  // doctor against a running align-d from the installed runtime home.
  const d = await startDaemon({ home: path.join(home, ".align"), port, workers: false });
  try {
    const checks = await doctor({ env, port });
    const fails = checks.filter((c) => c.level === "fail");
    assert.deepEqual(fails, []);
    assert.ok(checks.some((c) => c.level === "action" && c.name === "codex"));
    assert.ok(checks.some((c) => c.name === "mcp" && c.level === "ok"));
  } finally {
    await d.close();
  }

  // A reinstall keeps the original backups' meaning (restores first, then installs again).
  install({ env, distDir: DIST, port, service: false });
  for (const f of ["missed-calls.jsonl", "missed-calls.jsonl.taken"]) fs.writeFileSync(path.join(home, ".align", f), "");
  uninstall({ env, purge: true, unloadService: false });
  const after = snapshot(home);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  for (const [f, b64] of Object.entries(before)) assert.equal(after[f], b64, `${f} differs after uninstall`);
  assert.ok(!fs.existsSync(path.join(home, ".claude", "skills")), "skills folder Align created is removed");
  assert.ok(!fs.existsSync(path.join(home, ".config/opencode/plugins")));
  assert.ok(!fs.existsSync(path.join(home, ".align")), "--purge removed ~/.align");
  for (const d of dirsBefore) assert.ok(fs.existsSync(path.join(home, d)), `${d} still exists`);
});

test("uninstall keeps changes the harness made after install and removes only Align's entries", () => {
  ensureBuilt();
  const { home } = seedHome();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ALIGN_NO_SERVICE: "1" };
  for (const k of ["ALIGN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete env[k];
  install({ env, distDir: DIST, only: ["claude", "codex"], service: false });
  // Claude Code rewrites ~/.claude.json after install.
  const f = path.join(home, ".claude.json");
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  j.numStartups = 42;
  fs.writeFileSync(f, JSON.stringify(j));
  // The user appends to config.toml.
  fs.appendFileSync(path.join(home, ".codex/config.toml"), '\n[profiles.synthetic]\nmodel = "x"\n');
  const lines = uninstall({ env, purge: false, unloadService: false });
  assert.ok(lines.some((l) => l.includes("changed after install")));
  const restored = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(restored.numStartups, 42);
  assert.equal(restored.mcpServers.align, undefined);
  assert.ok(restored.mcpServers["synthetic-other"]);
  const toml = fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8");
  assert.ok(!toml.includes("mcp_servers.align") && toml.includes("[profiles.synthetic]") && toml.includes("[mcp_servers.synthetic]"));
  assert.equal(readRecord(path.join(home, ".align")), null);
});

test("dry run writes nothing", () => {
  ensureBuilt();
  const { home } = seedHome();
  const before = snapshot(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ALIGN_NO_SERVICE: "1" };
  for (const k of ["ALIGN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete env[k];
  const r = install({ env, distDir: DIST, dryRun: true, service: false });
  assert.ok(r.lines.some((l) => l.startsWith("Would update")));
  assert.deepEqual(snapshot(home), before);
});

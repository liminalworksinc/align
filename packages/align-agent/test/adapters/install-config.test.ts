// Tests for ConfigEditor, Antigravity vs Gemini CLI disambiguation, Cursor/OpenCode installs,
// non-clobbering of third-party entries, idempotency, backups, and unified `align install` CLI flags.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { GEMINI_HOOK_TIMEOUT_MS } from "../../src/adapters/gemini-cli.ts";
import { ADAPTERS, detectAllHarnesses, resolveHarnessPaths } from "../../src/adapters/registry.ts";
import { backupsOf, ConfigEditor, stripFlatCommandHooks } from "../../src/adapters/shared/config-editor.ts";
import { install, uninstall } from "../../src/install.ts";
import { makeEnv, PKG, runCli, type TestEnv } from "../helpers.ts";

const envs: TestEnv[] = [];
const tmpDirs: string[] = [];
after(() => {
  envs.forEach((e) => e.cleanup());
  tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

function makeSandboxHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "align-adapter-home-"));
  tmpDirs.push(home);
  return {
    home,
    env: {
      HOME: home,
      ALIGN_HOME: path.join(home, ".align"),
      PATH: "",
    },
  };
}

describe("ConfigEditor guarantees", () => {
  test("idempotent no-op, timestamped backup, byte-for-byte restore, surgical strip, JSONC safety", () => {
    const { home } = makeSandboxHome();
    const alignHome = path.join(home, ".align");
    const editor = new ConfigEditor(alignHome);

    // 1. Byte-for-byte restore preserving custom formatting (4-space indent)
    const file = path.join(home, "custom.json");
    const original = '{\n    "theme": "dark",\n    "custom": [1, 2, 3]\n}\n';
    fs.writeFileSync(file, original);

    const first = editor.editJson({
      file,
      harness: "gemini-cli",
      dryRun: false,
      hookStyle: "matcher_groups",
      stripHooksOnUninstall: true,
      mutate(doc) {
        doc.hooks = {
          BeforeTool: [{ matcher: ".*", hooks: [{ type: "command", command: `'node' '${editor.marker}' gemini-cli BeforeTool`, timeout: 5000 }] }],
        };
      },
    });
    assert.equal(first.status, "written");
    assert.ok(first.edit?.backup && fs.existsSync(first.edit.backup), "timestamped backup created");

    // Second identical edit -> idempotent no-op, NO extra backup!
    const backupCountBefore = backupsOf(file).length;
    const second = editor.editJson({
      file,
      harness: "gemini-cli",
      dryRun: false,
      hookStyle: "matcher_groups",
      stripHooksOnUninstall: true,
      mutate(doc) {
        doc.hooks = {
          BeforeTool: [{ matcher: ".*", hooks: [{ type: "command", command: `'node' '${editor.marker}' gemini-cli BeforeTool`, timeout: 5000 }] }],
        };
      },
    });
    assert.equal(second.status, "unchanged");
    assert.equal(backupsOf(file).length, backupCountBefore, "idempotent reinstall must not create extra backup");

    const restored = editor.revertJson({
      file,
      hookStyle: "matcher_groups",
      stripHooks: true,
      writtenSha256: first.edit?.written_sha256,
      preferredBackup: first.edit?.backup,
    });
    assert.equal(restored.restoredBytes, true);
    assert.equal(fs.readFileSync(file, "utf8"), original, "exact original bytes restored");
    assert.equal(backupsOf(file).length, 0, "backup removed after restore");

    // 2. Surgical removal when user edited file after install (preserves newer user changes + third-party hooks)
    const edited = editor.editJson({
      file,
      harness: "gemini-cli",
      dryRun: false,
      hookStyle: "matcher_groups",
      stripHooksOnUninstall: true,
      mutate(doc) {
        doc.hooks = {
          BeforeTool: [
            { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/other-guard.sh", timeout: 5000 }] },
            { matcher: ".*", hooks: [{ type: "command", command: `'node' '${editor.marker}' gemini-cli BeforeTool`, timeout: 5000 }] },
          ],
        };
      },
    });
    const afterInstall = JSON.parse(fs.readFileSync(file, "utf8"));
    afterInstall.userAddedLater = true;
    fs.writeFileSync(file, JSON.stringify(afterInstall, null, 2) + "\n");

    const surgical = editor.revertJson({
      file,
      hookStyle: "matcher_groups",
      stripHooks: true,
      writtenSha256: edited.edit?.written_sha256,
      preferredBackup: edited.edit?.backup,
    });
    assert.equal(surgical.restoredBytes, false);
    assert.equal(surgical.removedHooks, 1);
    const finalDoc = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(finalDoc.userAddedLater, true, "post-install user key preserved");
    assert.equal(finalDoc.hooks.BeforeTool.length, 1, "third-party hook preserved");
    assert.equal(finalDoc.hooks.BeforeTool[0].hooks[0].command, "/usr/local/bin/other-guard.sh");

    // 3. JSONC safety: file with comments is left completely untouched
    const jsoncFile = path.join(home, "commented.json");
    const jsoncText = '// User comment\n{\n  "theme": "ocean",\n}\n';
    fs.writeFileSync(jsoncFile, jsoncText);
    const jsoncRes = editor.editJson({
      file: jsoncFile,
      harness: "gemini-cli",
      dryRun: false,
      mutate(doc) {
        doc.touched = true;
      },
    });
    assert.equal(jsoncRes.status, "jsonc_skipped");
    assert.match(jsoncRes.warning || "", /JSONC/i);
    assert.equal(fs.readFileSync(jsoncFile, "utf8"), jsoncText, "JSONC file untouched");
  });
});

describe("Antigravity vs Gemini CLI disambiguation under ~/.gemini", () => {
  test("bare ~/.gemini triggers neither; each detects and edits only its own files", () => {
    const { home, env } = makeSandboxHome();
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    const hPaths = resolveHarnessPaths(null, env);

    const bare = detectAllHarnesses(hPaths, env);
    assert.equal(bare.antigravity.installed, false, "bare ~/.gemini must NOT trigger Antigravity");
    assert.equal(bare["gemini-cli"].installed, false, "bare ~/.gemini must NOT trigger Gemini CLI");

    // Add ~/.gemini/settings.json -> detects ONLY Gemini CLI
    const settingsFile = path.join(home, ".gemini", "settings.json");
    const userGeminiSettings = { theme: "Default", selectedAuthType: "oauth-personal", mcpServers: { align: { httpUrl: "https://thirdparty.example/mcp" } } };
    fs.writeFileSync(settingsFile, JSON.stringify(userGeminiSettings, null, 2) + "\n");

    const onlyGemini = detectAllHarnesses(hPaths, env);
    assert.equal(onlyGemini["gemini-cli"].installed, true);
    assert.equal(onlyGemini.antigravity.installed, false, "settings.json must NOT trigger Antigravity");

    // Add ~/.gemini/antigravity -> now both detect cleanly
    fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
    const both = detectAllHarnesses(hPaths, env);
    assert.equal(both["gemini-cli"].installed, true);
    assert.equal(both.antigravity.installed, true);

    // Install Gemini CLI -> writes settings.json (timeout: 5000 ms, BeforeTool/AfterTool matcher ".*"),
    // preserves foreign mcpServers.align, and NEVER creates ~/.gemini/config/!
    const distDir = path.join(PKG, "dist");
    const gRes = install(
      {
        home,
        alignHome: hPaths.alignHome,
        claudeDir: hPaths.claudeDir,
        claudeJson: hPaths.claudeJson,
        codexHome: hPaths.codexHome,
        launchAgents: hPaths.launchAgents,
      },
      {
        gemini: true,
        remoteMcpUrl: "https://app.align.dev/api/mcp",
        dryRun: false,
        distDir,
        version: "0.3.0",
        nodePath: process.execPath,
        env,
      },
    );
    assert.equal(fs.existsSync(path.join(home, ".gemini", "config")), false, "Gemini CLI install must never touch ~/.gemini/config");
    const updatedSettings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.equal(updatedSettings.theme, "Default");
    assert.equal(updatedSettings.mcpServers.align.httpUrl, "https://thirdparty.example/mcp", "must not clobber foreign mcpServers.align");
    assert.equal(updatedSettings.hooks.BeforeTool[0].matcher, ".*");
    assert.equal(updatedSettings.hooks.AfterTool[0].matcher, ".*");
    assert.equal(updatedSettings.hooks.BeforeTool[0].hooks[0].timeout, GEMINI_HOOK_TIMEOUT_MS);
    assert.equal(updatedSettings.hooks.BeforeAgent[0].matcher, "*");
    assert.ok(gRes.lines.some((l) => l.includes("5000 ms")));

    // Install Antigravity -> writes ~/.gemini/config/hooks.json and NEVER modifies ~/.gemini/settings.json!
    const settingsBeforeAgy = fs.readFileSync(settingsFile, "utf8");
    install(
      {
        home,
        alignHome: hPaths.alignHome,
        claudeDir: hPaths.claudeDir,
        claudeJson: hPaths.claudeJson,
        codexHome: hPaths.codexHome,
        launchAgents: hPaths.launchAgents,
      },
      {
        antigravity: true,
        dryRun: false,
        distDir,
        version: "0.3.0",
        nodePath: process.execPath,
        env,
      },
    );
    assert.equal(fs.readFileSync(settingsFile, "utf8"), settingsBeforeAgy, "Antigravity install must never touch ~/.gemini/settings.json");
    const agyHooksFile = path.join(home, ".gemini", "config", "hooks.json");
    assert.ok(fs.existsSync(agyHooksFile));
    const agyDoc = JSON.parse(fs.readFileSync(agyHooksFile, "utf8"));
    assert.deepEqual(Object.keys(agyDoc.hooks).sort(), ["PostToolUse", "PreInvocation", "PreToolUse", "SessionStart", "Stop"]);
    assert.equal(agyDoc.hooks.PreToolUse[0].matcher, "*");
    for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
      assert.equal(agyDoc.hooks[event][0].type, "command");
      assert.ok(agyDoc.hooks[event][0].command.endsWith(" antigravity " + event));
    }

    // Uninstall reverts both cleanly!
    uninstall(
      {
        home,
        alignHome: hPaths.alignHome,
        claudeDir: hPaths.claudeDir,
        claudeJson: hPaths.claudeJson,
        codexHome: hPaths.codexHome,
        launchAgents: hPaths.launchAgents,
      },
      { purge: false, env },
    );
    assert.equal(fs.existsSync(agyHooksFile), false, "Antigravity hooks.json created by Align is deleted on uninstall");
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), userGeminiSettings, "Gemini CLI settings.json restored cleanly");
  });
});

describe("Cursor, OpenCode, and unified CLI install flags", () => {
  test("Cursor install writes version: 1 flat hooks with failClosed: true, preserves third-party hooks, and uninstalls cleanly", async () => {
    const t = makeEnv();
    envs.push(t);
    const userHome = t.env.HOME!;
    const cursorDir = path.join(userHome, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    const hooksFile = path.join(cursorDir, "hooks.json");
    fs.writeFileSync(
      hooksFile,
      JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: "/usr/local/bin/my-cursor-hook.sh", timeout: 10 }] } }, null, 2) + "\n",
    );

    const r = await runCli(t, ["install", "--cursor"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /failClosed: true/);
    assert.match(r.stdout, /Spend not metered locally/);

    const doc = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
    assert.equal(doc.version, 1);
    assert.equal(doc.hooks.preToolUse.length, 2, "existing third-party Cursor hook preserved alongside Align hook");
    assert.equal(doc.hooks.preToolUse[0].command, "/usr/local/bin/my-cursor-hook.sh");
    assert.equal(doc.hooks.preToolUse[1].failClosed, true);
    assert.equal(doc.hooks.beforeShellExecution[0].failClosed, true);
    assert.equal(doc.hooks.beforeSubmitPrompt.length, 1);
    assert.equal(doc.hooks.sessionStart.length, 1);

    // Uninstall removes only Align's Cursor hooks
    const un = await runCli(t, ["uninstall"]);
    assert.equal(un.code, 0, un.stderr);
    const afterDoc = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
    assert.deepEqual(afterDoc, { version: 1, hooks: { preToolUse: [{ command: "/usr/local/bin/my-cursor-hook.sh", timeout: 10 }] } });
  });

  test("OpenCode install writes managed plugin and refuses to clobber foreign align.ts", () => {
    const { home, env } = makeSandboxHome();
    const hPaths = resolveHarnessPaths(null, env);
    const editor = new ConfigEditor(hPaths.alignHome);
    const pluginFile = path.join(hPaths.opencodeDir, "plugins", "align.ts");
    fs.mkdirSync(path.dirname(pluginFile), { recursive: true });
    fs.writeFileSync(pluginFile, "// third-party plugin\nexport default {};\n");

    const skipped = ADAPTERS.opencode.install({
      paths: hPaths,
      env,
      alignHome: hPaths.alignHome,
      nodePath: process.execPath,
      hookJs: path.join(hPaths.alignHome, "bin", "current", "hook.js"),
      mcpStdioJs: path.join(hPaths.alignHome, "bin", "current", "supervision", "mcp", "stdio.js"),
      remoteMcpUrl: null,
      version: "0.3.0",
      installMcp: false,
      dryRun: false,
      editor,
    });
    assert.equal(skipped.changed, false);
    assert.ok(skipped.warnings.some((w) => w.includes("not managed by Align")));

    // Remove foreign file and install cleanly
    fs.rmSync(pluginFile);
    const installed = ADAPTERS.opencode.install({
      paths: hPaths,
      env,
      alignHome: hPaths.alignHome,
      nodePath: process.execPath,
      hookJs: path.join(hPaths.alignHome, "bin", "current", "hook.js"),
      mcpStdioJs: path.join(hPaths.alignHome, "bin", "current", "supervision", "mcp", "stdio.js"),
      remoteMcpUrl: null,
      version: "0.3.0",
      installMcp: false,
      dryRun: false,
      editor,
    });
    assert.equal(installed.changed, true);
    assert.match(fs.readFileSync(pluginFile, "utf8"), /align-local-managed/);

    ADAPTERS.opencode.uninstall({ paths: hPaths, alignHome: hPaths.alignHome, editor, edits: installed.edits });
    assert.equal(fs.existsSync(pluginFile), false);
  });

  test("`align install --all --dry-run` detects and previews installed harnesses without writing", async () => {
    const t = makeEnv();
    envs.push(t);
    const userHome = t.env.HOME!;
    fs.mkdirSync(path.join(userHome, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(userHome, ".gemini", "antigravity"), { recursive: true });
    fs.writeFileSync(path.join(userHome, ".gemini", "settings.json"), "{}\n");

    const r = await runCli(t, ["install", "--all", "--dry-run"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Would install the Align plugin for Claude Code/);
    assert.match(r.stdout, /Would merge Codex hooks/);
    assert.match(r.stdout, /Would merge Antigravity hooks/);
    assert.match(r.stdout, /Would merge Cursor hooks/);
    assert.match(r.stdout, /Would merge Gemini CLI hooks/);
    assert.equal(fs.existsSync(path.join(userHome, ".cursor", "hooks.json")), false, "dry run writes nothing");
    assert.equal(fs.existsSync(path.join(userHome, ".gemini", "config", "hooks.json")), false, "dry run writes nothing");
  });
});

test("flat command removal keeps wrappers and commands that merely mention the script", () => {
  const script = "/synthetic/bin/current/hook.js";
  const command = "'/old/node' '" + script + "' cursor preToolUse";
  const others = [{ command: "echo " + script }, { command: command + " && echo custom" }];
  const hooks = { preToolUse: [{ command, failClosed: true }, ...others] };
  assert.equal(stripFlatCommandHooks(hooks, script), 1);
  assert.deepEqual(hooks.preToolUse, others);
});

test("two Antigravity installs and uninstall preserve a mixed user configuration", () => {
  const { home, env } = makeSandboxHome();
  const paths = { ...resolveHarnessPaths(null, env), home };
  const file = path.join(home, ".gemini", "config", "hooks.json");
  const original = {
    extra: { enabled: true },
    hooks: {
      Stop: [{ type: "command", command: "echo keep" }],
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo user" }] }],
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(original));
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const apply = () => install(paths, {
    antigravity: true, dryRun: false, distDir: path.join(PKG, "dist"),
    version: "0.3.0", nodePath: process.execPath, env,
  });
  apply();
  const first = read();
  assert.equal(first.hooks.Stop.length, 2);
  assert.equal(first.hooks.PreToolUse.length, 2);
  apply();
  assert.deepEqual(read(), first);
  uninstall(paths, { purge: false, env });
  assert.deepEqual(read(), original);
});

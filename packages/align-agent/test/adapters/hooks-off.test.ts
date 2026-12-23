// `align doctor` and `align install` say when a coding app will not run the hooks Align installed, and what turns them
// on. Claude Code, Codex and Gemini CLI: switched off or not trusted. OpenCode: a version that does not load the plugin.
// Company settings: https://code.claude.com/docs/en/managed-settings.md and https://learn.chatgpt.com/docs/hooks.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { ADAPTERS, resolveHarnessPaths } from "../../src/adapters/registry.ts";
import { claudeHooksOff, codexHooksOff, geminiHooksOff } from "../../src/adapters/shared/hooks-off.ts";
import { makeEnv, runCli, type TestEnv } from "../helpers.ts";

const envs: TestEnv[] = [];
after(() => envs.forEach((e) => e.cleanup()));
const env = (extra: NodeJS.ProcessEnv = {}) => {
  const t = makeEnv(extra);
  envs.push(t);
  return t;
};
const write = (file: string, text: string | object) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text));
};
/** Trusts Align's Codex hooks as Codex does: the hash it gave each of them, under the hook's place in hooks.json. */
function trust(codexHome: string, hashes: Record<string, string>): string {
  const file = fs.realpathSync(path.join(codexHome, "hooks.json"));
  return `[hooks.state]\n${Object.entries(hashes).map(([at, hash]) => `\n[hooks.state.${JSON.stringify(`${file}:${at}`)}]\ntrusted_hash = "${hash}"\n`).join("")}`;
}

describe("hooks an app will not run", () => {
  test("doctor fails and names the step in all five states: not trusted, switched off, plugin disabled", async () => {
    const t = env();
    const gemini = path.join(t.env.HOME!, ".gemini", "settings.json");
    const doctor = async () => {
      const r = await runCli(t, ["doctor"]);
      const line = (name: string) => r.stdout.split("\n").filter((l) => l.slice(6).startsWith(name)).join("\n");
      return { code: r.code, claude: line("claude hooks"), codex: line("codex hooks"), gemini: line("gemini-cli hooks"), probe: line("gemini-cli probe") };
    };
    write(path.join(t.codexHome, "config.toml"), "[features]\nhooks = false\n");
    assert.match((await doctor()).codex, /^WARN {2}codex hooks {6}not installed$/);
    fs.rmSync(path.join(t.codexHome, "config.toml"));
    const first = await runCli(t, ["install", "--claude", "--codex", "--gemini"]);
    assert.equal(first.code, 0);
    assert.doesNotMatch(first.stdout, /Warning: Codex/, "every first install waits for trust, and says so itself");

    const fresh = await doctor();
    assert.equal(fresh.code, 1);
    assert.match(fresh.claude, /^OK {4}claude hooks {5}installed$/);
    assert.match(fresh.codex, /^FAIL {2}codex hooks {6}installed, but not trusted yet, so Codex skips them\. In Codex, type \/hooks, then trust the Align hooks\./);
    assert.match(fresh.gemini, /^OK /);
    assert.match(fresh.probe, /^(OK|WARN) .*gemini-cli probe/, "and the other lines of an app's check");

    write(path.join(t.claudeDir, "settings.json"), { disableAllHooks: true });
    write(path.join(t.codexHome, "config.toml"), 'model = "gpt-6.1-sol"\n\n[features]\nhooks = false\n');
    write(gemini, { ...JSON.parse(fs.readFileSync(gemini, "utf8")), hooksConfig: { enabled: false } });
    const off = await doctor();
    assert.equal(off.code, 1);
    assert.match(off.claude, /^FAIL .*Claude Code will not run them: disableAllHooks is true in .*settings\.json\. Remove disableAllHooks/);
    assert.match(off.codex, /^FAIL .*Codex will not run them: hooks = false under \[features\] in .*config\.toml\. Remove hooks = false/);
    assert.match(off.gemini, /^FAIL .*Gemini CLI will not run them: hooksConfig\.enabled is false in .*settings\.json\. Set hooksConfig\.enabled to true/);
    assert.equal(off.gemini.split("\n").length, 1, "no second line says OK");

    // What `claude plugin disable align@skills-dir` of Claude Code 2.1.357 writes.
    write(path.join(t.claudeDir, "settings.json"), { enabledPlugins: { "align@skills-dir": false } });
    const again = await runCli(t, ["install", "--claude", "--codex", "--gemini"]);
    assert.match(again.stdout, /Warning: Claude Code: installed, but Claude Code will not run them: the Align plugin is turned off in .*settings\.json\. Run `claude plugin enable align@skills-dir`\./);
    assert.match(again.stdout, /Warning: Codex: installed, but Codex will not run them: hooks = false/);
    assert.match(again.stdout, /Warning: Gemini CLI: installed, but Gemini CLI will not run them: hooksConfig\.enabled is false/);
  });

  test("Codex hooks are trusted only as Codex itself records them", () => {
    const t = env();
    const marker = "/home/dev/.align/bin/current/hook.js";
    const align = (event: string, matcher?: string) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: `'/usr/bin/node' '${marker}' codex ${event}`, timeout: 5 }] });
    write(path.join(t.codexHome, "hooks.json"), {
      hooks: {
        SessionStart: [align("SessionStart")],
        UserPromptSubmit: [align("UserPromptSubmit")],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo theirs" }] }, align("PreToolUse", "*")],
        Stop: [align("Stop")],
      },
    });
    // `currentHash` of `hooks/list` from Codex 0.179.0 for this hooks.json.
    const hashes = {
      "pre_tool_use:1:0": "sha256:8698e1887ba8f704b798b10418673e8c8cea0ff058254f2110ce2a114be0a87e",
      "session_start:0:0": "sha256:2d5e2dcda19ca37933b1a5f4798d77d9681af9c755d19590a31d898ef447f909",
      "user_prompt_submit:0:0": "sha256:8388acc522f7fa571476ac8a07434bb983840a9f784691f88ee499037ca5edd7",
      "stop:0:0": "sha256:7a66288e254bd44bde8211f4636c5f3ce9d7b773494727654ac5f7b972cd6a10",
    };
    const none = path.join(t.root, "no-company-settings");
    const config = path.join(t.codexHome, "config.toml");
    const off = () => codexHooksOff(t.codexHome, marker, t.root, none);
    assert.equal(off()?.why, "not trusted yet, so Codex skips them");
    assert.equal(off()?.trust, true);
    const trusted = trust(t.codexHome, hashes);
    write(config, trusted);
    assert.equal(off(), null);
    // The same as one line per hook, and a `hooks = false` that is not Codex's switch.
    write(config, `[hooks.state]\n${trusted.split("\n\n").slice(1).map((s) => s.replace(/^\[hooks\.state\.(.*)\]\n(.*)\n?$/, "$1 = { $2 }")).join("\n")}\n\n[mcp_servers.x]\nhooks = false\n`);
    assert.equal(off(), null);
    write(config, trusted.replace("8698e1887ba8", "000000000000").replace(/(7a66288e.*")/, '$1\nenabled = false'));
    assert.equal(off()?.why, "Codex skips some: PreToolUse (changed since you trusted them); Stop (turned off in Codex)");
    assert.equal(off()?.fix, "In Codex, type /hooks, then trust and turn on the Align hooks. Codex sessions you start after that run them.");
    assert.equal(off()?.trust, undefined, "install says it: the person turned one off");
    write(config, trusted.replaceAll(/(trusted_hash.*)/g, "$1\nenabled = false"));
    assert.deepEqual(off(), { why: "turned off in Codex, so Codex skips them", fix: "In Codex, type /hooks, then turn on the Align hooks. Codex sessions you start after that run them." });
  });

  test("Codex hooks switched off are found in every form and file Codex reads, and nowhere else", () => {
    const t = env();
    // The repository a worktree names is its real path; a Mac's temp folder is reached through a link.
    const root = fs.realpathSync(t.root);
    const [company, repo] = [path.join(root, "company"), path.join(root, "repo")];
    const [own, main] = [path.join(t.codexHome, "config.toml"), path.join(repo, ".codex", "config.toml")];
    const file = (cwd = repo) => / in (\/.*?\.toml)/.exec(codexHooksOff(t.codexHome, "hook.js", cwd, company)?.why ?? "")?.[1] ?? null;
    // `hooks/list` of Codex 0.179.0 has no hook with the first ten and all of them with the next four.
    for (const [text, off] of [
      ["[features]\nhooks = false", true], ["features = { hooks = false }", true], ['["features"]\r\nhooks = false # off', true],
      ["features.hooks = false", true], ["[ features ]\ncodex_hooks = false", true], ['notify = [\n  "]", # none\n]\n[features]\n"hooks" = false', true],
      ["['features']\nhooks = false", true], ['["\\u0066eatures"]\nhooks = false', true], ["features = { # note\n hooks = false }", true], ['x = [\n  ["a"],\n]\nfeatures.hooks = false', true],
      ["[features]\nhooks = true\ncodex_hooks = false", false], ["[features]\n# hooks = false", false], ["[mcp_servers.x]\nenabled = false\nhooks = false", false],
      ['developer_instructions = """\n[features]\nhooks = false\n"""', false], ["[features", false],
    ] as [string, boolean][]) {
      write(own, `${text}\n`);
      assert.equal(file(), off ? own : null, text);
    }
    // A project's file counts once Codex trusts the project, the nearest file first.
    const [folder, tree] = [path.join(repo, "web"), path.join(root, "tree")];
    write(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    write(path.join(repo, ".git", "worktrees", "tree", "gitdir"), `${path.join(tree, ".git")}\n`);
    write(path.join(repo, ".git", "worktrees", "tree", "commondir"), "../..\n");
    write(path.join(tree, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "tree")}\n`);
    for (const dir of [repo, tree]) write(path.join(dir, ".codex", "config.toml"), "features = { hooks = false }\n");
    fs.mkdirSync(folder);
    const trusts = (dir: string, level: string) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "${level}"\n`;
    write(own, "[features]\nhooks = true\n");
    assert.deepEqual([file(), file(folder), file(tree)], [null, null, null]);
    write(own, `[features]\nhooks = true\n${trusts(repo, "trusted")}`);
    assert.deepEqual([file(), file(folder), file(tree)], [main, main, path.join(tree, ".codex", "config.toml")]);
    write(own, trusts(repo, "trusted") + trusts(tree, "untrusted"));
    assert.equal(file(tree), null);
    write(path.join(folder, ".codex", "config.toml"), "[features]\nhooks = true\n");
    assert.deepEqual([file(), file(folder)], [main, null]);
    // A company's managed_config.toml wins over all of them, its config.toml over none.
    write(path.join(company, "managed_config.toml"), "[features]\nhooks = false\n");
    assert.equal(file(folder), path.join(company, "managed_config.toml"));
    assert.match(codexHooksOff(t.codexHome, "hook.js", folder, company)!.why, /, which your company sets$/);
    fs.renameSync(path.join(company, "managed_config.toml"), path.join(company, "config.toml"));
    assert.deepEqual([file(folder), file(t.root)], [null, path.join(company, "config.toml")]);
    write(own, "[features]\nhooks = true\n");
    assert.equal(file(t.root), null);
  });

  test("Gemini CLI: the file that decides is named, and Align's hooks in a list of disabled ones", () => {
    const t = env();
    const [company, repo, mine] = [path.join(t.root, "company"), path.join(t.root, "repo"), path.join(t.root, "home", ".gemini", "settings.json")];
    const files = [path.join(company, "settings.json"), path.join(repo, ".gemini", "settings.json"), mine, path.join(company, "system-defaults.json")];
    const off = (vars = {}) => geminiHooksOff(mine, ["align-before-tool", "align-after-tool"], vars, repo, company);
    for (const [i, file] of files.entries()) {
      for (const f of files) fs.rmSync(f, { force: true });
      write(file, { hooksConfig: { enabled: false } });
      const theirs = file.startsWith(company);
      assert.equal(off()?.why, theirs ? `Gemini CLI will not run them: hooksConfig.enabled = false in ${file}, which your company sets` : `Gemini CLI will not run them: hooksConfig.enabled is false in ${file}`);
      for (const f of files.slice(i + 1)) write(f, { hooksConfig: { enabled: true } });
      assert.ok(off(), "a file it wins over does not turn them on");
      if (i) write(files[i - 1], { hooksConfig: { enabled: true } });
      assert.equal(off() === null, i > 0, "a file that wins over it does");
      write(file, { hooksConfig: { disabled: ["theirs", "align-before-tool"] } });
      assert.match(off()!.why, theirs ? /hooksConfig\.disabled with align-before-tool in .*, which your company sets$/ : /^Gemini CLI will not run align-before-tool: hooksConfig\.disabled names it in /);
      assert.ok(off()!.why.includes(file));
    }
    for (const f of files) fs.rmSync(f, { force: true });
    const elsewhere = path.join(t.root, "elsewhere.json");
    write(elsewhere, { hooksConfig: { enabled: false } });
    for (const name of ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "GEMINI_CLI_SYSTEM_DEFAULTS_PATH"]) assert.ok(off({ [name]: elsewhere })?.why.includes(elsewhere), name);
    assert.equal(off(), null);
  });

  test("a company's settings that keep Align out are named, with their file", () => {
    const t = env();
    const company = path.join(t.root, "company");
    const claude = (files: Record<string, object>) => {
      fs.rmSync(company, { recursive: true, force: true });
      for (const [name, doc] of Object.entries(files)) write(path.join(company, name), doc);
      return claudeHooksOff(t.claudeDir, t.root, company);
    };
    const [main, extra] = ["managed-settings.json", "managed-settings.d/20-plugins.json"];
    const skills = { source: "skills-dir" };
    const named: [Record<string, object>, string, string][] = [
      [{ [main]: { strictPluginOnlyCustomization: ["mcp"] } }, "strictPluginOnlyCustomization", main],
      [{ [main]: { strictKnownMarketplaces: [{ source: "github", repo: "acme-corp/plugins" }] } }, "strictKnownMarketplaces", main],
      [{ [extra]: { strictKnownMarketplaces: [] } }, "strictKnownMarketplaces", extra],
      [{ [extra]: { blockedMarketplaces: [skills] } }, "blockedMarketplaces", extra],
      [{ [main]: { allowManagedHooksOnly: true } }, "allowManagedHooksOnly", main],
      [{ [main]: { disableAllHooks: false }, [extra]: { disableAllHooks: true } }, "disableAllHooks", extra],
      [{ [main]: { enabledPlugins: { "align@skills-dir": false } } }, 'enabledPlugins "align@skills-dir": false', main],
    ];
    for (const [files, setting, file] of named) {
      const off = claude(files);
      assert.equal(off?.why, `Claude Code will not run them: ${setting} in ${path.join(company, file)}, which your company sets`);
      assert.match(off!.fix, /packages\/align-agent\/README\.md#for-administrators$/);
    }
    for (const files of [
      {},
      { [main]: { strictKnownMarketplaces: [] }, [extra]: { strictKnownMarketplaces: [skills] } },
      { [main]: { allowManagedHooksOnly: true, disableAllHooks: true }, [extra]: { allowManagedHooksOnly: false, disableAllHooks: false } },
      { [main]: { allowManagedHooksOnly: true, enabledPlugins: { "align@skills-dir": true } } },
      { [main]: { strictPluginOnlyCustomization: [], blockedMarketplaces: [{ source: "github", repo: "x/y" }] } },
      { "managed-settings.d/.20-plugins.json": { disableAllHooks: true } },
    ]) {
      assert.equal(claude(files), null, JSON.stringify(files));
    }
    // The file nearest to the work decides among the person's own.
    write(path.join(t.claudeDir, "settings.json"), { disableAllHooks: true });
    write(path.join(t.root, ".claude", "settings.json"), { disableAllHooks: false });
    assert.equal(claude({}), null);
    write(path.join(t.root, ".claude", "settings.local.json"), { disableAllHooks: true });
    assert.match(claude({})!.why, /disableAllHooks is true in .*settings\.local\.json$/);

    const codex = (rules: string) => {
      write(path.join(company, "requirements.toml"), rules);
      return codexHooksOff(t.codexHome, "hook.js", t.root, company);
    };
    write(path.join(t.codexHome, "config.toml"), "[features]\nhooks = false\n");
    assert.match(codex("allow_managed_hooks_only = true\n\n[features]\nhooks = true\n")!.why, /^Codex will not run them: allow_managed_hooks_only = true in .*requirements\.toml, which your company sets$/);
    assert.match(codex("[features]\nhooks = false # none\n")!.why, /^Codex will not run them: hooks = false in .*requirements\.toml, which your company sets$/);
    assert.match(codex("[features]\ncodex_hooks = false\n")!.why, /codex_hooks = false in .*requirements\.toml/);
    assert.equal(codex("[features]\nhooks = true\n"), null, "a company that pins hooks on wins over the person's file");
  });

  test("OpenCode: only a version the plugin was built for is OK", async () => {
    const t = env();
    const bin = path.join(t.root, "bin");
    const opencode = (version: string) => {
      write(path.join(bin, "opencode"), `#!/bin/sh\necho x >> "$0.runs"\necho "${version}"\n`);
      fs.chmodSync(path.join(bin, "opencode"), 0o755);
      return { PATH: `${bin}${path.delimiter}${t.env.PATH}` };
    };
    const [paths, plugin] = [resolveHarnessPaths(null, t.env), path.join(t.env.HOME!, ".config", "opencode", "plugins", "align.ts")];
    const old = await runCli(t, ["install", "--opencode"], opencode("1.18.28"));
    assert.equal(old.code, 0);
    assert.match(old.stdout, /Warning: OpenCode: installed, but OpenCode 1\.18\.28 does not load it: Align's plugin needs OpenCode 1\.18\.29 or later, or OpenCode 2\. Update OpenCode with `opencode upgrade`\./);
    const runs = path.join(bin, "opencode.runs");
    fs.rmSync(runs);
    const refused = await runCli(t, ["doctor"], opencode("1.18.28"));
    assert.equal(fs.readFileSync(runs, "utf8"), "x\n", "doctor starts OpenCode once: one that hangs costs five seconds");
    const said = refused.stdout.split("\n").filter((l) => l.slice(6).startsWith("opencode plugin"));
    assert.equal(said.length, 1);
    assert.match(said[0], /^FAIL .*OpenCode 1\.18\.28 does not load it/);
    assert.equal(refused.code, 1);
    const at = async (version: string) => {
      const env = { ...t.env, ...opencode(version) };
      assert.equal(ADAPTERS.opencode.hooksOff!(paths, env), null);
      const [check] = await ADAPTERS.opencode.doctor({ paths, env, alignHome: t.home, nodePath: process.execPath, hookJs: "" });
      return `${check.level} ${check.detail}`;
    };
    assert.match(await at("1.18.29"), /^ok installed for OpenCode 1\.18\.29 /);
    assert.match(await at("opencode 2.6.7"), /^ok installed for OpenCode 2\.6\.7 /);
    assert.match(await at("3.0.0"), /^warn .*not built for OpenCode 3\.0\.0/);
    assert.match(await at("no version"), /^warn .*`opencode --version` gives no version here/);
    // The file an earlier `align supervise install` wrote: OpenCode 1 loads it, OpenCode 2 takes only a default export.
    write(plugin, '// align-local-managed\nexport { AlignPlugin } from "/x/opencode-plugin.js";\n');
    assert.match(await at("2.6.7"), /^fail OpenCode 2\.6\.7 does not load .*align\.ts, which is for OpenCode 1\. Run `align install --opencode`/);
  });
});

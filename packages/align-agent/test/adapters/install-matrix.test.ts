// Install, edit, install again, edit, uninstall, for every app whose settings Align edits: the user's own settings stay
// as the user left them, no Align entry is left, and what uninstall prints is true.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { backupsOf } from "../../src/adapters/shared/config-editor.ts";
import { resolveHarnessPaths } from "../../src/adapters/registry.ts";
import { install, uninstall, type InstallOptions } from "../../src/install.ts";
import { writeAtomic } from "../../src/supervision/install/fsx.ts";

type Doc = Record<string, any>;
type App = "gemini" | "cursor" | "codex" | "antigravity" | "opencode" | "claude";

const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** The settings files Align edits for each app, and the event a user's own hook goes in. */
const FILES: Record<App, { file: string; hook?: string; mcp?: string; flat?: boolean }[]> = {
  gemini: [{ file: ".gemini/settings.json", hook: "BeforeTool", mcp: "mcpServers" }],
  cursor: [{ file: ".cursor/hooks.json", hook: "preToolUse", flat: true }, { file: ".cursor/mcp.json", mcp: "mcpServers" }],
  codex: [{ file: ".codex/hooks.json", hook: "Stop" }],
  antigravity: [{ file: ".gemini/config/hooks.json", hook: "PreToolUse" }, { file: ".gemini/config/mcp_config.json", mcp: "mcpServers" }],
  opencode: [{ file: ".config/opencode/opencode.json", mcp: "mcp" }],
  claude: [{ file: ".claude.json", mcp: "mcpServers" }],
};
const APPS = Object.keys(FILES) as App[];
const URL = "https://align.example/api/mcp";

function sandbox(app: App) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "align-matrix-"));
  dirs.push(home);
  const dist = path.join(home, "dist");
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, "hook.js"), "// hook\n");
  const env = { HOME: home, ALIGN_HOME: path.join(home, ".align"), PATH: "" };
  const h = resolveHarnessPaths(null, env);
  const paths = { home, alignHome: h.alignHome, claudeDir: h.claudeDir, claudeJson: h.claudeJson, codexHome: h.codexHome, launchAgents: h.launchAgents };
  const marker = path.join(h.alignHome, "bin", "current", "hook.js");
  return {
    home,
    marker,
    alignHome: h.alignHome,
    at: (f: string) => path.join(home, f),
    install: (o: Partial<InstallOptions> = {}) =>
      install(paths, { [app]: true, remoteMcpUrl: URL, dryRun: false, distDir: dist, version: "1.0.0", nodePath: "/usr/bin/node", env, ...o }).lines.join("\n"),
    uninstall: (purge = false) => uninstall(paths, { purge, env }).join("\n"),
  };
}

const read = (f: string): Doc => JSON.parse(fs.readFileSync(f, "utf8"));
const write = (f: string, doc: unknown, indent = 2) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(doc, null, indent) + "\n");
};
const alignHooks = (f: string, marker: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(marker).length - 1 : 0);
/** Seeded, so a failure repeats. */
function random(seed: number) {
  let x = seed;
  return (n: number) => ((x = (x * 1103515245 + 12345) % 2147483648), Math.floor((x / 2147483648) * n));
}

describe("install, edits and uninstall in any order", () => {
  for (const app of APPS) {
    test(`${app}: 60 random orders leave exactly the user's own settings`, () => {
      for (let seed = 1; seed <= 60; seed++) {
        const next = random(seed * 7919);
        const s = sandbox(app);
        const log: string[] = [];
        // What each file would hold if Align had never been installed.
        const mine = new Map<string, Doc | null>();
        for (const { file, hook, flat } of FILES[app]) {
          const own = { command: "/usr/local/bin/mine.sh", timeout: 9 };
          const start: Doc | null = next(3) === 0 ? null : { theme: "dark", list: [1, { a: 2 }], ...(hook && next(2) ? { hooks: { [hook]: [flat ? own : { matcher: "x", hooks: [own] }] } } : {}) };
          mine.set(file, start);
          if (start) {
            write(s.at(file), start, next(2) ? 4 : 2);
            fs.chmodSync(s.at(file), 0o640);
          }
          log.push(`${file} ${start ? "existed" : "absent"}`);
        }
        /** The same edit in the real file and in the one Align never touches. */
        const edit = (n: number) => {
          for (const { file, hook, mcp, flat } of FILES[app]) {
            const f = s.at(file);
            if (!fs.existsSync(f)) continue;
            const kind = next(6);
            const real = read(f);
            const model = mine.get(file) ?? {};
            for (const d of [real, model]) {
              if (kind === 0) d[`added${n}`] = { deep: [n] };
              if (kind === 1) d.theme = `light${n}`;
              if (kind === 2) delete d.theme;
              if (kind === 3 && hook) ((d.hooks ??= {})[hook] ??= []).unshift(flat ? { command: `own${n}` } : { hooks: [{ type: "command", command: `own${n}` }] });
              if (kind === 4 && mcp) (d[mcp] ??= {})[`other${n}`] = { command: "other" };
            }
            log.push(`edit ${file} ${kind}`);
            write(f, real, next(2) ? 4 : 2);
            if (mine.get(file) || Object.keys(model).length) mine.set(file, model);
          }
        };
        const installs = 1 + next(4);
        for (let i = 0; i < installs; i++) {
          const noMcp = next(3) === 0;
          log.push(`install${noMcp ? " without MCP" : ""}`);
          s.install({ noMcp });
          if (next(3)) edit(i);
        }
        const there = FILES[app].reduce((n, { file }) => n + alignHooks(s.at(file), s.marker), 0);
        const said = s.uninstall();
        const why = `seed ${seed}: ${log.join("; ")}\n${said}`;
        const counted = [...said.matchAll(/Removed (\d+) Align hook handlers/g)].reduce((n, m) => n + Number(m[1]), 0);
        assert.equal(counted, there, why);
        for (const { file } of FILES[app]) {
          const f = s.at(file);
          const want = mine.get(file) ?? null;
          const existed = log.includes(`${file} existed`);
          if (!want || (!existed && !Object.keys(want).length)) {
            assert.equal(fs.existsSync(f), false, `${file}, which Align made and the user left nothing in, is gone again. ${why}`);
            continue;
          }
          const got = read(f);
          // Cursor needs its format number in a file that has hooks.
          if (file.endsWith("cursor/hooks.json") && want.version === undefined) delete got.version;
          assert.deepEqual(got, want, `${file}. ${why}`);
          if (existed) assert.equal(fs.statSync(f).mode & 0o777, 0o640, why);
          for (const b of backupsOf(f)) assert.ok(said.includes(`Kept ${b}`), `a backup left is named. ${why}`);
        }
      }
    });
  }
});

describe("what uninstall may not lose", () => {
  test("a backup stays while it holds a setting the file no longer has, and says so", () => {
    const s = sandbox("gemini");
    const f = s.at(".gemini/settings.json");
    write(f, { theme: "dark", keys: { mine: "precious" } });
    s.install();
    write(f, { theme: "dark" });
    s.install();
    const said = s.uninstall();
    assert.deepEqual(read(f), { theme: "dark" });
    const left = backupsOf(f);
    assert.equal(left.length, 1);
    assert.equal(read(left[0]).keys.mine, "precious");
    assert.match(said, /Kept .*: it holds settings that are no longer in /);
    assert.match(said, /Removed 1 backup file\(s\)/);
  });

  test("a changed plain value is no reason to leave a copy behind; a changed list is", () => {
    const s = sandbox("gemini");
    const f = s.at(".gemini/settings.json");
    write(f, { starts: 1, allow: ["a", "b"] });
    s.install();
    write(f, { ...read(f), starts: 2 });
    s.uninstall();
    assert.deepEqual(read(f), { starts: 2, allow: ["a", "b"] });
    assert.deepEqual(backupsOf(f), []);
    s.install();
    write(f, { ...read(f), allow: ["a"] });
    assert.match(s.uninstall(), /Kept /);
    assert.deepEqual(read(backupsOf(f)[0]).allow, ["a", "b"]);
  });

  test("a settings file that is gone leaves its backup, the only copy", () => {
    const s = sandbox("codex");
    const f = s.at(".codex/hooks.json");
    write(f, { note: "mine" });
    s.install();
    fs.rmSync(f);
    assert.match(s.uninstall(), /Kept .*: it holds settings that were in .*, which is gone/);
    assert.deepEqual(read(backupsOf(f)[0]), { note: "mine" });
  });

  for (const app of ["cursor", "gemini", "codex", "antigravity"] as App[]) {
    test(`${app}: a file with a typo is left alone, the hooks in it keep working, and a second uninstall finishes`, () => {
      const s = sandbox(app);
      const f = s.at(FILES[app][0].file);
      write(f, { theme: "dark" });
      s.install();
      const good = fs.readFileSync(f, "utf8");
      const bad = good.replace(/\}\s*$/, "");
      fs.writeFileSync(f, bad);
      for (const purge of [false, true]) {
        const said = s.uninstall(purge);
        assert.match(said, /Could not remove Align from .*\/(hooks|settings)\.json: /);
        assert.equal(/Removed \d+ Align hook handlers/.test(said), false, said);
        assert.equal(fs.readFileSync(f, "utf8"), bad);
        assert.equal(backupsOf(f).length, 1);
        assert.ok(fs.existsSync(s.marker), "the file the hooks run is still there");
      }
      fs.writeFileSync(f, good);
      s.uninstall(true);
      assert.deepEqual(read(f), { theme: "dark" });
      assert.deepEqual(backupsOf(f), []);
      assert.equal(fs.existsSync(s.alignHome), false);
    });
  }

  test("installing over a file with a typo leaves it alone, says so, and still sets up the other apps", () => {
    const s = sandbox("cursor");
    fs.mkdirSync(s.at(".cursor"), { recursive: true });
    fs.writeFileSync(s.at(".cursor/hooks.json"), "{ oops");
    const said = s.install({ codex: true, gemini: true });
    assert.match(said, /Skipped .*\.cursor\/hooks\.json because it is not a valid JSON object/);
    assert.equal(fs.readFileSync(s.at(".cursor/hooks.json"), "utf8"), "{ oops");
    assert.ok(alignHooks(s.at(".gemini/settings.json"), s.marker) > 0);
    s.uninstall();
    assert.equal(fs.existsSync(s.at(".gemini/settings.json")), false);
    assert.equal(fs.existsSync(s.at(".codex/hooks.json")), false);
  });

  test("an Align MCP entry the user had before install is theirs", () => {
    const s = sandbox("cursor");
    const f = s.at(".cursor/mcp.json");
    const own = { mcpServers: { align: { url: "https://other.example/api/mcp", headers: { a: "b" } } } };
    write(f, own);
    s.install();
    s.install();
    assert.equal(read(f).mcpServers.align.url, URL);
    s.uninstall();
    assert.deepEqual(read(f), own);
  });

  test("Codex config.toml: only Align's block goes, byte for byte, and a block without its end is left and named", () => {
    const s = sandbox("codex");
    const f = s.at(".codex/config.toml");
    const block = "# >>> align (managed by `align install`; `align uninstall` removes this block) >>>\n[mcp_servers.align]\nurl = \"x\"\n# <<< align <<<\n";
    const before = 'model = "a"\n\n\n[features]\nfoo = true\n';
    fs.mkdirSync(path.dirname(f), { recursive: true });
    s.install();
    fs.writeFileSync(f, `${before}\n${block}\n\n[later]\nx = 1`, { mode: 0o640 });
    fs.chmodSync(f, 0o640);
    assert.match(s.uninstall(), /Removed Align managed block/);
    assert.equal(fs.readFileSync(f, "utf8"), `${before}\n\n[later]\nx = 1`);
    assert.equal(fs.statSync(f).mode & 0o777, 0o640);
    const cut = `${before}\n${block.replace("# <<< align <<<\n", "")}`;
    fs.writeFileSync(f, cut);
    assert.match(s.uninstall(), /Could not remove Align from .*config\.toml: the line "# <<< align <<<" .* is missing/);
    assert.equal(fs.readFileSync(f, "utf8"), cut);
  });
});

describe("settings that are a symbolic link", () => {
  for (const app of APPS) {
    test(`${app}: install and uninstall write the linked file and keep the link`, () => {
      const s = sandbox(app);
      for (const { file } of FILES[app]) {
        const real = s.at(`dotfiles/${file.replaceAll("/", "_")}`);
        write(real, { theme: "dark" });
        fs.chmodSync(real, 0o644);
        fs.mkdirSync(path.dirname(s.at(file)), { recursive: true });
        fs.symlinkSync(path.relative(path.dirname(s.at(file)), real), s.at(file));
      }
      s.install();
      for (const { file } of FILES[app]) {
        const real = s.at(`dotfiles/${file.replaceAll("/", "_")}`);
        assert.ok(fs.lstatSync(s.at(file)).isSymbolicLink(), "still a link after install");
        assert.match(fs.readFileSync(real, "utf8"), /align/, "the linked file got Align's entries");
        write(s.at(file), { ...read(real), later: true });
      }
      s.uninstall();
      for (const { file } of FILES[app]) {
        const real = s.at(`dotfiles/${file.replaceAll("/", "_")}`);
        assert.ok(fs.lstatSync(s.at(file)).isSymbolicLink(), "still a link after uninstall");
        const { version: _, ...left } = read(real);
        assert.deepEqual(left, { theme: "dark", later: true });
        assert.equal(fs.statSync(real).mode & 0o777, 0o644);
      }
    });
  }

  test("the background service's own config writes keep the link", () => {
    const s = sandbox("codex");
    write(s.at("dotfiles/mcp.json"), { theme: "dark" });
    fs.symlinkSync(s.at("dotfiles/mcp.json"), s.at("mcp.json"));
    writeAtomic(s.at("mcp.json"), "{}\n");
    assert.ok(fs.lstatSync(s.at("mcp.json")).isSymbolicLink());
    assert.equal(fs.readFileSync(s.at("dotfiles/mcp.json"), "utf8"), "{}\n");
  });

  test("a link to a file that does not exist yet gets the file, and is a link to nothing again after uninstall", () => {
    const s = sandbox("codex");
    fs.mkdirSync(s.at(".codex"), { recursive: true });
    fs.symlinkSync(s.at("dotfiles/hooks.json"), s.at(".codex/hooks.json"));
    s.install();
    assert.ok(alignHooks(s.at("dotfiles/hooks.json"), s.marker) > 0);
    s.uninstall();
    assert.ok(fs.lstatSync(s.at(".codex/hooks.json")).isSymbolicLink());
    assert.equal(fs.existsSync(s.at("dotfiles/hooks.json")), false);
  });
});

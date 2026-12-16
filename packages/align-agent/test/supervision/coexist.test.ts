// Living next to an earlier Align (align-agent) that used ~/.align with its own schema and credentials. All files here
// are SYNTHETIC stand-ins with the earlier layout's names.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/supervision/db/open.ts";
import { alignHome, homeFromScript } from "../../src/supervision/paths.ts";
import { install } from "../../src/supervision/install/install.ts";
import { tmpHome } from "./helpers.ts";

test("a database created by another program is refused, not modified", () => {
  const dir = path.join(tmpHome(), ".align");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "align.db");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE sessions (local_id TEXT PRIMARY KEY, harness TEXT); CREATE TABLE root_turns (seq INTEGER PRIMARY KEY);");
  old.close();
  const before = fs.readFileSync(file);
  assert.throws(() => openDb(file), /created by another program \(tables: sessions, root_turns\)/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("install refuses a home holding an earlier Align's record or credentials", () => {
  const home = tmpHome();
  const ah = path.join(home, ".align");
  fs.mkdirSync(ah, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ALIGN_NO_SERVICE: "1" };
  for (const k of ["ALIGN_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) delete env[k];
  fs.writeFileSync(path.join(ah, "install.json"), JSON.stringify({ version: "0.2.0", claude: { plugin: "x" } }));
  assert.throws(() => install({ env, distDir: path.resolve("dist/supervision"), service: false }), /belongs to an earlier Align/);
  fs.rmSync(path.join(ah, "install.json"));
  fs.writeFileSync(path.join(ah, "credentials.json"), "{}");
  fs.writeFileSync(path.join(ah, "device_key"), "synthetic");
  assert.throws(() => install({ env, distDir: path.resolve("dist/supervision"), service: false }), /holds another Align's data \(credentials\.json, device_key\)/);
});

test("installed entry points locate their own home; ALIGN_HOME still wins", () => {
  assert.equal(homeFromScript("/u/x/.align-local/bin/current/hook.js"), "/u/x/.align-local");
  assert.equal(homeFromScript("/u/x/project/dist/cli.js"), null);
  assert.equal(alignHome({ HOME: "/u/x" }, "/u/x/.align-local/bin/current/daemon.js"), "/u/x/.align-local");
  assert.equal(alignHome({ HOME: "/u/x", ALIGN_HOME: "/elsewhere" }, "/u/x/.align-local/bin/current/daemon.js"), "/elsewhere");
  assert.equal(alignHome({ HOME: "/u/x" }, "/u/x/project/dist/cli.js"), "/u/x/.align");
});

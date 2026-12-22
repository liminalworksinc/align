// The installed service, MCP entries and hooks name a Node path that outlives an upgrade of Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectUnified, installUnified, uninstallUnified } from "../../src/supervision/install/unified.ts";
import { serviceFile, UNIFIED_LABEL } from "../../src/supervision/install/service.ts";
import { tmpHome } from "./helpers.ts";

test("install uses the stable node on PATH for the service, the MCP entries and the hooks", async () => {
  const user = tmpHome();
  const home = path.join(user, ".align-local");
  const node = path.join(user, "stable", "node"); // as /opt/homebrew/bin/node points into the Cellar
  fs.mkdirSync(path.dirname(node));
  fs.symlinkSync(process.execPath, node);
  for (const dir of [".claude", ".codex", ".cursor", ".gemini", ".gemini/config"]) fs.mkdirSync(path.join(user, dir), { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: user, PATH: path.dirname(node), ALIGN_NO_SERVICE: "1" };
  await installUnified(home, env, fileURLToPath(new URL("../../dist", import.meta.url)), {
    mcp: true, start: false, guardrails: false, steering: false, wake: false, workspaceHome: path.join(user, ".align"), ingress: { proxy: false, otlp: false },
  });
  const real = fs.realpathSync(process.execPath);
  const written = [path.join(home, "supervise-install.json"), path.join(user, ".claude.json"), path.join(user, ".codex", "config.toml"), path.join(user, ".cursor", "mcp.json")];
  const service = serviceFile(user, process.platform, UNIFIED_LABEL).file;
  for (const file of service ? [...written, service] : written) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.includes(node), `${file} names ${node}`);
    assert.ok(!text.includes(real), `${file} does not name ${real}`);
  }
  assert.ok(inspectUnified(home, env)!.every((c) => c.present));
  await uninstallUnified(home, env);
  assert.equal(fs.existsSync(path.join(user, ".cursor", "mcp.json")), false);
});

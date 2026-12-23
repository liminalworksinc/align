// `align supervise stop`. No test here runs launchctl or systemctl: every service manager call goes to a fake.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stopSupervision } from "../../src/supervision/install/stop.ts";
import { launchdPlist, serviceFile, systemdUnit, UNIFIED_LABEL } from "../../src/supervision/install/service.ts";
import { uninstallUnified } from "../../src/supervision/install/unified.ts";
import { retireLegacyRegistrations } from "../../src/supervision/install/upgrade.ts";
import { layout } from "../../src/supervision/paths.ts";
import { isListening } from "../../src/supervision/socket.ts";

const made: string[] = [];
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function place() {
  const user = fs.mkdtempSync("/tmp/align-stop-"); // short: a socket path has a length limit
  made.push(user);
  const home = path.join(user, ".align-local");
  fs.mkdirSync(home, { mode: 0o700 });
  return { user, home, env: { HOME: user, PATH: process.env.PATH } as NodeJS.ProcessEnv, socket: layout(home).socket };
}

/** Something that answers /health on the socket, as the service does. */
async function service(socket: string, pid = 4242) {
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ ok: true, pid })));
  server.listen(socket);
  await once(server, "listening");
  return () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
}

function definition(kind: "launchd" | "systemd", user: string, home: string): string {
  const spec = { node: "/n", daemon: "/d", commandArgs: ["supervise", "up"], alignHome: home, port: 0, home: user, path: "/bin", log: "/l" };
  const file = serviceFile(user, kind === "launchd" ? "darwin" : "linux", UNIFIED_LABEL).file!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, kind === "launchd" ? launchdPlist(spec) : systemdUnit(spec));
  return file;
}

const never = () => assert.fail("must not be called");

test("stop does nothing, and says so, when nothing runs", async () => {
  const { home, env } = place();
  assert.deepEqual(await stopSupervision(home, env, { exec: never, kill: never }), ["Align supervision is not running."]);
});

test("stop asks launchd to unload the service of this home, and never signals it as well", async () => {
  const { user, home, env, socket } = place();
  const close = await service(socket);
  const file = definition("launchd", user, home);
  const calls: string[] = [];
  const domain = `gui/${os.userInfo().uid}`;
  const lines = await stopSupervision(home, env, {
    platform: "darwin", kill: never,
    exec: (command, args) => {
      calls.push([command, ...args].join(" "));
      if (args[0] === "print") return `${domain}/align-supervise = {\n\tactive count = 1\n\tpath = ${file}\n}\n`;
      void close();
      return "";
    },
  });
  assert.deepEqual(calls, [`launchctl print ${domain}/align-supervise`, `launchctl bootout ${domain}/align-supervise`]);
  assert.match(lines.join("\n"), /Stopped Align supervision[\s\S]*launchctl bootstrap/);
});

test("stop asks systemd to stop the unit of this home", async () => {
  const { user, home, env, socket } = place();
  const close = await service(socket);
  const file = definition("systemd", user, home);
  const calls: string[] = [];
  await stopSupervision(home, env, {
    platform: "linux", kill: never,
    exec: (command, args) => {
      calls.push([command, ...args.slice(0, 3)].join(" "));
      if (args[1] === "show") return `FragmentPath=${file}\nActiveState=active\n`;
      void close();
      return "";
    },
  });
  assert.deepEqual(calls, ["systemctl --user show align-supervise.service", "systemctl --user stop align-supervise.service"]);
});

test("stop leaves the service of another supervision home alone", async () => {
  const { user, home, env } = place();
  definition("launchd", user, path.join(user, "other-home"));
  assert.deepEqual(await stopSupervision(home, env, { platform: "darwin", exec: never, kill: never }), ["Align supervision is not running."]);
  definition("launchd", user, home);
  const calls: string[] = [];
  await stopSupervision(home, env, { platform: "darwin", kill: never, exec: (_c, args) => (calls.push(args[0]), "\tpath = /elsewhere/align-supervise.plist\n") });
  assert.deepEqual(calls, ["print"], "loaded from another file: not unloaded");
});

test("stop reports a service that goes on answering, and a refusal by the service manager", async () => {
  const { user, home, env, socket } = place();
  const close = await service(socket);
  await assert.rejects(stopSupervision(home, env, { exec: never, kill: () => {}, waitMs: 200 }), /did not stop \(it still answers/);
  const file = definition("launchd", user, home);
  await assert.rejects(stopSupervision(home, env, {
    platform: "darwin", kill: never, waitMs: 200,
    exec: (_c, args) => { if (args[0] === "print") return `\tpath = ${file}\n`; throw new Error("Boot-out failed: 5"); },
  }), /service manager refused: Boot-out failed: 5/);
  await close();
});

test("the stop command ends a service running in the foreground, and uninstall and upgrade name it", async (t) => {
  const { user, home, env, socket } = place();
  const script = fileURLToPath(new URL("../../src/supervision/cli.ts", import.meta.url));
  const program = `import { supervise } from ${JSON.stringify(script)}; process.exitCode = await supervise(process.argv.slice(1));`;
  const start = (...args: string[]) => spawn(process.execPath, ["--input-type=module", "-e", program, "--", ...args], {
    env: { ...process.env, ...env, ALIGN_HOME: path.join(user, ".align"), ALIGN_SUPERVISION_HOME: home, ALIGN_NO_SERVICE: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const up = start("up");
  t.after(() => up.kill("SIGKILL"));
  const ended = once(up, "exit");
  await once(up.stdout, "data");
  assert.equal(await isListening(socket), true);
  await assert.rejects(uninstallUnified(home, env), /align supervise stop/);
  assert.throws(() => retireLegacyRegistrations(home, env), /align supervise stop/);
  const stop = start("stop");
  let said = "";
  for (const stream of [stop.stdout, stop.stderr]) stream.on("data", (d) => (said += d));
  const [code] = await once(stop, "exit");
  assert.equal(code, 0, said);
  assert.match(said, /Stopped Align supervision/);
  assert.deepEqual((await ended)[0], 0, "a clean exit");
  assert.equal(await isListening(socket), false);
});

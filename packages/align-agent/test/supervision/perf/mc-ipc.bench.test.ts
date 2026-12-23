// Benchmark: the cost of naming and checking align-d's endpoint (platform/ipc.ts), which every hook client pays on
// every call. The homes, salts and socket below are SYNTHETIC, made in temp folders for this file. Run it alone (npm run
// test:supervision:perf): a wall-clock mean measured beside other test files also measures how busy the machine is.
import "../mc-support/no-network.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { IPC_PROOF_TIMEOUT_MS, PIPE_PREFIX, connectIpc, ipcEndpoint, isPrivateEndpoint, listenIpc } from "../../../src/supervision/platform/ipc.ts";
import http from "node:http";
import { tmpDir } from "../helpers.ts";

const N = 10_000;
const WARMUP = 500;
const posixOnly = { skip: process.platform === "win32" ? "Unix sockets are POSIX only (no Windows runner)" : false };

const cleanup: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
});

/** Mean milliseconds per call of fn over N calls, after a warm-up. */
function meanMs(fn: (i: number) => void): number {
  for (let i = 0; i < WARMUP; i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < N; i++) fn(i);
  return (performance.now() - t0) / N;
}

test(`${N} ipcEndpoint plus isPrivateEndpoint calls on POSIX average under 0.05 ms`, posixOnly, async () => {
  // A real 0600 socket, so isPrivateEndpoint does the same lstat a hook client does before it connects.
  const dir = fs.mkdtempSync("/tmp/align-mc-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const server = net.createServer((c) => c.end());
  const sock = ipcEndpoint(home, process.platform);
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  fs.chmodSync(sock, 0o600);
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())), () => fs.rmSync(dir, { recursive: true, force: true }));

  let privateCount = 0;
  const mean = meanMs(() => {
    const endpoint = ipcEndpoint(home, process.platform);
    if (isPrivateEndpoint(endpoint, process.platform)) privateCount++;
  });
  assert.equal(privateCount, N + WARMUP, "every check saw the private socket");
  console.log(`[bench] POSIX ipcEndpoint + isPrivateEndpoint mean ${(mean * 1000).toFixed(2)} us over ${N} calls`);
  assert.ok(mean < 0.05, `mean ${mean.toFixed(4)} ms is under 0.05 ms`);
});

test(`win32 pipe name computation with the salt read from a temp home averages under 0.5 ms over ${N} calls`, () => {
  const home = tmpDir("align-mc-ipc-bench-");
  fs.writeFileSync(path.join(home, "ipc-salt"), "5a17".repeat(16), { mode: 0o600 });
  const first = ipcEndpoint(home, "win32");
  assert.ok(first.startsWith(PIPE_PREFIX) && first !== PIPE_PREFIX + "unset");
  let same = 0;
  const mean = meanMs(() => {
    const name = ipcEndpoint(home, "win32");
    if (name === first && isPrivateEndpoint(name, "win32")) same++;
  });
  assert.equal(same, N + WARMUP, "every call read the salt and gave the same name");
  console.log(`[bench] win32 ipcEndpoint (salt read) + isPrivateEndpoint mean ${(mean * 1000).toFixed(2)} us over ${N} calls`);
  assert.ok(mean < 0.5, `mean ${mean.toFixed(4)} ms is under 0.5 ms`);
});

const PROOF_N = 300;
const PROOF_WARMUP = 30;

test(`D40: connect plus proof against align-d's gate averages under 5 ms over ${PROOF_N} connections, each inside the ${IPC_PROOF_TIMEOUT_MS} ms hook limit`, posixOnly, async (t) => {
  // The win32 pipe name is redirected to a Unix socket under /tmp; listenIpc puts the real proof gate on a real
  // http.Server there (its listen is the only call replaced). Each connection: connect, send the nonce, check the
  // HMAC answer, close.
  const dir = fs.mkdtempSync("/tmp/align-mc-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, "ipc-salt"), "9e3d".repeat(16), { mode: 0o600 });
  const pipe = ipcEndpoint(home, "win32");
  const sock = path.join(dir, "align.sock");
  const realConnect = net.createConnection;
  t.mock.method(net, "createConnection", ((p: unknown, ...rest: unknown[]) => (realConnect as (...a: unknown[]) => net.Socket).call(net, p === pipe ? sock : p, ...rest)) as typeof net.createConnection);
  const server = http.createServer((_req, res) => res.end());
  (server as unknown as { listen: (p: string, cb: () => void) => void }).listen = (_p, cb) => {
    net.Server.prototype.listen.call(server, sock, cb);
  };
  await listenIpc(server, pipe, "win32");
  cleanup.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }), () => fs.rmSync(dir, { recursive: true, force: true }));
  const once = async () => {
    const socket = await connectIpc(pipe, { timeoutMs: IPC_PROOF_TIMEOUT_MS });
    socket.destroy();
  };
  for (let i = 0; i < PROOF_WARMUP; i++) await once();
  let slowest = 0;
  const t0 = performance.now();
  for (let i = 0; i < PROOF_N; i++) {
    const s0 = performance.now();
    await once();
    slowest = Math.max(slowest, performance.now() - s0);
  }
  const mean = (performance.now() - t0) / PROOF_N;
  console.log(`[bench] D40 connect + proof mean ${(mean * 1000).toFixed(1)} us, slowest ${slowest.toFixed(2)} ms over ${PROOF_N} connections`);
  assert.ok(mean < 5, `mean ${mean.toFixed(3)} ms is under 5 ms`);
});

// Mission Control test network guard (D39). All hosts named in tests are SYNTHETIC; this file only refuses to reach them.
//
// Loaded with `--import` through NODE_OPTIONS, which mc-support/no-network.ts sets for every program a Mission
// Control test starts (see mcChildEnv), and imported by no-network.ts for the test process itself. A process with this
// file loaded can reach only this machine: a Unix socket path, a local Windows pipe (\\.\pipe\... or \\?\pipe\...),
// 127.0.0.1, ::1 or localhost. Any other destination throws an error with code ERR_ALIGN_TEST_NETWORK before a packet
// or a DNS query leaves the process:
//   - net.connect, net.createConnection and net.Socket.prototype.connect (every TCP client, http and https included)
//   - tls.connect
//   - dns.lookup and dns.promises.lookup, and dns.lookupService for an address that is not this machine
//   - every DNS query: the resolve* methods and reverse, on node:dns, dns.promises and both Resolver classes. These ask a
//     DNS server directly (never the hosts file), so they are refused for every name, localhost included
//   - UDP: dgram sockets' send and connect (a send on a connected socket was checked when it connected)
//   - globalThis.fetch and globalThis.WebSocket (a local URL still works, so a child can reach a test server or align-d)
//   - worker threads: every Worker loads this file too. A worker starts with fresh built-in modules and, with the default
//     env, never reads NODE_OPTIONS, so the patched Worker hands each one a copy of the env with this file in
//     NODE_OPTIONS, which a worker given its own env object does read. Not covered: a worker given SHARE_ENV (it does
//     not read NODE_OPTIONS) and a CommonJS eval worker (eval: true without type "module"), which Node starts without
//     running --import preloads. Align starts only file workers with the default env (engine/audit-scan.ts).
//
// Unlike test/fixtures/block-net.mjs this does not refuse to import node:net or node:child_process, so tests can still
// start the CLI and talk to align-d over its socket. Built-in modules are reached through process.getBuiltinModule, so
// this file also loads when a resolve hook such as block-net.mjs refuses those imports.
//
// It also refuses two outside programs that the PATH shims (mc-support/shims) cannot stand in for, because the product
// starts them by a fixed absolute path and never looks at PATH: the macOS notifier /usr/bin/osascript and Windows
// PowerShell (a path that ends in powershell.exe; src/supervision/platform/notify.ts). child_process spawn, spawnSync,
// execFile, execFileSync, exec and execSync throw an error with code ERR_ALIGN_TEST_PROGRAM for them, before anything
// starts, and append "<name> <args>" to the marker file named by ALIGN_MC_SHIM_MARKER, the file the shims write and
// assertNoShimRun reads. So a test, or a program a test starts, that would show a real desktop banner fails its file
// the same way a shimmed program does. Every other program starts as before.

const net = process.getBuiltinModule("node:net");
const tls = process.getBuiltinModule("node:tls");
const dns = process.getBuiltinModule("node:dns");
const dgram = process.getBuiltinModule("node:dgram");
const workerThreads = process.getBuiltinModule("node:worker_threads");
const { fileURLToPath } = process.getBuiltinModule("node:url");
const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");

/** This file as an --import specifier: its file URL, which has no spaces and is valid on every OS. */
const SELF_URL = import.meta.url;
const SELF_PATH = fileURLToPath(SELF_URL);

/** NODE_OPTIONS that loads this file, keeping what was there; unchanged when it already names this file. */
export function withThisGuard(nodeOptions) {
  const cur = String(nodeOptions ?? "").trim();
  if (cur.includes(SELF_URL) || cur.includes(SELF_PATH)) return cur;
  return cur ? `${cur} --import ${SELF_URL}` : `--import ${SELF_URL}`;
}

export const NETWORK_GUARD_CODE = "ERR_ALIGN_TEST_NETWORK";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** True for the hosts a test may reach. No host at all means Node's default, localhost. */
export function isLocalHost(host) {
  if (host === undefined || host === null || host === "") return true;
  let h = String(host).trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return LOCAL_HOSTS.has(h);
}

/**
 * True for a Unix socket path or a pipe on this machine. On Windows a \\server\pipe\name path reaches another computer,
 * so only \\.\pipe\ and \\?\pipe\ count there; on other systems every socket path is local.
 */
export function isLocalPath(p, platform = process.platform) {
  const s = String(p);
  if (platform !== "win32" || (!s.startsWith("\\\\") && !s.startsWith("//"))) return true;
  return /^[\\/]{2}[.?][\\/]pipe[\\/]/i.test(s);
}

/** True for a URL a test may fetch or open: http(s) or ws(s) to a local host, or a data: or blob: URL. */
export function isLocalUrl(url) {
  if (url.protocol === "data:" || url.protocol === "blob:") return true;
  return ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && isLocalHost(url.hostname);
}

export function networkBlocked(what, target) {
  const err = new Error(`Align test network guard: ${what} to ${target} is blocked. Tests may reach only a Unix socket, a local pipe, 127.0.0.1, ::1 or localhost.`);
  err.code = NETWORK_GUARD_CODE;
  return err;
}

/** Where a net.connect-style call is going: { path } or { host, port }. Handles every argument form Node accepts. */
function destination(args) {
  // net.connect hands Socket#connect its arguments already normalized, as one array [options, callback].
  const a = Array.isArray(args[0]) ? args[0] : args;
  const first = a[0];
  if (first !== null && typeof first === "object") {
    if (first.path !== undefined && first.path !== null && first.path !== "") return { path: first.path };
    return { host: first.host ?? first.hostname, port: first.port };
  }
  if (typeof first === "string" && !/^\s*\d+\s*$/.test(first)) return { path: first };
  return { host: typeof a[1] === "string" ? a[1] : undefined, port: first };
}

function check(what, dest) {
  if (dest.path !== undefined) {
    if (isLocalPath(dest.path)) return;
    throw networkBlocked(what, String(dest.path));
  }
  if (isLocalHost(dest.host)) return;
  throw networkBlocked(what, `${dest.host}${dest.port !== undefined ? `:${dest.port}` : ""}`);
}

function urlOf(input) {
  try {
    if (input instanceof URL) return input;
    if (typeof input === "string") return new URL(input);
    if (input && typeof input.url === "string") return new URL(input.url);
  } catch {
    /* not a URL */
  }
  return null;
}

export const PROGRAM_GUARD_CODE = "ERR_ALIGN_TEST_PROGRAM";

/**
 * The name of a program started by a fixed path that no PATH shim can replace, or null: "osascript" for exactly
 * /usr/bin/osascript, "powershell" for any path that ends in powershell.exe (either slash, any case). A bare
 * "osascript" or "powershell" is found on PATH, where the shim is first, so it is not named here.
 */
export function fixedPathProgram(file) {
  const f = String(file ?? "");
  if (f === "/usr/bin/osascript") return "osascript";
  if (/(^|[\\/])powershell\.exe$/i.test(f)) return "powershell";
  return null;
}

/** The same for a shell command line (exec, execSync): the first such path it mentions. */
function fixedPathProgramIn(command) {
  const c = String(command ?? "");
  if (/(^|[\s"'=;&|(])\/usr\/bin\/osascript(?=$|[\s"';&|)])/.test(c)) return "osascript";
  if (/powershell\.exe(?=$|[\s"';&|)])/i.test(c)) return "powershell";
  return null;
}

/** Record the refused start where the shims record theirs, and build the error. The marker is read at call time. */
function refuseProgram(name, args) {
  const fs = process.getBuiltinModule("node:fs");
  const os = process.getBuiltinModule("node:os");
  const path = process.getBuiltinModule("node:path");
  const marker = process.env.ALIGN_MC_SHIM_MARKER || path.join(os.tmpdir(), "align-mc-shim-unscoped.log");
  try {
    fs.appendFileSync(marker, `${name} ${(Array.isArray(args) ? args : []).map(String).join(" ")}\n`);
  } catch {
    /* the refusal below still stops the program */
  }
  const err = new Error(`Align test guard: ${name} is not run in Mission Control tests. Give the code under test a fake notifier or runner.`);
  err.code = PROGRAM_GUARD_CODE;
  return err;
}

const INSTALLED = Symbol.for("align.test.noEgress");

if (!globalThis[INSTALLED]) {
  globalThis[INSTALLED] = true;

  // Outside programs started by a fixed path (see the header). execFile and exec call Node's own spawn, not the
  // exported one, so each exported function is wrapped.
  const childProcess = process.getBuiltinModule("node:child_process");
  const promisifyCustom = process.getBuiltinModule("node:util").promisify.custom;
  /** Wrap one exported starter: `named(first, rest)` gives the refused program's name and arguments, or null. */
  const guardStarter = (fn, named) => {
    const real = childProcess[fn];
    if (typeof real !== "function") return;
    const refusal = (first, rest) => {
      const hit = named(first, rest);
      return hit ? refuseProgram(hit.name, hit.args) : null;
    };
    const guarded = function guardedStart(first, ...rest) {
      const err = refusal(first, rest);
      if (err) throw err;
      return real.call(this, first, ...rest);
    };
    // execFile and exec carry their own promise form (util.promisify.custom), which calls Node's own function: wrap it too.
    const promised = real[promisifyCustom];
    if (typeof promised === "function") {
      Object.defineProperty(guarded, promisifyCustom, {
        configurable: true,
        value: function guardedPromise(first, ...rest) {
          const err = refusal(first, rest);
          return err ? Promise.reject(err) : promised.call(this, first, ...rest);
        },
      });
    }
    childProcess[fn] = guarded;
  };
  for (const fn of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    guardStarter(fn, (file, rest) => {
      const name = fixedPathProgram(file);
      return name ? { name, args: Array.isArray(rest[0]) ? rest[0] : [] } : null;
    });
  }
  for (const fn of ["exec", "execSync"]) {
    guardStarter(fn, (command) => {
      const name = fixedPathProgramIn(command);
      return name ? { name, args: [String(command)] } : null;
    });
  }

  const connect = net.connect;
  const createConnection = net.createConnection;
  net.connect = function guardedConnect(...args) {
    check("net.connect", destination(args));
    return connect.apply(this, args);
  };
  net.createConnection = function guardedCreateConnection(...args) {
    check("net.createConnection", destination(args));
    return createConnection.apply(this, args);
  };
  const socketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedSocketConnect(...args) {
    check("a socket connection", destination(args));
    return socketConnect.apply(this, args);
  };

  const tlsConnect = tls.connect;
  tls.connect = function guardedTlsConnect(...args) {
    const first = args[0];
    if (first !== null && typeof first === "object") {
      // A TLS session over a socket the caller already connected was checked when that socket connected.
      if (!first.socket) check("tls.connect", first.path ? { path: first.path } : { host: first.host, port: first.port });
    } else if (typeof first === "string" && !/^\s*\d+\s*$/.test(first)) {
      check("tls.connect", { path: first });
    } else {
      const host = typeof args[1] === "string" ? args[1] : (args[1] && typeof args[1] === "object" ? args[1].host : undefined);
      check("tls.connect", { host, port: first });
    }
    return tlsConnect.apply(this, args);
  };

  const lookup = dns.lookup;
  dns.lookup = function guardedLookup(hostname, ...rest) {
    if (!isLocalHost(hostname)) throw networkBlocked("dns.lookup", String(hostname));
    return lookup.call(this, hostname, ...rest);
  };
  const promises = dns.promises;
  const promisedLookup = promises.lookup;
  promises.lookup = function guardedPromisedLookup(hostname, ...rest) {
    if (!isLocalHost(hostname)) return Promise.reject(networkBlocked("dns.promises.lookup", String(hostname)));
    return promisedLookup.call(this, hostname, ...rest);
  };

  // DNS queries. Callback forms throw, as dns.lookup does above; promise forms reject.
  const QUERIES = ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr",
    "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTlsa", "resolveTxt", "reverse"];
  const guardQueries = (target, where, promised) => {
    for (const name of QUERIES) {
      const real = target[name];
      if (typeof real !== "function") continue;
      target[name] = promised
        ? function guardedQuery(hostname) { return Promise.reject(networkBlocked(`${where}.${name}`, String(hostname))); }
        : function guardedQuery(hostname) { throw networkBlocked(`${where}.${name}`, String(hostname)); };
    }
  };
  guardQueries(dns, "dns", false);
  guardQueries(dns.Resolver.prototype, "dns.Resolver", false);
  guardQueries(promises, "dns.promises", true);
  guardQueries(promises.Resolver.prototype, "dns.promises.Resolver", true);
  const lookupService = dns.lookupService;
  dns.lookupService = function guardedLookupService(address, ...rest) {
    if (!isLocalHost(address)) throw networkBlocked("dns.lookupService", String(address));
    return lookupService.call(this, address, ...rest);
  };
  const promisedLookupService = promises.lookupService;
  promises.lookupService = function guardedPromisedLookupService(address, ...rest) {
    if (!isLocalHost(address)) return Promise.reject(networkBlocked("dns.promises.lookupService", String(address)));
    return promisedLookupService.call(this, address, ...rest);
  };

  // UDP. send(msg[, offset, length][, port][, address][, callback]); connect(port[, address][, callback]). No address
  // means Node's default, localhost; no port means a connected socket, checked at connect.
  const udpSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function guardedUdpSend(msg, ...rest) {
    const ranged = typeof rest[0] === "number" && typeof rest[1] === "number" && typeof rest[2] === "number";
    const port = ranged ? rest[2] : rest[0];
    const address = ranged ? rest[3] : rest[1];
    if (port !== undefined && port !== null && typeof port !== "function" && typeof address === "string") check("a UDP send", { host: address, port });
    return udpSend.call(this, msg, ...rest);
  };
  const udpConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function guardedUdpConnect(port, address, ...rest) {
    if (typeof address === "string") check("a UDP connect", { host: address, port });
    return udpConnect.call(this, port, address, ...rest);
  };

  // Worker threads (see the header). A worker that loads this file patches Worker again, so its own workers are covered.
  const RealWorker = workerThreads.Worker;
  workerThreads.Worker = class Worker extends RealWorker {
    constructor(filename, options) {
      const o = options ?? {};
      const env = o.env;
      if (env === undefined || (env !== null && typeof env === "object")) {
        const base = env === undefined ? process.env : env;
        super(filename, { ...o, env: { ...base, NODE_OPTIONS: withThisGuard(base.NODE_OPTIONS) } });
      } else {
        super(filename, o);
      }
    }
  };

  // Named ESM imports (import { connect } from "node:net", import { Worker } from "node:worker_threads") read these
  // bindings; refresh them.
  syncBuiltinESMExports();

  const realFetch = globalThis.fetch;
  if (typeof realFetch === "function") {
    globalThis.fetch = function guardedFetch(input, init) {
      const url = urlOf(input);
      if (!url || !isLocalUrl(url)) throw networkBlocked("fetch", url ? url.host || url.href : String(input));
      return realFetch.call(this, input, init);
    };
  }
  const RealWebSocket = globalThis.WebSocket;
  if (typeof RealWebSocket === "function") {
    globalThis.WebSocket = class WebSocket extends RealWebSocket {
      constructor(url, protocols) {
        const u = urlOf(url);
        if (!u || !isLocalUrl(u)) throw networkBlocked("WebSocket", u ? u.host || u.href : String(url));
        super(url, protocols);
      }
    };
  }
}

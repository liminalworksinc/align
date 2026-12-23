import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Db } from "./db/open.ts";
import { handleOtlp } from "./otlp.ts";
import { handleProxy, proxyUpstreams } from "./proxy.ts";
import { jsonText, writeAtomic } from "./install/fsx.ts";
import { sendJson } from "./http-io.ts";
import { isPrivateFileStat } from "./platform/private-file.ts";

export interface IngressOptions {
  proxy: boolean;
  otlp: boolean;
}

interface IngressSettings {
  port: number;
  token: string;
}

const DEFAULT_INGRESS_PORT = 4200;
const ingressFile = (home: string) => path.join(home, "ingress.json");
export const ingressOverridesFile = (home: string) => path.join(home, "ingress-overrides.json");
const validPort = (port: number) => Number.isInteger(port) && port > 0 && port <= 65535;

/** Record only listener configuration and explicitly configured upstream bases. */
export function ingressEnvironment(options: IngressOptions, env: NodeJS.ProcessEnv): Record<string, string> {
  const saved: Record<string, string> = {};
  if (!options.proxy && !options.otlp) return saved;
  if (env.ALIGN_INGRESS_PORT) {
    if (!validPort(Number(env.ALIGN_INGRESS_PORT))) throw new Error("ALIGN_INGRESS_PORT must be a valid TCP port.");
    saved.ALIGN_INGRESS_PORT = env.ALIGN_INGRESS_PORT;
  }
  if (options.proxy) {
    for (const [provider, url] of Object.entries(proxyUpstreams(env))) {
      const key = "ALIGN_UPSTREAM_" + provider.toUpperCase();
      if (env[key]) saved[key] = url;
    }
  }
  return saved;
}

function privateJson(file: string): unknown {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  // POSIX: a regular file, at most 64 KB, no group or other bits, owned by this user. Windows: type and size (B9).
  if (!isPrivateFileStat(stat, process.platform, 65536)) {
    throw new Error("Ingress settings must be a private regular file.");
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readSettings(home: string): IngressSettings | null {
  const settings = privateJson(ingressFile(home)) as IngressSettings | null;
  if (!settings) return null;
  if (!validPort(settings?.port) || typeof settings.token !== "string" || !/^[0-9a-f]{64}$/.test(settings.token)) throw new Error("Ingress settings are invalid.");
  return settings;
}

export function ingressUrl(home: string, target: string): string {
  const settings = readSettings(home);
  if (!settings) throw new Error("Start the supervisor with --proxy or --otlp first.");
  const suffix = target === "otlp" ? "/v1/traces" : "/proxy/" + target;
  return "http://127.0.0.1:" + settings.port + "/" + settings.token + suffix;
}

export async function listenIngress(db: Db, home: string, options: IngressOptions, env: NodeJS.ProcessEnv) {
  const privateOverrides = privateJson(ingressOverridesFile(home));
  const mergedEnv = { ...ingressEnvironment(options, privateOverrides as NodeJS.ProcessEnv ?? {}), ...env };
  const upstreams = options.proxy ? proxyUpstreams(mergedEnv) : undefined;
  const previous = readSettings(home);
  const port = mergedEnv.ALIGN_INGRESS_PORT ? Number(mergedEnv.ALIGN_INGRESS_PORT) : previous?.port ?? DEFAULT_INGRESS_PORT;
  if (!validPort(port)) throw new Error("ALIGN_INGRESS_PORT must be a valid TCP port.");
  const token = previous?.token ?? randomBytes(32).toString("hex");
  const expected = Buffer.from(token, "ascii");
  const host = "127.0.0.1:" + port;
  const server = http.createServer({ requestTimeout: 60_000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== host || req.headers.origin !== undefined
          || !req.url?.startsWith("/") || req.url.startsWith("//")) return sendJson(res, 404, { error: "not found" });
      const url = new URL(req.url, "http://" + host);
      const match = /^\/([0-9a-f]{64})(\/.*)$/.exec(url.pathname);
      if (!match || !timingSafeEqual(Buffer.from(match[1], "ascii"), expected)) return sendJson(res, 404, { error: "not found" });
      url.pathname = match[2];
      if (options.otlp && url.pathname === "/v1/traces") return await handleOtlp(db, req, res);
      if (upstreams && url.pathname.startsWith("/proxy/")) return await handleProxy(db, req, res, url, mergedEnv, upstreams);
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = (error as { status?: number }).status === 413 ? 413 : 500;
      sendJson(res, status, { error: status === 413 ? "Request body is too large." : "Local ingress failed." });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    if (!previous || previous.port !== port) writeAtomic(ingressFile(home), jsonText({ port, token }), 0o600, false);
  } catch (error) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
  return { server, port };
}

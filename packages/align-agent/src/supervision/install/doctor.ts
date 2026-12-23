// `align supervise doctor`: checks Node, ~/.align permissions, align-d health and WAL mode, the MCP endpoint, every installed
// hook and MCP registration, and lists one-time harness steps (Codex /hooks trust).
//
// Permissions by platform: on macOS and Linux the home must be 0700 and align.db (with -wal and -shm) 0600. Windows has
// no mode bits (Node reports 0o666 or 0o777 there whatever the access list says), so on win32 doctor reports the D41
// and D42 verdict instead: platform/perms.ts inspectSupervisionHome, the place check and the access list read back
// (`icacls <home> /T /L`, which also covers every file in the home), changing nothing.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { endpointName, requestOptions, type Endpoint } from "../endpoint.ts";
import { layout } from "../paths.ts";
import { DEFAULT_PORT } from "../version.ts";
import { alignHomeFor, harnessPaths, readRecord } from "./install.ts";
import { sha256File } from "./fsx.ts";
import { toolsFor } from "../mcp/server.ts";
import { ingestNote, readerFault } from "../workers/tailer-health.ts";
import { DAY } from "../time.ts";
import { inspectSupervisionHome, permsFor, type HomeCheck } from "../platform/perms.ts";

export type Level = "ok" | "warn" | "fail" | "action";
export interface Check {
  level: Level;
  name: string;
  detail: string;
}

function req(port: Endpoint, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const r = http.request({ ...requestOptions(port), path: p, method, timeout: 3000, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...(data ? { "content-length": data.length } : {}) } }, (res) => {
      let t = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (t += c));
      res.on("end", () => {
        let json: any = null;
        try {
          json = JSON.parse(t);
        } catch {
          /* empty */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", reject);
    r.end(data);
  });
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  port?: number;
  socketPath?: string;
  /** Which platform's rules apply. Default process.platform. */
  platform?: NodeJS.Platform;
  /** The win32 home verdict. Default platform/perms.ts inspectSupervisionHome with permsFor (reads only). */
  checkHome?: (home: string) => HomeCheck;
}

export async function doctor(o: DoctorOptions = {}): Promise<Check[]> {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const p = harnessPaths(env);
  const alignHome = alignHomeFor(env);
  const lay = layout(alignHome, platform);
  const rec = readRecord(alignHome);
  const port = o.socketPath ?? o.port ?? rec?.port ?? (Number(env.ALIGN_PORT) || DEFAULT_PORT);
  const checks: Check[] = [];
  const add = (level: Level, name: string, detail: string) => checks.push({ level, name, detail });

  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 24 ? "ok" : "fail", "node", `Node ${process.versions.node}${major >= 24 ? "" : " (Align needs Node 24 or newer)"}`);
  if (rec && !fs.existsSync(rec.node)) add("fail", "node path", `hooks run ${rec.node}, which no longer exists; run align supervise install again`);

  let homeExists = true;
  try {
    fs.statSync(alignHome);
  } catch {
    homeExists = false;
  }
  if (!homeExists) add("fail", "align home", `${alignHome} does not exist; run align supervise install`);
  else if (platform === "win32") {
    // Mode bits mean nothing on Windows: report what align-d checks at start (D41, D42), reading only.
    const verdict = (o.checkHome ?? ((home: string) => inspectSupervisionHome(home, platform, permsFor(platform, undefined, env), env)))(alignHome);
    add(verdict.ok ? "ok" : "fail", "align home", verdict.ok ? `${alignHome} access list: only you, SYSTEM and Administrators` : verdict.message);
  } else {
    const mode = fs.statSync(alignHome).mode & 0o777;
    add(mode === 0o700 ? "ok" : "fail", "align home", `${alignHome} mode ${mode.toString(8)}${mode === 0o700 ? "" : " (expected 700)"}`);
    for (const f of [lay.db, `${lay.db}-wal`, `${lay.db}-shm`]) {
      if (!fs.existsSync(f)) continue;
      const mode = fs.statSync(f).mode & 0o777;
      if (mode !== 0o600) add("fail", "db permissions", `${f} mode ${mode.toString(8)} (expected 600)`);
    }
  }
  try {
    const h = await req(port, "GET", "/health");
    if (h.status === 200 && h.json?.ok) {
      add("ok", "align-d", `running (pid ${h.json.pid}, version ${h.json.version}) on ${endpointName(port)}`);
      add(h.json.journal_mode === "wal" ? "ok" : "fail", "database", `journal_mode ${h.json.journal_mode}`);
      const fault = readerFault(h.json.tailer);
      const loading = fault ? null : ingestNote(h.json.tailer, Date.now() - 7 * DAY);
      add(fault ? (h.json.tailer ? "fail" : "warn") : "ok", "logs", fault ?? loading ?? `${h.json.tailer.files} log files read`);
      for (const e of h.json.adapter_errors ?? []) add("warn", "adapter", `${e.file}: ${e.error}`);
      const pr = h.json.prices;
      if (pr?.loaded) add(pr.errors?.length ? "warn" : "ok", "prices", `${pr.file}: ${pr.models.length} operator rate card(s)${pr.errors?.length ? `; skipped: ${pr.errors.join("; ")}` : ""}${pr.repriced ? `; repriced ${pr.repriced} earlier rows` : ""}`);
      if (h.json.adapters?.length) add("ok", "adapters", `manifest adapters loaded: ${h.json.adapters.join(", ")}`);
      const wk = h.json.wake;
      if (o.socketPath) {
        add("ok", "mode", h.json.guardrails ? "observation with local guardrails" : "passive observation");
        if (h.json.steering) add("ok", "steering", "local hook delivery enabled");
        if (wk) add("ok", "wake", "terminal wake enabled");
        if (h.json.ingress) add("ok", "ingress", "loopback port " + h.json.ingress.port);
      }
      else if (!wk) add("warn", "wake", "active push is off in this align-d (ALIGN_WAKE is not 1); idle sessions get steering at their next hook");
      else
        for (const [bin, harness] of [["claude", "claude"], ["codex", "codex"]] as const) {
          if (rec && !rec.harnesses.includes(harness)) continue;
          add(wk[bin] ? "ok" : "warn", "wake", wk[bin] ? `align-d can run ${bin} (${wk[bin]})` : `${bin} is not on align-d's PATH, so idle ${harness} sessions cannot be woken; run align supervise install again from a shell where \`${bin}\` works`);
        }
    } else add("fail", "align-d", `unexpected /health response (${h.status})`);
  } catch (err) {
    add("fail", "align-d", `not reachable on ${endpointName(port)} (${(err as Error).message}); start it with \`align supervise up\` or reinstall the service`);
  }

  try {
    const init = await req(port, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "align-doctor", version: "1" } } });
    const sid = init.headers["mcp-session-id"] as string | undefined;
    const list = await req(port, "POST", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, sid ? { "mcp-session-id": sid } : {});
    const n = list.json?.result?.tools?.length ?? 0;
    add(init.status === 200 && n === toolsFor("supervisor", !!o.socketPath).length ? "ok" : "fail", "mcp", `${endpointName(port)} answers initialize and lists ${n} supervisor tools`);
    if (sid) await req(port, "DELETE", "/mcp", undefined, { "mcp-session-id": sid });
  } catch (err) {
    add("fail", "mcp", `MCP endpoint not reachable (${(err as Error).message})`);
  }

  if (o.socketPath && !rec) {
    try {
      const { inspectUnified } = await import("./unified.ts");
      const install = inspectUnified(alignHome, env);
      if (!install) add("warn", "install", "no supervision install record; foreground supervision can still run");
      else for (const { name, file, present } of install) {
        add(present ? "ok" : "fail", name, present ? file : `${file} is missing or changed; review the supervision installation`);
      }
      if (install) {
        // A reinstall writes the default tools even while the mission mode switch is on; say which registrations differ.
        const { readMissionMode } = await import("../mission-mode.ts");
        if (readMissionMode(alignHome)?.enabled) {
          const { mcpProfileStatus } = await import("./unified.ts");
          let off: { name: string }[] = [];
          try {
            off = mcpProfileStatus(alignHome, env, platform).registrations.filter((r) => r.profile === "default");
          } catch {
            /* a changed or unreadable registration is already reported by the checks above */
          }
          if (off.length) add("warn", "mission mode", `mission mode is on, but ${off.map((r) => r.name).join(", ")} ${off.length === 1 ? "offers" : "offer"} the default tools; run align mission enable to switch ${off.length === 1 ? "it" : "them"}`);
        }
      }
    } catch (err) {
      add("fail", "install", (err as Error).message);
    }
    return checks;
  }
  if (!rec) {
    add("warn", "install", o.socketPath
      ? "no supervision install record; foreground supervision can still run"
      : "no install record; run `align install` to register hooks and MCP");
    return checks;
  }
  const hookJs = path.join(lay.binCurrent, "hook.js");
  add(fs.existsSync(hookJs) ? "ok" : "fail", "runtime", `${hookJs}${fs.existsSync(hookJs) ? "" : " is missing; run align supervise install"}`);
  for (const e of rec.files) {
    if (!fs.existsSync(e.path)) {
      add("fail", e.harness, `${e.path} is missing; run align supervise install`);
      continue;
    }
    const text = fs.readFileSync(e.path, "utf8");
    const ours = text.includes(hookJs) || text.includes(rec.mcp_url) || text.includes(path.join(lay.binCurrent, "mcp-stdio.js")) || text.includes("align-local-managed") || text.includes(path.join(lay.binCurrent, "opencode-plugin.js")) || /"crossSessionInbound"\s*:\s*"accept"/.test(text);
    const same = sha256File(e.path) === e.written_sha256;
    add(ours ? "ok" : "fail", e.harness, `${e.path}${ours ? (same ? "" : " (changed since install; Align entries still present)") : " no longer has Align's entries; run align supervise install"}`);
  }
  if (rec.harnesses.includes("codex")) add("action", "codex", "one-time: open /hooks in Codex and trust the Align hooks (Codex skips new or changed hooks until trusted)");
  if (rec.service?.file) add(fs.existsSync(rec.service.file) ? "ok" : "warn", "service", `${rec.service.kind} ${rec.service.file}${fs.existsSync(rec.service.file) ? "" : " missing"}`);
  return checks;
}

export function formatChecks(checks: Check[]): string {
  const tag: Record<Level, string> = { ok: " ok  ", warn: "warn ", fail: "FAIL ", action: "todo " };
  return checks.map((c) => `${tag[c.level]} ${c.name.padEnd(16)} ${c.detail}`).join("\n");
}

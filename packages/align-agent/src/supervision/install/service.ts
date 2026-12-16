// align-d as a background user service: a launchd agent on macOS, a systemd user unit on Linux.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomic } from "./fsx.ts";

export const LABEL = "align-d";

export interface ServiceSpec {
  node: string;
  daemon: string;
  alignHome: string;
  port: number;
  home: string;
  log: string;
  /** PATH for align-d, so it can run harness CLIs (claude, codex) to wake idle sessions. */
  path: string;
  /** Unified agent command arguments. Omitted for the legacy unit format. */
  commandArgs?: string[];
  wakeEnvironment?: { ALIGN_HOME: string; CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string };
  startOnLogin?: boolean;
}

export const UNIFIED_LABEL = "align-supervise";

export function serviceFile(home: string, platform = process.platform, label = LABEL): { kind: "launchd" | "systemd" | "none"; file: string | null } {
  if (platform === "darwin") return { kind: "launchd", file: path.join(home, "Library", "LaunchAgents", `${label}.plist`) };
  if (platform === "linux") return { kind: "systemd", file: path.join(home, ".config", "systemd", "user", `${label}.service`) };
  return { kind: "none", file: null };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist(s: ServiceSpec): string {
  const unified = s.commandArgs !== undefined;
  const label = unified ? UNIFIED_LABEL : LABEL;
  const args = [s.node, s.daemon, ...(s.commandArgs ?? [])].map((arg) => `<string>${xml(arg)}</string>`).join("");
  const starts = s.startOnLogin === false ? "false" : "true";
  const runtimeEnv = Object.entries(s.wakeEnvironment ?? {}).map(([key, value]) => `\n    <key>${key}</key><string>${xml(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>${args}</array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>${unified ? "ALIGN_SUPERVISION_HOME" : "ALIGN_HOME"}</key><string>${xml(s.alignHome)}</string>${runtimeEnv}
    <key>ALIGN_PORT</key><string>${s.port}</string>
    <key>ALIGN_WAKE</key><string>${unified ? 0 : 1}</string>
    <key>HOME</key><string>${xml(s.home)}</string>
    <key>PATH</key><string>${xml(s.path)}</string>
  </dict>
  <key>RunAtLoad</key><${starts}/>
  <key>KeepAlive</key><${starts}/>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>${xml(s.log)}</string>
  <key>StandardErrorPath</key><string>${xml(s.log)}</string>
</dict>
</plist>
`;
}

export function systemdUnit(s: ServiceSpec): string {
  const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  const q = (v: string) => `"${esc(v)}"`;
  const unified = s.commandArgs !== undefined;
  const args = [s.node, s.daemon, ...(s.commandArgs ?? [])].map(q).join(" ");
  const runtimeEnv = Object.entries(s.wakeEnvironment ?? {}).map(([key, value]) => "\nEnvironment=" + q(key + "=" + value)).join("");
  const logDest = `append:${esc(s.log)}`;
  const restart = s.startOnLogin === false ? "no" : "on-failure";
  const installSection = s.startOnLogin === false ? "" : "\n[Install]\nWantedBy=default.target\n";
  return `[Unit]
Description=Align local supervisor daemon (align-d)

[Service]
ExecStart=${args}
Environment=${q(`${unified ? "ALIGN_SUPERVISION_HOME" : "ALIGN_HOME"}=${s.alignHome}`)}${runtimeEnv}
Environment=${q(`ALIGN_PORT=${s.port}`)}
Environment="ALIGN_WAKE=${unified ? 0 : 1}"
Environment=${q(`HOME=${s.home}`)}
Environment=${q(`PATH=${s.path}`)}
StandardOutput=${logDest}
StandardError=${logDest}
Restart=${restart}
RestartSec=2
${installSection}`;
}

/** Write the service file and (unless `load` is false) start it. Returns lines describing what happened. */
export function installService(s: ServiceSpec, opts: { load: boolean; dryRun: boolean }): { kind: string; file: string | null; lines: string[] } {
  const label = s.commandArgs === undefined ? LABEL : UNIFIED_LABEL;
  const { kind, file } = serviceFile(s.home, process.platform, label);
  const lines: string[] = [];
  if (!file) return { kind, file, lines: [`No background service support on ${process.platform}; run \`align up\` yourself.`] };
  const text = kind === "launchd" ? launchdPlist(s) : systemdUnit(s);
  if (opts.dryRun) return { kind, file, lines: [`Would write ${kind} service ${file}.`] };
  writeAtomic(file, text, 0o644);
  lines.push(`Wrote ${kind} service ${file}.`);
  if (!opts.load) {
    lines.push("Service not started (ALIGN_NO_SERVICE=1 or --no-service).");
    return { kind, file, lines };
  }
  try {
    if (kind === "launchd") {
      const uid = os.userInfo().uid;
      try {
        execFileSync("launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" });
      } catch {
        /* not loaded */
      }
      // launchd keeps tearing a job down briefly after bootout, and a bootstrap in that window fails ("Input/output
      // error"); retry with a short backoff instead of leaving align-d stopped.
      let lastErr: unknown = null;
      for (const wait of [0, 250, 500, 1000, 2000]) {
        if (wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
        try {
          execFileSync("launchctl", ["bootstrap", `gui/${uid}`, file], { stdio: "pipe" });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) throw lastErr;
    } else {
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
      if (s.startOnLogin === false) {
        execFileSync("systemctl", ["--user", "start", `${label}.service`], { stdio: "pipe" });
      } else {
        execFileSync("systemctl", ["--user", "enable", "--now", `${label}.service`], { stdio: "pipe" });
      }
    }
    lines.push(`Started ${label} (${kind}).`);
  } catch (err) {
    const flags = s.commandArgs?.slice(2, -2) ?? [];
    const foreground = s.commandArgs ? ["align", "supervise", "up", ...flags].join(" ") : "align up";
    lines.push(`Could not start the ${kind} service (${(err as Error).message.split("\n")[0]}). Run \`${foreground}\` to start in the foreground.`);
  }
  return { kind, file, lines };
}

export function uninstallService(kind: string, file: string | null, opts: { unload: boolean; label?: string }): string[] {
  if (!file) return [];
  const lines: string[] = [];
  const label = opts.label ?? LABEL;
  if (opts.unload) {
    try {
      if (kind === "launchd") execFileSync("launchctl", ["bootout", `gui/${os.userInfo().uid}/${label}`], { stdio: "ignore" });
      else if (kind === "systemd") execFileSync("systemctl", ["--user", "disable", "--now", `${label}.service`], { stdio: "ignore" });
      lines.push(`Stopped align-d (${kind}).`);
    } catch {
      /* not running */
    }
  }
  if (fs.existsSync(file)) {
    fs.rmSync(file, { force: true });
    lines.push(`Removed ${file}.`);
  }
  return lines;
}

// align-d as a background user service: a launchd agent on macOS, a systemd user unit on Linux, and (PR 6, B9) a Task
// Scheduler task on Windows. Each OS is a ServicePort: where the definition lives, its bytes, and the program calls
// that load and unload it. Every program call goes through an injectable RunSync (argv only, never a shell), so tests
// see the exact argv and no real launchctl, systemctl or schtasks runs.
//
// macOS and Linux keep today's bytes (launchdPlist, systemdUnit) and today's launchctl and systemctl argv in the same
// order; the default run starts them by bare name, as before (PATH lookup, output captured).
//
// Windows (not verified on Windows; written from Microsoft's Task Scheduler schema, schtasks and Windows Script Host
// documentation and run only against fakes on macOS): the definition is <supervision home>\align-supervise.task.xml,
// UTF-16LE with a BOM (the encoding schtasks /XML expects), holding a logon trigger for the current user, an
// interactive token with least privilege, IgnoreNew, no battery stop, no time limit (PT0S), three restarts a minute
// apart, and Hidden. Hidden only keeps the task out of the Task Scheduler window's list; it does not hide the window
// of the program the task starts, and node.exe is a console program, so a task that ran node directly would open a
// console window on the person's desktop at every logon (closing it would end align-d). So the one action runs
// <SystemRoot>\System32\wscript.exe, which opens no window, on a generated host script,
// <supervision home>\unified-runtime\align-d-host.js (JScript, UTF-16LE with a BOM): it starts node with its window
// hidden (WshShell.Run window style 0), waits for it, and ends with node's exit code, so the task runs as long as
// align-d and RestartOnFailure still sees a failure. node runs a generated launcher,
// <supervision home>\unified-runtime\align-d-launch.mjs: the launcher holds the settings (home, port, PATH, wake
// environment, flags) as JSON, sets them in process.env (PATH is added in front of the PATH the task started with,
// never put in its place), and calls supervise(["up", ...flags, "--home", home]), so no flag or setting passes
// through schtasks or a command line as text that something would parse; the host script's command line names only
// node and the launcher, two file paths Windows does not allow a quote in. schtasks is started by its full System32
// path with System32 as its working folder (platform/perms.ts win32SystemRun), never by a bare name that Windows
// would look up in the current folder first. Load: schtasks /Create /TN align-supervise /XML <file> /F, then /Run.
// Unload: /End (a task that is not running is fine), then /Delete /F. /End stops wscript.exe, not the node it started,
// so the launcher watches its parent and closes align-d within about LAUNCHER_PARENT_WATCH_MS once the host is gone
// (serviceLauncher). Unknown on Windows and on the manual-check list: that no window shows at logon, that node does
// stop after /End, that a machine with Windows Script Host turned off by policy reports the failed start, and whether
// schtasks accepts the file exactly as written.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomic } from "./fsx.ts";
import { systemProgramPath, win32SystemRun, type RunSync } from "../platform/perms.ts";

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

export type ServiceKind = "launchd" | "systemd" | "task_scheduler" | "none";

/**
 * One OS's background service. `file(home, label)`: where the definition lives; home is the user's home folder for
 * launchd and systemd and the supervision home for task_scheduler (the task file sits next to the ledger, under the
 * home's access list); null when the OS has none. `render`: the definition's bytes. `load`: register and start it.
 * `unload`: stop and unregister it. load and unload throw when a program fails (installService turns that into a line
 * with the foreground command); unload ignores a service that is not loaded where the OS says so.
 */
export interface ServicePort {
  readonly kind: ServiceKind;
  file(home: string, label: string): string | null;
  render(s: ServiceSpec): string | Buffer;
  load(label: string, file: string, s: ServiceSpec): void;
  unload(label: string): void;
  /**
   * Whether the OS lists label as a registered service, for `align supervise doctor`; changes nothing. Only the
   * task_scheduler port has it (`schtasks /Query /TN <label>`: true when it succeeds, false when it fails for any
   * reason, the reason in note). launchd and systemd leave it out: doctor checks their definition file, as before.
   */
  registered?(label: string): { registered: boolean; note: string | null };
}

/**
 * Where a label's definition lives. darwin and linux: under the user's home (home), as before. win32: only the
 * unified service has one, <supervisionHome>\align-supervise.task.xml, so supervisionHome must be given; the legacy
 * label and a call without supervisionHome get "none" there, as before PR 6.
 */
export function serviceFile(home: string, platform = process.platform, label = LABEL, supervisionHome?: string): { kind: ServiceKind; file: string | null } {
  if (platform === "darwin") return { kind: "launchd", file: path.join(home, "Library", "LaunchAgents", `${label}.plist`) };
  if (platform === "linux") return { kind: "systemd", file: path.join(home, ".config", "systemd", "user", `${label}.service`) };
  if (platform === "win32" && label === UNIFIED_LABEL && supervisionHome) return { kind: "task_scheduler", file: taskFile(supervisionHome, label) };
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

// ---- Windows: Task Scheduler ----------------------------------------------------------------------------------------

/** Every character XML gives a meaning to, for element text in the task file (paths may hold &, < and '). */
const taskXmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** The task definition file for a label in the supervision home. */
function taskFile(supervisionHome: string, label: string): string {
  return path.join(supervisionHome, `${label}.task.xml`);
}

/**
 * The generated launcher the task runs: <runtime>\align-d-launch.mjs, next to the installed cli.js (s.daemon is
 * <supervision home>\unified-runtime\cli.js). Only the last path part is replaced, so the folder keeps its own
 * separators.
 */
export function serviceLauncherFile(s: ServiceSpec): string {
  return s.daemon.replace(/[^\\/]+$/, "align-d-launch.mjs");
}

/** The generated host script the task runs with wscript.exe: <runtime>\align-d-host.js, next to the launcher. */
export function serviceHostFile(s: ServiceSpec): string {
  return s.daemon.replace(/[^\\/]+$/, "align-d-host.js");
}

/** A string as a JScript (ES3) literal: JSON's escapes, plus U+2028 and U+2029, which end a line in ES3 source. */
const jscriptString = (v: string): string => JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/**
 * The host script (JScript for wscript.exe, UTF-16LE with a BOM, so a non-ASCII profile folder reads right): it starts
 * node on the launcher with the window hidden (WshShell.Run window style 0), waits for it (bWaitOnReturn true), and
 * ends with its exit code. The command line it builds names only two file paths, each in double quotes; Windows does
 * not allow a double quote in a file path, so one in either is refused here rather than written.
 */
export function serviceHostScript(s: ServiceSpec): Buffer {
  superviseArgs(s);
  const launcher = serviceLauncherFile(s);
  for (const p of [s.node, launcher]) {
    if (!p || /["\x00-\x1f]/.test(p)) throw new Error("The node and launcher paths of the Windows background service cannot hold a double quote or a control character.");
  }
  const lines = [
    "// Generated by align supervise install for the Windows background service (Task Scheduler). Do not edit:",
    "// install writes it again. The task runs it with wscript.exe, which opens no window; it starts node with its",
    "// window hidden (window style 0), waits for it, and ends with node's exit code.",
    'var shell = new ActiveXObject("WScript.Shell");',
    `WScript.Quit(shell.Run(${jscriptString(`"${s.node}" "${launcher}"`)}, 0, true));`,
    "",
  ];
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join("\r\n"), "utf16le")]);
}

/** Write the two files the Windows task runs, next to the installed runtime: the host script and the launcher (0600). */
export function writeTaskRunFiles(s: ServiceSpec): void {
  writeAtomic(serviceLauncherFile(s), serviceLauncher(s), 0o600);
  writeAtomic(serviceHostFile(s), serviceHostScript(s), 0o600);
}

/** The arguments a unified spec passes to supervise(): commandArgs without its leading "supervise". */
function superviseArgs(s: ServiceSpec): string[] {
  const args = s.commandArgs;
  if (!args || args[0] !== "supervise") throw new Error("The Windows background service runs only the unified supervision command (align supervise up).");
  return args.slice(1);
}

/** How often the Windows launcher checks that the host script that started node still runs (see serviceLauncher). */
export const LAUNCHER_PARENT_WATCH_MS = 2_000;
/** How long the Windows launcher lets align-d close after the host script ended before it makes node exit. */
export const LAUNCHER_CLOSE_WAIT_MS = 10_000;

/**
 * The launcher the host script runs with node: the settings as one JSON value (environment, arguments, log file), set
 * into process.env before the runtime is loaded, align-d's output appended to the log file (Task Scheduler keeps no
 * output; launchd and systemd write the same file), then supervise(["up", ...flags, "--home", home]) from the
 * installed runtime. The environment mirrors the launchd and systemd definitions: ALIGN_SUPERVISION_HOME, the wake
 * environment, ALIGN_PORT, ALIGN_WAKE=0, HOME and PATH. Every value reaches node as JSON text, never through a shell or
 * a command line.
 *
 * PATH is added to, never put in place of, the PATH the task started with: the folders recorded at install (the
 * harness CLI folders wake needs) first, then the inherited ones, each once with letter case ignored. The recorded
 * value can lack the person's real PATH: install copies the environment into a plain object, where Windows keeps the
 * name as `Path`, so `env.PATH` there reads nothing (install/unified.ts withWakePath then gives only the wake
 * folders). Replacing PATH with it would leave align-d unable to find git or gh. The launcher's own process.env reads
 * `Path` under either name.
 *
 * Parent watch: Task Scheduler's End (schtasks /End, or End in the Task Scheduler window) is documented to stop the
 * program the task started, wscript.exe, and not the node it started. Every LAUNCHER_PARENT_WATCH_MS the launcher
 * checks that its parent process still exists (process.kill(ppid, 0); only ESRCH counts as gone); once it is gone it
 * emits SIGTERM to its own listeners, which closes align-d as `align supervise up` does on SIGTERM, and exits after
 * LAUNCHER_CLOSE_WAIT_MS if the close has not finished (at once if nothing listens yet). Limit: Windows reuses process
 * ids, so a new process given the host's id within one check would keep node running until that process ends.
 */
export function serviceLauncher(s: ServiceSpec): string {
  const settings = {
    env: {
      ALIGN_SUPERVISION_HOME: s.alignHome,
      ...(s.wakeEnvironment ?? {}),
      ALIGN_PORT: String(s.port),
      ALIGN_WAKE: "0",
      HOME: s.home,
      PATH: s.path,
    },
    argv: superviseArgs(s),
    log: s.log,
  };
  return [
    "// Generated by align supervise install for the Windows background service (Task Scheduler). Do not edit:",
    "// install writes it again, and the task runs it with node as its only argument.",
    'import fs from "node:fs";',
    "",
    "const settings = " + JSON.stringify(settings) + ";",
    'for (const [key, value] of Object.entries(settings.env)) if (key !== "PATH") process.env[key] = value;',
    "// PATH: the folders install recorded first, then the PATH this task started with (Windows names it Path; process.env",
    "// reads it under either name), each folder once, letter case ignored. Added to, never put in its place.",
    "const seen = new Set();",
    "const dirs = [];",
    "for (const value of [settings.env.PATH, process.env.PATH]) {",
    '  for (const dir of (typeof value === "string" ? value : "").split(";")) {',
    "    if (dir.length === 0) continue;",
    "    if (seen.has(dir.toLowerCase())) continue;",
    "    seen.add(dir.toLowerCase());",
    "    dirs.push(dir);",
    "  }",
    "}",
    'process.env.PATH = dirs.join(";");',
    'const log = fs.openSync(settings.log, "a", 0o600);',
    "const append = (chunk, encoding) =>",
    '  fs.writeSync(log, typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : chunk);',
    "for (const stream of [process.stdout, process.stderr]) {",
    "  stream.write = (chunk, encoding, done) => {",
    "    append(chunk, encoding);",
    '    const callback = typeof encoding === "function" ? encoding : done;',
    '    if (typeof callback === "function") callback();',
    "    return true;",
    "  };",
    "}",
    "// Task Scheduler's End stops only the program the task started (wscript.exe running the host script), not this node,",
    "// which that program started. So node watches its parent: once the parent is gone, align-d closes as it does on",
    "// SIGTERM, and is made to exit if closing takes too long. The timers never keep node running by themselves.",
    "const parent = process.ppid;",
    "const parentGone = () => {",
    "  try {",
    "    process.kill(parent, 0);",
    "    return false;",
    "  } catch (error) {",
    '    return (error ? error.code : undefined) === "ESRCH";',
    "  }",
    "};",
    "const watch = setInterval(() => {",
    "  if (!parentGone()) return;",
    "  clearInterval(watch);",
    '  append("The program that started align-d has ended, so align-d is stopping.\\n");',
    '  if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);',
    `  setTimeout(() => process.exit(0), ${LAUNCHER_CLOSE_WAIT_MS}).unref();`,
    `}, ${LAUNCHER_PARENT_WATCH_MS});`,
    "watch.unref();",
    "try {",
    '  const { supervise } = await import("./supervision/cli.js");',
    "  process.exitCode = await supervise(settings.argv);",
    "} catch (error) {",
    '  append((error instanceof Error ? error.stack : String(error)) + "\\n");',
    "  process.exitCode = 1;",
    "}",
    "",
  ].join("\n");
}

/**
 * The Task Scheduler definition for the unified service, UTF-16LE with a BOM. user is DOMAIN\name (the logon trigger
 * and the principal). With startOnLogin false there is no trigger and no restart, as launchd's RunAtLoad and KeepAlive
 * and systemd's Restart are off then; the task still runs on /Run.
 */
export function taskXml(s: ServiceSpec, user: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  superviseArgs(s);
  // wscript.exe opens no window (node.exe would: Hidden does not hide a program's window), by its full System32 path.
  // //B: no prompts or error boxes; //NoLogo: no banner; //E:JScript: the engine, whatever program .js is tied to.
  const host = systemProgramPath("wscript", env);
  const starts = s.startOnLogin !== false;
  const u = taskXmlText(user);
  const lines = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    "    <Description>Align local supervision (align-d)</Description>",
    `    <URI>\\${UNIFIED_LABEL}</URI>`,
    "  </RegistrationInfo>",
    ...(starts
      ? ["  <Triggers>", "    <LogonTrigger>", "      <Enabled>true</Enabled>", `      <UserId>${u}</UserId>`, "    </LogonTrigger>", "  </Triggers>"]
      : ["  <Triggers />"]),
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${u}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings>",
    "      <StopOnIdleEnd>false</StopOnIdleEnd>",
    "      <RestartOnIdle>false</RestartOnIdle>",
    "    </IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    ...(starts ? ["    <RestartOnFailure>", "      <Interval>PT1M</Interval>", "      <Count>3</Count>", "    </RestartOnFailure>"] : []),
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${taskXmlText(host)}</Command>`,
    `      <Arguments>${taskXmlText(`//B //NoLogo //E:JScript "${serviceHostFile(s)}"`)}</Arguments>`,
    `      <WorkingDirectory>${taskXmlText(s.alignHome)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ];
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join("\r\n"), "utf16le")]);
}

/** Windows variable names ignore case. */
function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key]) return env[key];
  const hit = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
  return (hit && env[hit]) || undefined;
}

/** DOMAIN\name of the person running the installer, for the task's trigger and principal. */
function taskUser(env: NodeJS.ProcessEnv): string {
  const user = envValue(env, "USERNAME");
  const domain = envValue(env, "USERDOMAIN");
  if (!user || !domain) throw new Error("USERNAME and USERDOMAIN must be set to register the Windows background service.");
  if (/[\x00-\x1f\x7f\\]/.test(user + domain)) throw new Error("USERNAME or USERDOMAIN holds a character a Windows account name cannot have.");
  return `${domain}\\${user}`;
}

// ---- ports ------------------------------------------------------------------------------------------------------------

/** The default run on macOS and Linux: the program by bare name, argv only, output captured; throws when it fails. */
const posixRun: RunSync = (cmd, args) => String(execFileSync(cmd, [...args], { stdio: "pipe" }) ?? "");

/** How long launchd waits between bootstrap tries (it keeps tearing a job down briefly after bootout). */
const BOOTSTRAP_WAITS_MS = [0, 250, 500, 1000, 2000];

const blockingSleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface ServicePortOptions {
  /** Default process.env (win32: USERNAME and USERDOMAIN for the task, SystemRoot for schtasks). */
  env?: NodeJS.ProcessEnv;
  /** Default: a blocking wait (launchd's bootstrap retries). */
  sleep?: (ms: number) => void;
  /** Default os.userInfo().uid (launchd's gui/<uid> domain). */
  uid?: () => number;
}

function launchdPort(run: RunSync, o: ServicePortOptions): ServicePort {
  const uid = o.uid ?? (() => os.userInfo().uid);
  const sleep = o.sleep ?? blockingSleep;
  return {
    kind: "launchd",
    file: (home, label) => path.join(home, "Library", "LaunchAgents", `${label}.plist`),
    render: launchdPlist,
    load(label, file) {
      const id = uid();
      try {
        run("launchctl", ["bootout", `gui/${id}/${label}`]);
      } catch {
        /* not loaded */
      }
      // launchd keeps tearing a job down briefly after bootout, and a bootstrap in that window fails ("Input/output
      // error"); retry with a short backoff instead of leaving align-d stopped.
      let lastErr: unknown = null;
      for (const wait of BOOTSTRAP_WAITS_MS) {
        if (wait) sleep(wait);
        try {
          run("launchctl", ["bootstrap", `gui/${id}`, file]);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) throw lastErr;
    },
    unload(label) {
      run("launchctl", ["bootout", `gui/${uid()}/${label}`]);
    },
  };
}

function systemdPort(run: RunSync): ServicePort {
  return {
    kind: "systemd",
    file: (home, label) => path.join(home, ".config", "systemd", "user", `${label}.service`),
    render: systemdUnit,
    load(label, _file, s) {
      run("systemctl", ["--user", "daemon-reload"]);
      if (s.startOnLogin === false) run("systemctl", ["--user", "start", `${label}.service`]);
      else run("systemctl", ["--user", "enable", "--now", `${label}.service`]);
    },
    unload(label) {
      run("systemctl", ["--user", "disable", "--now", `${label}.service`]);
    },
  };
}

function taskSchedulerPort(run: RunSync, o: ServicePortOptions): ServicePort {
  const env = o.env ?? process.env;
  return {
    kind: "task_scheduler",
    file: (home, label) => taskFile(home, label),
    render: (s) => taskXml(s, taskUser(env), env),
    load(label, file) {
      run("schtasks", ["/Create", "/TN", label, "/XML", file, "/F"]);
      run("schtasks", ["/Run", "/TN", label]);
    },
    unload(label) {
      try {
        run("schtasks", ["/End", "/TN", label]);
      } catch {
        /* not running */
      }
      run("schtasks", ["/Delete", "/TN", label, "/F"]);
    },
    registered(label) {
      // Not verified on Windows: schtasks /Query exits non-zero when the task does not exist (as /Delete does).
      try {
        run("schtasks", ["/Query", "/TN", label]);
        return { registered: true, note: null };
      } catch (err) {
        const why = String((err as { message?: unknown })?.message ?? err).split(/\r?\n/)[0].replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 160);
        return { registered: false, note: why || null };
      }
    },
  };
}

const nonePort: ServicePort = {
  kind: "none",
  file: () => null,
  render: () => "",
  load() {
    throw new Error("This system has no background service support.");
  },
  unload() {
    /* nothing registered */
  },
};

/**
 * The service port for a platform. run starts the programs (default: by bare name with output captured on darwin and
 * linux; schtasks by its full System32 path on win32). Building a port runs nothing.
 */
export function servicePortFor(platform: NodeJS.Platform, run?: RunSync, o: ServicePortOptions = {}): ServicePort {
  if (platform === "darwin") return launchdPort(run ?? posixRun, o);
  if (platform === "linux") return systemdPort(run ?? posixRun);
  if (platform === "win32") return taskSchedulerPort(run ?? win32SystemRun(o.env ?? process.env), o);
  return nonePort;
}

/** The port for a recorded kind (uninstall follows the kind written at install, as before PR 6). */
function portForKind(kind: string): ServicePort {
  if (kind === "launchd") return servicePortFor("darwin");
  if (kind === "systemd") return servicePortFor("linux");
  if (kind === "task_scheduler") return servicePortFor("win32");
  return nonePort;
}

/**
 * Write the service file and (unless `load` is false) start it. Returns lines describing what happened. port defaults
 * to this platform's; on win32 the task file goes in the supervision home (s.alignHome) and the launcher and the host
 * script next to the installed runtime (serviceLauncherFile, serviceHostFile), and only the unified service is
 * supported.
 */
export function installService(s: ServiceSpec, opts: { load: boolean; dryRun: boolean }, port: ServicePort = servicePortFor(process.platform)): { kind: string; file: string | null; lines: string[] } {
  const label = s.commandArgs === undefined ? LABEL : UNIFIED_LABEL;
  const file = port.kind === "task_scheduler" ? (label === UNIFIED_LABEL ? port.file(s.alignHome, label) : null) : port.file(s.home, label);
  const kind = file ? port.kind : "none";
  const lines: string[] = [];
  if (!file) return { kind, file, lines: [`No background service support on ${process.platform}; run \`align up\` yourself.`] };
  const text = port.render(s);
  if (opts.dryRun) return { kind, file, lines: [`Would write ${kind} service ${file}.`] };
  writeAtomic(file, text, 0o644);
  if (kind === "task_scheduler") writeTaskRunFiles(s);
  lines.push(`Wrote ${kind} service ${file}.`);
  if (!opts.load) {
    lines.push("Service not started (ALIGN_NO_SERVICE=1 or --no-service).");
    return { kind, file, lines };
  }
  try {
    port.load(label, file, s);
    lines.push(`Started ${label} (${kind}).`);
  } catch (err) {
    const flags = s.commandArgs?.slice(2, -2) ?? [];
    const foreground = s.commandArgs ? ["align", "supervise", "up", ...flags].join(" ") : "align up";
    lines.push(`Could not start the ${kind} service (${(err as Error).message.split("\n")[0]}). Run \`${foreground}\` to start in the foreground.`);
  }
  return { kind, file, lines };
}

/** Stop (unless `unload` is false) and remove a service definition. port defaults to the one for the recorded kind. */
export function uninstallService(kind: string, file: string | null, opts: { unload: boolean; label?: string }, port: ServicePort = portForKind(kind)): string[] {
  if (!file) return [];
  const lines: string[] = [];
  const label = opts.label ?? LABEL;
  if (opts.unload) {
    try {
      port.unload(label);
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

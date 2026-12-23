// Every OS-specific port Align uses, built for one platform in one call (pr6.md 2.4, PLAN B9): the parity test builds
// them for darwin, linux and win32 against fakes, and `align supervise doctor` (install/doctor.ts) builds them here to
// print one line per port, instead of choosing each adapter itself.
//
//   ipc       platform/ipc.ts bound to the platform: the endpoint (socket path or salted pipe), the salt, listen, probe.
//   perms     platform/perms.ts permsFor: private folders and files; icacls on win32.
//   service   install/service.ts servicePortFor: launchd, systemd user unit, Task Scheduler, or none.
//   opener    platform/opener.ts openerFor: the browser for the Mission Control link.
//   notify    platform/notify.ts notifyPortFor: osascript, notify-send, a PowerShell toast, or none.
//   disk      platform/os.ts platformAdapter: the disk root measured and its free space.
//   archive   platform/archive.ts archivePortFor: tar (zstd when installed) or bsdtar.
//   tempDirs  platform/os.ts platformAdapter: the OS temp roots.
//
// Building the ports runs nothing and starts no program; a program starts only when a port method that needs one is
// called, through the injected runner for that port (runSync for icacls, launchctl, systemctl and schtasks; exec for
// tar and zstd; opener.run; notify.run). Absent runners fall back to each module's own real runner, except the
// opener's run, which the caller always gives, so this module carries no browser-start code of its own (doctor gives
// one that refuses to start anything: it only asks the opener's plan).
import fs from "node:fs";
import type { Server } from "node:http";
import { archivePortFor, type ArchiveFs, type ArchivePort } from "./archive.ts";
import { pathLookup } from "./clipboard.ts";
import { realExec, type ExecPort } from "./exec.ts";
import { ensureIpcSalt, ipcEndpoint, isPrivateEndpoint, listenIpc, probeIpc, type IpcProbe } from "./ipc.ts";
import { notifyPortFor, type NotifyPort, type NotifyRunner } from "./notify.ts";
import { openerFor, type OpenerPort } from "./opener.ts";
import { platformAdapter, type DiskStatus, type PlatformDeps } from "./os.ts";
import { permsFor, type PermsPort, type RunSync } from "./perms.ts";
import { servicePortFor, type ServicePort } from "../install/service.ts";

/** platform/ipc.ts with the platform fixed. */
export interface IpcPort {
  /** The supervision endpoint for home: the socket in home on darwin and linux, the salted pipe name on win32. */
  endpoint(home: string, o?: { create?: boolean }): string;
  /** The win32 ipc-salt (created when missing), kept private through the perms port. */
  ensureSalt(home: string): string;
  /** Whether endpoint is this user's private endpoint (socket mode and owner; Align's pipe shape on win32). */
  isPrivate(endpoint: string): boolean;
  listen(server: Server, endpoint: string, o?: { salt?: string }): Promise<void>;
  probe(endpoint: string, timeoutMs?: number, o?: { salt?: string }): Promise<IpcProbe>;
}

export interface DiskPort {
  /** The path measured for home: the drive root on win32, home itself elsewhere. */
  root(home?: string): string;
  status(home?: string): DiskStatus | null;
}

export interface TempDirsPort {
  /** The OS temp roots, longest first. */
  roots(): string[];
  /** The temp root p lies in, or null. */
  rootOf(p: string | null | undefined): string | null;
}

export interface PlatformPorts {
  readonly platform: NodeJS.Platform;
  ipc: IpcPort;
  perms: PermsPort;
  service: ServicePort;
  opener: OpenerPort;
  notify: NotifyPort;
  disk: DiskPort;
  archive: ArchivePort;
  tempDirs: TempDirsPort;
}

export interface PlatformPortsDeps {
  /** Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** icacls (perms) and launchctl, systemctl or schtasks (service). Default: each port's real runner. */
  runSync?: RunSync;
  /** tar and zstd (archive). Default realExec(env) with the requested platform's program rules. */
  exec?: ExecPort;
  /** Output-file operations for archive. Default node:fs. */
  archiveFs?: ArchiveFs;
  /** The browser start (required) and, optionally, the PATH lookup (default pathLookup) and file read (default fs). */
  opener: {
    run: (cmd: string, args: readonly string[]) => Promise<void>;
    which?: (cmd: string) => string | null;
    readFile?: (f: string) => string | null;
  };
  /** The notifier runner and PATH lookup. Default: notify.ts's own. */
  notify?: { run?: NotifyRunner; findOnPath?: (bin: string, path: string | undefined) => string | null };
  /** Home folder, temp folder, realpath and statfs for disk and tempDirs. Default: os.ts's own. */
  os?: Omit<PlatformDeps, "platform" | "env">;
}

function readText(f: string): string | null {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
}

export function platformPorts(platform: NodeJS.Platform, deps: PlatformPortsDeps): PlatformPorts {
  const env = deps.env ?? process.env;
  const perms = permsFor(platform, deps.runSync, env);
  const adapter = platformAdapter({ ...deps.os, platform, env });
  return {
    platform,
    ipc: {
      endpoint: (home, o) => ipcEndpoint(home, platform, o),
      ensureSalt: (home) => ensureIpcSalt(home, perms),
      isPrivate: (endpoint) => isPrivateEndpoint(endpoint, platform),
      listen: (server, endpoint, o) => listenIpc(server, endpoint, platform, o),
      probe: (endpoint, timeoutMs, o) => probeIpc(endpoint, timeoutMs, o),
    },
    perms,
    service: servicePortFor(platform, deps.runSync, { env }),
    opener: openerFor({ platform, env, run: deps.opener.run, which: deps.opener.which ?? pathLookup(platform, env), readFile: deps.opener.readFile ?? readText }),
    notify: notifyPortFor(platform, { env, ...(deps.notify?.run ? { run: deps.notify.run } : {}), ...(deps.notify?.findOnPath ? { findOnPath: deps.notify.findOnPath } : {}) }),
    disk: { root: (home) => adapter.diskRoot(home), status: (home) => adapter.diskStatus(home) },
    archive: archivePortFor(platform, { exec: deps.exec ?? realExec(env, { platform }), env, ...(deps.archiveFs ? { fs: deps.archiveFs } : {}) }),
    tempDirs: { roots: () => adapter.tempRoots(), rootOf: (p) => adapter.tempRootOf(p) },
  };
}

// Filesystem layout under ALIGN_HOME (default ~/.align). The directory is kept at mode 0700 and the database files at
// 0600, because the log holds command lines, file paths, and prompt text from every supervised session. On Windows
// mode bits mean nothing: the home's access list (platform/perms.ts secureHomeAcl) keeps it private, so ensureHome and
// lockFile skip chmod there. The endpoint align-d listens on comes from platform/ipc.ts ipcEndpoint (a Unix socket in
// the home on macOS and Linux, a named pipe on Windows); paths.ts imports only that platform module.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ipcEndpoint } from "./platform/ipc.ts";

export interface Layout {
  home: string;
  db: string;
  adapters: string;
  binCurrent: string;
  installManifest: string;
  pidFile: string;
  socket: string;
  prices: string;
  /** The status badge, `<home>/status.json`, mode 0600 (engine/notify.ts statusBadge writes it). */
  status: string;
  /** The settings of the remote transports, `<home>/remote`, mode 0700 (remote/config.ts keeps slack.json in it). */
  remote: string;
}

/** The home an installed entry point lives in: <home>/bin/current/<file>.js, else null. */
export function homeFromScript(script: string | undefined): string | null {
  if (!script) return null;
  const m = /^(.*)[\\/]bin[\\/]current[\\/][^\\/]+\.js$/.exec(script);
  return m ? m[1] : null;
}

/** ALIGN_HOME if set; else the home this installed runtime lives in; else ~/.align. */
export function alignHome(env: NodeJS.ProcessEnv = process.env, script: string | undefined = process.argv[1]): string {
  if (env.ALIGN_HOME) return path.resolve(env.ALIGN_HOME);
  return homeFromScript(script) ?? path.join(env.HOME ?? os.homedir(), ".align");
}

/**
 * Where everything lives for home. `socket` is ipcEndpoint(home, platform): the Unix socket in home on macOS and Linux
 * (no file system call), and on Windows the pipe name made from <home>/ipc-salt (read on each call; the "unset" name
 * when there is no usable salt yet).
 */
export function layout(home = alignHome(), platform: NodeJS.Platform = process.platform): Layout {
  return {
    home,
    db: path.join(home, "align.db"),
    adapters: path.join(home, "adapters"),
    binCurrent: path.join(home, "bin", "current"),
    installManifest: path.join(home, "install.json"),
    pidFile: path.join(home, "align-d.pid"),
    socket: ipcEndpoint(home, platform),
    prices: path.join(home, "prices.json"),
    status: path.join(home, "status.json"),
    remote: path.join(home, "remote"),
  };
}

/**
 * Create ALIGN_HOME if needed and force it to 0700 even when it already existed with wider bits. On win32 the folder is
 * only created (no chmod): its access list is set by platform/perms.ts secureHomeAcl.
 */
export function ensureHome(home: string, platform: NodeJS.Platform = process.platform): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (platform === "win32") return;
  const mode = fs.statSync(home).mode & 0o777;
  if (mode !== 0o700) fs.chmodSync(home, 0o700);
}

/** Force a file to 0600 if it exists. On win32 nothing changes: the file inherits the home's access list. */
export function lockFile(file: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  try {
    if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

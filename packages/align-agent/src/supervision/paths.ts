// Filesystem layout under ALIGN_HOME (default ~/.align). The directory is kept at mode 0700 and the database files at
// 0600, because the log holds command lines, file paths, and prompt text from every supervised session.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

export function layout(home = alignHome()): Layout {
  return {
    home,
    db: path.join(home, "align.db"),
    adapters: path.join(home, "adapters"),
    binCurrent: path.join(home, "bin", "current"),
    installManifest: path.join(home, "install.json"),
    pidFile: path.join(home, "align-d.pid"),
    socket: path.join(home, "supervise.sock"),
    prices: path.join(home, "prices.json"),
    status: path.join(home, "status.json"),
    remote: path.join(home, "remote"),
  };
}

/** Create ALIGN_HOME if needed and force it to 0700 even when it already existed with wider bits. */
export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const mode = fs.statSync(home).mode & 0o777;
  if (mode !== 0o700) fs.chmodSync(home, 0o700);
}

/** Force a file to 0600 if it exists. */
export function lockFile(file: string): void {
  try {
    if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

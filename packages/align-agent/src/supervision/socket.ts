import fs from "node:fs";
import net from "node:net";

/**
 * Whether something answers on a local socket. A socket file stays behind when its process is killed, so the file alone
 * proves nothing. Throws when it cannot tell.
 */
export function isListening(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    // Some systems reject long socket names before reporting that no socket exists.
    // Do not probe an absent Unix path. Named pipes still need a connection attempt.
    if (process.platform !== "win32" && !fs.lstatSync(socketPath, { throwIfNoEntry: false })) return resolve(false);
    const probe = net.createConnection(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    });
    probe.setTimeout(500, () => {
      probe.destroy();
      reject(new Error(`Could not check the existing socket at ${socketPath}`));
    });
  });
}

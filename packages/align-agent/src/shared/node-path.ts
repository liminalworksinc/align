import fs from "node:fs";
import path from "node:path";

/**
 * The node binary hooks should call. process.execPath is fully resolved (for Homebrew, a versioned Cellar path that
 * disappears on `brew upgrade`), so prefer the first `node` on PATH that resolves to the same binary.
 */
export function stableNodePath(env: NodeJS.ProcessEnv, executable = process.execPath): string {
  let real = executable;
  try {
    real = fs.realpathSync(executable);
  } catch {
    /* keep execPath */
  }
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, "node");
    try {
      if (fs.realpathSync(cand) === real) return cand;
    } catch {
      /* not here */
    }
  }
  return executable;
}

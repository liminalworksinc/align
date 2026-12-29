// The file every coding app's hook command starts (`node <ALIGN_HOME>/bin/current/hook.js <harness> <Event>`). The hook
// itself is hook-main.ts. While the step guard is on, this first tells Node to keep the compiled form of the hook's
// modules, which Node must know before it reads them; compiling them anew takes longer than the guard's own work.
import fs from "node:fs";
import module from "node:module";
import path from "node:path";

try {
  // Where the guard's folder is by default or by the variable (lock-refusal.ts defaultSupervisionHome, step-guard/setting.ts
  // guardDir). A folder noted elsewhere is found by hook-main.ts, which then keeps the guard's modules alone.
  const user = process.env.HOME || process.env.USERPROFILE;
  const home = process.env.ALIGN_SUPERVISION_HOME || (user ? path.join(user, ".align-local") : "");
  const guard = path.join(home, "step-guard");
  if (home && fs.existsSync(path.join(guard, "mode"))) module.enableCompileCache?.(path.join(guard, "cache"));
} catch {
  /* only slower */
}
await import("./hook-main.ts");

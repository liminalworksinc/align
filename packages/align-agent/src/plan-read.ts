// `node plan-read.js [--feed <workspace>]`: reads the plan in force and nothing else. That is what the server launched,
// held or stopped since the last read and, with `--feed`, the goals a new session's first message is written from. A
// hook starts it (hooks/autostart.ts readPlan) and may wait a moment for the file it leaves. It opens no transcript and
// uploads nothing. When something new arrived, the usual pass follows here, which reports it to the server.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { bindDevice, resetServerTrouble, serverTrouble, signedIn } from "./api.ts";
import { openCtx, type Ctx } from "./context.ts";
import { nowIso } from "./db.ts";
import { pollDirectives } from "./directives.ts";
import { refreshFeed } from "./goals.ts";
import { renderDue } from "./hot.ts";
import { MIN_NODE, unsupportedNode } from "./node-version.ts";
import { writeJsonAtomic } from "./shared/fsx.ts";
import { layout } from "./shared/layout.ts";
import type { PlanRead } from "./shared/types.ts";

/** A read the server has not answered by then ends, and says so. */
const GIVE_UP_MS = 10_000;

/** Reads it, and leaves when and whether that worked. The number of directives this machine had not seen. */
export async function readPlanNow(ctx: Ctx, feed: string | null): Promise<number> {
  const unbind = bindDevice(ctx);
  resetServerTrouble();
  const done = (error: string | null) => writeJsonAtomic(layout.planRead(ctx.home), { at: nowIso(), ...(error ? { error } : {}) } satisfies PlanRead);
  const giveUp = setTimeout(() => {
    done(`no answer from the Align server within ${GIVE_UP_MS / 1000} s`);
    process.exit(0);
  }, GIVE_UP_MS);
  let fresh = 0;
  try {
    renderDue(ctx);
    if (signedIn(ctx.home)) {
      const [n] = await Promise.all([
        pollDirectives(ctx, () => undefined).catch(() => 0),
        feed ? refreshFeed(ctx, feed).catch(() => undefined) : undefined,
      ]);
      fresh = n;
    }
    return fresh;
  } finally {
    clearTimeout(giveUp);
    done(serverTrouble());
    unbind();
  }
}

async function main(args: string[]): Promise<void> {
  if (unsupportedNode(process.env)) throw new Error(`Align needs Node ${MIN_NODE} or later`);
  const ctx = openCtx(process.env);
  try {
    const at = args.indexOf("--feed");
    const fresh = await readPlanNow(ctx, at >= 0 ? args[at + 1] || null : null);
    if (!fresh) return;
    const { syncOnce } = await import("./sync.ts");
    await syncOnce(ctx, { tailBudgetMs: Number(ctx.env.ALIGN_HOOK_TAIL_BUDGET_MS || 5_000) });
  } finally {
    ctx.db.close();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`align plan read: ${(e as Error).message}\n`);
    process.exitCode = 1;
  });
}

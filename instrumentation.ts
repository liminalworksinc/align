import type { Instrumentation } from "next";

// Runs once when the server starts, before it handles requests.
// A refused start must stop the process: `next start` logs an error thrown here but keeps running and answers
// every request with 500, which a platform would count as a live machine. Exit instead, so it fails visibly.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startup } = await import("./lib/startup");
    try {
      startup();
      // The v2 database is opened (and migrated) at every start, never during a build. Mode L then makes its local
      // owner on a fresh data directory and prints that person a sign-in code. The retention job (docs/RETENTION.md)
      // runs once now and then every 24 hours.
      if (process.env.NEXT_PHASE !== "phase-production-build") {
        const { ready } = await import("./lib/v2/init");
        await ready();
        const { ensureLocalOwner } = await import("./lib/v2/local-owner");
        await ensureLocalOwner();
        const { warnIfEmpty } = await import("./lib/v2/new-align");
        warnIfEmpty();
        const { startRetention } = await import("./lib/v2/retention");
        await startRetention(process.env.HOSTED === "1");
        const { startFirebaseShare } = await import("./lib/v2/firebase-share");
        startFirebaseShare();
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }
}

/** Errors Next.js catches itself (a page that fails to render, a route outside the /api/v2 wrapper): hosted, one line
 *  with the route's file pattern and the loggable part of the error (lib/v2/error-log.ts), never the address or the
 *  headers. Routes under /api/v2 catch and log their own (lib/v2/http.ts). */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.HOSTED !== "1") return;
  const { buildCommit, safeError } = await import("./lib/v2/error-log");
  console.error("Server error:", JSON.stringify({ method: request.method, route: context.routePath, kind: context.routeType, ...safeError(err), commit: buildCommit() }));
};

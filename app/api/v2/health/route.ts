import { config } from "@/lib/config";
import { trustedIpHeader } from "@/lib/v2/config";
import { get } from "@/lib/v2/db";
import { buildCommit } from "@/lib/v2/error-log";
import { V2Error } from "@/lib/v2/errors";
import { route } from "@/lib/v2/http";
import { liveStats } from "@/lib/v2/live";
import { hasAccount } from "@/lib/v2/new-align";
import { databaseWritable } from "./database";

// GET /api/v2/health (no auth): Fly's health checks (fly.toml). The server is up, its database answers, and it can be
// written (./database.ts: a real write, at most one a minute); 503 database_not_writable when it cannot. With
// ?for=routing it asks only whether this machine can serve requests, so writes are not tried: Fly sends no requests to a
// machine whose routing check fails, and a full disk must not take the pages people can still read down with it.
// `commit` is the build's commit, or UNKNOWN, so anyone can see whether a deployed server is behind main. It is not an
// auth route, so no sign-in rate limit counts it: the check used to call Better Auth's get-session every 30 s, whose
// counter resets only after 60 s with no request, so every 101st check (every 50 min) was refused with 429. Hosted, the
// proxy still requires the allowlisted Host, https and the trusted client IP header, and a misconfigured server answers 503.
// `empty: true` means there is no account: a new server, or one that lost its data. Hosted, only the platform's own checks
// are told, which send this in place of a client address (fly.toml); the proxy sets the header for everyone else.
const PLATFORM_CHECK = "fly-health-check";

export const GET = route(async (req) => {
  const schemaVersion = get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0;
  const commit = buildCommit();
  if (new URL(req.url).searchParams.get("for") !== "routing" && !(await databaseWritable(schemaVersion))) {
    throw new V2Error(503, "database_not_writable", "The database cannot be written", { ok: false, schemaVersion, commit });
  }
  const inside = !config().hosted || req.headers.get(trustedIpHeader()) === PLATFORM_CHECK;
  return { ok: true, schemaVersion, commit, liveStreams: liveStats().streams, ...(inside && !hasAccount() ? { empty: true } : {}) };
});

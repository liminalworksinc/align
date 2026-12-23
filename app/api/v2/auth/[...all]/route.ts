import { connection } from "next/server";
import { handleAuth } from "@/lib/v2/auth";
import { ready } from "@/lib/v2/init";

// Better Auth's endpoints (sign-in, OAuth callbacks, session, sign-out) under /api/v2/auth: only those Align uses
// (OPEN_AUTH_PATHS in lib/v2/auth.ts), 404 for the rest.
// A device token is never a browser session: any Authorization header is refused here too.
async function handle(req: Request): Promise<Response> {
  await connection();
  if (req.headers.get("authorization") !== null) return Response.json({ error: "bearer_not_allowed", message: "Web routes do not accept device tokens" }, { status: 403 });
  await ready();
  return handleAuth(req);
}

export const GET = handle;
export const POST = handle;

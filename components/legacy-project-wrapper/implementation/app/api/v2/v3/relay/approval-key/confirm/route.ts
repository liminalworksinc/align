import { z } from "zod";
import { forbidden } from "@/lib/v2/errors";
import { requireRecentSignIn, route, webAuth, webWrite } from "@/lib/v2/http";
import { confirmApprovalKey, lookupApprovalKeyRequest, needLiveRelay } from "@/lib/v2/v3-live-relay";
import { input, noStore } from "@/lib/v2/v3-live-relay-http";

/** The confirm page reads which computer and key a code names. */
export const GET = route(async (req) => {
  needLiveRelay();
  const p = await webAuth(req);
  return noStore(lookupApprovalKeyRequest(p.user.id, new URL(req.url).searchParams.get("code") ?? ""));
});

/** Registering a computer's approval key: a browser signed in within the last 15 minutes, never a device token. */
export const POST = route(async (req) => {
  needLiveRelay();
  if (req.headers.get("origin") === null) throw forbidden("browser_required", "Use a signed-in browser.");
  const p = await webWrite(req);
  requireRecentSignIn(p, "register an approval key");
  const b = await input(req, z.strictObject({ code: z.string().min(1).max(40) }));
  return noStore(await confirmApprovalKey(p.user.id, b.code));
});

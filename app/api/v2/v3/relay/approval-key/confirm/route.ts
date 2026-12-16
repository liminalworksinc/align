import { z } from "zod";
import { forbidden, V2Error } from "@/lib/v2/errors";
import { requireRecentSignIn, route, webAuth, webWrite } from "@/lib/v2/http";
import { retryAfterMs, takeAll } from "@/lib/v2/limits";
import { confirmApprovalKey, lookupApprovalKeyRequest, needLiveRelay } from "@/lib/v2/v3-live-relay";
import { input, noStore } from "@/lib/v2/v3-live-relay-http";

const CONFIRM_WINDOW_MS = 10 * 60 * 1000;
const CONFIRM_MAX = 20;

function limitConfirm(kind: "lookup" | "confirm", userId: string) {
  const limit = { key: `approval-key-${kind}:${userId}`, max: CONFIRM_MAX, windowMs: CONFIRM_WINDOW_MS };
  if (!takeAll([limit])) {
    throw new V2Error(429, "rate_limited", "Too many approval key checks. Try again later.", {
      retry_after: Math.max(1, Math.ceil(retryAfterMs([limit]) / 1000)),
    });
  }
}

/** The confirm page reads which computer and key a code names. */
export const GET = route(async (req) => {
  needLiveRelay();
  const p = await webAuth(req);
  limitConfirm("lookup", p.user.id);
  return noStore(lookupApprovalKeyRequest(p.user.id, new URL(req.url).searchParams.get("code") ?? ""));
});

/** Registering a computer's approval key: a browser signed in within the last 15 minutes, never a device token. */
export const POST = route(async (req) => {
  needLiveRelay();
  if (req.headers.get("origin") === null) throw forbidden("browser_required", "Use a signed-in browser.");
  const p = await webWrite(req);
  requireRecentSignIn(p, "register an approval key");
  limitConfirm("confirm", p.user.id);
  const b = await input(req, z.strictObject({ code: z.string().min(1).max(40) }));
  return noStore(await confirmApprovalKey(p.user.id, b.code));
});

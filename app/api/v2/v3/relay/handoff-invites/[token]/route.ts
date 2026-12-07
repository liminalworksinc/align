import { z } from "zod";
import { requireRecentSignIn, route, webAuth, webWrite } from "@/lib/v2/http";
import { needHandoffInvites, previewHandoffInvite, respondHandoffInvite } from "@/lib/v2/relay/handoff-invites";
import { input, noStore } from "@/lib/v2/v3-live-relay-http";

const respondSchema = z.strictObject({
  decision: z.enum(["accept", "decline"]),
  draft_branch: z.boolean().optional(),
  always_allow: z.boolean().optional(),
});

/** Sanitized metadata preview for /app/h/<token>. Never leaks emails or code. */
export const GET = route<{ token: string }>(async (req, { token }) => {
  needHandoffInvites();
  // Optional viewer check: if signed in via browser cookie, include email_matches without exposing any email.
  let viewer: { id: string; email: string } | null = null;
  if (req.headers.get("authorization") === null && req.headers.get("cookie") !== null) {
    try {
      const p = await webAuth(req);
      viewer = p.user;
    } catch {
      viewer = null;
    }
  }
  return noStore(previewHandoffInvite(token, viewer));
});

/** Authenticated recipient accepts or declines a handoff invite in one atomic transaction. */
export const POST = route<{ token: string }>(async (req, { token }) => {
  needHandoffInvites();
  const p = await webWrite(req);
  const b = await input(req, respondSchema, 4096);
  if (b.decision === "accept") {
    requireRecentSignIn(p, "accept a teammate handoff");
  }
  const result = await respondHandoffInvite(token, p.user, p.emailVerified, {
    decision: b.decision,
    draftBranch: b.draft_branch,
    alwaysAllow: b.always_allow,
  });
  return noStore(result);
});

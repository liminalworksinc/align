import { z } from "zod";
import { route, webAuth } from "@/lib/v2/http";
import { MAX_PAYLOAD_BYTES, MAX_SUMMARY_CHARS, needLiveRelay, proposeHandoff, relayInbox } from "@/lib/v2/v3-live-relay";
import { action, hash, identifier, input, noStore, relayDevice, signed, workspaceId, workspaceOf } from "@/lib/v2/v3-live-relay-http";

// Exactly the fields a proposal carries. There is no field for the bytes.
const proposal = z.strictObject({
  workspace_id: workspaceId, correlation_id: identifier, recipient_id: identifier, action,
  expires_at: z.number().int().positive(), digest: hash, bytes: z.number().int().min(1).max(MAX_PAYLOAD_BYTES),
  summary: z.string().max(MAX_SUMMARY_CHARS).refine((s) => s.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(s)),
  reply_to: identifier.optional(), signed: signed.optional(),
});

/** The browser's page for one workspace. */
export const GET = route(async (req) => {
  needLiveRelay();
  const p = await webAuth(req);
  return noStore(relayInbox(p.user.id, workspaceOf(req)));
});

/** The sender's computer proposes a request. */
export const POST = route(async (req) => {
  const p = await relayDevice(req);
  const b = await input(req, proposal);
  return noStore(await proposeHandoff(p, {
    workspace: b.workspace_id, correlation: b.correlation_id, recipient: b.recipient_id, action: b.action, expiresAt: b.expires_at,
    digest: b.digest, bytes: b.bytes, summary: b.summary, replyTo: b.reply_to, signed: b.signed,
  }));
});

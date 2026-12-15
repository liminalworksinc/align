import { z } from "zod";
import { route } from "@/lib/v2/http";
import { createHandoffInvite, needHandoffInvites } from "@/lib/v2/relay/handoff-invites";
import { MAX_PAYLOAD_BYTES, MAX_SUMMARY_CHARS } from "@/lib/v2/v3-live-relay";
import { action, hash, identifier, input, relayCaller, signed, workspaceId } from "@/lib/v2/v3-live-relay-http";

// Strictly metadata-only: zero code bytes accepted or stored.
const createSchema = z.strictObject({
  workspace_id: workspaceId,
  recipient_email: z.string().trim().min(3).max(254),
  action,
  summary: z
    .string()
    .max(MAX_SUMMARY_CHARS)
    .refine((s) => s.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(s)),
  payload_digest: hash,
  payload_bytes: z.number().int().min(1).max(MAX_PAYLOAD_BYTES),
  expires_at: z.number().int().positive().optional(),
  correlation_id: identifier.optional(),
  sender_device_id: identifier.refine((v) => v !== "browser").optional(),
  signed: signed.optional(),
});

/** A workspace member creates a metadata-only handoff invite: signed in to a browser, or on a paired computer with their signed approval. */
export const POST = route(async (req) => {
  needHandoffInvites();
  const caller = await relayCaller(req, true);
  const b = await input(req, createSchema);
  const created = await createHandoffInvite(caller, {
    workspace: b.workspace_id,
    recipientEmail: b.recipient_email,
    action: b.action,
    summary: b.summary,
    payloadDigest: b.payload_digest,
    payloadBytes: b.payload_bytes,
    expiresAt: b.expires_at,
    correlationId: b.correlation_id,
    senderDeviceId: b.sender_device_id,
    signed: b.signed,
  });
  return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
});

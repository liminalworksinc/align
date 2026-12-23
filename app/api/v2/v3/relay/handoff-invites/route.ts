import { z } from "zod";
import { route } from "@/lib/v2/http";
import { createHandoffInvite, listHandoffInvites, needHandoffInvites, withdrawHandoffInvite } from "@/lib/v2/relay/handoff-invites";
import { MAX_PAYLOAD_BYTES, MAX_SUMMARY_CHARS } from "@/lib/v2/v3-live-relay";
import { action, hash, identifier, input, noStore, relayCaller, relayDevice, signed, workspaceId, workspaceOf } from "@/lib/v2/v3-live-relay-http";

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
  signed: signed.optional(),
});

/** A paired computer creates a metadata-only handoff invite, with the signed approval of the person it belongs to. */
export const POST = route(async (req) => {
  needHandoffInvites();
  const device = await relayDevice(req);
  const b = await input(req, createSchema);
  const created = await createHandoffInvite(device, {
    workspace: b.workspace_id,
    recipientEmail: b.recipient_email,
    action: b.action,
    summary: b.summary,
    payloadDigest: b.payload_digest,
    payloadBytes: b.payload_bytes,
    expiresAt: b.expires_at,
    correlationId: b.correlation_id,
    signed: b.signed,
  });
  return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
});

/** The caller's own links in a workspace that still wait for an answer. */
export const GET = route(async (req) => {
  needHandoffInvites();
  const by = await relayCaller(req, false);
  return noStore({ links: listHandoffInvites(by, workspaceOf(req)) });
});

/** The sender takes one link back, from a browser or their computer. */
export const DELETE = route(async (req) => {
  needHandoffInvites();
  const by = await relayCaller(req, true);
  const b = await input(req, z.strictObject({ workspace_id: workspaceId, id: identifier }));
  return noStore(await withdrawHandoffInvite(by, b.workspace_id, b.id));
});

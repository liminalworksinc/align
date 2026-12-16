import { z } from "zod";
import { idParam, route } from "@/lib/v2/http";
import { MAX_PAYLOAD_BYTES, MAX_UPLOAD_BODY_BYTES, uploadHandoff } from "@/lib/v2/v3-live-relay";
import { hash, identifier, input, noStore, relayDevice, workspaceId } from "@/lib/v2/v3-live-relay-http";

const body = z.strictObject({
  workspace_id: workspaceId, grant_id: identifier, digest: hash, bytes: z.number().int().min(1).max(MAX_PAYLOAD_BYTES),
  payload: z.string().min(1).max(MAX_PAYLOAD_BYTES),
});

/** The sender's computer uploads the bytes its delivery grant covers. JSON escaping can make the body up to six times
 *  the size of the bytes (MAX_UPLOAD_BODY_BYTES). */
export const POST = route<{ id: string }>(async (req, { id }) => {
  const p = await relayDevice(req);
  const b = await input(req, body, MAX_UPLOAD_BODY_BYTES);
  return noStore(await uploadHandoff(p, b.workspace_id, idParam(id, /^ho_[A-Za-z0-9-]{1,80}$/), b.grant_id, b.digest, b.bytes, b.payload));
});

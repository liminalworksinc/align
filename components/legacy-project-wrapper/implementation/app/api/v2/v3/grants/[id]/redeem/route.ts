import { z } from "zod";
import { deviceAuth, route } from "@/lib/v2/http";
import { needRelay, redeemV3TransferGrant } from "@/lib/v2/v3-relay";
import { bytes, hash, identifier, input, noStore } from "@/lib/v2/v3-relay-http";
import { enter } from "@/lib/v2/workspaces";

const body = z.strictObject({ workspace_id: identifier, request_id: identifier, digest: hash, bytes, payload: z.string().min(1).max(4096) });
export const POST = route<{ id: string }>(async (req, { id }) => {
  needRelay();
  const p = deviceAuth(req);
  const b = await input(req, body);
  enter(p, b.workspace_id);
  return noStore(await redeemV3TransferGrant(p, b.workspace_id, id, b.request_id, b.digest, b.bytes, b.payload));
});
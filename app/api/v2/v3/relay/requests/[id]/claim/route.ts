import { z } from "zod";
import { idParam, route } from "@/lib/v2/http";
import { claimHandoff } from "@/lib/v2/v3-live-relay";
import { input, noStore, relayDevice, workspaceId } from "@/lib/v2/v3-live-relay-http";

/** The recipient's computer takes the bytes, once. */
export const POST = route<{ id: string }>(async (req, { id }) => {
  const p = await relayDevice(req);
  const b = await input(req, z.strictObject({ workspace_id: workspaceId }));
  return noStore(await claimHandoff(p, b.workspace_id, idParam(id, /^ho_[A-Za-z0-9-]{1,80}$/)));
});

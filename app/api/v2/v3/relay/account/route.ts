import { z } from "zod";
import { route } from "@/lib/v2/http";
import { setRelayAccount } from "@/lib/v2/v3-live-relay";
import { input, noStore, relayCaller, workspaceId } from "@/lib/v2/v3-live-relay-http";

const body = z.strictObject({ workspace_id: workspaceId, opted_in: z.boolean().optional(), held: z.boolean().optional() });

/** Turn requests on or off for yourself in a workspace, or pause and resume them. */
export const POST = route(async (req) => {
  const by = await relayCaller(req, true);
  const b = await input(req, body);
  return noStore(await setRelayAccount(by, b.workspace_id, { opted_in: b.opted_in, held: b.held }));
});

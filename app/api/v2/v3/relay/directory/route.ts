import { route } from "@/lib/v2/http";
import { relayDirectory } from "@/lib/v2/v3-live-relay";
import { noStore, relayDevice, workspaceOf } from "@/lib/v2/v3-live-relay-http";

/** A computer reads who it can address in a workspace, and its own state there. */
export const GET = route(async (req) => {
  const p = await relayDevice(req);
  return noStore(relayDirectory(p, workspaceOf(req)));
});

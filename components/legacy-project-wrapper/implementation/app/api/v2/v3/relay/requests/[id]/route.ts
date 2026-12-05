import { z } from "zod";
import { idParam, route } from "@/lib/v2/http";
import { decideHandoff, needLiveRelay } from "@/lib/v2/v3-live-relay";
import { input, noStore, relayDecider, signed, workspaceId } from "@/lib/v2/v3-live-relay-http";

const body = z.strictObject({ workspace_id: workspaceId, decision: z.enum(["accept", "deny", "withdraw", "release"]), signed: signed.optional() });

/** Accept, deny, withdraw or release one request. Accepting and releasing need the person, not just their device. */
export const POST = route<{ id: string }>(async (req, { id }) => {
  needLiveRelay();
  const b = await input(req, body);
  const by = await relayDecider(req, "answer a request", b.signed);
  return noStore(await decideHandoff(by, b.workspace_id, idParam(id, /^ho_[A-Za-z0-9-]{1,80}$/), b.decision));
});

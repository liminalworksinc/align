import { z } from "zod";
import { idParam, route } from "@/lib/v2/http";
import { decideHandoff, needLiveRelay, type Decider } from "@/lib/v2/v3-live-relay";
import { input, noStore, relayCaller, relayDecider, signed, workspaceId } from "@/lib/v2/v3-live-relay-http";

const body = z.strictObject({ workspace_id: workspaceId, decision: z.enum(["accept", "deny", "withdraw", "release"]), signed: signed.optional() });

/** Accept, deny, withdraw or release one request. Accepting and releasing need the person, not just their device. */
export const POST = route<{ id: string }>(async (req, { id }) => {
  needLiveRelay();
  const handoffId = idParam(id, /^ho_[A-Za-z0-9-]{1,80}$/);
  // Authenticate and check CSRF before reading the body. Emergency stop actions (deny/withdraw) work with a normal
  // signed-in session without requiring a 15-minute recent sign-in.
  const caller = await relayCaller(req, true);
  const b = await input(req, body);
  const by: Decider = b.decision === "deny" || b.decision === "withdraw"
    ? (caller.device ? { via: "device", device: caller.device } : { via: "browser", user: caller.user })
    : await relayDecider(req, "answer a request", b.signed);
  return noStore(await decideHandoff(by, b.workspace_id, handoffId, b.decision));
});

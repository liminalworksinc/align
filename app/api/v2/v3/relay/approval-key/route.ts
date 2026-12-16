import { z } from "zod";
import { route } from "@/lib/v2/http";
import { requestApprovalKey } from "@/lib/v2/v3-live-relay";
import { input, noStore, relayDevice } from "@/lib/v2/v3-live-relay-http";

const body = z.strictObject({
  public_key: z.string().min(1).max(88),
  key_alg: z.enum(["ecdsa-p256", "ed25519"]).optional(),
  assurance: z.enum(["touch-id", "passkey", "software-key"]).optional(),
});

/** A computer asks for its approval key to be registered. The answer is a code: its owner confirms it in a browser. */
export const POST = route(async (req) => {
  const p = await relayDevice(req);
  const b = await input(req, body);
  return noStore(await requestApprovalKey(p, b.public_key, { keyAlg: b.key_alg, assurance: b.assurance }));
});

import { z } from "zod";
import { route } from "@/lib/v2/http";
import { createPersonRule, listPersonRules, needLiveRelay, revokePersonRule } from "@/lib/v2/v3-live-relay";
import { action, hash, identifier, input, noStore, relayCaller, relayDecider, signed, workspaceId, workspaceOf } from "@/lib/v2/v3-live-relay-http";

// `item_sha256` goes with `signed`: the hash of the one request the approval window was about, when it was about one.
const create = z.strictObject({
  workspace_id: workspaceId, person_id: identifier, direction: z.enum(["send", "receive"]),
  actions: z.array(action).min(1).max(3), draft_branch: z.boolean(), signed: signed.optional(), item_sha256: hash.optional(),
});

export const GET = route(async (req) => {
  const by = await relayCaller(req, false);
  return noStore({ rules: listPersonRules(by, workspaceOf(req)) });
});

/** A standing rule for one person: from a browser signed in recently, or signed on the person's own computer. */
export const POST = route(async (req) => {
  needLiveRelay();
  const b = await input(req, create);
  const by = await relayDecider(req, "allow requests with this person", b.signed);
  return noStore(await createPersonRule(by, b.workspace_id, b.person_id, b.direction, b.actions, b.draft_branch, b.item_sha256 ?? null));
});

export const DELETE = route(async (req) => {
  const by = await relayCaller(req, true);
  const b = await input(req, z.strictObject({ workspace_id: workspaceId, id: identifier }));
  return noStore(await revokePersonRule(by, b.workspace_id, b.id));
});

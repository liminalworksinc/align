import { z } from "zod";
import { route } from "@/lib/v2/http";
import { createStandingRule, revokeStandingRule } from "@/lib/v2/v3-consent";
import { consentWriter, bytes, identifier, input, kind, noStore } from "@/lib/v2/v3-relay-http";
import { enter } from "@/lib/v2/workspaces";
export const POST=route(async req=>{
  const p=await consentWriter(req); const b=await input(req,z.strictObject({workspace_id:identifier,sender_id:identifier,kind,max_payload_bytes:bytes}));
  enter(p,b.workspace_id); return noStore(await createStandingRule(b.workspace_id,p.user.id,b.sender_id,b.kind,b.max_payload_bytes));
});
export const DELETE=route(async req=>{
  const p=await consentWriter(req); const b=await input(req,z.strictObject({workspace_id:identifier,id:identifier}));
  enter(p,b.workspace_id); return noStore(await revokeStandingRule(b.workspace_id,p.user.id,b.id));
});

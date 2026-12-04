import { z } from "zod";
import { route } from "@/lib/v2/http";
import { decideConsentRequest } from "@/lib/v2/v3-consent";
import { consentWriter, hash, identifier, input, noStore } from "@/lib/v2/v3-relay-http";
import { enter } from "@/lib/v2/workspaces";
export const POST=route<{id:string}>(async (req,{id})=>{
  const p=await consentWriter(req);
  const b=await input(req,z.strictObject({workspace_id:identifier,digest:hash,decision:z.enum(["allow_author","accept","deny","withdraw"])}));
  enter(p,b.workspace_id); return noStore(await decideConsentRequest(b.workspace_id,p.user.id,id,b.decision,b.digest));
});

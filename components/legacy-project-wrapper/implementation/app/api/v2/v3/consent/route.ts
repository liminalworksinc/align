import { route, webAuth } from "@/lib/v2/http";
import { listConsentInbox } from "@/lib/v2/v3-consent";
import { noStore } from "@/lib/v2/v3-relay-http";
import { needRelay } from "@/lib/v2/v3-relay";
import { enter } from "@/lib/v2/workspaces";
export const GET=route(async req=>{
  needRelay(); const p=await webAuth(req); const ws=new URL(req.url).searchParams.get("workspace_id")??"";
  enter(p,ws); return noStore(listConsentInbox(ws,p.user.id));
});

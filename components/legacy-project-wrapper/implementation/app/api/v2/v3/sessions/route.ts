import { z } from "zod";
import { deviceAuth, route } from "@/lib/v2/http";
import { all } from "@/lib/v2/db";
import { needRelay, registerV3Session, transitionV3Request } from "@/lib/v2/v3-relay";
import { identifier, input, noStore } from "@/lib/v2/v3-relay-http";
import { enter } from "@/lib/v2/workspaces";
export const GET=route(async req=>{
  needRelay(); const p=deviceAuth(req); const ws=new URL(req.url).searchParams.get("workspace_id")??""; enter(p,ws);
  return noStore({sessions:all("SELECT id,harness,opted_in,epoch FROM v3_relay_sessions WHERE ws_id=? AND device_id=? AND owner_id=?",ws,p.deviceId,p.user.id)});
});
const body=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("register"),workspace_id:identifier,harness:z.enum(["agy","codex","claude"]),opted_in:z.boolean()}),
  z.strictObject({action:z.enum(["claim","acknowledge","handback"]),workspace_id:identifier,id:identifier,
    target_session_id:identifier.optional(),target_epoch:z.number().int().positive().optional()}),
]).refine(b=>b.action==="register" || (b.target_session_id===undefined)===(b.target_epoch===undefined));
export const POST=route(async req=>{
  needRelay(); const p=deviceAuth(req); const b=await input(req,body); enter(p,b.workspace_id);
  if (b.action==="register") return noStore(await registerV3Session(p,b.workspace_id,b.harness,b.opted_in));
  const target=b.target_session_id!==undefined && b.target_epoch!==undefined ? {id:b.target_session_id,epoch:b.target_epoch} : undefined;
  return noStore(await transitionV3Request(p,b.workspace_id,b.id,b.action,target));
});

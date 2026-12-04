import { all, get, run, tx } from "./db";
import { conflict, notFound } from "./errors";
import { checkedRequest, issueV3TransferGrant, member, needRelay, receipt, ref, type Kind, type RelayRequest } from "./v3-relay";

export function listConsentInbox(ws: string, user: string) {
  needRelay(); member(ws,user);
  const items = all<{id:string}>(`SELECT id FROM v3_relay_requests WHERE ws_id=? AND (recipient_id=? OR sender_id=?)
    AND status IN ('pending_consent','accepted_awaiting_payload') AND expires_at>? ORDER BY created_at DESC LIMIT 50`,ws,user,user,Date.now());
  return { viewer: user, requests: items.flatMap(({id})=>{ try {
    const r=checkedRequest(ws,id);
    return [{...receipt(r),digest:r.payload_digest,bytes:r.payload_bytes,author_allowed:r.author_authorized_at!==null,
      recipient_accepted:r.recipient_accepted_at!==null}];
  } catch { return []; } }), rules: all(`SELECT id,sender_id,kind,max_payload_bytes,expires_at FROM v3_standing_rules
    WHERE ws_id=? AND owner_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 50`,ws,user,Date.now()) };
}
function findRule(r: RelayRequest) {
  return get<{id:string}>(`SELECT id FROM v3_standing_rules WHERE ws_id=? AND owner_id=? AND sender_id=? AND kind=?
    AND max_payload_bytes>=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1`,
    r.ws_id,r.recipient_id,r.sender_id,r.kind,r.payload_bytes,Date.now())?.id ?? null;
}
export async function decideConsentRequest(ws:string,user:string,id:string,decision:"allow_author"|"accept"|"deny",digest:string) {
  return tx(()=>{
    const r=checkedRequest(ws,id); member(ws,user);
    if (digest!==r.payload_digest || (decision==="allow_author" ? r.sender_id!==user : r.recipient_id!==user)) throw notFound();
    if (!["pending_consent","accepted_awaiting_payload"].includes(r.status)) throw conflict("relay_conflict","Request already decided");
    const now=Date.now();
    if (decision==="deny") {
      run("UPDATE v3_relay_requests SET status='denied',decided_at=?,decided_by=?,payload_json=NULL WHERE id=?",now,user,id);
      run("UPDATE v3_transfer_grants SET voided_at=? WHERE request_id=? AND consumed_at IS NULL AND voided_at IS NULL",now,id);
      return {...receipt(r), status:"denied"};
    }
    if (decision==="allow_author") run("UPDATE v3_relay_requests SET author_authorized_at=? WHERE id=? AND author_authorized_at IS NULL",now,id);
    else run("UPDATE v3_relay_requests SET recipient_accepted_at=?,decided_at=?,decided_by=? WHERE id=? AND recipient_accepted_at IS NULL",now,now,user,id);
    const current=checkedRequest(ws,id);
    const rule = current.recipient_accepted_at !== null || current.sender_id===current.recipient_id ? null : findRule(current);
    const recipientOK=current.recipient_accepted_at !== null || current.sender_id===current.recipient_id || rule !== null;
    if (recipientOK && current.author_authorized_at !== null) {
      const grantId = issueV3TransferGrant(current,rule);
      return {...receipt(checkedRequest(ws,id)), ...(current.sender_id === user ? {grant_id:grantId} : {})};
    }
    return receipt(current);
  });
}
export async function createStandingRule(ws:string,owner:string,sender:string,kind:Kind,bytes:number) {
  needRelay();
  return tx(()=>{
    member(ws,owner); member(ws,sender);
    if (owner===sender) throw notFound();
    const now=Date.now(),id=ref("rule");
    const count=get<{n:number}>("SELECT count(*) AS n FROM v3_standing_rules WHERE ws_id=? AND owner_id=? AND revoked_at IS NULL AND expires_at>?",ws,owner,now);
    if ((count?.n??0)>=50) throw conflict("relay_conflict","Too many active relay rules");
    run("INSERT INTO v3_standing_rules(id,ws_id,owner_id,sender_id,kind,max_payload_bytes,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)",id,ws,owner,sender,kind,bytes,now,now+24*60*60_000);
    return {id};
  });
}
export async function revokeStandingRule(ws:string,owner:string,id:string) {
  needRelay();
  return tx(()=>{
    member(ws,owner); const now=Date.now();
    if (run("UPDATE v3_standing_rules SET revoked_at=? WHERE id=? AND ws_id=? AND owner_id=? AND revoked_at IS NULL",now,id,ws,owner)!==1) throw notFound();
    run(`UPDATE v3_relay_requests SET status='cancelled',payload_json=NULL WHERE status IN ('accepted_awaiting_payload','queued')
      AND id IN (SELECT request_id FROM v3_transfer_grants WHERE rule_id=?)`,id);
    run(`UPDATE v3_transfer_grants SET voided_at=? WHERE rule_id=? AND voided_at IS NULL AND (consumed_at IS NULL OR request_id IN
      (SELECT id FROM v3_relay_requests WHERE status='cancelled'))`,now,id);
    return {id, revoked:true};
  });
}

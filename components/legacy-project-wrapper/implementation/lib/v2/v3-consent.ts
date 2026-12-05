import { all, get, run, tx } from "./db";
import { conflict, notFound } from "./errors";
import { closeUndeliveredRequest, eligibleRule, isUndelivered, issueV3TransferGrant, issuedConsent, member, needRelay,
  receipt, ref, relayRequest, requireDeliveryAuthority, type Kind } from "./v3-relay";

export function listConsentInbox(ws: string, user: string) {
  needRelay(); member(ws,user);
  const now = Date.now();
  const items = all<{id:string}>(`SELECT id FROM v3_relay_requests WHERE ws_id=? AND (recipient_id=? OR sender_id=?)
    AND status IN ('pending_consent','accepted_awaiting_payload','queued') AND expires_at>? ORDER BY created_at DESC,id LIMIT 50`,ws,user,user,now);
  return { viewer: user, requests: items.map(({id})=>{
    const r=relayRequest(ws,id,now);
    const meta=receipt(r);
    return {...meta,digest:r.payload_digest,bytes:r.payload_bytes,author_allowed:r.author_authorized_at!==null,
      recipient_accepted:meta.consent_source==="explicit_accept"};
  }), rules: all(`SELECT id,sender_id,kind,max_payload_bytes,expires_at FROM v3_standing_rules
    WHERE ws_id=? AND owner_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC,id LIMIT 50`,ws,user,now) };
}

type Decision = "allow_author" | "accept" | "deny" | "withdraw";
export async function decideConsentRequest(ws:string,user:string,id:string,decision:Decision,digest:string) {
  return tx(()=>{
    const now=Date.now();
    const r=relayRequest(ws,id,now); member(ws,user);
    const participant=decision==="withdraw" ? r.sender_id===user || r.recipient_id===user :
      decision==="allow_author" ? r.sender_id===user : r.recipient_id===user;
    if (digest!==r.payload_digest || !participant) throw notFound();
    if (decision==="withdraw") return closeUndeliveredRequest(r,user,"cancelled",now);
    if (decision==="deny") return closeUndeliveredRequest(r,user,"denied",now);
    const issued=issuedConsent(r);
    if (decision==="accept" && issued?.ruleId != null && isUndelivered(r.status)) {
      throw conflict("relay_rule_bound", "This proposal uses a standing rule. Withdraw it and ask for a new proposal to accept explicitly.");
    }
    if (r.status!=="pending_consent" && r.status!=="accepted_awaiting_payload") throw conflict("relay_conflict","Request already decided.");
    requireDeliveryAuthority(r,now);
    if (decision==="allow_author") run("UPDATE v3_relay_requests SET author_authorized_at=? WHERE id=? AND ws_id=? AND author_authorized_at IS NULL",now,id,ws);
    else if (!issued) run("UPDATE v3_relay_requests SET recipient_accepted_at=?,decided_at=?,decided_by=? WHERE id=? AND ws_id=? AND recipient_accepted_at IS NULL",now,now,user,id,ws);
    const current=relayRequest(ws,id,now);
    const rule = issued ? issued.ruleId : current.recipient_accepted_at!==null || current.sender_id===current.recipient_id ? null : eligibleRule(current,now)??null;
    const recipientOK=current.recipient_accepted_at!==null || current.sender_id===current.recipient_id || rule!==null;
    if (recipientOK && current.author_authorized_at!==null) {
      const grantId=issueV3TransferGrant(current,now,rule);
      return {...receipt(relayRequest(ws,id,now)), ...(current.sender_id===user ? {grant_id:grantId} : {})};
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
    if ((count?.n??0)>=50) throw conflict("relay_conflict","Too many active relay rules.");
    run("INSERT INTO v3_standing_rules(id,ws_id,owner_id,sender_id,kind,max_payload_bytes,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)",id,ws,owner,sender,kind,bytes,now,now+24*60*60_000);
    return {id};
  });
}
export async function revokeStandingRule(ws:string,owner:string,id:string) {
  needRelay();
  return tx(()=>{
    member(ws,owner); const now=Date.now();
    if (run("UPDATE v3_standing_rules SET revoked_at=? WHERE id=? AND ws_id=? AND owner_id=? AND revoked_at IS NULL",now,id,ws,owner)!==1) throw notFound();
    run(`UPDATE v3_relay_requests SET status='cancelled',payload_json=NULL,decided_at=?,decided_by=?
      WHERE ws_id=? AND recipient_id=? AND status IN ('accepted_awaiting_payload','queued')
      AND id IN (SELECT request_id FROM v3_transfer_grants WHERE rule_id=?)`,now,owner,ws,owner,id);
    run(`UPDATE v3_transfer_grants SET voided_at=? WHERE rule_id=? AND voided_at IS NULL AND request_id IN
      (SELECT id FROM v3_relay_requests WHERE ws_id=? AND recipient_id=? AND status='cancelled')`,now,id,ws,owner);
    return {id, revoked:true};
  });
}

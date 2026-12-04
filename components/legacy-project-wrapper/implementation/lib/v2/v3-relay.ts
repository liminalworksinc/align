import { createHash, randomUUID } from "node:crypto";
import { liveGrant } from "../oauth/grants";
import { RELAY_SCOPE } from "../oauth/mcp-authority.mts";
import { all, get, run, tx } from "./db";
import { badRequest, conflict, notFound } from "./errors";
import type { DevicePrincipal } from "./devices";
import { memberPrincipal } from "./workspaces";
import { isV3RelayEnabled } from "./v3-relay-policy.mts";

const ttl = 15 * 60_000;
const heartbeat = 5 * 60_000;
export const kinds = ["message", "plan"] as const;
export type Kind = typeof kinds[number];
// Exact allowlist replaces heuristic redaction in this rehearsal: no arbitrary text crosses the boundary.
const fixtures = { message: '{"fixture":"hello"}', plan: '{"fixture":"docs_review"}' } as const;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const ref = (prefix: string) => `${prefix}_${randomUUID()}`;
export const needRelay = () => { if (!isV3RelayEnabled()) throw notFound(); };
export function member(ws: string, user: string) {
  const p = memberPrincipal(ws, user);
  if (!p.wsRole || p.wsRole === "viewer") throw notFound();
}
export type App = { ws: string; user: string; grant: string; expires: number };
export type Session = { id: string; ws_id: string; owner_id: string; device_id: string; harness: string; opted_in: number; epoch: number; last_seen_at: number };
export type RelayRequest = { id: string; ws_id: string; sender_id: string; recipient_id: string; oauth_grant_id: string;
  target_session_id: string; target_epoch: number; kind: Kind; status: string; payload_digest: string; payload_bytes: number;
  task_id: string; round: number; parent_request_id: string | null; policy_revision: number;
  author_authorized_at: number | null; recipient_accepted_at: number | null; created_at: number; expires_at: number };
export function validateApp(a: App) {
  needRelay(); member(a.ws, a.user);
  const g = liveGrant(a.grant);
  if (!g || g.user_id !== a.user || g.ws_id !== a.ws || !g.scope.split(" ").includes(RELAY_SCOPE) || a.expires <= Date.now()) throw notFound();
}
function session(ws: string, id: string): Session {
  const s = get<Session>(`SELECT s.* FROM v3_relay_sessions s JOIN v2_devices d ON d.id=s.device_id
    JOIN v2_device_grants dg ON dg.device_id=d.id AND dg.ws_id=s.ws_id
    WHERE s.ws_id=? AND s.id=? AND s.opted_in=1 AND d.user_id=s.owner_id AND d.revoked_at IS NULL AND s.last_seen_at>?`, ws,id,Date.now()-heartbeat);
  if (!s) throw notFound();
  member(ws, s.owner_id); return s;
}
export function checkedRequest(ws: string, id: string): RelayRequest {
  needRelay();
  const r = get<RelayRequest>("SELECT * FROM v3_relay_requests WHERE ws_id=? AND id=? AND expires_at>?",ws,id,Date.now());
  if (!r) throw notFound();
  const s = session(ws,r.target_session_id);
  if (s.owner_id !== r.recipient_id || s.epoch !== r.target_epoch || r.policy_revision !== s.epoch) throw notFound();
  validateApp({ws,user:r.sender_id,grant:r.oauth_grant_id,expires:r.expires_at});
  return r;
}
export const receipt = (r: RelayRequest) => ({ id:r.id, sender:r.sender_id, recipient:r.recipient_id, kind:r.kind, status:r.status,
  target_session_id:r.target_session_id, target_epoch:r.target_epoch, task_id:r.task_id, round:r.round, expires_at:r.expires_at });
export async function registerV3Session(p: DevicePrincipal, ws: string, harness: string, opted: boolean) {
  needRelay(); member(ws,p.user.id);
  if (!p.grants.has(ws) || !["agy","codex","claude"].includes(harness)) throw notFound();
  return tx(() => {
    const now = Date.now();
    const d = get("SELECT 1 FROM v2_devices JOIN v2_device_grants ON device_id=id WHERE id=? AND user_id=? AND ws_id=? AND revoked_at IS NULL",p.deviceId,p.user.id,ws);
    if (!d) throw notFound();
    run(`INSERT INTO v3_relay_sessions(id,ws_id,owner_id,device_id,harness,opted_in,epoch,last_seen_at,created_at) VALUES(?,?,?,?,?,?,1,?,?)
      ON CONFLICT(ws_id,device_id,harness) DO UPDATE SET opted_in=excluded.opted_in,last_seen_at=excluded.last_seen_at,
      epoch=epoch+CASE WHEN opted_in<>excluded.opted_in OR last_seen_at<=? THEN 1 ELSE 0 END`,ref("sess"),ws,p.user.id,p.deviceId,harness,+opted,now,now,now-heartbeat);
    return get("SELECT id,harness,opted_in,epoch FROM v3_relay_sessions WHERE ws_id=? AND device_id=? AND harness=?",ws,p.deviceId,harness)!;
  });
}
export function listV3Sessions(a: App) {
  validateApp(a);
  return all<{id:string}>("SELECT id FROM v3_relay_sessions WHERE ws_id=? AND owner_id=? AND opted_in=1 ORDER BY id LIMIT 40",a.ws,a.user)
    .flatMap(({id})=>{ try { const s=session(a.ws,id);return [{id:s.id,harness:s.harness,epoch:s.epoch}]; } catch { return []; } });
}
export async function enqueueV3Request(a: App, kind: Kind, target: string, hash: string, size: number, key: string, parent?: string) {
  needRelay();
  const payload = fixtures[kind];
  if (!payload || hash !== digest(payload) || size !== Buffer.byteLength(payload)) throw badRequest("Only the exact synthetic relay fixture is supported");
  return tx(() => {
    validateApp(a); const s = session(a.ws,target);
    const existing = get<RelayRequest>("SELECT * FROM v3_relay_requests WHERE ws_id=? AND sender_id=? AND kind=? AND idempotency_key=?",a.ws,a.user,kind,key);
    if (existing) {
      if (existing.oauth_grant_id!==a.grant || existing.target_session_id!==target || existing.target_epoch!==s.epoch || existing.payload_digest!==hash || existing.parent_request_id!==(parent??null) || existing.expires_at<=Date.now()) throw conflict("relay_conflict","Conflicting relay request");
      return receipt(existing);
    }
    const previous = parent ? checkedRequest(a.ws,parent) : undefined;
    if (previous && (kind!=="plan" || previous.kind!==kind || previous.status!=="completed" || previous.sender_id!==a.user || previous.oauth_grant_id!==a.grant || previous.target_session_id!==target || previous.round>=100)) throw notFound();
    if (previous && get("SELECT 1 FROM v3_relay_requests WHERE ws_id=? AND task_id=? AND round=?",a.ws,previous.task_id,previous.round+1)) throw conflict("relay_conflict","Round already proposed");
    const now=Date.now(); const id=ref("req");
    run(`INSERT INTO v3_relay_requests(id,ws_id,sender_id,recipient_id,oauth_grant_id,target_session_id,target_epoch,kind,status,payload_digest,payload_bytes,idempotency_key,task_id,round,parent_request_id,policy_revision,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,id,a.ws,a.user,s.owner_id,a.grant,target,s.epoch,kind,"pending_consent",hash,size,key,previous?.task_id??ref("task"),previous ? previous.round+1:1,parent??null,s.epoch,now,now+ttl);
    return receipt(checkedRequest(a.ws,id));
  });
}
export function pollV3Request(a: App,id: string) {
  validateApp(a); const r=checkedRequest(a.ws,id);
  if (r.oauth_grant_id!==a.grant || r.sender_id!==a.user) throw notFound();
  const grant = r.status === "accepted_awaiting_payload" && get<{ id: string }>(`SELECT id FROM v3_transfer_grants
    WHERE request_id=? AND consumed_at IS NULL AND voided_at IS NULL AND expires_at>?`, id, Date.now());
  return { ...receipt(r), ...(grant ? { grant_id: grant.id } : {}) };
}
export async function cancelV3Request(a: App,id:string) {
  return tx(()=>{
    const info=pollV3Request(a,id);
    if (!["pending_consent","accepted_awaiting_payload","queued"].includes(info.status)) throw conflict("relay_conflict","Cannot cancel at this stage");
    run("UPDATE v3_relay_requests SET status='cancelled',payload_json=NULL WHERE id=?",id);
    run("UPDATE v3_transfer_grants SET voided_at=? WHERE request_id=? AND consumed_at IS NULL",Date.now(),id);
    return {...info,status:"cancelled"};
  });
}
export async function transitionV3Request(p: DevicePrincipal,ws:string,id:string,action:"claim"|"acknowledge"|"handback") {
  return tx(()=>{
    const r=checkedRequest(ws,id);const s=session(ws,r.target_session_id);
    if (p.deviceId!==s.device_id || p.user.id!==r.recipient_id || !p.grants.has(ws)) throw notFound();
    const expected={claim:"queued",acknowledge:"delivered",handback:"acknowledged"}[action];
    const next={claim:"delivered",acknowledge:"acknowledged",handback:"completed"}[action];
    if (r.status!==expected) throw conflict("relay_conflict","Unexpected relay state");
    const grant=get<{payload_json:string}>(`SELECT r.payload_json FROM v3_relay_requests r JOIN v3_transfer_grants g ON g.request_id=r.id
      LEFT JOIN v3_standing_rules s ON s.id=g.rule_id WHERE r.id=? AND g.consumed_at IS NOT NULL AND g.voided_at IS NULL
      AND g.payload_digest=r.payload_digest AND g.policy_revision=r.policy_revision AND (g.rule_id IS NULL OR (s.revoked_at IS NULL AND s.expires_at>?))`,id,Date.now());
    if (!grant || grant.payload_json!==fixtures[r.kind]) throw notFound();
    run("UPDATE v3_relay_requests SET status=? WHERE id=?",next,id);
    return {...receipt(r),status:next,...(action==="claim"?{fixture:r.kind==="message"?"hello":"docs_review"}: {})};
  });
}
type TransferGrant = { id: string; payload_digest: string; policy_revision: number; rule_id: string | null;
  consumed_at: number | null; voided_at: number | null; expires_at: number };
const grantVoid = () => conflict("grant_void", "Transfer grant is no longer redeemable");
const grantActive = (g: TransferGrant, now: number) => g.consumed_at === null && g.voided_at === null && g.expires_at > now;

/** Caller holds the consent transaction. Issuance never stores payload bytes. */
export function issueV3TransferGrant(r: RelayRequest, ruleId: string | null): string {
  const body = fixtures[r.kind];
  if (r.author_authorized_at === null || (r.recipient_accepted_at === null && r.sender_id !== r.recipient_id && ruleId === null) ||
      digest(body) !== r.payload_digest || Buffer.byteLength(body) !== r.payload_bytes) throw notFound();
  const now = Date.now();
  const existing = get<TransferGrant>("SELECT * FROM v3_transfer_grants WHERE request_id=?", r.id);
  if (existing) {
    if (!grantActive(existing, now) || existing.payload_digest !== r.payload_digest || existing.policy_revision !== r.policy_revision) throw grantVoid();
    return existing.id;
  }
  const id = ref("grant");
  run(`INSERT INTO v3_transfer_grants(id,request_id,payload_digest,policy_revision,rule_id,issued_at,expires_at)
    VALUES(?,?,?,?,?,?,?)`, id, r.id, r.payload_digest, r.policy_revision, ruleId, now, r.expires_at);
  if (run(`UPDATE v3_relay_requests SET status='accepted_awaiting_payload' WHERE id=?
    AND status IN ('pending_consent','accepted_awaiting_payload') AND payload_json IS NULL`, r.id) !== 1) throw conflict("relay_conflict", "Unexpected relay state");
  return id;
}

export async function redeemV3TransferGrant(p: DevicePrincipal, ws: string, grantId: string, requestId: string,
  submittedDigest: string, submittedBytes: number, submittedPayload: string) {
  const result = await tx(() => {
    needRelay(); member(ws, p.user.id);
    if (!p.grants.has(ws) || !get(`SELECT 1 FROM v2_devices d JOIN v2_device_grants g ON g.device_id=d.id
      WHERE d.id=? AND d.user_id=? AND g.ws_id=? AND d.revoked_at IS NULL`, p.deviceId, p.user.id, ws)) throw notFound();
    const r = checkedRequest(ws, requestId);
    if (r.sender_id !== p.user.id) throw notFound();
    if (r.status !== "accepted_awaiting_payload" || r.author_authorized_at === null) throw grantVoid();
    if (submittedPayload !== fixtures[r.kind] || submittedDigest !== r.payload_digest || digest(submittedPayload) !== r.payload_digest ||
        submittedBytes !== r.payload_bytes || Buffer.byteLength(submittedPayload) !== r.payload_bytes) {
      throw badRequest("Payload does not match authorized fixture digest and length");
    }
    const now = Date.now();
    const g = get<TransferGrant>("SELECT * FROM v3_transfer_grants WHERE id=? AND request_id=?", grantId, r.id);
    if (!g || !grantActive(g, now) || g.payload_digest !== r.payload_digest || g.policy_revision !== r.policy_revision) throw grantVoid();
    if (g.rule_id !== null) {
      if (!get(`SELECT 1 FROM v3_standing_rules WHERE id=? AND ws_id=? AND owner_id=? AND sender_id=? AND kind=?
        AND max_payload_bytes>=? AND revoked_at IS NULL AND expires_at>?`, g.rule_id, ws, r.recipient_id, r.sender_id, r.kind, r.payload_bytes, now)) {
        run("UPDATE v3_transfer_grants SET voided_at=? WHERE id=? AND consumed_at IS NULL", now, g.id);
        return null; // Commit the void before reporting the refusal.
      }
    } else if (r.recipient_accepted_at === null && r.sender_id !== r.recipient_id) throw grantVoid();
    if (run(`UPDATE v3_transfer_grants SET consumed_at=? WHERE id=? AND request_id=?
      AND consumed_at IS NULL AND voided_at IS NULL AND expires_at>?`, now, g.id, r.id, now) !== 1) throw grantVoid();
    if (run(`UPDATE v3_relay_requests SET status='queued',payload_json=? WHERE id=?
      AND status='accepted_awaiting_payload' AND payload_json IS NULL`, submittedPayload, r.id) !== 1) throw conflict("relay_conflict", "Unexpected relay state");
    return receipt(checkedRequest(ws, r.id));
  });
  if (result === null) throw grantVoid();
  return result;
}

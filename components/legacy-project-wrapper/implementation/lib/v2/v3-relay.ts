import { createHash, randomUUID } from "node:crypto";
import { liveGrant } from "../oauth/grants";
import { RELAY_SCOPE } from "../oauth/mcp-authority.mts";
import { all, get, run, tx } from "./db";
import { badRequest, conflict, notFound, V2Error } from "./errors";
import type { DevicePrincipal } from "./devices";
import { memberPrincipal } from "./workspaces";
import { deleteExpiredRelayRequests } from "./v3-relay-retention.mts";
import { isV3RelayEnabled } from "./v3-relay-policy.mts";

const ttl = 15 * 60_000;
const heartbeat = 5 * 60_000;
const outstandingCap = 32;
const proposalCap = 100;
export const kinds = ["message", "plan"] as const;
export type Kind = typeof kinds[number];
// Exact allowlist replaces heuristic redaction in this rehearsal: no arbitrary text crosses the boundary.
const fixtures = { message: '{"fixture":"hello"}', plan: '{"fixture":"docs_review"}' } as const;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const undelivered = "'pending_consent','accepted_awaiting_payload','queued'";
export const isUndelivered = (status: string) => ["pending_consent", "accepted_awaiting_payload", "queued"].includes(status);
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
type TransferGrant = { id: string; payload_digest: string; policy_revision: number; rule_id: string | null;
  issued_at: number; consumed_at: number | null; voided_at: number | null; expires_at: number };
export type ConsentSource = "explicit_accept" | "standing_rule" | "same_owner";
const grantVoid = () => conflict("grant_void", "Transfer grant is no longer redeemable");
const wrongState = () => conflict("relay_conflict", "Unexpected relay state");
const grantActive = (g: TransferGrant, now: number) => g.consumed_at === null && g.voided_at === null && g.expires_at > now;
const requestGrant = (r: RelayRequest) => get<TransferGrant>("SELECT * FROM v3_transfer_grants WHERE request_id=?", r.id);

export function validateApp(a: App) {
  needRelay(); member(a.ws, a.user);
  const g = liveGrant(a.grant);
  if (!g || g.user_id !== a.user || g.ws_id !== a.ws || !g.scope.split(" ").includes(RELAY_SCOPE) || a.expires <= Date.now()) throw notFound();
}
function activeDevice(p: DevicePrincipal, ws: string) {
  member(ws, p.user.id);
  if (!p.grants.has(ws) || !get(`SELECT 1 FROM v2_devices d JOIN v2_device_grants g ON g.device_id=d.id
    WHERE d.id=? AND d.user_id=? AND g.ws_id=? AND d.revoked_at IS NULL`, p.deviceId, p.user.id, ws)) throw notFound();
}
function session(ws: string, id: string, now: number): Session {
  const s = get<Session>(`SELECT s.* FROM v3_relay_sessions s JOIN v2_devices d ON d.id=s.device_id
    JOIN v2_device_grants dg ON dg.device_id=d.id AND dg.ws_id=s.ws_id
    WHERE s.ws_id=? AND s.id=? AND s.opted_in=1 AND d.user_id=s.owner_id AND d.revoked_at IS NULL AND s.last_seen_at>?`, ws, id, now-heartbeat);
  if (!s || !Number.isSafeInteger(s.epoch) || s.epoch <= 0) throw notFound();
  member(ws, s.owner_id);
  return s;
}

/** Metadata only. A withdrawal doesn't need the delivery authority it is cancelling to still be live. */
export function relayRequest(ws: string, id: string, now = Date.now()): RelayRequest {
  needRelay();
  const r = get<RelayRequest>(`SELECT id,ws_id,sender_id,recipient_id,oauth_grant_id,target_session_id,target_epoch,kind,status,
    payload_digest,payload_bytes,task_id,round,parent_request_id,policy_revision,author_authorized_at,recipient_accepted_at,created_at,expires_at
    FROM v3_relay_requests WHERE ws_id=? AND id=? AND expires_at>?`, ws, id, now);
  if (!r) throw notFound();
  return r;
}

function appliesTo(grant: TransferGrant, r: RelayRequest) {
  return grant.payload_digest === r.payload_digest && grant.policy_revision === r.policy_revision &&
    grant.expires_at === r.expires_at && grant.issued_at >= r.created_at && grant.issued_at < grant.expires_at &&
    r.author_authorized_at !== null && r.author_authorized_at >= r.created_at && r.author_authorized_at <= grant.issued_at;
}
function consentSource(r: RelayRequest, grant = requestGrant(r)): ConsentSource | null {
  if (grant && !appliesTo(grant, r)) return null;
  if (grant?.rule_id != null) return "standing_rule";
  if (r.recipient_accepted_at !== null && r.recipient_accepted_at >= r.created_at && r.recipient_accepted_at < r.expires_at &&
      (!grant || r.recipient_accepted_at <= grant.issued_at)) return "explicit_accept";
  return grant && r.sender_id === r.recipient_id ? "same_owner" : null;
}
function boundTarget(r: RelayRequest, now: number) {
  const body = fixtures[r.kind];
  if (!body || r.payload_digest !== digest(body) || r.payload_bytes !== Buffer.byteLength(body) ||
      r.expires_at <= r.created_at || r.expires_at - r.created_at > ttl || r.policy_revision !== r.target_epoch) throw notFound();
  const s = session(r.ws_id, r.target_session_id, now);
  if (s.owner_id !== r.recipient_id || s.epoch !== r.target_epoch) throw notFound();
  if (r.round === 1) {
    if (r.parent_request_id !== null) throw notFound();
  } else if (r.kind !== "plan" || !get(`SELECT 1 FROM v3_relay_requests WHERE id=? AND ws_id=?
      AND sender_id=? AND recipient_id=? AND oauth_grant_id=? AND target_session_id=? AND target_epoch=?
      AND policy_revision=? AND task_id=? AND round=? AND status='completed' AND kind='plan'`,
    r.parent_request_id, r.ws_id, r.sender_id, r.recipient_id, r.oauth_grant_id, r.target_session_id,
    r.target_epoch, r.policy_revision, r.task_id, r.round-1)) throw notFound();
  return s;
}
export function requireDeliveryAuthority(r: RelayRequest, now: number) {
  boundTarget(r, now);
  validateApp({ ws:r.ws_id, user:r.sender_id, grant:r.oauth_grant_id, expires:r.expires_at });
}
export const receipt = (r: RelayRequest) => ({ id:r.id, sender:r.sender_id, recipient:r.recipient_id, kind:r.kind, status:r.status,
  target_session_id:r.target_session_id, target_epoch:r.target_epoch, task_id:r.task_id, round:r.round, expires_at:r.expires_at,
  consent_source:consentSource(r) });

export async function registerV3Session(p: DevicePrincipal, ws: string, harness: string, opted: boolean) {
  needRelay();
  if (!["agy", "codex", "claude"].includes(harness)) throw notFound();
  return tx(() => {
    activeDevice(p, ws);
    const now = Date.now();
    run(`INSERT INTO v3_relay_sessions(id,ws_id,owner_id,device_id,harness,opted_in,epoch,last_seen_at,created_at) VALUES(?,?,?,?,?,?,1,?,?)
      ON CONFLICT(ws_id,device_id,harness) DO UPDATE SET opted_in=excluded.opted_in,last_seen_at=excluded.last_seen_at,
      epoch=epoch+CASE WHEN opted_in<>excluded.opted_in OR last_seen_at<=? THEN 1 ELSE 0 END`,ref("sess"),ws,p.user.id,p.deviceId,harness,+opted,now,now,now-heartbeat);
    return get("SELECT id,harness,opted_in,epoch FROM v3_relay_sessions WHERE ws_id=? AND device_id=? AND harness=?",ws,p.deviceId,harness)!;
  });
}
export function listV3Sessions(a: App) {
  validateApp(a);
  const now = Date.now();
  return all<{id:string}>("SELECT id FROM v3_relay_sessions WHERE ws_id=? AND owner_id=? AND opted_in=1 ORDER BY id LIMIT 40",a.ws,a.user)
    .flatMap(({id})=>{ try { const s=session(a.ws,id,now); return [{id:s.id,harness:s.harness,epoch:s.epoch}]; }
      catch (err) { if (err instanceof V2Error && err.status === 404) return []; throw err; } });
}
export async function enqueueV3Request(a: App, kind: Kind, target: string, hash: string, size: number, key: string, parent?: string) {
  needRelay();
  const payload = fixtures[kind];
  if (!payload || hash !== digest(payload) || size !== Buffer.byteLength(payload)) throw badRequest("Only the exact synthetic relay fixture is supported");
  // Commit bounded cleanup even when proposal admission is later refused; it never touches another author's rows.
  await tx(() => {
    validateApp(a);
    deleteExpiredRelayRequests({ all, get, run }, Date.now(), { workspace: a.ws, sender: a.user });
  });
  return tx(() => {
    validateApp(a);
    const now = Date.now();
    const s = session(a.ws,target,now);
    const existing = get<{id:string; oauth_grant_id:string; target_session_id:string; target_epoch:number; parent_request_id:string | null; expires_at:number}>(
      "SELECT id,oauth_grant_id,target_session_id,target_epoch,parent_request_id,expires_at FROM v3_relay_requests WHERE ws_id=? AND sender_id=? AND kind=? AND idempotency_key=?",
      a.ws,a.user,kind,key);
    if (existing) {
      if (existing.oauth_grant_id!==a.grant || existing.target_session_id!==target || existing.target_epoch!==s.epoch || existing.parent_request_id!==(parent??null) || existing.expires_at<=now) throw conflict("relay_conflict","Conflicting relay request");
      const r = relayRequest(a.ws, existing.id, now);
      if (r.payload_digest !== hash || r.payload_bytes !== size) throw conflict("relay_conflict","Conflicting relay request");
      requireDeliveryAuthority(r, now);
      return receipt(r);
    }
    const previous = parent ? relayRequest(a.ws,parent,now) : undefined;
    if (previous) {
      if (kind!=="plan" || previous.kind!==kind || previous.status!=="completed" || previous.sender_id!==a.user || previous.oauth_grant_id!==a.grant ||
          previous.target_session_id!==target || previous.target_epoch!==s.epoch || previous.round>=100) throw notFound();
      requireDeliveryAuthority(previous, now);
      if (get("SELECT 1 FROM v3_relay_requests WHERE ws_id=? AND task_id=? AND round=?",a.ws,previous.task_id,previous.round+1)) throw conflict("relay_conflict","Round already proposed");
    }
    const counts = get<{total:number; outstanding:number}>(`SELECT count(*) AS total,
      coalesce(sum(status IN (${undelivered})),0) AS outstanding FROM v3_relay_requests WHERE ws_id=? AND sender_id=? AND expires_at>?`,a.ws,a.user,now)!;
    if (counts.outstanding >= outstandingCap || counts.total >= proposalCap) throw conflict("relay_conflict", "Too many recent relay proposals");
    const id=ref("req");
    // One TTL per lineage: descendants never extend the lifetime of an ancestor or revive an expired idempotency key.
    run(`INSERT INTO v3_relay_requests(id,ws_id,sender_id,recipient_id,oauth_grant_id,target_session_id,target_epoch,kind,status,payload_digest,payload_bytes,idempotency_key,task_id,round,parent_request_id,policy_revision,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,id,a.ws,a.user,s.owner_id,a.grant,target,s.epoch,kind,"pending_consent",hash,size,key,previous?.task_id??ref("task"),previous ? previous.round+1:1,parent??null,s.epoch,now,previous?.expires_at??now+ttl);
    return receipt(relayRequest(a.ws,id,now));
  });
}

export function pollV3Request(a: App,id: string) {
  validateApp(a);
  const now = Date.now();
  const r = relayRequest(a.ws,id,now);
  if (r.oauth_grant_id!==a.grant || r.sender_id!==a.user) throw notFound();
  const g = r.status === "accepted_awaiting_payload" ? requestGrant(r) : undefined;
  if (isUndelivered(r.status)) requireDeliveryAuthority(r, now);
  return { ...receipt(r), ...(g && grantActive(g,now) && currentConsent(r,g,now) ? { grant_id: g.id } : {}) };
}

/** Caller holds the write transaction. Never rewrite a delivery receipt or return a void grant. */
export function closeUndeliveredRequest(r: RelayRequest, actor: string, status: "denied" | "cancelled", now: number) {
  if (run(`UPDATE v3_relay_requests SET status=?,payload_json=NULL,decided_at=?,decided_by=?
    WHERE id=? AND ws_id=? AND status IN (${status === "denied" ? "'pending_consent','accepted_awaiting_payload'" : undelivered}) AND expires_at>?`,
    status,now,actor,r.id,r.ws_id,now)!==1) throw wrongState();
  // A consumed grant backing a queued item is void too, without erasing its consumption timestamp.
  run("UPDATE v3_transfer_grants SET voided_at=? WHERE request_id=? AND voided_at IS NULL",now,r.id);
  return receipt({ ...r,status });
}

export async function cancelV3Request(a: App,id:string) {
  return tx(()=>{
    validateApp(a);
    const now = Date.now();
    const r = relayRequest(a.ws,id,now);
    if (r.oauth_grant_id!==a.grant || r.sender_id!==a.user) throw notFound();
    return closeUndeliveredRequest(r,a.user,"cancelled",now);
  });
}

export function eligibleRule(r: RelayRequest, now: number, id?: string) {
  return get<{id:string}>(`SELECT id FROM v3_standing_rules WHERE ws_id=? AND owner_id=? AND sender_id=? AND kind=?
    AND max_payload_bytes>=? AND revoked_at IS NULL AND created_at<=? AND expires_at>? ${id ? "AND id=?" : ""}
    ORDER BY created_at DESC,id LIMIT 1`,r.ws_id,r.recipient_id,r.sender_id,r.kind,r.payload_bytes,now,now,...(id ? [id] : []))?.id;
}
function currentConsent(r: RelayRequest, g: TransferGrant, now:number) {
  if (!appliesTo(g, r)) return false;
  if (g.rule_id !== null) return ruleBoundToRequest(r,g) && eligibleRule(r, now, g.rule_id) === g.rule_id;
  return consentSource(r, g) !== null;
}

/** Historical scope is checked independently of the rule's current revocation or expiry. */
function ruleBoundToRequest(r: RelayRequest, g: TransferGrant) {
  return r.sender_id !== r.recipient_id && !!get(`SELECT 1 FROM v3_standing_rules WHERE id=? AND ws_id=?
    AND owner_id=? AND sender_id=? AND kind=? AND max_payload_bytes>=? AND created_at<=? AND expires_at>?`,
    g.rule_id,r.ws_id,r.recipient_id,r.sender_id,r.kind,r.payload_bytes,g.issued_at,g.issued_at);
}

export async function transitionV3Request(p: DevicePrincipal,ws:string,id:string,action:"claim"|"acknowledge"|"handback",
  target?: { id:string; epoch:number }) {
  return tx(()=>{
    const now = Date.now();
    const r = relayRequest(ws,id,now);
    if (target && (target.id !== r.target_session_id || target.epoch !== r.target_epoch)) throw notFound();
    const s = boundTarget(r,now);
    if (p.deviceId !== s.device_id || p.user.id !== r.recipient_id || !p.grants.has(ws)) throw notFound();
    const expected={claim:"queued",acknowledge:"delivered",handback:"acknowledged"}[action];
    const next={claim:"delivered",acknowledge:"acknowledged",handback:"completed"}[action];
    if (r.status !== expected) throw wrongState();
    const grant = requestGrant(r);
    if (!grant || !appliesTo(grant,r) || grant.consumed_at === null || grant.consumed_at < grant.issued_at ||
        grant.consumed_at >= grant.expires_at || grant.voided_at !== null || consentSource(r,grant) === null ||
        (grant.rule_id !== null && !ruleBoundToRequest(r,grant))) throw notFound();
    if (action === "claim") {
      validateApp({ ws,user:r.sender_id,grant:r.oauth_grant_id,expires:r.expires_at });
      const body = get<{payload_json:string}>("SELECT payload_json FROM v3_relay_requests WHERE id=?",id);
      if (!currentConsent(r,grant,now) || body?.payload_json!==fixtures[r.kind]) throw notFound();
    }
    // Ack and handback are receipts only. Neither reads bytes or reauthorizes an already completed delivery.
    if (run("UPDATE v3_relay_requests SET status=? WHERE id=? AND ws_id=? AND status=? AND expires_at>?",next,id,ws,expected,now)!==1) throw wrongState();
    return {...receipt(r),status:next,...(action==="claim"?{fixture:r.kind==="message"?"hello":"docs_review"}: {})};
  });
}

/** Caller holds the consent transaction. Rule provenance cannot be changed after issuance. Never stores bytes. */
export function issueV3TransferGrant(r: RelayRequest, now: number, ruleId: string | null): string {
  requireDeliveryAuthority(r, now);
  if (r.author_authorized_at === null || r.author_authorized_at < r.created_at || r.author_authorized_at > now ||
      (ruleId !== null ? (r.sender_id === r.recipient_id || eligibleRule(r,now,ruleId) !== ruleId) :
        (consentSource(r) !== "explicit_accept" && r.sender_id !== r.recipient_id))) throw notFound();
  const existing = requestGrant(r);
  if (existing) {
    if (!grantActive(existing,now) || !currentConsent(r,existing,now) || existing.rule_id !== ruleId || r.status !== "accepted_awaiting_payload") throw grantVoid();
    return existing.id;
  }
  const id = ref("grant");
  run(`INSERT INTO v3_transfer_grants(id,request_id,payload_digest,policy_revision,rule_id,issued_at,expires_at)
    VALUES(?,?,?,?,?,?,?)`,id,r.id,r.payload_digest,r.policy_revision,ruleId,now,r.expires_at);
  if (run(`UPDATE v3_relay_requests SET status='accepted_awaiting_payload' WHERE id=? AND ws_id=?
    AND status='pending_consent' AND payload_json IS NULL AND expires_at>?`,r.id,r.ws_id,now)!==1) throw wrongState();
  return id;
}
export function issuedConsent(r: RelayRequest) {
  const g = requestGrant(r);
  return g ? { ruleId:g.rule_id, source:consentSource(r,g) } : undefined;
}

export async function redeemV3TransferGrant(p: DevicePrincipal, ws: string, grantId: string, requestId: string,
  submittedDigest: string, submittedBytes: number, submittedPayload: string) {
  const result = await tx(() => {
    needRelay();
    activeDevice(p, ws);
    const now = Date.now();
    const r = relayRequest(ws,requestId,now);
    if (r.sender_id !== p.user.id) throw notFound();
    if (r.status !== "accepted_awaiting_payload" || r.author_authorized_at === null) throw grantVoid();
    requireDeliveryAuthority(r, now);
    if (submittedPayload !== fixtures[r.kind] || submittedDigest !== r.payload_digest || digest(submittedPayload) !== r.payload_digest ||
        submittedBytes !== r.payload_bytes || Buffer.byteLength(submittedPayload) !== r.payload_bytes) {
      throw badRequest("Payload does not match authorized fixture digest and length");
    }
    const g = requestGrant(r);
    if (!g || g.id !== grantId || !grantActive(g,now) || !appliesTo(g,r)) throw grantVoid();
    if (!currentConsent(r,g,now)) {
      closeUndeliveredRequest(r,r.sender_id,"cancelled",now);
      return null; // Commit cancellation before reporting the refusal.
    }
    if (run(`UPDATE v3_transfer_grants SET consumed_at=? WHERE id=? AND request_id=?
      AND consumed_at IS NULL AND voided_at IS NULL AND expires_at>?`,now,g.id,r.id,now)!==1) throw grantVoid();
    if (run(`UPDATE v3_relay_requests SET status='queued',payload_json=? WHERE id=? AND ws_id=?
      AND status='accepted_awaiting_payload' AND payload_json IS NULL AND expires_at>?`,submittedPayload,r.id,ws,now)!==1) throw wrongState();
    return receipt({ ...r,status:"queued" });
  });
  if (result === null) throw grantVoid();
  return result;
}

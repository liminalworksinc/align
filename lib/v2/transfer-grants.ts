import { createHash, randomBytes } from "node:crypto";
import { all, get, run } from "./db";
import type { DevicePrincipal } from "./devices";
import { conflict, V2Error } from "./errors";
import { released, type TransferCapability } from "./transfer-release";

// Single-use transfer grants (LIM-2529, specs/align/transfer-authorization.md "The server issues one grant per
// transfer"). Every function here runs inside the caller's tx(). A policy change voids unused grants through the
// triggers of migration 44, in the change's own transaction, and never waits for one.

export const GRANT_MS = 60_000;
const GRANTS_PER_MINUTE = 60;
const KEEP_MS = 60 * 60_000;
export const GRANT_ID = /^[a-f0-9]{32}$/;
export const DIGEST = /^[a-f0-9]{64}$/;

export type GrantedCapability = Exclude<TransferCapability, "finding_delete">;
interface GrantRow {
  id: string;
  session_key: string | null;
  epoch_id: string | null;
  capability: GrantedCapability;
  digest: string | null;
  recipient: string;
  state: "issued" | "consumed" | "void";
  expires_ms: number;
  result_json: string | null;
}

/** RFC 8785 canonical JSON of a parsed body: keys in code unit order, numbers and strings as JSON.stringify prints. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const transferDigest = (body: unknown) => createHash("sha256").update(canonicalJson(body)).digest("hex");

export function issueGrant(ws: string, dev: DevicePrincipal, g: {
  capability: GrantedCapability; session: string | null; epoch: string | null; digest: string | null; recipient: string;
}) {
  const now = Date.now();
  run("DELETE FROM v2_transfer_grants WHERE expires_ms < ?", now - KEEP_MS);
  const recent = get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_transfer_grants WHERE device_id = ? AND ws_id = ? AND issued_ms > ?", dev.deviceId, ws, now - 60_000)!.n;
  if (recent >= GRANTS_PER_MINUTE) throw new V2Error(429, "rate_limited", "This device asked to share too often. Try again in a minute.");
  const id = randomBytes(16).toString("hex");
  run(`INSERT INTO v2_transfer_grants (id, ws_id, device_id, session_key, epoch_id, capability, digest, recipient, issued_ms, expires_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, ws, dev.deviceId, g.session, g.epoch, g.capability, g.digest, g.recipient, now, now + GRANT_MS);
  return { id, expires_ms: now + GRANT_MS };
}

const grantRow = (ws: string, dev: DevicePrincipal, id: string | null) =>
  id && GRANT_ID.test(id) ? get<GrantRow>(`SELECT id, session_key, epoch_id, capability, digest, recipient, state, expires_ms, result_json
    FROM v2_transfer_grants WHERE id = ? AND ws_id = ? AND device_id = ?`, id, ws, dev.deviceId) : undefined;

/** Use up a write's grant (the `Align-Grant` header) before writing. Throws 409 with the spec's reason, which rolls the
 *  write back. `replay` is the first answer when this exact write was already made under the grant. */
export function consumeGrant(ws: string, dev: DevicePrincipal, capability: GrantedCapability, session: string, id: string | null, body: unknown) {
  const grant = grantRow(ws, dev, id);
  if (!grant) throw conflict("grant_missing", "Align has no permission on record for this send. Nothing was stored.");
  if (grant.capability !== capability || grant.session_key !== session || grant.digest !== transferDigest(body)) {
    throw conflict("grant_mismatch", "The permission was given for different content. Nothing was stored.");
  }
  if (grant.state === "void") throw conflict("grant_void", "The sharing settings changed after permission was given. Nothing was stored.");
  if (grant.state === "consumed") {
    if (grant.result_json === null) throw conflict("grant_used", "This permission was already used.");
    return { replay: JSON.parse(grant.result_json) as unknown, epoch: grant.epoch_id };
  }
  if (grant.expires_ms <= Date.now()) throw conflict("grant_expired", "The permission expired before the content arrived. Nothing was stored.");
  if (run("UPDATE v2_transfer_grants SET state = 'consumed' WHERE id = ? AND state = 'issued'", grant.id) !== 1) throw conflict("grant_used", "This permission was already used.");
  return { epoch: grant.epoch_id };
}

/** Keep the answer a consumed grant gave, for an identical retry. It holds ids, counts and times only: for a finding,
 *  its id. The database deletes a finding's used grant with the finding, and when its session stops (migration 44). */
export function rememberResult(id: string, result: unknown) {
  run("UPDATE v2_transfer_grants SET result_json = ? WHERE id = ?", JSON.stringify(result), id);
}

/** A direct send to a model recipient: true once, when nothing changed since the grant was issued. */
export function redeemGrant(ws: string, dev: DevicePrincipal, capability: "model_check" | "suggestion", session: string | null, epoch: string | null, recipient: string,
  id: string | null): boolean {
  const grant = grantRow(ws, dev, id);
  if (!grant || grant.capability !== capability || grant.session_key !== session || grant.epoch_id !== epoch || grant.recipient !== recipient) return false;
  return run("UPDATE v2_transfer_grants SET state = 'consumed' WHERE id = ? AND state = 'issued' AND expires_ms > ?", grant.id, Date.now()) === 1;
}

/** Direct sends (model checks and suggestions) not yet redeemed: the ones a new block voids. A server that releases
 *  neither has none, and may be on a schema without the table. */
export const openDirectSends = (ws: string) =>
  !released("model_check") && !released("suggestion") ? [] : all<{ id: string; expires_ms: number }>("SELECT id, expires_ms FROM v2_transfer_grants WHERE ws_id = ? AND state = 'issued' AND capability IN ('model_check','suggestion') AND expires_ms > ?", ws, Date.now());

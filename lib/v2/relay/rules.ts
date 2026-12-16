import { all, get, run, tx } from "../db";
import type { DevicePrincipal } from "../devices";
import { badRequest, conflict, notFound } from "../errors";
import { canonicalJson, orderedActions, personRuleStatement, personSubject, type RelayAction, type RelayDirection } from "../v3-approval.mts";
import {
  acceptUnderRule, close, consumeSigned, covers, device, ensureAccount, HANDOFF_COLUMNS, isMember, labels, liveRule,
  member, needLiveRelay, needsPerson, nextSeq, OPEN, OUTSTANDING_PER_SENDER, ref, revokeRuleRow, RULES_PER_PERSON,
  ruleView, type Decider, type Handoff, type Rule,
} from "./shared";
import { notifyRelayChange } from "./wakeup";

/**
 * A standing rule for one person in one workspace: "I may send requests to them" or "they may send requests to me".
 * From a browser the caller has checked the session is recent. From a device the rule exists only if its owner signed
 * exactly the statement the server builds here, with the key registered for that device.
 */
export async function createPersonRule(
  by: Decider, ws: string, peer: string, direction: RelayDirection, wanted: readonly unknown[],
  draftBranch: boolean, itemSha256: string | null = null,
) {
  needLiveRelay();
  const actions = orderedActions(wanted);
  if (!actions) throw badRequest("Name each kind of request once: message, review or change.");
  if (direction === "send" && draftBranch) throw badRequest("Only a rule for requests you receive can allow a draft branch.");
  const owner = by.via === "browser" ? by.user : by.device.user.id;
  const out = await tx(() => {
    if (by.via === "device") device(by.device, ws); else member(ws, owner);
    if (owner === peer || !isMember(ws, peer)) throw notFound();
    const now = Date.now();
    const names = labels(ws, peer);
    let signed: ReturnType<typeof consumeSigned> | undefined;
    const signingDevice = by.via === "device" ? by.device.deviceId : null;
    if (by.via === "device") {
      if (by.signed === undefined) throw needsPerson();
      // The window that made this rule may have been about one request ("Always" for the person who sent it). The
      // computer says which, as a hash the server does not interpret: it only has to be the one that was signed.
      signed = consumeSigned(by.device, by.signed, [personRuleStatement({ ...names, direction, actions, draftBranch })],
        personSubject(ws, peer, direction), itemSha256, "always", `rule:${direction}`, now);
    }
    if (get<{ n: number }>("SELECT COUNT(*) AS n FROM v3_person_rules WHERE ws_id = ? AND owner_id = ? AND revoked_at IS NULL", ws, owner)!.n >= RULES_PER_PERSON) {
      throw conflict("relay_conflict", "You have too many always-allowed rules in this workspace. Remove one first.");
    }
    ensureAccount(ws, owner, now);
    const old = liveRule(ws, owner, peer, direction);
    // Replacing a rule ends only the requests the new one no longer covers (below).
    if (old) run("UPDATE v3_person_rules SET revoked_at = ?, revoked_by = ? WHERE id = ?", now, owner, old.id);
    const id = ref("prule");
    run(`INSERT INTO v3_person_rules(id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, device_id, key_id,
      statement_sha256, decision_payload, decision_signature, approval_assurance, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, ws, owner, peer, direction, canonicalJson(actions), +draftBranch, by.via, signingDevice,
      signed?.key.key_id ?? null, signed?.decision.statement_sha256 ?? null, signed?.payload ?? null, signed?.signature ?? null,
      signed?.approvalAssurance ?? null, now);
    const rule = liveRule(ws, owner, peer, direction)!;
    const [sender, recipient] = direction === "send" ? [owner, peer] : [peer, owner];
    const column = direction === "send" ? "sender_rule_id" : "recipient_rule_id";
    if (old) {
      for (const h of all<{ id: string; action: RelayAction; draft_branch: number }>(`SELECT id, action, draft_branch FROM v3_handoffs WHERE ws_id = ? AND sender_id = ?
        AND recipient_id = ? AND ${column} = ? AND state IN (${OPEN}) ORDER BY seq`, ws, sender, recipient, old.id)) {
        // A kept request keeps a draft branch only if the recipient's new rule still allows one. A send rule never
        // allows one, and the draft branch is not the sender's to take away.
        if (covers(rule, h.action)) {
          if (direction === "receive") {
            const nextDraft = +(!!h.draft_branch && draftBranch && h.action === "change");
            if (nextDraft !== h.draft_branch) {
              run("UPDATE v3_handoffs SET recipient_rule_id = ?, draft_branch = ?, seq = ? WHERE id = ?", id, nextDraft, nextSeq(), h.id);
            } else {
              run("UPDATE v3_handoffs SET recipient_rule_id = ? WHERE id = ?", id, h.id);
            }
          } else {
            run("UPDATE v3_handoffs SET sender_rule_id = ? WHERE id = ?", id, h.id);
          }
        } else close(h.id, direction === "send" ? "withdrawn" : "denied", owner, now);
      }
    }
    // "Always" for a person also answers what they already asked.
    const accepted: string[] = [];
    if (direction === "receive") {
      for (const h of all<Handoff>(`SELECT ${HANDOFF_COLUMNS} FROM v3_handoffs WHERE ws_id = ? AND sender_id = ? AND recipient_id = ?
        AND state = 'pending_consent' AND held = 0 AND expires_at > ? ORDER BY seq LIMIT ?`, ws, sender, recipient, now, OUTSTANDING_PER_SENDER)) {
        if (acceptUnderRule(h, now)) accepted.push(h.id);
      }
    }
    return { ...ruleView(rule), accepted };
  });
  notifyRelayChange({ workspaceId: ws, userIds: [owner, peer] });
  return out;
}

/** Either person can end their own rule at any time, from a browser or their device. */
export async function revokePersonRule(by: { user: string; device?: DevicePrincipal }, ws: string, id: string) {
  needLiveRelay();
  const res = await tx(() => {
    if (by.device) device(by.device, ws); else member(ws, by.user);
    const owned = get<{ peer_id: string }>("SELECT peer_id FROM v3_person_rules WHERE id = ? AND ws_id = ? AND owner_id = ? AND revoked_at IS NULL", id, ws, by.user);
    if (!owned || !revokeRuleRow(id, by.user, Date.now())) throw notFound();
    return { id, revoked: true, peerId: owned.peer_id };
  });
  notifyRelayChange({ workspaceId: ws, userIds: [by.user, res.peerId] });
  return { id: res.id, revoked: res.revoked };
}

export function listPersonRules(by: { user: string; device?: DevicePrincipal }, ws: string) {
  needLiveRelay();
  if (by.device) device(by.device, ws); else member(ws, by.user);
  return all<Rule>(`SELECT id, ws_id, owner_id, peer_id, direction, actions, draft_branch, source, approval_assurance, created_at FROM v3_person_rules
    WHERE ws_id = ? AND owner_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id LIMIT ?`, ws, by.user, RULES_PER_PERSON).map(ruleView);
}

// The live relay: one person's computer sends a request to another person's computer in a workspace both belong to.
//
// The server never decides for a person. A request is sent under the sender's approval and delivered under the
// recipient's, and each approval is either made in a browser signed in within the last 15 minutes or signed on the
// person's own computer by the approval key they registered from such a browser. A device token alone can propose,
// upload the exact bytes it was granted, claim, deny and withdraw. It can never accept, release, register a key or
// create a rule. What a person signs names what it is for: a standing rule, or the one request it answers. A
// one-time approval is good for that request and no other.
//
// Until both people agree the server holds metadata only: who, to whom, what kind, a digest, a size and a summary.
// The bytes arrive in one transaction that rechecks everything and consumes the delivery grant, wait at most 72
// hours, and are deleted the moment the recipient's computer takes them. Migration 38's triggers hold the same rules
// in the database, so a bug here cannot deliver twice or skip a step.

export { MAX_PAYLOAD_BYTES, MAX_SUMMARY_CHARS, MAX_UPLOAD_BODY_BYTES, needLiveRelay, type Decider, type HandoffState } from "./relay/shared";
export { confirmApprovalKey, lookupApprovalKeyRequest, normalizeKeyCode, requestApprovalKey, setRelayAccount } from "./relay/accounts";
export { createPersonRule, listPersonRules, revokePersonRule } from "./relay/rules";
export {
  changedHandoffs, claimHandoff, decideHandoff, deviceWorkspaces, expireMine, newCorrelationId, proposeHandoff,
  relayDirectory, relayInbox, uploadHandoff, type Proposal,
} from "./relay/handoffs";
export { cleanupLiveRelayOnDeviceRevoke } from "./relay/revoke";
export { acquireRelayPollSlot, notifyRelayChange, waitForRelayWakeup } from "./relay/wakeup";

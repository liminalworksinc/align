// Requests between people: facade over relay/wire, relay/rules, relay/handoffs, and relay/poller.
//
// Guarantees:
//   - A request is drafted and redacted on this computer before anything about it reaches the server.
//   - A rule comes only from a decision signed in the approval window.
//   - Bytes leave under a single-use grant for exactly those bytes, and every transfer is recorded.
//   - While Align is paused nothing is proposed, uploaded, claimed or asked.
export {
  ASK_AGAIN_MS, INLINE_BODY_BYTES, REQUEST_LIFETIME_MS, openRelay,
  type ApprovalKeyState, type InState, type InboxEntry, type OutState, type OutboxEntry, type PersonRuleView,
  type PollReport, type Poller, type Relay, type RelayHooks, type RelayOptions, type RelayStatus, type RequestBody,
  type SendRequest, type SendResult, type SessionRef, type WaitingNotice,
} from "./relay/wire.ts";
export { ensureApprovalKey, personRules, revokePerson, setDraftBranch, turnOff, turnOn } from "./relay/rules.ts";
export {
  approve, decline, draftsSince, inbox, noteOnRequest, outbox, pendingForSession, readRequest, receivedText,
  relayStatus, send, waitingNotices, withdraw,
} from "./relay/handoffs.ts";
export { pollOnce, startPoller, syncPause } from "./relay/poller.ts";

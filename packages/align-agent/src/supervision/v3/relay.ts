// Requests between people: facade over relay/wire, relay/rules, relay/handoffs, relay/off, and relay/poller.
//
// Guarantees:
//   - A request is drafted and redacted on this computer before anything about it reaches the server.
//   - A rule comes only from a decision signed in the approval window.
//   - Bytes leave under a single-use grant for exactly those bytes, and every transfer is recorded.
//   - While Align is paused nothing is proposed, uploaded, claimed or asked.
export {
  ASK_AGAIN_MS, INLINE_BODY_BYTES, REQUEST_LIFETIME_MS, inboxPage, openRelay, personArg, shellWord,
  type ApprovalKeyState, type InState, type InboxEntry, type OutState, type OutboxEntry, type PersonRuleView,
  type PollReport, type Poller, type Relay, type RelayHooks, type RelayOptions, type RelayStatus, type RequestBody,
  type Named, type SendRequest, type SendResult, type SessionRef, type WaitingNotice,
} from "./relay/wire.ts";
export {
  directory, draftRepo, endRulesEverywhere, endServerRules, ensureApprovalKey, forgetPersonHere, personRules, resolvePerson, revokePerson, serverRules,
  setDraftBranch, setDraftRepo, settleDenials, settleRules, turnOn,
} from "./relay/rules.ts";
export { turnOff, type OffReport } from "./relay/off.ts";
export {
  MAX_DRAFTS_PER_DAY, approve, decline, draftAgain, inbox, leaveUndrafted, noteOnRequest, outbox, pendingForSession, readRequest, receivedText,
  relayStatus, requestHere, send, waitingNotices, withdraw,
} from "./relay/handoffs.ts";
export { pollOnce, startPoller, syncPause } from "./relay/poller.ts";

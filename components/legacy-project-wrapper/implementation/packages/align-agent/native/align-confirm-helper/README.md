# Align confirmation helper — offline rehearsal only

This directory reserves the native helper's design boundary; it contains no native
executable, entitlements, launch configuration, prompt, approval IPC, or trust root.
The harness/CLI/MCP, service installers and approval routes do not call this work.
Existing browser consent under LIM-2529 is unchanged. Nothing here can establish a
person's identity, activate a policy, authorize execution, or permit disclosure.

## Display and decision statement

[`fixture-statement.ts`](../../src/supervision/confirm/fixture-statement.ts) accepts
only a `fixture_only` challenge using bounded synthetic single-line identifiers,
integer times and limits, and fixed phrases. It derives **From**, **To**, **Scope**,
**Limits**, **Destination and retention**, and **What happens next** from the same
parameters it binds. The expected display must match every derived field exactly;
there is no independently editable prompt message. Output is inert plain text; no
selection bytes are read or rendered. A snapshot ID, hash and length represent a
*fixed fixture*, not evidence of a trustworthy preview or redaction.

- **Local review** models a bounded read-only/no-tools decision. A proposed provider,
  account, endpoint ID and retention revision are shown when supplied, explicitly
  not approved by this decision. No destination implies local review only.
- **Egress** is a different decision bound to an input class and lease, with a
  named fixture destination and retention revision. Independent exact-byte grants
  would still be required for every outbound turn. Cloud return is separate.
- **Held receipt** models fresh item-specific reconfirmation without changing the
  original deadline. It does not by itself deliver, release, or authorize execution
  of the item, and is not an OS consent path for another owner.

The versioned statement digest uses SHA-256 over the UTF-8 domain tag
`align-confirm-fixture/v1` followed by NUL and recursively key-sorted JSON of the
validated challenge plus the exact rendered text (LF separators, no final LF).
It binds the full typed scope, policy digest/revision, consent sequence, person,
device, audience, nonce, issue time and expiry, including structured fields not
spelled out in the plain-text prompt. It is not a wire or cross-language standard.
The digest identifies bytes; it is not proof of a decision.

Only the test tree can generate and verify fixture attestations. A per-test,
in-memory authority uses a disposable random key, and an independently supplied
expected challenge, current person/device/workspace, policy, consent sequence,
verifier audience and clock. A matching fresh attestation can close the challenge
once in that authority instance; an approval produces only a fixture observation,
and cancellation produces no observation. Invalid checks do not spend the valid
fixture. The expiry is exclusive. These tests make no claims about multi-process
serialization, persistence, revocation ordering, OS-backed keys or production
cryptography.

Run the isolated rehearsal from the agent package with Node 26:

```sh
node --test test/supervision/confirm-fixture.test.ts
```

## What still needs authentic evidence

| Gate | Evidence still required before an OS route can be considered |
| --- | --- |
| Authentic invocation | A documented, supported OS entry path independently binds the trusted UI and authentic helper to the person and device. Verify that agent-controlled entry points can submit only inert proposals and cannot approve or change an active decision. A chat response, MCP call, notification action, terminal confirmation, or ordinary signature is not sufficient. |
| Presence and protected decision | On each supported OS/hardware configuration, establish the properties and availability of the signing and human-interaction mechanisms, including cancellation, lock/session changes and unsupported environments. Touch ID alone is a possible presence signal, not informed or statement-bound consent. No automatic approval fallback. |
| Preview and decision integrity | Prove origin and ownership, then verify byte-stable local redaction and visible preview of the exact approved contents; bind the session, person/device, policy, freshness and scope to those bytes and the actual attempt. Prove independent current-context recheck and atomic replay resistance at the authority boundary, including across races and restart. |
| User-facing and privacy evidence | Independently review on supported surfaces that people can identify **From**, **To**, **Scope**, limits, disclosure/account/retention and next action, and can cancel without side effects. Verify keyboard and assistive-technology access, focus return, lock-screen privacy, unsupported/cancelled/unknown states and no private text leaking to agent or notification surfaces. A successful click or a passing string test does not show comprehension. |

If any of these checks is unavailable, the route stays unavailable; it does not
fall back to an agent or terminal decision. Review and ratification of the pinned
contract, real build authorization, and separate activation remain open.

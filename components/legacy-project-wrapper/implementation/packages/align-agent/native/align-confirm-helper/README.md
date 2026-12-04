# Align confirmation helper — offline rehearsal only

This standalone Swift executable is a **synthetic, offline candidate**, not the trusted
macOS route described in the [LIM-2529 amendment](../../../../../../../specs/align/transfer-authorization.md#december-4-2026-amendment-bounded-same-owner-v3).
It has no signer, provisioning, LocalAuthentication, approval IPC, trust root, or runtime
registration. The harness/CLI/MCP, service installers and approval routes do not call this
work. Existing browser consent is unchanged. `--preview` opens a non-authorizing window
with one default action, Cancel. Closing it never produces a receipt or grants authority.
Do not run the window as part of unattended tests or feed these commands private data.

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
spelled out in the plain-text prompt. The Swift and TypeScript fixture implementations
also hash the exact rendered text with `align-confirm-os-preview-fixture/v1` followed
by NUL. Neither digest is evidence of a human decision or of displayed source bytes.

## Local build and verification

Run from the agent package on macOS with Swift and Node 26:

```sh
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
swift build --package-path native/align-confirm-helper --scratch-path "$scratch"
ALIGN_CONFIRM_HELPER_BINARY="$scratch/debug/align-confirm-helper" \
  node --test test/supervision/confirm-os-helper.test.ts test/supervision/confirm-fixture.test.ts
npm run typecheck
```

| Switch | Input and output |
| --- | --- |
| `--self-check` | No input; checks fixed public Ed25519 and SHA-256 vectors and reports no authority. |
| `--format-challenge` | One `ConfirmChallenge` on stdin; returns the exact rendered text and both digests. |
| `--verify-receipt` | One `{challenge, publicKeyHex, receipt}` object on stdin; returns signature/statement match only and no authority. The supplied raw 32-byte Ed25519 public key is not an identity. This checks a decision's time against the challenge window, not the current clock, and does not consume anything. |
| `--preview` | Same fixture as `--format-challenge`; displays the rendered, read-only fields. The accessible Cancel button is the default and only action. Returns closure and no authority, never a receipt. |

Inputs are local fixture-only, canonical sorted-key UTF-8 JSON with no whitespace
outside strings or terminal newline, at most 16 KiB, with stdin closed within three
seconds. Challenge lifetime is at most two minutes with exclusive expiry. The CLI
uses no secret or persistent state. This is a private conformance protocol, not an
approved runtime or network wire format.

[`os-helper.ts`](../../src/supervision/confirm/os-helper.ts) adds a separate,
TypeScript-only fixture recheck of the independently expected Ed25519 public key,
actor, device, workspace and audience; current scope, scope owner, policy and consent;
exact statement and preview; clock; and single use of both nonce and challenge ID.
It accepts only a local review lease, separate egress decision or one held-item
reconfirmation. An approval returns a fixture observation, not authority; a cancel
closes the fixture and grants nothing. Invalid checks do not spend the nonce. Each
fixture verifier holds at most 1,024 consumed challenge IDs/nonces and then fails
closed; it has no cross-process/restart state or atomic production revocation evidence.
Only the focused test creates disposable keypairs and new receipts. The receipt
signature covers the NUL-separated domain `align-confirm-os-receipt-fixture/v1`, mode,
challenge ID, nonce, statement digest, preview digest, decision and integer decision
time, in that order, with no terminal NUL. The native helper never signs.

## What still needs authentic evidence

| Gate | Evidence still required before an OS route can be considered |
| --- | --- |
| Authentic invocation | A documented, supported OS entry path independently binds the trusted UI and authentic helper to the person and device. Verify that agent-controlled entry points can submit only inert proposals and cannot approve or change an active decision. A chat response, MCP call, notification action, terminal confirmation, or ordinary signature is not sufficient. |
| Presence and protected decision | On each supported OS/hardware configuration, establish the properties and availability of the signing and human-interaction mechanisms, including cancellation, lock/session changes and unsupported environments. Touch ID alone is a possible presence signal, not informed or statement-bound consent. No automatic approval fallback. |
| Preview and decision integrity | Prove origin and ownership, then verify byte-stable local redaction and visible preview of the exact approved contents; bind the session, person/device, policy, freshness and scope to those bytes and the actual attempt. Prove independent current-context recheck and atomic replay resistance at the authority boundary, including across races and restart. |
| User-facing and privacy evidence | Independently review on supported surfaces that people can identify **From**, **To**, **Scope**, limits, disclosure/account/retention and next action, and can cancel without side effects. Verify keyboard and assistive-technology access, focus return, lock-screen privacy, unsupported/cancelled/unknown states and no private text leaking to agent or notification surfaces. A successful click or a passing string test does not show comprehension. |

If any of these checks is unavailable, the route stays unavailable; it does not
fall back to an agent or terminal decision. The pinned choices were ratified for
local build and verification only. Independent review of the candidate, any live
trust design, and separate activation remain open.

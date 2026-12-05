# Align confirmation helper

This Swift executable has two separate sets of modes.

- **Approval modes** (`--enroll`, `--public-key`, `--decide`, `--self-test`) are the macOS
  approval helper for the live v3 path. They are described first, under
  [Approval modes](#approval-modes).
- **Rehearsal modes** (`--self-check`, `--format-challenge`, `--verify-receipt`, `--preview`)
  are the earlier synthetic, offline rehearsal. They are unchanged. Everything from
  [Rehearsal modes](#rehearsal-modes-offline-synthetic) down describes only them.

## Approval modes

The helper shows one window with the exact text a person is asked to approve. If they
approve, it signs their decision with a key that lives in this Mac's Secure Enclave and
needs the person present (Touch ID, or the login password) for every signature. The daemon
side is in `src/supervision/v3/helper.ts` (spawning and signature checks) and
`src/supervision/v3/rules.ts` (challenges, replay protection, stored rules).

Status: the pure logic is covered by `--self-test`, and `test/supervision/v3-helper-binary.test.ts`
runs the built helper through every refusal that happens before a window opens. The
window, the system prompt and Secure Enclave signing have not yet been checked with a
person at the keyboard. Use the [manual check](#manual-check) below before relying on
them.

Every approval mode prints exactly one line of JSON on stdout. Diagnostics go to stderr
and never contain the statement or the exact content. Exit status: 0 for a result, 1 for a
refusal, 2 for a bad argument or a bad challenge, 3 when the Mac cannot sign.

A result line printed after a window was shown also says when: `shown_at` is the time the
window was ordered to the front, and `active_at` is the time the helper became the active
application. Both are epoch milliseconds. `active_at` is left out when the helper never
became active, and both are left out when no window was shown. They are not signed and
grant nothing. The daemon keeps the time from the request to `shown_at` for the last
window, and `align v3 status` prints it.

| Mode | What it does | Output |
| --- | --- | --- |
| `--enroll --challenge <file> --key <path> [--force]` | Checks the challenge, which must be of kind `enroll` and offer the one choice. Creates a Secure Enclave P-256 signing key, shows the window, and has the new key sign the decision once the person approves and confirms the system prompt. The key reference is written to `<path>` only after that. Refuses when `<path>` exists unless `--force` is given. Without a challenge it can show, it makes no key. | `{"status":"enrolled","device_id":"...","public_key_x963":"<base64>","payload":"<canonical JSON>","signature":"<base64 DER>","helper_version":"..."}`, `{"status":"cancelled"}` or `{"status":"timeout"}` with exit 0. `{"status":"invalid","reason":"..."}` with exit 2 for a challenge that is refused. `{"status":"error","reason":"key_exists"}` with exit 1 when the file exists. `{"status":"unavailable","reason":"no_secure_enclave"}` with exit 3 on a Mac without a Secure Enclave. |
| `--public-key --key <path>` | Prints the public half of the stored key. It is not expected to prompt. | `{"status":"ok","device_id":"...","public_key_x963":"<base64>"}`. `{"status":"unavailable","reason":"no_key"}` or `"key_unusable"` with exit 3. |
| `--decide --challenge <file> --key <path>` | Checks the challenge, shows the window, and signs the decision if the person approves and confirms the system prompt. It refuses a challenge of kind `enroll`, so a key already in use never signs an enrollment. | `{"status":"decided","payload":"<canonical JSON>","signature":"<base64 DER>"}`, `{"status":"cancelled"}` or `{"status":"timeout"}` with exit 0. `{"status":"invalid","reason":"..."}` with exit 2 for a challenge that is refused. `{"status":"unavailable","reason":"..."}` with exit 3 when there is no usable key or signing fails. |
| `--self-test --vectors <file>` | Runs the checks of the pure logic. No window, no key file, no Secure Enclave. | One line per check, then `self-test: N passed, 0 failed`. Exit 1 if any check fails. |

### The key file

`--enroll` writes the key's `dataRepresentation` to the given path with mode 0600 and
creates the parent directory with mode 0700. The file is an opaque reference that only
this Mac's Secure Enclave can use. It is not the private key, and nothing is stored in
the Keychain. Deleting the file discards the key. The helper refuses a key file that is
not a regular file owned by the current user, or that other users can read.

The device id is the first 32 hex characters of SHA-256 over the 65-byte uncompressed
public key. `--enroll --force` replaces the key, which makes every earlier decision
unverifiable. The daemon revokes all stored rules when that happens.

### The challenge and the decision

The challenge file has the shape of the TypeScript `Challenge` type: `v` (1), `id`,
`nonce`, `kind` (`enroll`, `repo_rule`, `person_rule`, `raise_limit`, `scope`, `resume`),
`issuedAt` and `expiresAt` in epoch milliseconds, `policyRev`, `statement`,
`statementSha256`, optional `detail`, and `choices` (a non-empty subset of `always` and
`once`). The helper refuses the challenge when a field is missing, mistyped or unknown,
when the SHA-256 of the UTF-8 statement is not `statementSha256`, when the challenge has
expired, when the file is larger than 2 MB, or when the statement contains characters that
could make the text on screen differ from the signed text (control characters other than
a line feed, and direction overrides).

The signed payload is canonical JSON (keys sorted by UTF-16 code unit, no whitespace) of
`{ v, kind, challenge_id, nonce, statement_sha256, decision, device_id, policy_rev,
decided_at, helper_version }`. The signature is ECDSA P-256 over SHA-256 of the payload's
UTF-8 bytes, DER encoded, then base64. `vectors.json` holds canonical JSON test vectors
that the Swift self-test and `test/supervision/v3-canonical.test.ts` both check.

The helper signs the challenge id as it was given and does not work it out. The daemon
derives the id from the nonce and from what the decision is for, and checks that when the
decision comes back (`src/supervision/v3/statement.ts` and `rules.ts`). A signed decision
therefore covers the repository, destination, person, amount or single request the window
was about, and not only the words shown.

### The window

One window, in front of other windows. From top to bottom: a title that depends on the
kind; the statement as selectable plain text that is never treated as markup or links; a
"View exact content" button when the challenge has `detail`, which reveals it in a
monospaced read-only view; the buttons; and one line saying that the system will ask for a
password or Touch ID. The buttons are, from the right: the standing choice when offered
("Always for this repo", "Always", "Raise limit", "Allow", "Use this Mac" or "Resume", by
kind), then "Allow once" when offered, then "Cancel". Return presses the right-most button. Escape and closing the
window cancel. If the challenge expires while the window is open, the window closes and
the result is `timeout`.

### Build and self-test

Run from the agent package on macOS with Swift. No Xcode is needed.

```sh
npm run build:confirm-helper
npm run test:confirm-helper
node --test test/supervision/v3-canonical.test.ts test/supervision/v3-helper.test.ts test/supervision/v3-rules.test.ts
```

The TypeScript tests use a software test double and a fake helper script. They never open
a window, raise a prompt or touch a real key.

### Manual check

This needs a person at the keyboard, because it opens the window and raises the system
prompt. It uses a throwaway key in a temp directory and sends nothing anywhere. Run it
from the agent package.

```sh
npm run build:confirm-helper
helper=native/align-confirm-helper/.build/release/align-confirm-helper
work="$(mktemp -d)"

# A sample challenge that expires in two minutes: kind, statement, choices.
challenge() {
  node -e '
const { createHash } = require("node:crypto");
const [kind, statement, choices] = process.argv.slice(1);
const now = Date.now();
process.stdout.write(JSON.stringify({ v: 1, id: "ch_" + "0".repeat(32), nonce: "1".repeat(32), kind,
  issuedAt: now, expiresAt: now + 120000, policyRev: 1, statement,
  statementSha256: createHash("sha256").update(statement).digest("hex"),
  ...(kind === "enroll" ? {} : { detail: "Sample exact content.\nThis check sends nothing anywhere." }),
  choices: choices.split(",") }));' "$@"
}

# 1. Create a throwaway key. The enrollment window opens. Approve it and confirm the system prompt.
challenge enroll "Create the approval key for Align on this Mac." always > "$work/enroll.json"
"$helper" --enroll --challenge "$work/enroll.json" --key "$work/key.blob" | tee "$work/enrolled.json"
"$helper" --public-key --key "$work/key.blob" | tee "$work/public.json"

# 2. Write a sample challenge for a repository rule.
challenge repo_rule "Repository: example (/tmp/example)
Codex may review and edit this repository." always,once > "$work/challenge.json"

# 3. Decide. The window opens. Approve it and confirm the system prompt.
"$helper" --decide --challenge "$work/challenge.json" --key "$work/key.blob" | tee "$work/decision.json"

# 4. Check the signature the way the daemon does. This prints the decision payload.
node -e '
import("./src/supervision/v3/helper.ts").then(({ verifyDecision }) => {
  const fs = require("node:fs");
  const read = name => JSON.parse(fs.readFileSync(process.argv[1] + "/" + name, "utf8"));
  console.log(verifyDecision(read("public.json").public_key_x963, read("decision.json")) ?? "The signature did NOT verify.");
});' "$work"

rm -rf "$work"
```

Things to look at while doing it:

- The window comes to the front, with the title "Allow Codex in this repository?".
- The statement can be selected and copied, and nothing in it is clickable.
- "View exact content" shows and hides the sample content, and the window resizes.
- From the right, the buttons read "Always for this repo", "Allow once", "Cancel".
- After an approve button, the system asks for Touch ID or the login password, and the
  prompt is not hidden behind the Align window. Note the wording of the prompt.
- Step 3 prints one `decided` line, and step 4 prints the payload with the choice made.
- Step 1 opens a window titled "Use this Mac to approve Align requests?", with the
  buttons "Use this Mac" and "Cancel", and prints one `enrolled` line.
- Each of those lines has `shown_at`, and `active_at` when the window became the active
  application. Compare `shown_at` with the time the command was started to see how long
  the window took to come up.

Repeat steps 2 and 3 for the other paths. Each needs a fresh challenge file.

- Press Escape or close the window: the output is `{"status":"cancelled"}`.
- Approve, then cancel the system prompt: the output is `{"status":"cancelled"}`. If it is
  `unavailable` with `signing_failed` instead, note the error codes printed on stderr.
- Leave the window open for two minutes: it closes and the output is `{"status":"timeout"}`.
- Run step 3 again with a challenge file that has already expired: the output is
  `{"status":"invalid","reason":"expired"}` and no window opens.

## Rehearsal modes (offline, synthetic)

The four rehearsal modes are a **synthetic, offline candidate**, not the trusted
macOS route described in the [LIM-2529 amendment](../../../../../../../specs/align/transfer-authorization.md#december-4-2026-amendment-bounded-same-owner-v3).
They have no signer, provisioning, LocalAuthentication, approval IPC, trust root, or runtime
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
seconds. Challenge lifetime is at most two minutes with exclusive expiry. These four
modes use no secret or persistent state. This is a private conformance protocol, not an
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
time, in that order, with no terminal NUL. The rehearsal modes of the native helper never
sign.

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

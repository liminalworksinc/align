# macOS confirmation UX rehearsal

**REHEARSAL ONLY — DOES NOT AUTHORIZE TRANSFERS**

This is a standalone, dependency-free Swift package. Its model accepts only named,
fixed synthetic examples. It is informed by the [confirmation helper design](../align-confirm-helper/README.md),
not wired to it. It does not establish a wire format or reproduce the helper's
statement binding. No app, executable, installer, service, or production route
uses this package.

## Rehearsal contract

The plain-text formatter and macOS SwiftUI view share the same display model.
They show **From**, **To**, **Scope**, **Limits**, **Destination & retention**,
and **What happens next**, in that order. The examples distinguish:

- Local review only, without a provider destination.
- Local review with a separate proposed destination that review does not approve.
- Separate egress rehearsal with a named synthetic provider, endpoint, account,
  and retention terms. Real sends and cloud returns require separate authority.
- Held-receipt reconfirmation that preserves the original deadline and does not
  release or deliver the held item.

The model assigns the default action to **Cancel**, not the secondary
**Acknowledge rehearsal** action. The SwiftUI view binds Return to the model's
default and maps the exit command to Cancel. Either action only replaces the
buttons with an in-memory rehearsal outcome; neither emits an approval, grant,
or receipt. Field names and values remain plain text, with paired accessibility
labels and values in the SwiftUI view. The warning remains visible alongside the
outcome. No caller-supplied wording or real content is accepted.

## Headless verification

From this directory, on macOS with a Swift toolchain that includes XCTest:

```sh
swift build
swift test
```

On macOS 26.6.2 arm64 with Apple Swift 6.3.3 (Command Line Tools), `swift build`
passed. Both standard `swift test` runs stopped at test compilation with
`no such module 'XCTest'`. Seven tests were authored; none ran. Run the same
commands on a macOS toolchain that supplies XCTest to close this gap.

The tests cover the fixed presentation, its accessibility text, and its
non-authorizing action model. They do not launch a window or establish actual
rendering, keyboard/focus behavior, VoiceOver announcements, or comprehension.
No screenshot, accessibility inspection, or human-presence check is expected
from this headless run. The package never invokes LocalAuthentication, changes
permissions, writes to Keychain or Secure Enclave, creates an attestation,
reads user profiles or payloads, or makes a network/provider call.

# Align confirmation helper

This Swift executable is the macOS approval helper for the live v3 path (`--enroll`,
`--public-key`, `--decide`, `--self-test`).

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
`nonce`, `kind` (`enroll`, `repo_rule`, `person_rule`, `raise_limit`, `scope`, `resume`,
`relax`), `issuedAt` and `expiresAt` in epoch milliseconds, `policyRev`, `statement`,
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
kind (for `relax`, the kind Mission Control uses for every command that loosens a lock,
"Loosen an Align safety setting?"); the statement as selectable plain text that is never
treated as markup or links; a "View exact content" button when the challenge has
`detail`, which reveals it in a monospaced read-only view; the buttons; and one line
saying that the system will ask for a password or Touch ID. The buttons are, from the
right: the standing choice when offered ("Always for this repo", "Always", "Raise limit",
"Allow", "Use this Mac" or "Resume", by kind), then "Allow once" when offered, then
"Cancel". No approval button is bound to Return; Cancel has initial focus, and Escape or
closing the window cancels. If the challenge expires while the window is open, the window
closes and the result is `timeout`.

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

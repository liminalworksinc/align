# Antigravity gate installation rehearsal

**Staged only.** No real registry or approval settings are written; nothing here
activates the native shim in Antigravity. No live provider call was made.

## Rehearse locally

Build and test the shim and agent, then run the focused rehearsal suite:

```sh
npm run test:gate-shim
ALIGN_GATE_SHIM_REQUIRED=1 node --test --test-concurrency=1 test/supervision/gate-live-install.test.ts
```

From the agent package, `npm run --silent gate:rehearse -- new` prints the path
of a disposable owner-only directory. `preview <dir>` shows the proposed
registry, and `status <dir>` is read-only. `install <dir>` adds one disabled
entry to `gate-hooks.rehearsal.fixture.json`, **not** `hooks.json`. To rehearse
merging with existing entries, seed that fixture registry with an owner-owned
`0400` JSON object keyed by hook name. Install preserves the existing bytes
around the insertion and saves the exact original to a private timestamped
backup before changing the fixture registry. An unchanged repeated install is
idempotent. `uninstall <dir>` restores the original bytes or the original
absence. It refuses to overwrite external edits and retains backups. A
recognized interrupted transaction can be cleared by uninstall; conflicting
files require manual inspection. The rehearsal assumes cooperating same-UID
processes; an interrupted lock holder may leave a lock and require discarding
the disposable directory. Neither mode bits nor receipt digests authenticate
same-UID processes.

The existing fixture snapshot writer publishes one bounded, short-lived
snapshot atomically without replacement. Its envelope matches session, call,
tool, epoch and workstream; the test launcher provides its independent expected
values via the existing fixture-only environment. `npm run --silent gate:fixture
 -- sweep <dir>` removes an expired, recognized policy snapshot for exactly that
directory and refuses malformed or non-private files. There is no auto-sweep,
replay ledger, live writer or authenticated launcher.

## What is and isn't established

- [Antigravity's public Hooks reference](https://antigravity.google/docs/hooks)
  documents workspace/global/plugin hook locations, matching the active tool
  name verbatim, and the `PreToolUse` stdin JSON containing `conversationId`,
  `toolCall.id`, `toolCall.name`, `toolCall.args`, and `stepIdx`. It documents
  JSON stdout with a required `decision`; `deny` is a hard block. It does not
  document a trusted Align policy issuer, authenticated invocation binding, or
  how the host handles empty stdout. The bundled hooks reference agrees on the
  JSON contract and required decision. Shell env and stdin used by a direct
  fixture launcher do not establish either missing authority property.
- The public reference lists `invoke_subagent` among supported tool-name
  matchers. That is documentation, not evidence that a particular Antigravity
  surface/version or every native delegation path crosses a blockable hook.
  The test's `delegate_fixture` is synthetic; no native spawn was exercised.
- A read-only registry inspection found an existing named `hooks` entry with a
  wildcard `PreToolUse`. It was not modified. No merge ordering, active-hook
  behavior, or live enforcement is inferred from static inspection.
- The direct Go process emits zero bytes on stdout for no opinion, observe,
  stale/mismatched scope and faults; it emits exactly `decision: deny` and a
  static `reason` for a matching enforced synthetic case. This says nothing
  about host interpretation of empty stdout or host enforcement.

Do not install a live hook until a sanctioned trusted issuer and authenticated
per-invocation binding are established, the target host's empty-output and
coexistence behavior are verified, and the backup/rollback plan is approved.

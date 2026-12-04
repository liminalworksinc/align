# Native Antigravity gate fixture

This is an opt-in local **fixture**, not a live gate installation or a sandbox.
It handles Antigravity's documented camelCase `PreToolUse` JSON contract and can
emit only a static `deny` for the first applicable enforcing check. Ordinary
calls, observe-only findings and faults write nothing to stdout. Faults may
write a fixed health code to stderr; no output is a no-op, **not** a grant.
Evaluation covers only tool calls observed through that contract with the exact
bound session, call, tool and workstream. Synthetic `delegate_fixture` cases
exercise routing by exact tool name, not real native subagent spawning. It is
unknown whether native subagent creation crosses a blockable hook in any live
Antigravity surface. No spawn coverage, live activation, enforcement, exemption,
or bypass is claimed. Shell classification is not execution or OS containment;
budget evaluation is not a reservation, spend cap, or total-spend estimate.

## Local commands

From the agent package: `npm run test:gate-shim` builds the optional native shim,
then performs a regular TypeScript rebuild and requires the native parity and
fixture tests. The binary stays under `native/align-gate-shim/bin`, not `dist`.
`npm run test:gate-shim:perf` measures 1,000 separate native process starts with
four gates configured (90% no opinion, 10% deny); goals are p95 <35 ms and
p99 <50 ms, not end-to-end harness timing. The doctor checks a bounded native
executable's format and architecture, not launchability, signature, or trust.

After both builds, run `npm run --silent gate:fixture -- new` to obtain the
canonical disposable directory. `preview <dir>` shows the exact target and
contents without writing. `install <dir>` creates only a new, disabled
`gate-hooks.fixture.json`, which is not a harness discovery filename.
`uninstall <dir>` only removes that exact staged registration, not other files.
Discard the disposable directory when finished. None of these commands accepts a
workspace, customization root, home profile, or arbitrary output path.

A synthetic fixture writer supplies `publishFixtureGateSnapshot` with a binding
and a TTL (1–60,000 ms); publication creates a private `0400` file atomically,
without replacement, in an owner-only `0700` directory. A test launcher supplies
that directory and independent expected session/call/workstream/epoch via
`ALIGN_GATE_FIXTURE_DIR` and `ALIGN_GATE_EXPECTED_{SESSION,CALL,WORKSTREAM,EPOCH}`.
The reader checks those values, the event identity, the snapshot tool, and local
wall-clock expiration before evaluation. Budget evidence age uses the native
clock; the budget epoch within evidence is separate from the fixture session
epoch. Malformed matched budget policy is a fault; valid scope with missing or
stale evidence instead yields `budget_unavailable`.

There is no live caller or trusted production snapshot issuer in this fixture.
The directory and launch environment are trusted same-UID test inputs; mode bits
and verified descriptors do not enforce immutability against the owner or
constitute authorization. Repeated calls with the same synthetic binding are
possible before expiry (used for benchmarking); this is not a replay ledger.
Production activation and live hook/subagent coverage remain open. See the
[disposable installation rehearsal](REHEARSAL.md) for staging, rollback, and
the documented host-contract gaps.

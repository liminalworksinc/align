# Offline review broker rehearsal

No runtime imports or registers this fixture. It has no network, subprocess, provider SDK,
configuration/profile reads, tool dispatch or cloud return. The fake provider takes only the verified
canonical UTF-8 buffer and returns a fixed inert result, a simulated unexpected tool request, or an
uncertain dispatch. Refusal never selects an alternate route.

1. A fixture-owned composition activates the existing signed policy and lease under its current
   observations, then calls `preview(source, budget)`. This produces authority-facing metadata, not
   an approval, payload or receipt. A harness adapter must not issue grants or expose this as a log.
2. A separate test-owned Ed25519 issuer signs the exact post-redaction digest and length, pinned
   symbolic provider/endpoint/account/terms, lease scope, policy/consent, round, executor audience,
   validity window and budget. `execute` rechecks at admission, consumes grant and decision IDs then
   dispatches once. A possibly sent request is charged and invalidates the lease; do not retry it.
3. `awaiting_return` confirms simulated send without returning content. A different test-owned key
   must approve local result use for the observed dispatch and exact output. `useResult` rechecks the
   live lease and settles once; absence, drift or denial discards the result. Success models a local
   same-origin sink only. It does not authorize presenting the result to a cloud-backed harness.
4. STOP prevents further local work and discards held results. Whole-scope stop stays `unverified`.
   One pending result can be held in memory. Resolve it with `useResult` (including on refusal) or
   `stop`; there is no background cleanup or restart contract. No receipt includes bytes or hashes.

**Evidence limits.** CX-01 remains open: there is no genuine Codex run, VM, independent isolation or
verification of the lifecycle, host access or no-tools boundary for a real worker. CX-02 remains
open: no deployed independent issuer or broker, real account or terms verification, real wire bytes,
cloud-return authorization, or durable consumption/crash-recovery evidence. Fixture keys and IDs are
not release credentials or authorization. The closed redaction corpus is not a real-input filter.

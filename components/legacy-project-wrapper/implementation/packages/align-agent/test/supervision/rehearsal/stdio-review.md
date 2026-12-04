# Fixed Align review over stdio — rehearsal only

From the `align-agent` package, run with the repository's supported Node:

```sh
node --test --test-timeout=15000 test/supervision/stdio-review-rehearsal.test.ts
```

The test runner forks a fixed Node child with an empty environment. Newline-delimited JSON-RPC flows over real stdin/stdout pipes: MCP `initialize`, `notifications/initialized`, `tools/list`, and `tools/call`. This is a small, bounded test protocol (one version and one tool), not general MCP conformance or evidence of interoperability with a registered harness. The child requires a separate local test-runner IPC channel. IPC carries only closed test controls and coarse observations; it is not an MCP method, tool, or product approval channel.

**Composed:** the existing conversation adapter, fixed-fixture canonicalizer, challenge formatter, test-owned confirmation authority, policy revisions, review lease, and simulated broker. Staging and requesting a decision do not grant review authority. The test runner supplies a separate synthetic review decision and stages each distinct exact-byte outbound grant through IPC. The broker's in-process stub uses only fixed text; a distinct fixture issuer models the local-use decision after the broker observes a result. The generated output, decision proofs, snapshot, and bound identifiers never reach the MCP result. The caller instead sees a fixture status and safe receipt. The tests cover a two-turn cap, cancellation, checkout drift, active revocation on End, and denial of unattached Claude Web input and a cloud-return route.

**Modeled separately:** generated handoff states and outcomes for Pause, Resume, and Withdraw. No relay, queue, expiry clock, concurrent delivery race, or recall is exercised here. Resume does not release the modeled hold or revive the old review. End blocks future fixture dispatch; runtime STOP is unverified. The Colima smoke is separate evidence; no MCP tool invokes it or derives authority from its receipt.

No real input, Goals, network endpoints, harness configuration, installed MCP server, application entry point, production catalog, filesystem tools, provider account, credentials, or real transfer is involved. Node pipes and fixture signatures establish neither OS containment nor a trusted human approval or deployed signing chain.

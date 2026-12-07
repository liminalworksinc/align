# Align v3: hand off work without leaving your harness

**Status: design direction approved, not an implementation contract.** On December 4, 2026, Sean endorsed documenting two proposals: trusted OS confirmation and a bounded same-owner review lease with per-transfer enforcement. This records the decision from the design conversation, not a completed server-half review of a pinned enforcement contract, a founder amendment, or permission to build or activate real transfers. `specs/align/transfer-authorization.md` (LIM-2529) still governs. See the [pre-build review](../history/v3-review/v3-sean-prebuild-review.md) for what remains open.

## The experience

Ask in Antigravity, Claude Code, or Codex. See who is working, steer the handoff, and read the available result in that same harness. Align supplies routing and policy underneath; it is not another app to visit. Claude Code's CLI is a harness; a separate **Align CLI** is not part of daily use. Leave it optional for setup, diagnostics and independent emergency pause or revocation. No Align dashboard, cockpit or HTML prototype. The first route to evaluate is Antigravity as orchestrator and your Codex as reviewer. Other harness directions are candidates, not implied connector coverage.

**No Goal required.** You can ask for a private review without creating a shared object or enrolling in a team workflow. Same owner skips a second person's receipt decision. It doesn't prove your identity, authorize execution, or make cloud inference local. Keeping an inert draft on the device is a separate, useful operation: it runs nothing and contacts no provider through Align.

### Surfaces and interaction rules

| Surface | What belongs there |
| --- | --- |
| Existing conversation | Natural-language requests, scope clarification, progress, results permitted on that surface, and safe next actions. A request to delegate is not a human authorization. A short example in the harness's own help can teach discoverability; no special phrasing or daily setup ritual. |
| Trusted OS confirmation, proposed | A rare handoff when opening, renewing, or widening authority, or making a consequential one-off consent decision where the contract permits. Show **From / To / Scope / What happens next** at the actual decision, not just in the preceding chat. Cancel leaves authority unchanged. If trusted confirmation and a local preview cannot be proven, leave the route unavailable. |
| Notification, optional | A privacy-safe status cue or entry to a trusted decision, not an inbox app. Accept/Deny affordances open the applicable trusted path; the click itself is not approval. Hide sensitive names/details on untrusted surfaces and lock screens; no task text, file names, or excerpts. |
| Local preview and receipt | Show selected, redacted text locally when a human must inspect it. In chat, share only status and details allowed on that surface. “What was sent?” can return an authorized receipt, not a transcript. Local-only events stay local; there is no automatic hosted history for private work. |

Quiet is not invisible: announce the destination and provider boundary before the decision, confirm real transitions in short text, and surface changed scope, blocked routes or uncertain outcomes. Don't narrate every successful policy check. Repeat origin and destination in the receipt, within the viewer's disclosure rights. Make status understandable without color, let keyboard and assistive-technology users read the decision and cancel, and return focus without reading private preview text aloud. Do not treat a successful click as proof of comprehension.

### What it sounds like

Illustrative only. This assumes a verified opt-in route, a reviewed containment boundary, an independently authorized provider path, and a safe way to return the result. None is demonstrated by this document. Spoken input, where supported by the harness, has the same intent semantics as typed input; neither proves consent.

> **You, in Antigravity:** Ask my Codex for a second opinion on the selected empty-state diff. It can ask follow-up questions, but don't let it change files or run commands.
>
> **Antigravity:** Prepared on this Mac; nothing sent by Align. I'd ask your local Codex to review a fixed copy of the selected diff. Its model requests would go to OpenAI under your verified work account. The system confirmation shows that destination and its stated retention, what may leave, and the limits: no tools or writes, up to three requests over 20 minutes. No Goal needed.
>
> **System confirmation, if available:** From this Antigravity session and named checkout → your Codex reviewer; model requests → OpenAI under the named account and retention terms. Review the selected scope. Approve this review or cancel. No other checkout, tool, or destination is included.
>
> **Antigravity:** Review started. Codex accepted the first request. No files changed.
>
> **You:** Ask whether the new wording works for returning users too.
>
> **Antigravity:** That's within this review. I'll ask using only the approved context for this question.
>
> **Antigravity:** Codex finished after two requests. It suggests keeping the empty-state heading and naming the next action explicitly. No files changed. Ask “what was sent?” for the receipt, or “end this review” to prevent further turns.

The final summary appears only if its return route is allowed; otherwise the harness shows status and, where available, points to an independently verified on-device view. In Claude Code, “Ask my Codex to compare these two labels without changing anything” would follow the same proposal and authorization flow **if** that explicit route is supported. “Review in Codex” never means “try another profile or model if it fails.” “Apply that change and run the tests” is outside the first release of this design; it does not upgrade the review automatically.

| State | User-facing meaning |
| --- | --- |
| **Prepared** | A draft or selection is ready locally. Align has not sent this request or started the turn. This does not make claims about the harness's own prior cloud processing. |
| **Dispatch authorized / sent** | A dispatch decision permits one exact request. Show “Sent to [provider]” only when the send is evidenced; it does not imply that the executor/provider accepted or finished it. |
| **Accepted** | An evidenced acknowledgment by the named reviewer/executor for this turn, not another person's receipt consent, a finished result, or evidence that all processes stopped. |
| **Completed** | The bound result passed current-use checks and is available on an allowed surface. No implied edits, commits, or tool actions. |
| **Blocked / stopped / unknown** | Say which step last completed and what can still be done. “No further turns authorized” is not “stopped.” Report verified stop only with evidence for the whole owned scope. If dispatch or stop cannot be confirmed, say so and do not retry blindly. |

## Trust boundaries

```mermaid
flowchart LR
    U["Person"] --> H["Existing harness (Antigravity, Claude Code, or Codex)"]
    H -->|Explicit inert proposal| M["Proposed opted-in MCP adapter"]
    M --> P["Local Align policy, snapshot and redaction"]
    U -->|Independent human action| C["Trusted OS confirmation helper (candidate)"]
    P -.->|Prepare bound decision for human review| C
    C -->|Verified, scope-bound decision| P
    P -->|Approved snapshot and bound attempt| X["Verified local executor (Codex)"]
    X -->|Exact request candidate| B["Isolated, policy-controlled provider broker"]
    I["Independent transfer authority"] -->|One-use grant for exact request| B
    B -->|Separate cloud boundary| V["Named model provider and account"]
    X -->|Untrusted bounded result| P
    P -->|Allowed result or status only| M
    P -->|Separate author and recipient decisions| R["Hosted handoff relay (cross-owner only)"]
```

The agent can propose; it cannot invoke the privileged approval operation, act as the person, mint a grant or alter the enforcement scope. A helper decision must bind the person and device to exactly what was displayed (purpose, origin, scope, destinations, limits, current policy), include freshness and replay protection, and be independently verifiable. Verify the authentic invocation, supported hardware/key properties, accessible user experience, and the correspondence between the confirmed statement and the actual attempt. Touch ID is a possible presence signal, not proof of informed consent, an automatic signature, or a latency or assurance guarantee. A chat message, MCP call, editable TOML, notification click, `/dev/tty` exchange, ordinary signature alone, moved file or agent-controlled terminal does not prove a human decision. TOML can propose settings; only an authenticated, activated policy revision is authoritative. Unsigned, mismatched or rolled-back policy fails closed.

The adapter is a design candidate for **explicitly routed** requests: no new default MCP tools and no assertion that native subagent creation is intercepted. An inert proposal can reference an authorized local selection without carrying its contents. Resolve identities and worktree independently rather than trusting a caller-supplied label or path. Host permissions and sandbox checks still apply; Align must not disable or bypass them. The relay is not part of same-owner local routing. An independent grant issuer is not the hosted relay and is not a reason to route the draft through it. See the [ecosystem architecture](v3-ecosystem-architecture.md) for the deferred native-hook and isolation work.

## One bounded approval, separate checks on each turn

| Bind into the review lease | First candidate scope |
| --- | --- |
| Principal and host | Verified person, device, origin harness/session, selected executor/thread/epoch and owned attempt lineage. Being signed in on the same computer does not establish ownership. |
| Work and context | One workstream and purpose, one repository and exact checkout/worktree/revision, plus a stable selection or staged snapshot identity. Never read the live checkout through the model. No implicit history, other workspace, transcript, path discovery or attachments. |
| Capability | Read only the bounded input, no model-callable tools, shell, file writes, tests, elevation, connectors, or further delegation. Deliver suggestions, not applied changes. Workspace writes and tests would need a separate design and grant of authority. |
| Time and resources | Explicit expiry, turn limit, input/output and runtime limits, with a local resource ceiling. An example is 20 minutes and three requests; these are illustrative, not defaults or a spending guarantee. Destination/account/terms and released capabilities constrain any separately approved outbound use. |

**Lifecycle:** Prepare an inert proposal → confirmed and active only after trusted authorization → use while current and in scope → finish, expire, exhaust, revoke, or invalidate. Check on start, resume, every turn and before using a result. Finish closes the lease. Changes to principal/session or worktree binding, snapshot, capability, destination/account, retention or applicable policy invalidate affected authority; no widening, reassignment or silent renewal. If still allowed, ask for fresh confirmation with a new scope. Restart reconciles the last evidenced state; it never silently repeats a turn or resurrects a lease. A failed or uncertain attempt doesn't restore budget automatically.

**Local authority and provider authority are independent.** The lease delegates only bounded local orchestration. A separate, reviewed egress decision could allow an independent issuer to derive exact-request grants within the approved input class, destination and limits; the lease alone does not authorize that. Plain language at the human decision must make clear whether any data will leave, what kinds and sources are eligible, and where it goes. If only local staging is authorized, show “Ready on this device. Nothing ran.” No issuer, no eligible egress authority, or no proven containment means no provider turn, even with a valid local lease.

1. Before generating an outbound candidate, verify the lease, attempt, source and current policy. Construct the **entire** request from approved inputs only: system text, selected snapshot, context permitted from earlier turns and the new question. Don't send opaque session history or default attachments. Treat incoming text and earlier model results as untrusted data, not authority.
2. Redact on-device before hashing or sending; match the canonical bytes the broker would send, not a summary or a mutable source label. Block unapproved sources, unsupported or uncertain input, and mostly-redacted vendor payloads (more than half by the governing spec's character measure); propose the same conservative refusal for handoffs. Authorized local inspection may show safe placeholders and categories, never revealed originals. No “send anyway,” cloud masking fallback, or raw traces out of the local boundary.
3. The independent issuer would issue one short-lived, single-use grant for the exact redacted bytes plus verified destination, account/terms, actor/device, purpose, attempt/thread/round and current consent/policy. The broker rechecks them at real dispatch. A changed body, destination or policy is not covered. Each outbound turn needs its own grant, not another human prompt **only** when the amended policy and already approved scope cover it. No reused grant or fallback route. Authority consumption is not atomic with an external network call; distinguish sent from not sent and indeterminate.
4. Bound retries and account for attempts at dispatch. Do not resend on ambiguous outcome; reconcile first, and any eligible new dispatch needs current authority and a fresh grant within the remaining limits. Log confirmed disclosures even when their results cannot be used; mark unknown usage rather than treating it as zero. Recheck current policy before accepting, using or returning a result; discard unauthorized responses and derivatives. Returning summaries to a cloud-backed orchestrator is a new disclosure boundary, not covered by the outbound Codex grant. If it cannot be controlled, show status only on the permitted surface. Raw traces stay local, subject to retention and access controls.

## Shared work and control

Cloud-origin content, such as Claude Web, needs a sanctioned bounded export with verified authorship, source and selected revision. Preview and redact the selected copy locally; the original remains in its cloud context. No full-chat import, inferred source provenance, automatic provider turn, or fallback if the path can't be proven. For teammate handoffs, the sender authorizes the source-local redacted copy; the recipient independently decides whether to receive, not execute. Before author authorization, the proposed default discloses no content, preview, source identifiers, content-derived digest or exact byte count. Any eligible metadata envelope must be reviewed. This differs from both the existing outbox preview language and fixture-shaped digest/length fields; don't silently choose which to implement.

A Goal can make recurring **receipt** easier, not private work mandatory. An eligible named receipt rule is bound to workspace, Goal, sender, receiver, kind/purpose, destination, audience/retention and size, with owner ceilings, expiry and revocation. It covers only the recipient's decision; it doesn't confer author consent, execution, provider egress or assignment of spend. The team's UTC monthly USD estimate is informational, not a bill, cap or authorization. The review's local limits are separate. Report unknown or partial totals as such and follow `specs/align/budgets.md` for home-team attribution and privacy.

**Pause new handoffs** blocks new local handoffs immediately. Report a shared pause for the named person/workspace only after server confirmation. It holds pending, accepted-awaiting-content and queued-but-unclaimed items with their original deadlines: no upload, redemption or claim; the sender can still **Withdraw before delivery**. It doesn't recall claimed/delivered items or stop in-flight provider calls. **Resume** reopens new work only. For a surviving, unexpired held item, ask for fresh explicit confirmation of that item and rerun applicable consent, binding and policy checks. Don't replay, revive an expired item, or silently renew a lease. Revoking a lease ends future authorization; withdrawing/cancelling an undelivered transfer closes that item if it wins at the authority boundary; requesting runtime STOP is separate and may be unconfirmed. If the response is lost, show the last confirmed state and what remains unknown.

## What must be decided and proven

| Phase | Required decision or evidence |
| --- | --- |
| **Design review** | Sean's design-direction sign-off covers exploring both amendments: (1) can an independently verified OS channel carry a human decision where LIM-2529 currently requires a recent browser sign-in, and (2) can bounded same-owner local approval plus distinct eligible egress authority support repeated turns with fresh exact-byte grants? Define both in a pinned contract, reconcile the pre-author boundary, record Sean's server-half disposition, obtain independent experience/origin review and renewed founder ratification before a real-content build. Preserve browser consent until changed; cross-owner native consent or rule management is not implied by a same-owner prototype. |
| **Synthetic rehearsal, separately authorized** | Keep existing fixtures and hosted hard-off. Rehearse natural-language flows first with fixed data. Verify origin/destination comprehension, refusal, retry uncertainty and Pause semantics. Prove the OS helper's authenticity and preview-to-decision binding; validate supported and accessible confirmation paths. A successful synthetic walkthrough is not proof of runtime authority. |
| **Before any separately approved real-content route** | Close **CX-01** (supported isolation, no tools, owned lifecycle and stop evidence) and **CX-02** (connected independent issuer/verifier and broker enforcing exact request/provider). The live hook is not installed or proven; do not depend on it. Define the relay's **RELAY-05** database backstops and concurrency/cleanup evidence, and the **SPEC-001** hosted schema and rollback decision. Keep real relay disabled and provider/return routes unavailable without their own evidence and authorization. Ordinary startup can apply schema 37 even with the relay off. |
| **Promotion** | Build, merge, deployment, release and capability activation are separate decisions. This design exercises no live providers, real content, schema or existing harness profiles. |

Companions: [conversation walkthroughs](v3-magic-ux-flows.md) · [UX-to-contract map](v3-ux-to-contract-map.md) · [pre-build review](../history/v3-review/v3-sean-prebuild-review.md) · [historical critique](../history/v3-review/v3-design-critique.md).

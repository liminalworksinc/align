# Pilot 1 Phase 2: content transfer proposal

**Status: proposed, not ratified; all content transfer stays off.** This follows the
[Gate 0 audit](GATE0_AUDIT.md) and the
[local rehearsal](roadmap/active-work.md#-align-005-rehearse-pilot-1-coordination-without-activating-it).
The [local data boundary](../specs/align/local-agent.md#requirement-nothing-private-leaves-the-machine)
and [LIM-2529](../specs/align/transfer-authorization.md) remain authoritative. This proposal does not amend either,
add capabilities to LIM-2529, or turn Pilot content into findings or excerpts. In particular it does not add
standing rules for existing `excerpt` transfers. Founder ratification of these Pilot-specific choices and Sean's
review of the server contract are both required before any production implementation starts. Merge, build,
deployment, release and activation remain separate approvals. A synthetic, network-free reference model is not
a production implementation or evidence that egress is authorized.

## Existing coordination stays metadata-only

- The wire stays closed: `docs_typo`, `unit_test`, and `wait_for_stop` are the only fixture kinds. Dispatch, delivery,
  result, review, STOP and MCP shapes are unchanged. No text, spec, artifact reference (including ID, link or digest),
  local path, harness identity, prompt, command, credential or provider selection may ride these surfaces. Review
  and lifecycle grants are not transfer consent. No arbitrary remote execution, prompts, commands, tool approval,
  provider transfer, or automatic publication is in scope. Keep the supervision MCP `tools/list` result at or below
  4,400 UTF-8 bytes and normal hooks at zero injected context bytes.
- Checkout and continuation are owner-local policy only. `OwnerRepository.checkoutPolicy?: OwnerCheckoutPolicy`
  defaults to `no_checkout`. `generated_fixture_checkout` is an explicit opt-in for an owner-approved, generated
  benign scratch repository, with exact repo/base binding and a detached private task checkout separate from the
  original. No hooks, filters, submodules, external fetch or unchecked repository instructions. Retain scratch
  for local inspection; do not alter the original checkout. Harness and account selection are local and fixed.
- `HarnessStartContext.resumeSessionId` is optional and local-only. It is sourced only from durable evidence of
  the exact completed parent attempt in the owned journal: same task/workstream and adapter, verified repo/base
  and retained cwd, harness and account, and a positively acknowledged session; recheck current owner approval and
  the active attempt's lease. A missing or mismatched binding never resumes or claims continuation. A new start,
  if locally allowed, is distinct from resume. No wire field, CLI option or inference supplies a session ID.
- The relay is an explicit opt-in paired-device metadata path to a pinned same-origin endpoint (approved HTTPS or
  loopback rehearsal, never redirected), configured through owner-private local policy and a separate private,
  short-lived token source. Keep tokens out of argv and logs. Hosted polling never opts into live launches.
  Persist local ownership and events before publishing; order `delivered`,
  positive `acknowledged`, then terminal result, with durable rejection instead of fabricated acknowledgment for
  pre-ACK failure. Reopen and lost responses must not relaunch the same attempt. STOP uses the owned protocol and,
  if needed, a positively owned live child handle, not numeric process-group signaling. Reaping a live child is not
  proof its full scope stopped; report unconfirmed absent exact OS evidence. The fixed owned fixture child can be
  confirmed with observed exit.
- Hosted metadata enablement is separate: require `ALIGN_PILOT1_COORDINATION=1` and an exact authenticated effective
  workspace in the startup-only `ALIGN_PILOT1_HOSTED_WORKSPACES` allowlist (default empty; malformed fails closed)
  at every applicable HTTP path and MCP list/call. Hosted export is absent. Browser-owner operations require same
  origin and recent sign-in; the test identity provider remains disabled in Mode H. This gate cannot enable content.

## Proposed capabilities and audience

| Capability | One deliberate transfer | Destination |
| --- | --- | --- |
| `pilot1_spec` | An explicitly selected, bounded, text-only authored spec snapshot for the workstream | One named Align workspace and its explicitly named workstream audience |
| `pilot1_artifact` | One explicitly selected, bounded, text-only attempt artifact (e.g. a patch, test report or plan) from the same workstream | One named Align workspace and its explicitly named workstream audience |

Each requires its own default-off release gate and explicit device opt-in. Off, unknown, or unavailable means
local only. Nothing is inherited from the other capability, a goal, session sharing, pairing, hosted allowlisting,
workspace membership, or a lifecycle grant. No transcript, raw log, reply stream, bundle, directory, attachment,
opaque binary, or direct provider send. A received spec is for reading, not a dispatch input or an instruction to
execute. An `ArtifactRef` is an owner-only ledger reference, not proof of author, rights, or approval.

A recipient is a server-resolved record identifying the Align destination and workspace, exact named reader set,
and retention terms/revision. No wildcard or audience expansion. The owner ceiling can narrow allowed capability,
recipient, scope and retention; it cannot approve on an author's behalf or broaden reader access. Unknown author,
ambiguous joint authorship or unprovable right to share means refuse, not substitute the owner or the requester.
The server checks the current author/workspace/workstream, exact device and source binding, current recipient record,
ceiling and intended readers' access at issue and commit. Every subsequent view/download checks the viewer is in
that recorded audience **and** currently authorized to read the exact workstream and content. A direct link, cached
receipt or earlier successful read conveys no access. No public or reusable download URL.

## Human choice without preview egress

1. On the originating machine, the person selects the exact source/version, redacts it and sees the same bytes
   proposed for sharing, the redaction count, capability, intended audience, retention and expiry. The preview is
   local only. Until affirmative author consent for the applicable scope, there is no preview or payload upload,
   including through a browser page, outbox sync, logs, analytics, MCP, or error text. Do not ship a content-derived
   digest, path, snippet or title to solicit consent. Local queue items may show the redacted preview; off-machine
   notices, if ever approved, must be content-free and cannot serve as the preview. If the human flow cannot
   associate a local preview with a trusted browser decision without uploading it, leave the transfer off.
2. Only the actual author, on a verified same-origin browser session with recent sign-in, may choose **Allow once**,
   **Not this**, or **Always for this workstream**. A device bearer, OAuth app, agent, workspace owner acting for
   someone else, stale browser session, or an automatic UI action cannot approve or turn on consent. Server-side
   author identity and device binding are not accepted from user-supplied labels. **Not this** cancels the pending
   selection; it never falls back to an existing standing rule for that selection.
3. **Allow once** binds the author, originating device, exact source/version and redacted digest to the workspace,
   workstream, capability and recipient record. It expires and permits only one committed transfer; changing the
   selection requires a new decision. After author approval, a request may carry the minimum binding information
   needed to obtain a grant. It still sends no preview or body before issuance.
4. **Always for this workstream** records only `{author, workspace, workstream, capability, recipient record}`.
   It is removable and narrowly reusable, not a persistent grant. It cannot cover other workstreams, a changed
   recipient, other capabilities, or other authors' content. Each transfer still requires explicit local selection,
   on-machine redaction, matching current device consent, current source and audience authorization, and a fresh
   per-transfer grant; no background bulk transfer. The author can revoke the rule, turn off either capability,
   or cancel a pending selection without waiting for issuance or delivery.

## Exact bytes and server decision

- Redact on the originating device before preview, canonicalization and hashing. Use a reviewed deterministic corpus
  covering known token formats, private keys, `.env`-style assignments, email addresses and high-entropy strings;
  redaction is a safety floor, not a guarantee. Replace matched spans with `[redacted]`. If the union of covered
  original Unicode code points is more than half the eligible original text, refuse with no grant request. Count
  original text, not JSON overhead or replacement length; exactly half does not itself trigger refusal. Unsupported
  data, incomplete inspection, or redaction/canonicalization uncertainty also refuses. A missed secret pattern is
  a release blocker. No diagnostics record raw matches.
- Canonicalize the redacted body with RFC 8785 and UTF-8; reject invalid Unicode and unsupported/lossy data rather
  than coercing it. Compute SHA-256 over those exact immutable-by-contract bytes. The local discriminated
  `RedactionResult` exposes only canonical bytes, SHA-256 and redaction count on `redacted`; `refused` has a closed
  reason and count, no bytes or digest. The preview renders that exact body as inert text, and the send uses the
  same bytes with no reserialization, mutation, or redirect. The server hashes the received bytes, verifies the
  bounded canonical representation, and does not accept a client-reported digest instead of checking the body.
- Issue an opaque, short-lived, single-use transfer grant only after the release gates, browser authorization
  (matching live rule or matching once decision), device consent sequence, current policy revision, current
  source/author/workstream, recipient and reader checks pass. Bind the grant to those exact identities, source
  version, digest, and expiry. Track device consent monotonically so a stale on cannot supersede a newer off.
  Changing the release gate, author/device/workstream binding, role/read access, source validity, ceiling,
  recipient/retention record, consent or rule voids affected outstanding grants. Revocation commits without
  waiting for an in-flight transfer; the commit boundary sees the ordered decision and fails closed on stale or
  unavailable authority.
- At the write boundary, recheck all bindings and current authorization. In **one transaction**, conditionally
  consume exactly one live grant, consume the matching one-time decision if applicable, write only the validated
  redacted bytes and record one receipt. Failure rolls back every change; a mismatch never swaps payloads or burns
  consent. A retry of an identical committed write by the same authorized caller returns its original permitted
  receipt without a second write; mismatched caller, operation or bytes refuse. After revocation, a retry may be
  denied and must never reauthorize, resurrect content, or expose the earlier receipt. An expired/void grant is
  not retried as authority; keep content local unless an independently valid fresh authorization exists.

## Receipt, undo and evidence

A receipt records the author, capability, exact destination/audience and retention, commit time and outcome, and
“secrets removed on this machine first” with the count. It is access-controlled and not a copy of the body or raw
preview. Distinguish not sent, awaiting decision, refused, committed, access removed, and deletion pending or
completed; a lost reply is not proof that nothing was written. Undo can turn off future consent/revoke a rule,
void unused grants, cut off future Align reads, and request removal of the Align-held copy subject to retention
and legal requirements. Report which actions finished and what remains. Undo cannot recall content already read,
downloaded, copied or otherwise received, or promise immediate erasure from backups. No vendor-recall claim.

Before build, ratify the proposed capability names, eligible formats and sizes, audience/retention limits and
human-consent choices; Sean reviews source/reader binding, local preview handoff, consent ordering, transaction,
retry and undo semantics. Before any release, demonstrate default-off and unchanged coordination, wrong/stale
actor and reader refusal, exact redacted bytes, dominance of revocation over pending sends, and at-most-once
commit under concurrent attempts and lost replies. Test synthetic redaction and canonicalization independently.
This change delivers documentation and local type seams only: **no routes, migrations, real grants, deployment,
or runtime content transfer**.

---
name: Transfer authorization
summary: The server authorizes every transfer above metadata once, for exactly what is sent - a server-issued, single-use grant bound to a digest, consent only by a person in the browser, standing rules, the author's outbox, owner ceiling presets and the weekly receipt.
kind: area
---

# Transfer authorization (LIM-2529)

Status: **Ratified by the founder, Wed Nov 25, 2026** ("1. yes with hooks 2. yes 3. yes diagnose", relayed by the
reconciliation session), with the hooks below. Sean's review of the server half comes before any build. Merging, building,
deploying and releasing each need a separate go. Nothing in this spec is built. When ratified, it replaces the
dispatch-window mechanism added by PRs 104, 107, 108 and 110 (migration 35's `v2_model_send_windows` and its
blocking triggers) and closes the findings listed in [Findings this spec closes](#findings-this-spec-closes).

Ownership is split into experience and enforcement (founder ruling, Nov 25, 2026, "yes send the re-cut"). This spec is
the single contract between the two sides, and a change to it needs the founder's ratification again.

| Side | Owner | Covers |
| --- | --- | --- |
| **Experience** (everything an agent or a person sees) | The founder, with the audit build lane | The CLI asking for permission and carrying on without sharing; human-presence handling; on-machine secret redaction before vendor sends; the outbox (author and owner items, 72-hour expiry); the goal's "visible to" line and "Always for this goal" rules; owner ceiling presets; the weekly receipt with undo; adversarial tests proving an agent cannot approve itself. Reviewed by the founder against her mock |
| **Enforcement** | Sean | Issuing grants and consuming them in the same transaction as the write; voiding them on any policy change, with migration 35's blocking triggers removed; consent sequence numbers; the default-off release capability list; recent-sign-in checks on consent routes |

Each side is reviewed by someone who did not write it. Sean reviews the server-facing contract of the experience work;
an independent reviewer covers the rest. No build starts until Sean has reviewed this spec's server half.

## v3 amendment (2026-12-03, local integration branch)

**Status: user-directed local implementation and synthetic verification.** This amendment does not record Sean’s server-half review or renewed founder ratification. The rules above still govern any real transfer and production adoption. Merge, deployment, and release each remain separate decisions.

- **Same-owner handoff:** A trusted local operator approves an exact workstream, executor, thread binding, repo revision, round, and request digest. The Codex App Server adapter may start or resume that thread under the approved session profile. A local process is not a local model: submitting above-metadata input to a provider is a separate transfer, including when both harnesses run on the same machine. Without the corresponding transfer authority, the adapter must not start the turn. Never forward raw traces.
- **Relay:** Opt-in clients may propose work and poll metadata under `coordination:relay`. A proposal never authorizes delivery or execution. The scope does not widen workspace membership, device binding, owner ceilings, or transfer rights. Keep the capability default-off outside isolated tests. Migration 37 is the proposed local test schema, not a release gate override.
- **Grant before content:** A cross-owner proposal in `pending_consent` holds only scoped metadata, the exact SHA-256 digest, and byte count; `payload_json` is null. Redact at the source before hashing. Subject to its policy, the author or a valid author rule must authorize the exact redacted bytes independently of recipient acceptance. Bytes remain at the source while either authorization is missing. No author consent, owner ceiling override, or provider grant follows from recipient acceptance, even when a recipient standing rule applies.
- **Browser consent:** Only the recipient in a recently authenticated browser session can Accept, Deny, or manage their standing rules. Agents and MCP bearer tokens cannot take these actions. Deny creates no grant. Accept can record recipient approval and issue a grant without bytes; an accepted item awaiting upload is not deliverable. An eligible standing rule can substitute for the recipient click, not author approval. Same-owner hosted content still requires an explicit egress grant.
- **Atomic delivery eligibility:** Issue or validate a single-use grant bound to the exact bytes, sender, recipient, target session and epoch, purpose, policy revision, and expiry. Recheck current memberships, opt-in, author authority, recipient acceptance or rule, and the policy revision when redeeming. Consume the grant in the same transaction as persisting the exact redacted bytes and marking them deliverable. Revoking consent, withdrawing an opt-in, or changing policy invalidates outstanding grants and prevents pending delivery under stale authority. Never imply that already delivered bytes can be recalled. A delivered message is untrusted data, not execution authority.

## Why

Three review rounds on the opt-in sharing work each found a dozen or more defects of one kind: the client checks
consent, policy or role, time passes, and data is sent or an answer is used after something changed. The server
grants a 750 ms window per workspace and capability, but no write handler checks it (`ingestActivity`,
`putFinding` and `shareExcerpt` never read it), the window is not tied to a device or payload, and the triggers that
hold policy changes while a window is open let any member's device keep an owner from revoking it. An independent
review on Nov 25 found that an agent can also switch every consent on by itself, and that nothing keeps these
paths off in hosted Align. Fixing one race at a time has not converged.

The fix moves the decision to the server and makes it once per transfer: the server issues a single-use
authorization for exactly what will be sent, consumes it in the same transaction as the write, and voids every
unconsumed authorization when anything that could change the answer changes.

## Terms

- **Transfer**: any data above tier 0 (metadata) leaving a machine, to Align or to a model recipient. The tiers are
  defined in [local-agent.md, "Nothing private leaves the machine"](local-agent.md).
- **Grant**: a server-issued, single-use, short-lived authorization for one transfer.
- **Policy revision**: one integer per workspace that increases on any change that could alter whether a transfer
  is allowed.
- **Consent sequence**: one integer per device and capability that increases on every consent change.

## Capabilities

| Capability | Tier | Recipient | What the digest covers |
| --- | --- | --- | --- |
| `activity_names` | 1 | Align | The canonical body of one `POST .../activity` batch |
| `finding` | 2 | Align, Mode L and hosted (founder ruling Nov 25: "Allowed on hosted"; visible per the goal's "visible to" line within the ceiling; under Regulated, the goal owner only) | The canonical list of `Wire` bodies sent in one flush (one grant per batch; each `POST .../analysis` in the batch carries it, and the grant is consumed when the last one is written) |
| `finding_delete` | 2 | Align | The canonical query of one `DELETE .../analysis` |
| `model_check` | 3 | The independent model the workspace owner picked: Anthropic, OpenAI or Google under Liminal's account, or the workspace's own key. Off until picked; no default provider (founder ruling Nov 25) | The canonical request body sent to the provider |
| `suggestion` | 3 | **No vendor recipient.** Goal suggestions come from the agent's own session through MCP and the person confirms them (founder ordering ruling Nov 25: "yes send that ordering"); TypeSafe and any default provider are removed. The own-session result is **tier 0 metadata, no grant**, like a binding; the person's confirmation is the check (founder ruling Nov 30: "Metadata, no grant") | Not applicable: no grant is issued for this capability |
| `excerpt` | 4 | Align, for named readers | The canonical `POST .../excerpts` body |

Out of scope, with reasons: command measure readings and budget-request reasons are explicit, per-run human
actions already covered by Goals and Proposals and Budgets. The Level 1 session fork has no caller; it SHALL NOT be
given a caller without a capability row here. Tier 0 traffic needs no grant.

## Who decides: four layers (founder ruling, Nov 25)

Outside model vendors are part of the product ("we need outside vendors, otherwise no point"), so `model_check` and
`suggestion` to a fixed provider stay. The founder's clickable mock (her design canvas, private) sets four layers. This spec
gives each a server rule:

| Layer | Who sets it | What it can do | Server rule |
| --- | --- | --- | --- |
| 1. Ceiling | Workspace owner, as a preset | Only narrow: switch a capability or recipient off for everyone. The Regulated preset turns vendor sends off | Grants check it; it never turns anything on |
| 2. Goal default | The author, when the goal is approved | A standing rule: "always allow" a capability and recipient for sessions bound to that goal | A **standing rule** (below) |
| 3. Moment | The author, in their outbox | Allow once / Always for this goal / Not this | An **outbox item** decided in the browser |
| 4. Receipt | Everyone sees their own; the owner sees counts | A weekly list of every transfer, with undo where undo is possible | The **transfer log** (below) |

**Only the author decides about their own content.** The author is the person whose session the content comes from. For
`excerpt`, `model_check` and `suggestion`, consent, standing rules and outbox decisions SHALL come from that person only.
An owner or anyone else SHALL NOT consent for them, whatever the ceiling allows. An owner can only narrow.

## Requirements

### Requirement: Secrets are removed on the machine before any vendor send (P0)

Before computing the digest for a `model_check` or `suggestion` to any recipient other than Align, the CLI SHALL redact
secrets from the payload on the machine. That covers known token formats, private keys, `.env`-style assignments and
high-entropy strings, replaced by `[redacted]`. The digest, the request and the preview SHALL all be the redacted text. The
outbox and the receipt SHALL state "secrets removed on this machine first" and the number of redactions. A payload that
is mostly redactions (more than half its characters) SHALL NOT be sent. Redaction SHALL have its own test corpus, and a
missed pattern is a release blocker.

#### Scenario: A key in the prompt is removed before the digest

- **WHEN** a session's first prompt contains an API key and an email address, and its author allowed a model check
- **THEN** the CLI replaces both with `[redacted]` before computing the digest, the request carries the redacted text, and
  the outbox and receipt say "Secrets removed on this machine first" with the count

#### Scenario: A mostly redacted payload is refused

- **WHEN** more than half of a vendor payload's characters are redactions
- **THEN** nothing is sent, no grant is requested, and the CLI says the payload was mostly secrets

### Requirement: The recipient is named on every grant

Each grant SHALL carry a recipient record: the provider, the account it is sent under, and the retention it states.
For example: "Claude via Anthropic, under Liminal's account, not kept after the answer". The workspace decision service
is named by its owner-set address and revision. The outbox, the standing rule and the receipt SHALL show this record.
A change to a provider's record SHALL void standing rules that named the old one.

#### Scenario: A provider's retention changes

- **WHEN** a standing rule names "Claude via Anthropic, under Liminal's account, not kept after the answer" and the
  provider record's retention changes
- **THEN** the rule is void, its outstanding grants are void, and the next request becomes an outbox item that shows the
  new record

### Requirement: A person's standing rule issues grants without a click

A standing rule SHALL NOT cover `excerpt`: every excerpt needs its author's decision in the browser, one grant per
excerpt. A rule for `model_check` covers only its author's own sessions (founder ruling Nov 30: "Yes, author's own
only"), and the Regulated preset refuses `model_check` whatever any rule says.

A standing rule is `{author, workspace, goal (or "all my sessions"), capability, recipient}`. Only the author creates it,
in the browser with a recent sign-in, from a goal default or "Always for this goal". It never comes from a device token.
While a rule matches and the ceiling allows it, a grant request SHALL be issued with no further click. Every other check
in this spec still applies. The author can remove a rule at any time from the receipt or the goal; removal voids that
rule's outstanding grants.

#### Scenario: Findings flow under the author's goal rule

- **WHEN** the author chose "Always for this goal" for findings on a goal, and their agent flushes findings for a session
  bound to that goal
- **THEN** a grant is issued with no click and the findings are written; removing the rule voids any grant not yet used

#### Scenario: No rule covers an excerpt, and Regulated refuses a model check

- **WHEN** a standing rule names `excerpt`, or a rule for `model_check` matches in a Regulated workspace
- **THEN** the excerpt rule is rejected when created, and the model check is refused under the ceiling whatever the rule says

### Requirement: A refused request becomes an outbox item

When a grant is refused only because no consent or standing rule covers it (not for the ceiling, a role, a block or a
mismatch), the server SHALL record an outbox item for the author. The item holds the capability, recipient record, goal,
session, the redacted preview the CLI submitted, its digest and an expiry of 72 hours. The response SHALL be
`202 awaiting_author` with the item id, not a bare `403`. The author decides in the browser: **Allow once** marks the
item so that one grant for exactly that digest can be issued within its expiry; **Always for this goal** also creates a
standing rule; **Not this** closes it. The CLI SHALL keep the payload until the item is decided or expires, then send it
under a grant or drop it. An agent's own request can therefore wait for a person, but can never decide.

When the refusal is because of the **ceiling**, the server SHALL also record an outbox item for the workspace owner: a
request to allow that capability and recipient at the ceiling. The owner's "allow" only widens the ceiling. The author
still decides about their own content, through their own item, which stays open until the ceiling allows it or it expires.

#### Scenario: An agent's request waits for its author

- **WHEN** an agent requests a grant for findings that no consent or rule covers
- **THEN** the server answers `202 awaiting_author` with an outbox item id; the agent keeps working without sharing; the
  author's **Allow once** lets exactly that digest be granted once, and after 72 hours with no decision the item expires
  and the CLI drops the payload

#### Scenario: The ceiling is the reason

- **WHEN** the owner's ceiling has a capability off and the author's agent requests it
- **THEN** the owner gets an item that can only widen the ceiling, and the author's own item stays open until the ceiling
  allows it or it expires

### Requirement: Every transfer is logged for the receipt

Each consumed grant SHALL add a transfer log row: author, workspace, goal, capability, recipient record, time, byte count
and redaction count, never the content. A direct send to a provider SHALL be logged once the payload has left the
machine, even if its redeem later fails, because the provider already has it (ADR 0006, accepted Nov 30). The weekly
receipt lists the author's rows. Undo SHALL delete stored excerpts and findings and remove standing rules. For a vendor
send, undo SHALL say plainly that the request was already sent and can't be recalled, and offer to stop future ones.
Owners see counts per capability and recipient, not other authors' rows.

#### Scenario: A vendor send whose redeem fails is still on the receipt

- **WHEN** a model check is sent to the provider and the redeem returns `409 grant_void`
- **THEN** the answer is discarded and the send still appears on the author's receipt, marked as sent

#### Scenario: Undo on a vendor send

- **WHEN** the author chooses Undo on a model check in the receipt
- **THEN** the receipt says the request was already sent and can't be recalled, and future sends like it are stopped

### Requirement: Released only when switched on

Hosted Align SHALL refuse every grant unless its capability is listed in the server setting `ALIGN_TRANSFER_CAPABILITIES`
(comma-separated, default empty). Mode L SHALL use the same setting with the same empty default. The setting SHALL be
read at start-up only. A refused grant SHALL return `403 capability_not_released`. The founder approves each
capability before it is listed; the decision records that approve tiers 2 to 4 (ADRs 0006, 0007, 0008) name the
capabilities they release.

#### Scenario: Default build

- **WHEN** a hosted server starts without `ALIGN_TRANSFER_CAPABILITIES` and a device asks for an `excerpt` grant
- **THEN** the response is `403 capability_not_released`, no grant row exists, and no excerpt is stored

### Requirement: A person turns consent on

Turning any tier 1 to 4 consent **on**, for a device or a session, SHALL require a browser request from the content's
author (the device's signed-in owner) with a sign-in in the last 15 minutes (`requireRecentSignIn`). A device token SHALL NOT turn a consent
on. A device token MAY turn a consent **off**. Changing a workspace restriction or the decision service address SHALL
also require a recent sign-in, and the decision service address SHALL be a public HTTPS host.

The CLI's `on` commands SHALL print a link to the device page with the choice filled in and SHALL NOT change any state
themselves. When the CLI runs inside an agent (the environment markers `agentMayRead` already recognizes), every `on`
command SHALL refuse with a message naming the person who must approve it. Preview or confirmation codes SHALL NOT be
printed to a non-terminal output.

#### Scenario: An agent tries to enable excerpts

- **WHEN** Claude Code runs `align data-sharing excerpts on` through Bash
- **THEN** the CLI exits non-zero without a request, and a direct `PUT /api/v2/devices/self/data-sharing {tier:4, enabled:true}` with the device token returns `403 consent_requires_person`

### Requirement: Consent changes apply in order

Every consent change SHALL carry the device's consent sequence for that capability, increased by one from the last the
device sent. The server SHALL store the highest sequence it has applied and SHALL ignore a lower or equal one,
returning the current state. Turning a consent off SHALL be accepted at any sequence higher than the last applied,
including after the device's local store is reset (the server returns the next sequence to use).

#### Scenario: A late enable after a newer off

- **WHEN** a device sends off with sequence 8, then an older on with sequence 7 arrives
- **THEN** consent stays off and the response says sequence 8 is current

### Requirement: The server issues one grant per transfer

Before every transfer the CLI SHALL request a grant: `POST /api/v2/workspaces/:ws/grants` with
`{capability, session_key, epoch_id, turn_started_at?, recipient, digest, consent_seq}`, where `digest` is the
SHA-256 of the RFC 8785 canonical JSON of exactly what will be sent and `recipient` is `align`, `workspace` with the
decision service revision, or a provider id.

The server SHALL issue a grant only when, in one transaction: the capability is released; the device is current and not
revoked; the person holds the needed role and owns the session; the session is shared; the tier is not restricted; the
device's consent for the capability is on at `consent_seq` and, for `excerpt`, `model_check` and `suggestion`, the author's
standing rule or an allowed outbox item for exactly this digest matches; the ceiling allows the capability and recipient;
for `workspace` the decision service revision matches; and
the per-capability rules already in local-agent.md hold. It SHALL record the grant with a random 128-bit id, the device,
workspace, session, capability, digest, recipient, the policy revision and consent sequence at issue, an expiry of
60 seconds, and state `issued`. Grants SHALL be rate-limited to 60 per device per minute per workspace.

#### Scenario: Grant bound to the payload

- **WHEN** a grant is issued for one excerpt body and the CLI posts a different body with it
- **THEN** the write is refused with `409 grant_mismatch`, the grant stays `issued` until it expires, and nothing is stored

### Requirement: A write consumes its grant in the same transaction

Every Align write for a capability in the table SHALL carry `Align-Grant: <id>`. In the same transaction as the write,
the server SHALL check that the grant is `issued`, unexpired, for this device, workspace, session and capability, that the
SHA-256 of the received canonical body equals the grant's digest, and that the workspace policy revision and the device's
consent sequence equal those recorded at issue. It SHALL then set the grant to `consumed` with a conditional update that
affects exactly one row, and only then write. Any failed check SHALL roll back the write and return `409` with a reason
from `grant_missing`, `grant_expired`, `grant_used`, `grant_void`, `grant_mismatch`. An identical replay of an
already-consumed grant's write SHALL return the original result without writing again.

#### Scenario: A send delayed across a block

- **WHEN** a grant for named activity is issued, the owner restricts tier 1, then the delayed batch arrives with the grant
- **THEN** the batch is refused with `409 grant_void` and no named activity is stored; the CLI resends the batch without names

### Requirement: A direct send's answer is used only after redemption

For `model_check` and `suggestion`, the CLI SHALL obtain a grant, send the request (no redirects) to the recipient before
the grant expires, and then call `POST /api/v2/grants/:id/redeem` with the digest. The server SHALL apply the same checks
and conditional consume as for a write. The CLI SHALL use the answer only after a `200` from redeem; otherwise it SHALL
discard the answer and anything derived from it. A grant SHALL be redeemed at most once.

#### Scenario: Role removed while the provider answers

- **WHEN** a suggestion grant is issued, the request is sent to the provider, and the person's role is removed before redeem
- **THEN** redeem returns `409 grant_void` and the suggestion is not saved or shown

### Requirement: Any change voids outstanding grants, without holding the change

Each of these SHALL increase the workspace policy revision and set every `issued` grant in the workspace to `void`, in the
same transaction as the change: a tier restriction or model-check block added or removed; the decision service address
changed; a member's role, team or membership changed; a device granted, revoked or its consent changed; a session's state,
device or deletion cutoff changed; a goal's status, title, visibility, owner or team changed; the workspace deleted. No
trigger SHALL abort or delay these changes because transfers are in flight; migration 35's `decision dispatch active`
triggers and `v2_model_send_windows` SHALL be removed.

When the change is a restriction or block, its response SHALL report how many direct-send grants were voided and the latest
of their expiries. The web UI SHALL show the block as confirmed at that time, stating that requests already sent may reach
the recipient but their answers will not be used.

#### Scenario: A device cannot hold off its own revocation

- **WHEN** a device requests grants as fast as the rate limit allows and the owner revokes it
- **THEN** the revocation commits on the first attempt, every grant it holds becomes `void`, and its next request is `401`

## Agent side (CLI) obligations

- Compute the digest from the exact bytes it will send, after all local checks, and request the grant immediately before
  the send. Never reuse a grant, never send without one, and never send after its expiry.
- On any `409 grant_*`, discard the in-flight result; for named activity, resend without names; for findings and excerpts,
  keep them local and report why.
- Keep local consent checks as an early refusal; the server's checks are the authority.
- Replace the preview-code confirmation for excerpts with the browser approval in "A person turns consent on", plus the
  existing per-excerpt preview on a terminal.

## Findings this spec closes

From PR 110's third review (8 serious): late writes across a block (grant void + consume), state overtaken by a late enable
(consent sequence), grants issued while a block drains (no holding triggers; void instead), the stored on/off flag being
overtaken (sequence), answers used after the final permission changed (redeem). Redirect on credential refresh, the bounded-read
excerpt source, the interim-text limit check, and the old-format deletion are **not** closed by this design and are fixed
directly, each with a test.

From the Nov 25 independent review (LIM-2529 comment): agent self-consent (A person turns consent on), no release switch
(Released only when switched on), owner blocked by dispatch triggers (Any change voids...), reusable send permission
(one grant per transfer, consumed with the write), vendor opt-in without preview (consent via browser; per-request grant),
excerpts-off refused after a local reset (server returns the next sequence), decision service changes without recent sign-in
(recent sign-in, public HTTPS host).

## Decided (founder, Nov 25)

1. A grant lives 60 seconds.
2. One grant per batch for named activity and findings; one per item for excerpts and vendor sends.
3. `ALIGN_TRANSFER_CAPABILITIES` applies in Mode L too, default off, and a local operator can enable it.
4. An outbox item expires after 72 hours ("use 72 hours"), and then the CLI drops the payload.
5. A vendor payload that is mostly redactions is refused, not sent with a warning ("keep refusing mostly redacted").

No questions remain open.

## Proposed harness-native amendment (NON-AUTHORITATIVE)

**December 4, 2026 — proposal for review only.** Sean signed off on documenting the design direction, not on a pinned server contract. Nothing in this section supersedes the ratified text above or approves new consent paths, a real-content build, a hosted migration, or activation. The December 3 v3 fixture amendment remains synthetic only. See the [pre-build review and unresolved decisions](../../docs/roadmap/v3-sean-prebuild-review.md).

### Trusted OS decision, scoped to the first same-owner candidate

- A harness/agent can prepare an inert proposal. It cannot invoke the privileged approval operation, attest its own proposal, turn consent on, or authorize broader scope. The candidate OS channel is for narrowly scoped same-owner review decisions; do **not** substitute it for an applicable browser requirement before ratification, or extend it to cross-owner acceptance, receipt rules, owner ceilings, or other consent management by implication.
- An independently trusted verifier issues a versioned challenge with a fresh nonce, challenge ID, verifier audience, issue/expiry times, and current policy revision and consent sequence. Bind the verified person/device, origin and destination harness/session/epoch, exact worktree/revision and selected snapshot or canonical bytes, purpose, permitted actions, named destinations/account/retention, and explicit time, turn and resource limits as applicable. Do not trust caller labels for identity, scope, or checkout.
- The privileged interface must originate authentically and bind the human's explicit decision to the **same statement rendered at decision time**: From, To, Scope, What happens next, limits, destination and retention. Render text/preview as inert data and make the decision accessible. For any one-off exact content decision, locally freeze the canonical post-redaction representation shown to the person; derive the binding from that representation, not an editable source or a summary. Changing the bytes, source revision or statement requires a fresh decision.
- Accept only a verifiable decision from the independently established helper/key and expected invocation, with current principal/device, decision scope, challenge audience, expiry and policy/consent state. Atomically consume it for at most one authority transition; reject signed-but-stale or mismatched decisions, replays, unverifiable binding, rollback, and any unauthorized invocation. Cancel creates no authority and cannot fall back to a standing rule. An agent's chat text, editable config, notification click, terminal exchange, ordinary signature or biometric presence alone is not proof of the displayed decision. Availability of an OS API is not proof of these properties.

### Bounded review, independent egress, and separate return

1. One explicit local approval could open an expiring **read-only, no-tools** lease for one verified owner and device, origin harness/session/epoch, named executor/thread/epoch, workstream/purpose/attempt and lineage, and exact checkout/revision and selected snapshot. A Goal and second person's receipt are not required for a verified same-owner route. Restrict all inputs to approved classes and the bounded snapshot; no live checkout traversal, implicit history or attachments, shell, tools, tests, writes, elevation or delegation. Observe host restrictions and require independent containment before launching anything. Inert local staging is separate and does not run a turn.
2. Pin explicit time, attempted-turn, input/output, runtime and resource ceilings. Recheck binding and authenticated active policy on start, resume, turn and result use. Editable settings propose; they do not activate policy. Refuse unsigned, mismatched, rolled-back or unavailable authority. Finish, expiry, exhaustion, revocation or invalidation closes the affected lease. Changing identity, scope, executor, snapshot, checkout, provider/account/terms or applicable policy requires eligible fresh authority; no silent widening, renewal, fallback, or revival on restart. An uncertain attempt cannot restore budget automatically. Lease revocation stops future authorization; runtime STOP and proof of whole-scope teardown are separate.
3. The lease never confers egress. A **distinct author egress decision**, if ratified, could let an independent issuer authorize eligible turns without repeated human prompts for narrowly defined input sources/classes, recipient/account/retention, purpose and limits. Separately bind that decision to the active lease and policy/consent state; it cannot widen either. A workspace ceiling can only narrow the intersection. A provider turn is unavailable absent current egress authority, independent issuer/verifier, and a broker enforcing the named destination. Neither the agent, an app/device credential, a local approval receipt, nor the hosted relay is that issuer.
4. Construct the **entire** request from approved sources (including system text, prior permitted turn context and the follow-up). Redact before canonicalization/digesting at origin; block unsupported or uncertain content and vendor payloads mostly redactions under the ratified character measure. Never send raw traces or use cloud redaction as a substitute. For **each** outbound turn, issue one fresh short-lived single-use grant bound to the exact frozen canonical body digest and length, verified endpoint/account/retention, actor/device and workspace where applicable, purpose, lease, workstream, attempt/thread/epoch/round, approval, expiry, consent sequence and policy revision. Recheck authority and actual bytes at the broker's final dispatch boundary; atomically reserve the attempt and consume its grant once before allowing an external send. No redirect, altered bytes, routing fallback or grant reuse. A local atomic transition is not a transaction with the provider: distinguish definitely not sent, evidenced sent and unknown; no automatic resend on ambiguity. Reconcile first and require a fresh grant and remaining limits for any eligible new attempt.
5. Log confirmed disclosure even if the response may not be used; record unknown status/usage as unknown. Check current authority and exact attempt binding before accepting or using results. Treat results as untrusted data and discard unauthorized responses and derivatives. Returning any above-metadata result to a cloud-backed origin is **another disclosure**, with its own allowed route, named destination/account/terms, current authority and exact-byte grant and checks; neither the lease nor outbound grant covers it. If unprovable, return only permissible status and offer an independently verified on-device view if available. Content-free receipts distinguish staging, authorization, send/unknown, acceptance, claim/delivery and result use/discard without exposing drafts, raw traces, grant or proof. Keep local-only history local; apply existing privacy and retention constraints to audit, logs, WAL and backups.

### Proposed pre-author envelope and relay ordering

Before author approval the only default is a **local draft**; do not create a remote `pending_consent` row to solicit consent. If coordination metadata is needed, individually review a content-free allowlist (candidate: opaque locally generated correlation ID independent of bytes, verified coarse participant/workspace references, enumerated action and expiry). No metadata field or transport, notification, telemetry or log may leak raw text, excerpts, preview, titles, names/paths of sources, artifact links/identifiers, content-derived digest, or exact byte count. **No allowlist or wire schema is approved here.** This differs from both the ratified preview/digest outbox and the fixture digest/size proposal. Keep the real harness-native route unavailable if it cannot comply with ratified rules; reconcile the changed boundary explicitly before building. Claude Web needs sanctioned bounded export and proven origin/authorship, exact revision and local preview without new disclosure; otherwise it is out of scope.

After the author approves the exact origin-local redacted copy, expose only separately reviewed coordination metadata to the named recipient until receipt is authorized. Author approval and applicable recipient acceptance or eligible scoped Goal receipt rule are independent; a receipt rule never grants author consent, execution, provider or return authority. Under current rules, applicable consent stays recent-browser. Owner ceilings never consent. Bind the relay grant to immutable scoped request/grant lineage, exact bytes, actor/device, recipient and target session/epoch, workspace, purpose/capability, attempt/round where applicable, consent, policy and expiry. Check both principals, bindings, current authority and actual bytes and consume exactly one live grant in the same transaction as enqueueing exactly that payload. Claim checks target/binding, current authority, hold and expiry at the authoritative boundary. Confirmed acceptance, enqueue, claim, delivery, ACK and handback are distinct; none authorizes further execution. Withdrawal, expiry or loss of authority invalidates unused grants and removes undelivered bytes; permissions regaining eligibility never revives cancelled work. A copy already disclosed is not recalled.

### Pause and reconfirmation

Pause blocks new local submissions immediately. Report shared Pause only on authoritative confirmation for the named person/workspace; until reconciled report last known state and uncertainty. Order shared Pause against submission, upload/redemption and claim. Pending, accepted-awaiting-payload and queued-but-unclaimed items are held, retaining their **original** deadlines; no upload, redemption or claim while held. Sender withdrawal and normal expiry, invalidation and cleanup still apply. Pause neither recalls claimed or delivered work nor cancels in-flight provider calls. Current result-use checks remain separate.

Resume permits new eligible work only. Clearing one hold requires a fresh, explicit decision for that exact request and target binding, hold generation and original deadline, using the currently applicable human decision channel. The authoritative transition checks current author and recipient consent (including the prior receipt rule if relied on, otherwise a fresh applicable one-time receipt approval), current memberships/target/opt-in, policy/ceiling, and still-held, nonterminal, unexpired state. A newer Pause, withdrawal, claim, expiry or inconsistent binding refuses the old decision. Reconfirmation is not enqueue, grant reuse or claim; all later steps require their own current checks and any new grant. No replay or revival, including after lost response or reconnect.

### Unresolved enforcement and rollout decisions

RELAY-05 needs database backstops for scoped relations and immutable lineage, single consumable grant, legal transitions and status/payload consistency, with disposable proof of consume/revoke/claim ordering, failed enqueue rollback, cleanup and upgrade/restore. No trigger should hold back policy changes while authority is outstanding. SPEC-001 remains a **separate hosted schema decision**: ordinary startup can apply schema 37 even with relay disabled. Either isolate migration 37 from hosted startup in a separately reviewed release design, or separately approve a schema-only hosted rollout while relay remains hard-off and rollback is proven. There is no decision between options, migration rewrite, migration 38, hosted write, or release here. See the [schema/rollback review](../../docs/roadmap/v3-sean-prebuild-review.md#schema-37-options-and-rollback-spec-001).

## December 4, 2026 amendment: bounded same-owner v3

Sean's dated disposition and renewed ratification of the **pinned choices** are recorded in the
[December 4 decision record](../../docs/roadmap/v3-pinned-review-packet.md#december-4-2026-decision-record).
This amendment records those choices for the first harness-native v3 candidate only. The earlier proposal and fixture
amendment are retained as historical/rehearsal material, not authority for other behavior. Existing LIM-2529 transfer,
release, outbox and consent requirements remain in force except for the narrowly enumerated decision channel and
pre-author boundary for this new route. The separate go was to record, then build and verify locally; no real transfer,
live provider call, credentials, install, merge, deployment, release, capability activation or schema rollout is approved.

- **Trusted macOS decisions.** The trusted local channel SHALL be available only when the same owner and the device are
  independently verified. It SHALL cover only an explicit scoped local review lease, a distinct bounded author egress
  decision, or fresh reconfirmation for one held same-owner item. Verify the helper and invocation independently of the
  harness; bind the deliberate human decision to the exact rendered scope and, where applicable, preview, under a fresh
  one-use challenge and current policy/consent. Refuse stale, mismatched, replayed or unverifiable decisions; Cancel
  grants nothing. Neither mere presence, an agent, nor a device/app credential is approval. Cross-owner human consent,
  standing rules and owner ceiling decisions remain on their applicable recent-browser routes. A ceiling only narrows.
- **Bounded review lease.** Bind the read-only, no-tools lease to the verified owner/device, origin and executor
  harness/session or thread and epoch, workstream/purpose and attempt lineage, exact checkout/revision and selected
  snapshot, approved input scope, and explicit time, turn and resource limits. No Goal or second person's receipt is
  required for this same-owner lease. No implicit history, shell, tools, live checkout traversal, writes or delegation.
  Recheck current scope and authority at start, resume, each turn and result use; deny when they cannot be verified.
  Expiry, revocation or exhaustion ends future authorization, not necessarily an in-flight runtime. A closed lease
  cannot revive; a wider scope needs a new decision and lease.
- **Separate author egress and grants.** A lease never authorizes egress. Bind the distinct author decision to that lease,
  permitted input classes, purpose and limits, named destination/account/retention and current policy/consent. Redact the
  complete canonicalizable request at origin before freezing, hashing and granting; no raw traces. Each transfer SHALL
  have a fresh, independent, short-lived single-use grant for the exact redacted bytes and their length, bound to the
  applicable actor, destination, attempt, decision and current policy/consent. Recheck authority and the actual bytes at
  the dispatch boundary. Uncertain sends are not retried automatically. A result is untrusted; do not accept or use it
  without the applicable redemption and current-authority checks. Returning above-metadata output to a cloud-backed
  origin needs its own authority and exact-byte grant; otherwise return permissible status only.
- **Provider path.** Use a brokered OpenAI Responses API integration with a dedicated API key, not stock Codex. The
  broker is the sole external send path; no redirect, profile credential or OAuth reuse, direct worker egress, or
  provider/account fallback. This is a choice of integration, not a configured account, a sanctioned live exercise, or
  proof of containment, trusted authorization, or result-use enforcement. Local verification uses a mock and synthetic
  input; no real credential or live request.
- **Pre-author boundary.** For the new route, stage only at the origin before author approval. Do not create a remote
  `pending_consent` row or notification, or disclose text, previews, source names/paths, artifact references, digests or
  exact lengths, including through logs or telemetry. No coordination allowlist or wire schema is approved. Preserve
  existing outbox and consent flows; do not apply a rehearsal envelope to the new route. After author approval, author
  and recipient authority remain independent; a receipt rule permits receipt only. Claude Web is omitted.
- **Held work.** Resume permits new eligible work but does not clear holds or extend deadlines. A held same-owner item
  needs a fresh explicit decision for that live request, target binding, hold generation and original deadline under
  current consent, policy and ceiling. Reconfirmation cannot enqueue, reuse a grant or claim. Cross-owner reconfirmation
  uses the applicable recent-browser channel. A newer Pause, withdrawal, claim or expiry defeats an older decision.
- **Canonical relay and schema.** Develop and check canonical relay and RELAY-05 only locally with disposable databases.
  Recheck current scope and exact bytes, consume the relay grant and enqueue the matching payload atomically, and check
  authority, hold and expiry again at claim. Take no hosted action. Hosted relay stays hard-off; hosted startup SHALL
  enforce schema at most 36, never apply migration 37, and refuse schema 37 or greater without downgrading it. A route
  flag is not a schema cap. This does not authorize rewriting migration history or rolling out a schema change.

No trust is provisioned, independent approval supplied, or runtime evidence established by this text. Leave real paths
unavailable wherever enforcement is unproven. Helper identity/provisioning and lifecycle, exact provider configuration
and terms, broker dispatch/redemption and result-use protocol, any permitted relay fields and exact claim boundary,
RELAY-05 database design/proof and SPEC-001 startup/rollback proof remain open where not fixed above. The newly authored
contract and any material implementation choices need their own pinned review and disposition; do not infer those from
Sean's decision on the earlier inputs.

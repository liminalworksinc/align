---
name: Transfer authorization
summary: The server authorizes every transfer above metadata once, for exactly what is sent - a server-issued, single-use grant bound to a digest, consent only by a person in the browser, standing rules, the author's outbox, owner ceiling presets and the weekly receipt.
kind: area
---

# Transfer authorization (LIM-2529)

Status: **Ratified by the founder, Wed Nov 25, 2026** ("1. yes with hooks 2. yes 3. yes diagnose", relayed by the
reconciliation session), with the hooks below. Sean's review of the server half comes before any build. Merging, building,
deploying and releasing each need a separate go. It replaces the dispatch-window mechanism added by PRs 104, 107, 108
and 110 (migration 35's `v2_model_send_windows` and its blocking triggers) and closes the findings listed in
[Findings this spec closes](#findings-this-spec-closes). Part of it is built, with nothing released:
[What is built](#what-is-built).

Ownership is split into experience and enforcement (founder ruling, Nov 25, 2026, "yes send the re-cut"). This spec is
the single contract between the two sides, and a change to it needs the founder's ratification again.

| Side | Owner | Covers |
| --- | --- | --- |
| **Experience** (everything an agent or a person sees) | The founder, with the audit build lane | The CLI asking for permission and carrying on without sharing; human-presence handling; on-machine secret redaction before vendor sends; the outbox (author and owner items, 72-hour expiry); the goal's "visible to" line and "Always for this goal" rules; owner ceiling presets; the weekly receipt with undo; adversarial tests proving an agent cannot approve itself. Reviewed by the founder against her mock |
| **Enforcement** | The founder authors it; Sean reviews after Dec 9 (founder ruling, Dec 2, 2026, "i write he review"; replaces "Sean" from Nov 25) | Issuing grants and consuming them in the same transaction as the write; voiding them on any policy change, with migration 35's blocking triggers removed; consent sequence numbers; the default-off release capability list; recent-sign-in checks on consent routes |

Each side is reviewed by someone who did not write it. Sean reviews the server-facing contract of the experience work;
an independent reviewer covers the rest. No build starts until Sean has reviewed this spec's server half.

## v3 amendment (2026-12-03, local integration branch)

**Status: user-directed local implementation and synthetic verification.** This amendment does not record Sean’s server-half review or renewed founder ratification. The rules above still govern any real transfer and production adoption. Merge, deployment, and release each remain separate decisions.

- **Same-owner handoff:** A trusted local operator approves an exact workstream, executor, thread binding, repo revision, round, and request digest. The Codex App Server adapter may start or resume that thread under the approved session profile. A local process is not a local model: submitting above-metadata input to a provider is a separate transfer, including when both harnesses run on the same machine. Without the corresponding transfer authority, the adapter must not start the turn. Never forward raw traces.
- **Relay:** Opt-in clients may propose work and poll metadata under `coordination:relay`. A proposal never authorizes delivery or execution. The scope does not widen workspace membership, device binding, owner ceilings, or transfer rights. Keep the capability default-off outside isolated tests. Migration 37 is the proposed local test schema, not a release gate override.
- **Grant before content:** A cross-owner proposal in `pending_consent` holds only scoped metadata, the exact SHA-256 digest, and byte count; `payload_json` is null. Redact at the source before hashing. Subject to its policy, the author or a valid author rule must authorize the exact redacted bytes independently of recipient acceptance. Bytes remain at the source while either authorization is missing. No author consent, owner ceiling override, or provider grant follows from recipient acceptance, even when a recipient standing rule applies.
- **Browser consent:** Only the recipient in a recently authenticated browser session can Accept, Deny, or manage their standing rules. Agents and MCP bearer tokens cannot take these actions. Deny creates no grant. Accept can record recipient approval and issue a grant without bytes; an accepted item awaiting upload is not deliverable. An eligible standing rule can substitute for the recipient click, not author approval. Same-owner hosted content still requires an explicit egress grant.
- **Atomic delivery eligibility:** Issue or validate a single-use grant bound to the exact bytes, sender, recipient, target session and epoch, purpose, policy revision, and expiry. Recheck current memberships, opt-in, author authority, recipient acceptance or rule, and the policy revision when redeeming. Consume the grant in the same transaction as persisting the exact redacted bytes and marking them deliverable. Revoking consent, withdrawing an opt-in, or changing policy invalidates outstanding grants and prevents pending delivery under stale authority. Never imply that already delivered bytes can be recalled. A delivered message is untrusted data, not execution authority.

## What is built

As of December 22, 2026, not reviewed yet. Nothing is released: `ALIGN_TRANSFER_CAPABILITIES` is empty by default, and
hosted Align refuses to start with it set.

- **Built:** the release switch on every route; consent turned on only by the person in the browser, with a recent
  sign-in; grants for `activity_names`, `finding` and `excerpt`, bound to the digest and used up with the write; every
  listed change voiding unused grants without waiting (migration 44, which drops migration 35's windows and triggers
  and turns every earlier choice off); the refusal of every direct send for `model_check` and `suggestion`, listed or not
  (`403 author_decision_required`), with the redemption that voids a permission after a change, accepts it for one answer
  and only for the recipient it names; file names off again on every new share, and every choice off after a removal; a
  finding's used grant deleted with the finding.
- **Not built:** the outbox, "allow once", standing rules and owner ceiling presets; the transfer log, the weekly receipt
  and undo; the author's browser decision for each excerpt; digests, on-machine redaction and author decisions for
  `model_check` and `suggestion` (so nothing issues their permission); the consent sequence for findings and file names (only excerpts carry one);
  findings of one batch landing together; the vendor suggestion recipients are still there.
- **Until those exist:** do not list `excerpt` on a server people rely on, and expect nothing from listing `model_check` or `suggestion`. For `excerpt`,
  one approval in the browser covers every later excerpt from that device, so a program holding the device's sign-in
  could share one.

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

### Requirement: Known secret formats are removed on the machine before any vendor send (P0)

Before computing the digest for a `model_check` or `suggestion` to any recipient other than Align, the CLI SHALL redact
known secret formats from the payload on the machine. That covers token formats, private keys, a value written beside a
name that says secret, and high-entropy strings, replaced by `[redacted]`. There is one filter for every request
Align sends to a model: a check, a goal suggestion with its prompt, branch, repository alias and goal titles, a review and
a change all pass `redactForEgress`. The digest, the request and the preview SHALL all be the redacted text. The outbox and the
receipt SHALL state "Known secret formats are removed on this computer first" and the number of redactions. No filter
finds every secret, so no text SHALL promise that all of them are removed. A payload that is mostly redactions (more than
half its characters) SHALL NOT be sent. Redaction SHALL have its own test corpus, and a missed pattern is a release
blocker.

#### Scenario: A key in the prompt is removed before the digest

- **WHEN** a session's first prompt contains an API key and an email address, and its author allowed a model check
- **THEN** the CLI replaces both with `[redacted]` before computing the digest, the request carries the redacted text, and
  the outbox and receipt say "Known secret formats are removed on this computer first" with the count

#### Scenario: A goal suggestion and a limit check pass the same filter

- **WHEN** a person allowed goal suggestions or limit checks, and the prompt, the branch, the repository alias, a goal's
  title, the reply or the wording of a limit holds a password beside its name (tests `redact` "a goal suggestion filters
  the prompt, the repository alias, the branch and the goal titles" and "a limit check filters the reply and the wording
  of the limits")
- **THEN** the request to the model holds `[redacted]` in its place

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

Typed in a session, `::align share --signals` and `::align share --dir --signals` SHALL turn work signals on only where
Align can tell that a person is typing, as the terminal command requires a person. Elsewhere, including in Codex, they
SHALL change nothing and name the terminal command. Sharing without work signals, existing shares and folder rules, and
turning work signals off SHALL work as before.

When this machine allows file names for a shared session and the server refused their grant at the last try, `align sync`,
`align status` and `align data-sharing` SHALL say for how many sessions, and name the page where the person turns them
on, or that this server does not take file names. A person who turned them off on this machine is told nothing.

#### Scenario: An agent tries to enable excerpts

- **WHEN** Claude Code runs `align data-sharing excerpts on` through Bash
- **THEN** the CLI exits non-zero without a request, and a direct `PUT /api/v2/devices/self/data-sharing {tier:4, enabled:true}` with the device token returns `403 consent_requires_person`

#### Scenario: File names allowed on the computer and not on the web

- **WHEN** a session is shared with `--signals`, its person has not pressed **Share file names**, and the agent edits a file
- **THEN** the edit goes up without its name, and the three commands say so and name the Agents page, until the person presses it (`packages/align-agent/test/e2e.test.ts` "file names allowed on this computer and not taken by the server")

#### Scenario: Work signals from chat in a session a program started

- **WHEN** a person previews `::align share --signals` in Claude Code, and a program-run session of it then types the confirmation, or a Codex session types `::align share --dir --signals`
- **THEN** each reply says nothing changed and names the terminal command, no share or folder rule is saved, and `::align share confirm` without `--signals` still shares the session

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
already-consumed grant's write SHALL return the original result without writing again. A finding's consumed grant SHALL
keep only the finding's id, and SHALL be deleted with the finding and when its session stops, so a deleted finding is
never returned.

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

## Decided (founder, Dec 2, 2026)

Answers to the five product questions raised while planning enforcement (plan reviewed against main `b1757f3`). Where the
requirements above differ, these govern; enforcement PR 1 reconciles the text.

1. **Excerpt preview.** Align may hold an author-only preview so the author can review from another device ("Align may
   hold an author-only preview so they can review from another device"). Uploading that preview is itself a transfer to
   Align, so it is a named exception: only the redacted excerpt, visible to its author alone (never readers, the owner,
   or an agent), deleted when the item is approved, declined or expires, and used for nothing else.
2. **Findings.** All findings in a batch land together ("All findings land together."). Readers see a batch only when every
   finding in it is accepted; nothing partial is visible if authorization changes midway.
3. **Vendor receipt.** "Authorized, delivery unknown" is an acceptable receipt line when delivery cannot be confirmed,
   labelled honestly. The CLI never resends automatically.
4. **Allow once.** With device sharing off, the author may approve just that one item; the setting stays off. Every other
   check still applies, and a newer stop wins.
5. **Regulated.** When the Regulated preset blocks a request, the agent may create a request to the owner to change the
   preset. Only the owner's recently signed-in browser may change it, the agent can never change it, and the author's item
   waits for the owner. Widening the ceiling sends nothing by itself.

Answered (founder, Dec 4, 2026), as recorded that day. Where a later item below differs, it says so:

- **Vendor sends may use Liminal's own provider account, through Align, disclosed** ("Align relays, disclosed").
  Liminal's provider key never goes to a device. The device sends Align the already redacted, digest-bound payload, and
  Align forwards it to the named provider under the same single-use grant. The preview and the receipt say plainly that
  Align forwards it. Align does not store or log the forwarded prompt or the answer beyond what the receipt records.
  Bring-your-own key stays available and sends directly. (See item 6.)
- **Server-held excerpt previews live outside backed-up storage** ("Store outside backups"), so deleting a preview on
  approval, decline or the 72-hour expiry really deletes it. (See item 7.)
- **Existing testers approve again** ("Yes, approve again"). No legacy consent flag, OAuth scope or demo outbox decision
  becomes a standing rule or authority under this spec. (See item 8; migration 44 turns every earlier choice off.)

Settled (founder, Dec 7, 2026):

6. **Vendor model checks: three tiers (founder ruling, Dec 11, 2026; supersedes the Dec 7 text below).**
   - **Default: the person's own coding agent, on their machine.** The CLI starts a fresh, separate session of the agent
     the person already uses (Claude Code or Codex) to run the check. No key and no Liminal cost; Align's server never sees
     the words. When both agents are installed, the check runs on the other provider (cross-check); otherwise it is
     labelled "independent session", never presented as an independent model.
   - **Upgrade: bring your own key.** Pasted once, kept in the OS keychain, sent directly from the device to the provider.
   - **Managed: Liminal's account, relayed by Align, disclosed.** The owner turns it on; the preview and every receipt line
     say Align relays the redacted prompt; off under the Regulated preset. (Her Dec 4 answer, "Align relays, disclosed".)
   - **Terms gate on the default (founder ruling, Dec 11, "Safe split").** Anthropic's published terms
     (`code.claude.com/docs/en/legal-and-compliance.md`, read Dec 11) forbid third parties to "route requests through Free,
     Pro, Max, or Ultra plan credentials on behalf of their users" and allow an end user "signing in to the unmodified
     Claude Code binary with their own Claude subscription"; they do not say whether a tool starting the user's own
     `claude -p` is routing. So: the default runs automatically only when the person's agent authenticates with an API key
     or a third-party inference provider credential. On a subscription login, Align shows the exact check command for the
     person to run themselves on their machine, or offers BYOK. Anthropic is asked in parallel; automatic subscription use
     waits for its answer. OpenAI's terms for Codex (checked Dec 11) do not clearly address this case either, so Codex
     is gated the same way.

   *Superseded Dec 11. Recorded Dec 7 as "Vendor provider accounts (BYOK-only for Free and Team). Vendor sends SHALL NOT
   use Liminal's own provider account for Free or Team tiers; Align does not relay redacted prompts through a server LLM
   proxy. Any managed enterprise proxy is deferred to post-Series A Enterprise if demanded." It differed from her Dec 4
   answer and ADR 0007; its source has been asked about (Dec 11).*
7. **Open: conflicts with the founder's Dec 4 answer, needs her ruling.** On Dec 4 she chose "Store outside backups" for
   a server-held excerpt preview. The text below (recorded Dec 7; its source has been asked about) says previews never
   live on the server. Until she rules, no server-held preview is built, which satisfies both.
   **Server-held author previews and volume snapshots.** Align SHALL NOT store unencrypted author previews on the server
   volume (including the 7-day Fly volume snapshot window). Previews stay strictly local on the author's computer (as
   migration 38 live relay does for `v3_handoffs`); if cross-device author preview is ever enabled later, each preview
   must be encrypted with a per-item random DEK kept only in memory or KMS-shredded on delete or expiry so cryptographic
   erasure holds independently of volume snapshots.
8. **Existing testers re-approval.** Launch of `app.align.dev` starts from a clean slate: all users give fresh explicit
   consent on the production deployment, and no legacy prototype consent rows are carried over. (Consistent with her Dec 4
   answer "Yes, approve again".)

## Proposed harness-native amendment (NON-AUTHORITATIVE)

**December 4, 2026 (proposal for review only).** Sean signed off on documenting the design direction, not on a pinned server contract. Nothing in this section supersedes the ratified text above or approves new consent paths, a real-content build, a hosted migration, or activation. The December 3 v3 fixture amendment remains synthetic only. See the [pre-build review and unresolved decisions](../../docs/history/v3-review/v3-sean-prebuild-review.md).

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

RELAY-05 needs database backstops for scoped relations and immutable lineage, single consumable grant, legal transitions and status/payload consistency, with disposable proof of consume/revoke/claim ordering, failed enqueue rollback, cleanup and upgrade/restore. No trigger should hold back policy changes while authority is outstanding. SPEC-001 remains a **separate hosted schema decision**: ordinary startup can apply schema 37 even with relay disabled. Either isolate migration 37 from hosted startup in a separately reviewed release design, or separately approve a schema-only hosted rollout while relay remains hard-off and rollback is proven. There is no decision between options, migration rewrite, migration 38, hosted write, or release here. See the [schema/rollback review](../../docs/history/v3-review/v3-sean-prebuild-review.md#schema-37-options-and-rollback-spec-001).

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

## December 4, 2026 amendment: live review, change and requests between people

**Status: user-directed local build, verified locally.** Later on December 4 Sean directed that v3 be made code complete
on real content: a same-owner review, changes to the local repository with undo, and requests between two people. For
this build every reviewer's sign-off was assumed, and a dedicated provider key was supplied for opt-in live checks with
the cheapest model. This amendment records what that build does, after a review of the first build found gaps that
were then closed: what a signed decision is held to, who may turn v3 on, where the hook rules are decided, which
folder a session may ask about, and which session a person's words may reach. For the live path it replaces the parts of the bounded
same-owner amendment named below. The fixture and rehearsal modules stay as test doubles. Push, pull requests, merge,
deployment, raising the hosted schema cap, enabling requests between people on a hosted server, and the first
`align v3 on` on a real profile each still need their own decision.

The friction budget is part of this contract: one approval window per repository, one per person and direction, one
tool call per ask, and no setting after `align v3 on`.

### What this replaces

- **Per-lease approval becomes a rule.** The first ask in a repository shows one window. "Always for this repo" creates
  a standing rule signed by the Mac's approval key; "Allow once" covers that one ask; Cancel creates nothing. Later asks
  under a valid rule show no window.
- **"No tools, no writes" becomes two paths.** A review still has no tools and runs in the daemon. A change runs the
  executor in a sealed container, and its only product is a checked patch.
- **Provider path.** The live transport posts to `https://api.openai.com/v1/responses` with a dedicated key. The owned
  mock remains the test transport. Live checks are opt-in and use the cheapest model.
- **Trusted macOS decisions cover a person.** The same approval key signs a rule for one person, one workspace and one
  direction. Its public half is registered with the server only after its owner confirms it in a recently signed-in
  browser session.
- **Schema.** The live relay's tables are migration 38. Migration 37 is unchanged. Ordinary startup still stops at 36.

### Requirement: One command turns it on, and off

`align v3 on` SHALL enroll the approval key, take the provider key once (a file, the environment, or a hidden prompt)
and store it with mode 0600, check the key with one small fixed request that carries no code, choose the first model the
account offers from the shipped list, fetch the container image, and write the switch last so a failed setup leaves v3
off. When the computer is signed in to an Align server it SHALL also turn requests between people on, unless
`--no-requests` is given. `align v3 off` SHALL remove the switch first, end every rule, stop containers, end each
person's rule on the server, and keep the record of what was sent. It keeps the provider key and approval key unless
`--forget-keys` is given. With v3 off the tool catalog is unchanged and nothing is written. A coding app that still
calls one of the tools is told that Align is off and that the person can turn it on.

`align v3 off` SHALL also end the approvals that are open, whether or not there was a rule to end, and the person's
rules that were given in a browser, in every workspace this computer is signed in to. It SHALL say that Align is off
before it asks the server anything, and that permissions ended on the server only when the server confirmed it.
Otherwise it says which may still stand and the page to end them on. The computer SHALL remember the workspaces the
server has not confirmed. The next `align off`, `align permissions`, `align permissions remove` and `align on`, and
the background service while it runs, SHALL ask the server again, and each command names what is still open. Until the
server has confirmed all of it, `align on` SHALL leave requests between people off, so that no old permission comes
back into force. `align off` SHALL also say how many requests that were still open the server declined or withdrew.

Turning v3 on takes a person at the Mac. The first time, the window is the one that creates the approval key. Later,
when the key exists and v3 is off, `align v3 on` shows a window that the key signs. The provider key is stored and the
switch is written only after that window is approved: closed, run out or not shown, it changes nothing.

Each check of the provider key leaves this machine, so each is recorded as a transfer before its first byte is
written, with the model it tried, the outcome, and tokens and cost when the provider reports them. When the record
cannot be written, nothing is sent.

Shipped defaults: a daily limit of $5, 512 KB of input per request, 20 turns and 30 minutes per conversation, 20 model
steps and 10 minutes per change. A model with no price row is costed at the highest shipped rate.

#### Scenario: First review after setup

- **WHEN** a person runs `align v3 on` in a new Align home and then asks their coding app for a review
- **THEN** the review needs no further setting and shows exactly one window

#### Scenario: Align is turned off while an approval is open

- **WHEN** a person with no saved permission turns Align off and then answers an approval that was already open
  (`test/supervision/v3-cli.test.ts`, "after `align off` nothing is sent, also under an approval that was open with no
  saved permission to end")
- **THEN** the answer is refused and nothing is sent, also when Align was turned on again in between

#### Scenario: A permission was given in the browser

- **WHEN** a person who pressed "Always allow" on a page runs `align permissions`, `align permissions remove` or
  `align off` (`test/supervision/v3-cli.test.ts`, "permissions given in the browser are listed as such, and `remove`,
  `remove --all` and `off` end them on the server")
- **THEN** the list says that it was given in the browser, and each of the others ends it on the server

#### Scenario: The server does not confirm that a permission ended

- **WHEN** the server cannot be reached or still lists a rule after `align off` (`test/supervision/v3-cli.test.ts`, "a
  permission is said to have ended on the Align server only when the server confirmed it")
- **THEN** the command does not say that it ended there, and names what may still stand and where to end it

#### Scenario: The server is away while Align is turned off

- **WHEN** `align off` gets no answer from the server, and `align permissions`, `align permissions remove`, `align off`
  or `align on` is run later (`test/supervision/v3-cli.test.ts`, "what `align off` could not end on the Align server is
  remembered, named and ended once the server answers"), or only the service runs
  (`test/supervision/v3-daemon-tick.test.ts`, "the service finishes an `align off` that the Align server did not
  confirm, while Align stays off")
- **THEN** what is still open is named until the server answers, is ended then, and no coding app can send under it in
  between, also after `align on`

### Requirement: A rule is one signed decision, checked on every use

The window SHALL show the text the decision signs: the repository, what the executor may do, the provider host and
path, account label, model and retention, which coding apps results return to, today's limit, and the size of the first
request. About secrets it says "Known secret formats are removed on this computer. Check the exact text for others." When
the rule allows changes it also says that the model chooses which files it reads, in up to how many requests, and that
named paths limit edits only. The rule binds the owner's approval key, the repository identity, the
destination, a fingerprint of the provider key, the allowed actions, the change scope and the policy revision. The
daemon SHALL verify the signature and bindings on every ask. A change of provider, account label, retention or model,
or a replaced provider key, suspends the rule until the window is shown again. The fingerprint is checked once more
against the key in the request at the moment it is written. `align v3 revoke`, `align v3 off` and a new approval key end rules at once. No rule widens by itself, and no
tool argument, model output or received request can create one.

Each window is a challenge with a nonce, a 120 second expiry and the hash of the statement. The nonce is SHA-256 over
a random salt and the exact content that comes with the statement, so a decision also names the content that was
issued, in the fields that every released server and helper already accepts. The signed fields SHALL stay as they
are: a server refuses a decision with a field it does not know. The id is derived, not
random: SHA-256 over the nonce, over what the decision is for, and over the one request it answers when there is one.
What a decision is for is a rule's kind, subject and binding, or a limit and its amount, or the pause it lifts. The
helper signs canonical JSON of the decision, which carries that id. A signed decision moved to another repository,
destination, person, amount or request no longer matches its own id, and "Allow once" covers the exact request that
was shown and no other. The Align server computes the same value for a person rule. The daemon SHALL refuse a stale,
replayed, edited, moved or wrong-key decision and SHALL consume the challenge in the transaction that creates the
rule. The kinds of decision are `enroll`, `repo_rule`, `person_rule`, `raise_limit`, `scope`, `resume` and `relax`
(Mission Control's commands that loosen a lock). An enrollment is signed only by the key it creates, and the helper
never lets a key already in use sign one.

An approval that sends something to a person (a message, a request, a link, or the release of one of the person's own
paused requests) SHALL show the exact text and files that will leave, with secrets removed, beside the kind, the size
and the summary. An approval of a model request shows its exact content the same way. In a terminal, content of up to
40 lines is printed with the question, and longer content is printed when the person types `v`. The kind, the size, the
file names and the summary of a request to a person SHALL be printed with the question at any length. Each row of the
content SHALL start with a mark, a row that Align breaks to fit the terminal included, so that no text in a file reads
as a line of the approval. The window on a Mac shows the content under "View exact content". Both leave out what a
terminal would obey and say how many characters nobody would see.

The window SHALL come up within 500 ms of the request and in front. A request builds its snapshot and chooses its
files before the first window, because the window states the size of the first request and "Allow once" binds the
exact request. The window program reports when it put its window in front, and `align v3 status` shows the time from
the request for the last window, so the figure can be read after any real window. See the verification status for
what was measured.

Work nobody asked for at the keyboard never opens a window. It runs only under a standing rule that already covers it.

A background service on Linux or over SSH has no terminal to ask in. With a software approval key, a tool call that
needs an approval there SHALL wait for `align approve <id>` in the person's own terminal, and the call SHALL return at
once with that command so the coding app can tell the person. The service leaves the challenge in a file (0600) in a
folder of its own (0700). The command SHALL show it only when it is the unexpired, unused challenge this store issued,
under the current policy revision and with the statement whose hash the store recorded. It shows the same statement as
the approval in a terminal, and asks for the same confirmation code and the passphrase. A program of the same user can
write the file, so the terminal makes the nonce again from the salt and the content it is about to show, and SHALL
refuse when it is another one. An answer whose nonce the service did not issue SHALL be refused. The signed answer is accepted only through the checks above, so the folder carries messages and gives
no authority. The 120 second expiry does not
change. A cancel, the end of that time, or an answer that does not verify approves nothing, and both files are removed.
Only an approval a tool call waits for is handed over. Creating an approval key, and work in the background, never are.
A Touch ID key is asked for only in its window on the Mac. An approval that needs a terminal where there is none is
refused with that reason, and says to run the command in a terminal.

A shell that carries the mark of Claude Code, Codex, Cursor, Gemini, OpenCode or Antigravity SHALL NOT answer an
approval or be asked for the passphrase, and the hook rules refuse `align approve` to an agent. A program can remove a
mark from its own environment and give itself a terminal, so the passphrase, which only the person has, is what keeps
an agent from signing.

An enrollment states which kind of key it creates: a Touch ID key in the Mac's secure hardware, a passkey, or a
software key in a file under a passphrase. The text for the Touch ID key is unchanged.

#### Scenario: The service has no terminal

- **WHEN** a review on a Linux machine needs an approval and the person runs `align approve <id>` in their own terminal
- **THEN** they see the statement the service asked about, sign it there with their passphrase, and the waiting review
  goes on

#### Scenario: A server that was deployed before this release

- **WHEN** two people sign in with the real CLI, turn Align on with a software key in a terminal, and send a message, a
  review and a link to someone new, and answer a received request (`scripts/test-agent-live.mjs`, the checks named
  "approvals: ...", against a real server; `test/supervision/v3-tty-helper.test.ts`, "ttySoftwareHelper prompts on TTY
  with 6-char code, views sanitized detail, encrypts key, and signs v2 Ed25519 decisions", for the list of fields)
- **THEN** the server takes each signature, and every decision holds exactly the fields that released servers accept

#### Scenario: The content changes on its way to the terminal

- **WHEN** a program rewrites the content of a waiting approval (`test/supervision/v3-tty-helper.test.ts`,
  "ttySoftwareHelper neither shows nor signs content that the challenge was not issued with";
  `test/supervision/v3-approval-handoff.test.ts`, "exact content that was changed or removed in the waiting file is not
  shown, and an answer to it approves nothing")
- **THEN** it is neither shown nor signed, and nothing is sent

#### Scenario: A file imitates the approval

- **WHEN** a file in a request holds lines such as "Choices:" and "Confirmation code:", escape codes and invisible
  characters, or a request is too long to print with the question (`test/supervision/v3-tty-helper.test.ts`, "no line
  of a request passes for a line of the approval, and the approval counts the characters it does not show" and
  "ttySoftwareHelper prints short content with the question, and long content when it is asked for")
- **THEN** each of its rows starts with a mark, the approval counts the characters it does not show, and the size and
  the file names are on the screen before anything is typed

#### Scenario: A message is approved

- **WHEN** a coding app asks to send a message to a person (`test/supervision/v3-relay-fixes.test.ts`, "a window about
  one request names that request, and shows a sender the exact text that leaves"; `test/supervision/v3-links.test.ts`,
  "the approval of a link shows its exact text and files, and what the server and anyone with the link can read at
  once")
- **THEN** the approval shows the words themselves, with secrets removed, before anything is signed. For a link it says
  which of them the server gets at once and anyone who has the link can read

#### Scenario: The server refuses an approval

- **WHEN** a person runs `align approve <id>` and the server does not take the approval
  (`test/supervision/v3-cli.test.ts`, "`align approve` prints why the server refused an approval and ends with an error")
- **THEN** the command prints the server's reason and exits 1

#### Scenario: A request ends while its approval is open

- **WHEN** the sender takes a request back, another terminal answers it, or Align is turned off, and the person then
  answers the approval that was still open (`test/supervision/v3-cli.test.ts`, "an answer to a request that ended while
  the approval was open says how it ended, and does not send the person back to it")
- **THEN** the command says how the request ended and exits 1. `align approve` is named as the next step only for a
  request that may still wait

#### Scenario: A waiting approval is answered by something else

- **WHEN** a program writes an answer that the enrolled approval key did not sign
- **THEN** the request is refused, no rule is created and nothing is sent

#### Scenario: A decision is presented a second time

- **WHEN** a signed decision that already created a rule is presented again
- **THEN** it is refused as used and no second rule is created

#### Scenario: A decision is moved to something else

- **WHEN** a decision signed for one repository, person, amount or request is presented for another
- **THEN** it is refused, because it no longer matches the id it signed

#### Scenario: The provider key is replaced

- **WHEN** the provider key is replaced after a repository was approved
- **THEN** the next ask shows the window again, and nothing is sent with the new key under the old approval

### Requirement: One call does the whole ask

`align_review` and `align_change` SHALL each take the request in one call and return the finished result. The
repository is the one the coding app's session works in: the program a coding app starts to reach Align reports the
folder it was started in, so the agent passes nothing. `cwd` is optional there. Given, it must be inside that folder or
in the same repository, linked worktrees included, and any other folder is refused with `outside_session` before
anything is read. A client that reports no folder must pass an absolute `cwd` and is refused with `folder_unknown`
without one. A call still running after its wait (45 seconds unless the caller asks otherwise)
returns a handle, and `align_wait` returns the rest. A later ask in the same coding app session and repository
continues the same conversation for 30 minutes with a fresh snapshot each time. Remembered turns are compact: the files
are sent again as they are now, not repeated from history, and resent history is at most a quarter of the input limit.

When input exceeds the limit the daemon SHALL keep the uncommitted diff, then files named in the ask, then other files
by relevance, and SHALL say what it left out. Files nobody changed or named share 128 KB per review. A file that is
mostly secrets is left out and listed. The ask fails with `nothing_to_send` only when nothing remains.

#### Scenario: A folder outside the session

- **WHEN** an agent whose session works in one folder passes a `cwd` in another repository
- **THEN** the call is refused with `outside_session`, no file is read and no window is shown

#### Scenario: A call outlasts its wait

- **WHEN** a review is still running when its wait ends
- **THEN** the call returns a handle, and `align_wait` returns the result once

### Requirement: The snapshot is immutable and redacted on the machine

A snapshot SHALL be built with a temporary git index so the person's index, working tree and `HEAD` are untouched. It
honors `.gitignore` and never includes binaries, files over 256 KB, symlinks that leave the repository, submodules, or
deny-listed paths:

- `.env*`, `*.env`, `.dev.vars` and `env.production`, key files, Terraform state and variables, `wg0.conf`, `*.ovpn`, and
  everything in `.aws`, `.ssh`, `.gnupg`, `.kube`, `.oci`, `.snowflake`, `.password-store` and the like;
- the credential files of common tools: `.npmrc`, `.netrc`, `.pypirc`, `pip.conf`, `.git-credentials`, `gh/hosts.yml`,
  `.pgpass`, `.htpasswd`, `.dockercfg`, `.docker/config.json`, `.my.cnf`, `.vault-token`, `.terraformrc`, `.s3cfg`, `.boto`,
  `rclone.conf`, `kubeconfig`, `.vscode/sftp.json`, FileZilla's site lists, and three names that others use too, so they
  count only in place: `settings.xml` at the top or in `.m2`, `auth.json` at the top or in a folder that starts with a
  dot, and `NuGet.Config` in `.nuget`;
- files named for what they hold: `secrets`, `credentials` and `passwords` files, also with one environment or one app in
  the name (`secrets.prod.yaml`, `db-secret.yaml`), `api_key.txt`, `token.json`, `*.key.txt`, `deploy_key`, vault password
  files, recovery codes, service account, OAuth client and cloud key JSON, and the data files of a folder called
  `secrets`;
- the settings files of frameworks that carry passwords: `config/database.yml`, `wp-config.php`, `config.inc.php`,
  `key.properties`, `local.settings.json` and `appsettings.Production.json`;
- shell and database client histories, such as `.bash_history` and `.psql_history`;
- a copy of any of them, such as `.npmrc.bak` or `credentials.json~`.

`isDenyListed` in `packages/align-agent/src/supervision/v3/snapshot/git.ts` holds the whole list. `.env.example`,
`.env.sample`, `secrets.example.yaml`, a translation such as `locales/en/passwords.json` and the source code of a package
called `secrets` are not on it.

A deny-listed file SHALL be kept back wherever its text could travel. It is not sent as a file, also when a request
names it. The diff against the last commit never shows it: not as a change, and not as a deletion or a rename when the
person deleted it, renamed it, or replaced its folder with a file, because the last commit still holds its text. A
request about named paths works on the same tree as any other, and no file that tree leaves out is shown as deleted. A
deny-listed file is never read into Align's cache: not the file in the folder and not the version that is staged. The
rule goes by the name. A file that held credentials and now has an ordinary name is sent like any other file, with
known secret formats removed.

A path that a review or a change names and that is not sent SHALL NOT be passed over in silence. The result of a review
lists it with the reason (`deny_list`, `binary`, `ignored_by_git`, `outside_repository`, `not_found` and the like), and the
window counts it among the files left out unless it does not exist. When nothing that a review names can be sent, the
refusal gives each path with its reason in words. A change goes on without the file: the model is told which named paths
are not in its copy and why, and the result says the same. A path that does not exist is not reported for a change,
because it can be the file to add.

A repeat request on unchanged files costs no rebuild. Which files of a tree are sent depends on the tree and the rules
alone, so that answer is kept beside the repository's cached objects, under a digest of the tree's full listing and
the rules in force, and read back when both are the same. After an edit only content that no kept answer has seen is
read. Whether the working tree differs from the last commit is worked out fresh every time, and an answer that names a
deny-listed file, or was worked out under other rules, is never used. The first request for a repository copies the
directories of the last commit into the cache as one pack, with no file content, so that only the directories that
hold a change are written.

Every outbound body SHALL be redacted before it is canonicalized, hashed and granted: code, prompts, tool output, a
request to another person, and results returned to a coding app. Redaction covers provider tokens, private keys, JWTs,
secret-named assignments, URLs with credentials, connection strings, email addresses and long high-entropy strings. It
also covers passwords given to a command (`curl -u`, `mysql -p` and the like), `.pgpass` lines, password hashes, a
64-digit hex key passed to a call that says it is a secret, and a secret split over adjacent string literals. A password a
person chose has no shape of its own, so it is found by the name beside it: as an argument (`define('DB_PASSWORD', '...')`,
`os.getenv("DB_PASSWORD", "...")`), as a fallback (`process.env.DB_PASSWORD ?? "..."`), in a name and value pair of JSON,
YAML or Terraform, in a setter, in SQL, in a Kubernetes Secret, after a label such as `**Password:**`, in a comment and in
a sentence. It is also found by its place: under its heading or beside its name in a Markdown table, in a CSV file, an
`INSERT` or a `COPY`, and as the argument of a call or the word of a command or a line of settings that takes a password
there (`mysqli_connect(host, user, "...")`, `jwt.sign(payload, "...")`, `zip -P ...`). Git
hashes, digests and lockfile integrity values stay, and so does code that names a password and holds none:
`password = getPassword()`, `password: string`, `PASSWORD_MIN_LENGTH = 12`, a placeholder. The
planted-secret corpus is a release blocker: at least 200 secrets across every class with zero leaks, and under 2% of
characters removed from clean code. Every rule runs in time linear in the text: 512 KB of the worst input for any one of
them takes under 1.5 seconds of processor time.

#### Scenario: A planted secret

- **WHEN** a tracked file, the prompt and the model's answer each hold a planted secret
- **THEN** none of them appears in the request, in the result, or in anything recorded

#### Scenario: A password a person chose

- **WHEN** a file holds a short password as the default of an environment variable, in a comment, or in a Kubernetes
  Secret (tests `v3-redact` "a password that stands beside its name is redacted ...", "a password that a comment or a
  sentence gives away is redacted ..." and "every value in a Kubernetes Secret is redacted ...")
- **THEN** the value is `[redacted]`, and the name and the code around it stay

#### Scenario: A password under a heading, or in the place where a call takes one

- **WHEN** a README has a table with a column Password, a seed file inserts a user with one, or a script passes one to
  `mysqli_connect` (tests `v3-redact` "a password whose name heads its column or opens its row is redacted ..." and "a
  password that a call or a line of settings takes by its place is redacted")
- **THEN** the value is `[redacted]`, and the headings, the other columns and the other arguments stay

#### Scenario: Code that names a password stays readable

- **WHEN** a file calls `getPassword()`, declares `password: string`, sets `PASSWORD_MIN_LENGTH = 12` or holds a
  placeholder (test `v3-redact` "code that names a password without holding one still reaches the model")
- **THEN** the model reads it unchanged

#### Scenario: A named path that git ignores

- **WHEN** a review names `src/app.ts` and a `.env` that git ignores (test `v3-ask` "every path that was named and not
  sent ...")
- **THEN** the window counts one file left out, the result lists `.env` as `ignored_by_git`, and its text is in no request

#### Scenario: A named path is on the deny list

- **WHEN** a review names only `config/database.yml`, or a change names it beside `src/app.ts` (tests `v3-ask` "when nothing
  that was named can be sent, the refusal names each path with the reason, and nothing leaves" and `v3-change` "a path
  that was named and not shared is named to the model and in the result, with the reason")
- **THEN** the review is refused with that path and the reason, no window is shown and nothing leaves, and the change's
  result names the path and the reason

#### Scenario: A second ask on unchanged files

- **WHEN** a second ask arrives and no file changed since the first
- **THEN** no file is read again, and the person's index, working tree and `HEAD` are as they were

#### Scenario: A credentials file was deleted or renamed

- **WHEN** a committed `.env` is deleted, or renamed to an ordinary name, and a review is asked for
- **THEN** the text it had in the last commit is in no request, and the diff shows no deletion or rename of it

#### Scenario: The folder of a credentials file became a file

- **WHEN** a committed folder holds a `.env`, the folder is replaced by a file of the same name, and a review is asked
  for
- **THEN** the new file is sent, the folder's ordinary files are shown as deleted, and the `.env` is in no request

#### Scenario: Named paths in a repository with a credentials file

- **WHEN** a review names paths and a committed `.env` lies outside them
- **THEN** the request holds the named files and their changes, no file is shown as deleted, and the `.env` is in no
  request and not in the cache

### Requirement: Every transfer has its own grant, and the broker is the only way out

For each model request the daemon SHALL build the entire body, redact it, canonicalize it and issue a single-use grant
bound to the SHA-256 and length of the body, the destination, the rule, the conversation, the step and the policy
revision, with a 60 second expiry. Just before the write the broker SHALL verify the grant and compare the hash and
length to the bytes in hand, and SHALL mark the grant used before writing. A mismatch sends nothing. The transport
uses the system trust store, checks the host name, ignores proxy variables, treats any redirect as a failure, sets
`store` to false and holds the key only inside itself.

Worst-case cost is reserved before a send and settled to actual usage afterward. A send past the daily limit is
refused, and an ask made at the keyboard may show the raise-limit window once. A send with an unknown outcome keeps its
reservation and is not retried automatically. A response is passed on only after redemption against its grant and a
rule that is still valid; otherwise it is discarded and recorded as disclosed and unused.

#### Scenario: One byte differs

- **WHEN** the body in hand differs by one byte from the body its grant was issued for
- **THEN** nothing is sent, and the grant cannot be used again

#### Scenario: The daily limit is reached

- **WHEN** a send would pass today's limit
- **THEN** it is refused, and an ask made at the keyboard shows the raise-limit window once

### Requirement: A change runs sealed, and its only product is a checked patch

During a change the model asks for the files it wants to read, one step at a time, up to the limit of model steps. It can
read every file of the snapshot. `paths` limits which files the change may edit, not which ones the model may read, and
the window, the tool's description and the README SHALL say so.

The executor container SHALL run from an image pinned by digest with no network, a read-only root, all capabilities
dropped, no new privileges, a non-root user, and process, memory and CPU limits. It reaches the model only through the
daemon, over length-prefixed frames whose only request is a model step. Pause, `align v3 off`, expiry and daemon
shutdown stop and remove containers and confirm it with the runtime; an unconfirmed stop is reported and blocks new
changes until cleared.

At the end the daemon diffs the snapshot against the container's copy. It SHALL drop and report any hunk that touches
`.git`, git hooks, settings that make a coding app run commands, submodules, deny-listed files, binaries or a symlink
leaving the repository.

A preview of a change is a git worktree of Align's own. Clearing one up SHALL remove that worktree's record and no
other: Align never runs `git worktree prune` in a person's repository, because that also deletes the record, with its
staged work, of a worktree whose folder is only missing for a while.

- **Clean changes land in the working tree.** When every touched file still matches the snapshot, the daemon writes the
  new contents atomically and records an undo entry. It does not stage, commit, move `HEAD` or touch other files.
- **Anything else lands as a branch.** When a touched file changed since the snapshot, or a branch was asked for, the
  daemon builds `align/<slug>` with git plumbing under the person's git identity, with a commit message that names no
  tool or vendor. The working tree, index and `HEAD` are untouched and the result says why.
- **Every apply can be undone** for 7 days with `align_undo` or `align v3 undo`, when the files still match what Align
  wrote. Otherwise it says which files it could not restore. Each undo takes the newest apply of that repository that
  is still in place, so the next one goes back one more. Files that were changed by hand stay as they are and do not
  keep an earlier apply from being undone.

A branch and its commit are named after the request, or after the sender's summary for a request from a person. Git
cannot hold `align/...` branches beside a branch named `align`, or `Align` on a disk that ignores case. In a repository
that has one, every change SHALL be refused before anything is sent, with the command that renames it: a change that is
meant for the working files may have to end on a branch too. When the daily limit stops a change midway, what
was changed so far SHALL be kept as a branch, and the result says that the limit was reached, how many model requests
were made and what they cost. When no file was changed yet, it says that nothing was kept.

#### Scenario: Another worktree is on a disk that is not mounted

- **WHEN** a change is previewed, or old previews are cleared, while the folder of the person's own worktree is missing
- **THEN** that worktree's record stays, and its branch, `HEAD` and staged work are there when the folder is back

#### Scenario: A file edited since the snapshot

- **WHEN** the executor's patch touches a file the person edited after the ask began
- **THEN** the change lands as a branch, the working tree is untouched, and the result says so

#### Scenario: Two applies are undone one after the other

- **WHEN** Align applied two changes in a repository and the person runs `align undo` twice
  (`test/supervision/v3-land.test.ts`, "undo goes back one apply of this repository at a time, newest first, and entries
  expire after seven days")
- **THEN** the first undo reverses the newer change and the second one the older

#### Scenario: The daily limit is reached in the middle of a change

- **WHEN** a later step of a change is refused by today's limit (`test/supervision/v3-change.test.ts`, "work that reaches
  today's spending limit midway is kept as a branch, and the result says why it stopped")
- **THEN** the files changed so far are on a branch, the working tree is untouched, and the result names the limit and
  the cost

#### Scenario: The repository has a branch named align

- **WHEN** a change is asked for, as a branch or for the working files, in a repository with a branch named `align`, or
  `Align` on a disk that ignores case (`test/supervision/v3-change.test.ts`, "a branch named align is reported before
  anything is sent, because no branch could hold the work")
- **THEN** nothing is sent, and the refusal names the branch and the command that renames it

### Requirement: Results return as untrusted text, quietly, and every transfer is recorded

Review text, diffs and test output return in the tool result under the repository rule, redacted, each with its own
grant bound to the bytes and the coding app session. Model output and anything another person wrote is wrapped as
untrusted text. The first transfer of a coding app session posts one desktop notification; later ones post nothing.

Each grant has a record: time, rule, direction, destination, account label, model, bytes, digest, secrets removed,
outcome (`sent`, `unknown`, `refused`, `discarded`), tokens and cost. The exact redacted bytes are kept on the machine
for 30 days. `align v3 receipt` and `align_receipt` answer "what was sent" with the exact text.

#### Scenario: A person asks what was sent

- **WHEN** a person runs `align v3 receipt --show <sha256>` after a review (`test/supervision/v3-cli.test.ts`, "`align
  receipt --show` and `align sent --show` write the exact bytes, so a saved copy has the SHA-256 of the receipt")
- **THEN** the exact redacted bytes of that transfer are printed and nothing else, so a saved copy has the SHA-256 that
  the record names

### Requirement: The hook redirects and stays out of the way

The hook applies three fixed rules to a coding app's tool calls. Everything else passes untouched.

1. While v3 is on, an attempt to start another coding agent in a shell is answered with "use `align_review` or
   `align_change`".
2. A command or file access that names the directory holding the approval key, the provider key, the rules, the switch
   and the pause is refused. This holds while v3 is off too, once that directory exists.
3. The `align v3` commands that widen what Align may do (`on`, `resume`, `limit`, `approve`, `drafts ... on`), the one
   that prints what was sent (`receipt --show`) and the ones that print what other people wrote (`requests --json`,
   `requests <id>`) are left to the person, in their own terminal.

Every hook client decides the rules itself from the tool call, before it asks the daemon anything, so they hold in
every hook mode and while the daemon is not running. The daemon applies the same check for a client that reads a
denial from it, and records a call that a client denied. The check adds about 3 ms to a hook. The rules read command
lines and paths as text. A command that computes a path at run time is outside what they see, so they stop an agent
that is over-eager, not a program that is hostile. A command that only mentions the closed directory is refused too.

#### Scenario: An agent starts another agent in a shell

- **WHEN** v3 is on and a coding app's shell command starts another coding agent
- **THEN** the command is not run, and the answer names `align_review` and `align_change`

#### Scenario: The daemon is not running

- **WHEN** a tool call names the closed directory while the daemon is stopped
- **THEN** the hook refuses the call by itself

### Requirement: Nothing about a request leaves before its author's rule or approval

`align_send` drafts on the machine, redacts, and proceeds only under the sender's rule for that person or a one-time
approval. Before that the server holds no row, notification or log about the draft. Reading the workspace's member
list comes first; it names no recipient and carries nothing of the draft.

A person rule names the person, the workspace, the direction and the kinds of request. Each side makes its own, in the
native window, and it is registered with the server together with the signed decision. Either side can end it at any
time with `align v3 revoke --person`, which takes effect on the machine at once.

A rule given in a browser exists only on the server. `align permissions` SHALL read it there and list it as given in
the browser. When the server does not answer, or the computer is signed out, the list says that those are missing and
which page shows them. `align permissions remove` ends the rules of both kinds.

#### Scenario: The author has not approved

- **WHEN** a person drafts a request to someone they have no rule for and closes the approval window
- **THEN** the server holds no row, notification or log about that draft

### Requirement: The server holds metadata until both sides agree, then delivers once

A proposal carries the workspace, the recipient, the kind, a summary, the SHA-256, the byte count, an expiry and a
correlation id, and no text. The summary is the one the sender gave, with known secret formats removed. Without one, or when it is
the whole text, Align writes a neutral one from the kind and the size, and the result asks the agent to give one next
time. The sender's window and the result show the summary the other person sees before they accept. The server issues a delivery grant only when the recipient's rule or one-time acceptance
matches. Agents and bearer tokens cannot accept in a browser's place, and a browser cannot use a device route.

Upload is one transaction: recheck both memberships, both opt-ins, both authorities, the hold state and the expiry;
verify digest and length; consume the grant; store the text; mark it deliverable. Any failure stores nothing. Claim is
one transaction too: it rechecks authority, hold and expiry, returns the text once and deletes it. The database
refuses a second use of a grant, a skipped state, a changed sender, recipient, workspace or digest, and text in any
state but deliverable. No trigger blocks a membership or policy change.

An upload that gets no answer may or may not have arrived. The sender's computer SHALL record that try as `unknown`
and SHALL ask the server what changed before it uploads those bytes again, so an upload whose answer was lost is not
made twice. It makes at most five tries, one a pass, and none while the server cannot be asked. When a try is refused
and the try before it got no answer, the computer SHALL NOT withdraw the request on that refusal, because the server
refuses bytes it already holds. The server's next answer settles it: the request is delivered, or it is still waiting
and the next refusal withdraws it. When the server reports that it holds the bytes, the record of the try that
arrived becomes `sent`, also for a request the computer had given up on.

The recipient's daemon holds a long poll. What another person wrote SHALL reach only a coding app session that is
shared with the request's workspace and with no other. A session's workspaces are the one its folder's sharing rule
names, and those of shared sessions working in that folder or below it whose share has not been stopped or failed,
read from the paired agent's records. When those records cannot be read the session counts as shared with a workspace
that is not the request's.

- A session shared with exactly the request's workspace gets the request, once, in its next tool result, and may read
  it with `align_inbox`.
- A session shared with nothing, or one whose client reported no folder, gets a notice that a request is waiting: who
  it is from, the workspace, the kind and the size, with no summary and no text. It may read the request by asking for
  it by id.
- A session shared with another workspace gets the same notice, once, and a read is refused: the listing hides the
  summary and says which workspace the request belongs to.

A reply is a request going the other way with `reply_to` lineage.

The person can read a request without a coding app: `align inbox <id>` prints its text, received or sent, from this
computer, in the person's own terminal and nowhere else. What a terminal would obey is left out of the print, which
says how many characters nobody would see. A request that still waits for an answer says that its text is not here yet,
and shows its summary. The plain list shows each summary only when a person is at the terminal. Requests come to the
computer only while the background service runs and Align is not paused. When that is not so, `align inbox` SHALL say it
first, with the command that changes it, and SHALL NOT say that nobody sent a request.

`align withdraw <id>` and `align decline <id>` end a request that has not arrived. For one that arrived they SHALL say
that it cannot be taken back or declined any more, and exit 1. When the server says that a request is already over, the
command reads from the server how it ended and says that.

**A link** (`align ask`, `/app/h/<token>`) is a request to one email address, in the workspace or not. Its summary is
on the server from the start, for a message that is the whole text, and anyone who has the link can read it. The
approval, the command's answer and the page SHALL say so, and the approval SHALL show the summary. The files stay on
the sender's computer until the link is accepted; from then on the rules above hold, and the server keeps the full
text until a computer of the recipient collects it, 72 hours at most. The sender SHALL be able to list their unanswered
links and take one back, with `align withdraw <id>` or on the inbox page. The command says that the link no longer
works only when the server confirmed it. The sender SHALL hear how a link ended: a decline leaves a request that is
already denied and holds neither text nor summary, so the next poll of the sender's computer reports it, and a link that ran out or was
ended in a browser is reported as that.

The page of a link SHALL say what kind of request it is, who sent it, and where its text is now. After an accept it
says what is left to do on the person's computer: install Align and sign in, turn requests on, or give a computer this
workspace, and start the service that collects requests. A command that the release the page installs does not have is
marked with the version it came after. The inbox page says the same for as long as it is so. Only the invited person learns from the page whether
they are a member already: a member accepts, anyone else accepts and joins.

#### Scenario: After both rules exist

- **WHEN** a person sends a second request to someone who already accepted them
- **THEN** it appears in the other person's next tool result within 10 seconds and neither side sees a window

#### Scenario: A member is removed between acceptance and upload

- **WHEN** the recipient leaves the workspace after accepting
- **THEN** the upload stores nothing and the request is never delivered

#### Scenario: The answer to an upload is lost

- **WHEN** the server stores an upload and its answer does not reach the sender's computer
- **THEN** the computer uploads nothing more, the request is delivered, and the record of that try changes from
  `unknown` to `sent`

#### Scenario: A received request is read in the terminal

- **WHEN** a person runs `align inbox <id>` for a request that arrived (`test/supervision/v3-relay-tools.test.ts`,
  "`align inbox <id>` prints a request's text to the person at the terminal, and to nobody else")
- **THEN** its text is printed, and the same command run by an agent or without a terminal is refused

#### Scenario: A request that arrived is taken back or declined

- **WHEN** the sender runs `align withdraw <id>`, or the recipient `align decline <id>`, for a request that already
  arrived, or the sender took a request back before it is declined (`test/supervision/v3-relay-fixes.test.ts`, "a
  request that arrived is neither taken back nor declined, and an answer that came too late says how it ended")
- **THEN** the command says that it already arrived and exits 1, and in the last case it says that they withdrew it

#### Scenario: A link is taken back

- **WHEN** the sender runs `align withdraw <id>` for a link nobody has answered (`test/supervision/v3-links.test.ts`,
  "`align withdraw` takes back a link nobody has answered, also while Align is paused";
  `scripts/test-v3-handoff-invites.mjs`, "the sender lists and takes back their own links, from a computer and from a
  browser")
- **THEN** the command says that the link no longer works, and opening or accepting it is answered as not found. When
  the server did not confirm it, the command does not say so and exits 1

#### Scenario: A link is declined

- **WHEN** the invited person declines a link (`test/supervision/v3-links.test.ts`, "a link the invited person declines
  says so to the person who made it"; `scripts/test-v3-live-relay-schema.mjs`, "the person who made a link can take it
  back, and hears when it was declined")
- **THEN** the sender's `align inbox` says that it was declined, the server holds no word of it, and the person did not
  join the workspace

#### Scenario: Someone without a computer accepts a link

- **WHEN** a person with no paired computer accepts a link (`scripts/test-v3-handoff-invites.mjs`, "the pages say what
  happened, what the server holds, and what is left to do (Chrome)")
- **THEN** the page shows how to install Align, sign in, turn requests on and start the service, and says that the
  server keeps the text until their computer collects it or until the deadline

#### Scenario: The service is not running on the recipient's computer

- **WHEN** a request waits on the server and a person runs `align inbox`, `align inbox <id>` or `align approve <id>`
  while the service is stopped or Align is paused (`test/supervision/v3-relay-tools.test.ts`, "`align inbox` says that
  nothing new is fetched while the service is stopped or Align is paused")
- **THEN** the command says that nothing new is fetched and names `align supervise up` or `align resume`

#### Scenario: An upload arrives after the computer stopped waiting

- **WHEN** a first try arrives late and a second try is refused because the server already holds the bytes
- **THEN** the request is not withdrawn, and the server's next answer marks it delivered

### Requirement: A request may draft a branch, by the recipient's choice

`align v3 drafts <person> on` shows one more window and lets change requests from that person start a change as a
branch. That signed rule on the recipient's computer is needed. A box ticked in a browser drafts nothing by itself:
the pages say so, a request that arrives under it names the command on its note, and `align drafts <person> on` asks
for the signature, also for a member without a saved permission. The requests that waited for it are drafted next.

A draft runs only in a repository whose folder is shared with the request's workspace by a sharing rule, and
only when that repository's standing rule already covers a change with the current destination. When the recipient
shares more than one repository with that workspace, Align SHALL NOT guess: the recipient names one with
`--repo <folder>`, which is kept on that computer and widens nothing.

A draft starts from the last commit. Work that is not committed is not read, not sent and not in the branch, and the
note says when there was some. It never opens a window and never touches the working tree. The
request text is passed as untrusted text. Drafts run one at a time, in the order the requests arrived. A request SHALL
keep its place in line until the result of its draft is on it, however many wait and also when the service stops. A
draft that the service was stopped in the middle of is started once more, and put aside after that. What failed because
the service was stopping SHALL NOT be given as the reason. A draft that failed, or that `align pause` or `align off`
cut off, is put aside: a resume restarts nothing. One sender's requests reach the draft step at most 12 times in 24
hours, and the rest are put aside. When no draft is made the request is still delivered, and its note gives the true
reason, and the command that helps when there is one: `align drafts <person> on` puts what was put aside in the last 71
hours in line again, or writes on it why no draft can be made yet. Default off.

A command that Align prints for a person to run, there or anywhere else in requests between people, SHALL name a
workspace by its id and a person by their address. A name that someone chose is quoted, so a shell runs nothing in it.
The note is read by coding apps as Align's own words, so no name of a person or a workspace is in it.

#### Scenario: A change request from a person whose drafts are on

- **WHEN** a change request arrives from that person, and a repository whose folder is shared with the request's
  workspace has a standing rule that covers a change
- **THEN** a branch is drafted there, no window is shown and the working tree is untouched

#### Scenario: No repository is shared with that workspace

- **WHEN** a change request arrives and no repository with a standing rule is shared with its workspace
- **THEN** no draft is made, and the request's note says why

#### Scenario: Drafts were allowed only in the browser

- **WHEN** a change request arrives from a person whose drafts were allowed on a page and not on this computer
  (`test/supervision/v3-relay-tools.test.ts`, "drafts allowed only in the browser wait for the approval on this
  computer, and the request says which command asks for it")
- **THEN** nothing is drafted, the note names `align drafts <person> on`, and after that approval the request is drafted

#### Scenario: Many requests wait for a draft

- **WHEN** six change requests wait and drafts are approved, and the service is stopped twice in the middle of the first
  draft (`test/supervision/v3-relay-tools.test.ts`, "every request in line gets its draft, one at a time, also when the
  service stops in the middle of one, and only so many a day")
- **THEN** the other five are drafted one after another, and the first says that Align stopped while it was being made
  and which command tries again

#### Scenario: Ctrl-C in the middle of a draft

- **WHEN** Ctrl-C ends the service together with a git process of the draft (`test/supervision/v3-relay-tools.test.ts`,
  "a draft that Ctrl-C cut off keeps its place in line, and one that failed says why and how to have it made")
- **THEN** the request still says that it waits for its draft, and the draft is made when the service runs again

#### Scenario: A draft fails

- **WHEN** a person runs `align pause` while the draft is being made, or git has no name and email for the branch (the
  same test)
- **THEN** the note gives that reason and names `align drafts <person> on`, and the draft is made after that command once
  the reason is gone

#### Scenario: Drafts are approved and no repository is shared yet

- **WHEN** a person runs `align drafts <person> on` and shares no repository with that workspace (the same test)
- **THEN** the requests that waited for that approval say that no repository is shared, with the command that shares
  one, and no longer ask for the approval

#### Scenario: Two repositories are shared with that workspace

- **WHEN** a change request arrives and the recipient shares two repositories with its workspace
  (`test/supervision/v3-relay-tools.test.ts`, "with two shared repositories no draft is guessed: the request says so, and
  the one that was picked gets it")
- **THEN** no draft is made and the note names both, and after `align drafts <person> on --repo <folder>` it is made there

#### Scenario: A workspace is named to run a command

- **WHEN** no draft can be made for a request from a workspace whose name holds `$(...)`, quotes and a second command
  (`test/supervision/v3-relay-tools.test.ts`, "a name that someone else chose runs nothing in a command Align prints,
  and does not speak as Align to a coding app")
- **THEN** pasting the printed command into sh, bash or zsh runs `align share` for that workspace and nothing else, and
  the note that a coding app reads does not hold the name

#### Scenario: The recipient has uncommitted work

- **WHEN** a draft is made in a repository with uncommitted work (`test/supervision/v3-change.test.ts`, "work asked for
  from the last commit neither sends nor saves what is not committed")
- **THEN** none of that work is sent to the model or in the branch, and the note says that it is not in it

### Requirement: One switch stops everything, and startup respects the cap

`align v3 pause` blocks new asks and sends at once, stops containers, and holds that person's requests on the server at
their original deadlines. Resume permits new work and restarts nothing. Whether Align is on and not paused SHALL be
asked right before every send: a request to the model, a result going back to a coding app, a request to a person, its
upload, a claim and a link.

The server applies migrations up to `ALIGN_SCHEMA_MAX` (36 through 38; default 38 in local mode when `HOSTED` is not `1`,
default 36 in hosted mode when `HOSTED=1`), refuses to start on a higher schema without changing it, and answers the relay
routes with `503 relay_schema_unavailable` below 38. `ALIGN_V3_RELAY` defaults on in local mode (`0` disables it, and any
other non-empty value fails closed to off) and defaults off in hosted mode (`1` enables it). A backup, migrate, verify and
restore drill runs in the suite.

#### Scenario: Pause while work is running

- **WHEN** a person runs `align v3 pause`
- **THEN** new asks and sends are refused at once and containers are stopped, and `align v3 resume` shows the approval
  window and restarts nothing

#### Scenario: A database above the cap

- **WHEN** the server starts on a database whose schema is higher than its cap
- **THEN** it refuses to start and leaves the database unchanged

### Requirement: Edge cases settled by the December 6 review

A review of the build on December 6 settled these cases. Each SHALL hold.

Relay, on the computer:
- A window about one request (send, accept, release) shows, outside the signed statement, which request it covers: its
  kind, its size in bytes and its id. A window for sending also shows the exact text and files, and the summary the other
  person will see. A window for an incoming request does not show the sender's summary, and says that closing it leaves the request waiting and how
  to decline.
- A proposal whose answers were all lost is reported as possibly sent. If the server turns out to hold it open, the
  sender's computer withdraws it, because the person was told it was not sent.
- When a claim gets no answer and the server then reports the request as taken, the recipient's computer shows it as
  possibly lost on the way and asks for it to be sent again. It is not shown as damaged.
- A send from a computer whose approval key is not registered is refused with a pointer to `align v3 on`. It does not
  ask for a new key code itself.
- Forgetting a person declines what they sent on the server too, and a request that ended on this computer is never
  reopened by an older answer from the server.
- Only one process at a time uploads or claims a given request, also when the CLI runs beside the daemon.

Relay, on the server:
- Ending one person rule closes only the requests that leaned on it and voids only their grants.
- Registering a new approval key for a computer ends the rules the old key signed and every request still open on a
  one-time answer the old key signed. Answers given in a browser stand.
- Deleting a workspace ends every request in flight there, ends every person rule there and turns requests off for
  everyone. A restore revives none of it.
- Stored bytes are deleted at the request's deadline by a server timer; the retention job is the backstop, and it
  clears every overdue request and every finished record past 30 days in each run.
- When a departed person becomes a former member, the live relay rows about them in that workspace are deleted.

Snapshot, redaction and change:
- `.env*` means any file whose own name starts with `.env`, except `.env.example` and `.env.sample`. `*.env` means any
  file whose name ends with `.env`, except `example.env`, `sample.env`, `template.env` and `dist.env`, also with a prefix.
- Connection strings include `;`-separated `Name=value` fields, also a last field that ends with `;`. XML element text,
  value attributes and value children whose element, key or name says secret are redacted.
- Hook, submodule and `.git` paths are matched after Unicode case and compatibility folding. Git hooks include the
  settings files hook managers read to decide what runs, and the hook keys in package.json. The files a coding app reads
  from a repository to decide what to run are treated the same way, in any folder: `.claude/settings*.json`,
  `.mcp.json`, the settings, hooks, plugins, commands, agents and skills of Claude Code, Cursor, Gemini, Codex, OpenCode
  and Antigravity, and the same kind of file of other editors.
- A file is left out when the change adds the `[redacted]` placeholder to it. A deletion whose matching addition will
  not be written is left out too.
- A touched file still matches the snapshot when it is exactly what git would check out from it. A filter that drops
  content when git stores a file does not hide an edit: the work lands as a branch.
- If a failed apply cannot put back a file it already wrote, the result names the file and says it still holds the
  change, and `align v3 undo` restores it later.
- Clearing an unconfirmed container stop removes only the containers it names, never one running a change.

Asking:
- A turn already running finishes within its own limits, even when a newer turn starts a fresh conversation.
- Connecting to the provider may take up to 30 seconds. After the request is written, Align waits the request timeout
  plus enough time for the model to write its full output allowance.
- Each of the provider's addresses gets five seconds to connect before the next one is tried. A slow network or a busy
  computer does not turn into "the request could not be sent" while a connection was about to open.
- A cost is a number to the millionth of a dollar in the review and change results and in the JSON form of the
  receipt and the status. Text for a person shows two decimals, and the full amount when two decimals would print
  something spent as $0.00. A request that cost something is never reported as free.
- A search that reads every file under a directory is refused when the closed directory is under it. A call nested too
  deeply to read is refused.

Settled founder rulings (December 7, 2026; all eight open items from December 2 and December 6 are now settled):

- **Vendor sends (BYOK-only for Free and Team):** Free and Team tiers are strictly BYOK with no server LLM proxy using
  Liminal's provider account (managed enterprise proxy deferred to post-Series A Enterprise if demanded).
- **Server-held previews and volume snapshots:** Unencrypted previews SHALL NOT be stored on the server volume. Previews
  stay strictly local on the author's computer; any future cross-device preview requires per-item random DEK encryption
  with memory-only or KMS-shredded key erasure independent of 7-day volume snapshots.
- **Clean-slate re-approval at launch:** All users re-approve with fresh explicit consent on `app.align.dev`; legacy
  prototype consent rows are not carried over.
- **One-time answers signed by a replaced approval key:** Void them. Keeping the migration 38 server rule above, replacing
  an approval key ends open requests that relied on a one-time answer signed by the old key, while answers given in a
  recent browser session stand.
- **Failed or system-cancelled Touch ID prompt, or closed window:** Leave an incoming request waiting (`pending_consent`).
  Only an explicit Decline transitions the handoff to `denied`; cancellation creates zero authority and keeps the request
  queued. The window does not come back by itself: one notification names `align approve <id>`, which shows it again, and
  `align decline <id>`, which is the explicit Decline. The window has no Decline button.
- **Git clean filters (`git-lfs`, `git-crypt`) during a snapshot:** Leave filtered files out by default (skip running repo
  clean filters during snapshot assembly, and list skipped paths in snapshot metadata).
- **Dropped background rule or policy revision change while an approval window is open:** Invalidate the open approval
  window. Refuse the signed response as a stale `policy_revision` mismatch and prompt fresh.
- **Crash between spend reservation and send:** Auto-release stale reservations on daemon startup after a 5-minute TTL
  only if no `sent` or `unknown` transfer row exists for that grant; any request that reached the broker (`sent` or
  `unknown`) keeps its conservative reservation.

#### Scenario: The window about an incoming request is closed

- **WHEN** a person closes the window about an incoming request, or Touch ID fails
- **THEN** the request stays `pending_consent`, the server is not told it was declined, and no window opens again until
  the person runs `align approve <id>`

#### Scenario: A rule ends while another request is in flight

- **WHEN** a person ends one rule while a request under a different rule is accepted and not yet uploaded
- **THEN** that other request keeps its grant and is delivered

### Verification status

Verified in the automated suite: the friction counts, the timing budget, redaction of planted secrets, deny-listed
files kept out of every request, of the diff and of the cache, a decision that is replayed, edited, moved or signed by
another key, exact-byte checks at send, container isolation, patch checks, landing and undo, the hook rules in every
hook client, the session folder, which session a request may reach, the relay against a production server build with
the agent's own client and real sign-in, the database invariants and the migration drill. `npm run test:complete` in
`packages/align-agent` runs every agent test with nothing skipped, including the sealed container, the built approval
helper and the live requests with the cheapest model. `scripts/test-all.sh` runs the server's tests.

Verified once by hand in a temporary home, before turning v3 on needed a window: `align v3 on` with the Secure
Enclave helper, a live key check with the cheapest model, the container image, and the daemon serving the tools. It
was not repeated afterwards, because the window needs a person.

**The 500 ms to the approval window is not shown end to end.** Align's own part runs from the tool call to handing the
challenge to the window program. On a synthetic repository of 601 files it takes about 152 ms for a first use and
about 121 ms for a later request that needs a window, and the suite fails above 350 ms at p50 or 400 ms at p95. The
built window program then needs under 10 ms to start, read and check its challenge. On a clone of this repository
(1,526 files, 13.8 MB) with three files edited, Align's part took about 299 ms for a first use and about 226 ms for a
request after it. It grows with the repository and with the uncommitted change: about 506 ms at 10,000 files in a
synthetic repository, and about 632 ms in a checkout of this repository with 138 changed files. A repository cloned a
moment ago takes longer, about 494 ms here, until git next rewrites its index, because git reads again every file that
is as new as the index. Loading the key, building the window and putting it in front are not measured, because they
need a person at the screen. The window program reports that time, and `align v3 status` shows it for the last window.
Align works out the first request before the window, because the window states that request's size and "Allow once"
binds it. Meeting 500 ms at any size needs the window to come up first and state the request once it is worked out.
That is not built.

Known limits:

- A program running as the same user cannot make the approval key sign. It can write Align's own files, including the
  record of which key is enrolled, and so replace the key with one it holds. The hook rules stop a coding agent from
  doing that through its tools, as far as the text of a command shows it. For requests between people the server checks
  a decision against the key its owner confirmed in a browser, so a replaced key is refused there.
- The deny list goes by a file's name. A file that holds credentials under an ordinary name is sent like any other file,
  with known secret formats removed. Some names say nothing by themselves and stay readable on purpose, such as
  `gradle.properties`, `web.config`, `application-prod.yml`, `.bashrc`, a database dump and `google-services.json`.
- Redaction goes by the shape of a value and the words around it. A secret in a form it does not know, or a password
  with no word near it that says so, is sent. Examples: a row of a table or a CSV file without its headings, an `INSERT`
  without its list of columns, a diff that shows only the `value:` line of a secret, a password of small letters and a
  number in a sentence, and a password that is one plain word in a table or a sentence.
- A program running as the same user can end a waiting terminal approval, by writing a cancel or deleting its file. That
  approves nothing.
- `align decline <id>` can be run by an agent. It ends a request and gives no authority.
- The helper writes the new key file before the daemon records the enrollment. If the daemon stops in between, asks
  fail until `align v3 off --forget-keys` and then `align v3 on` are run.
- When the window is shown again because the provider key was replaced, its text does not say that this is the reason.
- A client that reports no folder counts as shared with no workspace. A session's shares are matched by folder, not by
  the session itself, and they are read from the paired agent's own records.

Not yet verified, and needed before a real profile is used: the approval window answered by a person at the Mac inside
a coding app session, the time that window takes to come up, whether Antigravity honors a hook denial for a shell
launch, how long one tool call may block in each coding app, which folder each coding app starts its tool program in,
and the two relay pages in a browser driven by a person.

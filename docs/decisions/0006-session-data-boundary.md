# ADR 0006: Session data boundary

- Status: Accepted 2026-11-30. Founder sign-off ("sign it off"), after the ChatGPT review on PR #123 and her Nov 30 rulings.
- Packet: LIM-2526. Rewritten under LIM-2529.
- Contract: `specs/align/transfer-authorization.md` on PR #117 (not yet on main), the grant model
  every row below relies on.

The November 12 ruling keeps metadata as the default and gives people a session choice for work signals. The November
11 drift ruling keeps the reply on the machine. On November 25 the founder ruled that outside vendors are part of the
product ("we need outside vendors, otherwise no point") and that every transfer above metadata goes through the PR #117
grant model. This ADR sets the boundary; ADR 0007 covers goal suggestions and ADR 0008 covers model limit checks and
excerpts.

## v3 addendum (2026-12-03, local integration branch)

User-directed local implementation and synthetic verification only; the accepted production decision below is unchanged. See the [v3 transfer amendment](../../specs/align/transfer-authorization.md#v3-amendment-2026-12-03-local-integration-branch).

- Existing raw trace collection stays local. Handoffs use scoped references and verified summaries, not automatic transcript injection. Spend, token budgets, and rule alerts reuse the local evidence; estimates and unknown usage are not metered amounts.
- Same-owner orchestration is local only as long as the data stays on the machine. A stock Codex App Server handshake does not authorize provider input. Any above-metadata plan, file contents, or handback leaving the machine must satisfy the transfer decision below; a session, budget, or execution approval is not consent to share.
- The Migration 37 relay proposal holds only metadata, a digest, and byte count while consent is pending. The sender retains redacted bytes at the source until independently authorized by the author and, across owners, the recipient. A recipient's browser Accept or standing rule permits receipt, not author egress. Exact, single-use grant consumption and content storage are atomic. Queued content is not raw trace storage. Deny, expired grants, revoked rules, and stale policy cannot make pending bytes visible.

## The rule for anything above metadata

Every send above metadata needs a valid server-issued grant (PR #117). A grant is single use and names its recipient.
There are two flows:

- **A write to Align** (activity names, findings, excerpts): the grant is consumed in the same transaction as the write.
- **A direct send to an outside provider** (model checks, and any vendor suggestion): the device gets the grant, sends to
  the provider, then **redeems** the grant with the digest. The answer is used only after a successful redeem. The send
  is logged for the receipt when the grant is issued and the payload leaves, even if the redeem later fails, because the
  provider already has it.

A grant comes from one of two places:

- **A person in the browser.** Consent is turned on only by a person, signed in to Align in a browser, with a recent
  sign-in. A command-line confirmation, an MCP elicitation or a hook answer is not proof of a person, because hooks can
  answer them in headless runs. (Decided 2026-11-25.)
- **A standing rule a person set.** A goal default or "Always for this goal" issues the per-send grants with no click,
  for **metadata and findings** (decided 2026-11-25), and for **the author's own vendor sends** when the author set the
  rule: "Always for this goal" on their own AI analysis covers their own sends only. No owner's or other person's rule
  covers anyone's vendor sends, and the Regulated preset blocks them whatever the rule says. (Decided 2026-11-30, her
  answer "Yes, author's own only", reconciling the Nov 25 limit-check answer and her mock.) Excerpts always need their
  author, one grant per excerpt, and no standing rule covers them.

An agent can ask but never approve. A refused request becomes an outbox item (`202 awaiting_author`) that **expires after
72 hours**. When the owner's ceiling is the reason, the owner also gets an item, and that item can only widen the
ceiling. (Decided 2026-11-25.)

**Only the author consents to their own words** (excerpts and vendor sends), whatever the owner allows. (Decided
2026-11-25.)

`align share --yes` **needs no person, and shares metadata only.** Adding `--signals`, which names files, takes the same
person check as any other "on". (Decided 2026-11-25; test: `packages/align-agent/test/share-yes-metadata.test.ts`.)

## Decisions

| Decision | Ruling | Alternatives considered |
| --- | --- | --- |
| Metadata default | Keep tier 0 as the session-sharing default. Each higher tier needs a grant as above. | Change the default after a separate decision. |
| Findings (derived results) | **Allowed on hosted.** Findings may go to hosted Align, visible to whoever the goal's "visible to" line allows, within the owner's ceiling. Under the Regulated preset only the goal owner sees them. (Decided 2026-11-25; replaces "Hosted Align refuses it".) | Keep findings local, or Mode L only. |
| Owner ceiling | Three presets. **Private by default:** findings go to the goal owner only; no excerpts; no AI analysis. **Open team:** findings go to whoever the goal's "visible to" line names; excerpts and vendor sends still need their author. **Regulated:** vendor sends are off and **no author consent overrides that**; findings go to the goal owner only; excerpts need their author. The ceiling only narrows; an author can never exceed it. (Decided 2026-11-25. PR #117 must encode the three presets, not only a veto.) | A free-form policy editor. |
| Model input within the session | The agent's own session does the analysis and hands Align only the structured result. See ADR 0007. (Decided 2026-11-25.) | Omit it. |
| Model input to an outside provider | Allowed under the vendor rules below. See ADR 0007 and ADR 0008. (Decided 2026-11-25.) | Keep everything in the existing session. |
| Deliberate excerpt | Kept as written in ADR 0008: named readers, a purpose, an expiry, a preview, author-only consent. | Keep excerpts outside Align. |
| Central transcript storage | **Kept out of hosted workspaces.** Local use in Mode L is permitted. (Decided 2026-11-25.) | A separate hosted transcript store after a distinct decision. |
| Release switch | Every capability above metadata ships off: `ALIGN_TRANSFER_CAPABILITIES` is empty by default, in Mode L too, where a local operator can enable it. | Ship on, with a workspace switch. |

## Vendor rules (every send to an outside model)

All of these were decided on 2026-11-25:

- **Secrets are removed on the machine first** (P0). Payloads that are mostly redactions are **refused**, not sent with
  a warning. (Agent side: PR #119.)
- **Every grant names its recipient and retention**, for example "Claude, via Anthropic, under Liminal's account · not
  kept after the answer".
- **Every send appears on the weekly receipt**, with an honest undo. Undo on a vendor send stops future sends and says
  the sent one can't be recalled.
- The author consents, in the outbox or by a goal rule they set for their own sends. The owner's ceiling can switch
  vendor sends off, and under Regulated they are off.
- **No training without opt-in.** Session content, excerpts, findings and vendor payloads are not used to train, tune or
  evaluate any model, by Liminal or a provider, unless a person explicitly opts in. The opt-in is separate, off by
  default, per workspace, and can be withdrawn. (Decided 2026-11-30, her answer "Only with explicit opt-in".)
  Before hosted use, the provider accounts Liminal sends from must be configured for no training, so the default holds on
  the provider side too.

## Release order (decided 2026-11-25)

The founder's order on LIM-2529 (Nov 25, 1:48 PM PT): (1) the shared spec, PR #117; (2) her ratification of it before
any code; (3) build both sides; (4) close the 22 third-review findings from PR 110 the redesign doesn't close; (5) an
independent review of each side by someone who didn't write it, then re-review; (6) her approval of ADRs 0006, 0007
and 0008; (7) deploy main, a separate go; (8) cut the align CLI v0.2.1 from main.

Engineering prerequisite, not part of her wording: the full test gate passes on main before (7). Sean restated the same
hold on Nov 25. When this was written (Nov 30), production was Fly release 30, commit `9e618da3`, which contains none of
PRs 104, 107, 108 or 110.

## Questions raised in review, ruled 2026-11-30

The ChatGPT review on this PR (Nov 30) raised three questions; the founder ruled the same day:

1. **Standing rules for vendor sends:** an author's own goal rule may cover their own vendor sends ("Yes, author's own
   only"). Written above.
2. **Training:** only with explicit opt-in ("Only with explicit opt-in"). Written under Vendor rules.
3. **The own-session suggestion:** metadata, no grant ("Metadata, no grant"). The suggested goal an agent hands Align
   through MCP is treated like a binding; the person's confirmation is the check. ADR 0007.

Unbound-time aggregation, expectation responsibility and reading-source permissions belong to their own packets.

## Ordering and offline choices (unchanged)

The derived-result option stays off until an active sign-in gives explicit consent. An offline opt-out takes effect on
the machine immediately and is delivered before a later opt-in. A repeated history deletion retains the recorded cutoff,
and a replacement pairing can confirm history already removed by that person. Under PR #117, any policy change voids
outstanding grants instead of holding the owner's writes: the migration 35 blocking triggers are removed.

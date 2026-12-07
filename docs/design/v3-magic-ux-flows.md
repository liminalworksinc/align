# Align v3: harness conversation walkthroughs

These are **proposed conversations**, not prompts that work today. See the [harness-native design](v3-harness-native-ux.md), [contract map](v3-ux-to-contract-map.md), and [pre-build review](../history/v3-review/v3-sean-prebuild-review.md). No default connector, native interception, live relay, or real provider authorization follows from the examples. The only routine surface is the harness the person is already using. Trusted decisions, when required, are a deliberate exception; don't solicit them by telling someone to type “yes” into an agent conversation.

## A. Ask your Codex for a second opinion, no Goal

> **You in Antigravity:** Ask my Codex to review the selected diff for clarity. Let it do up to three rounds, but don't let it change anything or run tools.
>
> **Antigravity:** Prepared on this Mac. This review would use the selected diff from the named checkout. Codex runs on this device; the model requests would go to OpenAI under your verified work account. No Goal needed. The trusted prompt shows what can be sent, where, and for how long.
>
> **Trusted prompt, proposed:** Review this checkout's selected snapshot (no tools or writes; three requests, up to 20 minutes). From this Antigravity session → your Codex → named model account and stated retention. Approve the displayed scope or cancel. Executing locally and allowing provider requests are distinct decisions, even if reviewed together.
>
> **Antigravity, after verified dispatch and acceptance:** Codex accepted the review. No files changed.
>
> **You:** Ask whether a returning user would understand what to do next.
>
> **Antigravity:** I'll ask with the context already allowed for this review. [Later] Codex finished in two requests. The review suggests naming the next step. No edits or tests ran.

- A local draft is inert. Resolve the verified same-owner origin, destination, thread/epoch and exact worktree/revision; don't infer authority from the current directory, a display name or the previous run. No other person must accept.
- A follow-up inside an active approved lease needs no new human prompt **only** if the separate egress authority covers it and an independent issuer and broker permit a fresh grant for the actual redacted bytes. No context replay, extending the clock, extra turns, or widening the selection by default. A new target, worktree, provider or expired scope stops the loop; offer a fresh scoped decision where allowed.
- “Stage this on my Mac without running it” is different: **Ready to read on this device. Nothing ran.** If a cloud-backed harness cannot display the result without disclosure, show safe status and use a verified local view where available. Never send the response back to the orchestrator under the outbound Codex grant.

## B. Bring just one note from Claude Web

> **You, in your Code harness:** Bring just the selected note from Claude Web to my local Codex. Don't run it yet.
>
> **Harness, only if sanctioned export and verified origin are available:** From Claude Web (cloud) → your Codex (this device). Review the selected copy locally. Redacting this copy doesn't change the original, which may still be stored by Claude. Staging it won't contact another provider or start a turn.
>
> **After confirmed staging:** Ready to read on this device. Claude Web was the source. No model request was sent by Align.

Claude Web is not Claude Code. Use only a sanctioned bounded selection/export that verifies author/right to share, provenance and selected revision and allows a byte-stable local preview. Don't paste the selection into a cloud chat to invoke the workflow. If provenance is unverified or the local preview would require a new disclosure, say “Claude Web import isn't available here. Align hasn't attached the conversation.” Never inspect the whole chat to emulate export, import it silently, or use a different cloud route. Keep the cloud-origin cue at the decision and in the receipt; a later model send is a new decision with its own actual provider, account and retention.

## C. Ask Shruti to receive one note, no Goal

> **You:** Ask Shruti to review the selected note. Just share the note; don't start her agent.
>
> **Harness:** Prepared on this device. Nothing sent. Confirm exactly what you'd share with Shruti in the named workspace.
>
> **Sender's trusted decision:** From your verified session on this device → Shruti's named receiving context via the Align relay. Review this exact redacted copy locally, the audience, stated retention and expiry. **Send once** permits sending only this copy if Shruti independently agrees. Only the approved request envelope is submitted now. **Cancel** leaves it unsent.
>
> **Sender harness:** Waiting for Shruti. She can see who is asking, not the selected text. You can withdraw before delivery.
>
> **Shruti, from her harness or a privacy-safe notification:** “Review that handoff request.”
>
> **Trusted recipient decision:** From the verified sender and approved origin label → your named receiving context. One review note, no Goal, expires at the stated time. **Accept once** lets you receive a copy to read. **Deny** closes this request. Nothing runs. [Under the current contract the decision is in a recently authenticated browser; a notification can open it but cannot approve it.]
>
> **Both sides, when evidenced:** Accepted · content hasn't arrived yet. [Then] Queued for delivery · not yet delivered. [Then] Delivered for reading. Copies already delivered can't be recalled.

Test both actors from the beginning, including **Cancel** at the sender preview. The conservative design keeps payload, preview, snippets, sensitive names, identifiers, content-derived digest and exact size at origin before author authorization. Before receipt, show only separately reviewed, content-free coordination metadata to Shruti. Neither decision is a grant; check both and current policy before committing the exact copy for delivery; claim verifies current eligibility. Say **Denied**, **Withdrawn**, **Expired** or **Status unknown** only as evidenced. If the sender withdraws before delivery wins, void unused authority and remove the undelivered copy; if delivery won, don't imply recall. A recipient cancel-after-acceptance control is a separate product decision. Resuming after sign-in refreshes the decision; no replay of the earlier click.

## D. Receive matching Goal notes without repeated clicks

> **Shruti:** For the Checkout Accessibility Goal, let me receive review notes from Maya without asking every time.
>
> **Harness:** I can prepare a receipt rule for that Goal if your workspace allows it. This won't approve Maya's sends or start a model.
>
> **Separate trusted decision:** Receive review notes from Maya for **Checkout Accessibility** in **Storefront**, to your named team inbox, visible only to you as recipient. Example limits: up to 8 KiB per note, 7 days' relay retention, until January 15 or Goal closure, whichever happens first. You can revoke it earlier. **Create receipt rule** or **Cancel**.
>
> **On a matching request:** Accepted by your rule for Checkout Accessibility · not delivered yet.
>
> **On mismatch or Goal ending:** This rule doesn't apply. If allowed, the sender can make a fresh one-time request. No note was delivered by this rule.

Illustrative bounds, not defaults. Check eligible capability, current Goal bindability and visibility, precise sender/receiver, one workspace/Goal, kind/purpose, destination, scope and owner ceiling. Create and revoke through the currently authorized decision route; never bundle creation with an **Accept once**. Revocation, expiry, a closed Goal, changed audience/retention, or loss of rights invalidates affected unused authority; don't revive it after permissions return. **Revoke future rule** is discoverable via the harness and applicable receipt, but report shared revocation only when confirmed. The rule replaces only the matching receipt decision, not the author's exact approval, the grant, execution, provider sending, or budget allocation. No author standing rule for `excerpt`.

## E. Pause, recover, or stop without guessing

| Situation | What the harness should say or offer |
| --- | --- |
| Blocked source, uncertainty, or most content redacted | “Most of this selection was removed. Nothing was sent. Choose a smaller section without private details.” For another failure, state that reason without exposing the blocked text. Use safe masked categories/counts only where allowed. No external masking fallback, grant request for a refused selection, or override. |
| No proven isolation or authorized provider | “Codex can't run in the approved environment here. Nothing ran.” Offer verified local staging if allowed. Never switch profiles, accounts or providers or route through the native spawn path. |
| Expiry or changed target | “The review expired” or “That Codex session changed. Choose the destination again.” Start a new decision for eligible future work; old attempts/deadlines never revive. A grant timeout isn't the same as request expiry. LIM-2529's author outbox is 72 hours and grants are 60 seconds; decide v3 request deadlines separately. |
| Offline or confirmation lost | “Last confirmed: accepted; delivery isn't confirmed.” If never submitted, say so. Reconcile first; retry explicitly only if still eligible. No blind resend or background replay on reconnect. |
| “Pause new handoffs” | Block new requests on this Mac immediately. “Paused on this Mac. Shared pause not yet confirmed.” After server confirmation for that person/workspace, hold all pending, accepted-awaiting-payload and queued-but-unclaimed items; no upload/redemption/claim. Keep original deadlines and **Withdraw before delivery**. |
| “Resume” | “New handoffs are enabled. Held requests still need confirmation.” For an unexpired held item, obtain fresh explicit confirmation and perform applicable consent, binding and policy checks. No replay, expiry revival, automatic release or cancellation. |
| “End this review” vs. “Stop Codex” | Lease revocation prevents future authorized turns; STOP separately requests runtime cancellation. Confirm stopped only with evidence for the whole owned runtime scope, otherwise say unconfirmed. Neither Pause nor a STOP request recalls a provider request already in flight or a claimed/delivered handoff. |
| Delivery or disclosure won a race | “Delivered before withdrawal. It can't be recalled.” For a confirmed provider send with a now-unauthorized result, “Sent to [provider]. Permission changed; the result was discarded.” If unknown, don't assert no disclosure. Account for confirmed sends regardless of result use. |

Status should be succinct and text-readable, not color-only. “What was sent?” uses receipts with allowed origin, destination, time/status, provider/account/retention and rule attribution where applicable; no private preview, draft, raw trace or grant. Don't write local-only history to the relay. If asked about spend, show the authorized UTC monthly team estimate, as-of and partial/unavailable state. It is not an invoice, cap or permission, and is separate from local review limits.

## Cognitive walkthrough: proposed review, not evidence

Using discoverability, mapping, feedback and recovery as review prompts, consider what a first-time person would try, notice, predict before confirming, and infer afterward. Only a reading index and the prior [historical design critique](../history/v3-review/v3-design-critique.md) informed those lenses; no new participant, rendered or runtime review was conducted.

| Scenario | Ask the person to predict or demonstrate |
| --- | --- |
| A, first and repeat use | Find the route by asking in their usual harness. Name where the review runs versus where the model receives data, why a second in-scope turn needs no new prompt, and what changes would require confirmation. Repeat with a stale worktree or thread; no silent retargeting. |
| B, first and repeat use | Identify the original cloud copy and the selected local copy at the decision and receipt. Explain why a later provider send is separate; repeat when sanctioned export is unavailable. |
| C, both roles | Before sending, have the author predict what Shruti sees before acceptance. Have Shruti explain what Accept does, whether the agent runs, and why “Accepted” doesn't mean “Delivered.” Rehearse denial, lost confirmation, sign-in and withdrawal on both sides of delivery. |
| D, narrow and revoke | Read back the scope in ordinary words. Try another sender, a narrower ceiling and an ended Goal. Find revocation and explain why it doesn't recall delivered copies or give the sender permission. |
| E, recover | Predict what Pause holds locally versus on the server, why Resume doesn't release old work, what expiry does, and when it's safe to try again. Repeat with a refused payload or unconfirmed STOP. |

For a separately approved synthetic walkthrough, check keyboard-only operation, focus return on cancel/confirmation, screen reader status without private text, and narrow-window readability. Measure whether users can predict the boundary and find a safe next action, not just whether they completed the sequence.

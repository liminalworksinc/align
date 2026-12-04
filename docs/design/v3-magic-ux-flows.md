# Align v3 handoffs: no Goal required

**Future design for review.** These are proposed interactions, not live connector, relay, or provider behavior. The [offline prototype](v3-magic-prototype.html) rehearses selected moments with synthetic data; it does not verify permissions, redaction, isolation, or delivery. See the [contract map](v3-ux-to-contract-map.md), [ecosystem architecture](v3-ecosystem-architecture.md), and [Sean’s pre-build review](../roadmap/v3-sean-prebuild-review.md) for the open decisions and evidence required before real transfers. The current transfer contract remains authoritative; changed consent and disclosure semantics need renewed founder ratification.

## Default: carry the work, not the whole conversation

- Put **Hand off selection** next to the work. **No goal** is the default and is enough for a one-time handoff. If someone asks the agent to prepare a handoff, the agent can prepare an inert local draft; it cannot decide or transfer. A Goal is optional organizational context, not a share, a session binding, or permission to run.
- Show one review card: **From → To**, **What will move**, **Who can read it / where it goes**, and **When it expires** where applicable. Put the exact redacted text in a read-only, on-device preview, followed by **Send once** and **Cancel**. State the actual boundary beside the button, not in a tooltip. No raw transcript, raw trace, hidden message, repo attachment, or previous context is included by default. A suggested destination is editable and is not approval; do not remember consent.
- Redact before preview or digest. **Inspect removals** shows placeholders and safe categories/counts, never the originals. Editing creates a fresh preview; consent attaches to the exact redacted representation, source revision, recipient, purpose and expiry. Never send an unreviewed replacement or substitute the account, target session or audience. The proposed default is no off-origin payload, preview, snippet, title/path, artifact identifier, content-derived digest, or exact byte count before author authorization; only reviewed content-free coordination metadata, if any. A draft is not a server request. If the local preview cannot be bound to the trusted human decision without disclosure, keep it local.
- Put **Pause new handoffs** in the cockpit with “Blocks new requests and holds undelivered items. Delivered items aren't recalled.” Put **Revoke future rule** beside each active rule in the weekly receipt or eligible Goal. Keep receipts, budgets, and sensitive settings out of the happy path. A side card can show “Estimated team spend · this UTC month · as of …” and “Planning only. Not a bill or a spending limit.” Show “At least …” or “Unavailable” when data is incomplete, never an invented zero. No-goal usage can count toward the home team recorded when its spending period opened; it is subject to the same privacy and visibility rules. Boosting a budget or crossing it neither permits nor blocks handoff or execution.

## A. Antigravity ↔ your Codex, same owner, no Goal

```mermaid
flowchart TD
    A["Select a work note in Antigravity or Codex"] --> B["Choose your other local session · No goal"]
    B --> C{"Same owner and exact source / destination verified?"}
    C -->|No| X["Keep draft local · show reason"]
    C -->|Yes| D["Review exact redacted text on this device"]
    D -->|Cancel| X
    D -->|Send once| E["Open a local context card for the selected session"]
    E --> F["Ready to read · nothing ran"]
    F -.-> G["Any model turn needs a separate authorized review"]
```

1. Select a bounded work note in the originating app, then choose **Hand off selection → Your Codex** (or **Your Antigravity** from Codex). For example: “The narrow layout is ready for review. Check that the empty state reads clearly.” The picker names the current owner and exact destination, including enough session/workstream detail to distinguish similarly named targets. Verify the actual session, epoch and local worktree/revision for any bound continuation; a display name or shared computer does not establish common ownership. Leave **No goal** selected. Never silently attach the last-used thread, checkout or Goal.
2. Preview the redacted note and the boundary. **Send once** here means move a copy into an on-device, inert context card linked to the named session, not submit a native prompt, interrupt a run, or inject text into a thread. Same-owner has **no recipient consent step**, not no consent: the author confirms the selection; verified local destination and policy checks still apply. If an app cannot display that card without sending data off-device, offer an Align-local read-only view instead, or say the target is unavailable.
3. Show **Ready on this device** and **View local handoff** only when confirmed. The reverse direction is a new handoff of a newly selected item, not a return tunnel for the whole conversation. If the person wants to continue with a model, use a separate decision for the exact run and provider egress; a local harness is not a local model. Show the verified provider, account, stated retention, and what will be sent before any such decision. Keep this unavailable unless both execution isolation and independent provider authority are established.

> “To: Your Codex · this device. Only the text below moves. No Goal needed. No model request will be sent.”
>
> “Ready to read in your local handoff card. Nothing ran.”

**Repeat use:** Prefill a previously chosen destination only if it still resolves to the same authorized context; show the destination and current preview every time. Changed revision, thread or owner means choose/review again. The standard route is select → review → **Send once**, not pair/create a Goal each time.

## B. Claude Web → your local Codex, cloud-origin truth

```mermaid
flowchart TD
    A["Select only the intended text in Claude Web"] --> B{"Sanctioned ingress and origin verified?"}
    B -->|No| X["Unavailable · no conversation attached"]
    B -->|Yes| C["Review selected copy in trusted local preview"]
    C --> D["Cloud origin · local destination · No goal"]
    D -->|Send once| E["Open inert local context card"]
    E -.-> F["Optional separate named-provider decision · off by default"]
```

1. Start from an explicitly supported selection/export affordance, if approved. Do not inspect the conversation, browser state or account to emulate it. Verify the selected source and revision, sign-in/author binding and destination through the approved integration. Do not claim an existing integration or assume a browser tab is proof that the preview or source is local.
2. Label the review card **From: Claude Web (cloud)** and **To: Your Codex (this device)**. Show the preview only at the verified local boundary. Local redaction changes the selected copy, not any source record already at Claude. If a surface would upload a draft/preview, bring the whole chat, or cannot prove trustworthy local selection and stable redacted bytes, show **Unavailable** and stop. No upload to solicit consent and no automatic fallback to a cloud destination.
3. **Send once** lands only the redacted copy in the local context card, not a provider prompt. A later Codex run or separate external model check must get its own reviewed decision and authority. Display the actual provider, account and stated retention for that send, not the Claude Web source account. If any required destination detail cannot be verified, disable the send and explain why.

> “This came from Claude Web. The conversation may already be stored by Claude. Redacting this copy does not change the original.”
>
> “Your selected copy can open on this device. This won’t start Codex or send anything to another model.”
>
> “Claude Web import isn’t available here. Align hasn’t attached the conversation.”

**Repeat use:** Keep the cloud-origin cue on every preview and receipt, even if the destination was used last time. No full-chat import, persistent browser access, or remembered provider approval follows from opening a previous handoff.

## C. Ask Shruti to receive a handoff, no Goal

```mermaid
flowchart TD
    A["You select text · choose Shruti · No goal"] --> B["On-device redacted preview"]
    B -->|Send once| C["Request sent · waiting for Shruti"]
    C -->|Withdraw before delivery| X["Withdrawn · never delivered"]
    C -->|Shruti chooses Deny| Y["Denied · never delivered"]
    C -->|Shruti chooses Accept once| D["Accepted · not delivered"]
    D -->|Withdraw before delivery| X
    D -->|Current checks and one-use grant| E["Queued for delivery · not delivered"]
    E -->|Withdraw before delivery| X
    E -->|Delivery confirmed| F["Delivered for reading · nothing ran"]
    C -.-> G["Expired or blocked · not delivered"]
    D -.-> G
    E -.-> G
    C -.->|Confirmed pause| H["Held · see flow E"]
    D -.-> H
    E -.-> H
```

1. In your review card, confirm **Shruti · [workspace]** and the intended receiving session where needed. Show the named readers and hosted destination/retention, expiry, and exact local redacted selection. **Send once** is your one-time authorization to send this copy on this route **if** Shruti separately accepts; until that decision, it submits only the reviewed request envelope. It does not authorize a provider, broaden audience, bind a Goal, or start execution. A recent trusted human sign-in is required for the consent decision; an agent cannot provide it.
2. The sender sees **Waiting for Shruti** and **Withdraw before delivery**. Shruti sees the verified sender, named destination, general handoff kind, **No goal**, and expiry. The proposed recipient card does not show content, snippet, sensitive title/path, digest, or exact size, even if a reviewed internal protocol later needs some binding information. Do not give the notification a custom message derived from the selection. Shruti can **Accept once** or **Deny** in a recently signed-in trusted browser. Declining closes the item; acceptance records willingness to receive only. If the preview or authority has changed, require a new request/decision; do not recycle acceptance for replacement content.
3. Show **Accepted · not delivered** while the source or trusted grant is unavailable; **Queued for delivery · not delivered** only after the exact currently authorized content is committed for delivery. A successful claim at the reviewed delivery boundary, not the acceptance, changes it to **Delivered**. Both people can open the resulting read-only view if allowed. Shruti’s own agent stays idle. Any later use as model input or execution needs its own human authority and provider checks. If author withdrawal wins, scrub any undelivered copy; if delivery wins, say so and do not offer recall. When Shruti sends the request, the roles reverse: Shruti sees the sender’s withdrawal control, and you decide whether to receive. This walkthrough shows the sender-facing action; whether to offer the recipient a separate way to cancel a pending acceptance remains a review decision.

> **Sender:** “Request sent to Shruti. She can see who is asking, not the selected text. You can withdraw until delivery.”
>
> **Recipient:** “Accept this handoff from [sender]? You’ll receive one copy to read. Nothing will run.”
>
> **After acceptance:** “Accepted. The content hasn’t arrived yet.”
>
> **After delivery:** “Delivered for reading. Copies already delivered can’t be recalled.”

**Repeat use:** Same two decisions for each no-Goal request. Remember a contact as a convenience, not a substitute for rechecking the receiving identity or accepting a new request. On re-sign-in, return to the pending card, recheck its status, and require a fresh click; do not replay the old click.

## D. Optional: Always for this goal

```mermaid
flowchart TD
    A["Continue once with or without a Goal"] --> B{"Current eligible Goal and capability?"}
    B -->|No| C["Only one-time decisions"]
    B -->|Yes| D["Open Always for this goal · separate settings"]
    D -->|Cancel| C
    D -->|Confirm scoped rule| E["Standing receipt rule active"]
    E --> F{"Exact scope matches and ceiling allows?"}
    F -->|Yes| G["Receipt decision satisfied · all other checks still apply"]
    F -->|No| H["Rule not applied · ask once if allowed, otherwise block"]
    E -->|Revoke · Goal ends · eligibility lost| I["Rule off · void unused authority · no automatic revival"]
    E -->|Ceiling, provider or audience narrows| J["Invalidate affected authority · review a new narrower scope"]
```

1. After the ordinary handoff/receipt choice, offer **Always for this goal** only for a currently eligible existing Goal and a capability that permits standing rules. Check that the Goal is active, visible and bindable where required, that the current context actually belongs to it, and that the named audience and policy allow the capability. Selecting a Goal in a form is not proof of eligibility. Do not prompt for Goal creation, preselect a rule, combine rule creation with **Send once** or **Accept once**, or expose hidden Goal names. The example is a proposed **recipient-only** rule, not a new rule for an author’s excerpt; the current transfer spec prohibits excerpt standing rules.
2. Shruti opens the separate rule sheet in a recently signed-in browser. Show exactly who can send, which Goal/workspace, this receiving account/scope, the handoff kind and purpose, the audience/retention record, and when the rule stops. Confirm with **Create receipt rule** or **Cancel**. Example scope: “Receive review notes from [sender] for [Goal] in [workspace] until this Goal ends or you revoke the rule. Other senders, other Goals, and provider requests aren’t included.” The prototype’s rule covers receipt only; the author still authorizes each exact selection. It is not a provider whitelist, an execution setting, or a reusable grant.
3. When a later request matches exactly, label it **Accepted by your rule for [Goal]**, not silently **Delivered**. A workspace ceiling is a maximum permitted scope: it can only limit who or what can receive, sharing kind, size or retention. A more permissive ceiling does not turn on consent. A narrower ceiling, changed audience/account/retention, revoked rule, ended Goal, loss of role/visibility or lost binding invalidates affected pending authority; never auto-convert to a broader or no-Goal send. Where policy still permits, offer a fresh one-time request or a separately confirmed narrower rule. A regained role or reopened Goal does not revive the old rule or queue.
4. In the cockpit and weekly receipt, **Revoke future rule** stops that rule and any undelivered handoff relying on it, once confirmed by the authority. If the user switches back to **No goal**, future handoffs are one-time; this does not itself revoke a rule for other still-eligible contexts. Show explicit local and confirmed status during a disconnect. Already delivered copies are not recalled.

> “This rule lets you receive matching notes without clicking Accept each time. It doesn’t let anyone send without their own permission, and it never starts an agent.”
>
> “Rule revoked. Matching handoffs still waiting to be delivered won’t arrive. Copies already delivered can’t be recalled.”
>
> “This Goal ended. The rule is off. You can make a new one-time request if the workspace still allows it.”

## E. Blocked, paused, or interrupted: preserve work without sending it

```mermaid
flowchart TD
    A["Review or delivery check cannot proceed"] --> B{"What changed?"}
    B -->|Redaction or isolation| C["Keep local · explain the blocking check"]
    B -->|Offline or signed out| D["Keep draft local · show last confirmed state"]
    B -->|Expired or withdrawn| E["Close item · drop pending transfer copy"]
    B -->|Policy change| F["Invalidate affected authority · review if still eligible"]
    C --> G["Return to still-authorized source or local view"]
    D --> H["Reconnect or sign in · recheck · act again"]
    E --> G
    F --> H
    G -.-> I["New exact preview and decision if allowed"]
    H -.-> I
    B -->|Pause new handoffs| J["Block new requests on this Mac · verify shared pause"]
    J -->|Shared pause confirmed| K["Hold undelivered items · expiry still applies"]
    K -->|Withdraw or expire| E
    K -->|Resume| L["New requests enabled · existing items still held"]
    L -->|Withdraw or expire| E
    L -->|Confirm again to continue| M{"Unexpired and fresh checks pass?"}
    M -->|No| N["Stay held or show terminal reason · never deliver"]
    M -->|Yes| O["Release hold · proceed only with current authority"]
```

| Reason | What the person sees and can do | What must not happen |
| --- | --- | --- |
| **Mostly redacted** | “Most of this selection was removed. Nothing was sent. Select a smaller section without private details.” Show safe placeholders/counts where available. **Change selection** or **Cancel**. The vendor refusal is mandatory under the spec when more than half of the payload is redactions; apply the same conservative stop to handoffs as a proposal for review. | No grant request or delivery for the refused selection. No reveal-original control or “send anyway.” Unknown/unsupported formats and uncertain redaction also stop the route. |
| **Expired** | “This request expired before delivery. Make a new request to share it.” Show the expiry in the card. Source material remains subject to its original local retention; drop the pending transfer copy. The transfer spec has a 72-hour author-outbox lifetime and 60-second grants; actual v3 request expiry must be defined in review. A grant timeout isn’t the same as a visible request expiring. | No expired grant reuse, accepted-state auto-resend or restoration of a terminal item. |
| **Offline / source not available** | Before request submission: “Offline. The draft is on this device; no request was sent.” After acceptance: “Accepted. Waiting for the source to reconnect; content hasn’t arrived.” After lost confirmation: “Last confirmed: [state]. Checking when you reconnect.” Keep a permitted local draft or discard it. Require an explicit retry for an unconfirmed send, with current-state reconciliation; do not duplicate an already committed send. | Never equate offline with queued, delivered, or safe to retry blindly. No upload on reconnection from an unconfirmed draft. |
| **Sign-in or target changed** | “Sign in again to make this decision” or “That session changed. Choose the destination again.” Return focus to the affected decision after refreshing it. | No decision on behalf of a stale sign-in, or silent retargeting/replay. |
| **Isolation unavailable / provider not authorized or verifiable** | “Codex can’t run this in the approved environment. Nothing ran. You can still read the note here.” Offer the inert local view only if that path is verified; otherwise leave the draft in its source. | No fallback to an ordinary profile, weaker isolation, another provider/account, background native prompt or model-based redaction. |
| **Owner ceiling or release gate** | “Your workspace doesn’t allow this kind of handoff to [permitted destination label]” or “This feature isn’t available here.” If the process supports policy review, an owner can review the restriction without seeing the content. | No owner approval on the author’s behalf, guessed disclosure or workaround. Budget changes don’t help. |
| **Paused** | **Pause new handoffs**: “Blocks new requests and holds undelivered items. Delivered items aren't recalled.” New requests stop immediately on this Mac. Show “Paused on this Mac. Shared pause not yet confirmed.” until workspace/person scope is confirmed. **Resume** only allows new handoffs; held items say “Held during pause — confirm again to continue.” See the state-by-state behavior below. | No claim of workspace-wide effect before confirmation; no automatic upload, delivery, replay, revival, or cancellation. Pause isn’t a stop button for native agents, nor does it affect already claimed or delivered items or in-flight provider calls. |
| **Delivery or provider send won the race** | “Delivered before your withdrawal. It can’t be recalled.” For a known provider send whose response cannot be used: “Sent to [provider]. Permission changed before the reply could be used. The reply was discarded.” If outcome is unconfirmed, say that instead of claiming no disclosure. | Don’t hide the transfer from the receipt, show the invalid result or derivatives, or promise deletion at the recipient/provider. |

### What Pause and Resume change

This proposed shared control covers this person’s handoffs in the named workspace only after server confirmation. The offline prototype simulates the policy for the current rehearsal only.

- **Local draft or new request:** Pause blocks new submissions on this Mac immediately; drafts stay local. Until shared scope is confirmed, show the last confirmed shared state and do not promise that a pending shared item is held.
- **Pending, accepted but waiting for content, or queued:** A confirmed shared pause holds all undelivered, unclaimed items in scope. They keep their original expiry, cannot upload content, redeem a grant, or be claimed, and still offer **Withdraw before delivery** to the sender. Expiry and withdrawal can close an item while held. An already claimed item is beyond the pause boundary; show its last confirmed status and don’t imply it was recalled or definitely delivered if delivery is not confirmed. Delivered items and in-flight provider calls are unchanged.
- **Resume:** Only new handoffs are re-enabled in the confirmed scope. For an unexpired held item, show “Held during pause — confirm again to continue.” Require an explicit fresh confirmation of that exact item, a fresh applicable author/recipient consent check, and current policy and binding checks before release. If a new decision or grant is required, get it through the normal trusted flow. If the item expired, was withdrawn, or lost eligibility, do not replay it or reset its deadline.

## Cockpit and weekly receipt

Make **Local draft**, **Waiting for [person]**, **Accepted · not delivered**, **Queued for delivery**, **Held during pause**, **Delivered**, **Denied**, **Withdrawn**, **Expired** and **Blocked** distinct. Distinguish **Sent to provider** from **Response used**; neither proves an agent finished the task. Give handoff status text as well as color, and let an updated status explain what happened and who can act now.

A weekly receipt shows the person’s transfers with time, final status, named destination/audience, provider/account/stated retention where applicable, redaction count when appropriate, and whether an eligible rule was used. The confirmed local-only event can read “This device · no provider contacted”; keep it in local history, not an automatic hosted transfer log. Keep content, raw previews and unapproved drafts out of receipts; owner views remain limited to authorized aggregate counts. Offer **Withdraw before delivery** only while eligible, **Revoke future rule** on applicable rules, and a plain **No recall after delivery** explanation. “Remove from this view” or any existing server-delete action must never imply removal of a delivered copy.

## Cognitive walkthrough: can people tell what will happen next?

Method: the local *HCI Course Papers — Reading Index* lists Polson et al., “Cognitive walkthroughs” (dated 1992 in the index; its saved item is a 1991 preprint), Norman’s “Cognitive engineering,” Nielsen and Molich’s “Heuristic evaluation of user interfaces,” and Houde and Hill’s “What do prototypes prototype?” Use these as design prompts for discoverability, mapping, feedback, and limits of a prototype. Only the index was consulted; this is a design inspection and proposed user-test script, not evidence from the full readings, user research, or a rendered test.

| Task / prior experience | Right goal? | Notice the action? | Map the action to the result? | Recognize progress or recovery? |
| --- | --- | --- | --- | --- |
| **A · First use:** “Continue this note in my other tool.” | Based on existing work; no Goal setup detour. | **Hand off selection** sits beside selected text. | “This device · no model request” next to **Send once**. Risk: the word “send” alone sounds external. Don’t display the button without its destination explanation. | “Ready to read · nothing ran” plus a link to the actual local view. Ask where the copy went and whether a model ran. |
| **A · Repeat:** The last Codex thread changed. | Continue the note, not blindly resume the old thread. | Destination still visible with a nearby **Change**. | Invalid old target is not selected; review changed target and exact text. | Ask the person to identify the new destination before sending; test that no stale target receives it. |
| **B · First and repeat:** “Bring just this Claude note to Codex.” | Copy a selection, not migrate the chat. | Look for explicit import availability; cloud source label is always visible. | Local preview and external-provider decision are different surfaces/actions. | Ask where the original may be kept, what has moved, and whether a provider was contacted now. |
| **C · First:** Person A asks; Shruti opens an unfamiliar inbox card. | A asks for receipt; Shruti decides whether to receive. | Related statuses show **Withdraw before delivery** for A and **Accept once**/**Deny** for Shruti. | “One copy to read” and a named sender are visible without showing the selection. | Ask both to identify who must act now; ask Shruti whether anything ran and A whether there’s still time to withdraw. |
| **C · Repeat:** Return from sign-in or a connection loss. | Complete the original decision only if still current. | Return to the refreshed card and focus the available action or recovery message. | State label (`Accepted` vs. `Delivered`) is not conveyed by color alone. | Ask Shruti what arrived, and A what **Withdraw before delivery** can still do; demonstrate that an old click does not replay. |
| **D · First rule / repeat receipt:** “Let matching review notes through, only for this Goal.” | Narrow exceptions are optional; one-time still works. | **Always for this goal** is visible only in eligible settings and not stuck to the accept button. | Rule review names Goal/sender/kind/limits; no blanket permission. | For a matching request, identify which consent the rule covered. Find **Revoke future rule** from the receipt and explain the effect on pending versus delivered items. Repeat after the Goal ends. |
| **E · First and repeat:** Mostly redacted, expired, or no isolation. | Preserve work without making an unsafe transfer. | Inline reason and one safe next action; no send override. | Retry/renew is visibly a fresh decision. | Ask where the draft is, what has left, and whether reconnecting will retry it. |
| **E · Pause and repeat after Resume:** An accepted note has not arrived. | Stop new requests and hold undelivered work, not recall it. | **Pause new handoffs** states what it holds; the cockpit distinguishes local from confirmed shared status. | **Resume** allows new requests only. The held card offers fresh confirmation when eligible and keeps its original expiry and **Withdraw before delivery**. | Ask what happens to held, expired, and delivered items. Verify that resuming alone does not deliver the accepted note. |

Prototype review prompts: attempt A and C with no Goal and no coaching. Observe where participants look before confirming, and ask them to predict the effect before they press the control. Rehearse a mostly redacted selection, a stale destination, and withdrawal both before and after delivery; check that participants can explain the difference without being told. On a narrow screen or with keyboard only, keep destination and effect adjacent to the primary action, make focus visible, give dialogs a named title and return focus on close, and announce confirmed status changes without announcing preview content. Do not count a successful click as successful understanding.

## Authority and open decisions

- [Transfer authorization](../../specs/align/transfer-authorization.md) distinguishes author choice, recipient consent, a limiting owner ceiling, released capabilities and single-use grants. These flows propose an origin-local preview and content-free pre-author boundary consistent with the [Pilot 1 proposal](../PILOT1_CONTENT_TRANSFER_PROPOSAL.md); neither the fixture’s digest/length fields nor the older browser outbox wording establish permission to disclose them to solicit consent. Reconcile the contracts rather than silently implementing a departure.
- [Goals and proposals](../../specs/align/goals-and-proposals.md) governs Goal eligibility and visibility. [Budgets](../../specs/align/budgets.md) governs the estimate, privacy and home-team attribution; neither part grants transfer or execution authority.
- Before any real-content build, close the questions on sanctioned source ingress, verified local ownership and author decision binding, the pre-author/recipient metadata allowlist, request expiry, authoritative pause scope and confirmation, the pause/withdrawal races at the delivery boundary (including claim), and independent isolation and provider authorization. Record Sean’s review, independent experience/origin review, and renewed founder ratification; RELAY-05 database and SPEC-001 rollout/rollback evidence remain separate from enabling content or hosted relay.

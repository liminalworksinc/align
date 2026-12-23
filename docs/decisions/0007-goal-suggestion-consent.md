# ADR 0007: Consent for goal suggestions

- Status: Accepted 2026-11-30. Founder sign-off ("sign it off"), after the ChatGPT review on PR #123 and her Nov 30 rulings.
  **Amended 2026-12-11** (founder ruling): the independent-model row below changes; see "Amendment, Dec 11" at the end.
- Packet: LIM-2527. Rewritten under LIM-2529.
- Builds on [ADR 0006](0006-session-data-boundary.md) and the grant model in `specs/align/transfer-authorization.md` (originally introduced on PR #117).

## The ordering (decided 2026-11-25)

The founder's words: "yes send that ordering".

1. **Goal suggestions: the agent's own session first.** The agent does the analysis in its existing session and account,
   and hands Align only the structured result through the MCP tool. No new vendor, no Liminal model cost. The person
   confirms the suggestion, and **that confirmation is the check**, so the earlier "abstain until the harness can prove
   the provider and account" gate is dropped for this use.
2. **Anything a person relies on to judge an agent uses an independent model, never the same agent grading itself.**
   That covers model limit checks (ADR 0008). It runs under the vendor rules below.
3. **No subscription login.** Align never offers Claude.ai login or routes through a person's Pro or Max credentials.
   Anthropic's terms forbid this for third-party apps
   ([legal and compliance, "Authentication and credential use"](https://code.claude.com/docs/en/legal-and-compliance.md)).
   MCP sampling: revisit when Claude Code or Codex documents support for it. As of 2026-11-25 the Claude Code MCP
   documentation does not mention it.
4. **Elicitation is not proof of a person,** because hooks can answer it in headless runs. Consent stays browser-only
   (ADR 0006).

## Decisions

| Decision | Ruling | Alternatives considered |
| --- | --- | --- |
| Metadata default | Keep the November 12 default. Rules are computed on this machine. | Revisit in a separate decision. |
| Own-session route (formerly "tier 3, session question") | **Kept, and first.** The agent's own session analyses its own work and returns a structured suggestion through MCP; the person confirms it. (Decided 2026-11-25. Her interview answer "Keep it" kept the route; the later ordering ruling removed its abstain gate for goal suggestions.) | Ask a separate fork, or omit this route. |
| Independent model (formerly "tier 3, decision provider") | **Liminal's account by default.** Off until the workspace owner picks a provider from a Liminal-supported list: Anthropic, OpenAI or Google. It then runs under Liminal's account, with Liminal as processor and the provider named as subprocessor. A workspace may bring its own key instead. **No default provider.** (Decided 2026-11-25; replaces "the person's own provider and key" and the TypeSafe Jev default.) | The person's own key; a default provider. |
| When the independent model is used | For anything a person relies on to judge an agent (ADR 0008's limit check). Goal suggestions use the own-session route. (Decided 2026-11-25.) | Use it for suggestions too. |
| Vendor rules | The author opts in, in the outbox or by a goal rule they set for their own sends (decided 2026-11-30, ADR 0006); secrets removed on the machine first; mostly-redacted payloads refused; the recipient named on the grant; every send on the receipt; the owner can veto, and under Regulated vendor sends are off. (Decided 2026-11-25; ADR 0006.) | |
| Dispatch permission (independent model) | A server-issued, single-use grant per PR #117, bound to the digest of exactly what is sent. The device sends to the provider, then redeems the grant; the answer is used only after a successful redeem. A policy change voids the grant. | A cached policy. |
| Own-session suggestion: what reaches Align | The structured result only (the suggested goal, from the person's bindable goals, or none), handed over through the MCP tool. No prompt or transcript text. **Metadata, no grant:** it is treated like a binding, and the person's confirmation is the check. (Decided 2026-11-30, her answer "Metadata, no grant".) | A grant per suggestion. |
| Branch provenance | Use the local Git snapshot from the turn, with unknown branch when a snapshot is missing. (Unchanged.) | Send only the saved repo alias and prompt. |
| Abstention | **Retired for goal suggestions** (the ordering ruling: the person's confirmation is the check). The earlier independent fit answer and minimum score and margin do not apply to the own-session route. Any future independent suggestion workflow needs its own decision. (Decided 2026-11-25.) | Keep the gate. |

## Trust wording (proposed future behavior, not shipped; for the trust page and the consent screen once built)

> **Goal suggestions.** Your own coding agent reads its session and suggests which goal it serves. Align receives the
> suggested goal, not your prompts or transcript, and you confirm it.
>
> **Limit checks.** When your workspace owner turns them on and picks a provider (Anthropic, OpenAI or Google), Align can
> ask an independent model whether an agent's bounded final reply crosses the limits set on the goal. It runs under
> Liminal's account; Liminal is the processor and the provider is a subprocessor. Your workspace may use its own key
> instead. Known secret formats are removed on your machine first, so check the exact text for others. Each send names who
> receives it, and every send is on your weekly receipt. Nothing of yours is sent unless you allow it, once or for your
> own sessions on a goal. None of it is used to train or tune a model unless you opt in.

Tier 2, deliberate excerpts and central transcripts stay under ADR 0006 and ADR 0008.

## Amendment, Dec 11, 2026 (founder ruling): who runs a model check

Why: the founder asked for less setup friction and better activation without weakening security. The Nov 30 row
("Liminal's account by default") required Align's server to relay prompts; a Dec 7 spec note required every team to bring
a key. Both add friction or exposure up front.

| Tier | What runs the check | Setup | Who sees the words |
| --- | --- | --- | --- |
| **Default** | A fresh, separate session of the person's own coding agent (Claude Code or Codex), started on their machine; the other provider when both are installed | None | Only the provider they already use; never Align's server |
| Upgrade | The person's own API key, pasted once, kept in the OS keychain, sent directly from the device | One paste | The chosen provider; never Align's server |
| Managed | Liminal's account, relayed by Align (her Dec 4 answer, "Align relays, disclosed") | Owner turns it on | Align, in transit, disclosed on the preview and every receipt; off under Regulated |

A same-provider check is labelled "independent session", never "independent model": it has no shared context, but it is
the same model family (this keeps the Nov 25 rule against an agent grading itself honest).

**Terms gate (founder ruling, Dec 11, "Safe split").** The default runs automatically only when the person's agent
authenticates with an API key or third-party inference credential. On a Pro/Max subscription login, Align shows the exact
check command for the person to run themselves, or offers the Upgrade tier, until Anthropic confirms that a tool starting
the user's own unmodified CLI is not "routing requests through ... plan credentials on behalf of their users"
(legal-and-compliance page, read Dec 11; it does not address this case). OpenAI's terms for Codex, checked Dec 11, do
not clearly address it either, so Codex is gated the same way.

Unchanged: secrets removed on the machine first, mostly-redacted payloads refused, the recipient named on every grant,
every send on the receipt, the author's consent or own goal rule, the owner's veto, no training without opt-in.

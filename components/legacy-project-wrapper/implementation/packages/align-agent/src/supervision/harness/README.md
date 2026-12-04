# Generated harness conversation fixture

This is a local rehearsal of the [proposed conversation walkthroughs](../../../../../../../../docs/design/v3-magic-ux-flows.md), not an Antigravity, Claude Code, Claude Web, or Codex integration. The adapter has no server, CLI, transport, interpreter, hooks, process startup, filesystem, provider, or persistence. No profile configuration or tool registration ships with it. The default supervisor catalog is unchanged. The existing transfer rules still apply.

Tests explicitly construct `createFixtureConversationAdapter({ optIn: true, core })` with an in-process fixture core. That opt-in selects the test surface; it is **not consent**. The surface has MCP-shaped `listTools` and `callTool` results, but does not implement MCP transport, sessions, negotiation, or an installed connector. The conversation lines below are illustrative, not prompts that work in a harness today.

| Generated conversation | Argument to `align_fixture_conversation` | Rehearsed behavior |
| --- | --- | --- |
| “Stage the empty-state example for a second opinion.” | `{"action":"prepare","example":"empty_state_copy"}` | Inert staged draft; shows From, To, Scope, simulated destination and limits. No Goal, sent request, or execution. |
| “Ask for a separate decision.” | `{"action":"request_confirmation"}` | Requests a decision but cannot enter, verify, infer or relay an approval. The adapter has no proof or grant inputs. |
| “Start the review.” | `{"action":"start_review"}` | The core must independently determine current eligibility. The prior request is not approval; if confirmation is still needed, nothing is sent. |
| “Ask what a returning reader should see.” / “Ask about the next action.” | `{"action":"follow_up","question":"returning_reader"}` or `{"action":"follow_up","question":"next_action"}` | One fixed review, at most three attempted turns, no duplicate follow-up or rebind. The core may impose stricter limits; suspected dispatch is not retried. |
| “What was sent?” | `{"action":"receipt"}` | Last observed generated review event, fixed metadata only. A simulated send, no send, and unknown dispatch are distinct. No bytes, digest, proof, IDs, or result. |
| “End this review.” | `{"action":"end_review"}` | Close this conversation's future turn requests; report core revocation only if confirmed. Not runtime STOP. |
| “Pause new handoffs.” / “Resume new handoffs.” | `{"action":"pause_handoffs"}` / `{"action":"resume_handoffs"}` | Pause blocks locally at once. Shared state is reported only when the core confirms the fixture transition. Resume does not release holds, replay work, or reopen this instance's old review. It does not cancel work already in flight. |
| “Request a fresh decision for the held handoff.” / “Withdraw this handoff.” | `{"action":"request_held_confirmation"}` / `{"action":"withdraw_handoff"}` | The fixture core owns eligibility and original deadlines, and orders withdrawal against delivery. No hold release or recall from this adapter. |
| “Bring the selected Claude Web note.” | `{"action":"prepare","example":"claude_web_note"}` | Refusal before a core call: no sanctioned, verified export; no import, attachment or alternate route. |

## Broker composition boundary

The Wave 2 broker exposes `preview(source, budget)`, `execute({ source, budget, grant, proof })`, `useResult(grant, proof)`, and `stop()`. The fixture composition, **not** this adapter, resolves a generated example to the broker's closed corpus. It owns binding, confirmed scope and budgets, verifies an independent exact-request authorization, and separately evaluates local result use. No selection bytes, issuer, grant, proof, hashes, result, or account selectors cross the adapter's `FixtureConversationCore` port.

Pass only a normalized status to the adapter's `runTurn` response: `not_sent`, `dispatch_unknown`, `awaiting_return`, `result_discarded`, or `result_used`. Only map status to a simulated send when the broker outcome evidences it; a `useResult` refusal alone says nothing about dispatch. `awaiting_return` or `result_discarded` can show a fixed, locally actionable checklist for the invented example, never text derived from the withheld result. `result_used` indicates local use only and is not a grant to disclose to the harness. Unknown dispatch closes this review without retry. Core-side `stop` may end future authorization but must not be represented as verified whole-scope stop.

Unit tests use stub ports; they do not compose the broker, implement authenticated invocation, verify an OS decision, run shared Pause against a relay, or attest to CX-01 or CX-02. No live or installed integration, accessible decision UI, sanctioned Claude Web origin, or verified cloud return is claimed.

---
name: Align
summary: Lets each person change a goal only with the approval of someone entitled to approve for it, and keeps the coding agents working toward that goal current with it.
kind: product
---

# Align

Align is a web application, a read-only MCP server and a local agent package. People in an organization sign
in as themselves, set goals that roll up from team goals to company goals, and change another team's goal
only with the approval of someone entitled to approve for it. Coding agents (Claude Code, Codex, Antigravity,
Cursor, and Gemini CLI) that
people choose to share count toward a goal: they receive its current version and any change to it at the
next turn, their usage is metered locally (or marked unmetered where cloud-billed) and reported per goal, and their owner or a workspace owner can
stop them. Connected AI apps read the same goals and decision records through MCP, as the person who
connected them. People can also exchange redacted code reviews and edit requests through Teammate requests
(`/app/inbox`, and `/app/h/<token>` links, each for one person) and run multi-provider BYOK reviews
or undoable sandbox edits (`patch_worktree` zero-Docker or sealed container) confirmed locally with macOS
Touch ID or Linux/SSH Ed25519 TTY keys.

## Scope

This corpus specifies the target behavior of the implementation at the
repository root (`app/`, `lib/`, `packages/`) after the owner's decisions of 2026-10-30: every feature
works for any organization, everyone signs in as a person (no shared passcodes), and the goal-sessions model
(formerly "v2") is the only model. The earlier Northstar demo, custom `w_` workspaces and their passcode,
proposal, directive and capture flows are retired; the corpus at commit `0933523` records that earlier
behavior. It describes observable behavior (HTTP and MCP interfaces, authorization rules, state transitions,
agent hooks and screens), not the framework, hosting, or language choices.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Person | A signed-in account (Google, GitHub or email one-time code). Nothing in Align is reached with a shared secret |
| Workspace | One organization's isolated space (`ws_…`), whose members have the role `owner`, `member` or `viewer` |
| Team | A named group of members inside a workspace (stored as a "pod"); each member of a team is a `lead` or a `member` |
| Goal | An objective with immutable versions, owned by one person and optionally by one team; a `company` goal belongs to the workspace owners |
| Approval set | The people any one of whom may approve on a goal's behalf: its owner, its team's leads, and for a company goal the workspace owners |
| Alignment | A consented link that makes a goal contribute to another goal, or makes chosen sessions work toward a goal |
| Team budget | A monthly planning amount in estimated list-price US dollars for a team; reaching it never stops work or grants authority |
| Home team | The person's one current team chosen for future spending periods in no goal, defaulting to their earliest joined team |
| Spending period | The portion of a shared session from one goal binding or no-goal binding until its next binding or sharing ends; its captured team determines where usage counts |
| Allowance | The amount a browser request may receive under a team's recorded budget rule without an individual approver, subject to its monthly ceiling |
| Monthly allowance ceiling | The total that can be granted under a team's allowance in that UTC month, including grants that later expire |
| Effective budget | The month's base budget including applicable grants; an absent base means no effective budget |
| Second look | One referral of a declined budget request for a decision by a different eligible workspace owner |
| Known priced subtotal | The sum of requests with list-price estimates; incomplete pricing or attribution can make it only a lower bound |
| Budget request | A recorded request for more team budget; a device request always waits for a person |
| Change request | A proposed new version of someone else's goal, approved or rejected by the goal's approval set |
| Session | A coding-agent session (Claude Code, Codex, Antigravity, Cursor, or Gemini CLI) that its owner shared toward a goal, identified by a keyed `session_key` |
| Directive | A sequence-numbered message Align delivers to a person's running sessions: `goal_version`, `binding_changed`, `binding_suspended`, `stop` or `resume` |
| Mode L | The default local mode: the server answers only loopback requests on one machine, with a local owner account |
| Hosted | The internet-facing mode (`HOSTED=1`) |
| Sample workspace | "Northstar (sample)", an ordinary workspace any person can create to see Align's flows |

## Parts

- `goals-and-proposals`: goals and their versions, approval sets, alignments, change requests and their evidence, and the sample workspace
- `directives`: directives to running agents, receipts, and stopping and resuming an agent
- `mcp`: the read-only MCP server (with an opt-in scope for adding evidence links), its OAuth authorization server and the `align-connect` stdio relay
- `workspaces`: identity and sign-in, workspaces, members, teams, invites, devices, shared sessions, usage and spend, activity, and hosted mode
- `budgets`: monthly team budgets, estimated team spend and recorded requests for more
- `metrics`: content-free product events, operator-recorded LOIs and the operator's metrics report
- `local-agent`: the `align` CLI, its hooks across five coding harnesses (Claude Code, Codex, Antigravity, Cursor, and Gemini CLI) and its local plugin for OpenCode, the one-pass sync, local metering, multi-provider BYOK reviews, and zero-Docker `patch_worktree` / sealed-container sandboxes
- `session-audit`: `align audit`, the local audit of a person's own coding sessions, and its comparison of the days before and after a change
- `transfer-authorization`: server-issued single-use grants bound to exact redacted digests, browser and native consent boundaries, standing rules, author outbox, owner ceiling presets, `/app/h/<token>` links whose files stay on the sender's computer until they are accepted, and weekly receipts
- `interface`: the public `/` landing preview, the web app under `/app` (including `/app/inbox`, `/app/h/<token>`, and `/app/approval-key`), and the OAuth consent page
- `work-record`: stamps that tie agent commits and PRs to the goal version in context, and the work record of each shared session per goal version with its review (specified, not built)

# Roadmap

<!-- For readers. The work queue is active-work.md: when an item there changes what a reader sees, change this page too. -->

[Align README](../../README.md) -> roadmap

Align is open source and early. The released version is 0.5.0, and no outside team has independently evaluated it yet. This page was last checked against the code on December 22, 2026.

## What works today

- **Goals.** A plan is a goal with versions, measures and limits. Its owner can save a new version directly. Anyone else on the team, except a viewer, can propose a change, the goal's approvers decide, and an approver launches the new version.
- **Delivery.** Hooks bring a launched version to the Claude Code, Codex, Cursor, Gemini CLI and Antigravity sessions a team shares. In 0.5.0, start a new Cursor session to get it there.
- **Holds and stops.** A hold pauses every shared session on a goal: once it has reached the computer, Align refuses every tool call, reading included. A stop pauses one session and leaves only the app's read-only tools working. In 0.5.0, both can miss an Antigravity subagent.
- **A look at your own logs.** `align audit` reads the Claude Code and Codex logs on your computer and shows which instructions you keep repeating. It needs no account and sends nothing.
- **Reviews and edits.** Reviews with your own model provider, sandboxed edits that you approve and can undo, and requests between teammates.
- **Token use.** Usage by goal, estimated at list price, and monthly team budgets with notices at 80% and 100%.
- **Goals in other AI apps.** Apps that connect over MCP can read goals.

You run Align yourself, on your own computer or on a server you host. The limits are listed under [What Align does not do yet](../../README.md#what-align-does-not-do-yet).

## Built, not released yet

These are on the main branch and not in 0.5.0. The [changelog](../../CHANGELOG.md) has the details.

- **New versions in a running Cursor session.** They arrive after the agent's next tool call.
- **Which version a commit was made under.** If you agree to it, Align records the goal version the agent had for each commit a shared session makes.
- **Questions to a goal's owner.** When an agent's work may cross a limit, it can ask the owner once, and the answer reaches its next turn. Off unless you turn it on.
- **Several agents on one computer.** File locks, messages and pushes that wait for your approval, and handoffs from one agent to another. The background part is off unless you turn it on.

## What is being worked on

- **Checks inside running apps.** How each coding app handles a blocked call and a time limit, and approvals answered from inside the app.
- **Token totals.** Checking that each request is counted once, under the right goal, when a session moves between goals.
- **Sharing choices.** Keeping what each person chose to share through syncs and upgrades.
- **Help from a model.** Suggesting a goal for a session, and comparing a finished turn with the goal's limits. Both stay off until the page where a person agrees to them is built.
- **Hosting.** Running Align as a service, so a team does not need its own server.

## Not planned right now

- **Waking an idle agent when a plan changes.** A new version, a hold or a stop reaches an agent the next time someone uses that session.
- **Budgets that stop work.** Reaching a team budget sends a notice and blocks nothing.
- **Single sign-on (SAML or OIDC) and SCIM.** They wait for a team that needs them.

Something missing? [Open an issue](https://github.com/liminalworksinc/align/issues).

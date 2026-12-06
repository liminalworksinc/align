# Align

**Align keeps your team and your coding apps on the approved plan.**

Align combines four pieces in one workflow:

- **Team goals and goal proposals in the web app.** Define versioned company and team goals with clear owners, limits, and measures. Anyone can propose a change on **Goal proposals** (`/w/<ws>/requests`), only the goal's approval set can decide, and approved updates reach sessions only when launched.
- **Local coding-app integration (`align`).** Pair your computer, connect chosen Claude Code and Codex sessions to a goal, track token usage and list-price spend locally, and deliver approved goal updates, requests, stops, and holds into running sessions.
- **Isolated Codex code reviews and undoable sandbox edits.** Turn on local coordination with `align on` to ask Codex for a code review or an isolated sandbox edit from your coding app, confirmed with macOS Touch ID (or your Mac password), logged in `align sent`, and reversible with `align undo`.
- **Teammate inbox (`/app/inbox`).** Send and receive code reviews and edit requests across teammates in your workspace, approve once or save a permission, or land incoming edits on a new draft branch without touching your working files.

Built by Sean Nejad and Shruti Rajagopal Nejad at Liminal.

## What it does today

- **Home shows what needs your decision.** Each workspace opens on Home with goal proposals, team asks, budget requests, and alignment requests waiting on you, what you are part of that waits on someone else, active goals, and when each connected AI app last read the goals (or last connected, if it has not read goals yet). Only a goal read counts as a delivery receipt; every agent-status item is labelled delivery receipt, agent reported, or not observed, and a failed read shows unknown rather than zero.
- **People, not shared passcodes.** Everyone signs in as themselves with Google or GitHub (when configured), a passkey, or a one-time email code (printed on your computer in local mode). Workspaces have owners, members, and viewers; teams have leads and members. Sensitive actions require a fresh sign-in from the last 15 minutes.
- **Goals with versions and limits.** Company and team goals carry measures, limits (must, must not, out of scope), target shares of agent time, and dependencies. Every change creates a new immutable version while keeping earlier versions. Pasting meeting notes suggests limits locally using plain sentence rules without calling a model.
- **Only the approval set decides.** A member proposes a change to a goal they do not own. Only the goal's owner, its team's leads, and (for company goals) workspace owners can approve, suggest a change, or decline with a reason. One approval is enough, the server refuses anyone else (HTTP 403), and an approved proposal remains as its decision record. A counter-proposal can attach an "Accept if..." condition that only the requester confirms; it is never a gate and never claimed verified.
- **Approving is not launching.** Approving records the decision as "Approved, not yet launched" while connected sessions stay on the current version. Someone in the approval set or a workspace owner then launches it to publish the new version to connected sessions (or approves and launches in one step, or chooses "Not yet"). If a newer version lands or the goal closes first, an unlaunched proposal is superseded and never reaches sessions.
- **Coding-app sessions stay current.** The `align` CLI pairs a computer, shares chosen Claude Code and Codex sessions toward a goal, meters token usage locally, and delivers goal updates at the next turn. Approvers can send a replan, checkpoint, or switch-goal request, stop a session, or place a goal hold that blocks tools until released.
- **Isolated Codex reviews and undoable sandbox edits.** Run `align on` to configure your macOS Touch ID approval key, provider key, isolated sandbox image, and teammate link. From your coding app you can request an isolated Codex code review or sandbox edit. Every transfer is recorded (`align sent`), every applied change can be reversed (`align undo`), daily spend is capped (`align limit`), and saved permissions are managed with `align permissions`. (`align v3 ...` remains available as a compatibility alias.)
- **Teammate inbox (`/app/inbox`).** Share code reviews and edit requests between teammates in your workspace. Approve a request once, save a permission for a teammate or repository, decline, or save incoming edit requests onto a new draft branch without changing your working files. Manage requests in the web app at `/app/inbox` or from your terminal with `align inbox`, `align approve`, `align decline`, `align withdraw`, and `align drafts`.
- **Read-only MCP for AI apps.** Connected AI apps read goals with limits, goal proposals with evidence, decision records, directives, team asks, agent activity, and a short brief through `/api/mcp` over OAuth, acting as the person who connected them. No tool can create, change, propose, or approve goals. An app granted the opt-in `changes:evidence` scope can attach agent-reported evidence links. The Apps tab provides paste-ready setup lines for Claude Code and Codex.
- **Evidence, asks, alignments, and spend.** Proposals carry an Align-recorded goal snapshot plus typed links (PR, CI run, incident, dashboard, doc) labelled self-reported or agent-reported. Track cross-team asks, goal alignments, monthly team budgets, target shares of agent time, and decision value timelines. Every `/app` page fits a 390-pixel phone screen without sideways scrolling.
- **Runs in local mode or hosted mode.** Local mode runs on one computer with zero external setup. Hosted mode sends email codes, supports creation codes and bot checks before workspace creation, and serves public `/privacy` and `/trust` pages.

## What it does not do yet

- **It does not verify evidence or outcomes.** Evidence links are labelled by who added them and never checked. Align records goal reads and delivery receipts, not whether an agent's work met the goal.
- **Goal updates and holds reach only sessions connected through the `align` CLI.** Goal updates, requests, stops, and holds reach Claude Code and Codex sessions using the CLI hooks. An AI app connected only through MCP can read goals, not be stopped by Align.
- **It does not know which goal version an MCP app acted on.** Home and Apps show when an app last connected and when it last read goals, not how it used them.
- **Goal decision records are not cryptographically signed.** Workspace decision records live in Align's database without external signatures (separate from macOS Touch ID confirmation signatures used for local transfers and teammate inbox approvals).
- **No outside team has completed an independent evaluation yet.** Align is an active prototype that has not yet been deployed for outside teams.

## Quick start

- Follow the [getting started guide](docs/user/getting-started.md) to run Align in local mode, pair the `align` CLI, and turn on isolated reviews and Teammate inbox coordination.
- See the [implementation guide](components/legacy-project-wrapper/implementation/README.md) for local mode settings, hosted mode (`HOSTED=1`), operator commands, and test suites.
- See the [`align` CLI guide](components/legacy-project-wrapper/implementation/packages/align-agent/README.md) for all commands, hooks, saved permissions, and the Align background service.
- Browse the [project guide](docs/README.md) for architecture and roadmap docs. The behavioral contract lives in [`specs/align`](specs/align).

### Verification with `litai`

The repository check runs `litai verify` at a pinned Literate AI revision. Use [`scripts/litai.sh`](scripts/litai.sh) to run the same revision locally (it installs `litai` into `.venv/litai` on first run):

```sh
./scripts/litai.sh verify
./scripts/litai.sh project test-receipt run-retained --project . --timeout-seconds 3600 _build/receipt.json
./scripts/litai.sh project test-receipt update _build/receipt.json
```

Requires Python 3.11 or newer, or `uv`. The revision pin lives in `LITAI_SOURCE` inside [`.github/workflows/litai-verify.yml`](.github/workflows/litai-verify.yml).

## Release Engineers

Only these GitHub logins may change the release state, cut a release line, or publish a major or minor release with `litai release` (see [`literate.release.json`](literate.release.json)):

- `allsmog`
- `liminalshruti`

<!-- literate-ai:parent-repositories -->
- Parent repository: [github.com/jordanhubbard/literate-ai](<https://github.com/jordanhubbard/literate-ai>)
<!-- /literate-ai:parent-repositories -->

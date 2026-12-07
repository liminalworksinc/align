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
- **Agent time follows priorities.** A goal can carry a target share of the workspace's agent time, set in a version by its owner or proposed by anyone in a reallocation that each goal's approvers approve and someone launches. The Spend tab shows agent time (fresh tokens) per goal against its target over 7 days and six weeks. With steering on (a workspace owner's switch), a session that starts on a goal well over target while another is well under gets one line saying so; see [docs/ALLOCATION_EXPERIMENT.md](docs/ALLOCATION_EXPERIMENT.md).
- **Read-only MCP for AI apps.** Connected AI apps read goals with limits, goal proposals with evidence, decision records, directives, team asks, agent activity, and a short brief through `/api/mcp` over OAuth, acting as the person who connected them. No tool can create, change, propose, or approve goals. An app granted the opt-in `changes:evidence` scope can attach agent-reported evidence links ([docs/MCP.md](docs/MCP.md)). The Apps tab provides paste-ready setup lines for Claude Code and Codex.
- **Evidence, asks, alignments, and spend.** Proposals carry an Align-recorded goal snapshot plus typed links (PR, CI run, incident, dashboard, doc) labelled self-reported or agent-reported. Track cross-team asks, goal alignments, monthly team budgets, target shares of agent time, and decision value timelines. Every `/app` page fits a 390-pixel phone screen without sideways scrolling.
- **Runs in local mode or hosted mode.** Local mode runs on one computer with zero external setup. Hosted mode sends email codes, supports creation codes and bot checks before workspace creation, and serves public `/privacy` and `/trust` pages.

## What it does not do yet

- **It does not verify evidence or outcomes.** Evidence links are labelled by who added them and never checked. Align records goal reads and delivery receipts, not whether an agent's work met the goal.
- **Goal updates and holds reach only sessions connected through the `align` CLI.** Goal updates, requests, stops, and holds reach Claude Code and Codex sessions using the CLI hooks. An AI app connected only through MCP can read goals, not be stopped by Align.
- **It does not know which goal version an MCP app acted on.** Home and Apps show when an app last connected and when it last read goals, not how it used them.
- **Goal decision records are not cryptographically signed.** Workspace decision records live in Align's database without external signatures (separate from macOS Touch ID confirmation signatures used for local transfers and teammate inbox approvals).
- **No outside team has completed an independent evaluation yet.** Align is an active prototype that has not yet been deployed for outside teams.

## Quick start (local mode)

Requires Node.js 24 or later. See the [getting started guide](docs/user/getting-started.md) for a walkthrough, the [`align` CLI guide](packages/align-agent/README.md) for CLI commands and hooks, and the [project guide](docs/README.md) for architecture and roadmap docs. The behavioral contract lives in [`specs/align/`](specs/align/spec.md).

```sh
npm ci
npm run dev        # or: npm run build && npm start
```

The server binds `127.0.0.1:3100` and answers only loopback host names. On its first start with an empty data directory it creates one account, **Local owner** (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`), and prints a sign-in link:

```
Align sign-in for owner@align.localhost: http://127.0.0.1:3100/app/sign-in?email=owner%40align.localhost&code=123456
```

Open it, enter the code, then create a workspace or the Northstar sample on `/app`. The same line is written to `data/v2/sign-in.txt`. A code lasts 5 minutes; for a fresh one, with the server running:

```sh
npm run sign-in-link            # or: npm run sign-in-link someone@example.com
PORT=3800 npm run sign-in-link  # when the server runs on another port than 3100
```

The server prints the new link in its own terminal. Any address can sign in by email code in local mode (the code is printed, never sent), so you can add people by inviting them from a workspace's People tab. Codes are limited per address: 3 for one address in 10 minutes. Everyone signs in from this one computer, so there is no per-client limit in local mode, only a machine-wide ceiling of `ALIGN_LOCAL_CODES_PER_HOUR` (default 60) an hour against a runaway script. A refused send says how long to wait; past the ceiling it says the whole machine is out of codes, and a restart clears it. The local owner's address is outside the ceiling, so `npm run sign-in-link` always gets you back in.

**Passkeys.** Once signed in, add a passkey on `/app/account`; then **Sign in with a passkey** (or pick it from the email field's suggestions) signs you in. In local mode passkeys work only at `http://localhost:3100`, not `http://127.0.0.1:3100`: a passkey needs a domain name.

**Sessions.** A browser sign-in lasts 7 days, extended each day it is used, and never more than 30 days (`ALIGN_SESSION_MAX_DAYS`) after you signed in. Approving a computer or an AI app, changing roles, removing someone, inviting an owner, deleting a workspace, adding or deleting a passkey, linking an account, and **Sign out everywhere** (on `/app/account`) need a sign-in from the last 15 minutes; the page asks you to sign in again and brings you back.

To connect a computer's coding apps, build the CLI and pair it:

```sh
cd packages/align-agent && npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # approve the code at /app/device
node dist/cli.js install                                # Claude Code and Codex hooks
node dist/cli.js on                                     # optional: Touch ID, sandbox, Teammate inbox
```

The CLI and its hooks require Node.js 24 or later and refuse an older Node with one message; `ALIGN_ALLOW_UNSUPPORTED_NODE=1` skips that check (for development on an older Node, unsupported). See [packages/align-agent/README.md](packages/align-agent/README.md) for all commands, and [docs/MCP.md](docs/MCP.md) to connect an AI app.

**Data.** Everything is in one SQLite file, `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), with a generated Better Auth secret beside it. One server runs per data directory: a second one exits with `Another Align server (pid <n>) is using <dir>. Stop it first.` Delete `data/` to start over.

**Local mode settings** (all optional): `ALIGN_DATA_DIR`, `ALIGN_LOCAL_OWNER_EMAIL`, `ALIGN_LOCAL_CODES_PER_HOUR` (the machine-wide ceiling on sign-in codes an hour, a positive whole number, default 60; hosted mode ignores it), `ALIGN_SECRET` (else generated into `data/.secret`), `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`, `ALIGN_SESSION_MAX_DAYS` (the absolute session cap, 1 to 365 days, default 30; local mode ignores a bad value).
`ALIGN_TEST_IDP=1` turns on email-and-password sign-up for tests only; with it, `ALIGN_TEST_NOW` (an ISO time) is the retention job's clock and `ALIGN_TEST_OAUTH_URL` (a loopback OAuth 2.0 stub) adds an `align-test` sign-in provider, for tests only (all three are refused in hosted mode). Google and GitHub access and refresh tokens are stored encrypted under `BETTER_AUTH_SECRET`; rotating that secret makes them unreadable, which Align does not mind (it never uses them).

**Retention.** The server applies the retention schedule in [docs/RETENTION.md](docs/RETENTION.md) at every start and every 24 hours: deleted workspaces are purged after 30 days, people who left become "Former member #n" after 30 days, audit rows go after a year, shared sessions are rolled up into per-goal daily totals after 13 months, and expired sign-in sessions (including any past `ALIGN_SESSION_MAX_DAYS`) are deleted, as are product events after 13 months.
`npm run admin -- retention run [--dry-run]` (or `node scripts/retention.mjs [--dry-run]`, the same command) runs it by hand against `ALIGN_DATA_DIR` (default `./data`); run it with the server's environment, since it reads `ALIGN_SESSION_MAX_DAYS` as the server does.

**Product events and the report.** The server records content-free funnel events in its own database (`v2_events`: an event name, the workspace, a keyed hash of the person, the time, and a few allowlisted counts or kinds; never an email, name, title, goal text, URL, repository, code, or token) from an access request to a workspace's first MCP read.
Nothing is sent anywhere; local mode records them on its own computer. `npm run admin -- report [--since YYYY-MM-DD] [--json]` prints the funnel, time to first value, weekly active workspaces, cohort retention, the share of sessions and spend connected to goals, and LOIs. LOIs are only ever recorded by the operator: `npm run admin -- events record loi_sent --workspace ws_... [--note-ref <ref>]`, and `loi_signed` only with `--verified-original`. The definitions are in [specs/align/metrics.md](specs/align/metrics.md). There are no settings.

## Session privacy

Sharing a session sends metadata by default. Choose `--signals` to share repo-relative paths and labels for a session or folder. Derived limit findings are off by default and can send a limited finding record only to a local Align server. Findings stay on your computer in hosted mode. Workspace owners can block either option. Run `align data-sharing` to review your choices and `align analysis show <session>` to inspect local results. Add `--json` to see the exact records Align acknowledged. Transcript content remains in its original files.

Model limit checks are a separate opt-in for the workspace decision service shown in its preview. Deliberate excerpts require their own opt-in and confirmation of each selected passage, named audience, purpose, and expiry. Read or revoke an excerpt from Sessions. Workspace owners can block model checks and new excerpts.

## Hosted mode (`HOSTED=1`)

One server behind an HTTPS edge (Fly.io), for one public origin. Only `/app*`, `/api/v2/*`, `/api/mcp`, `/oauth/*`, `/.well-known/*`, `/api/oauth/*`, the public trust pages `/privacy` and `/trust`, and static assets are served; `/` redirects to `/app` and everything else is 404.
The server refuses to start unless these are set:

| Setting | Value |
| --- | --- |
| `ALIGN_HOSTS` | The public host name(s), no loopback names |
| `ALIGN_PUBLIC_ORIGIN` | `https://<host>`, a host in `ALIGN_HOSTS` |
| `ALIGN_SECRET`, `BETTER_AUTH_SECRET` | 32+ characters each |
| `ALIGN_DATA_DIR` | An absolute path outside the app directory (the volume) |
| Sign-in | `ALIGN_EMAIL_API_URL` (https), `ALIGN_EMAIL_API_KEY` and `ALIGN_EMAIL_FROM`, or a Google or GitHub client |

`ALIGN_FIRST_OWNER_EMAIL` lets one address make the first account by email code, and its first workspace needs no creation code; after that, an email code signs in only an existing account, someone with a pending invite, or someone with an unused creation code bound to their address. `ALIGN_SESSION_MAX_DAYS` (optional, 1 to 365, default 30) caps how long a sign-in lasts; hosted mode startup refuses any other value. Passkeys use the public host as their relying party, so changing `ALIGN_PUBLIC_ORIGIN`'s host makes existing passkeys unusable. [docs/HOSTING.md](docs/HOSTING.md) has the image, the volume, and the deploy steps.

**Who may create a workspace, and abuse controls** (hosted mode only; local mode ignores all of these):

| Setting | Default | What it does |
| --- | --- | --- |
| `ALIGN_CREATION` | `codes` | `codes`: creating a workspace needs a single-use creation code; `open`: any signed-in person; `closed`: nobody (the kill switch) |
| `ALIGN_MAX_WORKSPACES` | 100 | Live workspaces on the server (`workspace_cap`); a deleted one waiting out its restore window does not count, and restoring it must fit again (409) |
| `ALIGN_MAX_OWNED_WORKSPACES` | 2 | Live workspaces one person owns (`owned_workspace_cap`; the same for a restore, 409) |
| `ALIGN_MAX_MEMBERS` | 25 | Members of one workspace, open invites included (`member_cap`) |
| `ALIGN_MAX_SESSIONS_PER_DEVICE_DAY` | 500 | New shared sessions per computer in any 24 hours (`session_cap`) |
| `ALIGN_TURNSTILE_SITE_KEY`, `ALIGN_TURNSTILE_SECRET_KEY` | unset | Cloudflare Turnstile on email-code sign-in, access requests, and workspace creation (both or neither; without them the server logs one warning) |
| `ALIGN_TURNSTILE_VERIFY_URL` | Cloudflare's | The siteverify URL (https; tests point it at a stub) |

`ALIGN_FOLLOW_UP_URL` (both modes, optional) is the decision value card's follow-up link on an approved Goal proposal: an https URL without credentials or a non-default port, or a `mailto:` with one address and only a subject. When it is unset, hosted mode links to its own `/app/request-access?interest=evaluate&via=value_card` and local mode shows no link; when it is set but not one of those, the card shows no link and the server logs one warning at startup.

People without a code ask for one at `/app/request-access`. The operator answers with the operator script, on the server (`fly ssh console -C "node scripts/align-admin.mjs ..."`, which has the server's environment) or locally with the server's settings:

```sh
npm run admin -- requests list --status pending
npm run admin -- requests approve ar_...        # an email-bound code, emailed when the email settings are set
                                                # (its link: ALIGN_PUBLIC_ORIGIN; without it, hosted mode refuses to send,
                                                # local mode sends this computer's local address and says so)
npm run admin -- codes create --email someone@example.com --days 14
npm run admin -- codes list                     # never shows a code
npm run admin -- workspaces list                # counts only, no people; deleted ones show when
npm run admin -- workspaces delete ws_... --yes # soft deletion: its owners can restore it for 30 days
npm run admin -- workspaces delete ws_... --purge --yes   # every row, now and for good
npm run admin -- retention run --dry-run        # the retention schedule: what it would do now
npm run admin -- report                         # funnel, time to first value, active workspaces, retention (no content)
npm run admin -- events record loi_signed --workspace ws_... --verified-original   # only with the signed original
```

Disposable email domains (`lib/v2/disposable-domains.json`, the CC0 disposable-email-domains list) cannot request access or create a workspace; they can still sign in when invited.

## Trust pages and the security pack

`docs/trust/` holds the security pack: the [privacy policy](docs/trust/privacy-policy.md), the [DPA cover note](docs/trust/dpa.md) (Common Paper DPA), the [subprocessor list](docs/trust/subprocessors.md), the [security overview](docs/trust/security-overview.md), and [questionnaire answers](docs/trust/questionnaire.md); the retention schedule is [docs/RETENTION.md](docs/RETENTION.md), and vulnerability reporting is [SECURITY.md](SECURITY.md). They describe the code, so change them with it. The app builds `/privacy` and `/trust` from those files (`lib/trust/`, `app/privacy`, `app/trust`), in both modes. The legal entity, address, and contact emails are placeholders (`[LEGAL ENTITY]`, `[ADDRESS]`, `[PRIVACY CONTACT EMAIL]`, `[SECURITY CONTACT EMAIL]`): the pages fill them from `lib/trust/entity.ts`, the one place to set them. `test-v2` checks that the subprocessor list names every external host the server code can call.

## Tests

```sh
npm run lint
npx next typegen && npx tsc --noEmit
node scripts/check-docs.mjs
node scripts/test-v2.mjs <port>         # the server: sign-in, workspaces, goals, Goal proposals, computers, sessions,
                                        # directives, spend, the web UI (needs Chrome: CHROME_PATH), the edge, hosted mode
node scripts/test-budgets.mjs           # spending domain, migrations, races, and retention (no server)
node scripts/test-oauth.mjs <port>      # connected AI apps: the OAuth server, consent, grants, /api/mcp, align-connect
node scripts/test-agent-live.mjs <port>
                                        # the real align CLI and hooks against a real local mode server: limits and accepted
                                        # asks in the hook context, the asks feed (ETag), the drift notice, share --past
node --test scripts/test-v3-live-relay.mjs
                                        # Teammate inbox and approval key HTTP routes and authorization checks
cd packages/align-agent && npm test     # the align CLI, hooks, sandbox, and Touch ID verification tests
scripts/test-all.sh <port>              # all of the above in order, one summary line each
scripts/test-image.sh                   # the hosted Docker image (needs Docker)
```

`test-v2`, `test-oauth`, and `test-agent-live` build the app (skip with `--no-build` on the last two) and start their own production servers on `<port>` with temporary data directories (`test-v2` also uses `<port>+1`); `test-agent-live` also builds the agent's `dist/` and gives the CLI an isolated `ALIGN_HOME`. They refuse port 3100, the main checkout, and a port that is already in use.
`npm test` runs `scripts/test-all.sh` on port `$ALIGN_TEST_PORT` (default 3600) and ends with one node:test-style total (`tests`, `pass`, `fail`) over every step. Running as root (for example in a container), point `CHROME_PATH` at a Chrome wrapper that adds `--no-sandbox`.

## Team budgets and requests

Team leads and workspace owners set a team's budget and optional allowance for a UTC month on Spend.
Amounts are estimates at list price. A browser request within the allowance and its monthly ceiling can be recorded under that allowance. A terminal request always waits for a different eligible person. The record names where it was filed and preserves both decision rounds. At most five requests per person, team, and month can wait at once. Lists default to this month and have bounded pages. Reaching a budget never stops work.

Only a team's members and workspace owners read its budget, burn, forecast, history, and spend in no goal. No-goal spend counts toward the budget of the home team recorded when the spending period opened. Earlier periods have no home team and stay unallocated.
The person can choose a different home team for future periods. The monthly team CSV preserves exact totals and names the same goal-bound team rows as the on-screen report. Hidden goals remain unnamed; other teams' spend in no goal remains unallocated.

Budget requests appear in Home's single Needs list and in a month-filtered section on Proposals. Spend has budget forms, estimate bounds, the request record, and CSV export. Own sessions have a budget label only when that team has a budget this month. `align budget` shows the folder's team budget and `align budget request` files a request that waits for a person. The existing one-pass sync reads bounded session attribution and reuses positive and empty attribution answers and team budgets for five minutes across passes, with read and time bounds. Hooks read only local files and deliver an informational `[Align]` note at 80 and 100 percent once a sync observes a priced known crossing, including a lower bound. The note remains due at the next turn in the same month and team however long the pause, and states when the figure was read.
Model-context notes have no commands and grant no authority. The separate person-only message names Spend and the request command. The goal context envelope and MCP are unchanged.

Team budgets have no minimum team size; Align offers no per-person spend view, so totals for teams with fewer than three members can reveal one person's spend. Closed-month reads include grants that applied in that month, terminal records name the computer (noting Align cannot distinguish a person from an agent on that computer), and creation limits apply per requester within a workspace ceiling. Running sessions may act on cached figures up to five minutes old (including the non-secret server clock offset); budget reads run last in a sync pass, preserve pending crossings through rejected figures and temporary refusals, and replace earlier figures on newer accepted removals or effective-amount changes. Sign-out clears budget delivery markers, while stop-sharing keeps them so re-sharing in the same month does not repeat a note.

## Where things are

| Path | What |
| --- | --- |
| `app/app/` | The web app (`/app`), including **Teammate inbox** (`/app/inbox`), **Goal proposals** (`/w/<ws>/requests`), **Your computers** (`/app/devices`), and Touch ID verification (`/app/approval-key`) |
| `app/api/v2/` | The HTTP API; [docs/v2/WIRE.md](docs/v2/WIRE.md) is the wire contract the CLI uses |
| `app/api/mcp`, `lib/mcp/` | The read-only MCP endpoint (plus the opt-in evidence tool) |
| `app/oauth/`, `app/api/oauth/`, `app/.well-known/`, `lib/oauth/` | The OAuth authorization server for AI apps |
| `lib/v2/` | Identity, workspaces, goals, Goal proposals, sessions, directives, spend, Teammate inbox relay, and the database |
| `proxy.ts`, `lib/config.ts`, `lib/startup.ts` | The request edge, settings, and startup checks |
| `scripts/align-admin.mjs`, `lib/v2/core.mts`, `lib/v2/retention-core.mts`, `lib/v2/metrics-core.mts` | The operator script and the code it shares with the app (the retention schedule, the metrics report) |
| `packages/align-agent/` | The `align` CLI, coding-app hooks, isolated sandbox runner, macOS Touch ID helper, and Align background service |
| `packages/align-connect/` | A stdio MCP bridge for clients without OAuth |
| `specs/align/` | Behavioral contract specifications |
| `docs/trust/`, `SECURITY.md`, `lib/trust/`, `app/privacy`, `app/trust` | The security pack and the public trust pages built from it |
| `docs/archive/` | Pages about the retired first prototype |

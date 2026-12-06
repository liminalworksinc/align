# Align

Align keeps your team and your coding apps on the approved plan: only people entitled to approve a goal can change it, connected coding-app sessions stay current with launched versions, and teammates can share isolated Codex code reviews and undoable sandbox edits with macOS Touch ID approval.

- **People, not passcodes.** Everyone signs in as themselves with Google, GitHub, a passkey, or an email one-time code. Workspaces have owners, members, and viewers; teams have leads and members.
- **Goals with owners and Goal proposals (`/w/<ws>/requests`).** Goals have immutable versions and roll up from team goals to company goals. A goal changes only through its owner, or through a proposal that someone in its approval set (the owner, the team's leads, and for a company goal the workspace owners) approves or declines, with a decision record. Approving records the decision as "Approved, not yet launched"; connected sessions get the new version only when someone in the approval set or a workspace owner launches it (or chooses "Not yet"; "Approve and launch" does both). A counter-proposal may carry an "Accept if..." condition the requester acknowledges, never verified and never a gate.
- **Coding-app sessions that stay current.** The `align` CLI (`packages/align-agent`) pairs a computer, shares chosen Claude Code and Codex sessions toward a goal, meters their usage locally, and delivers goal changes and stop directives at the next turn. Usage and estimated spend are reported per goal, team, and session.
- **Isolated Codex reviews, undoable sandbox edits, and Teammate inbox (`/app/inbox`).** Turn on local coordination with `align on` to ask Codex for a code review or an isolated sandbox edit from your coding app, confirmed with macOS Touch ID (or Mac password). Every outbound transfer is listed by `align sent`, every applied change can be reversed with `align undo`, daily spend is capped with `align limit`, and saved permissions are managed with `align permissions`. Use **Teammate inbox** (`/app/inbox` or `align inbox`) to review, approve, decline, or draft-branch teammate requests (`align v3 ...` remains available as a compatibility alias).
- **Agent time follows priorities.** A goal can carry a target share of the workspace's agent time, set in a version by its owner or proposed by anyone in a reallocation that each goal's approvers approve and someone launches. The Spend tab shows agent time (fresh tokens) per goal against its target over 7 days and six weeks. With steering on (a workspace owner's switch), a session that starts on a goal well over target while another is well under gets one line saying so; the experiment is in `docs/ALLOCATION_EXPERIMENT.md`.
- **Evidence on Goal proposals.** Each revision carries a snapshot Align records itself (the goal's 30-day spend, connected sessions, last activity). The requester and approvers attach typed links (PR, CI run, incident, dashboard, doc), labelled self-reported or agent-reported and never verified. Approving without evidence is allowed and audited.
- **Read-only MCP.** Connected AI apps read goals, Goal proposals (with their evidence), decision records, and directives through `/api/mcp`, as the person who connected them. An app the person grants the opt-in scope `changes:evidence` can also add agent-reported evidence links (`docs/MCP.md`). The Apps tab and Home show when each app last connected and, separately, when it last read the goals (a tool call that returned goals); connecting alone is never shown as a read.

The behavioral contract is the specification in `specs/align/*.md` at the repository root. This folder is its implementation: a Next.js app (`app/`, `lib/`), the local `align` CLI package (`packages/align-agent`), and a stdio bridge for MCP clients without OAuth (`packages/align-connect`).

## Run in local mode

Requires Node.js 24 or later.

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

The CLI and its hooks require Node.js 24 or later and refuse an older Node with one message; `ALIGN_ALLOW_UNSUPPORTED_NODE=1` skips that check (for development on an older Node, unsupported).
See `packages/align-agent/README.md` for all commands, and `docs/MCP.md` to connect an AI app.

**Data.** Everything is in one SQLite file, `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), with a generated Better Auth secret beside it. One server runs per data directory: a second one exits with `Another Align server (pid <n>) is using <dir>. Stop it first.` Delete `data/` to start over.

**Local mode settings** (all optional): `ALIGN_DATA_DIR`, `ALIGN_LOCAL_OWNER_EMAIL`, `ALIGN_LOCAL_CODES_PER_HOUR` (the machine-wide ceiling on sign-in codes an hour, a positive whole number, default 60; hosted mode ignores it), `ALIGN_SECRET` (else generated into `data/.secret`), `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`, `ALIGN_SESSION_MAX_DAYS` (the absolute session cap, 1 to 365 days, default 30; local mode ignores a bad value).
`ALIGN_TEST_IDP=1` turns on email-and-password sign-up for tests only; with it, `ALIGN_TEST_NOW` (an ISO time) is the retention job's clock and `ALIGN_TEST_OAUTH_URL` (a loopback OAuth 2.0 stub) adds an `align-test` sign-in provider, for tests only (all three are refused in hosted mode). Google and GitHub access and refresh tokens are stored encrypted under `BETTER_AUTH_SECRET`; rotating that secret makes them unreadable, which Align does not mind (it never uses them).

**Retention.** The server applies the retention schedule in [docs/RETENTION.md](docs/RETENTION.md) at every start and every 24 hours: deleted workspaces are purged after 30 days, people who left become "Former member #n" after 30 days, audit rows go after a year, shared sessions are rolled up into per-goal daily totals after 13 months, and expired sign-in sessions (including any past `ALIGN_SESSION_MAX_DAYS`) are deleted, as are product events after 13 months.
`npm run admin -- retention run [--dry-run]` (or `node scripts/retention.mjs [--dry-run]`, the same command) runs it by hand against `ALIGN_DATA_DIR` (default `./data`); run it with the server's environment, since it reads `ALIGN_SESSION_MAX_DAYS` as the server does.

**Product events and the report.** The server records content-free funnel events in its own database (`v2_events`: an event name, the workspace, a keyed hash of the person, the time, and a few allowlisted counts or kinds; never an email, name, title, goal text, URL, repository, code, or token) from an access request to a workspace's first MCP read.
Nothing is sent anywhere; local mode records them on its own computer. `npm run admin -- report [--since YYYY-MM-DD] [--json]` prints the funnel, time to first value, weekly active workspaces, cohort retention, the share of sessions and spend connected to goals, and LOIs. LOIs are only ever recorded by the operator: `npm run admin -- events record loi_sent --workspace ws_... [--note-ref <ref>]`, and `loi_signed` only with `--verified-original`. The definitions are in `specs/align/metrics.md`. There are no settings.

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

`ALIGN_FIRST_OWNER_EMAIL` lets one address make the first account by email code, and its first workspace needs no creation code; after that, an email code signs in only an existing account, someone with a pending invite, or someone with an unused creation code bound to their address. `ALIGN_SESSION_MAX_DAYS` (optional, 1 to 365, default 30) caps how long a sign-in lasts; hosted mode startup refuses any other value. Passkeys use the public host as their relying party, so changing `ALIGN_PUBLIC_ORIGIN`'s host makes existing passkeys unusable. `docs/HOSTING.md` has the image, the volume, and the deploy steps.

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

`docs/trust/` holds the security pack: the privacy policy, the DPA cover note (Common Paper DPA), the subprocessor list, the security overview, and questionnaire answers; the retention schedule is `docs/RETENTION.md`, and vulnerability reporting is `SECURITY.md`. They describe the code, so change them with it. The app builds `/privacy` and `/trust` from those files (`lib/trust/`, `app/privacy`, `app/trust`), in both modes. The legal entity, address, and contact emails are placeholders (`[LEGAL ENTITY]`, `[ADDRESS]`, `[PRIVACY CONTACT EMAIL]`, `[SECURITY CONTACT EMAIL]`): the pages fill them from `lib/trust/entity.ts`, the one place to set them. `test-v2` checks that the subprocessor list names every external host the server code can call.

## Tests

```sh
npm run lint
npx next typegen && npx tsc --noEmit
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

`test-v2`, `test-oauth`, and `test-agent-live` build the app (skip with `--no-build` on the last two) and start their own production servers on `<port>` with temporary data directories (`test-v2` also uses `<port>+1`); `test-agent-live` also builds the agent's `dist/` and gives the CLI an isolated `ALIGN_HOME`. They refuse port 3100 and a port that is already in use.
`npm test` runs `scripts/test-all.sh` on port `$ALIGN_TEST_PORT` (default 3600) and ends with one node:test-style total (`tests`, `pass`, `fail`) over every step, which is what the Literate AI test receipt records. Running as root (for example in a container), point `CHROME_PATH` at a Chrome wrapper that adds `--no-sandbox`.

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
| `app/api/v2/` | The HTTP API; `docs/v2/WIRE.md` is the wire contract the CLI uses |
| `app/api/mcp`, `lib/mcp/` | The read-only MCP endpoint (plus the opt-in evidence tool) |
| `app/oauth/`, `app/api/oauth/`, `app/.well-known/`, `lib/oauth/` | The OAuth authorization server for AI apps |
| `lib/v2/` | Identity, workspaces, goals, Goal proposals, sessions, directives, spend, Teammate inbox relay, and the database |
| `proxy.ts`, `lib/config.ts`, `lib/startup.ts` | The request edge, settings, and startup checks |
| `scripts/align-admin.mjs`, `lib/v2/core.mts`, `lib/v2/retention-core.mts`, `lib/v2/metrics-core.mts` | The operator script and the code it shares with the app (the retention schedule, the metrics report) |
| `packages/align-agent/` | The `align` CLI, coding-app hooks, isolated sandbox runner, macOS Touch ID helper, and Align background service |
| `packages/align-connect/` | A stdio MCP bridge for clients without OAuth |
| `docs/trust/`, `SECURITY.md`, `lib/trust/`, `app/privacy`, `app/trust` | The security pack and the public trust pages built from it |
| `docs/archive/` | Pages about the retired first prototype |

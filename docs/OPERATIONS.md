# Operations, Configuration, and Self-Hosting Reference

[Align README](../README.md) · [Project guide](README.md) · [Getting started](user/getting-started.md) · [`align` CLI guide](../packages/align-agent/README.md)

This reference covers local mode operation, authentication and sessions, environment settings, automated data retention, content-free product metrics, session privacy controls, hosted mode (`HOSTED=1`), operator commands, team budgets, test suites, and repository layout.

---

## Local mode operation

Requires Node.js 24 or later. From the repository root:

```sh
npm ci
npm run dev        # or: npm run build && npm start
```

The server binds `127.0.0.1:3100` and answers only loopback host names. On its first start with an empty data directory it creates one account, **Local owner** (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`), and prints a sign-in link:

```text
Align sign-in for owner@align.localhost: http://127.0.0.1:3100/app/sign-in?email=owner%40align.localhost&code=123456
```

Open the link, enter the code, then create a workspace or the Northstar sample on `/app`. The same line is written to `data/v2/sign-in.txt`. A code lasts 5 minutes; for a fresh one, with the server running:

```sh
npm run sign-in-link            # or: npm run sign-in-link someone@example.com
PORT=3800 npm run sign-in-link  # when the server runs on another port than 3100
```

The server prints the new link in its own terminal. Any address can sign in by email code in local mode (the code is printed, never sent), so you can add people by inviting them from a workspace's People tab. Codes are limited per address: 3 for one address in 10 minutes. Everyone signs in from this one computer, so there is no per-client limit in local mode, only a machine-wide ceiling of `ALIGN_LOCAL_CODES_PER_HOUR` (default 60) an hour against a runaway script. A refused send says how long to wait; past the ceiling it says the whole machine is out of codes, and a restart clears it. The local owner's address is outside the ceiling, so `npm run sign-in-link` always gets you back in.

**Passkeys.** Once signed in, add a passkey on `/app/account`; then **Sign in with a passkey** (or pick it from the email field's suggestions) signs you in. In local mode passkeys work only at `http://localhost:3100`, not `http://127.0.0.1:3100`: a passkey needs a domain name.

**Sessions.** A browser sign-in lasts 7 days, extended each day it is used, and never more than 30 days (`ALIGN_SESSION_MAX_DAYS`) after you signed in. Approving a computer or an AI app, changing roles, removing someone, inviting an owner, deleting a workspace, adding or deleting a passkey, linking an account, and **Sign out everywhere** (on `/app/account`) need a sign-in from the last 15 minutes; the page asks you to sign in again and brings you back.

**Pairing the CLI.** To connect a computer's coding apps, build the CLI and pair it:

```sh
cd packages/align-agent && npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # approve the code at /app/device
node dist/cli.js install                                # hooks for the coding apps it finds
node dist/cli.js share --dir <folder> --goal "<goal>"    # share a folder's new sessions toward a goal (--yes to confirm)
node dist/cli.js on --provider anthropic                # optional: model reviews, sandbox, Teammate inbox (Linux: --allow-software-key)
```

The CLI and its hooks require Node.js 24 or later and refuse an older Node with one message; `ALIGN_ALLOW_UNSUPPORTED_NODE=1` skips that check (for development on an older Node, unsupported). See [packages/align-agent/README.md](../packages/align-agent/README.md) for all commands, and [docs/MCP.md](MCP.md) to connect an AI app.

**Data.** Everything is in one SQLite file, `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), with a generated Better Auth secret beside it. One server runs per data directory: a second one exits with `Another Align server (pid <n>) is using <dir>. Stop it first.` Delete `data/` to start over.

**Local mode settings** (all optional):

- `ALIGN_DATA_DIR`: Data directory path (defaults to `./data`).
- `ALIGN_LOCAL_OWNER_EMAIL`: Initial local owner email (defaults to `owner@align.localhost`).
- `ALIGN_LOCAL_CODES_PER_HOUR`: Machine-wide ceiling on sign-in codes per hour, a positive whole number, default `60` (hosted mode ignores it).
- `ALIGN_SECRET`: Signing secret (otherwise generated into `data/.secret`).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Optional Google sign-in provider.
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`: Optional GitHub sign-in provider.
- `ALIGN_SESSION_MAX_DAYS`: Absolute session cap, `1` to `365` days, default `30` (local mode ignores a bad value).
- `ALIGN_V3_RELAY`: Teammate Inbox live relay switch. Defaults to on in local mode when unset or empty; set `0` to disable (any other non-empty value fails closed to off).
- `ALIGN_TRANSFER_CAPABILITIES`: what may be shared above metadata, comma-separated from `activity_names`, `finding`, `finding_delete`, `model_check`, `suggestion` and `excerpt`. Default empty: only metadata is shared. An unknown name stops the server from starting, and so does a list with `ALIGN_SCHEMA_MAX` below `44`. Each person still turns `activity_names`, `finding` and `excerpt` on in the browser. Listing `model_check` or `suggestion` sends nothing to a model: the server refuses each send (`author_decision_required`) until the author's own decision in the browser is built. With `activity_names` not listed, file names and labels stored earlier are not shown, and the server clears them when it starts and once a day. Leave `excerpt` out unless you accept that, once a person turns excerpts on for a device, a program holding that device's sign-in can share one: the browser decision for each excerpt is not built yet.
- `ALIGN_SCHEMA_MAX`: Database schema ceiling (`36` to `44`). Defaults to `44` in local mode so Teammate Inbox, 6-harness support, multi-algorithm approval keys, `/app/h/<token>` handoff invites and commit stamps (schema 41) work out of the box. A database is never downgraded: with a ceiling below the version it already has, the server refuses to start.

**Test-only settings** (refused in hosted mode):

- `ALIGN_TEST_IDP=1` turns on email-and-password sign-up for tests only.
- With `ALIGN_TEST_IDP=1`, `ALIGN_TEST_NOW` (an ISO time) sets the retention job's clock and `ALIGN_TEST_OAUTH_URL` (a loopback OAuth 2.0 stub) adds an `align-test` sign-in provider.
- Google and GitHub access and refresh tokens are stored encrypted under `BETTER_AUTH_SECRET`; rotating that secret makes them unreadable, which Align does not mind (it never uses them).

---

## Retention schedule

The server applies the retention schedule in [docs/RETENTION.md](RETENTION.md) at every start and every 24 hours:

- Deleted workspaces are purged after 30 days.
- People who left become `"Former member #n"` after 30 days.
- Audit rows go after a year.
- Shared sessions are rolled up into per-goal daily totals after 13 months.
- Expired sign-in sessions (including any past `ALIGN_SESSION_MAX_DAYS`) are deleted, as are product events after 13 months.

Run retention manually against `ALIGN_DATA_DIR` (default `./data`):

```sh
npm run admin -- retention run [--dry-run]
# equivalent:
node scripts/retention.mjs [--dry-run]
```

Run it with the server's environment, since it reads `ALIGN_SESSION_MAX_DAYS` as the server does.

---

## Product events and the report

The server records content-free funnel events in its own database (`v2_events`: an event name, the workspace, a keyed hash of the person, the time, and a few allowlisted counts or kinds; never an email, name, title, goal text, URL, repository, code, or token) from an access request to a workspace's first MCP read. Nothing is sent anywhere; local mode records them on its own computer.

```sh
npm run admin -- report [--since YYYY-MM-DD] [--json]
```

This prints the funnel, time to first value, weekly active workspaces, cohort retention, the share of sessions and spend connected to goals, and LOIs. LOIs are only ever recorded by the operator:

```sh
npm run admin -- events record loi_sent --workspace ws_... [--note-ref <ref>]
npm run admin -- events record loi_signed --workspace ws_... --verified-original
```

`loi_signed` is accepted only with `--verified-original`. The metric definitions live in [specs/align/metrics.md](../specs/align/metrics.md). There are no settings.

---

## Session privacy

Sharing a session sends metadata by default. Choose `--signals` to share repo-relative paths and labels for a session or folder. Derived limit findings are off by default and can send a limited finding record only to a local Align server. Findings stay on your computer in hosted mode. Workspace owners can block either option. Run `align data-sharing` to review your choices and `align analysis show <session>` to inspect local results. Add `--json` to see the exact records Align acknowledged. Transcript content remains in its original files.

Model limit checks are a separate opt-in for the workspace decision service shown in its preview. The server refuses each one until its author's decision in the browser is built. Deliberate excerpts require their own opt-in and confirmation of each selected passage, named audience, purpose, and expiry. Read or revoke an excerpt from Sessions. Workspace owners can block model checks and new excerpts.

---

## Hosted mode (`HOSTED=1`)

One server behind an HTTPS edge (Fly.io), for one public origin. Only `/`, `/app*`, `/app/h/<token>` (when `ALIGN_V3_RELAY=1`), `/api/v2/*`, `/api/mcp`, `/oauth/*`, `/.well-known/*`, `/api/oauth/*`, the public trust pages `/privacy` and `/trust`, and static assets are served; `/` serves the public landing page and interactive Northstar preview with zero cookies, and everything outside the allowlist is 404.

The server refuses to start unless these are set:

| Setting | Value |
| --- | --- |
| `ALIGN_HOSTS` | The public host name(s), no loopback names |
| `ALIGN_PUBLIC_ORIGIN` | `https://<host>`, a host in `ALIGN_HOSTS` |
| `ALIGN_SECRET`, `BETTER_AUTH_SECRET` | 32+ characters each |
| `ALIGN_DATA_DIR` | An absolute path outside the app directory (the volume) |
| Sign-in | `ALIGN_EMAIL_API_URL` (https), `ALIGN_EMAIL_API_KEY` and `ALIGN_EMAIL_FROM`, or a Google or GitHub client |

`ALIGN_FIRST_OWNER_EMAIL` lets one address make the first account by email code, and its first workspace needs no creation code; after that, an email code signs in an existing account, someone with a pending invite, someone with an unused creation code bound to their address, or (when `ALIGN_CREATION=open`) any non-disposable email address. `ALIGN_SESSION_MAX_DAYS` (optional, `1` to `365`, default `30`) caps how long a sign-in lasts; hosted mode startup refuses any other value. Passkeys use the public host as their relying party, so changing `ALIGN_PUBLIC_ORIGIN`'s host makes existing passkeys unusable. See [docs/HOSTING.md](HOSTING.md) for the Docker image, the volume, and the deploy steps.

### Workspace creation and abuse controls

Hosted mode only; local mode ignores all of these:

| Setting | Default | What it does |
| --- | --- | --- |
| `ALIGN_CREATION` | `codes` | `codes`: creating a workspace needs a single-use creation code; `open`: any signed-in person; `closed`: nobody (the kill switch) |
| `ALIGN_MAX_WORKSPACES` | `100` | Live workspaces on the server (`workspace_cap`); a deleted one waiting out its restore window does not count, and restoring it must fit again (409) |
| `ALIGN_MAX_OWNED_WORKSPACES` | `2` | Live workspaces one person owns (`owned_workspace_cap`; the same for a restore, 409) |
| `ALIGN_MAX_MEMBERS` | `25` | Members of one workspace, open invites included (`member_cap`) |
| `ALIGN_MAX_SESSIONS_PER_DEVICE_DAY` | `500` | New shared sessions per computer in any 24 hours (`session_cap`) |
| `ALIGN_TURNSTILE_SITE_KEY`, `ALIGN_TURNSTILE_SECRET_KEY` | unset | Cloudflare Turnstile on email-code sign-in, access requests, and workspace creation (both or neither; without them the server logs one warning) |
| `ALIGN_TURNSTILE_VERIFY_URL` | Cloudflare's | The siteverify URL (https; tests point it at a stub) |
| `ALIGN_V3_RELAY` | unset (off) | Teammate Inbox live relay switch in hosted mode: strictly opt-in (`1` enables; `0`, unset, or any other value keeps it off) |
| `ALIGN_SCHEMA_MAX` | `36` | Database schema ceiling (`36` to `44`) in hosted mode; set `40` alongside `ALIGN_V3_RELAY=1` when enabling the live relay and `/app/h/<token>` handoff invites, `41` to also keep commit stamps, `42` to also stop product events from changing workspace or person, `43` for agent questions to goal owners, and `44` to clear sharing choices made before a person had to make them in the browser |

`ALIGN_FOLLOW_UP_URL` (both modes, optional) is the decision value card's follow-up link on an approved Goal proposal: an `https` URL without credentials or a non-default port, or a `mailto:` with one address and only a subject. When it is unset, hosted mode links to its own `/app/request-access?interest=evaluate&via=value_card` and local mode shows no link; when it is set but not one of those, the card shows no link and the server logs one warning at startup.

### Operator script (`scripts/align-admin.mjs`)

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

---

## Trust pages and the security pack

`docs/trust/` holds the security pack:

- [Privacy policy](trust/privacy-policy.md)
- [DPA cover note](trust/dpa.md) (Common Paper DPA)
- [Subprocessor list](trust/subprocessors.md)
- [Security overview](trust/security-overview.md)
- [Questionnaire answers](trust/questionnaire.md)
- [Retention schedule](RETENTION.md)
- [Vulnerability reporting](../SECURITY.md)

They describe the code, so change them with it. The app builds `/privacy` and `/trust` from those files (`lib/trust/`, `app/privacy`, `app/trust`), in both modes. The legal entity, address, and contact emails are placeholders (`[LEGAL ENTITY]`, `[ADDRESS]`, `[PRIVACY CONTACT EMAIL]`, `[SECURITY CONTACT EMAIL]`): the pages fill them from `lib/trust/entity.ts`, the one place to set them. `test-v2` checks that the subprocessor list names every external host the server code can call.

---

## Team budgets and requests

Team leads and workspace owners set a team's budget and optional allowance for a UTC month on Spend. Amounts are estimates at list price. A browser request within the allowance and its monthly ceiling can be recorded under that allowance. A terminal request always waits for a different eligible person. The record names where it was filed and preserves both decision rounds. At most five requests per person, team, and month can wait at once. Lists default to this month and have bounded pages. Reaching a budget never stops work.

Only a team's members and workspace owners read its budget, burn, forecast, history, and spend in no goal. No-goal spend counts toward the budget of the home team recorded when the spending period opened. Earlier periods have no home team and stay unallocated. The person can choose a different home team for future periods. The monthly team CSV preserves exact totals and names the same goal-bound team rows as the on-screen report. Hidden goals remain unnamed; other teams' spend in no goal remains unallocated.

Budget requests appear in Home's single Needs list and in a month-filtered section on Proposals. Spend has budget forms, estimate bounds, the request record, and CSV export. Own sessions have a budget label only when that team has a budget this month. `align budget` shows the folder's team budget and `align budget request` files a request that waits for a person. The existing one-pass sync reads bounded session attribution and reuses positive and empty attribution answers and team budgets for five minutes across passes, with read and time bounds. Hooks read only local files and deliver an informational `[Align]` note at 80 and 100 percent once a sync observes a priced known crossing, including a lower bound. The note remains due at the next turn in the same month and team however long the pause, and states when the figure was read. Model-context notes have no commands and grant no authority. The separate person-only message names Spend and the request command. The goal context envelope and MCP are unchanged.

Team budgets have no minimum team size; Align offers no per-person spend view, so totals for teams with fewer than three members can reveal one person's spend. Closed-month reads include grants that applied in that month, terminal records name the computer (noting Align cannot distinguish a person from an agent on that computer), and creation limits apply per requester within a workspace ceiling. Running sessions may act on cached figures up to five minutes old (including the non-secret server clock offset); budget reads run last in a sync pass, preserve pending crossings through rejected figures and temporary refusals, and replace earlier figures on newer accepted removals or effective-amount changes. Sign-out clears budget delivery markers, while stop-sharing keeps them so re-sharing in the same month does not repeat a note.

---

## Tests

Always run test suites from a git worktree (never the main checkout) and never use port `3100`:

```sh
npm run lint
npx next typegen && npx tsc --noEmit
node scripts/check-docs.mjs
node scripts/check-gates.mjs            # every scripts/test-* file runs in both test-all.sh and app-tests.yml
node scripts/test-v2.mjs <port>         # the server: sign-in, workspaces, goals, Goal proposals, computers, sessions,
                                        # directives, spend, the web UI (needs Chrome: CHROME_PATH), the edge, hosted mode
node --test scripts/test-access.mjs      # what ends with a person's access: invites, pairings, app codes, CI credentials
node scripts/test-server-load.mjs       # a large workspace: live pages, usage limits, viewers, retention (no server)
node scripts/test-budgets.mjs           # spending domain, migrations, races, and retention (no server)
node scripts/test-oauth.mjs <port>      # connected AI apps: the OAuth server, consent, grants, /api/mcp, align-connect
node scripts/test-agent-live.mjs <port>
                                        # the real align CLI and hooks against a real local mode server: limits and accepted
                                        # asks in the hook context, the asks feed (ETag), the drift notice, share --past
node --test scripts/test-v3-live-relay.mjs
                                        # Teammate inbox and approval key HTTP routes and authorization checks
cd packages/align-agent && npm test     # the align CLI, hooks, sandbox, and Touch ID verification tests
npm run --prefix packages/align-agent test:confirm-helper
                                        # macOS Touch ID helper and agent confirmation tests
scripts/test-image.sh                   # the hosted Docker image (needs Docker)
scripts/test-all.sh <port>              # all of the above and the other test scripts, one summary line each; the image
                                        # test is skipped without Docker, and the Touch ID helper off macOS
```

`test-v2`, `test-oauth`, and `test-agent-live` build the app (skip with `--no-build` on the last two) and start their own production servers on `<port>` with temporary data directories (`test-v2` also uses `<port>+1`); `test-agent-live` also builds the agent's `dist/` and gives the CLI an isolated `ALIGN_HOME`. They refuse port 3100, the main checkout, and a port that is already in use.

`npm test` runs `scripts/test-all.sh` on port `$ALIGN_TEST_PORT` (default `3600`) and ends with one `node:test`-style total (`tests`, `pass`, `fail`) over every step. Running as root (for example in a container), point `CHROME_PATH` at a Chrome wrapper that adds `--no-sandbox`.

---

## Where things are

| Path | What |
| --- | --- |
| `app/app/` | The web app (`/app`), including **Teammate inbox** (`/app/inbox`), shareable links for a person (`/app/h/<token>`), **Goal proposals** (`/app/w/<ws>/requests`), **Your computers** (`/app/devices`), and approval-key confirmation (`/app/approval-key`) |
| `app/api/v2/` | The HTTP API; [docs/v2/WIRE.md](v2/WIRE.md) is the wire contract the CLI uses |
| `app/api/mcp`, `lib/mcp/` | The read-only MCP endpoint (plus the opt-in evidence tool) |
| `app/oauth/`, `app/api/oauth/`, `app/.well-known/`, `lib/oauth/` | The OAuth authorization server for AI apps |
| `lib/v2/` | Identity, workspaces, goals, Goal proposals, sessions, directives, spend, Teammate inbox relay, and the database |
| `proxy.ts`, `lib/config.ts`, `lib/startup.ts` | The request edge, settings, and startup checks |
| `scripts/align-admin.mjs`, `lib/v2/core.mts`, `lib/v2/retention-core.mts`, `lib/v2/metrics-core.mts` | The operator script and the code it shares with the app (the retention schedule, the metrics report) |
| `packages/align-agent/` | The `align` CLI, coding-app hooks, isolated sandbox runner, macOS Touch ID helper, and Align background service |
| `packages/align-connect/` | A stdio MCP bridge for clients without OAuth |
| `specs/align/` | Behavioral contract specifications ([`specs/align/spec.md`](../specs/align/spec.md)) |
| `docs/trust/`, `SECURITY.md`, `lib/trust/`, `app/privacy`, `app/trust` | The security pack and the public trust pages built from it |
| `docs/archive/` | Pages about the retired first prototype |

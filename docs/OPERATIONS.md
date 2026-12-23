# Operations, Configuration, and Self-Hosting Reference

[Align README](../README.md) · [Project guide](README.md) · [Getting started](user/getting-started.md) · [`align` CLI guide](../packages/align-agent/README.md)

This reference covers local mode operation, authentication and sessions, environment settings, automated data retention, backups, content-free product metrics, session privacy controls, hosted mode (`HOSTED=1`), operator commands, team budgets, test suites, and repository layout.

---

## Local mode operation

Requires Node.js 24 or later. From the repository root:

```sh
npm ci
npm run build
npm start
```

To work on Align itself, run `npm run dev` in place of the last two.

The server binds `127.0.0.1:3100` and answers only loopback host names. On its first start with an empty data directory it creates one account, **Local owner** (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`), and prints a sign-in link:

```text
Align sign-in for owner@align.localhost: http://127.0.0.1:3100/app/sign-in?email=owner%40align.localhost&code=123456
```

Open the link, enter the code, then create a workspace or the Northstar sample on `/app`. The same line is written to `data/v2/sign-in.txt`. A code lasts 5 minutes; for a fresh one, with the server running:

| Command | What it does |
| --- | --- |
| `npm run sign-in-link` | Prints a new sign-in link for the local owner. Add an email address for somebody else |
| `PORT=3800 npm run sign-in-link` | The same when the server runs on another port than 3100 |

The server prints the new link in its own terminal. Any address can sign in by email code in local mode (the code is printed, never sent), so you can add people by inviting them from a workspace's People tab. Codes are limited per address: 3 for one address in 10 minutes. Everyone signs in from this one computer, so there is no per-client limit in local mode, only a machine-wide ceiling of `ALIGN_LOCAL_CODES_PER_HOUR` (default 60) an hour against a runaway script. A refused send says how long to wait; past the ceiling it says the whole machine is out of codes, and a restart clears it. The local owner's address is outside the ceiling, so `npm run sign-in-link` always gets you back in.

**Passkeys.** Once signed in, add a passkey on `/app/account`; then **Sign in with a passkey** (or pick it from the email field's suggestions) signs you in. In local mode passkeys work only at `http://localhost:3100`, not `http://127.0.0.1:3100`: a passkey needs a domain name.

**Sessions.** A browser sign-in lasts 7 days, extended each day it is used, and never more than 30 days (`ALIGN_SESSION_MAX_DAYS`) after you signed in. These need a sign-in from the last 15 minutes; with an older one the page asks you to sign in again and brings you back:

- holding a goal's agents, and releasing them;
- approving a computer or an AI app, giving a computer another workspace, and registering an approval key;
- allowing a teammate's request in the browser, once or always, and accepting a teammate's handoff (declining needs none);
- turning on sharing for a computer or a session, changing what a workspace may share, and creating a CI reading credential;
- changing roles, removing someone, inviting an owner, and letting members invite people from outside;
- deleting or restoring a workspace, and deleting your account;
- adding or deleting a passkey, linking an account, and **Sign out everywhere** (on `/app/account`).

**Pairing the CLI.** To connect a computer's coding apps, build the CLI and pair it:

1. Build the command line tool.

   ```sh
   cd packages/align-agent && npm ci && npm run build
   ```

2. Pair this computer, and approve the code at `/app/device`.

   ```sh
   node dist/cli.js login --server http://127.0.0.1:3100
   ```

3. Add Align's hooks to the coding apps on this computer.

   ```sh
   node dist/cli.js install
   ```

4. Share a folder's new sessions toward a goal. Add `--yes` to answer its question in advance.

   ```sh
   node dist/cli.js share --dir <folder> --goal "<goal>"
   ```

5. Optional: set up model reviews, the sandbox and teammate requests. On Linux add `--allow-software-key`.

   ```sh
   node dist/cli.js on --provider anthropic
   ```

The CLI and its hooks require Node.js 24 or later and refuse an older Node with one message; `ALIGN_ALLOW_UNSUPPORTED_NODE=1` skips that check (for development on an older Node, unsupported). See [packages/align-agent/README.md](../packages/align-agent/README.md) for all commands, and [docs/MCP.md](MCP.md) to connect an AI app.

**Data.** Everything is in one folder, `data/` (or `$ALIGN_DATA_DIR`), and nearly all of it in one SQLite database, `v2/align.sqlite`. Its newest writes can still be in `align.sqlite-wal` beside it, so a copy of `align.sqlite` alone misses them: see [Back up and restore](#back-up-and-restore). One server runs per data directory: a second one exits with `Another Align server (pid <n>) is using <dir>. Stop it first.` Delete `data/` to start over.

**Local mode settings** (all optional):

- `ALIGN_DATA_DIR`: Data directory path (defaults to `./data`).
- `ALIGN_LOCAL_OWNER_EMAIL`: Initial local owner email (defaults to `owner@align.localhost`).
- `ALIGN_LOCAL_CODES_PER_HOUR`: Machine-wide ceiling on sign-in codes per hour, a positive whole number, default `60` (hosted mode ignores it).
- `ALIGN_SECRET`: Signing secret (otherwise generated into `data/.secret`).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Optional Google sign-in provider.
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`: Optional GitHub sign-in provider.
- `ALIGN_SESSION_MAX_DAYS`: Absolute session cap, `1` to `365` days, default `30` (local mode ignores a bad value).
- `ALIGN_V3_RELAY`: turns teammate requests (the live relay) on or off. Defaults to on in local mode when unset or empty; set `0` to disable (any other non-empty value fails closed to off).
- `ALIGN_TRANSFER_CAPABILITIES`: what may be shared above metadata, comma-separated from `activity_names`, `finding`, `finding_delete`, `model_check`, `suggestion` and `excerpt`. Default empty: only metadata is shared. An unknown name stops the server from starting, and so does a list with `ALIGN_SCHEMA_MAX` below `44`. Each person still turns `activity_names`, `finding` and `excerpt` on in the browser. Listing `model_check` or `suggestion` sends nothing to a model: the server refuses each send (`author_decision_required`) until the author's own decision in the browser is built. With `activity_names` not listed, file names and labels stored earlier are not shown, and the server clears them when it starts and once a day. Leave `excerpt` out unless you accept that, once a person turns excerpts on for a device, a program holding that device's sign-in can share one: the browser decision for each excerpt is not built yet.
- `ALIGN_SCHEMA_MAX`: Database schema ceiling (`36` to `45`). Defaults to `45` in local mode so teammate requests, 6-harness support, multi-algorithm approval keys, `/app/h/<token>` handoff invites and commit stamps (schema 41) work out of the box. A database is never downgraded: with a ceiling below the version it already has, the server refuses to start.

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
```

`node scripts/retention.mjs [--dry-run]` does the same.

Run it with the server's environment, since it reads `ALIGN_SESSION_MAX_DAYS` as the server does.

---

## Back up and restore

What the data directory holds:

| File | What it holds | Without it |
| --- | --- | --- |
| `v2/align.sqlite`, and `align.sqlite-wal` and `align.sqlite-shm` beside it | Accounts, workspaces, goals and their history, holds, sessions, usage, messages to computers, the audit log | Everything is gone |
| `workspaces/_oauth_clients.json` | AI apps that registered themselves | Those apps connect again |
| `.secret` and `v2/.auth-secret`, in local mode when `ALIGN_SECRET` and `BETTER_AUTH_SECRET` are not set | The server's own keys | People sign in again and AI apps connect again |

### Back up

With the server running, and with its `ALIGN_DATA_DIR`:

```sh
npm run admin -- backup ~/align-2026-12-22.sqlite
```

This copies the whole database, the newest writes included, into one new file that only you can read. It never writes over a file. The file can be as large as the database, and it gets its name only when it is complete: a backup that is cut off leaves `<file>.part`, which you can delete. Keep the file somewhere else, and private: it holds everything people stored, also what they delete later, so delete old backups in time ([RETENTION.md](RETENTION.md)). Copy `workspaces/_oauth_clients.json` and the keys as well if you want them back.

A server from 0.5.0 or earlier has no `backup` command. Stop it, then copy every `align.sqlite` file together.

### Restore

1. Stop the server.
2. Move the old database out of the way, all of its files, and put the backup in its place. An old `align.sqlite-wal` beside a restored database can damage it.

   ```sh
   cd data/v2
   mkdir ../before-restore && mv align.sqlite* ../before-restore/
   cp ~/align-2026-12-22.sqlite align.sqlite && chmod 600 align.sqlite
   ```

3. Start the server with the settings it had, `ALIGN_SCHEMA_MAX` included.
4. Check it: `npm run admin -- workspaces list` shows the workspaces, and you can sign in.

### What a restore does to people and computers

Everything written after the backup is gone from the server, and what people deleted after it is back: delete that again. The computers still have what they received, so tell people about these:

- **Some computers are signed out.** A computer in use renews its sign-in about once an hour, and the restored server knows only the older one. Run `align login` on it and start new sessions: its shared folders are kept, but the sessions it had open are not shared any more. A computer that has not renewed since the backup stays signed in. People who signed in to the web after the backup sign in again.
- **A hold or a stop from after the backup still blocks where it arrived**, while the web shows none. Hold the goal and release it once more, or stop the agent and resume it: that frees computers that stayed signed in. On a computer that had to sign in again, `align latch status` lists the blocked sessions: `align stop-sharing <session>` frees a held one, and a stopped one stays stopped, so start a new session there.
- **A hold or a stop from before the backup that was lifted after it is back on the web only**: the agents run. Release the goal, or resume the agent. If it should stay, hold or stop it again after that. Holding a goal that the web already shows as held sends nothing.
- **New holds and stops reach every computer that is signed in**, also one that had already received later messages than the restored server knows. A server from 0.5.0 or older needs one more step for that: step 8 of [Restore the data from a snapshot](HOSTING.md#restore-the-data-from-a-snapshot), with your data directory in the path.
- **Requests from teammates, and notes about what they are working on, can stay out of the coding apps for a while.** They are numbered separately. A computer that had later ones than the restored server knows gets new ones only after the server has counted past them. Requests show under **Teammate requests** on the web in the meantime.
- **A plan changed after the backup is back at its older version.** Enter the change again, then launch one more change to that goal. A computer that already had version 5 ignores another version 5, so its agents need a higher number.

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
| `ALIGN_V3_RELAY` | unset (off) | Turns teammate requests (the live relay) on in hosted mode: strictly opt-in (`1` enables; `0`, unset, or any other value keeps it off) |
| `ALIGN_REQUIRE_DATA` | unset | `1`: refuse to start when `ALIGN_DATA_DIR` holds no database with an account, for a server that must never start empty |
| `ALIGN_SCHEMA_MAX` | `36` | Database schema ceiling (`36` to `45`) in hosted mode. Once a start has raised the database, every later start needs the same number or a higher one, or the server refuses to start and names the number. Set `40` alongside `ALIGN_V3_RELAY=1` when enabling the live relay and `/app/h/<token>` handoff invites, `41` to also keep commit stamps, `42` to also stop product events from changing workspace or person, `43` for agent questions to goal owners, `44` to clear sharing choices made before a person had to make them in the browser, and `45` to let owners archive a team |

`ALIGN_FOLLOW_UP_URL` (both modes, optional) is the decision value card's follow-up link on an approved Goal proposal: an `https` URL without credentials or a non-default port, or a `mailto:` with one address and only a subject. When it is unset, hosted mode links to its own `/app/request-access?interest=evaluate&via=value_card` and local mode shows no link; when it is set but not one of those, the card shows no link and the server logs one warning at startup.

### Operator script (`scripts/align-admin.mjs`)

People without a code ask for one at `/app/request-access`. The operator answers with the operator script, on the server (`fly ssh console -C "node scripts/align-admin.mjs ..."`, which has the server's environment) or locally with the server's settings:

| Command | What it does |
| --- | --- |
| `npm run admin -- requests list --status pending` | Lists requests for access that wait for an answer |
| `npm run admin -- requests approve ar_...` | Approves one with a code bound to its email address, and emails it when the email settings are set. The link in it uses `ALIGN_PUBLIC_ORIGIN`: without that, hosted mode refuses to send, and local mode sends this computer's own address and says so |
| `npm run admin -- codes create --email someone@example.com --days 14` | Makes a creation code that is valid for 14 days and prints it once |
| `npm run admin -- codes list` | Lists ids and states, never a code |
| `npm run admin -- workspaces list` | Prints counts only, no people, and when a workspace was deleted |
| `npm run admin -- workspaces delete ws_... --yes` | Deletes a workspace. Its owners can restore it for 30 days |
| `npm run admin -- workspaces delete ws_... --purge --yes` | Erases every row now, for good |
| `npm run admin -- retention run --dry-run` | Prints what the retention job would do now |
| `npm run admin -- backup ~/align.sqlite` | Makes a safe copy of the running server's database, see Back up and restore |
| `npm run admin -- report` | Prints the funnel, time to first value, active workspaces and retention, without content |
| `npm run admin -- events record loi_signed --workspace ws_... --verified-original` | Records a signed letter of intent. Only with the signed original in hand |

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

They describe the code, so change them with it. The app builds `/privacy` and `/trust` from those files (`lib/trust/`, `app/privacy`, `app/trust`), in both modes. They name the company and its contact address in plain text, and so do `SECURITY.md` and `lib/trust/entity.ts`, which holds them for the app's own lines on `/trust`: `test-v2` checks that all of them agree. `test-v2` checks that the subprocessor list names every external host the server code can call.

---

## Team budgets and requests

Team leads and workspace owners set a team's budget and optional allowance for a UTC month on Spend. Amounts are estimates at list price. A browser request within the allowance and its monthly ceiling can be recorded under that allowance. A terminal request always waits for a different eligible person. The record names where it was filed and preserves both decision rounds. At most five requests per person, team, and month can wait at once. Lists default to this month and have bounded pages. Reaching a budget never stops work. Each month has its own budget and none carries over: in the first seven days of a month, Home asks the leads and owners of a team that had a budget last month and has none now, and either answer (the same amount, or no budget) is recorded as that person's decision.

Only a team's members and workspace owners read its budget, burn, forecast, history, and spend in no goal. No-goal spend counts toward the budget of the home team recorded when the spending period opened. Earlier periods have no home team and stay unallocated. The person can choose a different home team for future periods. The monthly team CSV preserves exact totals and names the same goal-bound team rows as the on-screen report. Hidden goals remain unnamed; other teams' spend in no goal remains unallocated.

Budget requests appear in Home's single Needs list and in a month-filtered section on Proposals. Spend has budget forms, estimate bounds, the request record, and CSV export. Own sessions have a budget label only when that team has a budget this month. `align budget` shows the folder's team budget and `align budget request` files a request that waits for a person. The existing one-pass sync reads bounded session attribution and reuses positive and empty attribution answers and team budgets for five minutes across passes, with read and time bounds. Hooks read only local files and deliver an informational `[Align]` note at 80 and 100 percent once a sync observes a priced known crossing, including a lower bound. The note says the amounts and when they were read, and remains due at the next turn in the same month and team however long the pause, while it is still true. A session's model hears each threshold once and the person once per computer and team; a raised budget takes a notice away here and on Home, and new work that reaches the threshold again brings it back once. Home also shows leads and owners a line with the amounts for each team at or over 80 percent. Model-context notes have no commands and grant no authority. The separate person-only message names Spend and the request command. The goal context envelope and MCP are unchanged.

Team budgets have no minimum team size; Align offers no per-person spend view, so totals for teams with fewer than three members can reveal one person's spend. Closed-month reads include grants that applied in that month, terminal records name the computer (noting Align cannot distinguish a person from an agent on that computer), and creation limits apply per requester within a workspace ceiling. Running sessions may act on cached figures up to five minutes old (including the non-secret server clock offset); budget reads run last in a sync pass, preserve pending crossings through rejected figures and temporary refusals, and replace earlier figures on newer accepted removals or effective-amount changes. Sign-out clears budget delivery markers, while stop-sharing keeps them so re-sharing in the same month does not repeat a note.

---

## Tests

Always run test suites from a git worktree (never the main checkout) and never use port `3100`:

| Command | What it does |
| --- | --- |
| `npm run lint` | Lint |
| `npx next typegen && npx tsc --noEmit` | Next.js route types, then TypeScript |
| `node scripts/check-docs.mjs` | Links, paths and commands in the documents |
| `node scripts/check-gates.mjs` | Every `scripts/test-*` file runs in both `test-all.sh` and `app-tests.yml` |
| `node scripts/test-v2.mjs <port>` | The server: sign-in, workspaces, goals, proposals, computers, sessions, messages to them, spend, the web pages (needs Chrome, see `CHROME_PATH`), the edge and hosted mode |
| `node --test scripts/test-access.mjs` | What ends with a person's access: invites, pairings, app codes and CI credentials |
| `node scripts/test-server-load.mjs` | A large workspace: live pages, usage limits, viewers and retention. Starts no server |
| `node scripts/test-budgets.mjs` | Spending, migrations, races and retention. Starts no server |
| `node scripts/test-oauth.mjs <port>` | Connected AI apps: the OAuth server, consent, grants, `/api/mcp` and `align-connect` |
| `node scripts/test-agent-live.mjs <port>` | The real `align` command and hooks against a real local server: limits and accepted asks in the agent's context, the asks feed, the notice about drift, and `share --past` |
| `node --test scripts/test-v3-live-relay.mjs` | The routes for teammate requests and approval keys, and who may use them |
| `cd packages/align-agent && npm test` | The `align` command, hooks, sandbox and Touch ID checks |
| `npm run --prefix packages/align-agent test:confirm-helper` | The macOS Touch ID helper and the agent's confirmation tests |
| `scripts/test-image.sh` | The hosted Docker image. Needs Docker |
| `scripts/test-all.sh <port>` | All of the above and the other test scripts, with one summary line each. Leaves out the image without Docker, and the Touch ID helper off macOS |

`test-v2`, `test-oauth`, and `test-agent-live` build the app (skip with `--no-build` on the last two) and start their own production servers on `<port>` with temporary data directories (`test-v2` also uses `<port>+1`); `test-agent-live` also builds the agent's `dist/` and gives the CLI an isolated `ALIGN_HOME`. They refuse port 3100, the main checkout, and a port that is already in use.

`npm test` runs `scripts/test-all.sh` on port `$ALIGN_TEST_PORT` (default `3600`) and ends with one `node:test`-style total (`tests`, `pass`, `fail`) over every step. Running as root (for example in a container), point `CHROME_PATH` at a Chrome wrapper that adds `--no-sandbox`.

---

## Where things are

| Path | What |
| --- | --- |
| `app/app/` | The web app (`/app`), including **Teammate requests** (`/app/inbox`), shareable links for a person (`/app/h/<token>`), **Goal proposals** (`/app/w/<ws>/requests`), **Your computers** (`/app/devices`), and approval-key confirmation (`/app/approval-key`) |
| `app/api/v2/` | The HTTP API; [docs/v2/WIRE.md](v2/WIRE.md) is the wire contract the CLI uses |
| `app/api/mcp`, `lib/mcp/` | The read-only MCP endpoint (plus the opt-in evidence tool) |
| `app/oauth/`, `app/api/oauth/`, `app/.well-known/`, `lib/oauth/` | The OAuth authorization server for AI apps |
| `lib/v2/` | Identity, workspaces, goals, Goal proposals, sessions, directives, spend, the relay for teammate requests, and the database |
| `proxy.ts`, `lib/config.ts`, `lib/startup.ts` | The request edge, settings, and startup checks |
| `scripts/align-admin.mjs`, `lib/v2/core.mts`, `lib/v2/retention-core.mts`, `lib/v2/metrics-core.mts` | The operator script and the code it shares with the app (the retention schedule, the metrics report) |
| `packages/align-agent/` | The `align` CLI, coding-app hooks, isolated sandbox runner, macOS Touch ID helper, and Align background service |
| `packages/align-connect/` | A stdio MCP bridge for clients without OAuth |
| `specs/align/` | Behavioral contract specifications ([`specs/align/spec.md`](../specs/align/spec.md)) |
| `docs/trust/`, `SECURITY.md`, `lib/trust/`, `app/privacy`, `app/trust` | The security pack and the public trust pages built from it |
| `docs/archive/` | Pages about the retired first prototype |

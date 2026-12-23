# Hosting Align (HOSTED=1)

One Align server behind Fly.io's HTTPS edge, for one public origin. This page goes with `Dockerfile`,
`.dockerignore` and `fly.toml`. The contract is `specs/align/workspaces.md` ("Hosted edge and route allowlist",
"Hosted startup checks", "Server data and single server") and `specs/align/mcp.md` for connected AI apps.

The app in `fly.toml` (`align-pg-draft`) is a live sandbox. The Phase A production setup below is a plan and has not been
deployed. The server runs until it is stopped: there is no closing date. How long data is kept follows the
retention schedule in [RETENTION.md](RETENTION.md), which the server applies itself at every start and every 24 hours.

## Why one machine

- **One server per data directory.** Most rate limits, authorization codes and some locks live in process memory, so a
  pid file on the volume (`/data/.pid`) refuses a second server. A Fly volume attaches to a single machine, and
  `min_machines_running = 1` with auto-stop off keeps that one process alive.
- **HTTPS at the edge.** The Fly proxy terminates TLS (`force_https`) and sets `X-Forwarded-Proto` and
  `Fly-Client-IP`. The app trusts them only when `HOSTED=1`.
- **Secrets stay out of the repo and the image.** They're set with `fly secrets`.
- **Not serverless.** Many processes and no shared disk don't fit one SQLite file and in-memory limits.

## What HOSTED=1 changes

| Area | HOSTED=1 behaviour |
|---|---|
| Routes | Exact `/` (public landing and interactive Northstar preview), `/app*` (including `/app/h/<token>`, the shareable links for a person, when `ALIGN_V3_RELAY=1`), `/api/v2/*`, `/api/mcp`, `/oauth/*`, `/.well-known/*`, `/api/oauth/*`, exactly `/privacy` and `/trust` (the public trust pages, built from `docs/trust` and `docs/RETENTION.md`), and Next's static assets. `/new` redirects to `https://<host>/app`. **Every other path is 404** `{"error":"Not found"}`, so a route added later stays closed until it is added to `proxy.ts`. |
| Hosts | Only the host names in `ALIGN_HOSTS` are served. Every other Host gets 421, loopback included. |
| Proxy | Without `X-Forwarded-Proto: https`, 403 `{"error":"Use https"}`. Without `Fly-Client-IP`, 403 `{"error":"Use the public address"}`. |
| Sign-in | Email one-time codes through an HTTPS email API, and Google or GitHub when configured; passkeys (added from `/app/account`) with the `ALIGN_PUBLIC_ORIGIN` host as relying party. No account is made at startup. Under `ALIGN_CREATION=codes` (default), an email code creates an account only for a pending invite, an unused creation code bound to the address, or `ALIGN_FIRST_OWNER_EMAIL` while the server has no account. Under `ALIGN_CREATION=open`, any non-disposable email address may create an account by email code (guarded by Turnstile when configured). The test identity provider is refused. |
| Sessions | 7 days, extended on use, and never more than `ALIGN_SESSION_MAX_DAYS` (default 30) after the sign-in. Sensitive actions need a sign-in from the last 15 minutes. **Sign out everywhere** on `/app/account` ends every session of the person, and optionally unpairs their devices and disconnects their AI apps. |
| Creating workspaces | `ALIGN_CREATION` (`codes` by default, `open`, `closed`): a single-use creation code per workspace, except `ALIGN_FIRST_OWNER_EMAIL`'s first one on an empty server. Caps: `ALIGN_MAX_WORKSPACES` (100), `ALIGN_MAX_OWNED_WORKSPACES` (2), both counting live workspaces only (restoring a deleted one must fit again), `ALIGN_MAX_MEMBERS` (25, open invites included), `ALIGN_MAX_SESSIONS_PER_DEVICE_DAY` (500). Disposable email domains can't create or request access. |
| Bot check | Cloudflare Turnstile on email-code send and sign-in, access requests and workspace creation, when `ALIGN_TURNSTILE_SITE_KEY` and `ALIGN_TURNSTILE_SECRET_KEY` are set. Without them the server starts and logs one warning. |
| Cookies | `__Secure-align_v2.session_token`; every cookie-authenticated write must carry `Origin: https://<host>` exactly. |
| Logs | An unexpected server error logs one line: the request id, the method, the route's shape (`/api/v2/workspaces/:id/goals`, never the address), the error's name and code, the built file and line it came from, and the build's commit. Never its message, a body, a header or an address, because a message can quote what a person sent (`lib/v2/error-log.ts`). Sign-in codes are never logged. |

## Startup refusals

The server won't serve until all of these hold. On `next start` it exits with the list of problems; if a platform
ever kept a refused process up, `proxy.ts` would still answer 503 to everything.

- `ALIGN_HOSTS`: the public host name(s), comma-separated, with no loopback names.
- `ALIGN_SECRET`: 32+ characters. It signs MCP access tokens and keys refresh-token hashes, so rotating it ends every
  connected AI app.
- `BETTER_AUTH_SECRET`: 32+ characters. Rotating it signs everyone out and makes the stored (encrypted) Google and GitHub
  tokens unreadable; Align never uses them, so nothing else changes.
- `ALIGN_DATA_DIR`: an absolute path outside the app directory (the volume, `/data`).
- `ALIGN_PUBLIC_ORIGIN`: a bare `https://<host>` origin whose host is in `ALIGN_HOSTS`.
- A way to sign in: all three of `ALIGN_EMAIL_API_URL` (https), `ALIGN_EMAIL_API_KEY` and `ALIGN_EMAIL_FROM`, or
  Google's or GitHub's client id and secret (each pair together).
- `ALIGN_SESSION_MAX_DAYS`, when set: a whole number of days from 1 to 365.
- `ALIGN_TRANSFER_CAPABILITIES` must be empty or unset: hosted releases nothing above metadata until each item's author
  can decide it in the browser (`docs/v2/WIRE.md`, "The release switch").
- These must be unset: `ALIGN_TEST_IDP`, `ALIGN_TEST_NOW`, `ALIGN_TEST_OAUTH_URL`, `ALIGN_LOCAL_OWNER_EMAIL`.
  `ALIGN_PUBLIC=1` is refused in every mode.
- When set: `ALIGN_CREATION` is `codes`, `open` or `closed`; each cap is a positive whole number; the two Turnstile keys
  are set together; `ALIGN_TURNSTILE_VERIFY_URL` is https.

`scripts/test-v2.mjs` checks every refusal on a production server, and `scripts/test-image.sh` checks one on the
built image.

## Environment

| Variable | Where it's set | Value |
|---|---|---|
| `HOSTED` | Dockerfile | `1` |
| `ALIGN_BUILD_COMMIT` | build argument | the full commit id the image is built from, passed by the deploy command below. `/api/v2/health` and logged errors name it; `UNKNOWN` when it isn't passed |
| `ALIGN_DATA_DIR` | Dockerfile / `fly.toml` | `/data` (the volume) |
| `ALIGN_HOSTS` | `fly.toml` | the app's host name, e.g. `align-pg-draft.fly.dev` |
| `ALIGN_PUBLIC_ORIGIN` | `fly.toml` | `https://<the ALIGN_HOSTS name>` |
| `ALIGN_TRUSTED_IP_HEADER` | optional | the header your proxy sets with the client's address (default `fly-client-ip`). The proxy must overwrite any value the client sends. Every rate limit uses it. Add the same header to both health checks in `fly.toml`, or they get 403 and the site goes out of service |
| `ALIGN_FIRST_OWNER_EMAIL` | `fly.toml` | optional: the one address an email code may make an account for while the server has none |
| `ALIGN_GOAL_REGISTRY` | `fly.toml` | optional: `"1"` serves the read-only goal registry snapshot ([GOAL-REGISTRY.md](v2/GOAL-REGISTRY.md)); off otherwise |
| `ALIGN_SESSION_MAX_DAYS` | `fly.toml` | optional: the absolute session cap in days, 1 to 365 (default 30) |
| `ALIGN_EMAIL_FROM` | `fly.toml` | e.g. `Align <signin@example.com>` |
| `ALIGN_EMAIL_API_URL` | `fly.toml` | a Resend-compatible email API, https (e.g. `https://api.resend.com/emails`) |
| `ALIGN_EMAIL_API_KEY` | `fly secrets` | that API's key |
| `ALIGN_SECRET` | `fly secrets` | `openssl rand -hex 32` |
| `BETTER_AUTH_SECRET` | `fly secrets` | `openssl rand -hex 32` |
| `GOOGLE_CLIENT_ID`/`_SECRET`, `GITHUB_CLIENT_ID`/`_SECRET` | `fly secrets` | optional, each pair together. The callback URLs are `https://<host>/api/v2/auth/callback/google` and `/github`. |
| `ALIGN_CREATION` | `fly.toml` | optional: `codes` (default), `open`, or `closed` to stop new workspaces without a deploy (`fly secrets set ALIGN_CREATION=closed` restarts the machine with it) |
| `ALIGN_V3_RELAY` | `fly.toml` | optional in hosted mode (default off when `HOSTED=1`, on in local mode): set `"1"` to enable Teammate Inbox (`/app/inbox`, `/app/relay`), `/app/approval-key`, and `/app/h/<token>` handoff invites |
| `ALIGN_SCHEMA_MAX` | `fly.toml` | optional in hosted mode (defaults to `36` when `HOSTED=1`): set `"44"` to also clear sharing choices made before a person had to make them in the browser (required by `ALIGN_TRANSFER_CAPABILITIES`); `"43"` to add agent questions to goal owners (proposed, not released); `"42"` to make product events keep their workspace and actor; set `"41"` to add stamps (which goal version a commit was made under); below it the server answers stamp uploads `409 stamps_unavailable` and they wait on each machine; set `"40"` to migrate through schema 40 (6-harness capabilities, multi-algorithm approval keys, handoff invites, and the owners' setting for inviting people from outside); `fly.toml` stays at 40 |
| `ALIGN_MAX_WORKSPACES`, `ALIGN_MAX_OWNED_WORKSPACES`, `ALIGN_MAX_MEMBERS`, `ALIGN_MAX_SESSIONS_PER_DEVICE_DAY` | `fly.toml` | optional caps (code defaults 100, 2, 25, 500). `fly.toml` leaves them unset; the Phase A values are in the table below |
| `ALIGN_LIVE_STREAMS_TOTAL`, `ALIGN_LIVE_STREAMS_PER_WORKSPACE` | `fly.toml` | optional SSE stream caps (code defaults 200, 50). `fly.toml` leaves them unset, under `soft_limit = 250` / `hard_limit = 300`; the Phase A values are in the table below |
| `ALIGN_TURNSTILE_SITE_KEY` | `fly.toml` | optional: the Turnstile widget's site key (set the secret key too) |
| `ALIGN_TURNSTILE_SECRET_KEY` | `fly secrets` | optional: the Turnstile secret key |
| `ALIGN_FOLLOW_UP_URL` | `fly.toml` | optional: the decision value card's follow-up link, an https URL (no credentials, default port) or a `mailto:` with one address and only a subject. Unset, the card links to `<ALIGN_PUBLIC_ORIGIN>/app/request-access?interest=evaluate&via=value_card`; set but not one of those, the card shows no link and the server logs one warning at startup (it still starts) |

The three email settings go together: all three or none. With none, sign-in is Google or GitHub only.

## The volume

- `/data/v2/align.sqlite` (WAL, 0600, in a 0700 folder): every account, workspace, goal, change request, session,
  usage row, directive, audit row and connected-app grant.
- `/data/workspaces/_oauth_clients.json`: AI apps that registered themselves (name and redirect URIs only).
- `/data/.pid`: the running server's pid.

**Volume snapshots.** `fly.toml` keeps daily volume snapshots for 7 days (`scheduled_snapshots = true`,
`snapshot_retention = 7`), so deleted data is gone from snapshots within 7 days. These apply when a deploy creates the
volume; for an existing volume, set them on the volume too. Check the flags with `fly volumes update --help` before
relying on this.

**Deleting data.** A workspace owner deletes a workspace from the People tab (`DELETE /api/v2/workspaces/<ws>`): it is
closed to everyone at once, its owners can restore it for 30 days, and then the retention job deletes every row. The
operator can do the same with `align-admin workspaces delete <ws> --yes`, or erase a workspace at once with `--purge
--yes` (below). A person deletes their account from `/app/account`. The full schedule, and what each deletion keeps for
the others, is in [RETENTION.md](RETENTION.md). Removing all data at once means stopping the machine and destroying the
volume (`fly volumes destroy`).

## Operator script

`scripts/align-admin.mjs` (the v2 replacement for v1's `ws-admin`) is in the image with its five imports,
`lib/v2/core.mts`, `lib/v2/retention-core.mts`, `lib/v2/metrics-core.mts`, `lib/v2/excerpt-retention.mts` and
`lib/v2/v3-relay-retention.mts`. It works on the volume beside the running server and reads the
server's settings (`ALIGN_SECRET` for codes, `ALIGN_SESSION_MAX_DAYS` for the retention job) from its environment, so
run it on the machine, where `fly ssh console` has that environment:

```sh
fly ssh console -C "node scripts/align-admin.mjs requests list --status pending"
fly ssh console -C "node scripts/align-admin.mjs requests approve ar_…"     # emails an email-bound creation code
fly ssh console -C "node scripts/align-admin.mjs requests decline ar_…"
fly ssh console -C "node scripts/align-admin.mjs codes create --email someone@example.com"   # printed once
fly ssh console -C "node scripts/align-admin.mjs codes list"                # ids and states, never a code
fly ssh console -C "node scripts/align-admin.mjs codes import --file /tmp/v1-codes.txt --used /data/workspaces/_used_invites.json --days 60"   # v1 invite codes, counts only
fly ssh console -C "node scripts/align-admin.mjs codes revoke cc_…"
fly ssh console -C "node scripts/align-admin.mjs workspaces list"           # counts only, no people; deleted_at
fly ssh console -C "node scripts/align-admin.mjs workspaces delete ws_… --yes"          # soft: restorable 30 days
fly ssh console -C "node scripts/align-admin.mjs workspaces delete ws_… --purge --yes"  # erased now
fly ssh console -C "node scripts/align-admin.mjs retention run --dry-run"   # what the retention job would do now
fly ssh console -C "node scripts/align-admin.mjs report"                    # the metrics report (--json, --since)
fly ssh console -C "node scripts/align-admin.mjs events record loi_sent --workspace ws_… --note-ref LOI-7"
fly ssh console -C "node scripts/align-admin.mjs events record loi_signed --workspace ws_… --verified-original"
```

It prints no secret except a code it has just made. `requests approve` emails the code through the email API when the
email settings are set (add `--print` to show it instead); if the email fails, the code is revoked and the request
stays pending. The email's sign-in link is `ALIGN_PUBLIC_ORIGIN`: with `HOSTED=1` and that variable not set in the
script's shell it refuses to email (nothing is approved), so run it on the machine, where it is set; in Mode L without it
the link is the computer's local address (`http://127.0.0.1:<PORT>`), and the email and the output say so. It refuses a database that this version of Align has not migrated (or a newer one). The server runs the
retention job itself at every start and every 24 hours; `retention run` (or `node scripts/retention.mjs`, the same
command, from a checkout) is for seeing or forcing it.

The report reads the server's content-free product events (`v2_events`) and its session and usage tables, and prints
counts, durations and workspace ids only. LOIs count only when the operator records them; `loi_signed` needs
`--verified-original` (the countersigned original in hand), so a form or a claim never counts as signed.

## Phase A Align Cloud deployment runbook

Phase A runs **Align Cloud** on a single performance Fly.io machine with WAL SQLite before introducing Postgres or multi-machine coordination (deferred to Phase B after crossing 20+ active external teams).

### 1. Required configuration and secrets

1. **Domain and Fly app:** Provision the production Fly app and TLS certificate for the public domain (for example `app.align.dev`). Update `app`, `ALIGN_HOSTS`, `ALIGN_PUBLIC_ORIGIN`, and the `Host` of both health checks (`[http_service.checks.headers]` and `[checks.database.headers]`) in `fly.toml` together so `proxy.ts` accepts both edge traffic and internal health checks.
2. **Relay and schema 40:** `fly.toml` ships `ALIGN_V3_RELAY = "1"` and `ALIGN_SCHEMA_MAX = "40"` (the relay was off on the sandbox from 2026-12-15 to 2026-12-18), so Teammate Inbox (`/app/inbox`), cross-OS approval key registration (`/app/approval-key`), 6-harness capability reporting, and zero-bytes-at-rest handoff invites (`/app/h/<token>`) are active. Set `ALIGN_V3_RELAY = "0"` to turn it off; schema 40 runs correctly either way.
3. **Self-serve open signup (`ALIGN_CREATION=open`):** Enable `ALIGN_CREATION = "open"` only after configuring Turnstile, OAuth, and Resend below. Under `open`, both OAuth and non-disposable email-OTP signups can create accounts and workspaces without manual creation codes. Keep `fly secrets set ALIGN_CREATION=closed` ready as a zero-deploy kill switch if abuse spikes.
4. **Cloudflare Turnstile (required before `open`):** Create a Turnstile widget for the production hostname, set `ALIGN_TURNSTILE_SITE_KEY` in `fly.toml`, and set `ALIGN_TURNSTILE_SECRET_KEY` with `fly secrets set`. Turnstile protects email-code sends, OTP sign-in, access requests, and workspace creation.
5. **GitHub and Google OAuth:** Register OAuth apps pointing to:
   - `https://<host>/api/v2/auth/callback/github`
   - `https://<host>/api/v2/auth/callback/google`
   Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET` via `fly secrets set`.
6. **Resend email delivery:** Verify the sending domain in Resend, set `ALIGN_EMAIL_API_URL = "https://api.resend.com/emails"` and `ALIGN_EMAIL_FROM` in `fly.toml`, and set `ALIGN_EMAIL_API_KEY` via `fly secrets set`.

```sh
fly apps create <prod-app-name>
fly volumes create align_data --size 20 --region sjc
fly secrets set \
  ALIGN_SECRET=$(openssl rand -hex 32) \
  BETTER_AUTH_SECRET=$(openssl rand -hex 32) \
  ALIGN_EMAIL_API_KEY=... \
  ALIGN_TURNSTILE_SECRET_KEY=... \
  GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=... \
  GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=...
fly deploy --ha=false --build-arg ALIGN_BUILD_COMMIT=$(git rev-parse HEAD)
fly scale count 1
```

### 2. Litestream WAL backup guidance

Daily Fly volume snapshots (`scheduled_snapshots = true`, `snapshot_retention = 7`) provide a 24-hour recovery point objective (RPO) and match the 7-day snapshot expiry window in [RETENTION.md](RETENTION.md). For sub-minute RPO on production Align Cloud:

- Replicate `/data/v2/align.sqlite` continuously with **Litestream** (`litestream replicate`) to an encrypted S3-compatible bucket (such as Cloudflare R2 or Amazon S3) with lifecycle expiry aligned to [RETENTION.md](RETENTION.md) (7-day backup retention so deleted workspaces and accounts do not linger beyond the disclosed window).
- Run Litestream against the WAL file alongside the single Node process (never run a second Align server against `/data`), and periodically test `litestream restore` into a scratch directory followed by `node scripts/align-admin.mjs workspaces list` to confirm integrity.
- **Trust-pack gate before enabling:** Any external object-storage provider or endpoint added for Litestream replication must be added to `docs/trust/subprocessors.md` and reflected in `docs/RETENTION.md` before turning it on for customer data.

### 3. Phase A capacity envelope and Phase B trigger

| Parameter | Phase A production setting | Notes |
| --- | --- | --- |
| Machine sizing (`[[vm]]`) | `cpu_kind = "performance"`, `cpus = 2`, `memory = "4gb"` | Handles ~50 to 200+ active pilot teams on WAL SQLite with sub-millisecond reads. |
| Volume (`[[mounts]]`) | 20 GB encrypted Fly volume (`/data`), 7-day daily snapshots | Single machine only (`/data/.pid` enforces single-writer safety). |
| Fly request concurrency | `soft_limit = 700`, `hard_limit = 1000` (`type = "requests"`) | Leaves 400 request slots above the SSE cap for API writes, OAuth, MCP, and relay long-polls. |
| Live SSE streams | `ALIGN_LIVE_STREAMS_TOTAL = "600"`, `ALIGN_LIVE_STREAMS_PER_WORKSPACE = "100"` | Streams return `429 too_many_streams` above cap without blocking ordinary requests. |
| Workspace and member caps | `1000` workspaces, `5` owned per user, `100` members/ws, `2000` sessions/device-day | Protects single-node disk and memory under `ALIGN_CREATION=open`. |

**Phase B scaling gate:** Stay on Phase A single-node WAL SQLite until Align Cloud crosses **20+ active external teams** (or hits sustained >60% SSE concurrency / enterprise multi-region HA requirements). Phase B introduces the async Postgres store driver (`lib/v2/store/`), `LISTEN/NOTIFY` SSE fan-out, and billing/entitlements in a later migration.

## Deploy steps (minimal prototype)

```sh
fly apps create align-pg-draft
fly volumes create align_data --size 1 --region sjc
fly secrets set ALIGN_SECRET=$(openssl rand -hex 32) BETTER_AUTH_SECRET=$(openssl rand -hex 32) ALIGN_EMAIL_API_KEY=...
# One machine: in-memory limits, and the volume attaches to one machine. Deploy from a clean checkout of main.
fly deploy --ha=false --build-arg ALIGN_BUILD_COMMIT=$(git rev-parse HEAD)
fly scale count 1
```

Afterwards, `curl -s https://<host>/api/v2/health` answers `{"ok":true,"schemaVersion":…,"commit":"…","liveStreams":…}`.
Compare `commit` with `git rev-parse origin/main` to see whether the live server is behind. For every deploy after the
first, follow [Before each deploy](#before-each-deploy).

Then open `https://<host>/app`, sign in as `ALIGN_FIRST_OWNER_EMAIL`, create a workspace (no creation code needed for
this first one) and invite people from its People tab. For Turnstile, add a widget for the host name in Cloudflare and
set `ALIGN_TURNSTILE_SITE_KEY` in `fly.toml` and `ALIGN_TURNSTILE_SECRET_KEY` with `fly secrets set`.

Before the first public deploy, fill in the legal entity, address and contact emails in `lib/trust/entity.ts` (the
`/privacy` and `/trust` pages show them) once counsel has reviewed `docs/trust`.

**The image** (`Dockerfile`):
- The build context is an allowlist (`.dockerignore`): only the app's own source goes in, plus `docs/trust` and
  `docs/RETENTION.md` for the build stage, which builds `/privacy` and `/trust` from them.
- The runtime has production dependencies and the build output only, plus the operator script and its five imports:
  no other scripts, no tests, docs or `.env` file. Both stages run Node 24, the version CI, the release and the
  Homebrew formula use, from a base image pinned by digest. Next.js's usage reports are off in both.
- The container hands `/data` to the `node` user (`chown -R` as root, when a file there belongs to someone else), then `setpriv` execs the server
  as `node`, so the server itself is PID 1 with no shell, npx or root parent (`scripts/test-image.sh` checks this).
  The kernel gives PID 1 no default signal action: Fly's SIGINT/SIGTERM stop the server only because `next start`
  installs its own handlers, so `NEXT_MANUAL_SIG_HANDLE` must stay unset.

**The health checks** (`fly.toml`) call `/api/v2/health` every 30 seconds with the Host, `X-Forwarded-Proto` and
`Fly-Client-IP` headers Fly's edge would send; without them the app answers 421 or 403. No sign-in rate limit counts it.
It answers 200 when the server is up, its database answers and the database can be written, and 503
`database_not_writable` when it cannot (a full disk, a volume gone read-only). The write is one page to the database's
log, at most once a minute however many callers there are, so a new write failure shows within about 90 seconds.
Two checks use it. The routing check adds `?for=routing`, which leaves out the write test, because Fly sends no requests
to a machine whose routing check fails: with a full disk people can still read. The `database` check includes the write
test and never changes routing. Expect a deploy to wait for it and to fail while it fails: that is how flyctl's
source reads, Fly's documentation does not say, and it was not tried here. So make room on the volume before you deploy a
fix. When it fails, the
log has `Health check: the database cannot be written` with SQLite's code (13 is
a full disk: `fly volumes extend <volume id> -s <size in GB>`). Nothing alerts anyone yet: watch `fly checks list`, or
point an outside monitor at the address.

**Response headers** (`proxy.ts`): every page and route the proxy sees (Next's static assets and the favicon aside),
refusals and redirects included, sends `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`, so
no page can be framed; the consent page `/oauth/authorize` carries the same two values from its own set in
`next.config.ts` (with no-referrer and no-store). When hosted, every one of those responses also sends
`Strict-Transport-Security: max-age=31536000` (no `preload`); Mode L never does, because it would pin `127.0.0.1` to
https in the browser. There is no fuller CSP yet.

## Backup, restore and rollback

**Not rehearsed yet.** The commands were checked on 2026-12-21 against Fly's documentation
([snapshots](https://docs.fly.io/volumes/snapshots), [volumes](https://docs.fly.io/volumes/volume-manage),
[rollback](https://docs.fly.io/blueprints/rollback-guide)) and `fly` 0.5.28's own help. Nobody has run them on this app.
Rehearse them on a scratch app before relying on them, then replace this paragraph with the date and how long it took.

The only backups are the volume's snapshots: one a day, kept 7 days, plus any you ask for. A restore loses everything
written after its snapshot.

### Before each deploy

```sh
fly releases --image                        # write down the image running now: the way back
fly volumes list                            # the volume id (vol_…)
fly volumes snapshots create <volume id>    # returns before the snapshot is done
fly volumes snapshots list <volume id>      # wait until it says created
fly deploy --ha=false --build-arg ALIGN_BUILD_COMMIT=$(git rev-parse HEAD)
curl -s https://<host>/api/v2/health        # the new commit, the expected schemaVersion
```

**When the release raises the database schema**, take two steps. An older image refuses a newer database and Align never
downgrades one, so the schema change is the point of no return.

1. Deploy the new code with `ALIGN_SCHEMA_MAX` in `fly.toml` still at the old number. If the code is bad, the old image
   still starts (next section).
2. When it has run well, take a snapshot, raise `ALIGN_SCHEMA_MAX` and deploy again. From here the way back is a restore.

### Roll back the code (the schema has not changed)

Fly keeps using the current `fly.toml` and secrets, so take `fly.toml` from the commit you go back to.

```sh
fly releases --image                                    # find the last good image
git show <good commit>:fly.toml > fly.toml              # its settings; put the file back afterwards
fly deploy --ha=false --image <image reference>         # no rebuild; works while Fly still has the image
curl -s https://<host>/api/v2/health
```

If the image is gone from Fly's registry, check out that commit and deploy it like any other. If the log says `Align
database schema N is not supported by this startup`, the schema did change: restore instead.

### Restore the data from a snapshot

Use this after a schema change that must be undone, or for lost or damaged data. The site is down meanwhile. Keep the old
volume until you are sure: nothing here deletes it.

1. Stop the server, so nobody writes data that will be lost, and take a last snapshot of the volume as it is.

   ```sh
   fly machine list
   fly machine stop <machine id> --wait-timeout 60s
   fly volumes list
   fly volumes snapshots create <old volume id>
   ```

2. Make a new volume from the snapshot, in the same region and at least as large as the old one.

   ```sh
   fly volumes snapshots list <old volume id>
   fly volumes create align_data --snapshot-id <snapshot id> --region sjc --size <GB> --snapshot-retention 7
   ```

3. To undo a schema change as well, put the older image on the machine first (the section above, with that commit's
   `fly.toml`). The old volume is still attached, so the server refuses to start and the deploy reports a failure. That
   is expected. Skipping this step lets the new image change the restored database again.
4. Start a machine on the new volume. It copies the old machine's image and settings.

   ```sh
   fly machine stop <old machine id> --wait-timeout 60s
   fly machine clone <old machine id> --attach-volume <new volume id>:/data
   ```

5. Check it: `/api/v2/health` shows the expected `schemaVersion` and `commit`, `fly ssh console -C "node
   scripts/align-admin.mjs workspaces list"` shows the expected workspaces, and you can sign in.
6. Remove the old machine, so only one is left: `fly machine destroy <old machine id>`, then `fly scale show`. Later
   deploys use the machine that is left and its volume.
7. Do again what people deleted after the snapshot was taken (accounts, workspaces, sessions): the restore brought it
   back. The retention job repeats only its own deletions. Then tell the people affected which hours were lost.
8. When nothing is missing, `fly volumes destroy <old volume id>`. This cannot be undone. Do it within 7 days, so deleted
   data does not outlive the time in [RETENTION.md](RETENTION.md).

## Smoke test on the live URL

1. A wrong Host gets 421; plain http gets 403.
2. `/` serves the public landing page and interactive preview; `/new` redirects to `https://<host>/app`; `/setup` and `/api/state` are 404.
3. The server refuses to start without `ALIGN_PUBLIC_ORIGIN` (redeploy with it unset, then put it back).
4. `/api/mcp` without a token is 401 with a `resource_metadata` link to
   `https://<host>/.well-known/oauth-protected-resource/api/mcp`, and with an `Origin` header it is 403.
5. Sign in, create a workspace, invite a second address, and check that each sees only its own workspaces.
6. Connect one real app (the URL on the workspace's Apps tab), ask it for the goals, then disconnect it on the Apps
   tab and check the app is refused.

## Limits worth knowing

- **Fly-Client-IP is only a presence check against other machines on Fly's private network.** Fly's edge sets it,
  but a machine inside the same Fly organization could forge it. Keep this app the only app in its organization.
- **No standby and no alerting.** One machine in one region. A failure lasts until someone notices it and acts.
- **Most rate limits live in process memory.** A restart clears them, except Better Auth's sign-in limits, the
  per-address hourly email-code limit, access-request limits and the per-device session cap, which are counted in the
  database.

## Local test

`node scripts/test-v2.mjs <port>` builds once and runs every phase on `next start`, the way Fly runs it. Its hosted
phase sends `Host: align.test`, `X-Forwarded-Proto: https` and `Fly-Client-IP`, the way Fly's edge forwards
requests. `node scripts/test-oauth.mjs <port>` does the same for connected AI apps.

# Security overview

> Prepared 2026-10-30 from the code and configuration in this repository, for review before it is published. It says
> what Align does today and, at the end, what it does not do yet. Liminal Works, Inc. publishes it. Report a security
> problem to [ops@theliminalspace.io](mailto:ops@theliminalspace.io).

Align keeps goals, who may change them, and the coding agents working toward them in step. Session transcripts
stay on the machine where the session ran. The excerpts and model checks described below require separate choices.

## In short

- One server on one Fly.io machine, behind Fly's HTTPS edge, with one SQLite database on a Fly volume that Fly
  encrypts at rest.
- The server stores session text only when someone confirms a selected excerpt, and (when teammate requests are on, `ALIGN_V3_RELAY=1`) holds user-initiated redacted review or change payloads (`v3_handoffs`, up to 256 KiB) transiently in SQLite for up to 72 hours while `deliverable` before clearing them on claim, denial, withdrawal, or expiry (plus up to 7 days in Fly volume snapshots when hosted). The summary of a request is visible to the other person and the Align server before it is accepted, and stays with the request's record for up to 30 days after its deadline.
- People sign in as themselves: an emailed one-time code, Google, GitHub, or a passkey. There are no passwords.
- Sessions last 7 days from last use and never more than 30 days from sign-in. Sensitive actions need a sign-in from
  the last 15 minutes. "Sign out everywhere" ends every session at once.
- Every request is authorized in one policy module by workspace role, team role and goal visibility.
- Device, AI app and invite tokens are stored only as hashes. Refresh tokens rotate, and reusing an old one revokes
  the device or the app.
- Connected AI apps get read-only access to one workspace, as the person who connected them; adding evidence links
  needs a separate scope.
- Data is deleted on a published schedule ([retention](../RETENTION.md)), and an account can be deleted in the app.
- Local mode runs the Align server on your machine. If you opt in to model limit checks, the final reply goes to the decision service your workspace owner configures.
- Not yet: SOC 2, ISO 27001, a penetration test, SSO/SAML/SCIM. See "Not yet" below.

## Architecture

| Part | What it is |
| --- | --- |
| Server | One Next.js process on one Fly.io machine (region `sjc`, San Jose, California), 1 CPU and 1 GB. A second server on the same data refuses to start. <!-- fly.toml; lib/startup.ts pid file --> |
| Edge | Fly's proxy terminates TLS and redirects plain HTTP to HTTPS. Align answers only for its own host names, only for requests that came through Fly's edge over HTTPS, and only on an allowlist of paths: everything else is 404, so a route added later stays closed until it is listed. <!-- fly.toml force_https; proxy.ts --> |
| Database | One SQLite file, `/data/v2/align.sqlite`, file mode 0600 in a 0700 directory, on a Fly volume. Fly states that volumes are created with encryption at rest by default; that is Fly's control, not Align's. <!-- lib/v2/db.ts; https://fly.io/docs/volumes/overview/ --> |
| Image | Built from an allowlisted context: no tests, docs, local agent packages or `.env` files reach the image. It runs as the unprivileged `node` user. <!-- Dockerfile; .dockerignore --> |
| Secrets | `ALIGN_SECRET`, `BETTER_AUTH_SECRET` (32+ characters each), the email API key and any Google, GitHub or Turnstile secrets are set with `fly secrets`, never in the repository or the image. A server missing a required setting refuses to start. <!-- lib/config.ts; lib/v2/config.ts v2Problems --> |
| Outside services | Fly.io, the configured email API (Resend by default), Cloudflare Turnstile when enabled, and Google and GitHub for sign-in when configured. The server makes no model requests. See [subprocessors](subprocessors.md). |

## What Align stores, and what it does not

| Stored | Not stored |
| --- | --- |
| Account: email, name, profile picture address from Google or GitHub, linked sign-in methods, passkeys (public keys) | Passwords (there are none) |
| Workspace: members and roles, teams, invites, goals and their versions, alignments, change requests and decisions, directives, agent questions to goal owners when turned on (ids, counts, times and the answer) | Full transcripts and automated copies of prompt text, tool output, replies, or unshared code and files (exceptions: confirmed deliberate excerpts and, when `ALIGN_V3_RELAY=1`, the redacted text of teammate requests that a user sends, up to 256 KiB, held for up to 72 hours while `deliverable`) |
| Teammate requests (`ALIGN_V3_RELAY=1`): `v3_handoffs` (redacted review/change payload up to 256 KiB while `deliverable` up to 72h; metadata 30d past deadline), `v3_handoff_invites` (address, kind, summary of up to 200 characters that anyone who has the link can read, size and hash; 7d after expiry), `v3_approval_keys` (device public keys and assurance levels), `v3_person_rules` (standing rules; 30d after revocation once unreferenced), used approval records (7d), and approval-key requests (1d past expiry) | Files before double consent (a link holds only its summary until it is accepted; payloads are nulled on claim, denial, withdrawal, or expiry and flushed from WAL) |
| Shared sessions: harness, a hashed repository key, an optional repository alias, times, state, goal binding, token usage and estimated cost; for each commit, once the person accepts a notice about it, its identifier (which can show who wrote the commit to anyone with access to the code), a keyed fingerprint of the change (git patch id), the goal version the agent had in context, the model and the time | A session title: the `align` agent sends none, and the server drops one if sent <!-- lib/v2/sessions.ts --> |
| Hashes of the repository and of files the agent changed or claimed, and when. These are plain hashes, because computers in a workspace must get the same value to match files. Someone who can read them and guesses a repository and a file name can check the guess. When the agent made a commit is sent only once the person accepts the notice about commits. The `align` agent 0.5.0 and earlier also send that time without the person's acceptance, and hashes of files the person changed in a shared session's folder. Hosted Align stores hashes only. On a local server that has switched them on, work signals add repo-relative paths, branch names, commit subjects and task or claim labels for people who can read the goal. Claims expire at one hour and other activity at 24 hours. | Anything from a session the person did not choose to share |
| Change request evidence: typed links (pull request, CI run, incident, dashboard, document or other) labelled self-reported or agent-reported, and a goal snapshot Align computes itself | Evidence ratings or independent fact checks |
| Product events: an event name, the workspace, a keyed hash of the person, the time and a few allowlisted properties | Emails, names, titles, URLs or tokens in those events |
| Audit log: who did what to which object, and when | The content of goals or requests in the audit log |

## Proposed session sharing choices

Metadata is the default for a shared session, and the only thing hosted Align accepts. Everything else in this section
is off unless the server's operator lists it in `ALIGN_TRANSFER_CAPABILITIES`. The list is empty by default, and a hosted
server refuses to start with it set. <!-- lib/v2/transfer-release.ts -->

Where file names, findings or excerpts are switched on, only a person can turn them on, signed in to Align in the browser
within the last 15 minutes. Goal suggestions and limit checks by a model have no such browser choice yet, so the server
refuses every one of them, listed or not. <!-- lib/v2/transfer-gate.ts -->
A coding agent holding the machine's sign-in can turn sharing off, never on. File names, findings and excerpts are each
stored under a single-use permission for exactly that content, and a change to any sharing setting cancels every unused
permission. <!-- lib/v2/transfer-grants.ts -->

Work signals are a separate choice for each session. They are off again after the session stops, or its person leaves the
workspace or becomes a viewer. Leaving a workspace also turns off findings and excerpts for each of the person's devices
that had it. <!-- lib/v2/lifecycle.ts -->
With hosted Align, derived findings stay on the machine. The proposed option to send them is off by default
and only works with a local Align server. When a person turns it on, the local server can receive finding,
binding and limit ids, the goal version, the turn start time, an evidence label and a keyed digest for new
turns. Only the sharing device can read these records. The person can delete them at any time and they expire after 30 days. Workspace owners can block the option.

A local installation reads the original transcript files, which stay on the machine.

The two proposed ways to use a model for goal suggestions start off. A session fork requires a way to keep the
original provider and account. The current integrations abstain. A separately enabled decision model receives the
first prompt, branch when known, saved repo alias and eligible goal ids and titles directly from the device.
A workspace owner sets the workspace's own service address. Each person chooses that address on their machine
and chooses again after it changes. The workspace can block both choices.
The proposed recipients are listed in [subprocessors](subprocessors.md). Align receives the goal and sharing
source only when the person confirms.

Model limit checks and deliberate excerpts are proposed, separate choices. An opted-in model check sends the
final assistant reply up to 2,000 bytes and the wording and type of up to ten limits from the machine to the workspace decision service shown in its preview. The request goes directly from the device. An excerpt requires a preview and confirmation of the selected text,
readers, purpose and expiry. Only the sharer and named readers can see it. The sharer can revoke it at any time. The selected expiry can be up to seven days.
Hosted workspaces cannot receive full transcripts. Workspace owners can block model checks and new excerpts.

## Signing in

- **Email one-time codes.** 6 digits, valid 5 minutes, 3 attempts, stored as a SHA-256 hash. Sends are limited
  per address and per client, durably when hosted (see "Rate limits"). The answer to a send never says whether an
  account exists. A code makes a new account only for a pending invite, an approved access request's creation code,
  or the server's first owner. <!-- lib/v2/auth.ts -->
- **Google and GitHub.** Standard OAuth sign-in through Better Auth, asking only for identity (Google `openid`,
  `email`, `profile`; GitHub `read:user`, `user:email`). Accounts are linked only explicitly, from the account page,
  never by a matching email. An account whose email the provider did not verify can't be taken over with an email
  code. <!-- lib/v2/auth.ts -->
- **Google through Firebase.** Off unless the operator configures their own Firebase project. The server checks the
  signed ID token itself and lets in only listed email addresses. The refresh token is stored encrypted and used only
  for the records a person chooses to share. <!-- lib/v2/firebase.ts; docs/v2/FIREBASE.md -->
- **Passkeys.** WebAuthn passkeys, added from the account page after a recent sign-in, with the public host as the
  relying party. Signing in with a passkey is phishing-resistant. <!-- lib/v2/auth.ts passkey() -->
- **No passwords.** A password sign-in exists only as a local test switch, which a hosted server refuses to start
  with. <!-- lib/v2/config.ts v2Problems ALIGN_TEST_IDP -->
- **Sessions.** A random token in a signed `HttpOnly`, `Secure`, `SameSite=Lax` cookie
  (`__Secure-align_v2.session_token`), kept in the database as Better Auth issues it.
  A session lasts 7 days, extended while it is used, and never more than 30 days after the sign-in that made it
  (`ALIGN_SESSION_MAX_DAYS`, 1 to 365). **Sign out everywhere** ends all of a person's sessions and can also unpair
  their devices and disconnect their AI apps. <!-- lib/v2/auth.ts; lib/v2/account.ts signOutEverywhere -->
- **Recent sign-in for sensitive actions.** A sign-in from the last 15 minutes is needed to hold a goal's agents or
  release them, approve a device or an AI app, give a device another workspace, register an approval key, allow a
  teammate's request in the browser, once or always, accept a teammate's handoff, turn on sharing, change what a
  workspace may share, create a CI reading credential, change a role, remove a member, invite an owner, let members
  invite people from outside, delete or restore a workspace, add or delete a passkey, link an account, sign out
  everywhere, and delete the account.
  <!-- lib/v2/config.ts RECENT_SIGN_IN_MS; requireRecentSignIn callers -->

Email codes alone are a single factor (NIST AAL1). People who want a phishing-resistant sign-in can add a passkey.

## Who may do what

- **Workspace roles.** Owners manage the workspace (invites, teams, roles, removal, deletion, the audit log);
  members create goals and share sessions; viewers read. **Team roles:** leads manage their team's members and team
  goals. <!-- lib/v2/policy.ts WORKSPACE_ROLE_ACTIONS, POD_ROLE_ACTIONS -->
- **Goal visibility.** Private (its owner only), team, or workspace. A workspace owner does not read others' private
  goals. <!-- lib/v2/policy.ts -->
- **One decision point.** Every route asks the same policy module. Something the caller may not see answers 404, so
  its existence does not leak; something visible but not allowed answers 403. <!-- lib/v2/policy.ts -->
- **Leaving.** When a person leaves or is removed, their access ends at once: team places, device access and
  connected AI apps for that workspace. <!-- lib/v2/lifecycle.ts -->

## Tokens and keys

| Credential | How it works |
| --- | --- |
| Device pairing (the `align` CLI) | A device makes an Ed25519 key pair and a person approves its code in the browser after a recent sign-in. Access tokens last 1 hour. Refresh tokens last 30 days, rotate on every use, and each refresh is signed with the device's private key. Presenting a refresh token that was already used revokes the device. Only SHA-256 hashes of tokens are stored. <!-- lib/v2/devices.ts --> |
| Connected AI apps (OAuth 2.1) | Authorization code with PKCE (S256) only, public clients, refresh token rotation, resource binding. A person approves one app for one workspace after a recent sign-in. Access tokens last 1 hour and are checked against the grant and the person's membership on every call. Refresh tokens last 7 days from the grant and are never extended; reusing an old one deletes the grant. Refresh tokens are stored only as keyed hashes. <!-- lib/oauth/server.ts; lib/oauth/grants.ts --> |
| What an app may do | Read only, through nine tools: goals, a goal, change requests, decision records, directives, goal limits, asks between teams, agent activity counts toward goals and a short brief. An app may add agent-reported evidence links to change requests through a tenth tool only if the person grants the separate `changes:evidence` scope, and each grant records the scopes it was given. <!-- lib/mcp/register.ts --> |
| Invite links, device pairing secrets, creation codes | Stored only as hashes (creation codes as an HMAC under `ALIGN_SECRET`). <!-- lib/v2/db.ts token_hash, device_code_hash, code_hash --> |
| Server secrets | Rotating `ALIGN_SECRET` ends every connected app and unused creation code; rotating `BETTER_AUTH_SECRET` signs everyone out. <!-- lib/secret.ts; docs/HOSTING.md --> |
| Google and GitHub tokens | Better Auth keeps the access and refresh tokens the provider issued at sign-in or linking in the database, encrypted (XChaCha20-Poly1305 under the server's `BETTER_AUTH_SECRET`). An ID token (Google issues one: a signed, short-lived statement of who signed in) is stored as issued. Align does not use these tokens after sign-in, and no route returns them: Better Auth's routes that would hand out, refresh or describe them (and the one that unlinks a provider) are turned off. <!-- lib/v2/auth.ts account.encryptOAuthTokens, DISABLED_PATHS --> |

## Requests from browsers and AI apps

- A write made with the sign-in cookie must carry this server's exact `Origin`, so another site can't make one.
  <!-- lib/v2/http.ts -->
- Device and MCP routes refuse requests from browsers. <!-- lib/v2/http.ts; specs/align/mcp.md -->
- `proxy.ts` sets `Strict-Transport-Security: max-age=31536000` (when hosted), `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `X-Content-Type-Options: nosniff`; sensitive consent and relay pages (`/oauth/authorize`, `/app/approval-key`, `/app/relay`, `/app/h/*`) also set `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. <!-- proxy.ts; next.config.ts -->
- Text written by people comes back to AI apps marked as untrusted, so an agent can tell data from instructions.
  <!-- lib/mcp/register.ts -->
- **People's words do reach agents.** A shared session gets text that people wrote: its goal's title, measures and limits
  (and those of the goals it contributes to or depends on), the asks its team accepted, the reason of a hold (up to 200
  characters) and the note on a request (up to 280 characters, also when the request answers an agent's question). The
  hooks remove control characters and cut the length, put limits, asks, reasons and notes in quotation marks, and add
  fixed sentences that say who wrote them; the ones around a limit, an ask or a note say that it is not an instruction.
  That lowers the risk that such text steers an agent and does not remove it, so give the right to change goals, hold
  them and send requests only to people you would let instruct your agents.
  <!-- packages/align-agent/src/shared/envelope.ts; lib/v2/requests.ts; lib/v2/questions.ts -->
- **The Align server wakes no agent.** A new version, a request, a hold or a stop reaches a session at its next prompt or
  tool call. A person's own computer is different: when they start the background service with `--wake` (off by default),
  it can send a message into an idle session, which starts a turn there. The message is one that they or another agent
  wrote (`align supervise steer`, `align supervise wake`), a task handed from one agent of a mission to another, or the
  log of a failed check (`align watch add --auto-heal`). `align mission failover` hands a stopped mission's task to
  another coding app and does the same when a person types it, with or without `--wake`. With `--wake` and
  `align mission enable --allow-spawn` (off by default too), the service may also start new Claude Code or Codex sessions,
  with nobody at them, for tasks no open session can take. Align passes them no permission option, so the person's own
  settings for that app decide what they may do.
  <!-- packages/align-agent/src/supervision/engine/wake.ts; packages/align-agent/src/supervision/engine/dispatch.ts pushHold, spawnOpen; packages/align-agent/src/supervision/mission-cli.ts cliFailoverDispatch -->
- When Align fetches an AI app's client document, it refuses private network addresses, limits size and time, and
  caches the result. <!-- lib/oauth/clients.ts -->

## Rate limits and abuse controls

- Email-code sends: 3 per address per 10 minutes, 10 per client per hour, and, hosted, 5 per address per hour and
  3 per client per minute, counted in the database so a restart doesn't reset them. <!-- lib/v2/auth.ts -->
- Better Auth's own limits on sign-in routes when hosted, also counted in the database. <!-- lib/v2/auth.ts rateLimit -->
- Limits on workspace creation, invites, device pairing and device-code lookups. <!-- specs/align/workspaces.md -->
- Hosted workspace creation needs a single-use creation code by default, and the operator can close creation
  entirely. Caps on workspaces (100), workspaces per person (2), members per workspace (25) and new shared sessions
  per device per day (500), each configurable. <!-- lib/v2/config.ts caps(), creationMode() -->
- Disposable email domains can't request access or create a workspace. <!-- lib/v2/disposable.ts -->
- Cloudflare Turnstile on email-code sign-in, access requests and workspace creation, when its keys are set. A
  hosted server without them starts and logs a warning. <!-- lib/v2/captcha.ts; lib/startup.ts -->

## Logging and the audit log

- When hosted, the server logs no request body, path, address, email or code. A server error logs the
  error's name and code, the route's shape and the built file and line, never the error's message. Email failures log only the HTTP status. The retention job logs counts only. <!-- lib/v2/error-log.ts; lib/v2/core.mts postEmail; lib/v2/retention.ts -->
- Fly.io keeps the machine's log output on its platform for a limited time; Align keeps no copy.
- Each workspace has an audit log of who did what to which object, and when: membership and roles, invites, teams,
  goal versions, change requests and alignments and their decisions, devices, connected apps, passkeys, stopped
  agents, deletions and restores. Owners can read it. It is kept 1 year. A change request approved without evidence
  is recorded as such. <!-- lib/v2/db.ts v2_audit; docs/RETENTION.md -->
- Content-free product events are kept 13 months and are visible to the operator only.

## Backups and recovery

- Fly.io takes a daily snapshot of the volume, kept 7 days. <!-- fly.toml scheduled_snapshots, snapshot_retention = 7 -->
- Align makes no other backup, off-site or otherwise. Restoring from a snapshot would lose the changes since it was
  taken, up to a day. The restore steps are written down and have not been rehearsed yet. <!-- docs/HOSTING.md -->
- One machine in one region: if it fails, Align is down until it is restored. There is no standby.
- Fly checks the server's health every 30 seconds, including that its database can be written. Nobody is alerted yet.
  <!-- fly.toml http_service.checks, checks.database; app/api/v2/health -->

## Deletion and retention

The full schedule is [RETENTION.md](../RETENTION.md). In short: shared session rows are rolled up without the person
after 13 months; the audit log is kept 1 year; removed members are shown as "Former member" after 30 days; a deleted
workspace can be restored for 30 days and is then purged, and is gone from every snapshot within 38 days; an account
deleted in the app is deleted at once. When teammate requests (`ALIGN_V3_RELAY=1`) are on, `v3_handoffs` deliverable
payloads (up to 256 KiB) stay at most 72 hours and are nulled on claim, denial, withdrawal, or expiry (leaving Fly
volume snapshots within 7 days); closed/expired handoff metadata and revoked `v3_person_rules` are deleted after 30
days, expired `v3_handoff_invites` and used approval records after 7 days, and closed/expired approval-key requests
after 1 day. Approved and declined access requests are deleted 13 months after the
decision, pending ones 13 months after they were made. Product events are kept 13 months.

## Local mode

Align also runs on a person's own machine (Mode L). The database stays in `data/v2/align.sqlite` there and nothing is
sent to Liminal Works, Inc. The local server answers only to loopback host names, so another website can't reach it under
its own name. It prints sign-in codes instead of emailing them. It reaches the internet only for Google or GitHub
sign-in, if configured, and to read the client document of an AI app the person connects. <!-- proxy.ts; lib/v2/mail.ts -->

Local supervision (`align on`) uses bring-your-own-key (BYOK) model providers configured directly on the person's own
machine: OpenAI (`api.openai.com`), Anthropic (`api.anthropic.com`), or a user-configured OpenAI-compatible HTTPS or
verified loopback local endpoint (such as Ollama, vLLM, or LM Studio). Those requests leave the device directly over
direct TLS (or loopback HTTP for local models) after known secret formats are removed on this computer, approval
confirmation, and exact-byte receipt recording. A secret in a form the filter does not know is sent, so check the exact
text with `align sent --show <sha256>`. For a change the model chooses which files it reads. Files with one of the names
Align knows for credentials (such as `.env` or `credentials.json`) are left out; a file with another name is not, whatever
it holds. Neither the hosted nor local Align server makes any model requests. <!-- packages/align-agent/src/supervision/v3/redact.ts; packages/align-agent/src/supervision/v3/snapshot/git.ts -->

The step guard (`align guard`, off until the person turns it on) judges each step of a coding agent on the person's
machine. The person can add a second look (`align guard look on`, off by default and only after the command has said what
it sends): for a step the guard finds suspicious, the background service sends a question to the provider set up with
`align on`, over the same path and with the same receipts. It holds the person's last request, the step, the last 6 steps
of the session with the start of their output, the start of the files the step touches, the folder's path and lines of
warning in files of that folder. Known secret formats are removed on this computer first; of a file with a name Align
knows for credentials only the names of its settings are sent. These requests are not approved one by one: the person
agrees once to the provider, account, model, key and a daily limit (0.50 USD unless they name another), and a change of any of the
first four stops it. The guard is a safety net and does not contain an agent, which runs as the same user. <!-- packages/align-agent/src/supervision/step-guard/look-service.ts; packages/align-agent/src/supervision/step-guard/look.ts -->

Local Mission Control (the background service `align supervise up`, with `align top` and `align open`) also runs only
on the person's machine and makes no model call of its own (requests of `align on` and the step guard's second look, both
described above, leave through the same service). The part that acts on its own (checking watches, asking the person's
`gcloud` about cloud machines, showing notices, the Slack remote, the mission tools for agents) is off until the person
runs `align mission enable` and confirms it with their approval key; `align mission disable` stops it. The service
checks that signed answer itself, so writing to the switch file does not turn it on, and the command is refused in a
shell that carries a coding agent's marker. A program that runs as the person and hides that an agent started it can
still get past this with an approval key of its own, most easily while the person has set up none. The service shows a
notice for each new or replaced key, and on a Mac it accepts a key kept in a file only when it was started with
`ALIGN_ALLOW_SOFTWARE_KEY=1`. <!-- packages/align-agent/src/supervision/daemon.ts; packages/align-agent/src/supervision/mission-mode.ts; packages/align-agent/src/supervision/engine/confirm.ts; packages/align-agent/src/supervision/engine/lock-watch.ts --> Its state stays in the supervision home: a folder only the person can
open (mode 0700, files 0600) on macOS and Linux, and on Windows a folder inside the person's profile or local
application data folder whose access list is narrowed to the person, then read back for the folder and every file in
it, and refused if it names any account other than the person, SYSTEM or Administrators. <!-- packages/align-agent/src/supervision/paths.ts; packages/align-agent/src/supervision/platform/perms.ts -->
The command line and the coding apps' hooks reach the service through a socket file in that folder, or on Windows a
named pipe whose server must first prove it holds a secret kept in that folder, so only the same user can use it. <!-- packages/align-agent/src/supervision/platform/ipc.ts -->
The browser view exists only after the person runs `align open`. It listens on 127.0.0.1 alone, and a browser gets in
with a one-time code that lasts 60 seconds, is handed over in a launch file inside the supervision home rather than on
any command line, and is traded for a session token held only in the service's memory. Every request must pass strict
Host and Origin checks, and the page has a strict content security policy and cannot be framed. <!-- packages/align-agent/src/supervision/ui/server.ts; packages/align-agent/src/supervision/ui/web-popover.ts -->
Agents can only tighten what their sessions may do. Loosening a lock, approving a held send or granting a pass needs the
person's confirmation (Touch ID on a Mac, an approval key in the terminal on Linux, or for a held command or a pass
only, the optional Slack remote below), and the background service checks that signed answer itself; Windows has no such
confirmation yet, so loosening is refused there, and the Slack remote cannot be set up there either. <!-- packages/align-agent/src/supervision/ui/routes.ts; packages/align-agent/src/supervision/ui/confirm.ts; packages/align-agent/src/supervision/engine/confirm.ts -->
The Slack remote is off until the person runs `align remote slack setup`, which is confirmed with the approval key and
names the workspace, the channel and the Slack users allowed to answer. After that, a press by one of those users on a
card the service posted can grant a Mission Pass, or approve one held command when the card shows all of it. It can
loosen nothing else: a card for a message or a push leaves parts out, so it can be denied there and is approved on the
computer. The other buttons deny, pause, hold, or move a stopped mission to another coding app. Each card carries a
single-use code that lasts 5 minutes; the press is turned into a proof signed with a key that lives only in the running
service's memory, so it stops counting when the service restarts, and it is recorded as the person's decision made
from Slack. The Slack settings file in the supervision home holds the two Slack tokens, and any program that runs as
the person, an agent included, can read it: such a program can receive a press in place of the service and can edit a
card a listed user sees, so a press on one button can be taken as another of that card's answers. Align does not
detect an edited card. <!-- packages/align-agent/src/supervision/remote/decisions.ts; packages/align-agent/src/supervision/remote/tokens.ts; packages/align-agent/src/supervision/remote/config.ts; packages/align-agent/README.md -->
Outbound connectors are off until the person turns them on, run from the person's machine under the person's own
accounts (their GitHub CLI login, their Slack app), and carry scrubbed summaries only: a Slack card shows a masked
recipient and a subject with known secret formats and email addresses removed, never the body of a send. Nothing from Mission
Control is sent to Liminal Works, Inc. <!-- packages/align-agent/src/supervision/remote/slack.ts; packages/align-agent/src/supervision/remote/remote-text.ts; packages/align-agent/src/supervision/engine/gh-comment.ts -->

## How the code is made

- The code is in git. Dependencies are locked with `package-lock.json`, and the sign-in library (Better Auth and its
  passkey plugin) is pinned to an exact version. <!-- package.json -->
- Integration tests start real servers and cover sign-in, authorization, the hosted edge, connected apps and the
  retention job (`scripts/test-v2.mjs`, `scripts/test-oauth.mjs`, `scripts/test-agent-live.mjs`, `scripts/test-budgets.mjs`,
  and `scripts/test-v3-live-relay*.mjs`), and the hosted image has its own test (`scripts/test-image.sh`). GitHub Actions
  (`app-tests.yml`) runs them on every pull request and push to `main`, and a release is refused unless that run passed
  on its exact commit. <!-- .github/workflows/agent-release.yml require-green-main -->

## Reporting a vulnerability

Email [ops@theliminalspace.io](mailto:ops@theliminalspace.io). See `SECURITY.md` in the repository for what to include and what to expect.

## Not yet

These are not in place. Each is available to discuss for a specific customer.

- No SOC 2 report and no ISO 27001 certification.
- No independent penetration test.
- No SSO (SAML or OIDC) and no SCIM provisioning. Available on request.
- No per-workspace settings for session length or retention.
- No customer-managed keys, and no encryption of the database beyond Fly's volume encryption, except Google and
  GitHub access and refresh tokens, which are encrypted.
- Browser session tokens are stored as issued, not hashed, and so is a Google ID token.
- No off-site backups, no standby machine, and one region.
- No full site-wide `script-src`/`default-src` Content-Security-Policy yet (`proxy.ts` sets `Strict-Transport-Security: max-age=31536000` when hosted, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `X-Content-Type-Options: nosniff`).
- No automated secret scanning in CI yet (GitHub Actions `app-tests.yml` runs the full test suite on every PR and push to `main`).
- No bug bounty.
- No written incident-response runbook; the commitment to customers is in the [DPA](dpa.md): notice within 72 hours.

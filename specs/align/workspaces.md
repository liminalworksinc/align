---
name: Identity and workspaces
summary: How people sign in as themselves (Google, GitHub, an emailed one-time code, printed locally in Mode L, or a passkey), how long a sign-in lasts, and how workspaces, roles, invites, teams, the audit trail, paired devices, shared sessions, usage and spend, agent time against goal targets and the steering switch, activity, asks between teams, goal activity counts, account and workspace deletion, the data retention schedule, rate limits and the local and hosted edges work.
kind: area
---

# Identity and workspaces

Everyone who uses Align is a **person** with their own Better Auth account (`ba_user`). Nothing is reached with a
shared secret: there are no role passcodes, access codes or shared agent tokens. A person signs in with Google or
GitHub (each only when configured) or with a one-time code sent to their email address. When hosted, the code is
emailed; in **Mode L** (the default, loopback-only mode) it is printed to the server's terminal and written to a
private file, and the server creates one local owner account on first start. Once signed in, a person can add
**passkeys** and then sign in with one. A browser sign-in lasts 7 days from its last use and never more than 30 days;
sensitive actions need a **recent sign-in** (15 minutes), and **sign out everywhere** ends every sign-in at once.

Signed in, a person creates **workspaces** (`ws_…`) or joins one by an email-bound **invite**. In Mode L anyone
signed in may create one; a hosted server gates creation (by default a single-use **creation code**, which the
operator issues with `scripts/align-admin.mjs`, usually in answer to an **access request**), checks for bots with
Cloudflare Turnstile when configured, refuses disposable email domains where it costs something, and caps workspaces,
members and new shared sessions. Each member has one
workspace **role**: `owner`, `member` or `viewer`. Members are grouped into flat **teams** with a `lead` or `member`
team role. A person pairs a **device** (the `align` CLI on their machine) with a key-bound device-code flow, grants it
some of their workspaces, and the device then shares chosen coding-agent **sessions**, opens binding **spending periods**,
uploads **usage** and posts **activity** signals. Members read **spend** reports and the workspace's people, teams
and devices; owners also read the **audit** trail. Members record **asks** (what a team was asked to do) and read each
goal's agent **activity** counts.

Goals, goal visibility, approval sets, alignments and change requests are specified in `goals-and-proposals`.
Directives (including stop and resume) are in `directives`, the MCP endpoint and OAuth consent in `mcp`, the CLI in
`local-agent`, and the screens under `/app` in `interface`.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Person | A Better Auth user (`ba_user`, id `u_…`). Signs in with Google, GitHub or an email one-time code |
| Mode L | The default mode: `npm start` binds `127.0.0.1:3100`, and the server answers only loopback `Host` names |
| Hosted | `HOSTED=1`: one public origin (`ALIGN_PUBLIC_ORIGIN`) behind an HTTPS edge, with a route allowlist |
| Web route | An `/api/v2` route authenticated by the Better Auth session cookie (a browser) |
| Device route | An `/api/v2` route authenticated by a device access token `Bearer alnd_…` (the `align` CLI) |
| Workspace | `ws_…`: one organization's goals, people, teams, sessions and usage |
| Workspace role | `owner`, `member` or `viewer`; viewers can read but never change anything |
| Team | A named group of workspace members (stored as `pod`, id `pod_…`); team role `lead` or `member` |
| Invite | A single-use, 7-day link for one email address, optionally naming a team |
| Device | A paired machine (`dv_…`) with an Ed25519 key, workspace grants, a 1-hour access token and a rotating 30-day refresh token |
| Shared session | A coding-agent session a device chose to share, addressed by a 43-character `session_key` |
| spending period | A period of a shared session bound to one goal (or none); usage counts under its spending period's goal |
| Ask | `ask_…`: something a person recorded that a team was asked to do (by "Faculty", in a meeting or by hand), owned by the team asked; `open`, `accepted`, `done`, `declined` or `withdrawn` |
| Mention | A later time an ask came up again (date, what was said, where), at most 10 per ask |
| Goal activity | Counts of the sessions bound to a goal over the last 14 days, from bindings, usage times and work signals, never from what agents wrote |
| Creation code | `alc_…`, or an imported v1 invite code (20 lowercase hex characters): a single-use, expiring code that lets one hosted workspace be created, optionally bound to one email address; only its HMAC is stored |
| Access request | `ar_…`: someone's request, from the public `/app/request-access` form, for a creation code; pending, approved or declined by the operator |
| Operator | Whoever runs the hosted server; `scripts/align-admin.mjs` is their tool for codes, requests and workspaces |
| Audit row | `{at, actor, action, object_id}` written by each change a person makes (and by a few automatic events); `actor` is null only for system actions |
| Deleted workspace | A workspace its owner deleted: unreachable to everyone, restorable by its owners for 30 days, then purged |
| Former member | A person who left, was removed or deleted their account, shown in a workspace's rows as "Former member #n" (id `fm_<n>`, numbered per workspace) once pseudonymised |
| Retention job | `runRetention` in `lib/v2/retention-core.mts`: applies the data retention schedule, at every start, every 24 hours and from `align-admin retention run` (alias `scripts/retention.mjs`) |
| Passkey | A WebAuthn credential (Better Auth's `ba_passkey`) that signs one person in; its relying party is the public host when hosted and `localhost` in Mode L |
| Recent sign-in | A Better Auth session created within the last 15 minutes; a passkey sign-in makes one like any other sign-in |

**Person lifecycle.** Sign in (provider or email code) → create a workspace or accept an invite → pair a device →
share sessions → change role, leave or be removed (team memberships, device grants and OAuth grants for that
workspace end; goals, sessions and history stay attributed to the person for 30 days, then to "Former member #n") →
delete their account (every membership ends and their rows become "Former member #n" at once).

**Device lifecycle.** `POST /api/v2/device/authorize` → the person approves the user code at `/app/device` (with a
recent sign-in) → the device polls `POST /api/v2/device/token` and receives tokens once → it refreshes with a
signature → it is revoked by itself, by its owner, by refresh-token reuse, or loses a workspace when its owner leaves
that workspace → it gains a workspace when its owner accepts an invite to it and ticks the device on the accept page.

## Requirements

### Requirement: Sign-in providers

The server SHALL mount Better Auth at `/api/v2/auth/*`, offer Google sign-in only when `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET` are both set, GitHub sign-in only when `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are both
set, email one-time-code sign-in always in Mode L and, when hosted, whenever the email settings are set, and passkey
sign-in in both modes for passkeys people have added.

#### Scenario: Only configured providers

- **WHEN** a Mode L server starts with GitHub's client id and secret set and no Google settings
- **THEN** the sign-in page offers GitHub, email code and passkeys, a Google sign-in request is refused by Better Auth, and no other sign-in method exists

#### Scenario: Hosted without email settings

- **WHEN** a hosted server has Google configured and none of the email settings
- **THEN** sign-in is Google only, and a request to send an email code is refused with 404 (the email-code routes are not mounted) without sending anything

### Requirement: Email one-time codes

The server SHALL implement email sign-in with Better Auth `emailOtp` (type `sign-in`) using 6-digit codes that are
stored hashed, are valid for 5 minutes and allow 3 attempts, and SHALL sign a person in only by a POST that presents
the code.

#### Scenario: Requesting and using a code

- **WHEN** a client POSTs `{email, type:"sign-in"}` to `/api/v2/auth/email-otp/send-verification-otp` and then, within 5 minutes, POSTs `{email, otp}` with that code to `/api/v2/auth/sign-in/email-otp`
- **THEN** the second request sets the Better Auth session cookie, the code is spent, and the database holds only a hash of the code, never the code itself

#### Scenario: Wrong, expired or exhausted code

- **WHEN** a wrong code is presented, or the code is older than 5 minutes, or a fourth attempt is made after 3 wrong ones
- **THEN** Better Auth refuses with 400 `INVALID_OTP`, 400 `OTP_EXPIRED`, or 403 `TOO_MANY_ATTEMPTS` (the code is deleted after the third wrong attempt) and nobody is signed in

#### Scenario: Link in the message only fills the form

- **WHEN** a browser opens `/app/sign-in?email=<email>&code=<code>`
- **THEN** the page shows the email and code filled in and a button to sign in; no session is created until the person submits the form, because no GET signs anyone in

### Requirement: Email code send limits

The server SHALL send at most 3 sign-in codes per email address per 10 minutes and, when hosted, at most 10 per client
per hour and at most 5 per email address per hour, counted in the database (keyed by an HMAC of the address, never the
address) so that a restart does not reset it, refusing further sends with 429 `rate_limited` and sending nothing. In
Mode L, where everyone on a small team signs in from the one machine (the server's only client), the limit SHALL be
the per-address one, with only a machine-wide ceiling of `ALIGN_LOCAL_CODES_PER_HOUR` sends an hour (default 60)
against a runaway script, so one person's sign-ins never use up another's. Sends for the local owner's address
(`ALIGN_LOCAL_OWNER_EMAIL`, default `owner@align.localhost`), including the server's own send at startup and
`npm run sign-in-link`, SHALL be outside that ceiling (neither refused by it nor counted toward it), so the local owner
can always get back in; the per-address limit still applies to them. A refusal's message SHALL say how long to
wait, from the real retry time (the moment the last full limit has room again, in whole minutes, at least 1): "Too
many codes were sent. Try again in <n> minutes." ("1 minute" for one), with a `Retry-After` header in seconds. When
the machine-wide ceiling is what keeps a send waiting longest, the message SHALL say that the whole machine is out of
codes and what lifts it: "Align on this computer has sent <max> sign-in codes in the last hour, its limit for everyone
who signs in here. Try again in <n> minutes, or restart Align to clear it (ALIGN_LOCAL_CODES_PER_HOUR sets the
limit)." (Mode L's counters live in memory, so a restart clears them.)

#### Scenario: Too many codes for one address

- **WHEN** a fourth code is requested for the same email address within 10 minutes, from any clients
- **THEN** the server responds 429, sends and prints nothing, and the earlier codes stay as they were

#### Scenario: Too many codes from one client

- **WHEN** one hosted client (the address in the trusted proxy header, IPv6 keyed by its /64) requests an 11th code within an hour, for any addresses
- **THEN** the server responds 429 and sends nothing

#### Scenario: A small team on one machine

- **WHEN** in Mode L, within an hour, ten people each get a code and three of them get a second one, and then an eleventh person asks for one
- **THEN** every send is printed, including the fourteenth; only the fourth code for one address within 10 minutes, or a send past the machine-wide ceiling, is refused

#### Scenario: The machine's ceiling

- **WHEN** in Mode L with `ALIGN_LOCAL_CODES_PER_HOUR=16`, 16 codes were sent within an hour for different addresses and someone else asks for one
- **THEN** the response is 429 `rate_limited` with "Align on this computer has sent 16 sign-in codes in the last hour, its limit for everyone who signs in here. Try again in <n> minutes, or restart Align to clear it (ALIGN_LOCAL_CODES_PER_HOUR sets the limit).", never the per-address words

#### Scenario: The local owner at the ceiling

- **WHEN** the machine-wide ceiling is reached and the local owner runs `npm run sign-in-link`
- **THEN** the script exits 0 and the server prints a fresh code for the owner, and the next send for anyone else is still refused

#### Scenario: How long to wait

- **WHEN** a fourth code for one address is requested 2 minutes after the first
- **THEN** the response is 429 `rate_limited` with "Too many codes were sent. Try again in 8 minutes." and `Retry-After` of about 480 seconds, and the sign-in page shows that message

#### Scenario: Hourly limit across a restart

- **WHEN** a hosted server sent 3 codes to one address, restarts within the hour, and is then asked for 3 more for that address
- **THEN** the first two are sent and the third is refused with 429, and the stored counter keys hold no email address

### Requirement: Sign-in refusals are not logged as errors

The server SHALL NOT log a refusal Better Auth answers with a 4xx status (a send limit, a wrong, expired or used-up
code, a refused account) as an error, in Mode L or hosted: such a refusal is an answer the person reads, not a server
failure. A 5xx, or an error that is not an API error, SHALL still be logged.

#### Scenario: A send limit in Mode L

- **WHEN** a fourth code is requested for one address within 10 minutes in Mode L, and a send passes the machine-wide ceiling
- **THEN** both are refused with 429, and the server's output has no `ERROR [Better Auth]` line for either

### Requirement: Email code delivery when hosted

The server SHALL, when hosted, deliver each sign-in code through `lib/v2/mail.ts` (called by Better Auth's
`sendVerificationOTP`) as one HTTPS POST of JSON `{from, to, subject, text}` to `ALIGN_EMAIL_API_URL` with
`Authorization: Bearer <ALIGN_EMAIL_API_KEY>` and `from` equal to `ALIGN_EMAIL_FROM`, never print or log the code, and
answer the send request the same way whether or not an account exists for the address.

#### Scenario: Code email

- **WHEN** a hosted client requests a code for an address
- **THEN** the email API receives `to` equal to that address, the subject `Your Align sign-in code`, and a text holding the 6-digit code, the link `<ALIGN_PUBLIC_ORIGIN>/app/sign-in?email=<email>&code=<code>` and the 5-minute expiry

#### Scenario: Unknown address

- **WHEN** a hosted client requests a code for an address with no account and no pending invite
- **THEN** the response is the same success response as for an address with an account, so the send request never reveals whether an account exists

#### Scenario: Email API failure

- **WHEN** the email API answers a non-2xx status, or does not answer within 10 seconds
- **THEN** the send request fails with a server error, the code it made cannot be used, and the server log names only the HTTP status or error name, never the address, code or key

### Requirement: Email code delivery in Mode L

The server SHALL, in Mode L, email nothing and instead print each sign-in link to its standard output as
`Align sign-in for <email>: <url>` and write the same line to `<data>/v2/sign-in.txt` with mode 0600, for any email
address.

#### Scenario: Printed link

- **WHEN** a Mode L client requests a code for `ana@example.com`
- **THEN** stdout shows `Align sign-in for ana@example.com: http://<this request's host>/app/sign-in?email=ana%40example.com&code=<6 digits>`, and `sign-in.txt` (replaced on every send, mode 0600 in the 0700 `v2` directory) holds that line

#### Scenario: Loopback is not a credential

- **WHEN** a browser on the same machine calls any web route without a Better Auth session cookie
- **THEN** the server responds 401 `unauthorized`; being on loopback never signs anyone in, and only someone who can read the server's terminal or `sign-in.txt` can use a printed code

### Requirement: Accounts created by email code

The server SHALL, on a valid email code, sign in the account whose verified email equals the code's address
(compared case-insensitively), and create a new account only when none exists and the address has a pending invite,
or the server is in Mode L, or the address has a usable creation code bound to it (an approved access request), or the
server is hosted with no account yet and the address equals `ALIGN_FIRST_OWNER_EMAIL` (the hosted server's first
person); a new account's email is marked verified.

#### Scenario: New person with an invite

- **WHEN** a hosted client signs in with a valid code for an address that has no account but a pending invite
- **THEN** an account is created with that verified email and signed in, and the person can then accept the invite

#### Scenario: New person without an invite

- **WHEN** a hosted client presents a valid code for an address with no account and no pending invite
- **THEN** the sign-in fails with 403 and the message `This email can't sign in here yet. Ask a workspace owner to invite you.`, no account is created and nobody is signed in

#### Scenario: Approved access request

- **WHEN** a hosted client presents a valid code for an address with no account and no invite, but with an unused, unrevoked, unexpired creation code bound to it
- **THEN** the account is created with that verified email and signed in, so the person can create their workspace

#### Scenario: First person on a hosted server

- **WHEN** a hosted server with no accounts and `ALIGN_FIRST_OWNER_EMAIL=ops@example.com` receives a valid code for `ops@example.com`
- **THEN** the account is created and signed in, and the same address gets no such exception once any account exists

#### Scenario: Unverified match

- **WHEN** the only account holding the code's address has an unverified email
- **THEN** the server refuses with 403 `email_unverified` and does not sign in or change that account

### Requirement: Mode L local owner account

The server SHALL, on its first start in Mode L when no Better Auth user exists, create one account named
`Local owner` with the email `ALIGN_LOCAL_OWNER_EMAIL` (default `owner@align.localhost`) and send it a sign-in code,
printed as for any Mode L code.

#### Scenario: First start

- **WHEN** a Mode L server starts on an empty data directory
- **THEN** `ba_user` holds exactly one account, `Local owner` <`owner@align.localhost`>, belonging to no workspace, and stdout shows `Align sign-in for owner@align.localhost: http://127.0.0.1:<PORT or 3100>/app/sign-in?…`

#### Scenario: Later starts

- **WHEN** the server starts and at least one Better Auth user exists
- **THEN** no account is created and no code is sent

### Requirement: Sign-in link script

The command `npm run sign-in-link [email]` SHALL ask the running Mode L server at `http://127.0.0.1:<PORT or 3100>`
to send a fresh sign-in code for the given email (default `ALIGN_LOCAL_OWNER_EMAIL` or `owner@align.localhost`)
through the ordinary send request, so the server prints the link.

#### Scenario: Fresh link

- **WHEN** the owner's first code expired and they run `npm run sign-in-link`
- **THEN** the server prints a new `Align sign-in for owner@align.localhost: …` line and rewrites `sign-in.txt`, and the script exits 0 telling them where the link was printed

#### Scenario: Server not running

- **WHEN** no server answers at that address, or it answers 429
- **THEN** the script exits 1 with a message saying the server is not running at that address (and that another port is named with `PORT=<port> npm run sign-in-link`) or, for 429, the server's own message saying how long to wait, and prints no code itself

### Requirement: Explicit account linking

The server SHALL keep implicit account linking off and let a signed-in person link Google or GitHub to their own
account only by an explicit request from `/app/account`.

#### Scenario: Same email, no link

- **WHEN** a person who signed up with an email code later signs in with GitHub whose email is the same address, without linking first
- **THEN** Better Auth does not attach the GitHub account to the existing account, and the person is not signed in to it through GitHub

#### Scenario: Linking from the account page

- **WHEN** a signed-in person chooses Link GitHub on `/app/account` and completes GitHub's consent
- **THEN** that GitHub account is linked to their account and can sign them in afterwards; a GitHub account already linked to another Align account is refused and stays where it was

### Requirement: Provider tokens encrypted at rest

The server SHALL store the access and refresh tokens a sign-in provider (Google, GitHub) issues at sign-in or linking
only encrypted (Better Auth's `account.encryptOAuthTokens`: XChaCha20-Poly1305 under `BETTER_AUTH_SECRET`), never as
issued; an ID token and browser session tokens are stored as issued. Align does not use provider tokens after sign-in,
and SHALL keep Better Auth's routes that would return, refresh or describe them or unlink a provider
(`/api/v2/auth/get-access-token`, `/refresh-token`, `/account-info`, `/unlink-account`) closed ("Only the Better Auth
routes Align uses").

#### Scenario: Provider sign-in

- **WHEN** a person signs in through a provider, or links one, and the provider issues an access token and a refresh token
- **THEN** `ba_account` holds neither as issued (the database file does not contain them), the sign-in or link works as before, and Better Auth's decrypt helper with the server's key opens them

#### Scenario: No route returns them

- **WHEN** a signed-in person calls `/api/v2/auth/get-access-token`, `/refresh-token`, `/account-info` or `/unlink-account`
- **THEN** each answers 404 and nothing changes: no provider token leaves the server, and the provider stays linked

### Requirement: Only the Better Auth routes Align uses

The server SHALL serve, under `/api/v2/auth`, only the Better Auth routes listed in `OPEN_AUTH_PATHS` (`lib/v2/auth.ts`):
provider sign-in, its callback and its error page, linking a provider, the list of linked accounts, the session, signing
out, sending and using an email code, the four passkey ceremonies, and the test identity provider's two (which Better
Auth refuses unless that provider is on). Every other route SHALL answer 404 to everyone, hosted or in Mode L, including
one that a later Better Auth version or plugin adds. `scripts/test-access.mjs` SHALL compare the installed routes with
the open and the closed list and fail when one is in neither.

#### Scenario: Changing a profile around Align

- **WHEN** a signed-in person POSTs `/api/v2/auth/update-user {name}`
- **THEN** the server responds 404 and the name stays as it was; `PATCH /api/v2/me` is the way to change it

### Requirement: Display names have one shape

A person's display name SHALL be stored as one line of at most 80 characters with control and invisible characters
cleaned, whatever way it came. `PATCH /api/v2/me` SHALL refuse a name that is not; a name from a sign-in provider SHALL
be cleaned and cut to it, and an empty one replaced by the part of the email address before the `@`. At startup the
server SHALL put names stored earlier in that shape, and it SHALL clean the owner's name in a directive written earlier
when it sends that directive.

#### Scenario: A long name with line breaks from a provider

- **WHEN** a person signs up through a provider whose account name has line breaks and 300 characters
- **THEN** their Align name is the first 80 characters on one line

### Requirement: Test identity provider

The server SHALL offer Better Auth email-and-password sign-up and sign-in only when `ALIGN_TEST_IDP=1` and the server
is not hosted, for tests, and with it, when `ALIGN_TEST_OAUTH_URL` names a loopback OAuth 2.0 stub, an `align-test`
sign-in provider that signs in and links through the same Better Auth routes as Google and GitHub; a hosted server
refuses to start with `ALIGN_TEST_OAUTH_URL` set.

#### Scenario: Off by default

- **WHEN** `ALIGN_TEST_IDP` is unset and a client POSTs to `/api/v2/auth/sign-up/email`
- **THEN** Better Auth refuses the request and no account is created

#### Scenario: Never hosted

- **WHEN** a hosted server's environment sets `ALIGN_TEST_IDP` to any value
- **THEN** the server refuses to start and names `ALIGN_TEST_IDP is not allowed when hosted`

### Requirement: Recent sign-in for sensitive actions

The server SHALL require a sign-in no older than 15 minutes, and otherwise refuse with 403 `reauth_required` and change
nothing, for: approving a device on `POST /api/v2/device/approve`; approving an MCP app at `/oauth/authorize`; an
owner changing a member's role (making someone an owner included) on `POST /api/v2/workspaces/{ws}/members/{user}`;
giving paired devices a workspace when accepting an invite (`device_ids` on `POST /api/v2/invites/{token}/accept`);
an owner removing another member; an owner creating an invite with role `owner`; an owner deleting a workspace or
restoring a deleted one; a person deleting their account (`DELETE /api/v2/me`); adding a passkey (`/api/v2/auth/passkey/generate-register-options` and `/verify-registration`); deleting a passkey;
linking a Google or GitHub account (`/api/v2/auth/link-social`); and signing out everywhere. Better Auth's own
fresh-session age SHALL be the same 15 minutes.

#### Scenario: Old session approving a device

- **WHEN** a person whose Better Auth session was created 20 minutes ago POSTs `/api/v2/device/approve`
- **THEN** the server responds 403 `reauth_required` and approves nothing, and `/app/device` asks them to sign in again and then shows the same code

#### Scenario: Fresh session

- **WHEN** the same person signs in again and approves within 15 minutes
- **THEN** the approval succeeds; looking up a code and denying it need no recent sign-in

#### Scenario: Old session on an owner action

- **WHEN** a workspace owner whose session was created 20 minutes ago changes a role, makes someone an owner, removes a member, invites someone as an owner, deletes the workspace or restores a deleted one
- **THEN** the server responds 403 `{error:"reauth_required", message:"Sign in again to <action>. This needs a sign-in from the last 15 minutes."}` and nothing changes; a member or viewer attempting the same still gets `owner_only` or `read_only`, and leaving a workspace, inviting a member or viewer, renaming a workspace, creating one (with or without a creation code) and revoking one's own device or app need no recent sign-in

#### Scenario: Old session on account actions

- **WHEN** a person whose session was created 20 minutes ago asks to add a passkey, delete a passkey, link a provider, sign out everywhere or delete their account
- **THEN** the server responds 403 `reauth_required` (in Better Auth's `{code, message}` shape on `/api/v2/auth/*`, in `{error, message}` elsewhere) and nothing is added, deleted, linked or ended

### Requirement: Session lifetime and absolute cap

The server SHALL keep a browser session for 7 days, extended to 7 days from now at most once a day when it is used,
and SHALL never let a session outlive `ALIGN_SESSION_MAX_DAYS` days (a whole number from 1 to 365, default 30) after
the sign-in that created it: a session older than that is refused by every session read (Better Auth's
`/api/v2/auth/get-session`, the `/api/v2` web routes and the `/app` pages) and its row is deleted, and its expiry is
never set past that limit.

#### Scenario: Older than the cap

- **WHEN** a browser presents a session created 31 days ago that was used yesterday
- **THEN** `GET /api/v2/auth/get-session` answers `null`, `/api/v2/me` 401 `unauthorized`, an `/app` page sends the person to sign-in, and the session's row is gone

#### Scenario: Extended up to the cap

- **WHEN** a session created 29 days ago, with 5 days left, is used
- **THEN** it still works and its expiry moves to exactly 30 days after its creation, not 7 days from now; a new session expires 7 days after it was made, or at the cap if `ALIGN_SESSION_MAX_DAYS` is shorter

#### Scenario: Never presented again

- **WHEN** sessions older than the cap are never presented again
- **THEN** the retention job deletes them on its next run (at most 24 hours later), with the expired ones

### Requirement: Passkeys

The server SHALL let a signed-in person add passkeys through Better Auth's passkey plugin
(`@better-auth/passkey`, the same version as `better-auth`) at `/api/v2/auth/passkey/*`, with the relying party
`Align`, id the `ALIGN_PUBLIC_ORIGIN` host and origin `ALIGN_PUBLIC_ORIGIN` when hosted, and id `localhost` and origin
`http://localhost:<port>` in Mode L; SHALL require discoverable credentials so a passkey signs in with no email typed;
SHALL list the person's passkeys on `GET /api/v2/account/passkeys`, rename one on `PATCH /api/v2/account/passkeys/{id}
{name}` and delete one on `DELETE /api/v2/account/passkeys/{id}`; and SHALL keep Better Auth's own passkey list,
update and delete routes off.

#### Scenario: Adding a passkey

- **WHEN** a person with a recent sign-in gets `/api/v2/auth/passkey/generate-register-options` and posts the authenticator's answer to `/api/v2/auth/passkey/verify-registration`
- **THEN** the passkey is stored for them in `ba_passkey`, the audit (no workspace) records `passkey.added` with them as actor and the passkey's id, and the authenticator labels it with their email; a name over 100 characters is 400

#### Scenario: Listing, renaming and deleting

- **WHEN** a person calls `GET /api/v2/account/passkeys`, then `PATCH .../passkeys/{id} {name}` and `DELETE .../passkeys/{id}`
- **THEN** the list is `{passkeys:[{id, name, created_at, last_used_at}], prompt}` (their own only, oldest first, `last_used_at` null until the passkey first signs them in), the rename answers `{id, name}` (1 to 100 characters), and the delete answers 204 and records `passkey.deleted`; another person's passkey, an unknown id or a malformed one is 404 `not_found`

#### Scenario: Signing in with a passkey

- **WHEN** someone posts a valid assertion from a registered passkey to `/api/v2/auth/passkey/verify-authentication` (after `generate-authenticate-options`, which needs no session)
- **THEN** the server creates a new session for the passkey's person, which is a recent sign-in, and records the passkey's last use; an unknown credential is 401 `PASSKEY_NOT_FOUND`; when hosted, Better Auth allows 20 option requests and 10 verifications per client per minute

#### Scenario: Mode L at 127.0.0.1

- **WHEN** a Mode L server is opened at `http://127.0.0.1:<port>`
- **THEN** passkeys cannot be added or used there (WebAuthn needs a domain name, and the relying party is `localhost`); they work at `http://localhost:<port>`

### Requirement: Add-a-passkey prompt state

The server SHALL report, as `prompt` on `GET /api/v2/account/passkeys` and to the `/app` pages, that a person should be
offered a passkey when they have none, have not dismissed the offer and are past their first run: they have shared a
session, or were in a workspace before this sign-in. It SHALL remember a dismissal per person on
`DELETE /api/v2/account/passkey-prompt` (204).

#### Scenario: First run

- **WHEN** a person signs in for the first time and creates a workspace; then shares a session; and another person signs in a second time (`scripts/test-v2.mjs` "passkey prompt: ...")
- **THEN** `prompt` is false, then true, and true for the other person

#### Scenario: Dismissed

- **WHEN** a person with no passkey dismisses the prompt
- **THEN** `prompt` is false for them from then on, on every browser; adding a passkey also ends the prompt

### Requirement: Sign out everywhere

The server SHALL, on `POST /api/v2/account/sign-out-everywhere {devices?, apps?}` from a person with a recent sign-in,
delete every Better Auth session of that person (the calling one included) and clear the caller's session cookie;
with `devices: true` also revoke every paired device of theirs (reason `signed_out_everywhere`) and deny every pairing
they approved that its device has not collected yet; with `apps: true` also delete every OAuth grant of theirs in every
workspace and end every authorization code of theirs not exchanged yet; all in one transaction, answering
`{sessions, devices, apps}` with how many sessions, devices and grants ended. Better Auth's own `/revoke-session`,
`/revoke-sessions` and `/revoke-other-sessions` SHALL be closed. A removal from a workspace SHALL likewise take that
workspace out of the person's approved, uncollected pairings and end their authorization codes for it, so that neither
gives access again if they rejoin.

#### Scenario: Everything

- **WHEN** a person signed in on three browsers, with a paired device and a connected AI app, signs out everywhere with `{devices:true, apps:true}`
- **THEN** the response is 200 with `devices:1` and `apps` counting the live grants ended, each browser's next request is 401, the device's token is 401, the app's access token is 401 and its refresh `invalid_grant`, and the audit records `account.signed_out_everywhere` (no workspace) plus `device.revoked` and, in each workspace, `oauth.app_revoked`, each with the person as actor

#### Scenario: A pairing and an app connection under way

- **WHEN** a person approves a device pairing and an AI app, then signs out everywhere with `{devices:true, apps:true}` before the device polls and the app exchanges its code
- **THEN** the device's next poll is `access_denied` and the app's exchange is `invalid_grant`; no device and no grant is made

#### Scenario: Sessions only

- **WHEN** a person signs out everywhere with `{}`
- **THEN** only their web sessions end; their devices and apps keep working; an option that is not a boolean is 400

### Requirement: Web and device credentials

The server SHALL accept only the Better Auth session cookie `align_v2.session_token` (`__Secure-align_v2.session_token`
when hosted) on web routes and only `Bearer alnd_…` device access tokens on device routes, with the pairing routes
`device/authorize`, `device/token` and `device/refresh` taking no token but still refusing browsers.

#### Scenario: Wrong credential kind

- **WHEN** a web route (including `/api/v2/auth/*`) receives an `Authorization` header, or a device route receives an `Origin` or `Cookie` header
- **THEN** the server responds 403 `bearer_not_allowed`, `browser_not_allowed` or `cookies_not_allowed` respectively

#### Scenario: Missing credential or cross-site write

- **WHEN** a device route gets no valid `alnd_` token (missing, unknown, expired or revoked), a web route has no Better Auth session, or a cookie-authenticated write carries an `Origin` other than this server (hosted: not exactly `https://<Host>`, or no `Origin` at all) or a `Sec-Fetch-Site` other than `same-origin` or `none`
- **THEN** the server responds 401 `invalid_token`, 401 `unauthorized`, or 403 `cross_site` (checked before the session is read) respectively

### Requirement: v2 request bodies and error envelope

The server SHALL answer every `/api/v2` error (outside Better Auth's own routes) as `{error:<code>, message}`, accept
only JSON object bodies up to each route's size cap, and reject reserved keys anywhere in a body.

#### Scenario: Body refusals

- **WHEN** a non-empty body is not `application/json`, exceeds the route's cap (declared or streamed), is not a JSON object, or contains a `__proto__`, `constructor` or `prototype` key at any depth
- **THEN** the server responds 415 `unsupported_media_type`, 413 `too_large`, 400 `bad_request`, or 400 `bad_request` respectively, and changes nothing

#### Scenario: Unexpected failure

- **WHEN** a route throws an unexpected error
- **THEN** the response is 500 `{error:"server_error", message:"Server error"}`, and when hosted the log holds one line with the request id, method, route shape, the error's name and code, the built file and line it came from and the build's commit, never its message or anything a person sent (test `scripts/test-health.mjs`)

### Requirement: Local edge in Mode L

The server SHALL, in Mode L, bind `127.0.0.1` on `npm start`, answer only requests whose `Host` is a loopback name
(`localhost`, `127.0.0.1` or `[::1]`, any port), let Better Auth trust only this server's own loopback origins (those three
names on its own `PORT`, default 3100), refuse
cross-origin cookie writes including those from another localhost port, and refuse any browser `Origin` on `/api/mcp`.

#### Scenario: DNS-rebound host

- **WHEN** a Mode L request arrives with `Host: evil.example`
- **THEN** the server responds 421 `Misdirected request: this server answers to localhost only`

#### Scenario: Another local port

- **WHEN** a cookie-authenticated write arrives with `Origin: http://localhost:5555` while `Host` is `localhost:3100`
- **THEN** the server responds 403 `cross_site`, and Better Auth rejects the same origin on its own routes

#### Scenario: Browser calling the MCP endpoint

- **WHEN** a request to `/api/mcp` carries any `Origin` header, in either mode
- **THEN** the server responds 403 without reading its token

### Requirement: Starting Align from a local install

`npm run quickstart` (`scripts/quickstart.mjs`, which `align start` runs) SHALL install the web app's packages when they
are missing or their installation was cut short, build the web app when there is no finished build of the code in the folder, start the production server on
`127.0.0.1:3100` (or `--port`), and print the one-time sign-in link, which it also opens in the browser when it runs in a
terminal. Before a build it SHALL say "Building the web app. This takes about a minute, or a few on a busy computer, once after
each install or update."; a build that fails SHALL show its output and start nothing. When Align already answers on that port it SHALL
print the link and start nothing, and say so when Align was updated after the running one was started. Ctrl+C SHALL stop
it, also while a page is open: the server waits for open pages, so 2 seconds after it was asked to stop it is ended.
`--dev` runs the development server instead, for contributors.

#### Scenario: Starting again

- **WHEN** a person starts Align again and its code did not change (`scripts/test-quickstart.mjs` "later starts do not build ...")
- **THEN** nothing is built, and a browser tab left open from before works again without reloading itself

#### Scenario: Ctrl+C with a page open

- **WHEN** a person presses Ctrl+C where Align runs while a page of it is open in a browser (`scripts/test-quickstart.mjs` "Ctrl+C ends Align, also while a page is open, ..."; `align start`: test `first-steps` "after Ctrl+C it ends once the web app has stopped, ...")
- **THEN** within seconds the server has stopped, the command ends without an error, and the next start works

#### Scenario: An update

- **WHEN** the installer moves the folder to another commit, whether or not the web app's own code changed, and the person starts Align; in another case Align still runs from before the update (`scripts/test-quickstart.mjs` "an update that changed none of the web app's code still starts: ...", "while Align is running, a second start ..."; `scripts/test-install.sh` "an update says to stop a running Align ...")
- **THEN** it builds once and starts; in the other case the installer and the second start both say to stop the running one with Ctrl+C, so that the new version starts

### Requirement: Served paths in both modes

The server SHALL serve the public landing and interactive Northstar preview at `/` (200, zero cookies), serve every path
under `/app`, and answer every path under `/api/v2`, in both modes and without any feature flag. The relay for teammate requests
pages (`/app/h/<token>`, `/app/approval-key`, `/app/relay`) and `/api/v2/v3/*` routes require `ALIGN_V3_RELAY=1` (on by
default in Mode L, strictly opt-in when hosted) and schema 38+ (schema 39 for multi-harness support, multi-algorithm
approval keys, and `/app/h/<token>` handoff invites; schema 40 for the owners' setting on inviting outsiders;
schema 43 for agent questions to goal owners, proposed in `directives`).

#### Scenario: Root

- **WHEN** a browser requests `/` on a Mode L or hosted server
- **THEN** the server responds 200 with zero cookies and renders the public landing and interactive Northstar preview with links to `/app/sign-in`, `/privacy`, and `/trust`

#### Scenario: Retired paths

- **WHEN** a Mode L client requests `/setup`, `/new`, `/w/<id>`, `/api/session` or `/api/proposals`
- **THEN** the server responds 404

### Requirement: Hosted edge and route allowlist

The server SHALL, when `HOSTED=1`, answer at the request edge 503 when misconfigured, 421 for a `Host` not in `ALIGN_HOSTS`, 403 without `X-Forwarded-Proto: https` or
without the trusted proxy header that carries the client's address (`ALIGN_TRUSTED_IP_HEADER`, default `Fly-Client-IP`), and 404 `{"error":"Not found"}` for every path outside `/`, `/app*` (including `/app/h/<token>` when `ALIGN_V3_RELAY=1`), `/api/v2/*`, `/api/mcp`,
`/oauth/*`, `/.well-known/*`, `/api/oauth/*`, exactly `/privacy` and `/trust` (the public trust pages), and the
static assets.

#### Scenario: Paths outside the allowlist

- **WHEN** a hosted server receives `GET /api/state`, `POST /api/sessions/events`, `GET /setup`, `GET /trust/security`, `GET /privacy/x` or `GET /SECURITY.md`
- **THEN** it responds 404 `{"error":"Not found"}`

#### Scenario: Public trust pages when hosted

- **WHEN** a hosted server receives `GET /privacy` or `GET /trust` through the edge checks
- **THEN** it serves the page (200) without sign-in

#### Scenario: Edge checks

- **WHEN** a hosted request has `Host: other.example`, or lacks `X-Forwarded-Proto: https`, or lacks the trusted proxy header
- **THEN** the server responds 421 `Misdirected request: this server answers to its own host name only`, 403 `{"error":"Use https"}`, or 403 `{"error":"Use the public address"}` respectively

#### Scenario: Health check

- **WHEN** the platform's health check (`fly.toml`: every 30 s, with the allowlisted `Host`, `X-Forwarded-Proto: https` and a fixed `Fly-Client-IP`) calls `GET /api/v2/health`, without sign-in, 150 times in a row
- **THEN** every call answers 200 `{"ok":true}`, with `schemaVersion` and the build's `commit` (or `UNKNOWN`), once the server is up, its database answers and the database can be written; when a write fails it answers 503 `database_not_writable` until one works again, and however many callers there are it writes at most once a minute while writes work; with `?for=routing`, which decides whether Fly sends requests here, it leaves the write test out, so a full disk does not take readable pages down (test `scripts/test-health.mjs`); no sign-in rate limit counts it (`/api/v2/auth/get-session`, the earlier path, is counted by Better Auth, whose counter resets only after 60 s with no request, so the check was refused every 101st call, every 50 minutes); a misconfigured server answers 503 there as on every path

#### Scenario: No closing date

- **WHEN** a hosted server starts with a past `ALIGN_DELETE_BY` left in its environment
- **THEN** it ignores the setting and serves normally: a hosted server never shuts itself down, and how long data is kept follows the retention schedule

### Requirement: Hosted startup checks

The server SHALL refuse to start when hosted, naming each problem, unless `ALIGN_HOSTS` lists the public host names
(no loopback names), `ALIGN_SECRET` and `BETTER_AUTH_SECRET` each have 32+ characters, `ALIGN_DATA_DIR` is an absolute
path outside the app directory, `ALIGN_PUBLIC_ORIGIN` is a bare `https://host`
origin whose host is in `ALIGN_HOSTS`, sign-in is possible (all three of `ALIGN_EMAIL_API_URL` (https),
`ALIGN_EMAIL_API_KEY` and `ALIGN_EMAIL_FROM` are set, or Google's or GitHub's client id and secret are),
`ALIGN_SESSION_MAX_DAYS`, when set, is a whole number from 1 to 365, `ALIGN_CREATION` is unset or one of `codes`,
`open` and `closed`, each cap that is set (`ALIGN_MAX_WORKSPACES`, `ALIGN_MAX_OWNED_WORKSPACES`, `ALIGN_MAX_MEMBERS`,
`ALIGN_MAX_SESSIONS_PER_DEVICE_DAY`) is a positive whole number, `ALIGN_TURNSTILE_SITE_KEY` and
`ALIGN_TURNSTILE_SECRET_KEY` are set together or not at all, and `ALIGN_TURNSTILE_VERIFY_URL`, when set, is an https
URL, and `ALIGN_REQUIRE_DATA` is unset, `0` or `1`; and SHALL log one warning when it starts hosted without the Turnstile keys.

#### Scenario: No way to sign in

- **WHEN** a hosted server starts with none of the email settings and neither provider's id and secret
- **THEN** it refuses to start and names that it needs the email settings or a Google or GitHub client

#### Scenario: Partial or unsafe settings

- **WHEN** a hosted server starts with only some of the three email settings, an `http:` `ALIGN_EMAIL_API_URL`, a Google or GitHub client id without its secret (or the reverse), an `ALIGN_SESSION_MAX_DAYS` that is not a whole number from 1 to 365, `ALIGN_TEST_IDP`, `ALIGN_TEST_NOW`, `ALIGN_TEST_OAUTH_URL` or `ALIGN_LOCAL_OWNER_EMAIL` set, or `ALIGN_PUBLIC=1`
- **THEN** it refuses to start and names each problem; any mode refuses `ALIGN_PUBLIC=1`

#### Scenario: Creation and bot-check settings

- **WHEN** a hosted server starts with `ALIGN_CREATION=invite-only`, `ALIGN_MAX_MEMBERS=0`, only `ALIGN_TURNSTILE_SITE_KEY`, or an `http:` `ALIGN_TURNSTILE_VERIFY_URL`
- **THEN** it refuses to start and names each problem

#### Scenario: No Turnstile keys

- **WHEN** a hosted server starts with every required setting and neither Turnstile key
- **THEN** it starts and logs exactly one warning that sign-in, access requests and workspace creation have no bot check

#### Scenario: Email only

- **WHEN** a hosted server starts with all three email settings and no Google or GitHub settings, and every other check passes
- **THEN** it starts, and sign-in is by email code only

### Requirement: Server data and single server

The server SHALL keep its database (people, sessions, workspaces and everything in them) in one SQLite file (WAL) at
`<ALIGN_DATA_DIR or ./data>/v2/align.sqlite` in a 0700 directory with the file at 0600, generate Better Auth's secret into `.auth-secret` (0600) in that directory in Mode L
when `BETTER_AUTH_SECRET` is unset, migrate the database before serving, and run only one server per data directory.

#### Scenario: Second server

- **WHEN** a second process starts on the same data directory while the pid file `<data>/.pid` names a live process
- **THEN** it exits with `Another Align server (pid <n>) is using <dir>. Stop it first. If process <n> is not Align, delete <data>/.pid.` and does not serve

#### Scenario: A pid file left behind

- **WHEN** a server was killed or its machine went down, and the number in `<data>/.pid` now belongs to nobody, or to a process that started after the file was written (test `scripts/test-server-load.mjs` "a pid file left behind ...")
- **THEN** the server starts and writes its own number

A hosted server whose database has no account SHALL say in its log that it is a new, empty Align, which file it opened,
what to do when it had data before, and who can sign in first, naming no address. `GET /api/v2/health` SHALL then add
`"empty": true` for the platform's own checks, whose trusted client address header holds `fly-health-check`, and in Mode
L, and nothing for anyone else. A device gives up its sign-in for good on a 401, so a hosted server SHALL answer the token
refresh of a device it does not know with 503 `unavailable` while nobody has paired a device there and no account is older
than a day: an operator can sign in to look at an empty volume without signing anyone's computer out. With
`ALIGN_REQUIRE_DATA=1` a hosted server SHALL refuse to start without a database that has an account, and SHALL make no file.

The operator's `scripts/align-admin.mjs backup <file>` SHALL copy the whole database of a running server, the write-ahead
log included, into a new file that only its owner can read. It SHALL refuse a file or link that is already there. The copy
SHALL get its name only when it is complete: a backup that fails leaves no file, and one that is cut off leaves
`<file>.part`, which the next backup to that name names and does not touch. A database whose schema is above `ALIGN_SCHEMA_MAX` SHALL stop the start with an error that
names that setting and the value to use, or, when this build does not know the schema, says so.

#### Scenario: The volume is missing

- **WHEN** a hosted server starts on an empty data directory, a device that was paired with the server's lost data refreshes its token, and the platform and a stranger read the health answer (`scripts/test-access.mjs`, "a hosted server with no account says so in its log and to the platform's own check, and tells strangers nothing new")
- **THEN** the log says it is a new, empty Align, the refresh is 503, the platform's answer has `"empty": true` and the stranger's is as before; on a server with data none of this happens and an unknown device's refresh is 401

#### Scenario: An operator looks at the empty server

- **WHEN** someone signs in to a hosted server that started on an empty volume, and a device that was paired with the missing data refreshes its token (`scripts/test-access.mjs`, "an operator who signs in to an empty hosted server to look signs no computer out, for a day or until one is paired there")
- **THEN** the refresh is 503; it is 401 once that account is a day old, or once a computer is paired there; in Mode L it is 401 at once

#### Scenario: Only with its data

- **WHEN** a hosted server starts with `ALIGN_REQUIRE_DATA=1` on an empty data directory, and on one with a database that has no account (`scripts/test-access.mjs`, "ALIGN_REQUIRE_DATA=1 starts on its data and on nothing else, and makes no database")
- **THEN** it does not start, says which file it looked for and which folder should hold the volume, and makes nothing there; in Mode L the setting is ignored

#### Scenario: A backup of a running server

- **WHEN** the operator runs `backup <file>` while the newest rows are still in the write-ahead log, then again for the same file, for a link, on a damaged database, and once more after it was killed half way (`scripts/test-admin.mjs`)
- **THEN** the copy has every row, passes SQLite's integrity check and has mode 0600; the second run and the link are refused and nothing is overwritten; the damaged database gives an error and no file; the killed one leaves nothing under the backup's name

#### Scenario: The schema setting is lost

- **WHEN** a server whose database is at schema 42 starts with `ALIGN_SCHEMA_MAX` at 40 or left out, and one whose database is newer than the build starts (`scripts/test-migration-upgrade.mjs`)
- **THEN** it refuses, leaves the database as it is, and says "Set ALIGN_SCHEMA_MAX=42. Every start needs it from now on", or that this build knows schemas up to its own

#### Scenario: First request during migration

- **WHEN** a request reaches an `/api/v2` route before the database has been opened and migrated
- **THEN** the route waits for the migration to finish and never runs against an unmigrated file

### Requirement: Serialize transaction starts on the shared connection

The server SHALL wait asynchronously for an open domain transaction to finish before starting another `tx()` or
`previewTx()` on the shared connection, including between a successful `BEGIN IMMEDIATE` and its caller's continuation.
The wait SHALL use the existing bound of 100 retry delays (up to approximately five seconds) and fail with a clear
transaction-wait timeout if the connection stays occupied. A busy database SHALL retain its bounded retries, and a
non-busy start error SHALL be rethrown unchanged. Nested `tx()` calls SHALL join their synchronous outer body;
`previewTx()` SHALL still refuse nesting, capture outbound actions and roll back preview writes. A thrown body SHALL
release the transaction for later callers, and callers waiting through preview cleanup SHALL use the replacement
connection if cleanup reopens it.

#### Scenario: Concurrent writes and previews

- **WHEN** 64 callers start transactions together on one connection, with writes only or with previews mixed in and either kind starting first (`scripts/test-v2.mjs --storage-only`, tests "storage: concurrent tx calls commit each write once" and "storage: concurrent tx and preview calls commit only real writes once")
- **THEN** every caller succeeds, each real write commits exactly once, every preview write rolls back, preview outbound actions stay captured, and only committed writes announce workspace changes

#### Scenario: Bounded waits and cleanup

- **WHEN** transaction starts encounter nested calls, a throwing body, a busy database, an occupied connection, a non-busy error or preview cleanup that reopens the connection (`scripts/test-v2.mjs --storage-only`, tests "storage: transaction wait preserves ... behavior and allows later writes")
- **THEN** nested writes join the outer transaction, nested previews are refused, a throwing body rolls back, occupied or busy starts stop after 100 retry delays, non-busy errors retain their identity, and later writes succeed after the lock is released or the connection is reopened

### Requirement: Workspace creation

The server SHALL let a signed-in person create a workspace on `POST /api/v2/workspaces {name, creation_code?}` (name
1 to 100 characters) as its only owner: in Mode L always, and when hosted only through the hosted creation gate.
A workspace name, on creation and on rename, and a team name SHALL be one line cleaned exactly as a device name is
(as "Device pairing flow" says: controls, whitespace and blank fillers become one space, invisible format characters are dropped
with emoji sequences kept whole, the ends trimmed, at most 100 characters as a person reads them), and one with nothing
left, or nothing but combining marks and spaces, SHALL be 400 `name is required`, so no workspace or team is listed
with a name nobody can see or click (E2E-WEB cycle 13 W8).

#### Scenario: An invisible workspace or team name

- **WHEN** an owner renames a workspace to U+200B, U+FE0F, two U+0301, U+3164 or spaces with a word joiner, creates a workspace named U+200B U+FE0F, creates a team named U+3164 U+200B, and renames the workspace to `Workspace<U+200B> A<newline>renamed<U+2060>` (`scripts/test-v2.mjs` "c13 W8 (E2E-WEB cycle 13): ...")
- **THEN** each of the first seven is 400 `name is required` and nothing changes, and the last stores `Workspace A renamed`

#### Scenario: Create

- **WHEN** a signed-in person on a Mode L server POSTs `{name:"Acme"}`
- **THEN** the response is 201 `{id:"ws_…", name:"Acme", role:"owner"}`, and the audit records `workspace.created` with them as actor

#### Scenario: Creation rate

- **WHEN** the person creates an 11th workspace within an hour, counting workspaces made with `POST /api/v2/workspaces/sample`
- **THEN** the server responds 429 `rate_limited`

#### Scenario: Mode L ignores the hosted settings

- **WHEN** a Mode L server runs with `ALIGN_CREATION=closed`, every cap set to 1 and both Turnstile keys set
- **THEN** a signed-in person still creates several workspaces and the sample with no code or token, invites past the member cap and shares sessions freely; no page shows a code field, a bot check or a request-access link

### Requirement: Hosted creation gate

The server SHALL, when hosted, decide who may create a workspace (including the sample) by `ALIGN_CREATION`: `codes`
(the default) requires a valid creation code in `creation_code`, except for the first workspace on a server that has
none when the caller's email equals `ALIGN_FIRST_OWNER_EMAIL`; `open` admits any signed-in person; `closed` refuses
everyone with 403 `creation_closed`. Before redeeming a code it SHALL check, in this order, the mode, the global and
per-account caps, the caller's email domain, the code's presence and the Turnstile token, and it SHALL redeem the code in
the same transaction that creates the workspace.

#### Scenario: Code required

- **WHEN** a hosted person in `codes` mode creates a workspace without `creation_code`
- **THEN** the server responds 403 `creation_code_required` with a message that says to request access, and creates nothing

#### Scenario: First owner

- **WHEN** `ALIGN_FIRST_OWNER_EMAIL` signs in on a hosted server that has no workspace and creates one without a code
- **THEN** the response is 201; their next create without a code is 403 `creation_code_required`

#### Scenario: Kill switch

- **WHEN** the operator restarts a hosted server with `ALIGN_CREATION=closed`
- **THEN** every create, with or without a valid code, is 403 `creation_closed`, no code is spent, and `/app` says new workspaces can't be created right now

#### Scenario: Open creation

- **WHEN** a hosted server runs with `ALIGN_CREATION=open`
- **THEN** any signed-in person creates a workspace without a code (the caps, the domain check and the Turnstile token still apply), and no page asks for a code or links to request access

### Requirement: Creation codes

The server SHALL accept a creation code (`alc_` and 32 base32 characters, or a v1 invite code of exactly 20 lowercase hex
characters) only once, only before it expires (14 days after it was made unless the operator chose otherwise), only if
it was not revoked and, for a code bound to an email address, only from a signed-in person whose verified email is
that address; it SHALL store only an HMAC of the code under `ALIGN_SECRET` and record which workspace the code created.
A v1 invite code exists only if the operator imported it (`align-admin codes import`): the import accepts one `code` or `code,email` per line, normalizes a supplied address by trimming and lowercasing it, and binds that code to that address. Code-only lines remain unbound for provider sign-up. It validates every line before writing, rejects empty addresses and extra fields,
skips every code v1 recorded as spent, prints counts and line numbers but never a code or address, and leaves a code already present exactly as it
is. The server never reads v1's files.

#### Scenario: Code spent

- **WHEN** a person creates a workspace with a valid code and then tries to create another with the same code
- **THEN** the first create is 201 and the code records that workspace; the second is 403 `creation_code_invalid`

#### Scenario: Unusable codes

- **WHEN** a create names a malformed code, a revoked code, an expired code, or a code bound to another address
- **THEN** the server responds 403 `creation_code_invalid` with the message "That creation code isn't valid. It may be mistyped, used, expired, revoked or for another email address. Reply to the message with your code for a new one." and spends no code

#### Scenario: A tester keeps their v1 invite code

- **WHEN** the operator imports a file of v1 invite codes, and a person signs in and creates a workspace with one of them
- **THEN** the create is 201 and the code is spent; the same code again is 403 `creation_code_invalid`, also after the workspace is purged and after the file is imported again; a code v1 recorded as spent, a code of 19 or 21 hex characters, an uppercase one, or one that was never imported is 403 `creation_code_invalid`

#### Scenario: An imported bound code admits a new tester

- **WHEN** the operator imports a code bound to a new tester's address and the tester verifies that address by email code
- **THEN** sign-in succeeds without a prior invite; that tester can create one workspace with the imported code, another address cannot spend it, and re-importing never changes an existing binding or revives a spent code

#### Scenario: A create that fails keeps the code

- **WHEN** a create with a valid code fails after the code was redeemed in its transaction
- **THEN** no workspace exists and the code is unspent, so the same code then creates the workspace

#### Scenario: Nothing in clear

- **WHEN** the database files are searched for a code that was issued
- **THEN** the code is not found in them

### Requirement: Access requests

The server SHALL accept, without sign-in, a same-site `POST /api/v2/access-requests {email, name, company?,
team_size?, use_case, interest, via?}` where `team_size` is one of `1`, `2-10`, `11-50`, `51-200`, `201+`, `use_case` is 1 to
500 characters, `interest` is `try` or `evaluate` and `via` is `form` (the default) or `value_card` (the form was opened
from the decision value card's follow-up link, the `interface` part), store it with `status` pending and `created_at`
(`via` is not stored on the request; it goes only on the `access_requested` product event, the `metrics` part), answer 201
`{received:true}` whether or not that address already has a pending request (which it updates), and allow at most 5
requests per client per hour and 3 per email address per day, counted in the database.

#### Scenario: Request stored

- **WHEN** someone signed out submits the form at `/app/request-access`
- **THEN** the request is stored as `ar_…` with the lowercased email, name, company, team size, use, interest, status `pending` and `created_at`, and the answer is 201 `{received:true}`

#### Scenario: Invalid or cross-site request

- **WHEN** the interest or `via` is unknown, the email is not an address, the use is empty or longer than 500 characters, the team size is unknown, or the Origin is another site
- **THEN** the server responds 400, or 403 `cross_site`, and stores nothing

#### Scenario: Too many requests

- **WHEN** a fourth request for one address arrives within a day, or a sixth from one client within an hour
- **THEN** the server responds 429 `rate_limited` and stores nothing

### Requirement: Operator script

The repository SHALL provide `scripts/align-admin.mjs` (`npm run admin -- …`), shipped in the hosted image, which runs
against `ALIGN_DATA_DIR` beside the running server and offers `codes create [--email] [--days] [--count]` (each new code
printed once), `codes list` and `codes revoke <id>`, `requests list [--status]`, `requests approve <id> [--days]
[--print]` and `requests decline <id>`, `workspaces list`, `workspaces delete <id> --yes` and `workspaces delete <id>
--purge --yes`, `retention run [--dry-run]` (`scripts/retention.mjs [--dry-run]` is the same command), and the metrics
commands `report [--since] [--json]` and `events record loi_sent|loi_signed` (specified in `metrics`); it SHALL
never print a secret other than a code it has just made, SHALL delete a workspace through the same (soft) deletion
path as the app and purge one through the same purge as the retention job, SHALL run the retention job with the same
code as the server, reading `ALIGN_SESSION_MAX_DAYS` from its environment as the server does, and SHALL refuse a
database whose schema version is not the one it was written for. An emailed code's sign-in link SHALL use
`ALIGN_PUBLIC_ORIGIN` from the script's environment: hosted (`HOSTED=1`) without an https one, `requests approve` SHALL
refuse to email before approving anything (exit 1, the request still pending, nothing sent), never sending a link to
the machine it runs on; in Mode L without one the link SHALL be the computer's local address and both the email and the
script's output SHALL say that it is local (E2E-WEB cycle 13 W7). `requests approve` SHALL look the request up before
that check, so an id that names no request, or a request already approved or declined, is said as it is (exit 1,
nothing approved or sent), never "still pending" (E2E-WEB cycle 14 C14-4).

#### Scenario: Approving a request

- **WHEN** the operator approves a pending request on a server with the email settings
- **THEN** the script makes a code bound to the request's address, marks the request approved with that code's id, emails the code with a sign-in link through the email API, and prints only the code's id; without the email settings, or with `--print`, it prints the code instead; if the email fails, the code is revoked and the request stays pending

#### Scenario: Approving without a public origin

- **WHEN** the operator approves a pending request with the email settings but no `ALIGN_PUBLIC_ORIGIN` in the script's environment, hosted and in Mode L (`scripts/test-v2.mjs` "c13 W7 (E2E-WEB cycle 13): ...")
- **THEN** hosted, the script exits 1 with "ALIGN_PUBLIC_ORIGIN is not set in this shell (or is not an https origin), so the email's sign-in link would point at this machine. Nothing was approved; <id> is still pending. Run this on the server machine (fly ssh console), where it is set, or add --print to show the code instead.", and no email is sent; in Mode L it emails `http://127.0.0.1:<PORT>/app/sign-in?email=…` followed by "(a local address: it opens only on the computer Align runs on; if it doesn't open for you, ask whoever runs Align for its address)" and prints that the link is this computer's local address and to set `ALIGN_PUBLIC_ORIGIN` for one others can open

#### Scenario: Approving a request that isn't pending

- **WHEN** the operator approves, hosted with the email settings, an id no access request has, or a request already approved, with and without `ALIGN_PUBLIC_ORIGIN` (`scripts/test-v2.mjs` "c14 C14-4 (E2E-WEB cycle 14): ...")
- **THEN** the script exits 1 with "No pending request <id>: no access request has that id, so nothing was approved. requests list shows them." or "No pending request <id>: it was already approved on <day>, so nothing was approved." (declined likewise), never "<id> is still pending"; no code is made and no email is sent

#### Scenario: Listing without secrets or people

- **WHEN** the operator runs `codes list` or `workspaces list`
- **THEN** codes show id, state (live, used, revoked or expired), binding and dates but never a code; workspaces show id, name, created date, when it was deleted (`-` for a live one, a deleted one included until it is purged) and member and owner counts but no person's name or email

#### Scenario: Deleting a workspace

- **WHEN** the operator runs `workspaces delete <id>` without `--yes`, then with it
- **THEN** the first deletes nothing and exits 1; the second deletes the workspace exactly as `DELETE /api/v2/workspaces/{ws}` does (soft: the running server answers 404 for it at once, its connected AI apps are revoked, its owners can restore it for 30 days, and the audit records `workspace.deleted` with no actor); deleting a deleted workspace again exits 1 and points at `--purge`

#### Scenario: Purging a workspace

- **WHEN** the operator runs `workspaces delete <id> --purge`, then `--purge --yes`
- **THEN** the first changes nothing and exits 1; the second deletes every row of the workspace at once, live or deleted, through the retention job's own purge, so it can no longer be restored; an unknown id exits 1

#### Scenario: Retention by hand

- **WHEN** the operator runs `retention run` or `retention run --dry-run` on the server's machine with its environment
- **THEN** the script applies, or reports without changing anything, the same schedule the server runs (see Data retention), with the same `ALIGN_SESSION_MAX_DAYS`

#### Scenario: Hosted secret

- **WHEN** the script runs with `HOSTED=1` but without `ALIGN_SECRET`
- **THEN** it refuses to make or approve codes, since codes made under another key could not be checked by the server

### Requirement: Bot check

The server SHALL, when hosted with both `ALIGN_TURNSTILE_SITE_KEY` and `ALIGN_TURNSTILE_SECRET_KEY` set (never in Mode
L), require a Cloudflare Turnstile token in the `x-captcha-response` header on the email-code send and sign-in routes
(Better Auth's captcha plugin), on `POST /api/v2/access-requests` and on workspace creation, verify each token
server-side with the secret key at Cloudflare's siteverify URL (or `ALIGN_TURNSTILE_VERIFY_URL`), and accept only a
token solved on a host in `ALIGN_HOSTS`; the sign-in, request-access and create-workspace pages SHALL render the widget.

#### Scenario: Email-code routes

- **WHEN** a code is requested, or a code presented, without a token, with a rejected token, or with a token solved on another host
- **THEN** Better Auth responds 400 `MISSING_RESPONSE` or 403 `VERIFICATION_FAILED`, sends nothing and does not count the attempt against the code

#### Scenario: Access requests and creation

- **WHEN** an access request or a create arrives without a token, with a rejected one, or while the verify API is failing
- **THEN** the server responds 400 `captcha_required`, 403 `captcha_failed` or 503 `captcha_unavailable`, and stores or creates nothing

### Requirement: Disposable email domains

The server SHALL, when hosted, refuse workspace creation and access requests from an address whose domain, or any
parent domain of it, is on the vendored CC0 `disposable-email-domains` list (`lib/v2/disposable-domains.json`, which
names its source commit) with 403 `disposable_email`, and SHALL NOT check the list at sign-in or in Mode L.

#### Scenario: Disposable address

- **WHEN** a hosted access request names `temp@mailinator.com` or `temp@x.mailinator.com`, or a person signed in as `temp@mailinator.com` creates a workspace with a valid code
- **THEN** the server responds 403 `disposable_email` and spends no code

#### Scenario: Not at sign-in

- **WHEN** someone invited as `temp@mailinator.com` signs in with an email code
- **THEN** they sign in and can accept the invite

### Requirement: Hosted caps

The server SHALL, when hosted, refuse with 403 and a message that says to contact the operator to raise the limit: a
create once the server holds `ALIGN_MAX_WORKSPACES` live workspaces (default 100) with `workspace_cap`; a create by a
person who already owns `ALIGN_MAX_OWNED_WORKSPACES` (default 2) live workspaces with `owned_workspace_cap`; a new invite once a workspace's
members plus open invites reach `ALIGN_MAX_MEMBERS` (default 25), and accepting an invite once its members reach it,
with `member_cap`; and a new shared session once a device has shared `ALIGN_MAX_SESSIONS_PER_DEVICE_DAY` (default 500)
new sessions in the last 24 hours (counted in the database, so deleting a session gives no slot back) with
`session_cap`. A deleted workspace waiting out its restore window does not count toward the workspace caps, and
restoring one that would pass either cap (for the person restoring it) SHALL be refused with 409 and the same code.
Mode L has none of these caps.

#### Scenario: Workspace caps

- **WHEN** a person who owns 2 workspaces creates another with a valid code, or anyone creates one on a server at its `ALIGN_MAX_WORKSPACES`
- **THEN** the server responds 403 `owned_workspace_cap` or 403 `workspace_cap` respectively, and the code is not spent

#### Scenario: Deleted workspaces and restoring

- **WHEN** an owner at both workspace caps deletes one of their workspaces, creates another with a code, and then restores the deleted one
- **THEN** the create succeeds (the deleted one no longer counts), and the restore is refused with 409 `workspace_cap` while the server is at its cap, or 409 `owned_workspace_cap` while they own the maximum, and succeeds once there is room under both

#### Scenario: Member cap

- **WHEN** a workspace with `ALIGN_MAX_MEMBERS=3` has its owner and 2 open invites and the owner invites a third person
- **THEN** the server responds 403 `member_cap`; accepting one of the open invites still works

#### Scenario: Session cap

- **WHEN** a device with `ALIGN_MAX_SESSIONS_PER_DEVICE_DAY=2` shares a third new session within 24 hours
- **THEN** the server responds 403 `session_cap`, and updating a session the device already shares still works

### Requirement: Workspace rename and deletion

The server SHALL let a workspace owner rename the workspace and turn steering on or off on `PATCH /api/v2/workspaces/{ws} {name?, steering?}` (at least one of them, 400 otherwise; `steering` `on` or `off`, 400 otherwise; both in one transaction) and delete it on
`DELETE /api/v2/workspaces/{ws}`, where deletion marks the workspace deleted, makes it unreachable to everyone at once
and revokes every OAuth grant for it, and SHALL let an owner of a deleted workspace with a sign-in from the last 15
minutes restore it on `POST /api/v2/workspaces/{ws}/restore` within 30 days of its deletion.

#### Scenario: Rename

- **WHEN** an owner PATCHes `{name:"Acme Robotics"}`
- **THEN** the response is `{id, name:"Acme Robotics", was, steering}`, `was` the name it replaced, and the audit records `workspace.renamed` (a name it already has is not a rename and records nothing); a member gets 403 `owner_only`, a viewer 403 `read_only`

#### Scenario: Steering switch

- **WHEN** an owner PATCHes `{steering:"on"}` on a workspace whose steering is off (the default)
- **THEN** the response carries `steering:"on"`, the audit records `workspace.steering_on` (turning it off records `workspace.steering_off`; sending the current value records nothing), `GET /api/v2/workspaces/{ws}` and the goals feed say `on`, and the feed gets a new `version`; a member gets 403 `owner_only`, `{steering:"maybe"}` or `{}` 400

#### Scenario: Delete

- **WHEN** an owner DELETEs the workspace
- **THEN** the server responds 204, the audit records `workspace.deleted`, every later request for it (members, owners, devices granted it, invite links to it) is 404 `not_found` as if it did not exist, it leaves `GET /api/v2/workspaces` and `GET /api/v2/me`, devices keep their grant for it but reach nothing, its OAuth grants are deleted, and its rows stay until the retention job purges them 30 days later

#### Scenario: Restore

- **WHEN** an owner of a workspace deleted fewer than 30 days ago POSTs `.../restore` with a sign-in from the last 15 minutes
- **THEN** the response is 200 `{id, name, role:"owner"}`, the audit records `workspace.restored`, and members and their granted devices reach it again as before (connected AI apps must be connected again); a member who is not an owner, anyone after 30 days, or a purged workspace gets 404 `not_found`, an older sign-in 403 `reauth_required`, a workspace that is not deleted 409 `not_deleted`, and, hosted, a restore that would pass a workspace cap 409 `workspace_cap` or `owned_workspace_cap` (see Hosted caps)

### Requirement: Workspace visibility and roles

The server SHALL decide every workspace action from the caller's workspace role and team roles, answering 404
`not_found` for a workspace the caller is not a member of (or a device was not granted) and 403 with a code for a
visible action the role does not allow.

#### Scenario: Hidden workspace

- **WHEN** a non-member, or a device without a grant for that workspace, requests any route under `/api/v2/workspaces/{ws}`
- **THEN** the server responds 404 `not_found`, the same as for a workspace that does not exist

#### Scenario: Role refusals

- **WHEN** a viewer attempts any change other than leaving, a member attempts an owner-only action (invites, creating teams, member roles and removal, renaming or deleting the workspace, reading the audit trail), or a member who is neither owner nor that team's lead changes a team's membership
- **THEN** the server responds 403 `read_only`, `owner_only` or `not_team_lead` respectively
- **WHEN** an owner attempts to assign a workspace viewer as a team lead, directly or through an invite
- **THEN** the server refuses with 403 `viewer_lead`; an existing lead row never overrides a viewer's workspace-level `read_only` restriction

### Requirement: Workspace and account read views

The server SHALL serve, to a signed-in browser session, the caller's workspaces on `GET /api/v2/workspaces`, one
workspace on `GET /api/v2/workspaces/{ws}`, and the caller's paired devices on `GET /api/v2/devices`, and to either
credential the caller's identity on `GET /api/v2/me`.

#### Scenario: Workspace views

- **WHEN** a member calls `GET /api/v2/workspaces` and `GET /api/v2/workspaces/{ws}`
- **THEN** the responses are `{workspaces:[{id, name, role, teams:[{id, name, role}]}], deleted:[{id, name, deleted_at, restore_until}]}` (`deleted` lists only workspaces the caller owns that can still be restored, newest first, with `restore_until` 30 days after `deleted_at`) and `{workspace:{id, name, created_at, steering}, role, me, members:[{id, name, email, role}], teams:[{id, name, my_role, members:[{id, name, role}]}]}`

#### Scenario: Who am I

- **WHEN** a device token or a browser session calls `GET /api/v2/me`
- **THEN** the response is `{user:{id, name, email}, device, workspaces}`, where `device` is `{id, name}` only for a device token, and for a device `workspaces` lists only the workspaces granted to it while the person is still a member, and `other_workspaces` (`{id, name}`, device tokens only) the person's other workspaces, the ones this device was not given, so the CLI can point to the Devices page

#### Scenario: A device's workspaces it was not given

- **WHEN** a device of a member of A, never given A, calls `GET /api/v2/me`, is then given A on the Devices page and calls it again, and the person's browser calls it (`scripts/test-v2.mjs` "devices (E2E-AGENT cycle 6): a device's GET /me lists as other_workspaces ...")
- **THEN** the first lists A under `other_workspaces` (never a workspace they are not a member of) and none under `workspaces`, the second no longer lists A under `other_workspaces`, and the browser's answer has no `other_workspaces`

#### Scenario: Devices list

- **WHEN** a person calls `GET /api/v2/devices`
- **THEN** the response is `{devices:[{id, name, created_at, last_seen_at, revoked_at, revoked_reason, workspaces:[{id, name}]}]}` listing only their own devices

### Requirement: Email-bound invites

The server SHALL let workspace owners create invites on `POST /api/v2/workspaces/{ws}/invites {email, role}`, list them
on `GET`, and withdraw an unaccepted one on `DELETE .../invites/{id}`, each invite being a single-use link valid for 7
days that only the invited email address can accept. An invite SHALL work only while the person who made it is an owner
of the workspace, checked when it is previewed and again in the transaction that accepts it: once they are removed,
leave, are made a member or delete their account, it SHALL answer as an unknown one, open no new account by email code
and hold no place under the member cap. It works again if they become an owner again before it expires. The list SHALL
give each invite's maker (`created_by: {id, name}`) and whether it can still be accepted (`usable`).

#### Scenario: The owner who made it is removed

- **WHEN** an owner makes an invite with role owner and is then removed, and the invited person opens or accepts it
- **THEN** both are 404 `not_found`, they do not join, and the People page shows the invite as "no longer works" with its maker's name

#### Scenario: Creating an invite

- **WHEN** an owner invites a new email address
- **THEN** the response is 201 `{id, email, role, team_id, team_role, path:"/app/invite/<token>", token}` with the email lowercased; an existing member's email is 409 `already_member`, an invalid address 400, and more than 50 invites per workspace per hour 429 `rate_limited`

#### Scenario: Previewing an invite

- **WHEN** a signed-in person calls `GET /api/v2/invites/{token}`
- **THEN** the response is `{workspace:{id, name}, role, team, team_role, email_matches, invited_email, devices}` (`team` is `{id, name}` or null; `devices` as "Invites give paired devices the workspace" says), or 404 `not_found` for an unknown, accepted, withdrawn or expired token

#### Scenario: Accepting an invite

- **WHEN** a signed-in person POSTs `/api/v2/invites/{token}/accept`
- **THEN** they join with the invited role and the response is `{workspace_id, role, team_id, device_ids}`; another email is 403 `email_mismatch`, an unverified email when hosted 403 `email_unverified`, an existing member 409 `already_member`, the person who already accepted this invite and is still a member 409 `already_member` ("You already joined this workspace with this invite, in another tab or window.", with `workspace_id`), and an unknown, expired or (for anyone else) accepted token 404 `not_found`

### Requirement: Owners invite people from outside

Only a workspace owner SHALL invite someone who is not in the workspace, unless an owner has turned on **Members may
invite people from outside** (People page; `PATCH /api/v2/workspaces/{ws}` with `members_may_send_handoff_invites`,
owners only). Turning it on SHALL need a sign-in from the last 15 minutes, else 403 `reauth_required` with nothing in
the request saved; turning it off SHALL NOT. A device token SHALL NOT change it. The setting SHALL be off in every workspace when migration 40 runs and in every new one, and on a schema
below 40 it SHALL count as off. The server SHALL check it when a member's `/app/h/<token>` invite is made, shown and
accepted, and when an email code asks for a new account: an invite that cannot be accepted SHALL NOT open one. A
member's request to someone already in the workspace SHALL NOT depend on the setting. While the setting is off, a
member's waiting invite to an outsider SHALL show as no longer available; it works again if an owner turns the setting
on before it expires.

#### Scenario: Member invites an outsider

- **WHEN** a member sends an invite to an address outside the workspace and the setting is off
- **THEN** the server responds 403 `handoff_invites_disabled` and stores no invite

#### Scenario: Sign-up with a member's waiting invite

- **WHEN** a hosted server in `codes` mode gets an email code sign-up whose only invite is a member's, and the setting is off
- **THEN** no account is made

### Requirement: Invites give paired devices the workspace

Owner decision 2026-11-01 (`docs/decisions/0003-owner-decisions-v2.md`): a device reaches only the workspaces it was
granted when it was paired, and removing a member deletes their devices' grants for that workspace, so without this a
re-invited person's devices never reached it again, and `align login` (the only way back) ended their shares in every
other workspace too. The invite preview SHALL list, only when the signed-in email is the invited one, the person's own
paired devices that are not revoked as `devices: [{id, name, last_seen_at}]` (`last_seen_at` the device's last use, or
when it was paired if never used since; by name, since `last_seen_at` moves at most every 5 minutes; `[]` otherwise). `POST
/api/v2/invites/{token}/accept` SHALL take an optional `device_ids` (at most 20 device ids, nothing preselected by the
server) and, in the transaction that adds the membership, grant each of those devices the workspace and write one
audit row `device.workspace_added` per device in that workspace's audit (the person as actor, the device as object).
Giving devices a workspace SHALL need a sign-in from the last 15 minutes (403 `reauth_required` with `Sign in again to
give a device this workspace. This needs a sign-in from the last 15 minutes.`), as approving a device does; joining
without devices does not. A device that is another person's, revoked or unknown SHALL be 404 `not_found` with the same
message for each, "A device you chose is not one of your paired devices any more (it may have been signed out), so
nothing was joined.", and a malformed id 400, a blank one (`""`) included, never dropped into a join without devices;
any refusal SHALL join nothing and grant nothing. The same applies to someone joining a
workspace for the first time who already has paired devices. A device learns its new workspace at its next pass
(`local-agent`).

#### Scenario: Re-invited with a device ticked

- **WHEN** a member with a paired device and a shared session is removed, re-invited, and accepts with that device in `device_ids` and a recent sign-in (`scripts/test-v2.mjs` "members: a removed person can be invited back; accepting with their own device ticked ...")
- **THEN** the preview listed that device (and not a revoked one of theirs), the response's `device_ids` names it, its `GET /api/v2/me` and the directives answer's `workspaces` list the workspace again, the workspace's audit has `device.workspace_added` by them for that device, and the device's `PUT` of the session the removal ended shares it again (`shared`, no `ended_reason`)

#### Scenario: Devices that are not theirs to give

- **WHEN** the invitee accepts with another person's device, a revoked or unknown device id, a malformed id (`"not an id"`, `""`, or a valid id beside `"  "`), or a device and a sign-in older than 15 minutes (`scripts/test-v2.mjs` "re-invite: accepting with another person's device -> 404 ...")
- **THEN** the answers are 404, 404 (the same message), 400 and 403 `reauth_required`, they are not a member, no device gained the workspace, and someone else opening the invite link sees no devices

#### Scenario: Joining for the first time

- **WHEN** a person with a device paired for one workspace accepts an invite to another with that device ticked (`scripts/test-v2.mjs` "invites: someone joining a workspace for the first time is offered their paired devices too ...")
- **THEN** the device's `/me` lists both workspaces

### Requirement: Giving a device a workspace later

An extension of owner decision 2026-11-01 (`docs/decisions/0003-owner-decisions-v2.md` section 6, "Invites give paired
devices the workspace"): a person who accepted an invite without ticking a device, or who pairs a device for one
workspace and later wants another, SHALL be able to give one of their own live paired devices a workspace they are a
member of on `POST /api/v2/devices/{id}/workspaces {workspace_id}` (browser session; the Devices page), without
`align login` (which would end the device's shares in every other workspace) and without being removed and invited
again. It SHALL make the same grant, with the same audit row `device.workspace_added` in that workspace (the person as
actor, the device as object), as accepting an invite with the device ticked, need a sign-in from the last 15 minutes
(403 `reauth_required` with `Sign in again to give a device this workspace. This needs a sign-in from the last 15
minutes.`), answer `{device_id, workspace_id}`, 409 `already_granted` when the device has it already, 404 for a device
that is another person's, revoked or unknown (all alike: `This device is not one of your paired devices any more (it may
have been signed out), so it was given nothing.`) or a workspace they are not a member of (deleted, left, removed from or
never theirs, all alike: `This workspace is not one of yours any more (it was deleted, or you left it or were removed
from it), so the device was given nothing.`; `scripts/test-v2.mjs` "W1 (E2E-WEB cycle 7): ..."), and 400 for a malformed
workspace id, and grant nothing on any refusal. A device token SHALL never do it. The device learns the workspace at
its next pass, as after an invite (`local-agent`).

#### Scenario: Given on the Devices page

- **WHEN** a member gives one of their devices that lacks it a workspace with a recent sign-in, again, and with a stale sign-in, another person's or a revoked device, a workspace they are not a member of, a malformed workspace id and a device token (`scripts/test-v2.mjs` "devices (E2E-AGENT cycle 5, ADR 0003 section 6) ..."; against the real CLI in `scripts/test-agent-live.mjs` "devices page (ADR 0003 section 6, E2E-AGENT cycle 5) ...")
- **THEN** the first answers `{device_id, workspace_id}`, the device's `/me` and directives answer list the workspace and the audit has `device.workspace_added` by them; the second is 409 `already_granted`; the others are 403 `reauth_required`, 404, 404, 404, 400 and refused, and grant nothing

### Requirement: Invites that name a team

The server SHALL accept an optional `team_id` and `team_role` (`lead` or `member`, default `member`) on an invite and,
when the invite is accepted, add the person to that team with that role in the same transaction as the membership.

#### Scenario: Team invite accepted

- **WHEN** an owner invites `bo@example.com` with `{role:"member", team_id:<Product>}` and Bo accepts
- **THEN** Bo is a workspace member and a `member` of the Product team, and the audit records `invite.accepted` with Bo as actor

#### Scenario: Invalid team on an invite

- **WHEN** the invite names a team that is not in this workspace, or a `team_role` other than `lead` or `member`, or a `team_role` without a `team_id`
- **THEN** the server responds 404 `not_found`, 400 `bad_request` or 400 `bad_request` respectively and creates no invite

### Requirement: Teams and team membership

The server SHALL let workspace owners create teams on `POST /api/v2/workspaces/{ws}/teams {name, lead?}` (1 to 100
characters; with `lead: true` the owner who makes it is its first lead, in the same transaction; a `lead` that is not a
boolean is 400), let an owner or the team's lead add, change or remove team members on `.../teams/{team}/members`, and
allow a person in any number of teams, with no team inside another.

#### Scenario: Create a team

- **WHEN** an owner POSTs `{name:"Security"}`
- **THEN** the response is 201 `{id:"pod_…", name:"Security"}` and the audit records `team.created`

#### Scenario: Create a team and lead it

- **WHEN** an owner presses **Create team** on People with "I lead this team" ticked, as it is at first (`scripts/test-v2.mjs` "web-plan, two people: ...")
- **THEN** the owner is that team's lead, the audit records `team.created` and `team.member_set`, and the owner can set goals for the team at once

#### Scenario: Team members

- **WHEN** an owner or the team's lead POSTs `{user_id, role:"member"}` to `.../teams/{team}/members` or DELETEs `.../teams/{team}/members/{user}`
- **THEN** the member is set (`{team_id, user_id, role}`) or removed (204); a person who is not a workspace member, an unknown team or a missing team member is 404 `not_found`

#### Scenario: Several teams

- **WHEN** an owner adds the same person to the Product and Security teams
- **THEN** both memberships exist, and `GET /api/v2/workspaces/{ws}` lists the person under both teams

### Requirement: Rename and archive a team

The server SHALL let a workspace owner, and nobody else, rename a team and archive it or bring it back on
`PATCH /api/v2/workspaces/{ws}/teams/{team} {name?, archived?}` (at least one of them, 400 otherwise; `name` 1 to 100
characters), answering `{id, name, was, archived}`, `was` the name before the change, and auditing `team.renamed`, `team.archived` or `team.restored` by the owner
when something changed. A team is never deleted: an archived team's goals, members, budgets and history stay as they are,
the same people read and change them, and its leads still approve on its goals. An archived team SHALL leave the `teams` of
`GET /api/v2/workspaces/{ws}` and stand in `archived_teams` (`{id, name, archived_at}`, for owners; `[]` for anyone else),
and SHALL take nothing new: a new goal, a new team member, an invite that names it and an ask of it are 409
`team_archived` "This team is archived. Choose another team. A workspace owner can bring it back on the People page.". An invite sent before
the team was archived still works, without the team. The archive needs schema 45 (`v2_pods.archived_at`,
`lib/v2/migrations/m45.mts`): below it `archived_teams` is `null`, the app offers no **Archive**, and `archived` is refused
with 503 `team_archive_unavailable`; renaming works on every schema.

#### Scenario: Archive a team that has a goal

- **WHEN** an owner archives a team with an active goal, a member sets a new goal for that team, and the owner brings the team back (`scripts/test-v2.mjs` "web-plan 24 (ui): ...")
- **THEN** the team leaves `teams` and stands in `archived_teams`, its goal is still read and changed by the same people, the new goal is 409 `team_archived`, and after `{archived: false}` the team is in `teams` again and takes goals

#### Scenario: A lead who doesn't own the workspace

- **WHEN** a team's lead who is a member of the workspace sends `{name}` or `{archived: true}`
- **THEN** the response is 403 `owner_only` and nothing changes

### Requirement: Team lead rules

The server SHALL let only a workspace owner make someone a team lead, change a lead's team role, or remove another
person who is a lead, while a lead may add and remove the team's members and remove themselves.

#### Scenario: Lead promoting someone

- **WHEN** a team lead who is not a workspace owner POSTs `{user_id, role:"lead"}`, or changes another lead to `member`, or removes another lead
- **THEN** the server responds 403 `owner_only` and changes nothing

#### Scenario: Lead leaving the team

- **WHEN** a lead DELETEs their own team membership
- **THEN** the server responds 204 and they are no longer in the team

### Requirement: Team naming and pod aliases

The server SHALL call a team "Team" in everything a person or agent sees (UI, API paths and JSON keys, MCP and CLI
text), using JSON keys `team`, `team_id` and `teams`, while storage keeps its `pod` names and ids keep the `pod_`
prefix, and SHALL answer the old `/api/v2/workspaces/{ws}/pods…` paths as aliases of `/teams…`.

#### Scenario: Old path

- **WHEN** a client POSTs `{user_id, role}` to `/api/v2/workspaces/{ws}/pods/{team}/members`
- **THEN** the result and response are exactly those of `/teams/{team}/members`, including the `team_id` key

#### Scenario: Visible words

- **WHEN** a person reads any `/api/v2` response, error message or audit action about teams
- **THEN** it says team (for example `not_team_lead`, `Only a workspace owner can make someone a team lead`, `team.member_set`), never pod; audit rows stored as `pod.*` are shown as `team.*`

### Requirement: Member role changes and removal

The server SHALL let a workspace owner change a member's role on `POST /api/v2/workspaces/{ws}/members/{user} {role}`
and remove a member on `DELETE .../members/{user}`, let any member (viewers included) leave by deleting their own
membership, and on removal or leaving delete the person's team memberships, revoke their device grants and OAuth
grants for that workspace and, in the same transaction, end their live shared sessions there (`ended_reason`
`member_removed`, as "Sessions no device can reach end with their requests" in the directives part says) and turn off
what they chose to share: file names for each of their sessions there, and findings and excerpts for each of their devices
that had the workspace (chosen for a device, so off in its other workspaces too), so a person let back in starts with
everything off. Making a member a viewer SHALL turn off file names for their sessions there. All this while keeping
their goals, sessions and history attributed to them until the retention job makes them a former member 30 days later; `DELETE .../members/{user}?delete_sessions=1` also deletes the person's
shared sessions in that workspace at once.

#### Scenario: Change a role

- **WHEN** an owner POSTs `{role:"viewer"}` for a member
- **THEN** the response is `{user_id, role:"viewer"}` and the audit records `member.role_changed`; a non-owner gets 403 (`owner_only` or `read_only`) and an unknown person 404 `not_found`

#### Scenario: Remove a member

- **WHEN** an owner DELETEs another member who has a paired device granted this workspace and an approved MCP app for it
- **THEN** the server responds 204, the person is in no team of the workspace, their device gets 404 for the workspace while keeping its other grants, their MCP app's tokens for the workspace stop working, their goals and shared sessions remain under their name (each live one now `stopped` with `ended_reason` `member_removed`), and the audit records `member.removed`

#### Scenario: Remove and delete their sessions now

- **WHEN** an owner DELETEs `.../members/{user}?delete_sessions=1`
- **THEN** the removal happens as above, the person's shared sessions in this workspace (with their spending periods, usage, directive deliveries and receipts) are deleted at once so spend totals drop by them, spend already rolled up stays, and the audit also records `member.sessions_deleted`

#### Scenario: Back within 30 days

- **WHEN** a removed person accepts a new invite to the workspace before 30 days have passed
- **THEN** they are a member again under their own name, and the retention job does not make them a former member

#### Scenario: Leave

- **WHEN** a member or viewer DELETEs `.../members/{their own id}`
- **THEN** the server responds 204 with the same effects and the audit records `member.left`; a member removing someone else gets 403 `owner_only`

### Requirement: Last owner protection

The server SHALL refuse, with 409 `last_owner`, any role change, removal or leaving that would leave a workspace with no
owner.

#### Scenario: Only owner leaves

- **WHEN** the workspace's only owner tries to leave, demote themselves, or be removed
- **THEN** the server responds 409 `last_owner` and nothing changes

#### Scenario: Second owner exists

- **WHEN** a workspace has two owners and one of them demotes themselves to member
- **THEN** the change succeeds

### Requirement: Connected apps per workspace

The server SHALL list a workspace's connected MCP apps (OAuth grants, each bound to one person and this workspace) on
`GET /api/v2/workspaces/{ws}/apps` and revoke one on `DELETE /api/v2/workspaces/{ws}/apps/{grant}`, where workspace
owners see and revoke every grant and other members only their own.

#### Scenario: Member revokes their app

- **WHEN** a member DELETEs one of their own grants
- **THEN** the server responds 204, that app's access and refresh tokens stop working, and the audit records `oauth.app_revoked` with the member as actor

#### Scenario: Someone else's grant

- **WHEN** a member who is not an owner lists apps or DELETEs another person's grant
- **THEN** the list holds only their own grants and the DELETE is 404 `not_found`; an owner's DELETE of any grant succeeds

### Requirement: Workspace audit trail

The server SHALL write an audit row naming its actor for every change a person makes to a workspace's settings,
members, invites, teams, goals, alignments, change requests, reallocations, asks, team budgets and budget requests, connected-app revocations and session controls (stop sharing, history
deletion, agent stop and resume), with actor null only for system actions and the row that records an account
deletion, show a former member as `{id:"fm_<n>", name:"Former member #<n>"}`, and serve that
workspace's rows to workspace owners only on `GET /api/v2/workspaces/{ws}/audit?order=&cursor=&limit=&actor=&kind=`: the
newest 200, or with `order=oldest` the oldest, `limit` (1 to 200) at a time from `cursor`, with `next` the cursor of the
following page (`null` at the end). `actor` (a person's id, or `align` for rows with none) and `kind` (one of `RECORD_KINDS`,
400 otherwise) SHALL narrow the whole record, and the first page SHALL carry `holds`, everyone and every kind the whole
record has. Each row SHALL carry its `kind` and `say`, the sentence that follows the actor's name in the app ("put the agents on
“Checkout finishes fast” on hold"), as a list of texts and links; a goal the reader can't read is "a goal you can't see".
Every action the server audits SHALL have such a sentence (`lib/v2/record.ts`; `scripts/test-v2.mjs` "web-plan 20: every
action the code records ..."). The row of a stop or a resume SHALL keep the id of the directive the agent's computer reads, so
its sentence names that agent and, once the agent's shared history is deleted, no agent, never another one. Closing a goal
SHALL be told as that ("dropped <goal>", "marked <goal> achieved"), not as a version someone saved. Device uploads (sharing a session, opening an
spending period, usage, activity and steering reports) write no audit row. A device-filed budget request is a recorded request by its person and writes `budget_request.requested` with that person as actor; it never writes an allowance grant. Budget writes use `team_budget.set`, `.changed` and `.removed`; browser-filed allowance grants and decisions use `budget_request.requested`, `.allowance_granted`, `.approved`, `.declined`, `.withdrawn` and `.second_look`. Device pairing and revocation, passkeys added and deleted, and
signing out everywhere are recorded without a workspace, so they never appear in a workspace's audit; giving a paired
device a workspace at an invite (`device.workspace_added`) is recorded in that workspace's audit.

#### Scenario: Reading the audit

- **WHEN** an owner calls `GET /api/v2/workspaces/{ws}/audit`
- **THEN** the response is `{audit:[{at, actor:{id, name}|null, action, object_id, kind, say}], next, holds:{actors, kinds}}`, newest first, at most 200 rows; a member gets 403 `owner_only`, a viewer 403 `read_only`

#### Scenario: A stopped agent whose history is deleted

- **WHEN** an owner stops two agents one after the other, and the first one's owner then deletes its shared history (`scripts/test-v2.mjs` "web-plan: once the shared history of a stopped agent is deleted, ...")
- **THEN** the first stop reads "stopped an agent" and the second still names its own agent, in the audit and in `/since`

#### Scenario: History, 50 at a time

- **WHEN** an owner opens History in a workspace with more than 50 events and presses "Show 50 older events" (`scripts/test-v2.mjs` "web-plan 20 (ui): ...")
- **THEN** the page shows the newest 50 as sentences with names and links, then 50 more, with no action code names and no raw ids

#### Scenario: Attributed actions

- **WHEN** an owner withdraws an invite, a lead changes a team member, or a person revokes their own device
- **THEN** each writes a row (`invite.withdrawn` and `team.member_set` in the workspace's audit, `device.revoked` with no workspace) whose actor is that person; only automatic events such as revocation for refresh-token reuse have a null actor

#### Scenario: Ask actions in the audit

- **WHEN** a person records, imports, accepts, declines, finishes, reopens, withdraws or mentions an ask
- **THEN** the workspace's audit gets `ask.created`, `ask.imported` (object: the number created and merged), `ask.accepted`, `ask.declined`, `ask.done`, `ask.reopened`, `ask.withdrawn` or `ask.mentioned` with that person as actor and the ask as object; a refused action writes nothing

#### Scenario: Budget actions name the person

- **WHEN** a device files a budget request and a signed-in person decides it in the browser
- **THEN** the workspace audit contains `budget_request.requested` and the resulting decision with each person's actor, and the device request has no allowance-grant event

### Requirement: What others did since a time

The server SHALL answer `GET /api/v2/workspaces/{ws}/since?at=<ISO time>` (browser session, any member or viewer) with
`{events, more, everyones_agents}`: what other people did after that time, newest first, at most 100, each `{id, at, actor:
{id, name}, say, review}` with the sentence of the audit trail and, when it is about a change request, the goal and id
that open it. It SHALL hold goals made, versions saved, holds and releases, change requests and their decisions, target
changes, alignments, asks, requests to agents, team budgets and budget decisions, and agents stopped and resumed. An agent's
answer to a request SHALL be told only to the person who asked, the goal's approvers and workspace owners, who see it on the
goal. Closing a goal that is on hold SHALL be one event ("dropped <goal>, so its hold ended"). It SHALL
leave out what the reader did themselves, and everything about a goal, an ask, an alignment, a budget request or a session
the reader may not see. One action SHALL be one event: a launch is told once, not also as a new version and an approval.
`more` is true when there was more than the list holds, and `everyones_agents` is true for a reader who is told of every
session (a workspace owner), false for one who is told of their own only. A missing or malformed `at` is 400.

#### Scenario: A hold while someone was away

- **WHEN** a lead holds a goal's agents, releases them and records an ask of a colleague's team, and the colleague then reads `/since` with the time before that (`scripts/test-v2.mjs` "web-plan 4: ...")
- **THEN** the events name the lead, the hold, the release and the ask, newest first, and a reader who can't see that goal gets none of them

#### Scenario: A goal closed while on hold

- **WHEN** a lead holds a goal's agents and then drops the goal (`scripts/test-v2.mjs` "web-plan: closing a goal that is on hold ...")
- **THEN** a colleague reads "dropped <goal>, so its hold ended" and the hold before it, and the audit says "dropped <goal>"

### Requirement: Device pairing flow

The server SHALL pair a device by a key-bound device-code flow: `POST /api/v2/device/authorize {device_name,
public_key}` (a 32-byte base64url Ed25519 key, name at most 100 characters) returns a code for the person to approve,
and `POST /api/v2/device/token` returns the tokens exactly once after approval. The device SHALL get a name none of
the person's live devices has: when one already has the requested name (another machine of that name, or a second
login at once), it gets the first free `<name> (2)`, `<name> (3)`, ..., so the Devices page and `align login` never show
two live devices of one name. The name SHALL be decided when the person approves the pairing (the person is known
then), against their live devices and the names held by their other approved pairings still waiting for their token
poll, stored on the request, and answered by the approval as `{state:"approved", device_name, asked_as, same_name}`
(the name decided, the name asked for, and the names of the person's live devices that name is told apart from, the
asked name and `<asked> (<n>)`, plain first), so the approval page names the device as it is stored and the machines
whose name a re-login on them keeps; the token poll SHALL store the
device under that name, unless a device of theirs paired since has taken it (then the next free one). The token poll
MAY name the device the pairing replaces on the same machine (`replaces`, a device id; malformed is 400); when that
device is the approving person's own and live, the name SHALL be decided again at the poll with that device left out
of the check, as it is revoked a moment later, so a re-login keeps the plain name instead of alternating with
`<name> (2)`; and when the name asked for is still taken by another of their live devices, a replaced device named
`<asked> (<n>)` SHALL pass its own name on, unless another live device or approved pairing of theirs holds it: a
re-login on `bob laptop (3)` stays `bob laptop (3)` even when `bob laptop (2)` is free, as the approval page promised
("it keeps that machine's name instead"). A name asked for that is free (`align login --name "bob laptop (5)"`) is
kept as asked. The server SHALL keep, on each device, the device its pairing's poll named as replaced (when it was the
person's own and live), and a live device paired by a poll that named the same replaced device is the same machine (two
`align login`s on it approved at the same moment, whose polls both name the device it was signed in as before either
login committed): it SHALL not count as holding the replaced device's name, so both get that name, and one of the two
logins revokes the other's device a moment later (E2E-AGENT cycle 11 C11-5).
A device name SHALL be one line as the person reads it everywhere (the approval page, the Devices page, `align
login`): at `authorize` every run of control characters (C0, DEL and C1) and whitespace, line and paragraph
separators and the blank fillers that render as nothing (Hangul fillers U+115F, U+1160, U+3164, U+FFA0 and the Braille
blank U+2800) included, SHALL become one space, every invisible format character (Unicode general category Cf, by
property rather than a list: bidirectional embeddings, overrides and isolates, left-to-right, right-to-left and Arabic
letter marks, zero-width spaces, the zero-width non-joiner, word joiners and invisible operators, the byte order mark,
the Mongolian vowel separator, soft hyphens and language tags) and any lone surrogate SHALL be dropped, and the ends
trimmed, before the limit applies. The only Cf characters kept SHALL be those an emoji is made of: a zero-width joiner
(U+200D) right after an Extended_Pictographic character (optionally followed by a variation selector U+FE0E or U+FE0F
or a skin-tone modifier U+1F3FB to U+1F3FF) and right before another, as in `👩‍💻`, and a run of tag characters U+E0020
to U+E007E ended by the cancel tag U+E007F right after an Extended_Pictographic character (optionally followed by
U+FE0F), as in a subdivision flag; a joiner between letters, or a tag character anywhere else, is dropped. The limit
SHALL count the characters a person reads (extended grapheme clusters: `👩‍💻` or a flag is one), at most 100, never
UTF-16 units (`device_name is too long (max 100 characters)`); each character SHALL carry at most 6 combining marks
(every grapheme extender, not only Unicode category M: half-width voiced sound marks such as U+FF9E and emoji
skin-tone modifiers count too, a zero-width joiner does not; enough for decomposed Vietnamese, Devanagari and Tibetan
clusters, an emoji's variation selectors and keycap, a family's skin tones and a subdivision flag's tags), so a
character built of tens or hundreds of combining marks, which would draw over the page around it, is refused
(`device_name has a character with too many accents or marks on it (at most 6 on one character)`), and SHALL be built
of at most 16 code points (the longest emoji, a kiss with two skin tones, is 10), so a chain of emoji joined into one
character is refused (`device_name has a character joined from too many parts (at most 16 in one character)`)
(E2E-WEB cycle 10 C10-3). These limits bound a name; they do not guarantee its width: a character of up to 16 parts none
of which is an extender (`ก` with 15 × `ำ`, 15 Malayalam dot rephs before `ക`, 16 Hangul initial jamo) is accepted and
can draw wide, and every page that shows a device name wraps and clips it so the page never scrolls sideways
(`interface` "Device approval screen"; E2E-WEB cycle 11 W4); and the name SHALL also be at most 1600 bytes of UTF-8, which only long emoji sequences reach, refused in
words the person can act on rather than a byte count (`device_name is too long to store: emoji such as families and
flags take much more room than letters, so use fewer of them`); a name with nothing left, or with nothing but
combining marks and spaces (a variation selector such as U+FE0F or the combining grapheme joiner U+034F alone, or an
accent with no letter under it, which render as nothing, as `align login` refuses locally: E2E-AGENT cycle 12, section
6), SHALL be 400 `device_name is required`. `align login` SHALL show such a refusal as `align: the device name was refused: it <reason>. Pass another
with \`align login --name <name>\`.`
A device that revokes itself because a newer pairing on the same machine replaced it (`DELETE
/api/v2/devices/self?replaced_by=<device id>`) SHALL pass its name on, whatever that name is: when the named device is
the same person's and live, is named `<base> (<n>)`, the revoked device's name is `<base>` or `<base> (<m>)` with m
smaller than n (the plain name counting as 1), and no other live device of the person has the revoked device's name
once it is revoked, the named device SHALL take that name in the same transaction. Two logins approved together on one
machine (the second named while the first's device was live, then replacing it) so end with the name the machine had:
the plain name, never `<name> (2)` next to no `<name>`, and `<name> (2)` (another machine holding `<name>`), never
`<name> (3)` next to no `<name> (2)`. Another person's device, a name still taken, a replacement that asked for another
name, or one already named better than the revoked device is left as it is. Only a number added to tell the name apart
from a live device is passed back: a replacement whose name is exactly the name its pairing asked for (`align login
--name "<name> (5)"`, or the agent's default), which its approval page showed, SHALL keep it.

#### Scenario: A suffixed machine keeps its name through two logins at once

- **WHEN** a person's device `pass mac (2)` (their other machine is `pass mac`) revokes itself naming their live `pass mac (3)` as its replacement; `pass mac (5)` names their `work mac (2)`; and `pass mac (6)` names their `pass mac (4)` (`scripts/test-v2.mjs` "device (E2E-AGENT cycle 8 C8-2): ...")
- **THEN** each revoke is 204, `pass mac (3)` becomes `pass mac (2)` and `pass mac` stays, while `work mac (2)` and `pass mac (4)` keep their names

#### Scenario: Two logins on a numbered machine approved at the same moment

- **WHEN** a person's live devices are `sim mac` and `sim mac (5)`, two pairings asking for `sim mac` are approved at once and both token polls name `sim mac (5)` in `replaces` at once, and then, as the agents do, `sim mac (5)` revokes itself naming the first new device while the first revokes itself naming the second (`scripts/test-v2.mjs` "device (E2E-AGENT cycle 11 C11-5): ...")
- **THEN** both new devices are stored as `sim mac (5)`, never `sim mac (2)`, both revokes are 204, and the person's live devices are `sim mac` and the second new device, `sim mac (5)`

#### Scenario: A re-login on a suffixed machine keeps its name when a lower number is free

- **WHEN** a person has live devices `gap mac` and `gap mac (3)` (`gap mac (2)` revoked), a pairing asking for `gap mac` is approved, its token poll names the `gap mac (3)` device in `replaces`, and that device then revokes itself naming the new one (`scripts/test-v2.mjs` "device (E2E-WEB cycle 9 C9-1): ...")
- **THEN** the approval answers `gap mac (2)` with `same_name` `["gap mac", "gap mac (3)"]`, and the new device is stored as `gap mac (3)` and keeps it after the revoke

#### Scenario: A device name with a tower of combining marks or too many long emoji

- **WHEN** a device authorizes with `a` plus 700 combining acute accents (1,401 bytes), with `a` plus 7, with decomposed Vietnamese, a Devanagari conjunct, a keycap emoji and `a` plus 6 marks, and with 100 family emoji (`scripts/test-v2.mjs` "C9-3 (E2E-WEB cycle 9): ..." and "W6 (E2E-WEB cycle 8) and W5 (E2E-WEB cycle 9): ..."; the CLI in test `findings10` "a refused device name")
- **THEN** the first two are 400 `device_name has a character with too many accents or marks on it (at most 6 on one character)`, the third is accepted, the last is 400 `device_name is too long to store: emoji such as families and flags take much more room than letters, so use fewer of them`, and `align login --name` with such a name exits 2 saying why and how to pass another

#### Scenario: Grapheme extenders and joined parts in a device name

- **WHEN** a device authorizes with `ｶ` plus 150 × U+FF9E, with `👋` plus 50 skin-tone modifiers, with 21 women joined by zero-width joiners, and with a kiss with two skin tones, a family with four, the Scotland flag and `ｶﾞ` (`scripts/test-v2.mjs` "C10-3 (E2E-WEB cycle 10): ...")
- **THEN** the first two are 400 `device_name has a character with too many accents or marks on it (at most 6 on one character)`, the third is 400 `device_name has a character joined from too many parts (at most 16 in one character)`, and the last is accepted

#### Scenario: A name asked for is kept when it replaces a live pairing

- **WHEN** a person's machine is `ask mac (2)` (their other machine is `ask mac`), a pairing asks for `ask mac (5)` and replaces it, and the old device revokes itself naming it; and a pairing that asked for `auto mac` is approved as `auto mac (3)` (`auto mac` and `auto mac (2)` live) and replaces `auto mac (2)` (`scripts/test-v2.mjs` "device (E2E-AGENT cycle 9 C9-4): ...")
- **THEN** the approval answers `ask mac (5)` and the device keeps `ask mac (5)`, while the `auto mac (3)` device takes `auto mac (2)`

#### Scenario: Emoji in a device name

- **WHEN** a device asks to be named `👩‍💻 dev 🏴󠁧󠁢󠁳󠁣󠁴󠁿 a<ZWJ>b<U+E0041><U+3164>c`, then `👩‍💻` 100 times, `💻` 101 times, and `a` followed by 900 combining acute accents (`scripts/test-v2.mjs` "W5 (E2E-WEB cycle 8): ..." and "W6 (E2E-WEB cycle 8): ...")
- **THEN** the first is stored as `👩‍💻 dev 🏴󠁧󠁢󠁳󠁣󠁴󠁿 ab c` (the emoji whole, the joiner between letters and the lone tag dropped, the filler a space), the second is accepted, the third is 400 `device_name is too long (max 100 characters)` and the fourth 400 `device_name is too long (max 1600 bytes)`

#### Scenario: A replaced device passes its name on

- **WHEN** a person's device `race mac` revokes itself naming their live `race mac (2)` as its replacement; a device of theirs names another person's `race mac (3)`; and one names their `race mac (4)` while `race mac` is taken (`scripts/test-v2.mjs` "device (E2E-AGENT cycle 6): a self-revoke naming the device that replaced it ...")
- **THEN** each revoke is 204, `race mac (2)` becomes `race mac`, and the other two keep their names

#### Scenario: Starting a pairing

- **WHEN** the CLI POSTs `/api/v2/device/authorize`
- **THEN** the response is `{device_code, user_code:"XXXX-XXXX", verification_uri:"<origin>/app/device", expires_in:600, interval:5}`, where the user code uses only the letters `BCDFGHJKLMNPQRSTVWXZ`; more than 10 requests per client per hour get 429 `rate_limited` with `retry_after` (seconds, also sent as `Retry-After`) and a message that says how long to wait: in Mode L, where every pairing on the computer is one client, `Align on this computer has started 10 device pairings in the last hour, its limit for everyone who pairs here. Try again in <n> minutes, or restart Align to clear it.`, and when hosted `Too many device pairings were started from this network in the last hour (the limit is 10). Try again in <n> minutes.` (`scripts/test-v2.mjs` "device: authorize is limited to 10 per hour per client ...")

#### Scenario: A device name with control characters

- **WHEN** a pairing is started with the name `"  nl\nhere\t\u0007x \u202e "`, and another with only `"\n\t\u0000\u200b"` (`scripts/test-v2.mjs` "Z4: a device name ...")
- **THEN** the first is stored (and so shown on the approval page) as `nl here x`; the second is 400 `device_name is required` and starts no pairing

#### Scenario: Invisible format characters in a device name

- **WHEN** a pairing is started with a name holding U+061C ARABIC LETTER MARK, U+2066 to U+2069, U+202A to U+202E, U+200B to U+200F, U+2060 to U+2064, U+FEFF, U+180E and U+00AD between its letters, and another with only those characters and spaces (`scripts/test-v2.mjs` "W3: ...")
- **THEN** the first is stored with every one of them dropped and its letters kept; the second is 400 `device_name is required`

#### Scenario: A device name of marks alone

- **WHEN** a pairing is started with a name of only U+FE0F, only U+034F, those with spaces and a zero-width space, or two U+0301 accents with no letter (`scripts/test-v2.mjs` "c12 device name (E2E-AGENT cycle 12, section 6): ...")
- **THEN** each is 400 `device_name is required` and starts no pairing, while a mark on a letter (decomposed Vietnamese, a keycap emoji) is kept as before

#### Scenario: A second device of one name

- **WHEN** a person with a live device named `reuse test` pairs another device with that name (`scripts/test-v2.mjs` "device (E2E-AGENT cycle 5): a new pairing named as one of the person's live devices ...")
- **THEN** the new device is named `reuse test (2)`, also when its poll names another person's device as the one it replaces

#### Scenario: The name is decided at approval

- **WHEN** a person with a live device named `reuse test` approves a pairing of that name; and approves two pairings named `twin approval` one after the other, whose devices then poll the second first (`scripts/test-v2.mjs` "W4 (E2E-WEB cycle 7): ..." and "W4: two pairings of one name approved together ...")
- **THEN** the first approval answers `{state:"approved", device_name:"reuse test (2)", asked_as:"reuse test"}` and the device is `reuse test (2)`; the two others answer `twin approval` and `twin approval (2)`, and each device keeps the name its approval answered

#### Scenario: A re-login keeps its name

- **WHEN** a person with a live device named `Una's MacBook` pairs another of that name whose token poll names the live one in `replaces`, after a poll with a malformed `replaces` (`scripts/test-v2.mjs` "device (E2E-AGENT cycle 5): a token poll naming the device it replaces ..."; against the real CLI in `scripts/test-agent-live.mjs` "re-login (E2E-AGENT cycle 5) ...")
- **THEN** the malformed poll is 400 and the new device is named `Una's MacBook`

#### Scenario: Polling before and after a decision

- **WHEN** a device polls with `grant_type` `urn:ietf:params:oauth:grant-type:device_code` and its `device_code`
- **THEN** a pending code answers 400 `authorization_pending`, a denied code 400 `access_denied`, an expired (10-minute) code 400 `expired_token`, an unknown device code 400 `invalid_grant`, another `grant_type` 400 `unsupported_grant_type`, and a poll sooner than the interval 400 `slow_down` with 5 seconds added to the interval

#### Scenario: Tokens once

- **WHEN** a device polls an approved code
- **THEN** the response is `{device_id, access_token:"alnd_…", expires_in:3600, refresh_token:"alnr_…", user:{id, name, email}}` with grants for the approved workspaces the person still belongs to, and once any of it has been used the next poll gets 400 `expired_token`; only SHA-256 hashes of the tokens are stored

#### Scenario: The answer to an approved code is lost

- **WHEN** the server answered 200 and the device, which never got that answer (a timeout, a dropped connection), polls the same code again before it expires, once or more often (test `scripts/test-v2.mjs` "device: a poll whose answer was lost ...")
- **THEN** it gets the same `device_id` with a new token pair, no second device is made, the pair that never arrived stops working (its refresh token counts as rotated, so presenting it revokes the device) and one `device.pairing_retried` audit row is written each time
- **AND WHEN** the device has used its access token or refreshed, or is revoked, or the code's 10 minutes are over, **THEN** the poll gets 400 `expired_token`

### Requirement: Device approval, refresh and revocation

The server SHALL let a signed-in person look up a pending code on `GET /api/v2/device/requests/{code}`, approve it for
workspaces they belong to on `POST /api/v2/device/approve {user_code, workspace_ids}` or deny it on
`POST /api/v2/device/deny {user_code}`, rotate refresh tokens on `POST /api/v2/device/refresh` only with an Ed25519
signature from the paired key, and revoke a device on `DELETE /api/v2/devices/self` (its own token) or
`DELETE /api/v2/devices/{id}` (its owner's browser session). Presenting a refresh token that was already rotated SHALL
revoke the whole device, with one exception for a device whose answer was lost: a retry of the device's latest
rotation, signed anew with a `ts` later than the last request accepted for that token (the server keeps that `ts` with
the rotated token), while the pair issued last is still unused (its refresh token not rotated, its access token never
presented: the server records an access token's first use), SHALL retire that pair, issue a new one and write a
`device.refresh_retried` audit row, leaving the device paired. It holds however long after the rotation the retry comes
(a computer closed on the lost answer retries when it is opened) and however often an answer is lost, until the token
itself expires (401, revoking nothing). The refresh token of a retired pair counts as rotated, so presenting it
revokes the device. A byte-identical replay of an accepted request and a retry signed no later than it revoke the
device. A refresh whose signature is valid but whose `ts` is more
than 5 minutes off the server's clock SHALL be answered 400 `clock_skew` with the message `This device's clock is <n>
minutes ahead of|behind the server's` and `server_time`, rotating nothing and leaving the device paired (the window
is unchanged, so a captured signed message still expires within 5 minutes). A refused refresh SHALL say why when
that is safe to say, as `reason` beside `invalid_grant`: `unknown_device` for a device id the server does not know
(only deleting an account deletes devices), and, for a correctly signed refresh of a revoked device, its revocation
reason (`revoked_on_web`, `signed_out_everywhere`, `logout`, `refresh_reuse`); a badly signed one gets no `reason`.
`GET /api/v2/devices` SHALL also answer a device's own token, with the same list plus `current: true` on that device,
so `align login` can name the person's other paired devices. Revoking a device, for any reason
(logout, its owner on the web, signing out everywhere, refresh-token reuse), SHALL in the same transaction end each of
its sessions that is not stopped: close its open spending period, clear its governing goal, set it `stopped` with
`ended_reason` `device_signed_out`, keeping its history, and expire the request targets still waiting on it.

#### Scenario: Approving a code

- **WHEN** a person with a recent sign-in approves a pending, unexpired code (in any letter case, with or without the hyphen)
- **THEN** the response is `{state:"approved"}`; an empty `workspace_ids` is 400 `Choose at least one workspace for this device`, a `workspace_ids` that is not a list of workspace ids is 400 "This approval doesn't say which of your workspaces the device may use, so nothing was approved. Tick your workspaces again." and one of more than 50 is 400 "One approval can give a device at most 50 workspaces, so nothing was approved. Tick fewer workspaces.", never a field's name (`scripts/test-v2.mjs` "c12 W3 (E2E-WEB cycle 12): ..."), a workspace they are not a member of or an unknown, expired or decided code 404, and more than 20 lookups, or more than 20 decisions, per person in 10 minutes 429 `rate_limited`

#### Scenario: Refresh token reuse

- **WHEN** a device presents, with a valid signature, a refresh token that was already rotated, and it is not a retry as below (a byte-identical replay of the rotating request or a retry signed no later than it, a token whose new refresh or access token was already used, or the refresh token of a pair that a retry replaced: `scripts/test-v2.mjs` "refresh (LIM-2441 H7a): a byte-identical replay ...")
- **THEN** the server responds 401 `invalid_grant` and revokes the whole device; a bad signature, an expired token or a revoked device also get 401 `invalid_grant`, a correctly signed refresh of the revoked device with `reason` `refresh_reuse`, a badly signed one with no `reason`, and an unknown device id with `reason` `unknown_device` (`scripts/test-v2.mjs` "refresh: reusing an old refresh token revokes the device ...")

#### Scenario: Retrying a refresh whose answer was lost

- **WHEN** a device presents again, a second or a day later, the refresh token it rotated last, signed anew with a later `ts`, and neither token of the newest pair has been used
- **THEN** the server responds 200 with a new pair, the unused pair's access token is dead, the device stays paired and one `device.refresh_retried` audit row is written for each retry (`scripts/test-v2.mjs` "refresh (LIM-2441 H7a): retrying the latest rotation while its new pair is unused ...", "refresh (LIM-2441 H7a): a retry a day after the rotation ...", "refresh (LIM-2441 H7a): any other reuse still revokes ...")

#### Scenario: A device clock that is off

- **WHEN** a device signs a refresh correctly with a timestamp 6 minutes behind, or 10 minutes ahead of, the server's clock, and another with that timestamp but a bad signature (`scripts/test-v2.mjs` "refresh (E2E-AGENT B3) ...")
- **THEN** the first two get 400 `clock_skew` saying `6 minutes behind` and `10 minutes ahead of` with the server's `server_time`, the device's access token keeps working and the same refresh token still refreshes afterwards; the badly signed one gets 401 `invalid_grant`

#### Scenario: Revoking a device

- **WHEN** a device calls `DELETE /api/v2/devices/self`, or its owner calls `DELETE /api/v2/devices/{id}` from the browser
- **THEN** the server responds 204, every token of that device stops working, and the audit records `device.revoked` with the person as actor; another person's device id is 404

#### Scenario: Revoking a device ends its sessions

- **WHEN** a device with a shared, stopped session logs out (`scripts/test-v2.mjs` "sessions (E2E-AGENT B4/G2) ...")
- **THEN** the session is `stopped` with `ended_reason` `device_signed_out` and no open spending period, a workspace owner's list of everyone's sessions no longer shows it, and the person's own list does, with `ended_reason`

### Requirement: Shared session ownership

The server SHALL accept a shared session on `PUT /api/v2/workspaces/{ws}/sessions/{key} {harness, repo_key,
repo_alias?, started_at}` only from a device granted that workspace (members and owners, never viewers), keep
every session private to the device and person that shared it, let that person stop sharing on
`POST .../sessions/{key}/stop-sharing` or hard-delete the history on `DELETE .../sessions/{key}`, and list sessions on
`GET /api/v2/workspaces/{ws}/sessions` as `{mine, all}`. A `title` from an older client SHALL be accepted and never
stored. The hard delete SHALL be allowed to the person on the web and
from any of their live paired devices granted the workspace, not only the device that shared it (a re-pair would
otherwise strand the history where only the web could delete it), and SHALL be audited `session.history_deleted` with
the person as actor and, from a device, the device that did it as the object. A deleted session SHALL leave a marker
holding only its workspace, when, and a hash of the person who shared it and its key (never either one); while the
marker lasts (13 months, "Data retention"), deleting it again SHALL answer 410 `history_deleted` to that person (from
the web or any of their devices granted the workspace), so a deletion queued on a device while the history was deleted
on the web is done, and 404 to anyone else; every other call on the session (its
spending periods, usage, stop-sharing) stays with the device that shared it, and another person's device gets 404. A session that ended because its device was revoked
(`ended_reason` `device_signed_out`) SHALL be shared again by a `PUT` from another device of the same person with the
same harness and repo key (its device, state `shared`, `stopped_at` and `ended_reason` cleared, its stop flag kept,
audited `session.shared_again`, its file names off until its person turns them on again in the browser), and so SHALL one that ended because its person left the workspace (`member_removed`),
from any device of theirs once they are a member again, unless its person stopped sharing it since: stop-sharing SHALL
clear `ended_reason`, so a session that had ended is then their stop like any other (its refusals carry `ended_reason:
null`, and it is never shared again); any other stopped session stays 409 `sharing_stopped`, to the
device that shared it and to the person's other devices alike (never a 404 that reads as another device holding it),
and another person's device still gets 404. A `started_at` more than 5 minutes ahead of the server's clock SHALL be
answered 400 `clock_skew` with the message `started_at is <n> minutes ahead of the server's clock; this device's clock
is off` and `server_time`.

#### Scenario: Sharing

- **WHEN** a device PUTs a new session key with canonical `harness` (`claude-code`, `codex`, `antigravity`, `cursor`, `gemini-cli`, or `opencode`, with legacy aliases normalized by migration 39) and a 43-character base64url `repo_key`
- **THEN** the response is `{session_key, state:"shared", current_epoch:null}`; the same key with another harness or repo is 409 `session_conflict`, a stopped session 409 `sharing_stopped`, and a key shared by another person or device 404

#### Scenario: Sharing again after the device signed out

- **WHEN** a person's device was revoked while it shared a stopped session, another person's device PUTs that key, and then the person's newly paired device does (`scripts/test-v2.mjs` "sessions (E2E-AGENT B4/G2) ...")
- **THEN** the other person's device gets 404, the person's new device gets `{state:"shared"}` and owns the session, which is still stopped, and a resume from the web reaches the new device

#### Scenario: Deleting from another of the person's devices

- **WHEN** one of a person's devices shared a session with usage, and later another of their live devices, then another person's device, deletes it; and the person's other device re-shares a session its person stopped sharing (`scripts/test-v2.mjs` "sessions (E2E-AGENT cycle 4 C4-1) ..." and "sessions (E2E-AGENT cycle 4 C4-8) ...")
- **THEN** the other person's device gets 404, the person's other device gets 204, the session and its usage are gone, the audit row `session.history_deleted` names the person and that device, uploads from it to a session it did not share stay 404, and the re-share gets 409 `sharing_stopped`

#### Scenario: Deleting history that is already deleted

- **WHEN** a person's device, then the person on the web, delete again a history already deleted, and the workspace owner deletes it again too (`scripts/test-v2.mjs` "delete (E2E-AGENT cycle 5): deleting history that is already deleted ...")
- **THEN** the person gets 410 `history_deleted` both times and the owner 404, and no row of the v2 tables holds the deleted session's key

#### Scenario: Stop sharing and delete

- **WHEN** the session's person stops sharing, then deletes it
- **THEN** stop-sharing returns `{session_key, state:"stopped"}`, ends the open spending period and refuses later uploads with 409 `sharing_stopped`; the delete returns 204 and removes the session, its spending periods, usage, directive deliveries and receipts, so spend totals change

#### Scenario: Stopping a session that had ended

- **WHEN** a member's session ends `member_removed` when they are removed, they are let back in and their device is given the workspace again, and they stop sharing the session on the web (the Agents page's **Stop sharing for good**, `interface` "Agents page") (`scripts/test-v2.mjs` "sessions (E2E-AGENT cycle 6): a person who stops sharing on the web a session that had ended member_removed ..." and "W8 (ui): ...")
- **THEN** the session is `stopped` with no `ended_reason`, its device's usage is refused 409 `sharing_stopped` with `ended_reason: null`, and its device's `PUT` is 409 `sharing_stopped`

#### Scenario: Session list

- **WHEN** a member calls `GET .../sessions`
- **THEN** `mine` lists their own sessions in full (state, `ended_reason`, current spending period with its origin and goal, governing goal, stop status, conflicts and token totals, and `device`: the machine that shared it as `{id, name, signed_out, has_workspace}`, whether it signed out of Align and whether it has this workspace now, or null when no device is left, so the Agents page can say how to share an ended session again). If there is no current spending period, `last_epoch` is `{origin}` from the most recent spending period if there is one, and is null otherwise. `all` is null except for workspace owners, for whom it lists every non-stopped session's key, alias, owner, harness, `started_at`, state, `origin` of the current or most recent closed spending period and `origin_scope` ("current", "last", or null when no spending period exists), and stop status, never the binding's goal or directive, the session's title or usage (`scripts/test-v2.mjs` "W3: the owner's list of everyone's sessions carries each session's started_at ...")

#### Scenario: A long session list

- **WHEN** a person calls `GET .../sessions?limit=2` with three sessions of their own shared (`scripts/test-server-load.mjs`, "the session list can be cut to the newest, and says how many there are")
- **THEN** `mine` is the newest two by `started_at` and `mine_total` is 3; for a workspace owner `all` is cut the same way with `all_total`, which is null when `all` is null. Without `limit` both lists are complete, and a `limit` that is not a whole number from 1 is 400

### Requirement: The Agents page's list

`GET /api/v2/workspaces/{ws}/agents` (browser session) SHALL return the sessions of `GET .../sessions` that the caller may see, the one last heard from first, for the web's Agents page (`interface` "Agents page"): their own, and for a workspace owner everyone's non-stopped ones. Each row SHALL have its person, app and folder, its goal (`{id: null, title: null, private: true}` for one the caller can't read) and how it was chosen, the goal version it has and how far the newest one got, when Align last heard from it, whether that is within 15 minutes, how far the goal's hold got to it, its latest stop or resume with who and why, and whether its app lets Align block a tool. A row of the caller's own SHALL also have what `mine` says about it; another person's SHALL never have a title, usage, earlier goals or a budget. `q`, `person`, `goal` (an id or `none`), `app` and `state` narrow the list, `limit` (1 to 500, default 50) cuts it, and the sessions not heard from in a day are counted in `older_total` and listed only with `older` (0 to 500, default 0). An unknown `state`, or a number outside its range, SHALL be 400.

#### Scenario: Who sees which rows

- **WHEN** a workspace owner, a member and a viewer read the list while a member runs an agent on their own private goal (`scripts/test-agents-pages.mjs`, part "which agent is which")
- **THEN** the owner gets everyone's rows, with the private goal unnamed and without titles or usage; the member and the viewer get only their own

### Requirement: Session owners can read earlier bindings

The signed-in session owner SHALL receive `earlier_bindings` on their own session list items, newest first
with later-recorded spending periods first on ties. Each closed binding SHALL show only its readable goal label (or the
same redaction as a current binding's goal label), recorded origin, start and end. A binding made without a goal SHALL
remain distinct from an unreadable goal. `all` SHALL keep its existing visibility and fields. Deleting or
rolling up a session's history also removes these bindings.

#### Scenario: Someone else owns the workspace

- **WHEN** a workspace owner reads the Sessions list and a different person owns a session with closed bindings
- **THEN** only the person who owns the session sees its closed bindings, and no earlier goal identifier or label from that session is returned to the workspace owner

### Requirement: Binding spending periods

The server SHALL let the sharing device open a binding spending period on `POST .../sessions/{key}/epochs {epoch_id, goal_id,
starts_at, root_turn?, cause, origin?}`, closing the previous spending period at `starts_at`, only toward a goal the person has authority
to bind (as defined in `goals-and-proposals`). A `starts_at` more than 5 minutes ahead of the server's clock SHALL be
answered 400 `clock_skew` (`starts_at is <n> minutes ahead of the server's clock; this device's clock is off`, with
`server_time`), never a bare `bad_request`. The device SHALL say which version of the goal the session's agent has been
given so far (`in_context`, null for none). The period SHALL then record that version, and when it is not the goal's
current one the server SHALL send the session the current one (a `goal_version` directive), and no page SHALL say that the
agent has it before the receipt says so. A device that does not say it (an older CLI) gets the goal's current version. A
session whose stored `started_at` lies in the future on the server's clock
(it came from a device clock that ran ahead) SHALL take a spending period that starts before it, and that spending period SHALL move the
session's `started_at` back to its own `starts_at` in the same transaction, so a corrected clock need not wait for real
time to catch up.

#### Scenario: Opening a spending period

- **WHEN** a device POSTs `{epoch_id:"ep_…", goal_id|null, starts_at, cause:"manual"|"directive:<dir id>"}`
- **THEN** the response is `{epoch_id, goal_id, goal_version_at_start, starts_at, ends_at:null, origin}` and the previous spending period ends at `starts_at`; the session becomes `shared` again if it was suspended

#### Scenario: A session shared before its agent was told the goal

- **WHEN** a session is shared from a terminal toward a goal at version 2 and its agent has been given nothing yet (`in_context: null`), or version 1 (tests `version-told`; `scripts/test-agent-live.mjs` "version: a session shared from a terminal ...")
- **THEN** the goal page does not count it among the agents that have version 2, the session's next prompt tells it version 2, and after that receipt the page does

#### Scenario: Spending period refusals

- **WHEN** `starts_at` is before the open spending period's start or the last spending period's end, `starts_at` is more than 5 minutes ahead or before the session started, the goal cannot be bound, the goal is not active, `cause` names a directive not sent to this session, or sharing stopped
- **THEN** the server responds 409 `epoch_overlap`, 400 `clock_skew` or 400, 403 `alignment_required`, 409 `goal_not_active`, 400, or 409 `sharing_stopped` respectively

#### Scenario: Retrying a spending period id

- **WHEN** the sharing device retries a spending period id for a session still accepting spending periods
- **THEN** for a valid request, a change to the normalized `goal_id`, `starts_at`, `root_turn` or `cause` returns 409 `epoch_conflict`. With those fields unchanged, the server returns the stored spending period if the sent origin matches the stored origin, the stored origin is null, or the server would store null for the retry. The server would store null for an omitted or explicit null origin or a known origin it cannot confirm. A different known origin that the server can confirm conflicts with a stored non-null origin and returns 409 `epoch_conflict`. An unknown origin returns 400. Retries preserve the stored origin, authority, alignment, goal version and end time.

#### Scenario: Switch request acceptance recorded after the spending period opens

- **WHEN** a device opens a spending period with `switch_request` before the developer's acceptance is recorded, then retries the same request after the acceptance is recorded
- **THEN** the retry returns 200 with the stored spending period and its null origin

#### Scenario: Switch request acceptance unavailable after the spending period opens

- **WHEN** a device opens a spending period with `switch_request` while the developer's acceptance is recorded, then retries the same request when the server can no longer confirm the acceptance and the cause is still valid
- **THEN** the retry returns 200 with the stored spending period and its `switch_request` origin

### Requirement: Binding spending period origin

The server SHALL store and return `origin` with the spending period, alongside the existing cause and authority. It accepts
`hand`, `folder_rule`, `anchor_hint`, `alignment`, `switch_request`, `past_import`, `suggested_agent`, `suggested_model`,
`suggested_rule` or null. Omitted origin and spending periods stored before origin was recorded have null origin. Suggestion
origins record a developer’s confirmation. The server receives no candidate list, suggestion input or feedback.
Migration 33 SHALL preserve existing spending periods, their bindings and dependent records while adding the local
suggestion origin and workspace decision service setting.

#### Scenario: Recording an origin

- **WHEN** a device opens an spending period with a non-null origin
- **THEN** the server records `alignment` for a `directive:<id>` cause naming the `binding_changed` for that session and goal, issued by an approved `work_toward`. It records `switch_request` for a cause naming a `switch_goal` request to that session and goal which its developer accepted. It records the other known origins with a `manual` cause. An spending period without a goal records null for each of the three suggestion origins. If a known origin cannot be confirmed, a valid spending period still returns 200 with origin null and can receive usage. An unknown origin returns 400. Every cause must be `manual` or name a directive sent to this session, including on retries.

#### Scenario: A device clock that ran ahead

- **WHEN** a device shares one session with a `started_at` 10 minutes ahead, another 4 minutes ahead, opens a spending period on the second 10 minutes ahead, then one at the server's now (`scripts/test-v2.mjs` "sessions (E2E-AGENT cycle 2 N2): ...")
- **THEN** the first `PUT` and the first spending period get 400 `clock_skew` naming the field with `server_time`, the second `PUT` is accepted, and the spending period at now opens and moves the session's `started_at` to its `starts_at`

### Requirement: Usage upload

The server SHALL accept usage from the sharing device on `POST .../sessions/{key}/usage {rows}` (at most 500 rows and
256 KB), store each row once by its `request_key`, and never overwrite a stored row. A row whose `ts` is at or after
the end of the spending period it names, at a time no spending period of the session covers (its share had ended, by a stop, a removal or a
revoked device, and the session was shared again only later), was made while the session was not shared: it SHALL be a
conflict, counted on the session and never stored, so a re-share never brings in the gap. A row from after its spending period
ended while a later spending period of the session was open is the tail of a turn that started in its spending period, and is stored. A
row whose `ts` is before the start of the spending period it names was not made in that spending period (from the gap, naming the spending period of
the re-share, say, or from before the session was first shared): it SHALL be a conflict too, counted and never stored.
So SHALL a row whose `ts` is more than 5 minutes ahead of the server's clock, while the other rows of its batch are stored.
A row SHALL hold at most 1,000,000,000 of each kind of token and an estimate of at most one million US dollars, far more than
one request can use; a batch with a row over either is 400 `bad_request` naming the row. Totals SHALL stay readable even
where rows stored before this limit add up to more than a JavaScript number holds exactly: they are then approximate.
A person who became a viewer SHALL open no new spending period (403 `read_only`), and their devices' rows dated at or
after that role change SHALL be conflicts, never stored; rows from before it, made while they were a member, are stored.
The moment is their latest `member.role_changed` in the audit trail; once that row is past its 12 months, none of a
viewer's rows are stored. Repeating a spending period that is already stored returns it unchanged.
Usage or a spending period for a stopped session SHALL be refused 409 `sharing_stopped` with `ended_reason`: `member_removed` when
its sharing ended because its person was removed from the workspace or left it (they may be a member again, and their
device that never saw the ending can then share it again), `device_signed_out` when its device signed out, and `null`
when its person stopped sharing it, so the device words the refusal as what its user can do.

#### Scenario: Why a stopped session's usage is refused

- **WHEN** a session's person stops sharing it and its device uploads usage and opens a spending period; and a session that ended when its person was removed is uploaded to by its own device once they are back and it has the workspace again (`scripts/test-v2.mjs` "stop sharing (E2E-AGENT cycle 6 C6-3) ..." and "usage (E2E-AGENT cycle 6 C6-3) ...")
- **THEN** the first two answers are 409 `sharing_stopped` with `ended_reason: null`, and the last 409 `sharing_stopped` with `ended_reason: "member_removed"`

#### Scenario: Usage batch

- **WHEN** a device POSTs rows for its session
- **THEN** the response is `{accepted, duplicates, conflicts, refused}`, where a repeated `request_key` with identical values is a duplicate, and one with other values or a row for a spending period this session does not have is a conflict that is counted on the session and never stored; `refused` lists the `request_key` of each conflict that was not stored (an unknown spending period, made while the session was not shared, or dated before its spending period started or after its person became a viewer), so the device counts it as not shared, never a key stored earlier with other values

#### Scenario: Usage from while a session was not shared

- **WHEN** a member's session ends when they are removed, they are let back in, their device shares it again with a new spending period starting 2 seconds after the old one ended, and uploads rows naming the old spending period from 1 second before its end, 1 second after it and 2.5 seconds after it, and one naming the new spending period from 2.5 seconds after (`scripts/test-v2.mjs` "usage (C5-1): a row naming a spending period that ended ...")
- **THEN** the response is `{accepted: 3, conflicts: 1}` with `refused` naming the gap row's key (`scripts/test-v2.mjs` "usage (E2E-AGENT cycle 6): the answer names the conflicts it did not store ..."), the session's conflicts grow by one, and only the row from the gap is not stored

#### Scenario: Usage from before its spending period started

- **WHEN** after such a re-share the device uploads a row naming the new spending period from the gap (1 second after the old spending period ended, before the new one started), one naming the old spending period from before it started, and one naming the new spending period from after it started (`scripts/test-v2.mjs` "Z7: a usage row dated before the start of the epoch it names ...")
- **THEN** the response is `{accepted: 1, conflicts: 2}` with `refused` naming the first two rows' keys, the session's conflicts grow by two, and only the last row is stored

#### Scenario: Usage dated in the future

- **WHEN** a device uploads one row dated 10 minutes ahead of the server's clock, one dated 4 minutes ahead and one dated now (`scripts/test-server-load.mjs`, "a usage row dated ahead counts when it came")
- **THEN** the response is `{accepted: 3, conflicts: 0}`, the first row is stored with the time the server received it and the others with their own, and sending the first row again is a duplicate

#### Scenario: A row no request could produce

- **WHEN** a device uploads a row with 9,007,199,254,740,991 input tokens (`scripts/test-server-load.mjs`, "a token count no request could use is refused")
- **THEN** the server responds 400 `bad_request` (`rows[0]: input is too large (at most 1000000000)`) and stores nothing

#### Scenario: A member made a viewer keeps sharing from their device

- **WHEN** an owner makes a member a viewer, and the member's device then uploads one row from before the change and one from after it, and opens a new spending period (`scripts/test-server-load.mjs`, "a member made a viewer adds nothing from then on")
- **THEN** the first row is stored, the second is in `refused`, and the spending period is refused 403 `read_only`

#### Scenario: Oversized batch

- **WHEN** a batch has 501 rows, or its body exceeds 256 KB
- **THEN** the server responds 413 `too_many_rows`, or 413 `too_large`, and stores nothing

### Requirement: Spend report

The server SHALL report token usage and estimated list cost on
`GET /api/v2/workspaces/{ws}/spend?by=goal|team|session&from&to` (browser session) to every workspace member, viewers
included, counting each request under the goal of the spending period it was uploaded with and never naming a goal or session
the caller may not see.

#### Scenario: Spend by goal

- **WHEN** a member requests spend by goal
- **THEN** the response is `{by, from, to, note, total, unallocated, unpriced_requests, rows}`, `note` says costs are list-price estimates, not a bill, usage in spending periods without a goal is `unallocated`, and usage on goals the caller cannot read is one `Goals you can't see` row

#### Scenario: Spend by team and session

- **WHEN** a member requests `by=team` or `by=session`
- **THEN** team rows carry `team:{id, name}` with goals that have no team in one `Goals without a team` row, and session rows name only the caller's own sessions with everyone else's in one `Other people's sessions` row; `by=pod` is accepted as `by=team`, and another `by` or a `from` not before `to` is 400

#### Scenario: A readable goal's spend by origin

- **WHEN** a member requests `by=goal`
- **THEN** each readable goal row includes `by_origin` with `{origin, rolled_up, requests, est_list_usd_micros, unpriced_requests}` for each group of usage. Live usage uses the origin of the spending period it was uploaded with, including null. Older rolled-up days give one group per goal with `origin: null` and `rolled_up: true`. Each split sums to its goal row. `Goals you can't see` carries only the existing totals and never gives an origin split.

#### Scenario: Rolled-up spend

- **WHEN** the workspace has sessions the retention job rolled up
- **THEN** their usage counts in `total`, `unallocated` and the goal, team and private rows exactly as before, filtered by `from` and `to` by its UTC day (a day counts when its start is at or after `from` and before `to`), and `by=session` shows it as one `{kind:"rolled_up", label:"Older sessions (rolled up)"}` row; the invariant `total = rows + unallocated` still holds

Align SHALL offer no per-person spend view. Team totals can reveal one person's spend when the team has fewer than three members.

### Requirement: Monthly team spend CSV

The server SHALL export one UTC calendar month through browser-only `GET /api/v2/workspaces/{ws}/spend/export?month=YYYY-MM`. It SHALL use the shared month validator, require exactly one month from 0001-01 through 9999-12, preserve request timestamps in the half-open month and retained UTC-day totals, and return a UTF-8 CSV attachment named `align-spend-YYYY-MM.csv` with `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.
The first rows SHALL give the estimate disclaimer, UTC month and UTC generation time, then a blank row and columns `month`, `team`, `requests`, `estimated_list_cost_usd`, `unpriced_requests`, `input`, `output`, `cache_read`, `cache_write_5m`, `cache_write_1h`, `cache_write_unsplit`. Costs SHALL use six decimal places. The CSV SHALL contain exactly the on-screen team report's data rows and numeric amounts for that reader and month, as required by `budgets.md`, "Monthly CSV and spend table visibility parity". Hidden goal spend SHALL remain in its single unnamed `Goals you can't see` row. All no-goal usage SHALL remain together in `Work with no goal`, without named home-team subtotals. The separate team budget, burn, forecast, no-goal subtotal and budget history SHALL remain readable only by team members and workspace owners. `Goals without a team` SHALL appear only when the table has that row. `Work with no goal` and `Total` SHALL always exist, including as zero rows. `Total` SHALL equal all preceding data rows for every numeric column. The on-screen report SHALL preserve its existing behavior and totals.

#### Scenario: Monthly team spend CSV

- **WHEN** a signed-in workspace member, viewers included, exports a valid month
- **THEN** the attachment has the specified header and numeric columns, exactly the table's rows and amounts, one unnamed row for hidden goals, one unallocated row for all no-goal spend and an additive total, without any person's name or unreadable goal or team identifiers

#### Scenario: Export authorization and invalid month

- **WHEN** an export request has no sign-in, comes from a non-member, uses a device token, or has a missing, repeated or invalid `month` (including a day, time or month outside 01 through 12)
- **THEN** the response is respectively 401, 404, 403 or 400, matching the spend report's authorization checks before validating the month, and no CSV is returned

#### Scenario: Spreadsheet-safe team names

- **WHEN** a CSV cell begins with `=`, `+`, `-`, `@`, a tab or a carriage return, or a team name contains commas, quotes or newlines
- **THEN** a leading apostrophe neutralizes each formula-like value, every cell is quoted with embedded quotes doubled, and records end in CRLF so parsing preserves each team name as one cell

#### Scenario: Download from Spend on a phone

- **WHEN** a member or viewer opens Spend, presses **Download a month by team** and selects a month in the labelled `Export month (UTC)` control, initially the current UTC month
- **THEN** `Download team CSV` downloads that month's team report regardless of the screen's group choice, says amounts are estimates at list price and not a bill, shows a failed download as an alert on the page, and has controls at least 44 px tall with no sideways scrolling at 390 px

### Requirement: Agent time against targets

The server SHALL report agent time per goal against each goal's target share on
`GET /api/v2/workspaces/{ws}/allocation?from&to&weeks` (device token or browser session) to every workspace member,
viewers included, as `{window, weekly, steering}`. Agent time SHALL be counted in fresh tokens (input, output and the
three cache-write counts, for every model, priced or not; cache reads left out), each request under the goal of the
spending period it was uploaded with, rolled-up days by goal as in the spend report. `window` covers [`from`, `to`) (default: the
7 days before `to`, or before now) as `{from, to, total_fresh_tokens, total_est_list_usd_micros, unpriced_requests,
rows, note}`, where each row is `{kind, goal, fresh_tokens, share, target_share, gap, est_list_usd_micros,
unpriced_requests, sessions}`: one `goal` row per goal the caller can read that had usage or is active with a target
(its `share` of the total in percent to one decimal, its target while active, and `gap` = share minus target, to one
decimal, `null` without a target; the goals feed sends devices this same gap for the trailing 7 days as
`allocation.gap_7d`, so Spend's pill and the reminders to agents agree on 10 points), one unnamed `private` row for goals the caller cannot read (no target shown), and one `unallocated`
row for usage bound to no goal, so that the rows' fresh tokens add up to the total. `weekly` holds the last `weeks`
calendar weeks (default 6, 1 to 26; weeks start Monday 00:00 UTC), oldest first, each `{week_start,
total_fresh_tokens, rows:[{kind, goal, share, target_share}]}`; `steering` is `{steering, total, days:[{day, n}]}`, the
switch and how many steering lines agents reported in the window per UTC day. No person, session or private goal is
ever named. `weeks` outside 1 to 26, a time that does not parse, or `from` not before `to` SHALL be 400.

#### Scenario: Shares of fresh tokens

- **WHEN** a workspace's last 7 days hold 6,000 fresh tokens on GA (target 20), 2,000 on GB (one request unpriced), 1,000 on a member's private goal and 1,000 bound to no goal, with large cache reads on each
- **THEN** the total is 10,000 (cache reads left out, the unpriced request counted), GA's row is 60% with gap 40, the private goal is one unnamed 10% row with no target for everyone but its owner, the unbound work is a 10% row, an active goal with a target and no usage is a 0% row, and the response holds no user id or session key

### Requirement: Steering line reports

The server SHALL accept on `POST /api/v2/workspaces/{ws}/steering {events}` (device token only; workspace owners and
members) up to 100 events `{session_key, goal_id, suggested_goal_id, share, target, at}`, the steering lines this
device's shared sessions showed (see `local-agent`), and respond `{accepted, refused, server_time}`: `refused` lists
each skipped event as `{index, reason}` (`clock_skew` for one more than 5 minutes ahead of `server_time`, the server's
clock; `too_old`; `not_shared`), so a device never loses one silently. A malformed session key or goal id, a
share or target that is not a whole number from 0 to 100, an `at` that does not parse, or more than 100 events SHALL be
400 and store nothing; an event for a session that is not this device's and this person's, is not `shared`, or is dated
more than 5 minutes ahead or 14 days back SHALL be skipped, and a repeat (same session and time, in one batch or across
batches) stored once and counted in `accepted`, as activity counts every item it takes, so that `accepted` plus the
number of `refused` entries is always the number of events sent. Only the
session key, the two goal ids, the two whole percents and the times are stored; an event goes with its session when the
session is deleted or rolled up.

#### Scenario: Another device's session

- **WHEN** a member's device reports a line for its own shared session, then again, and another member's device reports one for the same session
- **THEN** the responses accept 1, 1 and 0 (the repeat is stored once; the third is refused as `not_shared`), and the allocation report counts one line that day

#### Scenario: A repeat in one batch

- **WHEN** a device sends the same line twice in one batch beside one dated 20 days back (`scripts/test-v2.mjs` "X6: a repeated steering line ...")
- **THEN** the response is `{accepted: 2, refused: [{index: 2, reason: "too_old"}]}` and the line is stored once

### Requirement: Activity signals

The server SHALL accept in-flight work signals from a device on `POST /api/v2/workspaces/{ws}/activity {items}` (at
most 200 items and 128 KB; kinds `edit`, `commit`, `task`, `claim`), answering `{accepted, refused, server_time}` with
each skipped item in `refused` as `{index, reason}` (`clock_skew`: more than 5 minutes ahead of `server_time`;
`too_old`: more than a day back; `not_shared`: not this device's shared session), and serve unexpired ones to devices on
`GET .../activity?after=<seq>` (at most 500, oldest first) only for goals the caller may read and, for unbound
sessions, only the caller's own. Items with a `path` or `text` SHALL be stored with them only when the server has released
`activity_names`, the session's person turned names on for it in the browser, and the request uses up a grant for exactly
that body ([transfer authorization](transfer-authorization.md)). Otherwise no named item is stored: it is listed in
`refused` as `work_signals_off`, or the whole request is refused with 409 when its grant is missing or no longer good, and
the agent sends the same items as hashes.

#### Scenario: Posting activity

- **WHEN** a device posts items for its own shared sessions
- **THEN** the response is `{accepted}`; items for sessions it did not share or that are not `shared`, or dated more than 5 minutes ahead or more than 24 hours back, are skipped; an invalid kind, `repo_id`, `path_hash` or a path that is absolute or climbs with `..` is 400; items expire after 24 hours (claims after 1 hour)

#### Scenario: Reading activity

- **WHEN** a device calls `GET .../activity?after=<seq>`
- **THEN** the response is `{cursor, items}`, each item with `seq, session_key, harness, user:{id, name}, mine, goal_id, repo_id, kind, path_hash, path, text, at, expires_at`, leaving out items on goals the caller cannot read and other people's unbound sessions

### Requirement: Asks between teams

The server SHALL store asks of a team on `POST /api/v2/workspaces/{ws}/asks {team_id, text, from_label?, goal_id?,
source:{kind, title?, date}}` (browser session, same-site; workspace owners and members, viewers 403 `read_only`),
with `text` 1..400, `from_label` up to 80, `source.kind` `meeting` (title 1..120 required) or `manual` (title
optional), `source.date` `YYYY-MM-DD`, control characters in people's text replaced by spaces, and an optional
`goal_id` that the person can read (else 404) and that belongs to the team asked (else 400); it SHALL let read an ask
only its requester, the members and leads of the team asked and workspace owners (404 for anyone else; the one
exception is a device's asks feed, which also carries, read-only and marked `via_alignment`, the accepted asks of a
team whose goal one of that device's live shared sessions follows through an approved alignment: see "Asks feed"), show its goal
as null to a reader who can't read that goal, refuse a 501st open or accepted ask in a workspace (409
`too_many_asks`) and a 61st ask recorded in a workspace in an hour (429 `rate_limited`), and record `first_ask` once
per workspace (`metrics`).

#### Scenario: Record an ask

- **WHEN** a member posts an ask of another team
- **THEN** the response is 201 with the AskView `{id, state:"open", team:{id, name}, goal:{id, title}|null, text, from_label, requester:{id, name}, source:{kind, title, date}, mentions:[], decided_by:null, decided_at:null, created_at, updated_at, waiting_on_me, can:{accept, decline, done, reopen, withdraw, mention}}`

#### Scenario: Who reads an ask

- **WHEN** the requester, a lead, member or viewer of the team asked, a workspace owner, another member, or a member in no team reads `GET .../asks/{id}`
- **THEN** the first five get 200 and the last two 404, and only the first five find it in the browser's `GET .../asks` (a device of the last two finds it only as "Asks feed" says, once it is accepted and one of that device's sessions follows the team's goal through an approved alignment)

#### Scenario: Goal checks

- **WHEN** the `goal_id` is another team's goal, or a goal the person can't read
- **THEN** the server responds 400, or 404, and stores nothing

### Requirement: Ask actions

The server SHALL change an ask on `POST /api/v2/workspaces/{ws}/asks/{id}/{action}` (browser session, same-site) only
for a reader of it (404 otherwise) who is not a viewer (403 `read_only`): `accept` and `decline` from `open`, and
`reopen` from `done` or `declined` back to `open`, by a lead of the team asked or a workspace owner (403
`not_team_lead`); `done` from `accepted` by a member or lead of the team asked or a workspace owner (403
`not_in_team`); `withdraw` from `open` or `accepted` by its requester (403 `not_requester`); and `mention {date, text
1..300, source_title 1..120}` on an `open` or `accepted` ask by any owner or member who reads it, at most 10 per ask (409
`too_many_mentions`); any other state is 409 `wrong_state`, and a person gets at most 30 ask actions a minute (429).
Each change records who made it (`decided_by`, `decided_at`), and a mention its author. A `wrong_state` refusal SHALL say
what happened, who did it and end in a full stop, as a change request's does, never "This ask is <state>": "This ask was
declined by <name>, so nothing changes.", "This ask was withdrawn by <requester>, so nothing changes.", "This ask was
marked done by <name>.", "This ask was already accepted by <name>.", "<name> reopened this ask, so it waits for the team
asked to accept it again." or "This ask waits for the team asked to accept it.", saying "you" to the person who did it
("You declined this ask, so nothing changes."; `scripts/test-v2.mjs` "c9 W4: ...").

#### Scenario: State machine

- **WHEN** the team's lead accepts an open ask, a member marks it done, the lead reopens it and a workspace owner declines it
- **THEN** each answers the AskView in its new state (`accepted`, `done`, `open`, `declined`) with `decided_by` that person, and withdrawing or mentioning the declined ask is 409 `wrong_state`

#### Scenario: Acting on an ask declined meanwhile

- **WHEN** a lead declines an open ask and its requester then withdraws it, a member marks it done, and the lead accepts it (`scripts/test-v2.mjs` "c9 W4: ...")
- **THEN** the requester and the member get 409 `wrong_state` "This ask was declined by <lead>, so nothing changes." and the lead "You declined this ask, so nothing changes."

#### Scenario: Can flags and waiting on me

- **WHEN** a person reads an ask
- **THEN** `can` holds exactly the actions the server would accept from them (all false for a viewer), and `waiting_on_me` is true for an open ask of a team they lead, or an accepted ask of a team they are in, and for a workspace owner outside the team only when the team has no lead (open) or no members (accepted)

### Requirement: Ask import

The server SHALL let workspace owners import asks on `POST /api/v2/workspaces/{ws}/asks/import {asks:[…]}` (members 403
`owner_only`, viewers 403 `read_only`), at most 60 a call, each an ask as in "Asks between teams" plus an optional
`state` (`open`, `accepted`, `done` or `declined`, recorded as decided by the importer) and up to 10 earlier `mentions`,
naming its team by `team_id` or, since people write imports by hand, by `team` (a team's name in the workspace, matched
without regard to case; an archived team counts only when no other team has the name, and is then 409 `team_archived`; 400
when no team, or more than one, has it), all validated before anything is stored
(400 naming the item); it SHALL append and merge, never replace: an item whose
team, text (ignoring case and runs of spaces) and source date equal an existing ask changes nothing, one whose team and
text match an open or accepted ask with another date becomes a mention of it, and anything else is created, within the
caps of "Asks between teams" (an import that would pass one stores nothing), answering 201 `{created, merged,
unchanged}`.

#### Scenario: Merge on import

- **WHEN** an owner imports an exact duplicate of an ask, the same text on a new date, and two new asks
- **THEN** the response is `{created:2, merged:1, unchanged:1}`, the existing ask gains one mention dated the new date from the item's meeting, and the audit records `ask.imported` with object `3`

#### Scenario: Import by team name

- **WHEN** an owner imports `[{team: "growth", text: "Weekly trial numbers", source: {kind: "manual", date: "2026-10-30"}}]` in a workspace with a team named Growth, then the same with `team: "Nobody"`
- **THEN** the first creates the ask for Growth; the second is 400 `asks[0].team: no team here is called "Nobody"`; an item with neither `team_id` nor `team` is 400 `asks[0].team_id (or asks[0].team, a team's name) is required`

#### Scenario: Refused import

- **WHEN** an import has 61 items, or one invalid item among valid ones
- **THEN** the server responds 400 and stores nothing

### Requirement: Asks feed

The server SHALL serve the asks a person reads on `GET /api/v2/workspaces/{ws}/asks?state=&team_id=&limit=` to a
browser session or a device token with a grant for the workspace, as `{version, asks:[AskView]}` with an `ETag` of the
version and 304 with no body for a matching `If-None-Match`, where `state` is one state or a comma-separated list (else
400), `team_id` keeps one team's asks (a malformed id is 400), `limit` is 1..500 (default 500), and the order is the
person's own (their teams' asks and the asks they recorded) first, then open, accepted and closed, then the newest
source date. To a device token the feed SHALL also serve the **accepted** asks of each team that owns a goal which one
of that device's live shared sessions (its person's, `shared`, neither suspended nor stopped) follows through an
**approved** `work_toward` alignment (the session's governing goal is that alignment's target), only while the
alignment is approved and the session is live and on that goal, so an agent working toward another team's goal holds
the same team commitments as that team's own sessions (e2e-reports/acycle1/cross.md A1-cross-2). Such an ask, when the
person would not read it otherwise, SHALL be read-only (`can` all false, `waiting_on_me` false), SHALL carry
`via_alignment: {goal_id}` naming the goal followed (an ask the person reads anyway is listed once, unmarked), and its
`goal` follows the usual goal-visibility rule; open, declined, done and withdrawn asks of that team are never added, a
contribution-only alignment (which governs no session) adds nothing, and the browser listing and
`GET .../asks/{id}` keep the read rule of "Asks between teams". The field is additive, so an agent that does not know it
ignores it.

#### Scenario: Accepted asks of a team for the agent

- **WHEN** a device asks for `?state=accepted&team_id=<team>` and then again with the `ETag` it got
- **THEN** the first response holds only that team's accepted asks the person reads and the second is 304; a device with no session following another team's goal gets exactly what the same person's browser gets

#### Scenario: Accepted asks of a goal a session follows

- **WHEN** Lena, in no team of Cutover, has a session on her laptop that works toward Cutover's goal through an alignment Milo approved, and Cutover has an accepted ask Lena did not record, an open one and a declined one (`scripts/test-v2.mjs` "A1-cross-2: ...")
- **THEN** her laptop's feed holds the accepted ask with `via_alignment: {goal_id: <Cutover's goal>}`, `can` all false and `waiting_on_me` false, and neither of the others; her browser's listing does not hold it and `GET .../asks/{id}` is 404 to her; her other laptop, with no such session, does not get it; it leaves the feed once the alignment is revoked, the session stops sharing or moves to another goal, and a declined or contribution-only alignment never adds it

### Requirement: Goal activity counts

The server SHALL serve `GET /api/v2/workspaces/{ws}/goals/{goal}/activity` (browser session) to readers of the goal
(404 otherwise) as `{window_days:14, sessions, active_now, by_harness:{claude-code, codex, antigravity, cursor, gemini-cli, opencode}, last_activity_at, evidence_class, detail}`,
counting the distinct shared sessions with a spending period bound to the goal (or governed by it) that overlaps the last 14
days, of those the ones shared, with the agent not stopped, still on the goal and with usage or a binding in the last
90 minutes (`active_now`), and the latest usage, spending period start or work signal on the goal; `evidence_class` SHALL be
`agent_reported` when there is any session or activity in the window (bindings, usage and work signals all come from
the align CLI on developers' machines, so none of it is observed by Align) and `not_observed` otherwise, never
`delivery_receipt`; `detail` SHALL be
`{files, files_hidden, file_count, mine}` (the top 4 repo-relative paths of unexpired work signals on the goal, the number of
distinct path hashes with no path, the number of distinct files in all, and the person's own counted sessions with harness, state and last activity) only
for the goal's owner, members and leads of its team and workspace owners, else null; the response SHALL never hold
prompts, replies, task labels, commit subjects, claim reasons, session titles, tokens or cost.

#### Scenario: Counts from bindings

- **WHEN** two sessions are bound to the goal, a Claude Code one with usage 30 minutes ago and a Codex one with usage 3 hours ago, and a third was bound to it only 20 to 15 days ago
- **THEN** a reader gets `sessions:2, active_now:1, by_harness:{claude-code:1, codex:1}, evidence_class:"agent_reported"`; stopping the first session's agent makes `active_now` 0, and a goal with nothing in the window reads `evidence_class:"not_observed"`

#### Scenario: Detail only for the goal's team

- **WHEN** a member of the goal's team and a member of another team read the activity of a workspace-visible team goal with work signals
- **THEN** the first gets the files, the hidden count and their own sessions; the second gets the counts with `detail:null`; neither response holds the commit subjects, task labels or claim reasons those signals carried

### Requirement: Account deletion

The server SHALL let a signed-in person with a sign-in from the last 15 minutes delete their own account on
`DELETE /api/v2/me {email}` (browser session, same-site), where `email` is the account's email in any case, and SHALL
in one transaction end every membership the way member removal does, delete (as a workspace deletion) each workspace
where they were the only member, replace their identity with "Former member #n" in every workspace's rows at once,
delete their devices, pairing requests, Better Auth sessions, linked accounts, passkeys (and when each was last used),
their dismissal of the add-a-passkey prompt, codes, access requests, unused creation codes bound to their email, the
durable rate-limit counters keyed by their email and the user row, clear their email and id from used creation codes
and their actor hash from product events (`metrics`), and keep the rows other people rely on (goals, change requests
with the evidence links they added, alignments, sessions with their spend and stamps, asks they recorded or decided, the mentions
they added and their value reports) without their name or email.

#### Scenario: Delete my account

- **WHEN** a member with goals, a change request, a paired device, shared sessions with usage and a passkey, who once signed out everywhere and dismissed the passkey prompt, and who has an access request and creation codes bound to their email, DELETEs `/api/v2/me` with their email
- **THEN** the response is 204, their cookie and device tokens are refused with 401 (the device's refresh with `reason` `unknown_device`), their goals, change requests, sessions, asks (as requester or decider), mentions and value reports show `{id:"fm_<n>", name:"Former member #<n>"}`, their sessions keep their usage but no device, spend totals are unchanged, no row in any table holds their id or email (a used creation code stays, with neither), no rate-limit counter is keyed by their email, each workspace's audit records `member.account_deleted` by the former member, and one audit row with no workspace, actor or object records `account.deleted`

#### Scenario: Only owner with other members

- **WHEN** the person is the only owner of a workspace (not deleted) that has other members
- **THEN** the server responds 409 `last_owner` naming the workspace, and nothing changes

#### Scenario: Only member

- **WHEN** the person is the only member of a workspace
- **THEN** that workspace is deleted with the account (soft, as an owner's deletion), nobody can restore it, and the retention job purges it 30 days later

#### Scenario: Refusals

- **WHEN** the sign-in is older than 15 minutes, the typed `email` is not the account's, the request is cross-site, or it carries a device token
- **THEN** the server responds 403 `reauth_required`, 400, 403 `cross_site`, or 403 `bearer_not_allowed` respectively, and nothing changes

### Requirement: Data retention

The server SHALL apply the retention schedule published in `docs/RETENTION.md` with an idempotent job, `runRetention`
in `lib/v2/retention-core.mts`, that runs at every server start and every 24 hours (never during a build) and from
`node scripts/align-admin.mjs retention run [--dry-run]` (or its alias `node scripts/retention.mjs [--dry-run]`), each
step in its own transaction, logging counts only; it purges a workspace with the same function as the operator's
`workspaces delete --purge`, deletes product events (`v2_events`, specified in `metrics`) after 13 months, deletes
asks that are `done`, `declined` or `withdrawn` with their mentions 13 months after their last change (`asks_deleted`),
deletes value reports on approved change requests 13 months after their last change
(`value_reports_deleted`), deletes requests to agents (the `goals-and-proposals` part) 13 months after they were
sent, with their per-session states and the directives that carried them (`requests_deleted`), and deletes the
markers deleted sessions leave ("Shared session ownership") 13 months after the deletion
(`deleted_session_markers_deleted`); a goal hold has no
expiry and ends only when it is released. Stamps (which goal version a commit was made under) SHALL be deleted in the
same transaction as their session: by this job 13 months after it ended, or when its person deletes its shared history.

Deleting an account, a session's shared history or a member's sessions, purging a workspace, and every step of this job
that deleted something SHALL overwrite the freed SQLite content and trigger the truncating checkpoint that excerpts use
("Deliberate excerpts with named readers"), with the same retries, so the values are in neither the database file nor its
log.

#### Scenario: A deleted account leaves no copy in the database files

- **WHEN** a person deletes their account, or a session's shared history, on a running server (`scripts/test-v2.mjs`
  "deleted data leaves the database files ...")
- **THEN** their email, name and id, or the session's key, are in no byte of `align.sqlite` or `align.sqlite-wal`

#### Scenario: Deleted workspaces

- **WHEN** the job runs 30 days or more after a workspace was deleted
- **THEN** every row of the workspace is deleted (its audit rows, roll-ups, former members, change-request evidence, asks and their mentions, value reports, requests to agents, goal holds and devices' grants included, and pairing requests and the creation code that made it forget it, and its content-free product events carry a random `wsx_` id instead of its id), so no row anywhere mentions it and restoring it is 404

#### Scenario: Session roll-up

- **WHEN** the job runs more than 13 months after a shared session ended (its `stopped_at`, or else its last activity: its last update, usage upload or spending period)
- **THEN** its usage is added to `v2_spend_rollups` per workspace, goal (none for unbound), UTC day of the request, model and basis, with request, token and estimated-cost sums and no person or session, and the session, its spending periods, usage, alignment links, directive deliveries, receipts and steering reports are deleted, as are directives left with no recipient; running the job again adds nothing

#### Scenario: Former members

- **WHEN** the job runs 30 days or more after a person left or was removed and they are not a member again
- **THEN** in that workspace every row naming them (goals and goal versions, alignments, their revisions, approval requirements and approvals, sessions, activity, change requests, their revisions and the evidence links they added, asks they recorded or last decided and the mentions they added, their value reports, requests they sent or cancelled, holds they placed, invites they created, directive goal snapshots, the person named by hold and release directives, the workspace's creator and its audit rows) names `fm_<n>` instead, numbered in the order people left and stable in that workspace, their sessions no longer point at a device, invites to or accepted by them are deleted, that workspace's product events no longer carry their actor hash (`metrics`), nothing records which person `fm_<n>` was, and their account itself is untouched

#### Scenario: Audit log

- **WHEN** the job runs
- **THEN** audit rows older than one year are deleted, and younger ones are kept

#### Scenario: Codes, sign-in sessions, activity and invites

- **WHEN** the job runs
- **THEN** expired Better Auth verification values (email codes), Better Auth sessions that have expired or are older than the absolute cap (`ALIGN_SESSION_MAX_DAYS`) and expired activity signals are deleted, and invites still pending 7 days after their expiry are deleted

#### Scenario: Access requests

- **WHEN** the job runs 13 months after an access request was approved or declined, or 13 months after a still-pending request was made
- **THEN** that request is deleted (email, name, company, team size, use and interest); a request decided more recently stays, and a creation code made for it stays as it was

#### Scenario: Product events

- **WHEN** the job runs
- **THEN** product events older than 13 months are deleted and younger ones are kept

#### Scenario: Closed asks and value reports

- **WHEN** the job runs 12 months, and then 13 months and 2 days, after asks in every state and a value report last changed
- **THEN** the first run deletes nothing; the second deletes the `done`, `declined` and `withdrawn` asks with their mentions (`asks_deleted` 3) and the value report (`value_reports_deleted`), keeps the `open` and `accepted` asks, and a dry run before it reports the same counts and changes nothing

#### Scenario: Requests to agents

- **WHEN** a dry run of the job runs 12 months, and then 14 months, after requests were sent to a goal's agents
- **THEN** the first reports `requests_deleted` 0 and the second counts every one of them

#### Scenario: Deleted-session markers

- **WHEN** a dry run of the job runs 12 months, and then 14 months, after sessions' histories were deleted (`scripts/test-v2.mjs` "retention (dry run, E2E-AGENT cycle 5) ...")
- **THEN** the first reports `deleted_session_markers_deleted` 0 and the second counts every marker

#### Scenario: Operator run and dry run

- **WHEN** an operator runs `node scripts/align-admin.mjs retention run` or `node scripts/retention.mjs` (reading `ALIGN_DATA_DIR`, default `./data`, and `ALIGN_SESSION_MAX_DAYS` from the server's environment) or adds `--dry-run`
- **THEN** it prints `Did` or `Would` with the time it ran as and one count per rule, then the same as one JSON line; a dry run does every step in one transaction and rolls it back, so it changes nothing; a missing database, or one whose schema version is not this version's, is refused with exit status 1

#### Scenario: Test clock

- **WHEN** `ALIGN_TEST_NOW` holds an ISO time and `ALIGN_TEST_IDP=1` is set (never hosted)
- **THEN** the job, in the server and in the script, runs as of that time; without `ALIGN_TEST_IDP=1` the setting is ignored, and a hosted server refuses to start with it

### Requirement: Account and workspace rate limits

The server SHALL limit v2 requests and email-code sends with in-memory sliding windows (at most 10,000 keys, oldest
evicted first) and, where a limit must survive a restart (hosted email-code sends per address, access requests, new
shared sessions per device), with windows counted in the database; it SHALL key clients by the trusted proxy
header when hosted (`ALIGN_TRUSTED_IP_HEADER`, default `Fly-Client-IP`; IPv6 by its /64), never by another header the
client could set, and as one local client in Mode L, and answer a v2 limit with 429 `rate_limited`; Better Auth's own
per-path limits apply only when hosted, since Mode L turns off its IP tracking, and are then counted in the database
(`ba_rate_limit`).

#### Scenario: Better Auth limits

- **WHEN** a hosted client exceeds 3 requests per minute to `/api/v2/auth/email-otp/send-verification-otp`, 10 to `/sign-in/email-otp`, `/sign-in/email` or `/sign-up/email`, 20 to `/sign-in/social`, or 100 per minute elsewhere under `/api/v2/auth`, including across a server restart
- **THEN** Better Auth refuses the request with 429; a Mode L server applies none of these, only the email-code send limits and the v2 limits

#### Scenario: Budget request creation limits

- **WHEN** a workspace would receive its 61st budget request within an hour, including withdrawn requests, allowance grants and requests made with a device token, across server restarts
- **THEN** creation is refused with 429 `rate_limited`, without a new request, decision or audit row; after requests leave the hour window, creation is available again

#### Scenario: v2 limits

- **WHEN** a person creates an 11th workspace in an hour, a workspace gets a 51st invite in an hour, a client starts an 11th device pairing in an hour, or a person makes a 21st device-code lookup, or a 21st approve-or-deny decision, in 10 minutes (lookups and decisions are counted separately)
- **THEN** the server responds 429 `rate_limited` and does nothing else

## Open questions

- SSO (OIDC or SAML) and SCIM are out of scope and offered on request: which comes first, and whether to build it
  on Better Auth or buy it, waits for the first deal that names it.
- Unlinking a Google or GitHub account is out of scope (there is no control on `/app/account`, and Better Auth's `/unlink-account` is off); should a person be able to unlink a provider while another sign-in method remains?
- Removing or leaving keeps a person's goals and sessions (as a former member after 30 days). Their open alignments, change requests and pending approvals, and goals they own that others depend on, are not reassigned; whether an owner can transfer goal ownership is not decided.
- The retention periods are fixed in code (`lib/v2/retention-core.mts`); a per-workspace setting (for example a shorter audit log or longer spend history) waits for a customer who needs it.
- Should deleting shared history stay open to any of the sharer's live devices, or only the device that shared it? (Implemented: any live device of the sharing account; a re-pair otherwise strands the history.)
- A goal's approver approving a "work toward" alignment now lets the aligned person's agent read that goal's team's accepted asks (read-only, on the device feed only, while the alignment is approved and the session is live on the goal; "Asks feed"). The owners should confirm that approving an alignment may grant this, or say whether the approver should see it on the alignment card first. (Implemented: it does, with no extra wording on the card; the browser and `GET .../asks/{id}` are unchanged.)

### Requirement: Workspace sharing restrictions and private findings

A workspace owner SHALL be able to forbid work signals and proposed tiers 2 through 4 independently. A ban SHALL
apply to new writes for that tier. Owners SHALL be able to block tier 3 goal suggestions and model limit
checks independently. Removing a ban grants no machine consent. Hosted workspaces forbid central logs
independently of any setting. A device SHALL be able to read the restrictions for a workspace it reaches
and set only its own derived-result and deliberate excerpt consent.
A session's work-signal consent SHALL be recorded only on a request from its own person in the browser; its sharing
device MAY only turn it off. It SHALL be off whenever the session is shared again. Named
activity without that session consent or under a workspace ban SHALL be refused while metadata-only activity
continues. A client SHALL identify named requests with the current activity protocol. A legacy request cannot send names, and its
refusal SHALL tell the person to update the CLI. While a server does not release file names, it SHALL return no stored
name or label and SHALL clear them at its start and daily. It SHALL never return a stored session title.

A restriction write SHALL check current membership and workspace ownership in the same transaction as the write.
In Mode L the sharing device SHALL be able to write, read and delete proposed derived findings in its own shared
history. Only the device's person, in the browser, SHALL be able to turn consent on; the device MAY turn it off. Hosted
Align SHALL refuse consent and uploads. Upload preflight SHALL reflect that deployment restriction,
the current device grant and the same workspace sharing permission, session state, consent and ban as the write.
The person who shared the session SHALL be able to delete the result with session history. A finding belongs to the
session and a recorded binding spending period. Accept only the closed fields in the data-tier requirement, with a known
limit on that goal version and a reported turn start later than the server's current consent time. Repeating an
enabled choice preserves its start time. Turning consent off and on starts a new consent period. An available finding
with the same id and record SHALL acknowledge an identical retry. The server SHALL keep findings private to the
sharing device. It SHALL refuse uploads of turns 30 days old or older, and remove results by that cutoff. It SHALL
also reject retries of findings deleted by the sharing device, including uploads for turns at or before that deletion.
Deleting session history removes the findings. A deletion request from an authorized device that reaches the sharer's
history deletion marker SHALL acknowledge that removal. Audit changes to consent, bans, and deletion without recording private data, and keep findings out of
product analytics. A caller with no right to see the session or workspace SHALL get 404.

Named activity and derived finding uploads SHALL each use up a single-use grant
([transfer authorization](transfer-authorization.md)). If named activity is refused its grant, the agent SHALL withhold
names and keep eligible metadata. The server SHALL acknowledge
a readable identical finding during a workspace upload ban when the device still has its own active consent
and its sharing role. A save SHALL take effect at once and never wait for a transfer in flight. A workspace restriction,
recipient change, loss of sharing access or session stop SHALL end affected dispatch permission and invalidate
any outstanding answer. A device SHALL measure a grant's life independently of wall-clock steps and abandon the grant
when its clock changes enough to make expiry uncertain.

Derived-result permission for a finding SHALL include access to its recorded goal and binding. History already
removed by the person SHALL be acknowledged to an authorized pairing of that person. Each change to the
deletion cutoff SHALL be audited even when no stored finding matched. An unchanged retry SHALL preserve the
cutoff and SHALL NOT write another audit. Expired findings and excerpts SHALL be removed as soon as their
cutoff is processed, including on access after waiting for another writer. Excerpt expiry SHALL remove its grants
and write an audit entry.

#### Scenario: Permission changes while a request is waiting

- **WHEN** an owner saves a block while a dispatch permission is unused, stops a session from sharing or removes a device's sharing role
- **THEN** the saved change ends dispatch permission and outstanding answers are discarded

#### Scenario: An owner forbids model suggestions

- **WHEN** a workspace owner blocks model-based goal suggestions and a device reads the restriction
- **THEN** the device receives tier 3 as blocked. A member cannot change that restriction and a device outside the workspace receives 404.

#### Scenario: An owner forbids derived findings

- **WHEN** a device with consent sends an allowed finding, the owner bars that tier and the device attempts another upload
- **THEN** the first can be inspected and deleted by the sharing device, the second is refused, and a different device or a workspace owner gets 404 for the first

#### Scenario: Consent, role changes and removed findings

- **WHEN** a device enables derived results after a turn starts or a member becomes a viewer before syncing
- **THEN** the server refuses the earlier turn, and the viewer's upload preflight says sharing is off

#### Scenario: Retry after deletion or expiry

- **WHEN** a device retries a finding after deletion or expiry
- **THEN** Align refuses the retry and the finding stays unavailable

#### Scenario: Ownership changes during a restriction request

- **WHEN** a restriction request's author loses workspace ownership before its write
- **THEN** Align checks the new role and leaves the restriction unchanged

### Requirement: Workspace decision service (proposed)

An owner SHALL be able to set, replace or clear the workspace decision service address in People.
Use HTTPS, with HTTP on loopback allowed in Mode L. Reject credentials, query strings and fragments in the address.
Align SHALL store only the address and a revision for this setting. Clearing the setting or purging the workspace
SHALL remove the record. A change SHALL be audited without the address.
The workspace policy read SHALL return the current address and revision to a caller entitled to read the workspace
only if the address passes the same rules as a new save in the current mode.
For dispatch, require a current device grant with permission to share sessions in the workspace. The final
suggestion authorization SHALL include the current active bindable goal ids and titles. A change to anything that was
checked SHALL void the permission at once, without waiting for it to expire. Goal suggestions
and limit checks SHALL have independent workspace blocks. A saved block SHALL prevent further sends and invalidate
outstanding answers, even if later cleared. Answer checks SHALL recheck the pairing, block, recipient and relevant
workspace access without granting another dispatch window. An address write SHALL recheck workspace ownership in the
same transaction as the write. A change SHALL invalidate both kinds of outstanding answers. Schema migration 44
SHALL preserve the saved address and blocks, remove migration 35's dispatch windows, and turn every sharing choice off
so that a person makes it again in the browser.
A member or viewer gets 403 on writes. A caller outside the workspace gets 404.

#### Scenario: A configured recipient changes

- **WHEN** the owner replaces or clears the address
- **THEN** a device's next policy read cannot authorize dispatch under consent to the old address revision. The person can explicitly choose a newly configured address on their machine.

#### Scenario: A retained address is invalid in hosted mode

- **WHEN** hosted Align opens data that contains a loopback HTTP decision service saved in local mode
- **THEN** policy and dispatch treat the address as unavailable and neither returns it

#### Scenario: A team membership changes as the goal list is loaded

- **WHEN** a team membership is removed before the final dispatch grant or while that grant is outstanding
- **THEN** subsequent grants omit any goals the person lost, and a completed removal leaves no usable prior grant for those goals

### Requirement: Deliberate excerpts with named readers

Under the proposed rule in [ADR 0008](../../docs/decisions/0008-limit-checks-and-excerpts.md), only a current,
opted-in sharing device whose person owns a live shared session SHALL be able to upload an excerpt from it.
The workspace tier 4 prohibition applies to grants and at upload time. Saving a tier 4 block SHALL void unused excerpt
grants at once. An excerpt SHALL have exact plain text of 1 to 4,000
UTF-8 bytes, a stated purpose of at most 160 characters, one to five distinct current workspace readers other
than the sharer, and an explicit lifetime of 1 to 168 whole hours from acceptance. The server SHALL accept only
those fields and a client-generated share id used for idempotent retries. An accepted id SHALL never create a new
share, even after the excerpt and its audit have been deleted. The replay record SHALL carry only the opaque
share id and its workspace id, and last until the workspace is permanently purged. Invalid readers and an unreadable
session or workspace SHALL get 404. No destination based on role, team or link alone is allowed.

Browser reads SHALL require current membership and return excerpts only to their sharer and their named readers.
A workspace owner gains no access by role. Only the sharer may revoke, even after stopping session sharing or
turning off the feature. Expired and revoked excerpts SHALL be unavailable on subsequent reads. Revocation
SHALL delete the text and audience immediately. Expiration SHALL delete the text and audience at the next
retention pass or excerpt access, whichever comes first. Deleting a session or removing its sharer SHALL delete
its excerpts. Removing a reader SHALL remove that grant, including across a later rejoin. Retention SHALL include
excerpts and keep content-free audit rows for sharing, revocation and expiry according to audit retention.
Deleting excerpt text SHALL overwrite freed SQLite content and trigger a truncating checkpoint on the live
database log, with retries when readers or writers prevent truncation. The published schedule SHALL distinguish
immediate loss of access from storage cleanup and disclose the limits of the checkpoint and snapshot retention.
Schema migration 34 SHALL preserve existing sharing choices and findings and start with excerpt consent off and no
excerpts.

#### Scenario: Access is limited to the named people

- **WHEN** a sharer names a member and a viewer, and an unnamed workspace owner opens Sessions
- **THEN** the sharer, member and viewer can each read the excerpt, and the owner has no entry and gets 404 by id

#### Scenario: Excerpt deletion

- **WHEN** the sharer revokes one excerpt and the server's clock reaches the expiry of another
- **THEN** both become unreadable and the live database deletes the text and reader grants through revocation
  or expiry cleanup, leaving content-free audit rows

#### Scenario: Replay after audit retention

- **WHEN** a revoked or expired excerpt's audit has been pruned and its original upload is repeated
- **THEN** the server refuses the old share id and no former reader regains access

#### Scenario: Access after leaving and rejoining

- **WHEN** a named reader or the sharer leaves and rejoins the workspace
- **THEN** the old reader grant or the sharer's deleted excerpt does not return

## Sources

- proxy.ts
- instrumentation.ts
- package.json
- lib/config.ts
- lib/startup.ts
- lib/http.ts
- lib/secret.ts
- lib/ratelimit.ts
- lib/oauth/codes.ts
- lib/oauth/grants.ts
- lib/v2/config.ts
- lib/v2/auth.ts
- lib/v2/mail.ts
- lib/v2/local-owner.ts
- lib/v2/http.ts
- lib/v2/limits.ts
- lib/v2/errors.ts
- lib/v2/ids.ts
- lib/v2/init.ts
- lib/v2/db.ts
- lib/v2/policy.ts
- lib/v2/validate.ts
- lib/v2/workspaces.ts
- lib/v2/account.ts
- lib/v2/core.mts
- lib/v2/creation.ts
- lib/v2/access.ts
- lib/v2/captcha.ts
- lib/v2/disposable.ts
- lib/v2/disposable-domains.json
- scripts/align-admin.mjs
- Dockerfile
- app/api/v2/access-requests/route.ts
- app/api/v2/workspaces/sample/route.ts
- lib/v2/lifecycle.ts
- lib/v2/retention.ts
- lib/v2/retention-core.mts
- scripts/retention.mjs
- docs/RETENTION.md
- fly.toml
- lib/v2/devices.ts
- lib/v2/display-name.ts
- lib/v2/invite-policy.ts
- scripts/test-access.mjs
- lib/v2/sessions.ts
- lib/v2/activity.ts
- lib/v2/spend.ts
- lib/v2/allocation.ts
- lib/v2/steering.ts
- scripts/sign-in-link.mjs
- docs/v2/WIRE.md
- docs/HOSTING.md
- app/page.tsx
- app/app/sign-in/page.tsx
- app/app/account/page.tsx
- app/api/v2/auth/[...all]/route.ts
- app/api/v2/me/route.ts
- app/api/v2/workspaces/route.ts
- app/api/v2/workspaces/[ws]/route.ts
- app/api/v2/workspaces/[ws]/restore/route.ts
- app/api/v2/workspaces/[ws]/audit/route.ts
- app/api/v2/workspaces/[ws]/apps/route.ts
- app/api/v2/workspaces/[ws]/apps/[grant]/route.ts
- app/api/v2/workspaces/[ws]/members/[user]/route.ts
- app/api/v2/workspaces/[ws]/invites/route.ts
- app/api/v2/workspaces/[ws]/invites/[id]/route.ts
- app/api/v2/invites/[token]/route.ts
- app/api/v2/invites/[token]/accept/route.ts
- app/api/v2/workspaces/[ws]/teams/route.ts
- app/api/v2/workspaces/[ws]/teams/[team]/members/route.ts
- app/api/v2/workspaces/[ws]/teams/[team]/members/[user]/route.ts
- app/api/v2/workspaces/[ws]/pods/route.ts
- app/api/v2/workspaces/[ws]/pods/[pod]/members/route.ts
- app/api/v2/workspaces/[ws]/pods/[pod]/members/[user]/route.ts
- app/api/v2/device/authorize/route.ts
- app/api/v2/device/token/route.ts
- app/api/v2/device/approve/route.ts
- app/api/v2/device/deny/route.ts
- app/api/v2/device/refresh/route.ts
- app/api/v2/device/requests/[code]/route.ts
- app/api/v2/devices/route.ts
- app/api/v2/devices/self/route.ts
- app/api/v2/devices/[id]/route.ts
- app/api/v2/account/passkeys/route.ts
- app/api/v2/account/passkeys/[id]/route.ts
- app/api/v2/account/passkey-prompt/route.ts
- app/api/v2/account/sign-out-everywhere/route.ts
- app/api/v2/workspaces/[ws]/sessions/route.ts
- app/api/v2/workspaces/[ws]/agents/route.ts
- lib/v2/agents.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/epochs/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/usage/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/stamps/route.ts
- app/api/v2/workspaces/[ws]/stamps/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/stop-sharing/route.ts
- app/api/v2/workspaces/[ws]/spend/route.ts
- app/api/v2/workspaces/[ws]/allocation/route.ts
- app/api/v2/workspaces/[ws]/steering/route.ts
- app/api/v2/workspaces/[ws]/activity/route.ts
- lib/v2/asks.ts
- lib/v2/goal-activity.ts
- app/api/v2/workspaces/[ws]/asks/route.ts
- app/api/v2/workspaces/[ws]/asks/import/route.ts
- app/api/v2/workspaces/[ws]/asks/[id]/route.ts
- app/api/v2/workspaces/[ws]/asks/[id]/[action]/route.ts
- app/api/v2/workspaces/[ws]/goals/[goal]/activity/route.ts

- `lib/v2/budgets.ts`
- `lib/v2/spend-home.ts`
- `lib/v2/spend-month.ts`
- `lib/v2/spend-export.ts`
- `packages/align-agent/src/budgets.ts`
- `packages/align-agent/src/shared/budget-notes.ts`
- `packages/align-agent/src/shared/clock.ts`
- `packages/align-agent/test/budgets.test.ts`
- `packages/align-agent/test/serial/latency.test.ts`

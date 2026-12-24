# Privacy policy

> **Draft for counsel review.** Prepared 2026-10-30 from the code and configuration of Align. It is not legal advice
> and is not yet in force.

This policy explains what personal data Align collects, why, how long it is kept, who else handles it, and the
choices and rights you have. "Align", "we" and "us" mean Liminal Works, Inc. Write to us at
[ops@theliminalspace.io](mailto:ops@theliminalspace.io).

<!-- Counsel: decide whether an EU (GDPR Art. 27) or UK representative is needed, and add it here. -->

## Our two roles

- **Controller** for your account, for this website and its sign-in, for the request-access form, for security and
  abuse prevention, and for product events. We decide why and how that data is used, and this policy covers it.
- **Processor** for workspace data: the goals, members, teams, change requests, shared sessions and everything else
  people put in a workspace. We process it on behalf of the organization the workspace belongs to (our customer),
  under our agreement with them and the [data processing agreement](dpa.md). That organization's own privacy notice
  governs it; we help them answer requests about it.
- **Local mode.** Align can run on your own computer. Your workspace data goes to that local Align server.
  Session sharing sends metadata by default. Separate choices below can send additional data to the recipients described below.

## What we collect

| Data | What it is | Where it comes from |
| --- | --- | --- |
| Account | Your email address and name; if you sign in with Google or GitHub, the provider's account id, your profile picture address and the tokens the provider issued at sign-in (kept by our sign-in software, the access and refresh tokens encrypted; we do not use them afterwards). If you sign in with an email code and give no name, your name starts as the part of your email before the @ | You, Google or GitHub <!-- lib/v2/auth.ts; Better Auth ba_user, ba_account --> |
| Passkeys | Each passkey's public key, its name, when it was added and when it was last used, and whether you dismissed the "add a passkey" prompt | You <!-- lib/v2/account.ts --> |
| Sign-in sessions | A session token in a cookie and, on our servers, your IP address and browser's user agent | Your browser <!-- docs/RETENTION.md --> |
| Email sign-in codes | A hash of each code, for 5 minutes | Us <!-- lib/v2/auth.ts --> |
| Devices | The name of a computer that runs the `align` agent (the one you give with `align login --name`; without it, your user name and the computer's name), its public key, when it was last seen, and hashes of its tokens | You, or the computer <!-- lib/v2/devices.ts; packages/align-agent/src/commands/auth.ts cmdLogin --> |
| Connected AI apps | For each app you connect: its name and return address as it gives them, the workspace, when you connected it and last used it, a hash of its refresh token, and the scopes you granted | You and the app <!-- lib/oauth/grants.ts --> |
| Workspace data (we are processor) | Workspace name, members and their roles, teams, invites (the invitee's email), goals and their versions, alignments, change requests with their notes and decisions, evidence links on change requests, labelled self-reported or agent-reported, and goal snapshots Align computes, directives, agent questions to goal owners when both switches are on (ids, counts, times and the answer; no session text or file names), and the audit log | People in the workspace <!-- lib/v2/db.ts --> |
| Shared sessions (we are processor) | For each agent session a person chooses to share: which agent it was (Claude Code, Codex, Antigravity, Cursor or Gemini CLI), a hashed repository key, an optional repository alias, times, state, the goal it works toward, and token usage with estimated cost | The `align` agent on the person's computer <!-- docs/RETENTION.md --> |
| Records of agent work (we are processor) | For shared sessions, once you accept the notice that describes this: commit IDs, a fingerprint of each change (git patch id), the goal version the agent had in context, the model and times. A commit ID can show who wrote the commit to anyone with access to the code. Never code or commands. | The `align` agent on the person's computer <!-- lib/v2/stamps.ts --> |
| Work signals (we are processor) | Hashes of the repository and of each file the agent changed or claimed, and when. A file counts when one of the agent's tools changed it, or when it changed while one of the agent's turns was running. That the agent made a commit, and when, is sent only once you accept the notice about commits. Both hold for every version of the `align` agent after 0.5.0: version 0.5.0 and earlier also send a hash of a file you changed yourself in a shared session's folder, and when a commit was made even if you declined the notice. These are plain hashes, because computers in a workspace must get the same value to match files. Someone who can read them and guesses a repository and a file name can check the guess. Hosted Align stores hashes only. On a local server that has switched this on, a person can also allow, for one session and in the browser, repo-relative file paths, branch names, commit subjects and task or claim labels. People who can read the goal can see those names. Claims expire at one hour and other activity at 24 hours. | The `align` agent <!-- lib/v2/activity.ts --> |
| Derived findings (proposed, local mode only) | The finding, binding and limit identifiers, goal version, evidence label, keyed digest and turn start time. They reach the local server only if its operator switched this on and the person turned it on in the browser. Only the sharing device can read them, and they expire after 30 days. | The Align agent |
| Deliberate excerpts (proposed, local mode only) | Off unless the server's operator switched this on and you turned it on in the browser. The passage, readers, purpose and expiry you confirm. You and the named readers can open it until expiry or revocation, up to seven days. | You, on the machine that shared the session |
| Teammate requests (`v3_handoffs`, `v3_handoff_invites`, `v3_approval_keys`, `v3_person_rules`; we are processor when `ALIGN_V3_RELAY=1`) | User-initiated redacted review or change payloads up to 256 KiB held transiently in SQLite only after double consent while `deliverable` (up to 72 hours, cleared on claim/deny/withdraw/expiry; up to 7 days in Fly volume snapshots when hosted); for shareable links for a person (`/app/h/<token>`), the address, kind, summary (up to 200 characters; for a message, the whole text), size and hash until the link is accepted, and from then on the payload as above; per-device approval public keys and assurance levels; and standing sender/recipient person rules | You and your workspace teammates, via the `align` CLI and `/app/inbox`; the summary of a link, anyone who has the link |
| Access requests | Email, name, company, team size, what you want to use Align for, and your interest (try or evaluate) | You, on the request-access form <!-- app/app/request-access/view.tsx --> |
| Creation codes | A keyed hash of each code, the email it is for, its dates, and the workspace it created | Us <!-- lib/v2/db.ts v2_creation_codes --> |
| Abuse prevention | Rate-limit counters keyed by a keyed hash of an email address or network address; when the bot check is on, what Cloudflare Turnstile collects in your browser and your IP address | Your browser <!-- lib/v2/limits.ts; lib/v2/captcha.ts --> |
| Product events | An event name (such as "workspace created" or "first session shared"), the workspace, a keyed hash that stands for the person, the time, and a few allowlisted properties such as the interest chosen on the request form. Never an email, name, title, address or token | Our server |
| Messages we send | Sign-in codes and creation codes, sent to your email address | Us |

**What stays on your machine by default:** prompts, replies, tool output, code and file contents. Align receives
the text you explicitly share as an excerpt, and when teammate requests (`ALIGN_V3_RELAY=1`) are on, transient
redacted review or change payloads (up to 256 KiB) that both sender and recipient explicitly approve for delivery.
"Redacted" means that known secret formats were removed on the sender's computer. A secret in another form can remain.
Align's server receives no full transcript and stores no session title. **Cookies:** only the ones needed to
sign in: your session cookie and short-lived cookies set during a Google, GitHub or passkey sign-in. We use no
analytics, advertising or tracking cookies and no third-party analytics. **Browser storage:** your browser also keeps,
and does not send us, when you last opened a workspace's home page and which declined requests you have opened there
(both under the workspace's id and your account's id), your light or dark theme and, until the tab closes, the limits
you picked for a new goal version and which budget or team choice you just saved.
<!-- app/app/_ui/home/since.tsx, needs-list.tsx; app/app/_ui/ds/theme.tsx; app/app/_ui/limits.tsx; app/app/w/[ws]/spend/budgets.tsx -->

## Why we use it, and our legal bases

| Purpose | Data | Legal basis (EU and UK GDPR) |
| --- | --- | --- |
| Create your account, sign you in, keep you signed in | Account, passkeys, sessions, codes, devices | Contract |
| Provide workspaces to our customers | Workspace data, shared sessions, work signals, deliberate excerpts, connected apps | Contract with our customer (as processor, on their instructions) |
| Answer a request for access and send a creation code | Access requests, creation codes | Steps before a contract, at your request; legitimate interests in choosing whom to onboard |
| Keep Align secure and stop abuse | Sessions (IP address, user agent), rate-limit counters, the bot check, the audit log | Legitimate interests in security, and the customer's interest in an audit trail |
| Understand whether people get value from Align, in aggregate | Product events, which hold no content and no direct identifiers | Legitimate interests in improving the product |
| Meet legal obligations | Any of the above, as required | Legal obligation |

We do not sell personal data, share it for advertising, or use it to train AI models. Align's server sends no data to
any AI model provider.

## Who else handles it

- **Our subprocessors**: Fly.io (hosting), our email provider (Resend in the default configuration) and, when the bot
  check is on, Cloudflare Turnstile. See the [subprocessor list](subprocessors.md).
- **Google and GitHub**, if you choose to sign in with them.
- **Google Firebase**, only where the operator set it up and you turn on a workspace to share: your own goals that are
  not private, your shared sessions' titles, agents, repository names, goals and times, the workspace's name, and your
  name and Google email. The people the operator listed can read them. Turning sharing off, or deleting your account,
  deletes them. <!-- lib/v2/firebase-share.ts; docs/v2/FIREBASE.md -->
- **People in your workspace**, according to their role and the visibility of each goal. Only you and the people
  you name can read an excerpt you share.
- **The decision service you select for goal suggestions**, if you turn on that separate choice. Your machine sends
  the first prompt, branch when known, saved repository alias when present, and eligible goal ids and titles directly
  to that service. A session question would instead send eligible goal ids and titles to the session's existing
  provider and account. The current integrations skip that question because they cannot pin the original account.
- **The decision service your workspace owner configures**, if you opt in to model limit checks. Your machine sends
  the final assistant reply up to 2,000 UTF-8 bytes and the types and wording of up to ten applicable limits
  directly to the recipient shown in the preview.
- **AI apps you connect**, which read one workspace as you, with your permissions. You choose them, and their makers
  handle what they read under their own terms.
- **Authorities**, when the law requires it, and a successor if Liminal Works, Inc. is merged or sold, under this policy.

## How long we keep it

Our full retention schedule is published at [RETENTION.md](../RETENTION.md) and applied by a daily job. In short:

- Sign-in sessions: 7 days from last use, never more than 30 days from sign-in. Email codes: 5 minutes.
- Shared session details: 13 months after the session ends, then only totals with no person attached.
- Records of agent work: 13 months after the session ends, or until the person who shared it deletes it.
- Claims expire at one hour and other activity at 24 hours.
- Derived findings on a local server expire 30 days after the turn started.
- Shared excerpts expire at the chosen time, up to seven days.
- Teammate requests (`ALIGN_V3_RELAY=1`): `v3_handoffs` deliverable payloads (up to 256 KiB) stay at most 72 hours and are cleared immediately upon claim, denial, withdrawal, or expiry (expiring from hosted Fly volume snapshots within 7 days); closed/expired handoff metadata and revoked `v3_person_rules` stay 30 days past deadline/revocation; expired `v3_handoff_invites` and used approval records stay 7 days, a link its sender takes back is deleted at once, and a declined link leaves a handoff record without its text or its summary; closed/expired approval-key requests stay 1 day; active `v3_approval_keys` stay until revoked or account deletion. The summary of a request is visible to the other person and the Align server before it is accepted, and stays with the request's record for up to 30 days after its deadline.
- Workspace audit log: 1 year.
- People who leave a workspace: shown as "Former member" there after 30 days.
- A deleted workspace: restorable for 30 days, then deleted, and gone from our backups within 38 days.
- Access requests: deleted 13 months after we approve or decline them, or 13 months after they were made if still
  pending.
- Product events: 13 months.
- Your account: until you delete it.
- Backups: daily snapshots of our database, each kept 7 days.

## Your rights

You can ask us for a copy of your personal data, to correct it, to delete it, to restrict or object to its use, and
to receive it in a portable form; where we rely on consent, you can withdraw it. You can also complain to your data
protection authority.

- **Delete your account yourself** at `/app/account` (it asks you to sign in again first). The account, its devices,
  sessions, passkeys and sign-in methods are deleted at once, and your name is replaced with "Former member" in every
  workspace you belonged to. Your access requests are deleted with it. If you are the only owner of a workspace that
  has other members, make someone else an owner or delete the workspace first. <!-- lib/v2/account.ts deleteAccount -->
- **Everything else:** email [ops@theliminalspace.io](mailto:ops@theliminalspace.io). We answer within one month.
- **Workspace data:** ask the organization that owns the workspace; we will help them answer.

If you live in California, you have similar rights to know, delete and correct, and we do not sell or share your
personal information as California law defines those terms.

## International transfers

Hosted Align runs in the United States (Fly.io region `sjc`), and our subprocessors are in the United States. When we
transfer personal data from the EEA, the UK or Switzerland, we rely on the European Commission's 2021 Standard
Contractual Clauses, with the UK Addendum and the Swiss adjustments, as the [DPA](dpa.md) sets out.

## Security

How we protect data is described in our [security overview](security-overview.md).

## Children

Align is a tool for work. It is not meant for anyone under 16, and we do not knowingly collect their data. If you
think a child has given us personal data, write to [ops@theliminalspace.io](mailto:ops@theliminalspace.io) and we will delete it.

## Changes to this policy

We will post any change here with a new date. If a change matters to how we use your data, we will tell account
holders by email before it takes effect.

## Contact

Liminal Works, Inc. Privacy questions and requests: [ops@theliminalspace.io](mailto:ops@theliminalspace.io).

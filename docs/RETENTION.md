# How long Align keeps data

This is Align's published retention schedule. It describes what the code does: the retention job in
`lib/v2/retention.ts`, account deletion in `lib/v2/account.ts`, workspace deletion in `lib/v2/workspaces.ts`, and the
volume snapshots in `fly.toml`. The contract is the "Data retention" requirement in `specs/align/workspaces.md`.

By default, Align stores no prompt text, tool output or messages on the server. The `align` agent shares a session's harness, a
hashed repository key, an optional repository alias, its times and state, its goal binding and its token usage and
estimated cost. Once the person accepts a separate notice, it also shares, for each commit the session makes, the commit's
identifier, a fingerprint of the change (git patch id), the goal version the agent had in context, the model and the
time. A commit identifier can show who wrote the commit to anyone with access to the code. It sends no title.

## The schedule

Months are calendar months in UTC. When the month counted back to has no such day, the count ends on its last day: on
31 March the job deletes what is older than 28 February of the year before (29 February in a leap year), 13 months back.

| Data | Kept | Then |
|---|---|---|
| Full session transcripts and model check inputs | Stay outside the Align server | The configured decision recipient applies its own retention to any opted-in input |
| Deliberate excerpts, including the selected text, purpose and named readers | Available until the chosen expiry or revocation, up to 7 days | Revocation removes access and deletes the live record at once. Expiry ends access at the chosen time. The running server removes expired text and reader access as the cutoff is reached. Access also removes expired copies when it checks the record. Session deletion and sharer removal also delete it. An opaque share ID is kept until the workspace is permanently deleted so the same share cannot be restored by replaying it. |
| Teammate Inbox handoffs (`v3_handoffs`, when `ALIGN_V3_RELAY=1`): transient redacted review or change payloads up to 256 KiB | Up to 72 hours while in `deliverable` state (after both sides consent); closed/expired handoff metadata kept 30 days past deadline | Claiming, denying, withdrawing, member removal, workspace deletion, or expiry nulls the payload at once and marks the database WAL for cleanup (same erasure path as excerpts; when hosted with `ALIGN_V3_RELAY=1`, Fly volume snapshots expire within 7 days). Metadata rows and delivery grants (`v3_delivery_grants`) are deleted 30 days past the handoff deadline. |
| Shareable links for a person (`/app/h/<token>`, stored in `v3_handoff_invites`, when `ALIGN_V3_RELAY=1`): metadata only (action, summary, SHA-256 digest, byte count, zero code bytes at rest) | Up to 72 hours until accepted or expired | Bound to a workspace invite (`v2_invites`); unused expired invites and their handoff-invite metadata are deleted 7 days after expiry, or on workspace purge. |
| Teammate Inbox approval keys (`v3_approval_keys`), key registration requests (`v3_approval_key_requests`), standing person rules (`v3_person_rules`), and used approval nonces (`v3_relay_decisions`) | Active `v3_approval_keys`: until revoked or account deleted. `v3_approval_key_requests`: 1 day past expiry. `v3_person_rules`: while active, then 30 days after revocation once unreferenced. `v3_relay_decisions`: 7 days. | Deleted by the daily retention job once past their window (1 day for closed/expired key requests, 7 days for used approval records, 30 days for revoked rules once no handoff references them) or with the account/workspace. |
| Shared sessions: harness, hashed repo key, repo alias, times, state, goal binding, binding periods, usage (model, tokens, estimated cost), the person who shared it | 13 months after the session ends: when sharing stopped, or else its last activity (its last upload, binding change or update) | Rolled up into totals per workspace, goal, UTC day, model and billing basis, with no person and no session. The raw rows (session, binding periods, usage, directive deliveries and receipts) are deleted |
| Records of agent work for shared sessions: each commit's identifier, a keyed fingerprint of the change (git patch id), the goal version the agent had in context, the model and the time (migration 41) | 13 months after the session ends, or until the person who shared it deletes its shared history | Deleted with the session. No total is kept. They hold no name, though a commit identifier can show who wrote the commit to anyone with access to the code. They stay with the session when the person leaves or deletes their account |
| Change-request evidence links (kind, URL, label, who added it, person or agent) and the snapshot Align records with each revision (the goal's 30-day spend, bound sessions, last activity) | The life of the change request | Deleted with the workspace. Whoever added a link becomes "Former member #n" like the rest of their rows |
| Launch expectations and their outcome history (migration 28), including corrections, notes and evidence links | The life of the change request | Deleted with the request or workspace. The launcher and reporters become "Former member #n" like the rest of their rows |
| Self-reported measure readings (migration 28), including value, observation time, who recorded it and when | The life of the goal, including readings for measures removed from later versions | Deleted with the goal or workspace. The reporter becomes "Former member #n" like the rest of their rows |
| Changed element keys indexed for earlier decisions (migration 29) | The life of the change request revision | Deleted with the revision, goal or workspace |
| Asks between teams (the team asked, the text, who asked as people said it, the meeting and date, who recorded and last decided it) and the times they came up again | Open and accepted ones while the workspace lives; a `done`, `declined` or `withdrawn` ask 13 months after its last change | Deleted by the daily job, with the times it came up again, or with the workspace. Whoever recorded, decided or mentioned one becomes "Former member #n" like the rest of their rows |
| Value reports on an approved change request (an estimate and an optional note of up to 500 characters, by one person) | 13 months after their last change | Deleted by the daily job, with their change request, or with the workspace. Their author becomes "Former member #n" like the rest of their rows |
| Requests to a goal's agents (type, goal and version, target goal, an optional note of up to 280 characters, who sent and cancelled it) and each session's answer | 13 months after it was sent | Deleted by the daily job with the directives that carried it, with their session (that session's answer), or with the workspace. Its sender becomes "Former member #n" like the rest of their rows |
| Agent questions to a goal's owner (migration 43; off unless a workspace owner and the machine's owner turn it on): the session, goal, limit, kind of evidence, counts and times, who asked, when the owner was first shown it, the answer, who answered and when. No text from the session, file name or path | 72 hours waiting (7 days once deferred), then 30 days after it closes | Deleted by the daily job with the answer sent to the agent and its receipts, with their session, or with the workspace. A request sent as the answer keeps its own row above and loses the link. The asker and the owner become "Former member #n" like the rest of their rows |
| The marker a deleted session's shared history leaves (a hash of the person who shared it and the session key, the workspace, the time; never the key or the person) | 13 months after the deletion | Deleted by the daily job, or with the workspace. While it lasts, the account that shared the session is told its history is already deleted when one of its devices asks to delete it again |
| Goal holds (who held the goal, an optional reason of up to 280 characters, when) | While the goal is held | Deleted when it is released (by a person, or when the goal is achieved or dropped) or with the workspace; the audit log keeps the history. Whoever held it becomes "Former member #n" like the rest of their rows |
| Spend roll-ups (no person, no session) | The life of the workspace | Deleted with the workspace |
| Activity signals (in-flight edits, commits, tasks, claims) | 24 hours (claims 1 hour) | Deleted by the daily job, or with their session. File names and labels stored earlier are cleared at the server's next start or daily run once it releases none (`ALIGN_TRANSFER_CAPABILITIES`, always so when hosted), and are not shown before that; the hashes stay |
| Session titles from before Align stopped keeping them | None are kept or shown | Cleared at the server's next start or daily run, on every schema |
| Derived session findings in Mode L, where the server allows them and the person turned them on in the browser | Available for 30 days from the turn start | Removed at expiry by the running server, when accessed after expiry, on request or with their session |
| Workspace decision service address and revision (migration 33) | Until an owner replaces or clears the address | Deleted at removal or with the workspace at purge |
| Model check block (migration 34) | Until an owner lifts the block | Deleted when the workspace is purged |
| Transfer grants (migration 44): which device asked to share which kind of content for which session, a hash of the content, when, and the stored answer (ids, counts and times; for a finding, only its id) | Each is usable for 60 seconds | Deleted an hour after it expires, by the next request or the daily job, or at once with its session, device or workspace. A finding's used grant goes at once when the finding is deleted or its session stops |
| Workspace audit log | 1 year | Deleted |
| A person who leaves or is removed | Their access ends at once: team places, device access and connected AI apps for that workspace. Their goals, sessions and history stay under their name for 30 days | After 30 days they are shown as "Former member #n" (numbered per workspace) in every row of that workspace, the audit log included; their sessions no longer point at their device, invites to or accepted by them are deleted, so their email leaves the workspace, and the keyed hash that stood for them is cleared from that workspace's product events. Their account stays until they delete it |
| Sessions of a removed member, if the owner ticks "Also delete their shared sessions in this workspace now" | Deleted at removal | Spend already rolled up stays |
| An account, when its owner deletes it (`/app/account`) | Deleted at once | Their memberships end as above, and in every workspace their rows become "Former member #n" at once. Their product events lose the keyed hash that stood for them. Their devices, sign-in sessions, linked sign-in methods, passkeys (with when each was last used), their answer to the "add a passkey" prompt, codes, access requests, unused creation codes bound to their email, email-keyed rate-limit counters and the account are deleted. A workspace where they were the only member is deleted with it (see the next row). The audit records that an account was deleted, with no name or email. Refused while they are the only owner of a workspace that has other members |
| A deleted workspace (by an owner, with the account of its only member, or by the operator) | 30 days, during which its owners can restore it from Your workspaces | Every row is deleted by the daily job on day 30 or within the 24 hours after, its audit included (its content-free product events stay, under a random id, until their own 13 months are up). The operator can erase one at once (`align-admin workspaces delete <ws> --purge --yes`) |
| Fly.io volume snapshots (hosted) | Daily snapshots, each kept seven days | Expire, so deleted data leaves the snapshots within 7 days. A purged workspace is gone from every copy within 38 days of its deletion |
| Off-site backups | None are made. If the server is restored from a snapshot, what was deleted after that snapshot comes back, and the operator deletes it again | |
| Email sign-in codes | 5 minutes, 3 attempts | Deleted by the daily job once expired |
| Sign-in sessions (with the client IP address and user agent when hosted) | 7 days, extended while used, and never more than 30 days after the sign-in (`ALIGN_SESSION_MAX_DAYS`). Signing out everywhere ends them all at once | A session past the 30 days is deleted when it is next presented; the daily job deletes the rest once expired or past the 30 days |
| Pending invites | 7 days | Deleted 7 days after they expire. An accepted invite is kept while the person is a member, and deleted when they become a former member or with the workspace |
| Passkeys (name, public key, when added and last used) | Until the person deletes the passkey | Deleted at once, or with the account |
| Access requests (`/app/request-access`: email, name, company, team size, what for, interest) | 13 months after the operator approved or declined it, or, while still pending, 13 months after it was made | Deleted by the daily job, or at once when that email's Align account is deleted |
| Creation codes (an HMAC of the code, the email it is bound to, dates, the workspace it created) | Kept as the record of who could create what | An unused code bound to an account's email is deleted with that account; a used one then keeps no email or redeemer. Purging a workspace clears the code's workspace |
| Product events (`v2_events`: an event name such as "workspace created" or "first session bound to a goal", the workspace id, a keyed hash of the person, the time, and a few allowlisted kinds or counts; never an email, name, title, goal text, URL, repository, code or token) | 13 months | Deleted by the daily job. When a person deletes their account, their keyed hash is cleared from every event at once, so no event can be tied to them (the event itself stays, without a person). When a workspace is purged, its events stay with its id replaced by a random one (`wsx_…`) that names nothing. When a person who left or was removed becomes "Former member #n" in a workspace (30 days on), their hash is cleared from that workspace's events the same way. From schema 42 the database refuses any other change to an event's person or workspace |
| Durable rate-limit counters (an HMAC of an email address or a client address, and a time) | 24 hours | Pruned as new calls are counted; the ones keyed by an account's email are deleted with the account |
| Team budgets, budget history, budget requests and both decision rounds | Workspace lifetime | Deleted when the workspace is purged. Actors follow the former-member replacement schedule. Attached session keys disappear when sessions are deleted or combined into daily totals; the original attached-session count stays |
| No-goal team daily totals | Workspace lifetime | Keep only team, UTC day, billing category, token and request counts and list-price estimate totals, without a person or session. Periods opened before this feature have no home team and their no-goal usage stays unallocated. Personal home-team preferences disappear with membership |
| Paired devices (name, public key, last seen) | Until the person revokes the device; a revoked device's row stays, without working tokens | Deleted with the account |
| AI apps that registered themselves (`_oauth_clients.json`: an app's name and redirect addresses, nothing about people) | Kept | |
| Server logs | When hosted, Align logs no request body, path, address, email or code; a server error logs its name and code, the route's shape and the built file and line, never its message; the retention job logs counts only | Fly.io keeps a machine's log output on its platform for a limited time; Align keeps no copy |
| Email provider message logs | The provider's own retention (set it to the shortest it offers) | The provider deletes them |
| Local mode (Mode L) | Align keeps its records in `data/v2/align.sqlite` on the person's own machine. Separately enabled goal suggestions and limit checks go directly to the chosen service | The same job runs there, on that machine |

## Erasing excerpt and handoff text from live storage

When Align deletes an excerpt or clears a `v3_handoffs` deliverable payload, it overwrites the freed database content and clears the database's temporary log
before returning when the database is available for cleanup. If a connection holds the log open, someone with
access to the database files may still be able to read the old text. After a blocked attempt, the app retries every second while
running and tries again at startup. A blocked manual cleanup is picked up on the server's next write or daily
retention pass. Erasure happens on the next unblocked attempt, so a connection that holds the log open can
extend the time. Hosted volume snapshots expire on the schedule above.

## When the job runs

- At every server start, and then every 24 hours while the server runs (`instrumentation.ts`). It never runs during a
  build.
- By hand, with the operator script: `node scripts/align-admin.mjs retention run` runs it now and prints what it did;
  `--dry-run` prints what it would do and changes nothing (`node scripts/retention.mjs [--dry-run]` is the same
  command). It reads `ALIGN_DATA_DIR` (default `./data`) and runs the same code as the server
  (`lib/v2/retention-core.mts`), except that clearing stored file names is left to the server, which knows whether it
  releases them. Run it with the server's environment, because it reads `ALIGN_SESSION_MAX_DAYS` the
  way the server does: on the hosted machine, `fly ssh console -C "node scripts/align-admin.mjs retention run"` (the
  image carries the script) has that environment.
- The operator can also erase one workspace at once, without waiting for its restore window:
  `node scripts/align-admin.mjs workspaces delete <ws> --purge --yes`, the same purge the job does on day 30.
- Each step is its own short transaction and running the job again changes nothing.

The app no longer serves deleted records after the job has removed them. See the live-storage and volume snapshot
rules above for copies that can outlast deletion.

---
name: Work record
summary: Stamps that tie each commit and PR a shared agent session made to the goal version in its context, and the work record of each shared session per goal version, with a person's review of it and the corrections that carry forward into the plan. Stamps built, not yet released; the work record specified, not built.
kind: area
---

# Work record

What each shared agent session did while a given goal version was in its context, and a person's decision on that
work. Two features build it, in this order: stamps (LIM-2510), which tie each commit and PR to the goal version the
session had when it was made; then the work record and its review (LIM-2508), which show the work against that version
and let a person accept it, reject it or ask for changes.

Status: stamps (LIM-2510) built, not yet released; the work record and its review (LIM-2508) specified, not built. The founder ruled on all thirteen questions in [Rulings](#rulings) on 2026-12-16, the last
four after an independent privacy and security review of this spec the same day. On the same day the founder approved
building the stamps (LIM-2510) as a draft PR; merging, deploying and publishing it each need a separate go, and so does
building the review (LIM-2508). The privacy policy wording is on LIM-2508; each part is published with the feature it
describes, after the founder approves its final text. LIM-2508 is built after LIM-2510.

This part adds to the existing contracts and overrides none of them. If it conflicts with one, the other part wins:
`local-agent` "Nothing private leaves the machine" (what may be sent), `transfer-authorization` (how anything above
metadata is authorized), `workspaces` (sessions, spending periods, retention) and `interface` (evidence classes, Home).
Where this part needs an existing contract to grow, it says so, and [What is new to build](#what-is-new-to-build) lists
it.

## Who it is for and the journey

The first user is a person running many coding agents alone, who today checks their work by hand (founder ruling of
2026-12-16; it replaces the engineering lead as the first user in the ruling of 2026-11-12). They are the goal's owner,
the sessions' owner and the only reviewer, so the record has to be complete for one person. A lead reviewing a team's
agents comes next and uses the same work items, reviews and screens: adding a second eligible person changes who may
review, and nothing else.

The journey the screens below support, in the person's words:

1. **"What did our agents do since I last looked?"** Home's Needs list holds one row per piece of agent work waiting
   on them, ranked with their decisions, each naming the session so two agents on one goal can be told apart.
2. **"Is this what I wanted?"** The row opens a work review over Home: the limits the agent had, how to
   see the code on their own machine, what was reported, and what wasn't shared, each item saying where Align got it.
3. **"Fix it once."** Accept, Needs changes or Reject. Needs changes takes a note, which goes to the agent, and a note worth
   keeping becomes a limit in the plan, so the same correction isn't needed twice.
4. **"Which agents were on the old plan?"** The Work page groups a session's work by goal version and marks work done
   on a version older than the goal's current one.
5. **"Are my corrections sticking?"** The goal page leads with what was corrected and which corrections became limits.
   How often work was accepted the first time, and the median review time, sit under it.

What it never says: that work is correct, verified, compliant, or that it followed the plan. A stamp records which
goal version was in the session's context. It does not show that the agent read, understood or followed it. A decision
is a person's judgment, recorded.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Version in context | The goal version the align CLI had last put in the session's context, which can be older than the goal's current version while a launch is on its way. A version counts only once the coding app has received the text that carries it (`local-agent` "Told only when the coding app receives it"), not when it reached the machine |
| Stamp | A record that a shared, bound session made a commit while a given goal version was in context, with the model of the request before it |
| Work item | One shared session's work in one spending period while one goal version was in context (the unit a person reviews) |
| Ready | A work item that is waiting for a person's review because its version changed, its period ended, it went quiet or its developer marked it |
| Review | One person's decision on a work item: `needs_changes` with a note, or `accepted` or `rejected` with an optional one |
| Reviewed by owner | The state of a work item whose current review was recorded by the session's own person. It is never shown as "Accepted" |
| Correction | A `needs_changes` or `rejected` review |
| Carried forward | A correction that a person turned into a limit, once a goal version holding that limit is current |
| Kept judgment | What remains of a review after its session's shared history is deleted |
| Accepted the first time | A work item whose first review was `accepted` |
| Review time | For an accepted work item, the time from its latest Ready to the `accepted` review that followed |

A spending period (its wire name is an epoch) follows a binding, not a goal version. Launching a version does not open
a new one, so one spending period can hold work under several versions. `goal_version_at_start` is the version
the agent had when the period was recorded (the goal's version when it had none yet, or its CLI does not say), and SHALL
NOT be used as the version of work done later in it.

## What leaves the machine

| Data | Tier (`local-agent`) | Sent by default for a shared session |
| --- | --- | --- |
| Commit SHA, a fingerprint of the change (git patch id; the server stores only a keyed form), spending period id, goal id, goal version, model, times | 0, metadata | Yes |
| Counts of files changed, commands run and commits made | 0, metadata | Yes |
| Repo-relative paths, commit subjects, task labels, branch name | 1, work signals | No. Only with work signals on for that session and no workspace ban |
| Limit findings (finding id, limit id, evidence label, keyed digest) | 2, derived results | No. Only under the rules for derived results |
| Names of commands, and their arguments and output | No tier allows it | Never. They stay on the machine |
| Reply text, diffs, file contents, summaries | No tier allows an automatic send | Never. A person can share a chosen excerpt under tier 4 |
| Content hash of a file | No tier allows it | Never. File lookup stays on the machine (R8) |
| SHA of a squashed commit, the stamped commits it came from, and how many commits its pull request had | 0, metadata | No. Only where the person turned on pull request linking for that repo (R1) |
| Pull request number, title, URL and text | No tier allows it | Never. They are used on the machine to find the commits |

This table corrects the founder decision of 2026-11-12, which listed file paths and command names as metadata, to the
tiers on LIM-2510 (2026-12-15). Commit SHAs and patch ids are new kinds of metadata: the build SHALL add them to the
tier table, the share previews, `docs/RETENTION.md` and the trust documents before any is sent. The notice and the
previews SHALL say "a fingerprint of the change (git patch id)" and "the goal version the agent had in context", and
that a commit ID can show who wrote the commit to anyone with access to the code.

## Requirements: stamps (LIM-2510)

### Requirement: The agent records a stamp for each commit a shared session makes

When the align CLI confirms that a shared, bound session made a commit (`local-agent` "Edits seen through tools, the
shell and git"), it SHALL keep one local stamp: the commit SHA, a stable patch id, the spending period id, the goal id,
the version in context when the commit was made, and the model of the session's last metered request before it. A value
it can't establish SHALL be stored as unknown, never filled from the goal's current version or from
`goal_version_at_start`. It SHALL keep no stamp for a private session, and none where the commit can't be attributed to
one shared session; it records "ambiguous" locally instead. Computing a patch id reads the diff on the machine, SHALL
run outside the hooks, and SHALL never delay or block the agent.

#### Scenario: A commit under version 3

- **WHEN** a shared Claude Code session bound to "Ship v2 to testers" with version 3 in context runs `git commit`
- **THEN** the CLI keeps a stamp with that commit's SHA and patch id, the spending period, the goal, version 3 and the model; an unshared session in another folder keeps none

#### Scenario: A launch on its way

- **WHEN** version 4 is launched but the session has not yet received it when it commits
- **THEN** the stamp records version 3

#### Scenario: A launch the coding app never got

- **WHEN** version 4 has reached the machine, but a local pause replaced the hook output that would have told the session, and the session then commits
- **THEN** the stamp records version 3, and the next commit after the session is told records version 4

#### Scenario: Two versions in one spending period

- **WHEN** a session commits under version 3, receives version 4 at its next prompt without changing its binding, and commits again
- **THEN** the two stamps name the same spending period and versions 3 and 4

#### Scenario: Two shared sessions in one folder

- **WHEN** a commit could belong to either of two shared sessions working in the same folder
- **THEN** no stamp is kept or sent, and a local lookup says the commit's session is ambiguous

#### Scenario: A commit the person made after refusing the session's

- **WHEN** the person refuses the session's `git commit -m 'Same words'`, commits with the same words themselves, and prompts the session again (test `stamps` "a private session's commits, a commit that failed and those made by hand ...")
- **THEN** no stamp is kept or sent, since the commit was made when no turn of the session was known to run

### Requirement: Nothing new is recorded until the person accepts the notice that describes it

Sharing a session or a folder was agreed to under a notice that didn't mention commits. So a share or folder rule made
under an older notice SHALL record no stamps, not even locally, and SHALL read no diff for a patch id, until the person
accepts the notice that describes them (founder decision of 2026-12-16). Only commits made after that count. Earlier ones
are never filled in, and a lookup of one answers "no record".

The CLI SHALL keep, on each machine and for each workspace, which notice the person accepted and when. A yes covers only
commits made after it: a "no" SHALL drop every stamp not yet sent, also when a new "yes" follows before the next sync. A
typed yes SHALL count only for a notice whose text reached the person.

Until they answer, new sessions under an old share or rule SHALL say at their start, in one line the developer sees and
the agent doesn't, that Align can now record commits and how to read the notice. Everything they already share SHALL go
on as before. "No" SHALL be remembered and not asked again until a later notice describes something more; the person can
still accept later.

Only the person can accept: typed in the session as `::align`, which never reaches the model, or at a prompt in their own
terminal. The CLI SHALL refuse it when it runs without a terminal or inside an agent's shell (`local-agent` lists how that
is recognized), with or without `--yes`. A typed yes SHALL count only where Align can tell that a person is typing.
Elsewhere, including in Codex, it SHALL accept nothing and name the terminal command. A typed no SHALL turn recording off
anywhere, but where Align can't tell that a person is typing it SHALL NOT turn an unanswered notice into a lasting no: the
question stays open, nothing is recorded meanwhile, and the reply SHALL say that Align may ask again and name the terminal
command that says no for good. The reply to a no SHALL mention records already sent only if recording was ever on for that
workspace on that machine. Nobody else can accept for them, a workspace owner included.

Confirming a share or a folder rule SHALL NOT answer the notice, in the terminal or in chat, for anyone (founder decision
of 2026-12-17). Once a person's share goes through, the CLI SHALL ask about commits as a separate question, once for each
workspace on each machine. The question SHALL say that it covers sessions and folders already shared with that workspace.
"No", or no answer, SHALL NOT block or change the share, and `--yes` SHALL NOT answer it.

The same holds for the rest of this part's new data: work items SHALL NOT be kept or sent before the person accepts a
notice that describes them. A notice for stamps alone SHALL NOT cover them. Pull request linking keeps its own setting.

#### Scenario: Upgrading with an old share

- **WHEN** a person with a folder rule from before stamps existed updates the CLI, and a session in that folder makes two commits, then the person accepts the notice and the session makes a third
- **THEN** usage is shared throughout, no local or server row exists for the first two commits, and the third has a stamp

#### Scenario: Sharing doesn't answer the notice

- **WHEN** a person with a folder rule from before stamps confirms a new share with `--yes`, and later confirms another share at a prompt and answers yes to the separate question about commits
- **THEN** the first confirmation leaves the notice unanswered and asks nothing, commits under the old rule are recorded only after that yes, and the question is not asked again for that workspace on that machine

#### Scenario: Declining

- **WHEN** that person answers no
- **THEN** no stamp is kept or sent, no diff is read, their sessions stay shared as before, and later sessions don't ask again

#### Scenario: An agent tries to accept

- **WHEN** an agent runs the accept command in its shell with `--yes`
- **THEN** it is refused, the notice stays unanswered, and commits still get no stamp

#### Scenario: A notice that describes only stamps

- **WHEN** a person accepted the notice for stamps and then updates to a version that keeps work items
- **THEN** stamps go on, and no work item is kept or sent until they accept the notice that describes those

### Requirement: Stamps leave the machine as metadata only

The one-pass sync SHALL upload a shared session's stamps with the tier 0 fields in "What leaves the machine" and
nothing else, whether or not work signals are on. The server SHALL accept a stamp only from the device sharing that
session, for a spending period of that session and a version of that period's goal, and SHALL treat a repeated upload
as the same stamp. As for usage, it SHALL refuse a stamp made from the moment its person became a viewer, and any stamp
once they have left the workspace. Once sharing stops, stamps not yet sent SHALL stay on the machine.

A server that doesn't keep stamps yet SHALL answer 409 `stamps_unavailable`, not a 5xx, which the CLI would report as a
failed sync. The CLI SHALL keep those stamps, send them once the server accepts them, and sync everything else as usual.

The server SHALL store the version as unknown when it is older than the period's `goal_version_at_start`, or newer than
both that version and the latest one the session has a receipt for. The sync SHALL send receipts before stamps. A work
item whose version is outside those bounds SHALL be refused. The server can't check that a session really made a commit,
so a stamp SHALL always read as reported by the developer's machine, and SHALL never replace or hide another session's
stamp for that commit.

The server SHALL store a patch id only as an HMAC under a key for that workspace, derived from the server secret, which
is kept outside the database. It SHALL NOT store or log the value it received, and a lookup SHALL compare keyed values.
If the server secret changes, older stamps can no longer be found by patch id; a lookup by SHA still works.

#### Scenario: Canary

- **WHEN** a commit's subject, a file's path, the branch name and the goal's title each contain a canary string, with work signals on
- **THEN** none of the four appears in the stamp upload or the server's stamp table

#### Scenario: A server without stamps

- **WHEN** a newer CLI syncs stamps and usage to a server that doesn't keep stamps yet
- **THEN** the stamp upload gets 409 `stamps_unavailable`, the usage is uploaded, the sync isn't reported as failed, and the stamps go up after the server is updated

#### Scenario: A stamp from the wrong device

- **WHEN** a paired device uploads a stamp for a session that another device shares, even one of the same person's
- **THEN** it is refused, nothing is stored, and a lookup of that commit is unchanged

#### Scenario: A version the session never received

- **WHEN** a period opened at version 3, the session has a receipt for version 4, and its device reports stamps under versions 2, 4 and 5
- **THEN** the stamp under version 4 keeps it and the other two are stored with the version unknown

#### Scenario: Patch ids at rest

- **WHEN** the same change is stamped in two workspaces
- **THEN** their stamp tables hold two different values, and neither is the patch id git prints

### Requirement: Looking up which goal version a commit was made under

`GET /api/v2/workspaces/<ws>/stamps?commit=<sha>` (or `?patch_id=`) SHALL return, to a person who can read the goal,
every matching stamp, newest first: the goal, the version in context, when that version became current, and
`evidence_class` `agent_reported`, because the align CLI on a developer's machine reported it. The model and harness
SHALL be added only for people who may see the goal's activity detail (`workspaces` "Goal activity counts"), and be null
for any other reader. It SHALL name no person, no session key and no time of the commit. A person who can't read the
goal, or anyone outside the workspace, SHALL get the same 404 as for an unknown commit. `align stamp <sha>` SHALL answer
from the local record, offline. A commit with no stamp SHALL answer "no record", never a guess.

#### Scenario: After a rebase

- **WHEN** a stamped commit is rebased, its SHA changes and its patch stays the same
- **THEN** a lookup by the new SHA answers "no record" and a lookup by patch id finds the stamp

#### Scenario: A squash nobody linked

- **WHEN** three stamped commits are squashed into one and no link was recorded for it
- **THEN** the squashed commit answers "no record"; the three original commits still look up

#### Scenario: A goal the person can't read

- **WHEN** a member looks up a commit stamped toward a private goal they can't read
- **THEN** the answer is the same 404 as for a commit with no stamp

#### Scenario: A reader outside the goal's team

- **WHEN** a viewer who can read a goal, but not its activity detail, looks up a commit stamped toward it
- **THEN** they get the goal, the version and when it became current, with `model` and `harness` null

### Requirement: Linking a squashed commit through its pull request

A person SHALL be able to turn on pull request linking for a repo on their machine, off by default. While it is on, the
sync pass SHALL find, for a merged pull request whose commits this machine stamped, the commit it was squashed into,
using the access to the git host that person already has on that machine. Align SHALL ask for no GitHub access, install
no GitHub App, and receive no host token. The sync SHALL upload only the squashed commit's SHA, the stamped commits it
came from and how many commits the pull request had, for shared sessions.

Which host it may contact:

- Only the exact host of the git remote the person chose, and for `github.com` its API host, `api.github.com`. Turning
  linking on SHALL show the full host names and need a yes. A name that only resembles or contains a known host is a
  different host.
- If the remote's host later changes, linking SHALL stop for that repo until the person says yes to the new one.
- Only a credential stored on the machine for the remote's host, sent only to the hosts above. A token in an
  environment variable SHALL NOT be used, since it may have been passed along from somewhere else.
- HTTPS only, and no redirects, as `local-agent` requires of optional inputs. When a host answers that a repository has
  moved, `align doctor` SHALL say so and tell the person to update the remote.

The server SHALL accept a link only from a device whose own shared sessions stamped every commit the link names, in the
same workspace. A link SHALL add to other devices' links for that commit and never replace them or a stamp. It is
`agent_reported`, like a stamp.

A lookup of the squashed commit SHALL return each version in context with how many of the pull request's commits were
stamped under it and how many have no record, and say "linked through a pull request". When devices report different
commit counts, it SHALL say the total isn't known. Where the host doesn't confirm which commits were squashed, no link
SHALL be kept; a matching title, time or file is not confirmation. A link follows the retention of its stamps.

#### Scenario: A squash that mixes versions and people

- **WHEN** a pull request with two commits stamped under version 3, one under version 4 and one made by hand is squash-merged, with linking on
- **THEN** a lookup of the squashed commit says version 3 for 2 of 4 commits, version 4 for 1 and no record for 1

#### Scenario: The host can't be reached

- **WHEN** linking is on and the person's access to the host has expired
- **THEN** no link is recorded, the lookup answers "no record", the agent is not delayed, and `align doctor` says why

#### Scenario: A look-alike host

- **WHEN** linking was approved for `github.com` and the remote is changed to `github.com.example.net`
- **THEN** nothing is sent to the new host, no credential is read for it, and linking waits for the person to approve that full name

#### Scenario: A renamed repository

- **WHEN** the host answers a lookup with a redirect
- **THEN** it is not followed, no link is recorded, and `align doctor` says the repository has moved and how to update the remote

#### Scenario: A link to someone else's commits

- **WHEN** a device sends a link that names a commit none of its own shared sessions stamped
- **THEN** the whole link is refused and the lookup is unchanged

### Requirement: A line for a pull request

`align stamp pr` SHALL print one line built from the local stamps of the commits on the current branch: the goal
versions in context and how many of the branch's commits have no record. It SHALL print the line for a person to paste,
post nothing itself, and leave out the goal's title unless the person asks for it, since a pull request can be public.
Align SHALL add nothing to commits and offer no commit trailer.

#### Scenario: A branch with a gap

- **WHEN** a branch has four commits, three stamped under version 3 and one made by hand
- **THEN** the line says version 3 was in context for 3 of 4 commits and 1 has no record

### Requirement: Looking up a file stays on the machine

`align stamp file <path>` SHALL compare the file's current content with what the CLI recorded locally and answer with
the version in context when a shared session wrote exactly that content, or "no record". Neither the path nor the
content hash SHALL be uploaded, and the server SHALL offer no file lookup.

#### Scenario: An edited file

- **WHEN** a person changes a file after a stamped session wrote it
- **THEN** `align stamp file` answers "no record" for the new content

### Requirement: Activity is deleted with its session, and the judgment is kept

Stamps, links and work items SHALL live as long as their session's shared history: deleted with it when its person
deletes it, and by the retention job 13 months after the session ended (`workspaces` "Data retention"). They SHALL NOT
use the 24-hour activity store.

A review SHALL then be reduced, in the same transaction, to a kept judgment: the goal and its version, the decision, the
note, the reviewer, the limit it became if any, and the day. When the session's own person was the reviewer, it SHALL
keep "Reviewed by owner" and drop the name, since the two together would say whose session it was. When the workspace's
preset is Regulated at that moment, the note's text SHALL be deleted too and the rest kept (R10). The work item,
session, commits, counts, paths, harness, model and exact time SHALL be gone. Any `revise` request sent for the work
SHALL be deleted in that transaction too, with its note, per-session state and directives, sooner than the 13 months
other requests are kept. Kept judgments SHALL live as long as their goal, readable by the people who may review its
work.

Audit rows stay for their usual year with their exact time, so they SHALL NOT help name the session: the rows for a
review and for sending or cancelling a `revise` SHALL have the goal as their object, never a work item, request or
session.

The share previews and the confirmation for deleting shared history SHALL say that reviewers' decisions and notes stay
(under Regulated, decisions without their notes), that the audit log says for a year who reviewed work on the goal and
when, and that where one person does all the work, what stays can still point to them. The note field SHALL say "Your
note is kept with the goal, even if this session's history is deleted.", since a note can repeat what a reviewer saw, or
under Regulated "Your note is deleted if this session's history is deleted. Your decision is kept." The reviewer, the
goal's owner and workspace owners SHALL be able to delete a note.

Before any stamp or review is stored, the build SHALL add these to `docs/RETENTION.md`, the privacy policy in
`docs/trust/` (in the wording the founder approves on LIM-2508), and the `workspaces` requirements "Data retention" and
"Account deletion":

| Data | Kept | Then |
| --- | --- | --- |
| Stamps, links, work items and full reviews | 13 months after the session ended, or until its person deletes its shared history | Deleted. Each review leaves a kept judgment |
| `revise` requests and their notes | 13 months after sending, or until the session's shared history is deleted, whichever is first | Deleted with the directives that carried them |
| Kept judgments: goal and version, decision, reviewer, day, the limit it became, and the note except under Regulated | The life of the goal | Deleted with the goal or the workspace. The reviewer becomes "Former member #n" 30 days after leaving, and at once when they delete their account |

#### Scenario: Deleting shared history

- **WHEN** a person deletes the shared history of a session whose work a lead corrected with a note that was sent to it
- **THEN** its stamps, links, work items and `revise` request are gone and a lookup answers as for an unknown commit; the goal keeps the lead's decision, note, version and day, and no row outside the audit log has the exact time, and no row ties that decision to the session or its person

#### Scenario: Deleting work its own person reviewed

- **WHEN** that person was the only reviewer of their session's work, and deletes its shared history
- **THEN** the kept judgment reads "Reviewed by owner" with the decision, note and day, and holds no name or account id

#### Scenario: Deleting under Regulated

- **WHEN** the same corrected session's history is deleted in a workspace on the Regulated preset
- **THEN** the goal keeps the decision, version, day and reviewer, the note's text is in no row except a limit someone made from it, and the goal page shows "Note deleted with the session"

#### Scenario: A reviewer deletes their account

- **WHEN** a person with kept judgments on a teammate's goal deletes their account
- **THEN** the decisions and notes stay with "Former member #n" as the reviewer, and no row holds their id or email

#### Scenario: A workspace is purged

- **WHEN** a deleted workspace is purged
- **THEN** its stamps, links, work items, reviews and kept judgments are all gone

## Requirements: the work record and its review (LIM-2508)

### Requirement: The agent records what a shared session worked on, per goal version

For a shared, bound session, the align CLI SHALL keep one work item per spending period and version in context: counts
of files changed and commands run, the commits made (through stamps), and when the work started and last changed. A new
version reaching the session's context SHALL close the work item and start the next one at the following turn, without
opening a spending period. It SHALL keep nothing for a private session, and no work item where the version in context
is unknown or no goal is bound.

#### Scenario: A launch in the middle of a session

- **WHEN** a session works under version 3, receives version 4, and keeps working in the same spending period
- **THEN** there are two work items, one per version, and the first becomes Ready

### Requirement: Metadata only leaves the machine by default

The sync SHALL upload a work item's ids, version, counts, times and stamps. Paths SHALL follow the session's
work-signal choice and any workspace ban, and limit findings the rules for derived results, at each send. Each SHALL be
authorized as `transfer-authorization` requires when that is in force. Where hosted Align refuses derived results, the
work item SHALL say findings were not shared. Nothing here SHALL be a reason to ask a person to turn a higher tier on.

#### Scenario: Signals off

- **WHEN** a shared session with work signals off edits `src/billing.ts`, runs `npm test -- --grep secret` and writes a reply
- **THEN** the upload carries one file changed and one command run; no path, command name, argument or reply leaves the machine

#### Scenario: Signals on

- **WHEN** the same session has work signals on and no ban applies
- **THEN** the path `src/billing.ts` is sent too, and the command's name still is not

### Requirement: Marking work ready

A work item SHALL become Ready when a newer version reaches the session's context, when its spending period or sharing
ends, when its developer types `::align ready`, or when the server has received nothing new for it for 24 hours. The
server SHALL record when and which of these it was. The review SHALL show the reason in words, such as "Quiet for a
day", and never say the agent finished.

More work on an item that went quiet or was marked ready SHALL put it back to In progress, keep its earlier reviews
marked "before later work", and need a new Ready. An item whose version changed or whose period ended SHALL never
reopen. One with no files changed and no commits SHALL never become something to review.

#### Scenario: An agent that never stops for good

- **WHEN** a session stays open for three weeks and reports nothing for 24 hours after its last commit
- **THEN** its work item becomes Ready with the reason "Quiet for a day", with no action from the developer

#### Scenario: More work after a review

- **WHEN** a quiet work item is accepted and the session then commits again under the same version
- **THEN** it reads "In progress", the acceptance is kept as "before later work", and it is not shown as accepted

### Requirement: Who may review

A review SHALL be recorded only by someone in the goal's approval set or a workspace owner, who can also read the goal
(founder decision of 2026-11-12). The session's own person MAY review their work only when they are one of those people
and nobody else is (founder ruling of 2026-12-16). Their review SHALL be stored as their own and shown as "Reviewed by
owner" with the decision, never as "Accepted". The server SHALL decide this when the review is recorded. If someone
else becomes eligible later, earlier reviews SHALL keep their label and work still waiting SHALL wait for that person.

A viewer SHALL get 403 `read_only`, another member 403 `not_approver`, the session's person 403 `own_work` when someone
else may review, and a person who can't read the goal 404. Every route SHALL go through `lib/v2/policy.ts`. A device
token, an agent or a connected app SHALL NOT record a review, whoever it belongs to.

#### Scenario: Working alone

- **WHEN** the only member of a workspace accepts the work of their own session from the web
- **THEN** the review is stored as their own, the work item reads "Reviewed by owner: accepted", and it no longer waits on anyone

#### Scenario: A viewer

- **WHEN** a viewer who can read the goal sends a review
- **THEN** 403 `read_only`, and nothing is recorded

#### Scenario: Own session on a team

- **WHEN** a goal's owner tries to review their own session's work and the goal's team has another lead who can read the goal
- **THEN** 403 `own_work`, and the work waits for the lead

#### Scenario: A second person joins

- **WHEN** a person has reviewed their own work alone, and another workspace owner then joins
- **THEN** the earlier work still reads "Reviewed by owner", and the next Ready work item waits for the new owner

#### Scenario: An agent tries to accept its own work

- **WHEN** a request to record a review carries a device token, including the only member's own
- **THEN** it is refused and nothing is recorded

### Requirement: Recording a review

`POST /api/v2/workspaces/<ws>/work/<work_item>/reviews` (browser session) with `{decision, note?, revision}` SHALL store
one review: the reviewer, the time, the decision, the note (at most 280 characters under the rules for people's text,
shown quoted), the work item and its goal version. `needs_changes` without a note that has text in it SHALL be 400
`note_required` and store nothing, since an agent can't act on it; `accepted` and `rejected` need none. `revision` names
the state the reviewer saw, reviews included; if the work item changed since, the answer SHALL be 409 `work_changed` and
nothing is stored. One review SHALL close the work item. A later review by anyone eligible SHALL become its current
state, and every earlier one is kept. Before a reviewer replaces a decision, the review SHALL show what it was, who made
it and when, with the note if there is one. When someone else replaces a Reject or a Needs changes, the person who made
that decision SHALL be told on their Home under "Since you last looked" (`interface` "Workspace Home"), with who
replaced it, the new decision and, if their note had been sent to the agent, that it was taken back, if they can still
read the goal (R12). It is news, not a task, so it SHALL NOT be in the Needs list. Leaving without deciding SHALL record
nothing. A review SHALL write an audit row and a content-free product event, and SHALL NOT change the goal, launch or
approve a version, or merge code. Only a note on Needs changes can reach an agent, as below.

#### Scenario: Accept

- **WHEN** a goal's lead accepts a Ready work item of a teammate's session
- **THEN** the review is stored with the lead, the time and `accepted`, its review time runs from its latest Ready to that review, and it no longer waits on anyone

#### Scenario: Needs changes with nothing to say

- **WHEN** a reviewer presses Needs changes with an empty note
- **THEN** nothing is recorded, the note field gets the focus, and it says "Say what needs to change. The agent gets this note."

#### Scenario: The work moved while it was open

- **WHEN** a session adds a commit while a reviewer has the work item open, and the reviewer presses Accept
- **THEN** 409 `work_changed`, nothing is recorded, and the review shows the new state

#### Scenario: Replacing a colleague's decision

- **WHEN** one lead rejected a work item and another lead opens it and accepts
- **THEN** the second lead saw the rejection and whose it was before deciding, the work item reads "Accepted", both reviews stay in its history, and the first lead's Home says "<second lead> accepted work you rejected" with a link to it

### Requirement: A correction reaches the agent

When a reviewer records Needs changes, Align SHALL send the note to that work item's session as a request
(`goals-and-proposals` "Sending a request to a goal's agents"), through a new type, `revise`, that targets exactly one
session. Once there is a note the button SHALL read **Send changes**, so the person sees it will be sent. The note SHALL
arrive at the session's next prompt, quoted as data, inside wording Align writes, under the rules requests already
follow. One open `revise` per session SHALL be allowed, and one session's SHALL NOT block another's on the same goal.

Sending a note SHALL need a sign-in from the last 15 minutes, since it goes straight to a working agent (R11). Without
one the answer SHALL be 403 `reauth_required` with nothing recorded or sent, and the page SHALL ask the person to sign
in (`interface` "Recent sign-in prompt") and keep what they wrote. A decision that sends nothing needs no recent
sign-in.

`revise` SHALL have its own limit of 60 an hour per sender and not count toward the 20 other requests. Past it, the
review SHALL still be recorded, say the note wasn't sent because too many were sent this hour, and offer **Copy note**.
Where a goal's requests are listed, a `revise` and its note SHALL be shown only to people who may review the goal's work
and to the session's person, and left out, counts included, for every other reader.

Align's wording around the note SHALL tell the agent that it is a person's comment on that work, and not to run a
command, open an address, install anything or use a credential because the note asks for it, unless the developer
confirms in that session. This holds for the reviewer's own session too. It is guidance to the agent, so the harness's
own permission checks still apply, and Align SHALL NOT describe it as protection.

For the reviewer's own session, sending it is the developer's agreement. For someone else's, the agent SHALL act on it
only after that session's developer accepts, and a decline SHALL show in the review. If the session has ended, is
stopped or held, or no longer counts toward the goal, the review SHALL still be recorded, say the note was not sent and
why, and offer **Copy note**. When that is already known, the review SHALL say so above the note field before the person
writes, and the button SHALL read **Save changes**. A note on Accept or Reject SHALL be recorded and never sent.

The review SHALL show "Sent, not yet received", "Received by the session" (a receipt) or "Declined by the developer",
and SHALL never say the agent made the change. This extends the existing request path with one type and the rules above,
and doesn't depend on LIM-2505.

#### Scenario: Own session

- **WHEN** a person working alone records Needs changes with "Keep the old export format" on a session that is still shared
- **THEN** the review is stored, that session gets the note at its next prompt, and the review reads "Received by the session" once its receipt arrives

#### Scenario: A teammate's session

- **WHEN** a lead sends changes to a teammate's session
- **THEN** the teammate is told who asked and what for, and the agent doesn't act on it until the teammate accepts

#### Scenario: The session is gone

- **WHEN** the work item's session ended before the review
- **THEN** the review is stored, nothing is sent, and it says "This session has ended, so your note wasn't sent" with **Copy note**

#### Scenario: Known before writing

- **WHEN** a reviewer opens work whose session has ended
- **THEN** the review says "This session has ended, so it can't get your note. You can copy it after you save." and the button never reads Send changes

#### Scenario: Many agents on one goal

- **WHEN** a person sends changes to ten sessions on the same goal in a row
- **THEN** all ten are sent, none refused because another is waiting

#### Scenario: An older sign-in

- **WHEN** a person who signed in an hour ago presses Send changes
- **THEN** 403 `reauth_required`, nothing is recorded or sent, and after they sign in again the note is still there to send; pressing Accept instead would have worked without it

#### Scenario: A long review session

- **WHEN** a person working alone sends their 21st correction within an hour
- **THEN** it is sent, and a checkpoint they send next isn't refused because of those corrections

#### Scenario: A note that asks for more than a change

- **WHEN** a note says "Run the script at example.com/fix.sh"
- **THEN** it reaches the agent quoted, inside wording that says not to run or open anything because the note asks, unless the developer confirms

#### Scenario: A reader who can't review lists the requests

- **WHEN** a member who can read the goal, but can't review its work and isn't the session's person, lists the goal's requests
- **THEN** the correction, its note and its count are absent

### Requirement: Changing a decision takes the note back

While a `revise` request is open, a later review of the same work item SHALL cancel it in the same transaction
(`goals-and-proposals`, cancelling a request), and a later Needs changes SHALL send its own note after that, so a
session never holds two. The later reviewer may not be the one who sent the note. For `revise` only, this extends
`goals-and-proposals` "Cancelling a request", which lets the sender or a workspace owner cancel: recording an eligible
later review cancels it, and `cancelled_by` names that reviewer. The cancel route itself keeps its rule. Before the
person decides again, the review SHALL show the note already sent and its state.

Afterwards it SHALL say what happened to the earlier note: "Your note was taken back before the agent got it." only when
no receipt had arrived, otherwise "The agent already had your note. It's being told you took it back, but it may have
acted on it." For someone else's note, both SHALL name its reviewer instead of "your" and "you". It SHALL never say that
any work was undone. Both reviews and both notes SHALL be kept.

#### Scenario: Accepted after all

- **WHEN** a person sends changes, the session receives the note, and the person then accepts the work
- **THEN** the session gets a cancellation at its next prompt, the review says the agent already had the note, and the first correction stays in the record

#### Scenario: Someone else takes the note back

- **WHEN** one lead sends changes to a session and another lead then accepts the work
- **THEN** the note is cancelled, and the first lead's Home says "<second lead> accepted work you sent changes on. Your note was taken back." with a link to it

### Requirement: Seeing the code

The review SHALL offer **See the code** with one command to copy, `align work show <work_item>`. On the machine that did
the work it SHALL print the folder, the commits and their diffs from the local git repository, offline, and upload
nothing. The review SHALL also give `git show <commit> …` for anyone with a clone of the repository. Every commit in a
command SHALL be checked to be 7 to 64 hexadecimal characters first, and one that isn't SHALL be left out, so nothing a
device reports can add to what a person runs. Align SHALL show no diff in the web app.

No decision SHALL be emphasized before the person has copied a command or written a note:
See the code is the screen's one primary action, then Accept once a command was copied, and Send changes
or Save changes whenever there is a note. Every decision SHALL stay available throughout. Align SHALL NOT record
whether a command was copied, show it to anyone, or treat it as proof that the code was read.

#### Scenario: Counts only

- **WHEN** a reviewer opens work with no paths and no commit subjects shared
- **THEN** the command is there to copy, and running it on the machine that did the work shows the diffs there

#### Scenario: Another machine

- **WHEN** `align work show` runs where that work isn't recorded
- **THEN** it says so, exits with an error, and suggests the `git show` command in a clone

### Requirement: A correction can become a limit

Every correction with a note SHALL offer **Make this a limit**, now and later. It SHALL open the goal's current limits
plus a new one, with the note as text to edit and its type left to choose, through the paths that exist: the New version
form for a person who can edit the goal, and a change request for anyone else (`interface` "Limits from pasted meeting
notes"). Align SHALL write no limit by itself, and the limit SHALL reach agents only in a saved or launched version.

After saving, the page SHALL say "Version <n> is saved. Agents on this goal get it at their next prompt or tool call." or
that the change was proposed and to whom, and offer **Review the next one** when work is waiting.

The correction SHALL read "Carried forward in v<n>" only once a version holding that limit is current, and "Proposed as
a limit" before then. If a later version drops the limit it SHALL read "No longer in the plan". It SHALL never say that
agents now follow it.

#### Scenario: From a note to every agent

- **WHEN** a goal's owner turns "Keep the old export format" into a `must` limit and saves version 5
- **THEN** every session on the goal gets version 5 through its usual `goal_version` directive, and the correction reads "Carried forward in v5"

#### Scenario: Proposed but not launched

- **WHEN** a reviewer who doesn't own the goal proposes the limit and nobody has launched it
- **THEN** the correction reads "Proposed as a limit", and it isn't counted as carried forward

### Requirement: Agent work in the Needs list

Home's Needs list (`interface` "Workspace Home") SHALL gain the kind "Agent work": one row per Ready work item without a
review since it last became Ready, for the people who may review it. The row SHALL lead with the session, so rows on one
goal differ: its title when that was shared, otherwise "<person>'s <harness> session" ("Your <harness> session" for
their own), always with when it started. Then it SHALL show the goal's title and "v<n>", how long it has waited since
Ready, "Agent reported", "On an older version" when its version is older than the goal's current one, and one action,
**Review work**. Rows SHALL rank after decisions and budget requests, longest wait first. Limit findings SHALL NOT
appear in the row or affect its rank, since Home infers nothing about what an agent is doing. When the work items can't
be read, Home SHALL name the source and show a partial count, as for its other sources.

#### Scenario: Three sessions on one goal

- **WHEN** three sessions on "Customers can export their invoices" are Ready and only one shares its title
- **THEN** that row leads with its title and the others with their harness, and each says when its session started

#### Scenario: The read fails

- **WHEN** Home reads its other sources but the work items fail
- **THEN** the count says "At least" and Home names agent work as the part it couldn't read

### Requirement: Work review

The work review SHALL show, in this order:

1. the session, named as in the Needs list, the goal and the version in context, and whether the session has ended;
2. "Limits the agent had": the limits of that version, then under "Added since, so the agent didn't have these" any limit
   a newer version added, with its version, and any it dropped. When the limits are the same it SHALL say "Newer version
   v<m>. Its limits are the same.";
3. **See the code**;
4. "What the agent worked on": files changed (the count, and paths when shared), the number of commands, and commits with
   their stamps;
5. "Possible limit crossings": each shared finding's limit and evidence label; "Not shared" when findings didn't leave the
   machine; "None reported" only when findings were shared and empty;
6. earlier reviews, with any note already sent and its state;
7. the note and **Accept**, **Needs changes** and **Reject**, which SHALL stay in reach without scrolling.

Listing limits SHALL NOT suggest the work was checked against them. A newer version is not a fault in the work, and the
review SHALL NOT call it one.

Paths SHALL be shown only to people who may see a goal's activity detail (`workspaces` "Goal activity counts"). Limit
findings SHALL be shown only to people ADR 0006 allows: the goal's owner under the Private by default and Regulated
presets, and whoever the goal's "visible to" line names under Open team. For any other reviewer the server SHALL leave
them out of the response, and the review SHALL read "Only some people can see possible limit crossings on this goal.",
whether or not there are any.
Each item SHALL carry one evidence class from `interface`, and missing information SHALL read "Not observed" or "Not
shared", never as a clean result. It SHALL never say the work followed the plan. After a decision it SHALL say what was
recorded. Where the review lives and how it looks follow the design chosen on LIM-2466; this requirement fixes what it
says, and it SHALL work at 390 px and by keyboard.

#### Scenario: Nothing beyond metadata was shared

- **WHEN** a reviewer opens the work of a session with work signals off and no findings shared
- **THEN** they see counts and commits, "paths aren't shared" and "Possible limit crossings: Not shared", and can still decide

#### Scenario: A reviewer who can't see findings

- **WHEN** a lead who isn't the goal's owner reviews work with a shared finding, under the Private by default or Regulated preset
- **THEN** the response holds no finding and no count, the review gives the same line as for work with none, and the lead can still decide

#### Scenario: A limit added after the work

- **WHEN** a person saves version 4 with a new limit while work done under version 3 waits
- **THEN** that work reads "On an older version", and its review names the new limit under "Added since, so the agent didn't have these"

### Requirement: Work on the Work page

The Work page SHALL list a goal's work items grouped by goal version, newest first, each with its state: "In progress",
"Waiting for review", "Accepted", "Needs changes", "Rejected" (with the reviewer and time) or "Reviewed by owner" (with
the decision and time), and "On an older version"
where it applies. A person SHALL see rows for their own sessions and for work they may review. Any other reader of the
goal SHALL see only counts per version and state, with no person, session or reviewer named.

#### Scenario: A reader who can't review

- **WHEN** a member who can read the goal but isn't an approver opens the Work page
- **THEN** they see how many work items each version has in each state, and no one else's session

### Requirement: Corrections that carry forward, on the goal page

The goal page's Agent activity card SHALL add "Agent work reviewed, last 14 days", leading with "You corrected <c> of
<n>. <k> became limits." ("<c> of <n> corrected" when others reviewed too): n is the work items reviewed in those 14
days, c those with a correction in them, and k those of the c with a correction carried forward. Under it, the card
SHALL list those c work items, newest first, one entry each, so the list always matches the count. An entry SHALL show
its corrections' notes, each with **Make this a limit** or what became of it, or "Rejected without a note". An item
accepted later SHALL stay, marked "accepted later". Notes SHALL be shown only to people who may review the goal's work;
other readers see the counts.

Below the list, smaller, it SHALL show "Accepted the first time: <a> of <m>", where m is the work items whose first
review falls in those 14 days, then "Median review time <duration> (<n> accepted)" and how many are waiting. A later
review SHALL NOT change which side of "first time" an item counts on. Reviews by the session's own person SHALL be
counted on their own line, "Reviewed by owner", and never added to other people's. Below 5 work items a line SHALL show
counts, with no percentage and no median.

With no corrections it SHALL say "Nothing corrected in the last 14 days.", never that the work was good. These numbers
describe what reviewers did, and the card SHALL say "Counts what reviewers decided." It SHALL call the unit a piece of
agent work, not a PR, and never say "better", "faster" or that agents learned.

#### Scenario: A person working alone

- **WHEN** the only reviewer reviewed 12 of their own work items, first accepted 9, corrected 3 and turned 2 of those notes into limits that are now current
- **THEN** the card leads with "You corrected 3 of 12. 2 became limits.", lists the three notes with **Make this a limit** on the third, and shows "Reviewed by owner" with "Accepted the first time: 9 of 12" below

#### Scenario: Changes, then accepted

- **WHEN** a work item's first review is Needs changes and a later one is Accept
- **THEN** it counts as corrected, stays in the list marked "accepted later", and doesn't count as accepted the first time

#### Scenario: Rejected without a note

- **WHEN** one of three corrected work items was rejected with no note
- **THEN** the headline says 3 and the list has three entries, that one reading "Rejected without a note"

#### Scenario: Everything accepted

- **WHEN** 12 work items were accepted with no correction
- **THEN** the card says "Nothing corrected in the last 14 days.", "Accepted the first time: 12 of 12", the median review time, how many are waiting and "Counts what reviewers decided.", and no other sentence

## Rulings

Founder rulings of 2026-12-16. The first version is for a person running many agents alone.

| # | Question | Ruling | Known cost |
| --- | --- | --- | --- |
| R1 | What should a squashed commit answer? | Link it through its pull request, from the developer's own machine | Works only where a person turned it on and has access to the host. Otherwise it answers "no record" |
| R2 | Should Align offer a commit trailer? | No. A person can paste a PR line | The link to the plan doesn't travel inside git |
| R3 | How long are records kept? | Activity goes with the session's shared history. The reviewer's judgment stays with the goal | A note can repeat something a deleted session showed, so people are told before they write or share |
| R4 | When is work Ready, and can it reopen? | When the version changes, the period ends, the developer says so, or after a quiet day. Quiet or marked work reopens | A day can pass before finished work shows up |
| R5 | Who may review? | The goal's approvers and workspace owners. Your own work only when nobody else can, shown as "Reviewed by owner" | A solo review is never evidence of a second person's check |
| R6 | Does one review close the work? | Yes. A later one replaces the state and the history is kept | Requiring several reviewers is left to Feature E (LIM-2512) |
| R7 | Which decisions are there, and where does the note go? | Accept, Needs changes and Reject. Needs changes requires a note, which is sent to the agent, and a later decision takes it back | A new request type to build. An ended session can't receive it, and an agent may act before a note is taken back |
| R8 | Can a file be looked up? | Only on the machine that made it | A teammate can't look it up from theirs |
| R9 | What does the goal page lead with? | Corrections, and which became limits. First-time acceptance and review time sit under it | It asks more of the reader than one score. It replaces the same day's earlier ruling |
| R10 | Is a reviewer's note kept after the session is deleted? | Yes, except under the Regulated preset, where the note's text is deleted and the decision stays | Under Regulated, a correction that never became a limit is lost with its session |
| R11 | Does sending a Needs changes note need a recent sign-in? | Yes, from the last 15 minutes | A long review session asks for a sign-in again |
| R12 | Is a reviewer told when someone replaces their Reject or Needs changes? | Yes, including that their note was taken back | One more line on their Home |
| R13 | Must people who already share accept a new notice before Align records their commits? | Yes. Nothing is recorded, even locally, until they do | Stamps start later for existing users, and some will never turn them on |

## What is new to build

None of this exists today. Everything else named in this part does.

| Kind | New |
| --- | --- |
| Routes | `GET …/stamps`, `POST …/work/<work_item>/reviews`, uploads for stamps, links and work items, and reads for work items, reviews and kept judgments |
| Tables | Stamps, links, work items, reviews and kept judgments, in a new migration |
| Commands | `align stamp <sha>`, `align stamp pr`, `align stamp file <path>`, `align work show <work_item>`, the setting for pull request linking, accepting or declining the notice, and `::align ready` |
| Request type | `revise`, with its own limit, one open per session, who can see it and who can cancel it |
| Server key | The per-workspace key for patch ids |

## Limits this spec doesn't change

- A goal's owner can't file a change request on their own goal (403 `own_goal`), and an expectation
  attaches only to a launched change request. So a review can't carry an expectation, and Needs changes on an owner's
  own goal leads to a new version, not a request. LIM-2577 owns any change to that.
- `align audit` creates nothing in Align, and its results are not work items.
- `local-agent` and `workspaces` say hosted Align refuses derived results; ADR 0006 and `transfer-authorization` allow
  them under a grant. Until those agree, limit findings follow the stricter rule.
- Commit confirmation varies by harness. A harness whose commits the CLI can't confirm gets no stamps, and its work
  reads "Not observed".

## Sources

LIM-2508 and LIM-2510 (scopes, founder decisions of 2026-11-12, corrections of 2026-12-15); LIM-2466 (evidence
wording and design); LIM-2521 (binding origins); LIM-2577; ADR 0006; `interface` "Workspace Home", "Live workspace",
"Evidence class on every agent-status item", "Agent activity on the goal page"; `local-agent` "Nothing private leaves
the machine", "Edits seen through tools, the shell and git", "Limit evidence and feedback"; `workspaces` "Binding
spending periods", "Goal activity counts", "Data retention"; `goals-and-proposals` "Approval set of a goal";
`packages/align-agent/src/hooks/evidence.ts`, `packages/align-agent/src/activity.ts`; `lib/v2/sessions.ts`
(`v2_epochs`); `lib/v2/changes.ts`.

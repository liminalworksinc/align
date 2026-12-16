---
name: Work record
summary: Stamps that tie each commit and PR a shared agent session made to the goal version in its context, and the work record of each shared session per goal version, with a person's review of it and the corrections that carry forward into the plan. Specified, not built.
kind: area
---

# Work record

What each shared agent session did while a given goal version was in its context, and a person's decision on that
work. Two features build it, in this order: stamps (LIM-2510), which tie each commit and PR to the goal version the
session had when it was made; then the work record and its review (LIM-2508), which show the work against that version
and let a person accept it, reject it or ask for changes.

Status: specified, not built, and not authorized to build. The founder ruled all nine questions in
[Rulings](#rulings) on 2026-12-16. Building still needs a privacy and security review and a separate go. LIM-2508 is
built after LIM-2510.

This part adds to the existing contracts and overrides none of them. If it conflicts with one, the other part wins:
`local-agent` "Nothing private leaves the machine" (what may be sent), `transfer-authorization` (how anything above
metadata is authorized), `workspaces` (sessions, spending periods, retention) and `interface` (evidence classes, Home).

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
| Version in context | The goal version the align CLI had last put in the session's context, which can be older than the goal's current version while a launch is on its way |
| Stamp | A record that a shared, bound session made a commit while a given goal version was in context, with the model of the request before it |
| Work item | One shared session's work in one spending period while one goal version was in context (the unit a person reviews) |
| Ready | A work item that is waiting for a person's review because its version changed, its period ended, it went quiet or its developer marked it |
| Review | One person's decision on a work item: `accepted`, `needs_changes` with a note, or `accepted` or `rejected` with an optional one |
| Reviewed by owner | The state of a work item whose current review was recorded by the session's own person. It is never shown as "Accepted" |
| Correction | A `needs_changes` or `rejected` review |
| Carried forward | A correction that a person turned into a limit, once a goal version holding that limit is current |
| Kept judgment | What remains of a review after its session's shared history is deleted |
| Accepted the first time | A work item whose first review was `accepted` |
| Review time | For an accepted work item, the time from its latest Ready to the `accepted` review that followed |

A spending period (its wire name is an epoch) follows a binding, not a goal version. Launching a version does not open
a new one, so one spending period can hold work under several versions. `goal_version_at_start` is the version when
the period opened, and SHALL NOT be used as the version of work done later in it.

## What leaves the machine

| Data | Tier (`local-agent`) | Sent by default for a shared session |
| --- | --- | --- |
| Commit SHA, patch id, repo id, spending period id, goal id, goal version, model, times | 0, metadata | Yes |
| Counts of files changed, commands run and commits made | 0, metadata | Yes |
| Repo-relative paths, commit subjects, task labels, branch name | 1, work signals | No. Only with work signals on for that session and no workspace ban |
| Limit findings (finding id, limit id, evidence label, keyed digest) | 2, derived results | No. Only under the rules for derived results |
| Names of commands, and their arguments and output | No tier allows it | Never. They stay on the machine |
| Reply text, diffs, file contents, summaries | No tier allows an automatic send | Never. A person can share a chosen excerpt under tier 4 |
| Content hash of a file | No tier allows it | Never. File lookup stays on the machine (R8) |
| SHA of a squashed commit and the stamped commits it came from | 0, metadata | No. Only where the person turned on pull request linking for that repo (R1) |
| Pull request number, title, URL and text | No tier allows it | Never. They are used on the machine to find the commits |

This table corrects the founder decision of 2026-11-12, which listed file paths and command names as metadata, to the
tiers on LIM-2510 (2026-12-15). Commit SHAs and patch ids are new kinds of metadata: the build SHALL add them to the
tier table, the share previews, `docs/RETENTION.md` and the trust documents before any is sent. A commit SHA
identifies a commit to anyone who can read the repository, so previews SHALL say so.

## Requirements: stamps (LIM-2510)

### Requirement: The agent records a stamp for each commit a shared session makes

When the align CLI confirms that a shared, bound session made a commit (`local-agent` "Edits seen through tools, the
shell and git"), it SHALL keep one local stamp: the commit SHA, a stable patch id, the repo id, the spending period id,
the goal id, the version in context when the commit was made, and the model of the session's last metered request
before it. A value it can't establish SHALL be stored as unknown, never filled from the goal's current version or from
`goal_version_at_start`. It SHALL keep no stamp for a private session, and none where the commit can't be attributed to
one shared session; it records "ambiguous" locally instead. Computing a patch id reads the diff on the machine, SHALL
run outside the hooks, and SHALL never delay or block the agent.

#### Scenario: A commit under version 3

- **WHEN** a shared Claude Code session bound to "Ship v2 to testers" with version 3 in context runs `git commit`
- **THEN** the CLI keeps a stamp with that commit's SHA and patch id, the spending period, the goal, version 3 and the model; an unshared session in another folder keeps none

#### Scenario: A launch on its way

- **WHEN** version 4 is launched but the session has not yet received it when it commits
- **THEN** the stamp records version 3

#### Scenario: Two versions in one spending period

- **WHEN** a session commits under version 3, receives version 4 at its next prompt without changing its binding, and commits again
- **THEN** the two stamps name the same spending period and versions 3 and 4

#### Scenario: Two shared sessions in one folder

- **WHEN** a commit could belong to either of two shared sessions working in the same folder
- **THEN** no stamp is kept or sent, and a local lookup says the commit's session is ambiguous

### Requirement: Stamps leave the machine as metadata only

The one-pass sync SHALL upload a shared session's stamps with the tier 0 fields in "What leaves the machine" and
nothing else, whether or not work signals are on. The server SHALL accept a stamp only from the device sharing that
session, for a spending period of that session and a version of that period's goal, and SHALL treat a repeated upload
as the same stamp. Once sharing stops, stamps not yet sent SHALL stay on the machine.

#### Scenario: Canary

- **WHEN** a commit's subject, a file's path, the branch name and the goal's title each contain a canary string, with work signals on
- **THEN** none of the four appears in the stamp upload or the server's stamp table

### Requirement: Looking up which goal version a commit was made under

`GET /api/v2/workspaces/<ws>/stamps?commit=<sha>` (or `?patch_id=`) SHALL return, to a person who can read the goal,
every matching stamp, newest first: the goal, the version in context, when that version became current, the model, the
harness, and `evidence_class` `agent_reported`, because the align CLI on a developer's machine reported it. It SHALL
name no person and no session key. A person who can't read the goal, or anyone outside the workspace, SHALL get the
same 404 as for an unknown commit. `align stamp <sha>` SHALL answer from the local record, offline. A commit with no
stamp SHALL answer "no record", never a guess.

#### Scenario: After a rebase

- **WHEN** a stamped commit is rebased, its SHA changes and its patch stays the same
- **THEN** a lookup by the new SHA answers "no record" and a lookup by patch id finds the stamp

#### Scenario: A squash nobody linked

- **WHEN** three stamped commits are squashed into one and no link was recorded for it
- **THEN** the squashed commit answers "no record"; the three original commits still look up

#### Scenario: A goal the person can't read

- **WHEN** a member looks up a commit stamped toward a private goal they can't read
- **THEN** the answer is the same 404 as for a commit with no stamp

### Requirement: Linking a squashed commit through its pull request

A person SHALL be able to turn on pull request linking for a repo on their machine, off by default. While it is on, the
sync pass SHALL find, for a merged pull request whose commits this machine stamped, the commit it was squashed into,
using the access to the git host that person already has on that machine. Align SHALL ask for no GitHub access, install
no GitHub App, and receive no host token. The sync SHALL upload only the squashed commit's SHA and the stamped commits it
came from, for shared sessions.

A lookup of the squashed commit SHALL return each version in context with how many of the pull request's commits were
stamped under it and how many have no record, and say "linked through a pull request". Where the host doesn't confirm
which commits were squashed, no link SHALL be kept; a matching title, time or file is not confirmation. A link follows
the retention of its stamps. Before this is turned on, the CLI SHALL name the host it will contact.

#### Scenario: A squash that mixes versions and people

- **WHEN** a pull request with two commits stamped under version 3, one under version 4 and one made by hand is squash-merged, with linking on
- **THEN** a lookup of the squashed commit says version 3 for 2 of 4 commits, version 4 for 1 and no record for 1

#### Scenario: The host can't be reached

- **WHEN** linking is on and the person's access to the host has expired
- **THEN** no link is recorded, the lookup answers "no record", the agent is not delayed, and `align doctor` says why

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

A review SHALL then be reduced, in the same transaction, to a kept judgment: the goal and its version, the decision,
the note, the reviewer, whether it was "Reviewed by owner", the limit it became if any, and the day. The work item,
session, commits, counts, paths, harness, model and exact time SHALL be gone, and nothing SHALL link back to them.
Kept judgments SHALL live as long as their goal, readable by the people who may review its work, and follow the
workspace's rules for former members and purges.

The share previews and the confirmation for deleting shared history SHALL say that reviewers' decisions and notes stay.
The note field SHALL say "Your note is kept with the goal, even if this session's history is deleted.", since a note can
repeat what a reviewer saw. The reviewer and workspace owners SHALL be able to delete a note.

#### Scenario: Deleting shared history

- **WHEN** a person deletes the shared history of a session whose work a lead corrected with a note
- **THEN** its stamps, links and work items are gone and a lookup answers as for an unknown commit; the goal keeps the lead's decision, note, version and day, and no row ties them to the session or its person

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

`POST /api/v2/workspaces/<ws>/work/<work_item>/reviews` (browser session) with `{decision, note?, revision}` SHALL
store one review: the reviewer, the time, the decision, the note (at most 280 characters under the rules for people's
text, shown quoted), the work item and its goal version. `needs_changes` without a note that has text in it SHALL be
400 `note_required` and store nothing, since an agent can't act on it; `accepted` and `rejected` need none. `revision` names the state the reviewer saw; if the work item
changed since, the answer SHALL be 409 `work_changed` and nothing is stored. One review SHALL close the work item. A
later review by anyone eligible SHALL become its current state, and every earlier one is kept. Leaving without deciding
SHALL record nothing. A review SHALL write an audit row and a content-free product event, and SHALL NOT change the
goal, launch or approve a version, or merge code. Only a note on Needs changes can reach an agent, as below.

#### Scenario: Accept

- **WHEN** a goal's lead accepts a Ready work item of a teammate's session
- **THEN** the review is stored with the lead, the time and `accepted`, its review time runs from its latest Ready to that review, and it no longer waits on anyone

#### Scenario: Needs changes with nothing to say

- **WHEN** a reviewer presses Needs changes with an empty note
- **THEN** nothing is recorded, the note field gets the focus, and it says "Say what needs to change. The agent gets this note."

#### Scenario: The work moved while it was open

- **WHEN** a session adds a commit while a reviewer has the work item open, and the reviewer presses Accept
- **THEN** 409 `work_changed`, nothing is recorded, and the review shows the new state

### Requirement: A correction reaches the agent

When a reviewer records Needs changes, Align SHALL send the note to that work item's session as a request
(`goals-and-proposals` "Sending a request to a goal's agents"), through a new type, `revise`, that targets exactly one
session. Once there is a note the button SHALL read **Send changes**, so the person sees it will be sent. The note SHALL arrive at the session's
next prompt, quoted as data, inside wording Align writes, under the rules requests already follow. One open `revise` per
session SHALL be allowed, and one session's SHALL NOT block another's on the same goal.

For the reviewer's own session, sending it is the developer's agreement. For someone else's, the agent SHALL act on it
only after that session's developer accepts, and a decline SHALL show in the review. If the session has ended, is
stopped or held, or no longer counts toward the goal, the review SHALL still be recorded, say the note was not sent and
why, and offer **Copy note**. When that is already known, the review SHALL say so above the note field before the person
writes, and the button SHALL read **Save changes**. A note on Accept or Reject SHALL be recorded and never sent.

The review SHALL show "Sent, not yet received", "Received by the session" (a receipt) or "Declined by the developer",
and SHALL never say the agent made the change. This extends the existing request path with one type and its one-per-session rule, and doesn't depend on LIM-2505.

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

### Requirement: Changing a decision takes the note back

While a `revise` request is open, a later review of the same work item SHALL cancel it in the same transaction
(`goals-and-proposals`, cancelling a request), and a later Needs changes SHALL send its own note after that, so a
session never holds two. Before the person decides again, the review SHALL show the note already sent and its state.

Afterwards it SHALL say what happened to the earlier note: "Your note was taken back before the agent got it." only
when no receipt had arrived, otherwise "The agent already had your note. It's being told you took it back, but it may
have acted on it." It SHALL never say that any work was undone. Both reviews and both notes SHALL be kept.

#### Scenario: Accepted after all

- **WHEN** a person sends changes, the session receives the note, and the person then accepts the work
- **THEN** the session gets a cancellation at its next prompt, the review says the agent already had the note, and the first correction stays in the record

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

After saving, the page SHALL say "Version <n> is saved. Sessions on this goal get it at their next turn." or that the
change was proposed and to whom, and offer **Review the next one** when work is waiting.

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

Home's Needs list (`interface` "Workspace Home") SHALL gain the kind "Agent work": one row per Ready work item without
a review since it last became Ready, for the people who may review it. The row SHALL lead with the session, so rows on
one goal differ: its title when that was shared, otherwise "<person>'s <harness> session" ("Your <harness> session" for
their own), always with when it started. Then it SHALL show the goal's title and "v<n>", how long it has waited since Ready, "Agent reported", "On an older version" when its
version is older than the goal's current one, and one action, **Review work**. Rows SHALL rank after decisions and
budget requests, longest wait first. Limit findings SHALL NOT appear in the row or affect its rank, since Home infers
nothing about what an agent is doing. When the work items can't be read, Home SHALL name the source and show a partial
count, as for its other sources.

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

Paths SHALL be shown only to people who may see a goal's activity detail (`workspaces` "Goal activity counts").
Each item SHALL carry one evidence class from `interface`, and missing information SHALL read "Not observed" or "Not
shared", never as a clean result. It SHALL never say the work followed the plan. After a decision it SHALL say what was
recorded. Where the review lives and how it looks follow the design chosen on LIM-2466; this requirement fixes what it
says, and it SHALL work at 390 px and by keyboard.

#### Scenario: Nothing beyond metadata was shared

- **WHEN** a reviewer opens the work of a session with work signals off and no findings shared
- **THEN** they see counts and commits, "paths aren't shared" and "Possible limit crossings: Not shared", and can still decide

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
days, c those with a correction in them, and k those of the c with a correction carried forward. Under it, the card SHALL list
those c work items, newest first, one entry each, so the list always matches the count. An entry SHALL show its
corrections' notes, each with **Make this a limit** or what became of it, or "Rejected without a note". An item accepted
later SHALL stay, marked "accepted later". Notes SHALL be shown
only to people who may review the goal's work; other readers see the counts.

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
- **THEN** the card says "Nothing corrected in the last 14 days." and "Accepted the first time: 12 of 12", with no praise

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

Still open for the privacy and security review: whether notes may be kept after a deletion in every sharing preset,
which hosts pull request linking may contact, and whether a `revise` note needs a recent sign-in to send.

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

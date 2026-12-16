---
name: Work record
summary: Stamps that tie each commit and PR a shared agent session made to the goal version in its context, and the work record of each shared session per goal version, with a person's review of it and how often work is accepted the first time. Specified, not built.
kind: area
---

# Work record

What each shared agent session did while a given goal version was in its context, and a person's decision on that
work. Two features build it, in this order: stamps (LIM-2510), which tie each commit and PR to the goal version the
session had when it was made; then the work record and its review (LIM-2508), which show the work against that version
and let a person accept it, reject it or ask for changes.

Status: specified, not built, and not authorized to build. Building needs the founder's answers in
[Ratification register](#ratification-register), a privacy and security review, and a separate go. Where a
requirement depends on an open answer it says "Proposed" with the register number; the text is the recommendation, not
a ruling. R5 and R9 were ruled on 2026-12-16; the rest are open. LIM-2508 stays blocked until LIM-2510 is ratified.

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
   on them, ranked with their decisions.
2. **"Is this safe to accept?"** The row opens a work review over Home: the goal version the work was done under, what
   was reported, what wasn't shared, and the commits it made, each item saying where Align got it.
3. **"Decide and move on."** Accept, Needs changes or Reject, with an optional note.
4. **"Which agents were on the old plan?"** The Work page groups a session's work by goal version and marks work done
   on a version older than the goal's current one.
5. **"Are my agents getting better?"** The goal page shows how often work was accepted the first time, with the median
   review time under it, each with the count behind it.

What it never says: that work is correct, verified, compliant, or that it followed the plan. A stamp records which
goal version was in the session's context. It does not show that the agent read, understood or followed it. A decision
is a person's judgment, recorded.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Version in context | The goal version the align CLI had last put in the session's context, which can be older than the goal's current version while a launch is on its way |
| Stamp | A record that a shared, bound session made a commit while a given goal version was in context, with the model of the request before it |
| Work item | One shared session's work in one spending period while one goal version was in context (the unit a person reviews) |
| Ready | A work item that no more work will be added to, or whose developer marked it ready |
| Review | One person's decision on a work item: `accepted`, `needs_changes` or `rejected`, with an optional note |
| Reviewed by owner | The state of a work item whose current review was recorded by the session's own person. It is never shown as "Accepted" |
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
| Content hash of a file | Not settled (R8) | No |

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

#### Scenario: After a squash merge (Proposed, R1)

- **WHEN** three stamped commits are squashed into one whose patch matches none of them
- **THEN** the squashed commit answers "no record"; the three original commits still look up

#### Scenario: A goal the person can't read

- **WHEN** a member looks up a commit stamped toward a private goal they can't read
- **THEN** the answer is the same 404 as for a commit with no stamp

### Requirement: A line for a pull request

`align stamp pr` SHALL print one line built from the local stamps of the commits on the current branch: the goal
versions in context and how many of the branch's commits have no record. It SHALL print the line for a person to paste,
post nothing itself, and leave out the goal's title unless the person asks for it, since a pull request can be public.
Align SHALL add nothing to commits (Proposed, R2).

#### Scenario: A branch with a gap

- **WHEN** a branch has four commits, three stamped under version 3 and one made by hand
- **THEN** the line says version 3 was in context for 3 of 4 commits and 1 has no record

### Requirement: Looking up a file stays on the machine (Proposed, R8)

`align stamp file <path>` SHALL compare the file's current content with what the CLI recorded locally and answer with
the version in context when a shared session wrote exactly that content, or "no record". Neither the path nor the
content hash SHALL be uploaded, and the server SHALL offer no file lookup.

#### Scenario: An edited file

- **WHEN** a person changes a file after a stamped session wrote it
- **THEN** `align stamp file` answers "no record" for the new content

### Requirement: How long stamps are kept (Proposed, R3)

Server stamps SHALL live as long as their shared session's history: deleted with it when its person deletes it, and by
the retention job 13 months after the session ended (`workspaces` "Data retention"). They SHALL NOT use the 24-hour
activity store.

#### Scenario: Deleting shared history

- **WHEN** a person deletes a session's shared history
- **THEN** its stamps, work items and reviews are gone from the server in the same transaction, and a lookup answers as for an unknown commit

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

### Requirement: Marking work ready (Proposed, R4)

A work item SHALL become Ready when a newer version reaches the session's context, when its spending period or sharing
ends, or when its developer types `::align ready`. The server SHALL record when. If a work item its developer marked
ready gets more work, it SHALL go back to In progress, keep its earlier reviews marked "before later work", and need
marking or ending again. A work item that ended SHALL never reopen. One with no files changed and no commits SHALL
never become something to review.

#### Scenario: More work after ready

- **WHEN** a developer types `::align ready`, a reviewer accepts, and the session then commits again under the same version
- **THEN** the work item reads "In progress", the acceptance is kept as "before later work", and it is not shown as accepted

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

### Requirement: Recording a review (Proposed, R6 and R7)

`POST /api/v2/workspaces/<ws>/work/<work_item>/reviews` (browser session) with `{decision, note?, revision}` SHALL
store one review: the reviewer, the time, the decision, the note (at most 280 characters under the rules for people's
text, shown quoted), the work item and its goal version. `revision` names the state the reviewer saw; if the work item
changed since, the answer SHALL be 409 `work_changed` and nothing is stored. One review SHALL close the work item. A
later review by anyone eligible SHALL become its current state, and every earlier one is kept. Leaving without deciding
SHALL record nothing. A review SHALL write an audit row and a content-free product event, and SHALL NOT change the
goal, launch or approve a version, merge code, or send anything to the agent.

#### Scenario: Accept

- **WHEN** a goal's lead accepts a Ready work item of a teammate's session
- **THEN** the review is stored with the lead, the time and `accepted`, its review time runs from its latest Ready to that review, and it no longer waits on anyone

#### Scenario: The work moved while it was open

- **WHEN** a session adds a commit while a reviewer has the work item open, and the reviewer presses Accept
- **THEN** 409 `work_changed`, nothing is recorded, and the review shows the new state

### Requirement: Agent work in the Needs list

Home's Needs list (`interface` "Workspace Home") SHALL gain the kind "Agent work": one row per Ready work item without
a review since it last became Ready, for the people who may review it. The row SHALL show the goal's title,
"<person>'s <harness> session, v<n>" ("Your <harness> session, v<n>" for their own), how long it has waited since Ready, "Agent reported", "On an older version" when
its version is older than the goal's current one, and one action, **Review work**. Rows SHALL rank after decisions and
budget requests, longest wait first. Limit findings SHALL NOT appear in the row or affect its rank, since Home infers
nothing about what an agent is doing. When the work items can't be read, Home SHALL name the source and show a partial
count, as for its other sources.

#### Scenario: The read fails

- **WHEN** Home reads its other sources but the work items fail
- **THEN** the count says "At least" and Home names agent work as the part it couldn't read

### Requirement: Work review

The work review SHALL show, in this order:

1. the goal and the version in context, with "Newer version v<m> since <time>" when there is one;
2. "What the agent worked on": files changed (the count, and paths when shared), the number of commands, and commits with their stamps;
3. "Possible limit crossings": each shared finding's limit and evidence label; "Not shared" when findings didn't leave the machine; "None reported" only when findings were shared and empty;
4. earlier reviews;
5. **Accept**, **Needs changes** and **Reject**, with an optional note.

Paths SHALL be shown only to people who may see a goal's activity detail (`workspaces` "Goal activity counts").
Each item SHALL carry one evidence class from `interface`, and missing information SHALL read "Not observed" or "Not
shared", never as a clean result. It SHALL never say the work followed the plan. After a decision it SHALL say what was
recorded. Where the review lives and how it looks follow the design chosen on LIM-2466; this requirement fixes what it
says, and it SHALL work at 390 px and by keyboard.

#### Scenario: Nothing beyond metadata was shared

- **WHEN** a reviewer opens the work of a session with work signals off and no findings shared
- **THEN** they see counts and commits, "paths aren't shared" and "Possible limit crossings: Not shared", and can still decide

### Requirement: Work on the Work page

The Work page SHALL list a goal's work items grouped by goal version, newest first, each with its state: "In progress",
"Waiting for review", "Accepted", "Needs changes", "Rejected" (with the reviewer and time) or "Reviewed by owner" (with
the decision and time), and "On an older version"
where it applies. A person SHALL see rows for their own sessions and for work they may review. Any other reader of the
goal SHALL see only counts per version and state, with no person, session or reviewer named.

#### Scenario: A reader who can't review

- **WHEN** a member who can read the goal but isn't an approver opens the Work page
- **THEN** they see how many work items each version has in each state, and no one else's session

### Requirement: Accepted the first time, on the goal page

The goal page's Agent activity card SHALL add "Agent work reviewed, last 14 days", leading with "Accepted the first
time: <a> of <n>", where n is the work items whose first review falls in those 14 days and a is those whose first review
was `accepted`. A later review SHALL NOT change which side a work item counts on. Under it, the card SHALL show "Median
review time <duration> (<n> accepted)" and how many work items are waiting.

Reviews by the session's own person SHALL be counted on their own line, "Reviewed by owner", and never added to other
people's reviews. A line with nothing in it SHALL be left out, so a person working alone sees one line. Below 5 work
items a line SHALL show the counts, with no percentage and no median.

Both numbers describe what reviewers decided, not whether the work was good: accepting without looking raises the first
and lowers the second. The card SHALL say "Counts what reviewers decided.", SHALL call the unit a piece of agent work,
not a PR, and SHALL never say "better" or "faster" or compare with anything unless a person recorded a baseline.

#### Scenario: A person working alone

- **WHEN** the only reviewer first accepted 9 of their own 12 reviewed work items and asked for changes on 3
- **THEN** the card shows one line, "Reviewed by owner", with "Accepted the first time: 9 of 12"

#### Scenario: Changes, then accepted

- **WHEN** a work item's first review is Needs changes and a later review of it is Accept
- **THEN** it counts among the reviewed and not among those accepted the first time

#### Scenario: Too few to summarize

- **WHEN** 4 work items were reviewed in the last 14 days
- **THEN** the card shows the counts, with no percentage and no median

## Ratification register

R5 and R9 are ruled. Each of the others needs the founder's answer before the requirement that depends on it is built;
the recommendation is what the text above assumes.

| # | Question | Ruling or recommendation | Trade-off |
| --- | --- | --- | --- |
| R1 | What should a squashed commit answer? | "No record". Match by SHA and patch id only, and use the PR line to cover the branch before the squash | Linking a squash to its commits needs GitHub access or a guess |
| R2 | Should Align offer a commit trailer? | No. Offer only the PR line, pasted by a person | A trailer survives outside Align, but marks every commit and can be forged |
| R3 | How long are stamps, work items and reviews kept? | As long as the session's shared history, at most 13 months after the session ends; deleting the history deletes all three | Keeping reviews after a deletion gives a longer audit trail, but the person can no longer remove their history |
| R4 | When is work Ready, and can it reopen? | When the version changes, the period ends or the developer says so. Only work the developer marked by hand reopens | Never reopening is simpler, but an acceptance could then cover work nobody saw |
| R5 | Who may review, and what if nobody else can? | **Ruled 2026-12-16.** The goal's approvers and workspace owners. A person may review their own work when nobody else can, shown as "Reviewed by owner" | Someone working alone can finish the loop, and their review is never mistaken for a second person's |
| R6 | Does one review close the work? | Yes. A later review replaces the state and the history is kept | Requiring several reviews belongs to Feature E (LIM-2512) and slows the first version |
| R7 | Which decisions are there? | Accept, Needs changes and Reject. Leaving it undecided records nothing, and no decision messages the agent | A Defer button adds a state to track; messaging the agent needs the Lane C path (LIM-2505) |
| R8 | Can a file be looked up without sending its path? | Only on the machine that made it | A server lookup needs content hashes, which let anyone holding a copy test whether a file exists |
| R9 | What is the headline measure? | **Ruled 2026-12-16.** How often agent work is accepted the first time, with review time under it, per piece of agent work | Work redone in a new work item after Needs changes counts as a new piece, so the number can read higher than a person's sense of it |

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

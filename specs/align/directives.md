---
name: Directives
summary: How Align writes structured v2 directives (goal versions, binding changes and suspensions, stop and resume, typed requests from a goal's approvers, and goal holds and releases) for shared agent sessions, how a device fetches them by cursor and reports receipts, and who may stop or resume an agent.
kind: area
---

# Directives

A directive is a structured record that Align writes for one or more shared agent sessions when a human decision
changes what those sessions work under. The objective is that a recorded decision by an accountable person, and only
that, changes what a running agent sees: a saved goal version (published by its owner, or by the launch of an
approved change request), an approved or revoked alignment, a stop or resume by the session's owner or a workspace owner, or a
request or goal hold from someone who can approve for the goal. Change requests in flight, counters and their
conditions, approved change requests that nobody has launched, alignment notes and drafts never reach agents.

Align reaches agents at three levels (owner decision, 2026-10-30). **Inform**: facts the agent works under (goal
versions with their limits, bindings, accepted asks). **Request**: one of a fixed set of typed requests (`replan`,
`checkpoint`, `switch_goal`) from someone who can approve for the goal or a workspace owner; Align writes the wording,
the sender is named, and their note is passed on quoted, as data. Safe requests run on their own: a checkpoint, or
drafting an updated plan for a replan, reaches the agent without waiting for the developer, who can still decline,
and the machine reports such a request as delivered and not declined (never as done: Align has no agent-reported
completion); anything
that changes direction asks first, so a replan's new plan and a `switch_goal` take effect only when the developer
accepts. The developer is always told, and every answer is a receipt. **Enforce**: Align blocks tools itself without
asking the model: the per-session `stop`, and a goal hold that pauses every session on a goal until it is released.
The request and hold routes are specified in the goals part.

Directives are always on: there is no feature flag, and they work the same in Mode L and when hosted. Align does not
wake an idle agent. The local `align-agent` package pulls directives by cursor whenever a hook starts a sync,
applies them to its local state and reports receipts. The local agent's hook mechanics (context injection, notices,
the latch file and the `PreToolUse` denial) are specified in the local-agent part; the `align_get_directives` MCP
tool is specified in the MCP part.

Vocabulary:

| Term | Meaning |
| --- | --- |
| Directive | A row in `v2_directives` with an id `dir_<24 base32 chars>`, a workspace, a `kind`, a monotonically increasing `seq`, an optional goal snapshot and an optional binding, plus one target row per session key |
| Kind | One of `goal_version`, `binding_changed`, `binding_suspended`, `stop`, `resume`, `request`, `hold`, `release` |
| Request | A typed request to the agents on a goal (`v2_requests`, `rq_<24 base32 chars>`): `replan`, `checkpoint` or `switch_goal`, with its sender, an optional quoted note of at most 280 characters, and a state per targeted session (`sent`, `received`, `accepted`, `declined`, `expired`) |
| Goal hold | A goal whose agents are paused (`v2_goal_holds`) until someone who can approve for it releases it |
| Session key | The 43-character key of a shared session (`v2_sessions.session_key`), owned by one person on one device |
| Goal snapshot | The goal's core fields as of the saved version that caused the directive: `id`, `version`, `title`, `measures`, `status`, `visibility`, `level`, `owner` `{id, name}`, `team` `{id, name}` or null, `anchors`, `depends_on`, `limits` (the version's limits, each `{id, type, text, source}`; `[]` for a snapshot stored before limits existed) |
| Binding | `{ goal_id, effective, cause }`, where `effective` is `next_root_turn` and `cause` is `alignment:<alignment id>` |
| Cursor | The highest `seq` a device has already taken; a fetch returns directives with a larger `seq` |
| Receipt | A per-directive, per-session report from the device: `received`, `applied` or `enforced` for delivery, and `accepted` or `declined` answering a request |
| Stop latch | The local agent's per-session record that the session was stopped; while set, the agent's hooks block every tool except read-only ones |

The stop path, end to end:

```mermaid
sequenceDiagram
  participant P as Session owner or workspace owner
  participant A as Align server
  participant D as align-agent on the device
  participant H as Agent hooks
  P->>A: POST /api/v2/workspaces/{ws}/sessions/{key}/stop
  A->>A: set agent_stopped, write stop directive (one transaction)
  D->>A: GET /api/v2/directives?cursor=<seq>
  A-->>D: stop directive for {key}
  D->>D: store directive, advance cursor, set latch
  D->>A: POST /api/v2/directives/{id}/receipts (received, enforced)
  H->>H: PreToolUse denies non-read-only tools
```

## Requirements

### Requirement: Directives carry only structured decision content

The server SHALL put into a directive only its kind, the goal snapshot of a saved goal version, a binding object, a request's typed fields (its type, goal, target goal, sender and the sender's quoted note) or a hold's (its goal, who held or released it, the reason and the time), and the enumerated fields of the fetch response, and never alignment notes, change-request reasons, approval or rejection notes, counter-proposals, goal drafts or any instruction text other than a request's quoted note; the wording that tells an agent what a request asks is Align's, fixed per type.

#### Scenario: A countered change request reaches no agent

- **WHEN** an approver counters a pending change request on a goal that has bound sessions, with a `note`
- **THEN** no directive row is written, and the bound sessions' next fetch returns nothing new

#### Scenario: Approval note stays on the decision record

- **WHEN** an approver approves a change request with `note` "Agreed for Q3", someone launches it, and a bound session then fetches its directives
- **THEN** the `goal_version` directive's `goal` holds the new version's fields and no field of the directive contains the request's `reason` or the approver's `note`

### Requirement: Limit text reaches agents only in a saved version's snapshot

The server SHALL put a limit's text into a directive only inside the goal snapshot of a saved goal version (the `limits` of a version its owner saved or that the launch of an approved change request wrote), and never from a limit suggestion, a change request that is pending, countered or approved but not launched, or an ask.

#### Scenario: Proposed limit waits for approval

- **WHEN** a member proposes a change request adding a limit to a goal with a bound session, and an approver counters it
- **THEN** no directive is written, nor when the approver approves it; once someone launches it, the bound session's `goal_version` directive has the limit in `goal.limits` with its `id`, `type`, `text` and `source`, and no field holds the request's reason

#### Scenario: Suggestions are not delivered

- **WHEN** a member pastes notes into `POST /api/v2/workspaces/{ws}/limits/suggest` and gets suggestions for a goal with bound sessions
- **THEN** no directive is written and the goal's limits are unchanged

### Requirement: Target shares reach agents only in a launched version

The server SHALL put a goal's target share into a directive only as `target_share` inside the goal snapshot of a saved goal version (one its owner saved, or one the launch of an approved change request or reallocation wrote; `null` for no target, and for snapshots stored before targets existed), and SHALL write no directive for proposing, approving, countering, accepting, rejecting, withdrawing, saying not yet to or superseding a reallocation, for turning steering on or off, or for a steering report. What a steering line tells an agent is decided on the device from the goals feed (launched targets, 7-day shares, holds and the switch; see `local-agent`), not by a directive.

#### Scenario: Approved, then launched

- **WHEN** both approvers approve a reallocation that lowers goal G's target from 25 to 15 while session S is bound to G, and later a workspace owner launches it
- **THEN** S's fetch returns nothing new after the approvals; after the launch it returns one `goal_version` directive whose `goal.target_share` is 15

### Requirement: Directives are written in the transaction of the change that caused them

The server SHALL write every directive row and its target rows inside the same database transaction as the goal version, alignment decision or stop/resume that caused it, assign each directive the next `seq` in one sequence shared by all workspaces, and write no directive at all when the change has no target session.

#### Scenario: Refused change leaves no directive

- **WHEN** a goal version save fails with HTTP 409 `stale_version` because the goal changed meanwhile
- **THEN** no new goal version exists and no `goal_version` directive was written

#### Scenario: New goal version with no bound sessions

- **WHEN** a goal version is saved and no session whose sharing is still on is bound to or governed by that goal
- **THEN** no `goal_version` directive row is created

#### Scenario: Sequence numbers only grow

- **WHEN** a stop in one workspace is followed by a goal version in another workspace that reaches a bound session
- **THEN** the second directive's `seq` is greater than the first's

### Requirement: goal_version directives reach bound and governed sessions

The server SHALL, whenever a new version of a goal is saved (by the goal's owner through `POST /api/v2/workspaces/{ws}/goals/{goal}/versions`, or by the launch of an approved change request or reallocation), write one `goal_version` directive whose `goal` is the snapshot of the new version and whose `binding` is null, targeting every session in that workspace whose sharing is not stopped and whose open epoch is bound to the goal or whose governing goal (from an approved `work_toward` alignment) is the goal.

#### Scenario: Owner publishes a new version

- **WHEN** the owner of goal G saves version 3 while session S has an open epoch bound to G and session T is governed by G through an approved alignment
- **THEN** one `goal_version` directive targets both S and T, and its `goal.version` is 3

#### Scenario: Sessions that stopped sharing are skipped

- **WHEN** a new version of goal G is saved and the only session bound to G has stopped sharing
- **THEN** no `goal_version` directive is written

#### Scenario: Snapshot uses team, not pod

- **WHEN** a `goal_version` directive is written for a goal owned by the team "Security"
- **THEN** its goal snapshot has `team` `{ "id": <team id>, "name": "Security" }` and no `pod` key

### Requirement: Launched change requests reach agents as goal versions

The server SHALL, when someone in its launch set launches an approved change request (or an approver approves and launches it in one step), create the goal's next version authored by the approver and write its `goal_version` directive through the same path and in the same transaction as an owner's edit, and write no directive for creating, countering, accepting a counter, acknowledging a condition, rebasing, approving without launching, saying not yet, rejecting, withdrawing or superseding a change request.

#### Scenario: Approval without launch reaches no agent

- **WHEN** an approver approves a pending change request on goal G at version 2 while session S is bound to G, and S's device fetches after its cursor
- **THEN** no directive is returned, G is still at version 2, and S's agent reads version 2 everywhere (feed, MCP)

#### Scenario: Launch updates a running agent

- **WHEN** someone in the launch set then launches that request
- **THEN** G is at version 3 with `created_by` the approver, and S's device receives exactly one `goal_version` directive with `goal.version` 3 on its next fetch; a second fetch from the new cursor returns nothing

#### Scenario: Stale approval writes nothing

- **WHEN** an approver approves a change request whose `base_version` is no longer the goal's current version
- **THEN** the response is HTTP 409 `stale_version`, no goal version is created and no directive is written

#### Scenario: Rejection is not a directive

- **WHEN** an approver rejects a change request with a `reason`
- **THEN** no directive is written for any session

### Requirement: binding_changed on an approved work_toward alignment

The server SHALL, when a `work_toward` alignment becomes approved, for each listed session whose sharing is not stopped (stopped sessions are skipped entirely), set its governing goal to the target goal and write one `binding_changed` directive targeting it, with `goal` the target goal's snapshot and `binding` `{ goal_id: <target goal id>, effective: "next_root_turn", cause: "alignment:<alignment id>" }`, and write no `binding_changed` directive for other alignment choices.

#### Scenario: Two sessions follow a goal

- **WHEN** a `work_toward` alignment listing sessions A and B toward goal G is approved
- **THEN** two `binding_changed` directives are written, one targeting A and one targeting B, each with `binding.goal_id` G and `binding.cause` `alignment:<id>`

#### Scenario: Session already governed elsewhere

- **WHEN** approval would make a listed session follow G while it already follows another goal through a different approved alignment
- **THEN** the approval is refused with HTTP 409 `already_governed` and no directive is written

### Requirement: binding_suspended on a revoked work_toward alignment

The server SHALL, when an approved `work_toward` alignment is revoked, clear the governing goal of the sessions it governed, end the open epoch of every session whose open binding exists only through that alignment, move those sessions from `shared` to `suspended`, and write one `binding_suspended` directive targeting exactly those sessions with `goal` null and `binding` `{ goal_id: <target goal id>, effective: "next_root_turn", cause: "alignment:<alignment id>" }`. Every session (shared or suspended) that received that alignment's `binding_changed` and has no epoch under it, whose change may still be pending on its machine even if another goal has since cleared its governing goal, SHALL get one `binding_suspended` directive with `binding` `{ goal_id: <target goal id>, effective: "cancel_pending", cause: "alignment:<alignment id>" }` and SHALL keep its state and its own open epoch: its machine drops the pending change and keeps its current binding (LIM-2441). A session with any open epoch on the target goal, whatever gave it that goal, or that another alignment now governs toward that goal, SHALL NOT get it.

The server SHALL do the same, with `binding.cause` `goal_closed:<alignment id>`, for every approved `work_toward`
alignment whose target goal becomes `achieved` or `dropped`, in the transaction that writes that version and after its
`goal_version` directive (`goals-and-proposals` "An alignment needs active goals until it is decided"; E2E acycle3
A3-cross-2).

#### Scenario: Revocation suspends the binding

- **WHEN** the requester revokes an approved `work_toward` alignment under which session S opened its current epoch
- **THEN** S's open epoch ends, S's state is `suspended`, and one `binding_suspended` directive targets S

#### Scenario: The followed goal is dropped

- **WHEN** session S opened its current epoch under an approved `work_toward` alignment and the alignment's target goal is then dropped (`scripts/test-v2.mjs` "A3-cross-2: an approved work_toward whose target is then dropped ...")
- **THEN** S gets the `goal_version` directive and then one `binding_suspended` whose `binding.cause` is `goal_closed:<alignment id>`, its open epoch ends, and S is `suspended`

#### Scenario: Revocation with no epoch from the alignment

- **WHEN** a revoked `work_toward` alignment governed sessions that never opened an epoch under it (`scripts/test-v2.mjs` "revoke (LIM-2441 H8): a governed session that never opened the alignment's binding ...")
- **THEN** their governing goal is cleared, each that received its `binding_changed` gets one `binding_suspended` directive with `effective` `cancel_pending` after it, unless it has an open epoch on the target goal or another alignment now governs it toward that goal, and each stays `shared` under its own open epoch

#### Scenario: Revocation reaching a session whose governance had already been cleared

- **WHEN** a session received a `work_toward` alignment's `binding_changed`, an epoch to another goal then cleared its governing goal, and the alignment is revoked (`scripts/test-v2.mjs` "revoke (LIM-2441 H8): a session whose governance another goal already cleared ...")
- **THEN** it gets one `binding_suspended` directive with `effective` `cancel_pending` and stays `shared` on the other goal

#### Scenario: Revocation leaves a session already on the goal by its own right

- **WHEN** a revoked `work_toward` alignment listed a session whose open epoch on the target goal is its own or its team's (`scripts/test-v2.mjs` "revoke (LIM-2441 H8): a session whose open epoch on the goal is its team's ...")
- **THEN** it gets no `binding_suspended` directive and stays `shared` on that goal

### Requirement: Stop and resume authority

The server SHALL accept `POST /api/v2/workspaces/{ws}/sessions/{key}/stop` and `POST /api/v2/workspaces/{ws}/sessions/{key}/resume` only from a same-site, signed-in browser session of the session's owner or of a workspace owner, and on success set the session's `agent_stopped` flag (true for stop, false for resume) and write one `stop` or `resume` directive targeting only that session in one transaction, responding HTTP 200 `{ "directive_id": "dir_…", "agent_stopped": <bool> }`. A stop MAY carry `{ "reason" }`, at most 280 characters. The directive SHALL keep who pressed it, the reason and when, in the column a hold uses for the same (`hold_json`), for Align's own pages only: no device ever gets them. An agent that is stopped already keeps the stop it has: another stop SHALL write nothing and be answered with that stop's `directive_id` and `already`, its `stop_status`. Neither SHALL count as news from the agent ("last heard").

#### Scenario: Workspace owner stops a member's agent

- **WHEN** a workspace owner calls `POST /api/v2/workspaces/{ws}/sessions/{key}/stop` for a member's shared session
- **THEN** the response is `{ "directive_id": "dir_…", "agent_stopped": true }` and the session's device receives a `stop` directive on its next fetch

#### Scenario: Session owner resumes their own agent

- **WHEN** a member calls `.../sessions/{key}/resume` for their own stopped session
- **THEN** the response is `{ "directive_id": "dir_…", "agent_stopped": false }` and a `resume` directive targets that session

#### Scenario: Who stopped it, and why

- **WHEN** a workspace owner stops a member's session with a reason, and the member resumes it (`scripts/test-agents-pages.mjs`, part "stop, with who and why")
- **THEN** both read `stop_status.by` as the owner and `stop_status.reason` as written; the audit names who pressed each (`session.agent_stopped`, `session.agent_resumed`), and because the stop was someone else's a third row `session.stop_lifted` has the person who resumed it as actor and the person whose stop it was as object, for their Home

#### Scenario: Someone else's session is not found

- **WHEN** a member who is not a workspace owner calls `.../sessions/{key}/stop` for another member's session, or anyone calls it for an unknown key, a key that is not 43 URL-safe characters, or a workspace they are not a member of
- **THEN** the response is HTTP 404 `not_found` and no directive is written

#### Scenario: Sharing already stopped

- **WHEN** the owner calls `.../stop` or `.../resume` for a session whose sharing its person stopped, and the person calls it for their own (`scripts/test-v2.mjs` "c14 W3 (E2E-WEB cycle 14): ...")
- **THEN** the response is HTTP 409 `sharing_stopped` with a sentence that says who stopped it and what shares the work again (`lib/v2/share-again.mts`): "<name> stopped sharing this session, so a stop or resume can't reach it, and it won't be shared again, even if its machine runs ::align share. To share their work again, <name> starts a new session and runs ::align share in it.", to the person "You stopped sharing this session, …, start a new session and run ::align share in it.", and once their account is deleted "<name> stopped sharing this session, so a stop or resume can't reach it. Their account was deleted, so nothing can share it again."; no directive is written (E2E-WEB cycle 14 W3)

#### Scenario: The session's device signed out

- **WHEN** the owner calls `.../stop` or `.../resume` for a session whose device was revoked (`ended_reason` `device_signed_out`) (`scripts/test-v2.mjs` "sessions (E2E-AGENT B4/G2) ...")
- **THEN** the response is HTTP 409 `device_signed_out` with a message saying the machine signed out of Align so a stop or resume can't reach it, that once that machine is signed in again `::align share` in the session shares it again (after which Stop and Resume reach it), and that until then a stopped session stays stopped (never that `align stop-sharing` lifts it: a stop set from the workspace holds after sharing stops), and no directive is written

#### Scenario: The session's person left the workspace

- **WHEN** the owner calls `.../stop` or `.../resume` for a session that ended because its person was removed from the workspace (`ended_reason` `member_removed`) (`scripts/test-v2.mjs` "members (E2E-AGENT cycle 2): removing a member ends their live sessions ...")
- **THEN** the response is HTTP 409 `member_removed`, "This session's sharing ended when <name> left this workspace, so a stop or resume can't reach it." ("you left" to the person themself), followed by what shares it again as things stand, never only `align stop-sharing` (which gives the session up): while they are not a member, "Once <name> is back in the workspace and the machine that shared it has the workspace again, ::align share in that session shares it again, and then Stop and Resume here reach it."; back in the workspace, the very sentence the person's Agents page shows for where that machine stands (`interface` "Agents page", one wording for both: E2E-WEB cycle 13 W1), "<name> …" with "their Devices page" to an owner and the page's own words to the person, then "Then Stop and Resume here reach it.": still paired without the workspace, "To share it again now that <name> is back, <name> gives its machine, <device>, this workspace under Your computers (Give this device the workspace), then runs ::align share in the session."; given the workspace again, "Its machine, <device>, has this workspace again: to share it again, <name> runs ::align share in the session." (as the machine itself offers `::align share` then); signed out of Align, "To share it again now that <name> is back, <name> runs align login on that machine (it has signed out of Align) and gives it this workspace, then ::align share in the session." (`scripts/test-v2.mjs` "c12 member_removed (E2E-AGENT cycle 12, section 6; E2E-WEB cycle 13 W1): ..." and "c13 W1 (E2E-WEB cycle 13): ..."); and once their account is deleted (its devices gone, and no other account can share it), "Their account was deleted, so nothing can share it again." in place of any of those (`scripts/test-v2.mjs` "c13 C13-1 (E2E-WEB cycle 13): ..."); no directive is written

#### Scenario: Wrong credential or origin

- **WHEN** the request carries an `Authorization` header, or no signed-in session cookie, or an `Origin` of another site
- **THEN** the response is HTTP 403 `bearer_not_allowed`, HTTP 401 `unauthorized` or HTTP 403 `cross_site` respectively, and nothing changes

#### Scenario: Repeated stop

- **WHEN** a session's agent is already stopped and another authorized person calls `.../stop` with a reason of their own (`scripts/test-agents-pages.mjs`, part "someone else was first")
- **THEN** nothing is written, who stopped it and why stay as they were, and the response is HTTP 200 with the first stop's `directive_id`, `agent_stopped` true and `already`, that stop's `stop_status`; the Agents page says "<name> had already stopped <agent>. Your reason was not added."

### Requirement: Stop status on the Agents page

The server SHALL include, for every session returned by `GET /api/v2/workspaces/{ws}/sessions` (the caller's own sessions, and for workspace owners every session whose sharing is not stopped), `agent_stopped` and `stop_status`, which is null or `{ directive_id, kind, created_at, by: {id, name} or null, reason, receipts: [{ state, at }] }` for the session's latest `stop` or `resume` directive (`by` null for one from before Align kept it), with the Agents page showing **Stop agent** or **Resume agent** and a status label derived from it: "Stop requested", "Stop sent, not yet received", "Stop received by its computer", "Stopped: its next tool call is blocked", "Resume sent, not yet received" or "Resumed". The caller's own sessions SHALL also carry `ended_reason` (`device_signed_out`, `member_removed` or null); a session that ended because its device signed out or its person left the workspace SHALL never read "sent": its label is "Stopped; can't be resumed from here" when its agent was stopped, and none otherwise, and its state reads "ended: device signed out" or "ended: left the workspace".

#### Scenario: Stop confirmed by the device

- **WHEN** a session's latest directive is a `stop` and the device has posted `received` and `enforced` receipts for it
- **THEN** `stop_status.kind` is `stop`, its `receipts` list both states, and the Agents page shows "Stopped: its next tool call is blocked" next to **Resume agent**

#### Scenario: Owner's view of everyone's sessions

- **WHEN** a workspace owner opens the Agents page
- **THEN** it lists every session in the workspace whose sharing is not stopped, with its person's name, folder, app, stop status and **Stop agent** or **Resume agent**, without titles or usage (`interface` "Agents page")

### Requirement: Device fetch of v2 directives by cursor

The server SHALL serve `GET /api/v2/directives?cursor=<seq>` to a v2 device access token (`alnd_…`) only, returning HTTP 200 `{ directives, next_cursor, workspaces, ended_sessions, budget_stamps }` with up to 100 directives whose `seq` is greater than the cursor and that target sessions owned by the token's person on the token's device in workspaces the device is still granted, oldest first, each as `{ id, seq, ws, kind, session_keys, goal, binding, created_at }` plus `request` on kind `request` and `hold` on kinds `hold` and `release`, where `session_keys` lists only that device's targeted keys, `goal` is the snapshot plus `bindable` or null when the person can no longer read the goal, and `next_cursor` is the last returned `seq` as a string (or the given cursor when none is returned). `workspaces` SHALL list the ids, sorted, of the workspaces the device reaches now (its grants in live workspaces its person is still a member of), so a device learns at its next pass that it gained a workspace (its person accepted an invite with it ticked) or lost one, without re-reading `/api/v2/me` every pass.
`ended_sessions` SHALL list, newest first and at most 200, `{ws, session_key, ended_reason, stopped_at}` for the
token's person's sessions on any of their devices, in the workspaces the token's device reaches, whose share ended
(state `stopped`) in the last 30 days: stopped with Stop sharing on the web, or by the device that shared it
(`align stop-sharing`, which already knows it) (`ended_reason` null; another device of the person can't stop a
session it does not hold, `sessions` answers it 404), ended while the person was out of the workspace (`member_removed`), or ended when the device
holding it signed out (`device_signed_out`). An end of sharing has no directive, so a device would otherwise learn it
only at the session's next usage upload (refused `sharing_stopped`); with this list it ends its own share at its next
pass (`local-agent` "Directive intake and receipts"). It is not limited to the token's device: a machine that paired
again (after a logout, or replacing its live pairing) holds the sessions of its earlier device and must hear a stop
made while that device held them. Another person's sessions and workspaces the device does not reach are never listed.

A computer keeps its cursor and passes over any directive that is not above it, so every new directive SHALL have a
`seq` above any the server gave before, also one it no longer knows because its database was restored from an older copy:
the server's clock in milliseconds, or one above the last `seq` when that is higher. A directive SHALL keep its `seq`,
and the cursor a device asks with SHALL change nothing on the server. The server does not know that it was restored, so
it sends nothing by itself then: a hold or a stop of the copy that was lifted since shows on the web and does not block
until a person lifts it and sets it again (`docs/OPERATIONS.md`, "What a restore does to people and computers").

#### Scenario: A share stopped on the web is listed

- **WHEN** a device shares a session and its owner presses Stop sharing on the web, and the device then fetches directives (against the real server and the CLI in `scripts/test-agent-live.mjs` "web stop-sharing (E2E-AGENT cycle 8) ...")
- **THEN** the answer's `ended_sessions` lists `{ws, session_key, ended_reason: null, stopped_at}` for it, no other person's session is listed, and the device's next `align sync` ends the share there

#### Scenario: A stop made before a re-pairing is listed to the new device

- **WHEN** a device shares a session, its owner presses Stop sharing on the web, and before the device's next fetch the machine signs out and pairs again as a new device (against the real server and the CLI in `scripts/test-agent-live.mjs` "web stop-sharing before a re-pairing (E2E-AGENT cycle 9 C9-1) ...")
- **THEN** the new device's directives answer lists that session with `ended_reason: null`, and the machine never offers `::align share` for it

#### Scenario: First fetch

- **WHEN** a device calls `GET /api/v2/directives` with no `cursor`
- **THEN** the cursor is treated as 0 and the oldest 100 directives for its sessions are returned

#### Scenario: A hold and a stop after a restore

- **WHEN** two devices have had directives that a restored older copy of the database does not know, and a person then stops one agent and holds the goal of both (`scripts/test-access.mjs`, "after a restore from an older copy, a hold and a stop reach every computer that had later messages, once")
- **THEN** each device's next fetch, with its old cursor, returns them once, also for a device that was closed meanwhile and after the server started once more

#### Scenario: A hold and a stop that were lifted since the copy

- **WHEN** a hold and a stop are in force when the copy is made and are lifted after it, the database is restored, and a person holds the goal, then releases and holds it, and resumes and stops the agent (`scripts/test-access.mjs`, "a hold and a stop that were lifted after the copy was made reach the computers when they are lifted and set again, ...")
- **THEN** holding the held goal sends nothing, and the release, the hold, the resume and the stop after it reach every device

#### Scenario: A cursor far above any number given

- **WHEN** a device asks with a cursor 1,000,000 above the last `seq`, or with 999999999999999, and the database is restored from an older copy later (`scripts/test-access.mjs`, "the number a computer asks with changes nothing for the others, also not after a restore")
- **THEN** it gets no directives, no number moves, and a hold after the restore reaches the devices of the other people

#### Scenario: No repeat

- **WHEN** devices fetch directives with no database restored, while the server starts again, a computer signs in again, several directives are written within one millisecond, or the server's clock is set back an hour (`scripts/test-access.mjs`, "in normal use no message is sent twice or changes its number, ..." and "message numbers go up within one millisecond, ...")
- **THEN** each directive arrives once, in order, and keeps its `seq`

#### Scenario: Invalid cursor

- **WHEN** a device calls `GET /api/v2/directives?cursor=abc`
- **THEN** the response is HTTP 400 with `{ "error": "bad_request", "message": "cursor must be a sequence number" }`

#### Scenario: Goal no longer readable

- **WHEN** a `goal_version` directive was written for a goal whose visibility later excludes the session's owner
- **THEN** the fetched directive has `goal` null

#### Scenario: Browser or bad token

- **WHEN** the request carries an `Origin` header, a cookie, or a missing, unknown, expired or revoked token
- **THEN** the response is HTTP 403 `browser_not_allowed`, HTTP 403 `cookies_not_allowed` or HTTP 401 `invalid_token` respectively

#### Scenario: Another device's sessions are invisible

- **WHEN** the same person shares session A from laptop 1 and session B from laptop 2, and a goal version reaches both
- **THEN** laptop 1's fetch returns the directive with `session_keys` `[A]` only, and laptop 2's with `[B]` only

### Requirement: Leaving a workspace ends directive delivery from it

The server SHALL stop serving a workspace's directives and accepting receipts for them on a device as soon as that device's grant for the workspace is revoked, including when its person leaves or is removed from the workspace, while the person's sessions and their directive history stay in the workspace.

#### Scenario: Removed member's device

- **WHEN** a workspace owner removes a member and a new version of the goal one of that member's sessions was bound to is then saved
- **THEN** no directive targets that ended session, the member's device fetch returns no directive from that workspace, and a receipt it posts for an earlier directive of that workspace is answered HTTP 404 `not_found`

### Requirement: Sessions no device can reach end with their requests

The server SHALL end, in the transaction that makes them unreachable, every live (shared or suspended) session that no device can fetch directives for any more: a revoked device's sessions (`ended_reason` `device_signed_out`), and the sessions of a member removed from a workspace, or leaving it (by their own choice or by deleting their account), in that workspace (`ended_reason` `member_removed`). Each ends as stop-sharing ends a session (state `stopped`, its open epoch closed, no governing goal), its history stays, and every request target of it still `sent` or `received` SHALL become `expired` in the same transaction, keeping the session's `ended_reason`, so a request no device can answer never stays pending and "not observed", and says its sessions ended rather than that its goal closed. Goal versions, requests (`409 no_sessions` when no other session is on the goal) and holds SHALL never target an ended session, and Stop and Resume SHALL be refused (409 `device_signed_out` or `member_removed`). A goal hold already set on the machine SHALL stay until the developer runs `align stop-sharing` there, and a stop latch until a resume reaches the session once it is shared again (`align stop-sharing` and deleting its shared history never lift a stop; `local-agent` "Stop sharing and delete history"); the device learns the end at its next contact (its sync is refused, or `GET /api/v2/me` no longer lists the workspace) and ends its local share with a notice. The same person's machine SHALL be able to share such a session again: a re-paired device after `device_signed_out`, and any of their devices once they are a member again after `member_removed`.

#### Scenario: A request waiting on a signed-out session

- **WHEN** a checkpoint waits on a session and that session's device is revoked, then the owner sends a replan and holds the goal (`scripts/test-v2.mjs` "sessions (E2E-AGENT cycle 2, web F2): revoking a device expires ...")
- **THEN** the session's target reads `expired` and the request `expired` with nothing pending, the replan is refused 409 `no_sessions`, and the hold writes no directive for the ended session

#### Scenario: A member removed while their session is shared and stopped

- **WHEN** a workspace owner stops a member's shared session, a checkpoint waits on it, and the owner removes the member (`scripts/test-v2.mjs` "members (E2E-AGENT cycle 2): removing a member ends their live sessions ..."; against the real server and the CLI in `scripts/test-agent-live.mjs` "member removed (E2E-AGENT cycle 2) ...")
- **THEN** the session is `stopped` with `ended_reason` `member_removed` and no open epoch, the checkpoint's target is `expired`, Stop and Resume answer 409 `member_removed`, the owner's list of everyone's sessions no longer has it, a later hold writes it no directive, and once the person is a member again their re-paired device shares it again

### Requirement: Directive receipts are idempotent

The server SHALL accept `POST /api/v2/directives/{id}/receipts` from a device access token with a JSON body of at most 2048 bytes `{ session_key, state, at, auto_accepted? }`, where `session_key` is a string of at most 43 characters, `state` is one of `received`, `applied`, `enforced`, `accepted` or `declined`, `at` is an ISO 8601 time and `auto_accepted` an optional boolean, record at most one receipt per directive, session and state, and respond HTTP 200 `{ "fresh": <whether a receipt was added> }`, plus `request_state` for a `request` directive.

#### Scenario: Repeated receipt

- **WHEN** the agent posts the same `received` receipt for the same directive and session twice
- **THEN** the first response is `{ "fresh": true }` and the second `{ "fresh": false }`

#### Scenario: Receipt for a directive not sent to this device

- **WHEN** a device posts a receipt naming a directive that does not target one of its person's sessions on that device, or an id that is not a well-formed id
- **THEN** the response is HTTP 404 `not_found` and nothing is recorded

#### Scenario: Malformed or oversized receipt

- **WHEN** `state` is `delivered`, or `at` is not an ISO 8601 time, or the body exceeds 2048 bytes
- **THEN** the response is HTTP 400 `bad_request` for the first two and HTTP 413 `too_large` for the last

### Requirement: Request directives on the device wire

The server SHALL serve a request, and its cancellation, to the targeted sessions as a directive of kind `request` with `goal` and `binding` null and a `request` field `{id, type, cancelled, cancel_reason, goal: {id, title, version}, target_goal: {id, title, version} | null, sender: {id, name, role}, note, created_at}`, where `type` is `replan`, `checkpoint` or `switch_goal`, `cancel_reason` is null on a request that is not cancelled and, on a cancellation, `withdrawn` when its sender or a workspace owner cancelled it or `goal_closed` when its goal, or a `switch_goal`'s target goal, was achieved or dropped while sessions had not answered, `goal.version` is the goal's version when the request was sent, `target_goal` is set only for `switch_goal`, `sender.role` is `approver` when the sender was in the goal's approval set when they sent it and `owner` for a workspace owner outside it, `note` is the sender's quoted note or null, a goal's `title` is null for a person who can no longer read that goal, and `request` is null when the request no longer exists. Directives of the other kinds SHALL carry no `request` or `hold` field.

#### Scenario: Checkpoint reaches the device

- **WHEN** a goal's approver sends a checkpoint with a note while two of a member's sessions on one device are bound to the goal
- **THEN** that device's next fetch returns one `request` directive listing both keys, with `request.type` `checkpoint`, `request.cancelled` false, the goal's id, title and version, the sender's id, name and role `approver` and the note, and no `hold` field

#### Scenario: Cancelled request

- **WHEN** the sender cancels a request one session has not answered
- **THEN** that session's device gets a second `request` directive with the same `request.id`, `request.cancelled` true and `request.cancel_reason` `withdrawn`

#### Scenario: Request whose goal closes

- **WHEN** a goal is achieved while a session has not answered a checkpoint sent to it
- **THEN** that session's device gets a `request` directive with the checkpoint's `request.id`, `request.cancelled` true and `request.cancel_reason` `goal_closed`, and a `received` receipt on it leaves the session `expired`

### Requirement: Request answers move a session's request state

The server SHALL treat receipts `accepted` and `declined` on a `request` directive as the answer for that session (the developer's, or with `auto_accepted: true` the agent's own accept of a safe request: a `checkpoint`, or drafting a `replan`) and update `v2_request_targets` in the receipt's transaction: `received` moves `sent` to `received`; `accepted` moves a pending session (`sent` or `received`) to `accepted` and records `auto_accepted`; the developer's own `accepted` clears `auto_accepted` on an accepted session; `declined` moves a pending session, or one the agent accepted on its own, to `declined`; any other answer, and any answer for an `expired` session, leaves the state unchanged. An answer (`accepted` or `declined`) from a session that is `stopped` (its person stopped sharing it, or it ended) SHALL be refused 409 `request_expired` (`This request expired: this session's sharing was stopped, so it no longer takes answers.`, with the session's `ended_reason`, null for a stop by its person), recording nothing but the expiry of that session's target if it was still pending; a delivery receipt (`received`) is still recorded (E2E-AGENT cycle 13). Receipts SHALL be idempotent per directive, session, state and `auto_accepted`, so the developer's `accepted` after the agent's own is recorded as a receipt of its own (`fresh: true`). Each answer that changes the state SHALL be audited with the session's person as actor and the request id as object: `request.accepted` (the developer's accept, including one that confirms the agent's own), `request.not_declined` (an `auto_accepted` accept: the request reached the agent and the developer did not decline it by the end of that turn, which says nothing about what the agent did) or `request.declined`. The response SHALL add `request_state` (the session's state after the receipt). The server SHALL answer 400 for `accepted` or `declined` on a directive of another kind, for `auto_accepted` with a state other than `accepted` or not a boolean, and for `auto_accepted` on a `switch_goal` request, which takes effect only when the developer accepts; a refused receipt SHALL record nothing.

#### Scenario: An answer from a session stopped on the web

- **WHEN** a checkpoint waits on a session whose person then stops sharing it, and its device posts `accepted`, `declined` and `received` (`scripts/test-v2.mjs` "requests (E2E-AGENT cycle 13): stopping a session's sharing expires the requests ...")
- **THEN** the request reads `expired` with `expired_reason` `sessions_ended` and the row `expired` with `ended_reason` null, both answers are refused 409 `request_expired` with `ended_reason` null and nothing is recorded, and the `received` receipt is taken

#### Scenario: The agent does a checkpoint, then the developer declines

- **WHEN** the agent posts `accepted` with `auto_accepted: true` for a checkpoint and the developer later declines it
- **THEN** the first response has `request_state` `accepted` and the request shows that session as delivered and not declined, and the second has `request_state` `declined`

#### Scenario: The developer agrees after the agent drafted the plan

- **WHEN** the agent posts `accepted` with `auto_accepted: true` for a replan and the developer later posts `accepted` without it
- **THEN** both receipts are recorded (the second answers `fresh: true`), the session reads accepted by the developer (`auto_accepted` false), and the audit has `request.not_declined` then `request.accepted` by the session's person

#### Scenario: Switch goal is never auto-accepted

- **WHEN** a device posts `accepted` with `auto_accepted: true` for a `switch_goal` request
- **THEN** the response is 400 and no receipt is recorded, while the developer's own `accepted` is recorded and moves the session to `accepted`

#### Scenario: Accepting a switch moves the binding by the existing path

- **WHEN** the developer accepted a `switch_goal` request and the agent opens an epoch toward the target goal with `cause` `directive:<the request directive's id>`
- **THEN** the epoch is accepted under the usual binding rules

### Requirement: Hold and release directives

The server SHALL serve a goal hold as a directive of kind `hold` with `goal` and `binding` null and a `hold` field `{goal: {id, title}, held_by: {id, name}, reason, at}`, and its release as kind `release` with `hold` `{goal: {id, title}, released_by: {id, name}, at}`, where the goal's `title` is null for a person who can no longer read it. A device acknowledges a hold with `received` and then `enforced`, as it does a `stop`, and a release with `received` and then `applied`; the hold and the per-session stop are independent. A release SHALL reach every session the hold reached (the hold directive written when the goal was held and any written for a session that bound to it later) whether or not it is still on the goal, since such a session keeps the hold until a release reaches it, and every session on the goal at that time.

#### Scenario: A session that left the held goal is released too

- **WHEN** a session the hold reached moves to another goal and the goal is then released
- **THEN** the `release` directive lists that session as well as the sessions still on the goal

#### Scenario: Hold reaches a bound session

- **WHEN** an approver holds a goal with reason "Pause for the incident" while one session is bound to it
- **THEN** that session's device fetches a `hold` directive whose `hold` is `{goal: {id, title}, held_by: {id, name}, reason: "Pause for the incident", at}` and whose `goal` is null, and its `received` and `enforced` receipts are each answered `fresh: true`

### Requirement: A held goal holds sessions that join it later

The server SHALL, in the transaction that binds a session to a held goal (opening an epoch toward it) or makes it governed by one (an approved work_toward alignment), write a fresh `hold` directive for that session carrying the hold's `held_by`, `reason` and `at`, unless a hold directive of the current hold already reached that session.

#### Scenario: New session binds to a held goal

- **WHEN** a member opens an epoch toward a held goal for a session the hold has not reached, and later opens another epoch toward it
- **THEN** the first epoch's transaction writes one `hold` directive for that session and the second writes none

### Requirement: Deleting shared history deletes its directive deliveries

The server SHALL, when a session owner deletes a session's shared history, delete that session's directive targets, receipts and request states in the same transaction and delete every directive in the workspace left with no target.

#### Scenario: Stop directive removed with the session

- **WHEN** the owner deletes the history of a session whose only directive was a `stop`
- **THEN** the `stop` directive, its target and its receipts no longer exist, and the Agents page no longer lists the session

### Requirement: Local agent applies each v2 directive once and in sequence order

The local agent SHALL, during a sync, page `GET /api/v2/directives` from its stored cursor (at most 20 pages, stopping on a non-200 page, a page of fewer than 100 directives, or one after which the cursor did not move), skip a malformed directive, one whose `id` it already stored or one whose `seq` is not above its cursor (counting `directive_malformed`, `directive_replay` or `directive_out_of_order`), store each new directive and advance the cursor in one local transaction, apply it only to session keys this device shares in the directive's workspace, and queue a `received` receipt for each such session. A replay SHALL still move the cursor past its `seq`, and after each page the cursor SHALL move to the answer's `next_cursor` when that is higher, so a page of already-stored directives is never fetched again.

#### Scenario: Replayed directive

- **WHEN** a fetch returns a directive id the agent already stored
- **THEN** the agent records a `directive_replay` gap and does not re-apply it or send new receipts, and its cursor moves past it

#### Scenario: Directive for a session this device does not share

- **WHEN** a directive lists a session key that is not among this device's shares in that workspace
- **THEN** the agent stores the directive and advances its cursor but applies nothing and sends no receipt for that key

### Requirement: Stop latch follows the latest stop or resume by sequence

The local agent SHALL treat a session's stop latch as set by a `stop` directive and cleared by a `resume` directive only when that directive's `seq` is greater than the `seq` of the directive that last changed the latch, report `enforced` when a `stop` sets it and `applied` when a `resume` clears it (an older stop or resume gets only `received`), and while the latch is set block every tool except read-only ones without needing the network, as the local-agent part's "Stop latch fails closed" requirement specifies.

#### Scenario: Stop then resume in one fetch

- **WHEN** one fetch returns a `stop` at `seq` 40 and a `resume` at `seq` 41 for the same session
- **THEN** the latch is set and then cleared, the agent queues `received` and `enforced` for the stop and `received` and `applied` for the resume, and tools are allowed afterwards

#### Scenario: Stopped agent tries to edit

- **WHEN** a stopped session's agent calls the `Edit` tool
- **THEN** the hook denies it with the reason beginning "Align: this session was stopped from its Align workspace.", while a `Read` call is allowed

### Requirement: Only v2 directive routes exist

The server SHALL serve directives only through `/api/v2/directives`, `/api/v2/directives/{id}/receipts` and the stop and resume routes under `/api/v2/workspaces/{ws}/sessions/{key}`, in Mode L and hosted alike with no feature flag, and answer HTTP 404 for the retired `/api/directives`, `/api/directives/ack` and `/api/directives/stream` paths.

#### Scenario: No flag needed

- **WHEN** the server starts in Mode L with no `ALIGN_GOAL_SESSIONS` variable set and a paired device calls `GET /api/v2/directives`
- **THEN** the response is HTTP 200 with a `directives` list

#### Scenario: Retired stream

- **WHEN** a client calls `GET /api/directives/stream?session=claude-code:x`
- **THEN** the response is HTTP 404

### Requirement: Private budget change stamps

The existing directive response SHALL include additive `budget_stamps` as `[{ws, team, month, stamp}]` for this UTC
month's teams whose budget the device's person may read in a granted workspace and whose budget has history. The opaque stamp SHALL change on set, change, removal, grant, grant expiry and first observed crossing, including changes recorded
at the same instant. Entries SHALL contain no amounts, names, people, goals or sessions. A team without budget history
SHALL add no entry or burn computation. The stamp SHALL also accompany session attribution and team budget reads.
Directive fetch SHALL use stored revisions and indexed expiry lookups with no table scan or history aggregation. Older agents SHALL continue processing directives while ignoring this unknown field. Agents SHALL accept its absence
from older servers without stopping sync.

#### Scenario: Stamps reveal only readable teams

- **WHEN** a granted device fetches directives after changes to its own and another team's budgets (`scripts/test-budgets.mjs`, "change stamps distinguish tied writes, allowance grants, decisions, expiry and removal without leaking other teams"; `test/budgets.test.ts`, "the committed base agent's directive intake ignores budget stamps and still applies a stop")
- **THEN** only readable teams have stamps, no amounts or names appear, and an older agent still applies ordinary directives

#### Scenario: Directive stamps use indexed reads

- **WHEN** the directive stamp queries are explained with accumulated budget history (`scripts/test-budgets.mjs`, "directive budget stamps use indexed revisions and expiry lookups without table scans")
- **THEN** each table access is an indexed search and the query never reads budget history

## Proposed: an agent's question to the goal's owner (Lane C, LIM-2505)

Status: **PROPOSED, not ratified. Built as a proposal, off by default, not released.** The routes, table, directive
kind, hook and supervisor changes and the panel exist in the change that added this text; "As built" below lists where
they differ from it. Nothing here is on a hosted server. The section encodes two founder rulings of
Dec 11, 2026: "redo, don't port" (design before code), and her pick "Metadata only" for what a question carries. Every
other choice in it is an addition by the spec's author. Each addition is listed under
[For the founder to ratify](#for-the-founder-to-ratify) with a recommended default, and none is decided. It supersedes
the November Lane C wording: the requirement "An agent's drift question and its answer" (this part) and "The agent
asks the goal's owner about drift" (`local-agent`) drafted on PR #78, which was never merged. Where the two differ
this section governs, and PR #78's code is reference only and is not ported. A ticket closes only after a deploy, and
this section deploys nothing.

When the limit check on a machine finds that a shared session's work may conflict with a limit of the goal it is bound
to, the machine may ask the goal's owner one question. The owner answers in the web app, and the answer reaches the
session as a directive. The agent's words never travel: the question is a fixed projection of ids, types, counts and
times, and the owner's page shows the limit's text from the goal version the server already holds. The machine side
is in `local-agent`, from "A finding may ask the goal's owner (proposed)" to "Steer and Switch goal arrive on the
existing request path (proposed)"; the screen is in `interface` under "Agents asking panel (proposed)".

Two things in Align are already called steering, and the **Steer** answer below is neither. The allocation line in
`lib/v2/steering.ts` tells a session that its goal is over its target share; it is decided on the device and writes no
directive. The local supervisor's `align_steer` sends a message from one local session to another through the
supervisor's mailbox. A Steer answer is a goal owner's `replan` request and nothing else.

Vocabulary added by this section:

| Term | Meaning |
| --- | --- |
| Finding | A result of the limit check on a machine (`local-agent` "Limit evidence and feedback"): a limit, a goal version, an evidence label and a keyed digest. It stays on the machine |
| Question | The projection of one stretch of findings for one limit, sent to Align for the goal's owner: `aq_<24 base32 chars>` |
| Stretch | The findings for one limit in one binding epoch that no accepted question covers yet and that are less than 24 hours old when the question is sent |
| Asker | The person whose shared session raised the question. The agent never asks in its own words |
| Answer | The goal owner's recorded decision on a question: Continue, Steer, Switch goal, Defer or Dismiss finding |

### Requirement: A question is a fixed projection that carries no text (proposed)

A question, as it leaves the machine and as the server stores it, SHALL hold only the fields in this table. The device
SHALL send it as `POST /api/v2/workspaces/{ws}/sessions/{key}/questions` with a JSON body of at most 1024 bytes that
has exactly the keys marked "sent", and the server SHALL refuse a body with any other key, a wrong type, a value
outside its pattern or enumeration, or a time that is not ISO 8601, with HTTP 400 `bad_request` and store nothing.

| Field | Sent | Value |
| --- | --- | --- |
| `id` | sent | `aq_` and 24 base32 characters, random on the device; the idempotency key |
| session | path | The 43-character session key, in the path |
| `epoch_id` | sent | The session's open binding epoch |
| `goal_id`, `goal_version` | sent | The goal the epoch is bound to, and the version captured for the stretch's first finding |
| `limit_id`, `limit_type` | sent | One limit of that version, and its type: `must`, `must_not` or `out_of_scope` |
| `evidence` | sent | One of the finding labels `tool`, `git`, `file`, `model`, `example`, `wording`: the first in that order that any finding in the stretch has |
| `reason` | sent | `crossed` or `after_answer` (below) |
| `stretch` | sent | `{first_at, last_at, turns, findings, files}`: two times to the second, and three whole numbers |
| workspace, device, asker | stored | From the path and the device token, never from the body |
| `created_at`, `expires_at` | stored | Set by the server |
| `state`, `closed_reason`, `closed_at` | stored | See "A question waits 72 hours and never blocks" |
| `owner_seen_at` | stored | The first time the goal's owner was shown it |
| answer | stored | The action, who answered, when, the goal version then, and the id of the directive (and request, if any) that carried it |

`stretch.turns` and `stretch.findings` SHALL each be 1 to 99 and `stretch.files` 0 to 99 or null. A count above 99 is
sent as 99 and shown as "99 or more". `stretch.files` is the number of distinct files behind `tool`, `git` and `file`
findings, and is null when the stretch has only `model`, `example` or `wording` findings. The device SHALL put both
times on the server's clock with its saved offset, as it does a usage row's (`local-agent` "Times sent on the
server's clock"), so a machine that was offline sends times worked out from its last measured offset. `last_at`
SHALL NOT be before `first_at`, and `first_at` SHALL NOT be before the epoch opened. A time more than 5 minutes ahead
of the server SHALL be refused HTTP 400 `clock_skew` with `server_time`, storing nothing, and the device SHALL correct
its offset and send the question once more with the same `id`.

The reason is why the machine asks now. The list is fixed at two values, and adding one needs the founder's
ratification:

| Reason | When | Why it is on the list |
| --- | --- | --- |
| `crossed` | No answered question exists for this session, goal and limit | The base case: the owner learns that a limit they set may have been crossed |
| `after_answer` | The server holds an earlier question for this session, goal and limit that was answered Steer or Switch goal, and a receipt that the session's machine acknowledged it | It is the only later evidence Align has about an answer. The server can check it from its own rows, and it says nothing the server could not already work out |

The server SHALL refuse `after_answer` with HTTP 400 `bad_request` when it holds no such question and receipt. Two
candidate reasons were left out on purpose: one saying the developer had already been shown the local notice (it
would report what the developer did on their own machine), and one saying the limit was new (see "A goal's owner
cannot probe a session through its limits").

These SHALL never leave the machine in a question, a retry of one, its withdrawal or any error report about one:
transcript text, prompts, replies, the crossing sentence, tool names, tool arguments and results, file contents, file
paths and file names, folder and repository names, branch names, commit subjects and hashes, task labels, the
developer's local feedback and whether a local notice was shown or marked wrong, the finding's id, the finding's
keyed digest and the 16-hex crossing digest. Work signals (`--signals`) SHALL NOT add any field to a question.

#### Scenario: A canary in everything the session touched

- **WHEN** a shared session's transcript holds the text `CANARY-TRANSCRIPT`, it edits `canary-dir/canary-file.ts` on branch `canary-branch` with a commit subject `canary subject`, work signals are on, and a question is raised and answered
- **THEN** no byte of the question's request body, the stored row, the answer directive, any error or any server log line contains `canary` in any letter case, and the body has exactly the nine sent keys

#### Scenario: An extra field is refused

- **WHEN** a device posts a valid question with one more key, `note`, holding 20 characters
- **THEN** the response is HTTP 400 `bad_request` with a fixed message that repeats no submitted value, and no question is stored

#### Scenario: The owner's page shows the server's limit text

- **WHEN** Dana Lee owns goal "Ship the v2 onboarding flow" at version 3 with the limit Must not "Drop the old ledger cluster before the cutover.", and Lena's shared session raises a question naming that limit's id
- **THEN** Dana's page shows that sentence read from version 3 as the server stores it, the limit's type, "2 turns, 3 findings, 1 file", the two times and the reason in fixed words, and nothing that came from Lena's machine other than those fields

#### Scenario: A machine whose clock runs ahead

- **WHEN** a machine that was offline for a day, with a clock 12 minutes fast and no saved offset, sends a queued question
- **THEN** the first response is 400 `clock_skew` with `server_time` and no row, the machine saves the offset and sends the same `id` with corrected times, and the second response is 201

#### Scenario: A reason the server cannot confirm

- **WHEN** a device posts a question with reason `after_answer` for a session, goal and limit that has no earlier answered question
- **THEN** the response is 400 `bad_request` and nothing is stored

### Requirement: A question is tier 0 and needs no grant (proposed)

A question SHALL be treated as tier 0 metadata under [ADR 0006](../../docs/decisions/0006-session-data-boundary.md)
and [transfer authorization](transfer-authorization.md) (founder ruling, Dec 11, 2026, "Metadata only"). The server
SHALL require no grant for it, no outbox item and no standing rule, and `ALIGN_TRANSFER_CAPABILITIES` SHALL NOT gate
it. The classification follows the one [ADR 0007](../../docs/decisions/0007-goal-suggestion-consent.md) gives the
own-session goal suggestion ("Metadata, no grant": it is treated like a binding, and a person's confirmation is the
check). Here every id in a question is one the server issued, the limit's text is already on the server, the rest is
fixed enumerations, bounded counts and times, and the check is the goal owner's recorded answer: a question changes
nothing a running agent sees until a person answers it.

Because no grant gates it, two switches SHALL, and both are off until a person turns them on. A workspace SHALL take
questions only while its owner has turned "Agents may ask goal owners" on, from a workspace owner's signed-in browser,
in Mode L and hosted alike. A machine SHALL send none until its owner has run `align config questions on`, which the
CLI SHALL refuse when it runs inside an agent (`local-agent`). Both switches are additions to the ruling and are in
the table below.

The owner ceiling presets in transfer authorization only narrow, and none of them widens what a question carries:

| Preset | What it allows for a question |
| --- | --- |
| Private (the default) | The goal's owner and the asker read it. Nobody else does, workspace owners included |
| Open team | The ceiling permits readers named on the goal's "visible to" line to read it, without the owner's note. Whether the first release uses that room is for the founder to ratify (below) |
| Regulated | The goal's owner and the asker only. A question is not a vendor send, so Regulated does not switch it off; the Steer note is the owner's own words and is not session content |

The presets are specified and not built. Until they are, the Private row SHALL apply to every workspace.

#### Scenario: No capability is released

- **WHEN** a server starts with `ALIGN_TRANSFER_CAPABILITIES` empty, a workspace owner turns "Agents may ask goal owners" on, and a qualifying question arrives
- **THEN** it is stored with HTTP 201, no grant row exists, and a finding upload from the same session is still refused `403 capability_not_released`

#### Scenario: The workspace switch is off

- **WHEN** the switch is off and a device posts a valid question
- **THEN** the response is HTTP 409 `questions_off`, nothing is stored, and the device keeps the finding as a local notice only

### Requirement: The server takes a question only for a live binding and a limit it holds (proposed)

The server SHALL accept a question only from a v2 device access token whose device shares that session, while the
session is `shared`, `epoch_id` is its open epoch, that epoch is bound to `goal_id`, the goal is `active`,
`goal_version` is a version of the goal no newer than its current one, `limit_id` is a limit of that version and of
the current version with type `limit_type`, the limit is unchanged since the epoch opened (next requirement), the
asker is not the goal's owner, and the evidence meets the bar: a stretch whose `evidence` is `example` or `wording`
SHALL have `stretch.turns` of at least 2. It SHALL answer HTTP 201 `{ "question": { id, state: "open", created_at,
expires_at } }`. A repeat of the same `id` with the same body SHALL answer HTTP 200 with the stored question and write
nothing; the same `id` with a different body SHALL answer HTTP 409 `question_conflict`.

Refusals SHALL use these codes and store nothing: HTTP 404 `not_found` for a session that is unknown, another
person's, another device's or in a workspace the device does not reach; 409 `sharing_stopped` for a session whose
sharing ended; 409 `not_bound` when the epoch is not the open one or is bound to another goal; 409 `goal_closed`; 400
`unknown_limit` when the limit is in neither version or has another type; 409 `limit_changed_in_epoch`; 409
`own_goal` when the asker owns the goal; 400 `below_bar`; 403 `browser_not_allowed` or `cookies_not_allowed` for a
browser, as the directive fetch answers.

#### Scenario: Private or unshared session

- **WHEN** a session was never shared, or its person stopped sharing it, and its limit check records a finding
- **THEN** the machine makes no request about it; if a device posts one anyway for a stopped session the response is 409 `sharing_stopped`, and for a session the server never saw it is 404 `not_found`

#### Scenario: Low confidence

- **WHEN** one `wording` finding in one turn is the stretch's only evidence
- **THEN** the machine shows its local notice and sends nothing; a device that posts it gets 400 `below_bar`; after a second turn's `wording` finding for the same limit the question is accepted with `stretch.turns` 2

#### Scenario: The developer owns the goal

- **WHEN** Dana Lee's own session is bound to the goal Dana owns and crosses one of its limits
- **THEN** Dana sees the local notice and no question is sent; a posted one is refused 409 `own_goal`

#### Scenario: Replay and conflict

- **WHEN** a device posts a question, loses the answer, posts the same body again, and then posts the same `id` with `stretch.turns` changed
- **THEN** the first response is 201, the second 200 with the same `created_at` and `expires_at`, the third 409 `question_conflict`, and one unchanged row exists

### Requirement: A goal's owner cannot probe a session through its limits (proposed)

A question tells the goal's owner one thing about the session: that its work matched one of their limits. That is
what Lane C is for, and it is also a channel. The limit check matches a limit's wording against the reply's text and
a limit's path anchors against edited files, and a goal's owner can save a new goal version at any time. An owner who
could add a limit and then see whether a question came back could test guesses about what a session wrote or which
file it touched, one guess per limit. The design SHALL close the adaptive part of that channel and bound the rest:

- **Limits are fixed for the epoch.** A question SHALL be accepted only for a limit whose id, type, text, path anchors
  and examples are the same in the goal version that was current when the session's epoch opened. A limit added or
  changed after that SHALL raise no question from that session until it opens a new epoch, which only its developer
  does. The device SHALL apply the same rule before queueing, and the server SHALL refuse a question that breaks it
  with 409 `limit_changed_in_epoch`. The local notice is unaffected.
- **A budget per asker and goal.** The server SHALL accept at most 3 questions from one asker on one goal in any 7
  days, whatever their limits, states or answers, and refuse a further one with 429 `question_budget` and a
  `retry_after` time. Answering, dismissing or expiring a question SHALL NOT free budget.
- **The machine decides.** The machine switch is off until its owner turns it on, and every question a machine sends
  is shown to its developer in the local notice and in `align questions` (`local-agent`), so a pattern of questions
  is visible to the person it is about.

What remains is stated here so nobody assumes otherwise: for a limit that existed when the epoch opened, a question
does tell the owner that the session matched it, at most three times a week per goal.

#### Scenario: A limit written to test a guess

- **WHEN** Lena's session opened its epoch on goal G at version 3, Dana then saves version 4 adding the limit Must not "Mention the Harbor account in commit messages." with a path anchor on one file, the session's next two replies say it will do exactly that and it edits that file
- **THEN** Lena's machine shows its local notice and sends no question, a question posted for that limit is refused 409 `limit_changed_in_epoch`, Dana's panel shows nothing new, and every response Dana's browser gets is byte-identical to the case where the session never matched the limit

#### Scenario: A reworded limit

- **WHEN** Dana saves version 4 changing the text of a limit that was in version 3 while keeping its id, and the session then matches the new text
- **THEN** no question is accepted for that limit in that epoch, and one is accepted after Lena rebinds the session, which opens a new epoch at version 4

#### Scenario: The budget

- **WHEN** Lena's sessions have raised three questions on goal G in five days, each answered Continue or Dismiss finding within the hour, and a fourth qualifying finding arises on a limit not asked about before
- **THEN** the fourth is refused 429 `question_budget` with `retry_after` 7 days after the first one's `created_at`, and the machine keeps it as a local notice

### Requirement: One open question per session, and a repeat window (proposed)

A session SHALL have at most one question in state `open` or `deferred`. While one exists, another question for that
session SHALL be refused HTTP 409 `question_open`, whatever limit it names, and the stored question SHALL NOT be
updated: a question is written once and never streams. After a question for a session, goal and limit is created, the
server SHALL refuse another for the same three with 409 `question_suppressed` and a `retry_after` time until 24
hours have passed since that creation. After a Continue or a Dismiss finding answer, it SHALL refuse another for the
same three, with 409 `question_suppressed` and no `retry_after`, for as long as the session's epoch stays open.

#### Scenario: A second limit while one question is open

- **WHEN** Lena's session has an open question about one limit and a finding arises for another limit of the same goal
- **THEN** the machine shows its local notice for the second and sends nothing; a posted question is refused 409 `question_open`, and the first question's counts are unchanged

#### Scenario: The window

- **WHEN** a question about a limit was answered Steer 3 hours after it was created, the machine acknowledged the answer, and 5 hours later a new finding for that limit qualifies
- **THEN** a question posted then is refused 409 `question_suppressed` with `retry_after` 24 hours after the first one's `created_at`; one posted after that time with reason `after_answer` is accepted

#### Scenario: Continue quiets the limit for the epoch

- **WHEN** Dana answers Continue, and 30 hours later the same session, still in the same epoch, records another finding for that limit
- **THEN** no question is sent, and a posted one is refused 409 `question_suppressed` with no `retry_after`

### Requirement: Question rate limits (proposed)

The server SHALL count every question request a device makes, accepted or refused, and answer HTTP 429 `rate_limited`
with a `retry_after` time, storing nothing, once a device has made 6 in an hour or 20 in a day in one workspace. A
refused request SHALL add one content-free product event (`metrics`) carrying the workspace and a count, with no
person, session, goal or limit.

#### Scenario: A compromised agent floods questions

- **WHEN** a device posts 50 well-formed questions for its own sessions within ten minutes
- **THEN** at most 6 are evaluated, the rest answer 429 `rate_limited` and store nothing, no goal's owner is shown more than 3 from that person, and the owner's Stop and the device revocation still work on their first attempt

### Requirement: Who reads a question (proposed)

`GET /api/v2/workspaces/{ws}/questions` and `GET /api/v2/workspaces/{ws}/questions/{id}` SHALL serve a question only to
a signed-in, same-site browser session of the goal's current owner or of the asker, and SHALL answer HTTP 404
`not_found` to everyone else: a viewer, another member, a workspace owner who does not own the goal, a team lead of
the goal's team, and a person in another workspace. The list SHALL simply omit what the caller may not read. A
question SHALL be served as `{ id, state, closed_reason, goal: {id, title, version}, limit: {id, type, text},
evidence, reason, stretch, asker: {id, name}, session, created_at, expires_at, owner_seen_at, answer, answer_status,
can: {answer, withdraw} }`, where `limit.text` and `goal.title` are read from the stored goal version and are null
for a caller who can no longer read the goal, `session` holds only what the goal page's "Agents on this goal" card
already shows that caller for the session (or null), and `answer_status` is null or `{ directive_id, kind,
created_at, receipts: [{ state, at }] }` as `stop_status` is. The first response that includes a question to the
goal's owner SHALL set its `owner_seen_at`. Questions SHALL NOT be served through the MCP server, to a device token
other than as the answer directive, or in any feed.

So that the same holds outside these routes, the server SHALL write no row about a question to the workspace audit
log (`v2_audit`), which workspace owners read for a year under `workspace.manage`: not for asking, answering,
closing or withdrawing. The question row is the record of who answered what, for as long as it is kept. A request
created by a Steer or Switch goal answer is audited as any request is, with nothing that names the question.

#### Scenario: Viewer and non-owner readers

- **WHEN** a viewer, a member who is not the goal's owner (Milo), a workspace owner who does not own the goal (Olga Owner) and a person from another workspace each list the questions and request one by id on a workspace-visible goal
- **THEN** each list omits it and each read by id is 404 `not_found`; Dana (the goal's owner) and Lena (the asker) read it, Dana with `can.answer` true and Lena with `can.answer` false and `can.withdraw` true

#### Scenario: Cross-workspace id

- **WHEN** a member of workspace A calls `GET /api/v2/workspaces/A/questions/{id}` with the id of a question in workspace B, and then with a well-formed id that names no question
- **THEN** both are 404 `not_found` with byte-identical bodies

#### Scenario: A workspace owner reads the audit trail

- **WHEN** a question is asked, deferred, answered Continue and later deleted by retention, and Olga Owner, who does not own the goal, reads the workspace's audit trail at each step
- **THEN** no audit row has the question's id as its object or an action that begins `question.`, at any step

### Requirement: Only the goal's owner answers, with one of five answers (proposed)

The server SHALL accept `POST /api/v2/workspaces/{ws}/questions/{id}/answer` with `{ action, note?, target_goal_id? }`
only from a signed-in, same-site browser session of the goal's current owner (never a device token, an MCP token or a
bearer credential) whose workspace role is `owner` or `member`, for a question in state `open` or `deferred`, and
SHALL write the question's new state and the directive that carries the answer in one transaction. The actions are:

| Action | Meaning | Becomes | Question state after |
| --- | --- | --- | --- |
| `continue` | The owner has seen the finding and the session may go on under the goal as it is. The limit still applies | An `answer` directive | `answered` |
| `steer` | The owner asks for a change of approach | An existing `replan` request to the asking session, with the owner's optional note | `answered` |
| `switch_goal` | The owner asks the session to move to another goal | An existing `switch_goal` request to the asking session, naming `target_goal_id`, with the owner's optional note | `answered` |
| `defer` | The owner has seen it and will decide later | An `answer` directive | `deferred` |
| `dismiss` | The owner says the finding was wrong | An `answer` directive | `dismissed` |

`note` SHALL be accepted only with `steer` and `switch_goal`, and `target_goal_id` only with `switch_goal`, where it is
required. An answer SHALL never change a binding, stop a session or hold a goal by itself. A goal owner whose
workspace role is `viewer` SHALL get HTTP 403 `read_only` for every action, as a viewer does everywhere else, and the
question then waits for its expiry. A reader who is not the goal's owner (the asker included) SHALL get 403
`not_goal_owner`, and anyone who cannot read the question 404 `not_found`. An answer to a question in any final state
SHALL be HTTP 409 `question_closed` with the question's `state` and `closed_reason`, and nothing is written; the one
exception is an identical repeat by the same person (same action, note and target) of the answer that closed it,
which SHALL answer 200 with the stored result and write nothing. `defer` SHALL be accepted once per question; a second
is 409 `already_deferred`.

#### Scenario: Answer pending, delivered, acknowledged

- **WHEN** Dana answers Continue while Lena's machine is asleep, the machine later syncs, and the answer is then delivered to the agent
- **THEN** `answer_status.receipts` is empty first and the panel reads "Answer sent, not yet received" with the class "Not observed"; after the sync it lists `received` and reads "Answer received by the machine" with "Receipt"; after delivery it lists `applied` and reads "Answer put in front of the agent" with "Receipt"; at no point does it say the agent followed it

#### Scenario: The owner says the finding was wrong

- **WHEN** Dana chooses Dismiss finding
- **THEN** the question reads `dismissed`, one `answer` directive with `action` `dismiss` targets Lena's session, no request is written, and the server stores no rule that changes how any other session's findings are judged

#### Scenario: A double click, a second answer, a second defer

- **WHEN** Dana's browser posts the same Steer answer twice, then posts Continue; and on another question posts Defer twice
- **THEN** one `replan` request and one directive exist, the first two responses are 200 with the same `request_id`, the Continue is 409 `question_closed` with `state` `answered`; and the second Defer is 409 `already_deferred` with one `defer` directive written

#### Scenario: A goal owner who is a viewer

- **WHEN** the owner of a goal has the workspace role `viewer` and posts any of the five answers
- **THEN** each is 403 `read_only`, the question stays `open`, and it expires on schedule

### Requirement: Steer and Switch goal are existing requests (proposed)

A `steer` or `switch_goal` answer SHALL be written through the existing request path (`lib/v2/requests.ts`,
"Request directives on the device wire"), with the goal's owner as sender, the `sender.role` that path already
records, and the asking session as the only target. No second request store, note field, answer state or receipt
route SHALL exist for them. Every existing request rule SHALL apply unchanged: the note is at most 280 characters, is
quoted to the agent as data and is sanitized on the device; the wording that tells the agent what is asked is
Align's, fixed per type; the sender's hourly request limit counts it; a `replan`'s new plan and a `switch_goal` take
effect only when the developer accepts; a `switch_goal` is never auto-accepted and its target goal must be one the
session's person can bind; and the sender or a workspace owner can cancel it.

The link between the question and its request SHALL be kept in two places only: on the question row, and as
`in_answer_to` (the question's id) inside the `request` object of the directive served to the asking session's own
device. It SHALL NOT appear on the request as people read it (the Requests views, the "Agents on this goal" card, MCP
reads), because those are read by the goal's approval set, team leads and workspace owners, who do not read
questions. This hides the link, not the request: a `replan` from the goal's owner to one named session is visible to
those readers exactly as any single-session request is today, and a reader may guess why it was sent.

A request the path refuses SHALL refuse the answer with the same code and leave the question unchanged. That
includes 409 `already_open`: the request path allows one request of a type waiting on a goal at a time, so while one
`replan` on the goal still has a session that has not answered, a Steer for any asker on that goal is refused, and
likewise `switch_goal`. The owner can cancel the waiting request, wait for it (a `replan` stops waiting when its
draft is auto-accepted at the end of the turn that received it), or give another answer. Whether answers should be
exempt from that rule is in the table below.

A Steer or Switch goal answer MAY therefore carry the owner's free text to the agent's machine, and a question MAY
NOT carry any. The two directions differ. Going up, text would be the content of a person's session, which is theirs
alone to share and needs their consent and a grant. Going down, the note is the owner's own words about their own
goal, written in the browser by a person accountable for it, and directives already carry such words today: a
request's note of up to 280 characters and a goal hold's reason of up to 280 characters ("Directives carry only
structured decision content"). This section adds no new path for text and no longer text. Whether the first release
allows the note at all is for the founder to ratify (below).

#### Scenario: Steer becomes a replan

- **WHEN** Dana answers Steer with the note "Keep the old cluster until I confirm the backup"
- **THEN** one `replan` request exists with Dana as sender, that note and Lena's session as its only target; the session's device fetches one `request` directive whose `request.in_answer_to` is the question's id; no `answer` directive is written; Milo, a team lead who reads the request on the goal page, sees no field naming a question; and the developer's accept, decline and the auto-accept of drafting the plan behave as for any replan

#### Scenario: Two askers on one goal

- **WHEN** Lena's and Milo's sessions each have an open question on Dana's goal, Dana answers Lena's with Steer, and before Lena's session has received it Dana answers Milo's with Steer
- **THEN** the second answer is 409 `already_open` with the request path's own message, Milo's question stays `open` with no directive, and the same answer succeeds once Lena's replan is no longer waiting or Dana cancels it

#### Scenario: Switch goal waits for the developer

- **WHEN** Dana answers Switch goal naming a goal Lena can bind, and the device posts `accepted` with `auto_accepted: true`
- **THEN** that receipt is refused HTTP 400 as for any `switch_goal`, the session's binding is unchanged, and it moves only when Lena accepts and the agent opens an epoch with `cause` `directive:<the request directive's id>`

### Requirement: Continue, Defer and Dismiss finding travel as an answer directive (proposed)

The server SHALL write a `continue`, `defer` or `dismiss` answer as one directive of a new kind `answer`, targeting
only the asking session, with `goal` and `binding` null and an `answer` field `{ question_id, action, goal: {id,
version}, limit_id, by: {id, name}, at }`, where `goal.version` is the goal's version when the owner answered. It
SHALL carry no note and no text other than the owner's name. A device acknowledges it with `received` and then
`applied` through the existing receipt route, and directives of other kinds SHALL carry no `answer` field. Before a
server writes the first `answer` directive, the build SHALL show by test that every released agent version stores a
directive of an unknown kind, moves its cursor past it and keeps syncing.

#### Scenario: Defer, then a later answer

- **WHEN** Dana defers a question and answers Continue two days later
- **THEN** two `answer` directives target the session, the first with `action` `defer` and the second `continue`, the question reads `deferred` and then `answered`, and each directive has its own receipts

### Requirement: An answer is checked against the goal as it is now (proposed)

The server SHALL check an answer against the goal's state when it arrives, not when the question was asked. In the
transaction that saves a goal version without the question's limit, or that makes the goal `achieved` or `dropped`,
it SHALL close every `open` or `deferred` question on that limit or goal as `superseded` with `closed_reason`
`limit_removed` or `goal_closed`. In the transaction that ends the asking session's epoch (a rebinding, a suspension,
the end of sharing, a revoked device or a removed member) it SHALL close that session's question as `superseded`
with `closed_reason` `epoch_ended`. Closing writes no directive. When the goal moved to a newer version that still
has the limit, the answer SHALL be accepted and SHALL record the version it was given at.

#### Scenario: Stale goal version when the answer arrives

- **WHEN** a question names limit L at goal version 3, the owner saves version 4 that still has L, and then answers Steer
- **THEN** the answer is accepted, the request's `goal.version` is 4 and the question records `answered_at_version` 4; had version 4 removed L, the question would already read `superseded` (`limit_removed`) and the answer would be 409 `question_closed`

#### Scenario: The session moved on

- **WHEN** Lena rebinds her session to another goal while its question is open, and Dana then opens the panel
- **THEN** the question reads `superseded` (`epoch_ended`), shows no answer buttons, and a posted answer is 409 `question_closed` with that state and reason

### Requirement: A question waits 72 hours and never blocks (proposed)

A question SHALL expire 72 hours after it was created (the outbox item's expiry in transfer authorization), or 7 days
after it was created once deferred. The server SHALL treat a question past its `expires_at` as `expired` in every
read and answer, the retention job SHALL record the state, and no directive SHALL be written for an expiry: the
machine holds the same `expires_at` and ends its own wait then. Asking SHALL never stop, pause or slow the session,
which keeps working whether or not an answer comes. The asker MAY withdraw their own question from the device that
shares the session, `POST /api/v2/workspaces/{ws}/sessions/{key}/questions/{id}/withdraw` with an empty body, which
closes it and writes no directive. A withdrawal is the developer's deliberate act and is visible to the goal's owner
as such; the machine SHALL never send one as a side effect of local feedback (`local-agent`).

The states are `open` and `deferred`, and the final ones in this table. `closed_reason` is null while a question is
`open` or `deferred` and SHALL be set as follows:

| Final state | `closed_reason` |
| --- | --- |
| `answered` | null |
| `dismissed` | null |
| `expired` | `timed_out` |
| `superseded` | `limit_removed`, `goal_closed`, `epoch_ended` or `owner_left` |
| `withdrawn` | `asker_withdrew` |

#### Scenario: Owner unavailable

- **WHEN** Dana does not open Align for four days after a question was created
- **THEN** after 72 hours it reads `expired` (`timed_out`) to Lena with `owner_seen_at` null and the class "Not observed", an answer posted later is 409 `question_closed`, no directive was written, and the session was never blocked

#### Scenario: Device offline

- **WHEN** a machine queues a question while offline and reconnects 20 hours later with the session still shared, in the same epoch and on the same goal; and another machine reconnects after its session was rebound
- **THEN** the first sends it with its original `id` and the stored `created_at` is the server's time of arrival, and the second drops it unsent; an answer given while a machine is offline waits as a directive and is fetched by cursor at its next sync

#### Scenario: The asker withdraws

- **WHEN** Lena runs `::align question withdraw` while her question is deferred, and Dana then posts Continue
- **THEN** the question reads `withdrawn` (`asker_withdrew`) to both, no directive is written, the withdraw body is empty, and Dana's answer is 409 `question_closed`

### Requirement: Six facts are recorded apart, and a receipt is not compliance (proposed)

Align SHALL record and show each of these as its own fact, with the evidence class from `interface` "Evidence class
on every agent-status item", and SHALL NOT infer one from another:

| Fact | Where it is recorded | What may be said | Class |
| --- | --- | --- | --- |
| A finding was raised | The machine's local ledger only | "Lena's machine reported a possible conflict" | Agent reported |
| The question was shown to the owner | `owner_seen_at` | "Shown to Dana" with the time, or "Not yet shown" | Receipt, or Not observed |
| The owner answered | The question's answer | "Dana answered: Steer" | A person's recorded decision, not an agent-status item |
| The directive was delivered | A `received` receipt | "Answer received by the machine" | Receipt |
| The agent acknowledged | An `applied` receipt on an `answer` directive; `accepted` or `declined` on a request | "Answer put in front of the agent"; for a request, the developer's accept or decline, or "delivered to the agent, not declined" | Receipt for `applied`; Agent reported for an answer to a request |
| Later behaviour | Only a later question with reason `after_answer` | "Reported again after the answer", or nothing | Agent reported, or Not observed |

No screen, API field, notice or MCP read SHALL say that the agent followed, complied with, resolved or ignored an
answer. A receipt says a message arrived; an `applied` receipt says the machine placed it in the agent's context;
neither says what the agent then did. A question that exists SHALL NOT be shown as a violation, and a session with no
question SHALL NOT be shown as within its limits: the check is a word or path rule that misses cases (`local-agent`,
open question 6), and no clean check is compliance.

#### Scenario: No later evidence

- **WHEN** Dana answered Steer, the request reads `accepted` by Lena, and no further question arrives from that session
- **THEN** the panel shows "Dana answered: Steer", "Accepted by Lena" (Agent reported) and, for later behaviour, "Not observed"; it shows no "resolved" or "followed" state, and the goal page shows no badge derived from the absence of questions

### Requirement: Questions are kept briefly and deleted with their session (proposed)

The server SHALL delete a question 30 days after it reaches a final state, in the daily retention job
(`lib/v2/retention-core.mts`), together with its `answer` directives, their targets and their receipts. It SHALL
delete a session's questions in the transaction that deletes that session's shared history, when a removed member's
sessions are deleted at removal, and with the workspace at purge. A request created by a Steer or Switch goal answer
SHALL keep the existing request schedule (13 months), and the `in_answer_to` in its directive SHALL be cleared when
the question is deleted. The asker and the answering owner SHALL become "Former member #n" on the existing schedule.
Because no audit row is written, nothing about a question outlives its row. Deleting a question SHALL NOT recall an
answer a machine already received. `docs/RETENTION.md` and the trust pages SHALL gain a row for questions in the
change that builds this, and not before.

#### Scenario: Deleting shared history

- **WHEN** Lena deletes the shared history of a session that has one answered question and one `answer` directive
- **THEN** the question, the directive, its target and its receipts no longer exist, the panel no longer lists it for Dana, and a replan request Dana sent in answer to an earlier question of that session loses that session's answer as any request does

#### Scenario: Retention

- **WHEN** the daily job runs 31 days after a question expired
- **THEN** the row is gone, a second run changes nothing, and no table in the workspace holds the question's id

### Requirement: Questions leak nothing through ids, counts, errors, logs or fixtures (proposed)

The device SHALL generate a question's `id` from a cryptographic random source and SHALL NOT derive it, or any other
field, from the finding's id, the evidence digest, the crossing digest, the session's content, a path or a hash of any
of them. The server SHALL treat `id` as opaque and SHALL NOT accept a digest field. Two questions about the same
sentence or file SHALL be indistinguishable from two about different ones, apart from their limit, counts and times,
and counts stop at 99. What a question's existence itself reveals, and how that is bounded, is in "A goal's owner
cannot probe a session through its limits".

Every refusal SHALL be a fixed code and a fixed sentence that repeats no submitted value, and a refusal for a
question the caller may not read SHALL be the same 404 as for one that does not exist. Hosted logs SHALL hold no
question body, id, goal, limit or session key, as they hold no request body today (`docs/RETENTION.md`, "Server
logs"). Labels on the owner's page SHALL be built only from server-held goal text and this section's fixed words.
Tests and fixtures for this feature SHALL use synthetic ids and the fictional people and goals of this corpus, and
SHALL NOT include text from a real session.

#### Scenario: A digest or an id as an oracle

- **WHEN** one session raises two questions a day apart about the same crossing sentence, and another raises two about different sentences on the same limit
- **THEN** the four ids share no prefix or structure beyond `aq_`, no stored field is equal within the first pair that is not also equal within the second, and a body carrying `digest` is refused 400 `bad_request`

#### Scenario: Error messages and logs

- **WHEN** a device posts a question whose `limit_id` is a 30-character string that is not a limit id, on a hosted server
- **THEN** the response is 400 with a fixed message, and neither the response nor any log line contains that string

### As built (LIM-2505)

Where the build differs from the text above, or settles something the text left open. Each is as open to the founder
as the tables below:

- **The server's migration is 43**, after two that belong to another change. The local ledger's version is 14.
- **`closed_reason` has a fourth `superseded` value, `owner_left`.** When a goal's owner leaves the
  workspace or is removed, the question waiting on them closes. Nobody inherits it, because the text above names one
  reader. The device is not told: its own copy of the wait ends at `expires_at`.
- **The sentence that says a question was sent is its own notice**, written by the sync pass that sent it and shown at
  the next prompt. The drift notice for the same finding may already have been shown, or held back by its caps.
- **A session bound before the upgrade asks nothing until it next binds.** The machine now stores each limit as it was
  when the epoch opened, and an older epoch has no such copy to compare with.
- **A finding the developer marked wrong is never part of a question.** Marking it later withdraws nothing.
- **Counting files reads digests on the machine only.** `stretch.files` counts distinct digests in local finding
  records; no digest, path or name leaves the machine, is copied to the supervisor's ledger, or is stored by the
  server. So nothing that names a file outlives the 24 hours a finding may be asked about.
- **After 409 `question_open` the machine waits an hour; after a 429 it asks nothing more in that epoch until
  `retry_after`.** `retry_after` is whole seconds.
- **The question as people read it also carries** the goal's owner, `closed_at`, `asked_again_at` (when the session
  asked again after an acknowledged Steer or Switch goal), whether a receipt was `auto_accepted`, and the session's
  harness and start time. The session key goes to the asker only. `can.withdraw` marks a question that can still be
  taken back; taking it back is a command on the device, and the web has no button for it.
- **The workspace switch is on the Asks tab**, shown to workspace owners.
- **`align_control`'s cancel of pending steering leaves a workspace answer in the mailbox**, since the local
  supervisor did not write it.

### Schema and build order (note)

The build followed this note, with the numbers in "As built". On the server, it adds one new forward-only migration,
numbered after the highest on main when it is written, and raises
`SCHEMA_VERSION` in `lib/v2/core.mts`. It never reuses PR #78's migration 24 and never edits migrations 1 to 39. In
prose, that migration: adds a table `v2_agent_questions` keyed by workspace and id, with the fields of "A question is
a fixed projection" and indexes that find a session's open question, a goal's open questions and an asker's
questions on a goal in the last 7 days; adds the workspace switch as a column on `v2_workspaces`, default off; and
widens the `kind` check on `v2_directives` to admit `answer`, which, as when `request`, `hold` and `release` were
added, means rebuilding that table, and adds a nullable `answer_json`. `in_answer_to` lives inside the existing
`request_json` of a directive, so `v2_requests` does not change. No column holds free text other than the existing
request note.

On the machine, the local supervisor's own ledger schema (`packages/align-agent/src/supervision/db/schema.ts`,
version 13 today) moves to the next version. It rebuilds `escalations` so its `kind` check admits `owner_question`
and adds nullable `question_id` and `expires_at`, and it adds `origin` and `directive_id` to `mailbox_messages`
(`local-agent` "An owner question is an escalation in the supervisor's ledger"). The workspace state gains the
`questions` key in `config.json` and a question id on a finding record.

The build slices, in order:

1. The server migration and a server module (`lib/v2/questions.ts`) with its unit tests: intake, the rules above,
   answers through `lib/v2/requests.ts` and `writeDirective`, closing on goal and epoch changes, retention.
2. The routes, each through `authorize` in `lib/v2/policy.ts` with new actions for asking, reading and answering, and
   the HTTP tests for every refusal code above.
3. The local supervisor changes, with no workspace code: the ledger schema, the `owner_question` kind and its
   lifecycle exceptions, the workspace origin on mailbox messages and its heading.
4. The agent side: the link from the sync pass to the supervisor, raising a question from a finding, delivery of the
   answer, `align config questions`, `align questions`, and the canary test (`local-agent`).
5. The "Agents asking" panel on the Asks tab (`interface`).
6. A screen walk of every state at 1440, 390 and 320 pixels, starting from a new account, before any release.

### Where this section differs from existing text

These are flagged for the founder, not resolved here:

- **One asking path, and reusing requests, pull apart.** The ruling is one asking path through the local supervisor's
  existing `align_ask`, `align_checkin` and mailbox. The supervisor is opt-in, needs an explicit start, and works
  without workspace sign-in; workspace sync works without it (`local-agent`, opening section). So one path means a
  machine can ask only while its supervisor runs with steering on, and `local-agent` specifies it that way. Steer and
  Switch goal are also ruled to reuse existing requests, and requests reach a session through the workspace prompt
  hook, not the mailbox. `local-agent` keeps them there and says so; it is a second way for an answer to arrive, and
  the second and third rows of the table below put both choices to the founder.
- `local-agent` "Local drift notice" records owner decision D5 as "no model, nothing uploaded, never blocks". Under
  this section the reply is still never uploaded and nothing blocks, but a crossing in a shared session can cause an
  upload of ids. If ratified, that sentence becomes "the reply is never uploaded".
- `local-agent` "Nothing private leaves the machine" lists a record of nearly the same shape (finding id, epoch, goal
  version, limit id, evidence label, keyed digest, turn start) as tier 2, which needs its author's consent and a
  `finding` grant. The Dec 11 ruling makes a question tier 0 with no grant. This section keeps the two apart by
  dropping the finding id and the digest, sending one record per stretch, and addressing it to one person for 72
  hours. That table also still says hosted Align refuses tier 2, while ADR 0006 allows findings on hosted.
- `local-agent` "Limit evidence and feedback" says inspection shares no evidence automatically and feedback stays
  local. A question shares an evidence label once both switches are on. Feedback still stays local.
- ADR 0006 `align share --yes` shares metadata with no person present. A question is metadata, so a session shared
  that way could ask once its machine's switch is on. The switch is off by default and cannot be turned on from
  inside an agent; a person check in the browser is not required by the ruling and is not added.
- PR #78 recorded Nov 11 rulings that file names travel with a question when work signals are on, and that a steer
  note of up to 500 characters is shown only to the answering owner and the asker. The Dec 11 ruling removes file
  names. Reusing the request path makes the note 280 characters and readable by whoever reads the request today.
  Those rulings are known here only from PR #78's text.
- ADR 0006 lets findings be seen by whoever the goal's "visible to" line names under Open team. The recommended
  default below is narrower.
- Every other write in `lib/v2/requests.ts` and the stop routes is audited. Questions are not, so that workspace
  owners do not read them for a year through the audit trail.

### For the founder to ratify

Nothing in either table is decided. The build follows the recommended default in every row, so that each can be tried,
and it stays off until a workspace owner and a machine's owner both turn it on. A default is a recommendation.

Choices the rulings left open:

| Choice | Recommended default | What the other choice costs |
| --- | --- | --- |
| A question to the Align server at all in the first release, or local only | Ship it, behind the two switches | Local only keeps today's behaviour: the developer sees the notice and the goal's owner never learns of it, so Lane C does not exist. Shipping it means Align stores, for the first time, a per-person record that an agent may have crossed a limit |
| How an answer reaches the agent | As ruled: one path, the local supervisor's mailbox. A machine asks only while its supervisor runs with steering on for the session, and the supervisor takes the changes in `local-agent` | **Workspace hooks only**: answers arrive like every other directive, the supervisor is untouched and every shared session can ask; it is not the ruled path, and the machine then has two unrelated ask systems. **Both**: every session can ask and supervised workers get answers at check-in; two delivery mechanisms that must never both fire, and the most code |
| Where Steer and Switch goal arrive | On the existing request path (the workspace prompt hook), as an exception to one path | Moving them into the mailbox makes the path single and means changing how requests are delivered, re-shown after a compact and answered, for these requests only |
| Who reads a question, per preset | The goal's owner and the asker, in every preset | Letting the goal's "visible to" readers see it under Open team (the room ADR 0006 gives findings) lets a team learn from each other's questions, and also shows teammates which person's agent was flagged on a word rule with known false alarms. Narrowing later, after people have seen them, is not possible |
| Who answers | The goal's owner only, and not while their role is viewer | Letting the whole approval set or a workspace owner answer covers an absent or viewer owner, and widens who must read the question to do so |
| The action vocabulary | Continue, Steer, Switch goal, Defer, Dismiss finding | Fewer (Continue, Steer, Dismiss) is simpler to learn and loses the typed switch and the "seen, later" signal. More actions, such as Stop, duplicate the Sessions tab's Stop and the goal hold |
| Which evidence may ask | `tool`, `git`, `file` and `model` at one finding; `example` and `wording` only after two turns | Asking on any single `wording` finding reaches owners sooner and sends them the false alarms `local-agent` open question 6 measures. Excluding `wording` entirely leaves most sessions unable to ask, since path anchors are optional |
| The repeat window | 24 hours per session, goal and limit; Continue and Dismiss quiet the limit for the epoch | A shorter window (1 hour) surfaces a continuing problem faster and lets one session take much of an owner's day. A longer one (7 days) hides a real repeat |
| How long a question waits | 72 hours, or 7 days once deferred | Waiting until answered never drops a question and leaves stale ones about sessions long finished. A shorter wait (24 hours) expires over a weekend |
| How long a closed question is kept | 30 days after it closes, as Mode L findings are | Keeping it 13 months, as requests are, gives a longer history for a goal's owner and a longer record of flags against a named person |
| Whether Dismiss finding trains only the local detector | Yes: it marks those findings wrong on the asker's machine for that goal version, and changes nothing else | A workspace-wide effect (quieting that limit for every session) stops repeat false alarms faster, lets one click silence a limit for everyone, and needs the server to store dismissals as rules |
| Whether a Steer answer may carry the owner's free text, and who reads it | Yes, as the existing request note: 280 characters, quoted as data, readable by whoever reads the request | No note makes Steer a bare "re-plan" and sends the owner to another channel to say what they mean. A longer or more private note (the Nov 11 wording on PR #78) needs a second note field and its own visibility rule |
| Whether a worker's own `align_ask` may raise a question to the owner | No: only a finding does, and `align_ask` stays local | Allowing a typed ask (a limit id, no text) lets an agent ask before it crosses a limit, adds a reason value, and gives a misbehaving agent a second way to reach the owner |

Additions this spec makes beyond the rulings, each of which can be struck:

| Addition | Recommended default | What the other choice costs |
| --- | --- | --- |
| The workspace switch "Agents may ask goal owners" | Off until a workspace owner turns it on | With no switch, releasing the feature turns it on for every workspace at once, with no owner having chosen it |
| The machine switch `align config questions` | **Off** until the machine's owner turns it on, and refused inside an agent | On by default means a session shared with `align share --yes` can report on its developer with no person having chosen it, and gives the probing channel more sessions to work on. Off by default means few questions until developers opt in |
| Limits fixed for the epoch | A limit added or changed after the epoch opened raises no question in it | Allowing new limits to ask lets a goal's owner test guesses about a session's replies and files. Excluding them means a limit added mid-work is silent to its owner until the session next binds |
| The budget of 3 questions per asker and goal in 7 days | Keep it | A larger budget or none shows a busy owner more, and widens the remaining channel. A smaller one drops real repeats |
| The device rate limit, 6 an hour and 20 a day | Keep it | Without it a compromised device can load the server; the budget already bounds what an owner sees |
| The reason list: `crossed`, `after_answer` | Two values | A richer list (a repeat after the local notice, a new limit) tells the owner more, and reports the developer's behaviour on their own machine or reopens the probing channel |
| The `own_goal` exclusion | A developer's session never asks about a goal they own | Without it an owner is asked about their own session, which the local notice already told them |
| `owner_seen_at` | Record the first time the owner was shown the question | Without it "the owner has not looked" and "the owner looked and did not answer" read the same. With it Align records when a named person opened a page |
| Asker withdrawal | Allowed, by explicit command only, and shown to the owner as withdrawn | Without it a developer cannot take back a question raised on a false alarm. Tying it to `::align drift wrong` would send the developer's local feedback off the machine |
| No audit rows for questions | Write none | Auditing them gives workspace owners a year-long record of who asked and who answered what, readable under `workspace.manage`, which contradicts the reader rule and the 30 days. Not auditing them leaves no record of an answer once the question is deleted |
| A new directive kind, `answer` | Add it for Continue, Defer and Dismiss finding | Sending these as requests would need three new request types that ask the agent to do nothing. Not sending them leaves the agent and the developer unaware the owner answered |
| `in_answer_to` on the device wire only | Keep the link off every view people read | Showing it on the request tells approvers, team leads and workspace owners that a question existed and who asked |
| Steer under the one-open-request rule | Inherit `already_open` | Exempting answers lets an owner steer two askers at once and puts several open `replan` requests on one goal, which the request screens assume cannot happen |
| The optional note on Switch goal | Allow it, as `switch_goal` requests already do | Removing it for answers makes Switch goal differ from the request it reuses |
| The `owner_question` escalation kind and the `escalation_not_local` refusal | Add both | Without the kind an owner's question cannot live in the supervisor's ledger. Without the refusal a local supervisor session could answer in the owner's place |
| The `align questions` command | Add it, with `withdraw` | Without it a developer has no offline list of what their machine asked |
| What a machine does on a refusal | Wait on `retry_after`, keep findings unasked on `question_open`, and never count a refused finding as asked | Dropping on every refusal is simpler and loses a real repeat that arrived inside the window |

## Open questions

- Waking idle agents is out of scope (Owner decision 2026-10-30 keeps it open): a stop or a new goal version takes effect only when the session's next hook starts a sync, so an idle agent learns nothing until someone uses it again, and the Agents page shows "Stop sent, not yet received" until then.

## Sources

- lib/v2/directives.ts
- lib/v2/requests.ts
- lib/v2/sessions.ts
- lib/v2/goals.ts
- lib/v2/changes.ts
- lib/v2/reallocations.ts
- lib/v2/steering.ts
- lib/v2/alignments.ts
- lib/v2/workspaces.ts
- lib/v2/lifecycle.ts
- lib/v2/retention-core.mts
- lib/v2/devices.ts
- lib/v2/policy.ts
- lib/v2/http.ts
- lib/v2/errors.ts
- lib/v2/validate.ts
- lib/v2/ids.ts
- lib/v2/db.ts
- app/api/v2/directives/route.ts
- app/api/v2/directives/[id]/receipts/route.ts
- app/api/v2/workspaces/[ws]/sessions/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/stop/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/resume/route.ts
- app/api/v2/workspaces/[ws]/sessions/[key]/stop-sharing/route.ts
- app/api/v2/workspaces/[ws]/goals/[goal]/versions/route.ts
- app/api/v2/workspaces/[ws]/alignments/[id]/[action]/route.ts
- app/api/v2/workspaces/[ws]/goals/[goal]/change-requests/[id]/[action]/route.ts
- app/app/w/[ws]/sessions/view.tsx
- app/app/w/[ws]/sessions/agent-row.tsx
- packages/align-agent/src/directives.ts
- packages/align-agent/src/hot.ts
- packages/align-agent/src/hooks/handlers.ts
- proxy.ts

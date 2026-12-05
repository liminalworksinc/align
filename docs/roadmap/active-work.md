# Active work

This file is the durable resumption queue for user-directed and discovered work. Before
implementation, follow `skills/agent/record-user-directed-work/SKILL.md`.
Keep detailed designs in focused roadmap documents and link them here.
Record release scope in the [release-goal manifest](release-goals.json); the release
gate cross-checks it against this queue.

## Detailed-roadmap lifecycle

This file is the sole resumable queue. Create a supporting file beneath `docs/roadmap/`
only when one item cannot keep a program's rationale, ordering, and acceptance contract
readable. Put this visible header immediately after the detailed document's title:

```markdown
- **Status:** active
- **Owning queue item:** [AREA-NNN](active-work.md#area-nnn-heading)
- **Completion / archival evidence:** pending while AREA-NNN remains open
```

Status is exactly `active`, `partial`, `deferred`, `completed`, or `historical`. The
owner must resolve to a checkbox or named program heading in this file. A terminal state
requires linked evidence. Keep a completed plan here only when doing so preserves useful
inbound links; move substantial closed programs beneath `docs/history/roadmap/`, retain
their owner, and mark them `historical`. Do not create a separate file for an ordinary
queue item or let `docs/roadmap/` become a plan archive.

## P0

Check the parent only after every required subtask and evidence item passes. Add the
release-visible outcome to `CHANGELOG.md`; Git preserves prior queue states.

### [x] ALIGN-002: Close the second review of model suggestions and sharing

- **Priority:** P0
- **Owner:** Align local agent, workspace sharing policy, People, Trust and Spend
- **Direction:** Resolve the second review on the stacked goal suggestions, model limits and excerpts work.
- **Conclusion:** Authorize the exact inputs immediately before sending, discard stale answers, and keep confirmations, notices and deletion tied to the state the person acted on.
- **Completion prerequisites:** none
- **Implementation and evidence:**
  - [x] Specify the revised boundaries and review the proposed decisions.
    Specification validation accepted all eight documents.
  - [x] Check the regressions for the confirmed findings and the two coverage gaps in the full local gate.
    The focused suggestion suite passed 24 checks. The prior excerpt client failed the delayed dispatch test,
    and the updated client passed. The server and browser suite passed 1,200 checks.
  - [x] Record the complete Node 24 gate with both clean installs and leave the implementation staged.
    On Node 24.22.3 both clean installs exited successfully. `ALIGN_TEST_PORT=5400 npm test` passed
    2,266 checks with zero failures. Schema 35 preserved consent and restrictions and expired the old dispatch
    windows. The retained test receipt is stale.

### [ ] ALIGN-003: Preserve consent and turn evidence through sync and upgrades

- **Priority:** P0
- **Owner:** Align local agent, workspace session sharing and limits
- **Direction:** Address the independent reviews of data sharing, local analysis, model limit checks and excerpts in the existing staged worktree.
- **Conclusion:** Use the recorded turn for attribution and recheck current permission at dispatch and response. Preserve choices, deletion scope and supported prior records across upgrades.
- **Depends on:** ALIGN-002
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Compare both reviews with the staged work and update the owning specifications. All eight Align documents validate.
  - [x] Repair dispatch, attribution, upgrades, grants, counts, cleanup and reader-facing wording. Add CLI,
    server and 390-pixel browser checks for the implemented paths.
  - [ ] Exercise a full older-client downgrade, expiry of a second excerpt during a held writer, and stale revoke
    through the browser. The current suite covers isolated queue storage, access-time expiry and stale revoke
    through the API. The goal link in local inspection supports taking a dispute to the owner directly.
- **Evidence:**
  - [x] Both clean installs succeeded. On Node 24.22.3, `ALIGN_TEST_PORT=5400 npm test` passed 2,291 checks
    with zero failures, including 1,214 server and browser checks, 187 OAuth checks, 78 live CLI checks and
    680 agent checks. Specification validation passed all eight documents. The retained test receipt is stale.


- **Merge integration, 2026-11-20:** Resolve the lower branch merge with both sets of review fixes and budget
  behavior. The first 34 migration SQL strings and their source prefix match `MERGE_HEAD` exactly. This branch
  adds only migration 35, previously 32. Comparing with the common ancestor confirms no earlier migration was
  edited in place. An in-memory SQLite upgrade preserves all prior dispatch-window columns, foreign keys,
  primary-key index and triggers, adds the answer revision and expires old grants. Spending period and finding
  schemas remain identical across that upgrade, including captured teams. The lower branch did not change
  either local database schema file. Both Home need kinds, ID prefixes, budget notes, context counters and
  review fixes remain combined. Duplicate roadmap entries and the repeated local measure requirement were
  consolidated without losing their distinct rules. No behavioral disagreement remains.
- **Merge verification:** Node 26.3.0. Both dependency directories were present, so no install was needed.
  Commands below ran from the implementation directory unless the package directory is specified.
  The initial `npm run lint` from the repository root failed because it has no package manifest. The corrected
  run passed with no errors and two existing unused-variable warnings. All 590 executed checks passed.
  The two serial hook latency cases passed; their measured p95 values were 120.3 ms and 102.0 ms, under 150 ms.
  Five script syntax checks passed. The tracked-file marker scan returned no matches, and the whitespace check
  passed. The in-memory migration comparison and checks of both shared union types passed.

```sh
npm run lint
npx next typegen && npx tsc --noEmit
node scripts/test-budgets.mjs
node scripts/test-admin.mjs
node scripts/test-invite-races.mjs
node --check scripts/test-v2.mjs && node --check scripts/test-oauth.mjs && node --check scripts/test-agent-live.mjs
node --check scripts/test-budgets.mjs && node --check scripts/test-admin.mjs
```

The budget, admin and invite checks passed 69/0, 88/0 and 11/0 respectively. From
`components/legacy-project-wrapper/implementation/packages/align-agent`, the exact commands were:

```sh
npm run typecheck && npm run build
node --test --test-concurrency=4 --test-skip-pattern='sessions toward the same goal: a card|a file a script wrote|reporting steering lines|wire: received|`align login` saves the server|`align login` says which server' test/metering.test.ts test/drift-corpus.test.ts test/hooks.test.ts test/pod.test.ts test/install.test.ts test/requests.test.ts test/budgets.test.ts test/budget-timing.test.ts test/context-cost.test.ts test/context-concurrency.test.ts test/context-retention.test.ts test/hook-parity.test.ts
node --test --test-name-pattern='^rules abstain on weak history|^the transcript reader rejects ambiguous|^the rollout reader distinguishes|^the decision input comes from|^transcript selection follows|^rollout timestamp selection counts|^exact previews show|^a partly rolled back clock|^a new folder choice|^a successful no-op edit|^path patterns match|^analysis retries an unreadable' test/goal-suggestions.test.ts test/e2e.test.ts
node --test --test-skip-pattern='reporting steering lines' test/allocation.test.ts
node --test --test-concurrency=1 test/serial/*.test.ts
```

Package typecheck and build passed. The four test commands passed 398/0, 12/0, 10/0 and 2/0 respectively.
From the repository root, the exact final scans were:

```sh
git ls-files -z | xargs -0 grep -n '^<<<<<<<\|^=======$\|^>>>>>>>'
git diff --check
```

- **Verification scope:** The skip patterns exclude the same-goal sibling card and script-written file tests
  because they run mutating git commands, the Requests wire case and two login pairing cases because they
  start listeners, and the allocation reporting group because it starts listeners. The reporting-group pattern
  has no match in the first package command. The selected end-to-end and suggestion tests use no listeners;
  their remaining cases require listeners. Other listener-dependent suites, the application server and browser
  tests, live provider behavior and the live smoke test remain unverified. The three port-dependent scripts
  received syntax checks only. The index and history remain untouched.

### [ ] LIM-2528: Check limits with a decision model and share selected excerpts

- **Priority:** P0
- **Owner:** Align local agent, workspace policy and Sessions
- **Direction:** Add a model check of completed turns and deliberate sharing of selected session text.
- **Conclusion:** Use the existing sharing tiers and turn-bound goal. Require separate machine consent, fresh workspace permission and explicit confirmation of each excerpt.
- **Depends on:** LIM-2526 and LIM-2527
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Update the Align specifications and record the proposed decisions in ADR 0008. All eight specification documents validate.
  - [x] Add the local model check and share and revoke excerpts with named readers. The CLI privacy test passed using a local decision endpoint stand-in.
- **Original implementation evidence:**
  - [x] `ALIGN_TEST_PORT=5100 npm test` on Node 24.22.3 passed 2,097 checks with zero failures.
  - [x] `litai spec validate specs/align --id-prefix align` passed for all eight documents. The retained test receipt is stale.
- **Outcome:** Schema 34 supports confirmed excerpts with named readers, expiry and revocation. Optional local model
  checks use a configured recipient. The decision service was exercised with a local test stand-in. Live provider
  authentication, behavior and retention remain untested.

- **Review follow-up:** Fix the nine findings from the independent browser and CLI pass. Restack onto LIM-2527 and verify the schema 33 to 34 upgrade and a fresh schema 34 database.
  - [x] Specify the veto boundary, final reply selection, ordered consent, preview escaping, excerpt deletion and stale reader state. All eight spec documents validate.
  - [x] Cover those cases, reader and sharer rejoin, and a populated schema 33 upgrade with regressions. Packet-specific CLI, server and 390-pixel browser cases passed.
  - [x] Measure secure deletion and log cleanup bookkeeping. The median ordinary SQLite write was 3.96 microseconds before and 4.82 after across 120,000 transactions per case.
  - [x] After the restack, `ALIGN_TEST_PORT=5100 npm test` on Node 24.22.3 passed 2,251 checks with zero failures.
    The short-screen expectations drawer and its dependent checks passed. Both decision send vetoes, the populated
    schema 33 upgrade, and fresh schema 34 initialization passed. The retained test receipt is stale.

- **Merge integration:** The first 33 migration SQL strings and their source prefix match the lower branch
  exactly. Migration 34 is the only migration added by LIM-2528. In-memory SQLite comparison preserves all 11
  findings columns, foreign keys, three indexes and the existing trigger set. Only the evidence check gains
  `model`. The local database schema matches the lower branch. Both Home need kinds, budget and excerpt CLI
  commands, retention records and asynchronous transaction callers remain combined. Current schema literals
  and table lists agree on 34. The changelog and this queue retain LIM-2528 first without duplicate entries.
- **Merge verification:** Node 26.3.0. Both dependency directories were present. Lint passes with two existing
  unused-variable warnings. Route type generation, app typecheck, package typecheck and package build pass.
  Budget checks pass 69/0, admin checks pass 87/0, invite and restriction race checks pass 11/0, and the selected
  package tests pass 425/0. Both latency cases use the suite's host-load adjustment; quiet-machine latency remains
  unverified. Five script syntax checks pass. The tracked-file marker scan and whitespace check are clean.
  Lint was rerun after an initial collision with a budget test's temporary-directory cleanup.
- **Verification scope:** Excluded the same-goal sibling card and script-written file cases because they run
  mutating git commands. Excluded the reporting steering lines group, requests wire case and two login pairing
  cases because they start listeners. Ran only the rules-abstention goal-suggestion case and the four local
  analysis and transcript cases in the end-to-end file; the other cases there require listeners. Other suites
  that require listeners, browser checks and live provider behavior remain unverified. No behavioral disagreement
  remains. The index and history stay untouched.

### [ ] LIM-2527: Suggest a goal for a session

- **Priority:** P0
- **Owner:** Align local agent, binding provenance and session data boundary
- **Direction:** Offer a bindable goal from local rules, the existing session or a decision provider.
  Let the person confirm, choose another goal or dismiss.
- **Conclusion:** Use the existing analysis worker and consent boundary. Keep suggestions and feedback on this
  machine. Carry only the confirmed goal and origin through the normal binding path.
- **Completion prerequisites:** LIM-2526
- **Implementation:**
  - [x] Specify consent, suggestion behavior and provenance before changing code. All eight specifications validated.
  - [x] Add the three ways to suggest a goal, a user-only notice and local feedback. Schema 33 preserves existing spending period records.
- **Evidence:**
  - [x] Test workspace restrictions, default-off canaries, each opt-in and binding provenance.
    Eight focused agent tests passed. The schema upgrade, access and phone-width checks passed.
  - [x] Pass the full Node 24 gate on the configured port. Node 24.22.3 on port 5010 reported 2,117 passed and 0 failed.
  - [x] Before the budget merge, restack on LIM-2525 and verify the prior-schema upgrade and a fresh database.
    `ALIGN_TEST_PORT=5010 npm test` on Node 24.22.3 passed 2,228 checks with zero failures.
    Specification validation accepted all eight documents.
- **Outcome:** The review fixes protect the decision service and share confirmation, refresh past-session offers,
  and explain suggestions in the CLI. Requests to decision services and fork adapters used local test stand-ins.
  Current harness integrations abstain from forks until they can pin the original provider and account.
  The retained test receipt is stale.

- **Merge integration:** The first 32 migration SQL strings and their source prefix match the lower branch exactly.
  Migration 33 adds suggestion origins and the workspace decision service, preserving the captured team on each
  spending period. The local database retains the lower schema followed by the four suggestion tables. Home needs,
  budget notes, context counters and suggestion notices remain combined. The upgrade test preserves team attribution,
  dependent usage and findings, reviews and sharing choices. The prompt regression delivers all three notices once.
- **Merge verification:** Node 26.3.0. Both dependency directories were present. Lint has no errors and two existing
  unused-variable warnings. Route type generation, app typecheck, package typecheck and package build pass.
  Budget checks pass 69/0, admin checks pass 84/0, write-race checks pass 11/0, the listener-free package checks
  pass 394/0, and the selected suggestion rule check passes 1/0. Two package cases were excluded because they run
  mutating git commands: the same-goal sibling card case in `hooks.test.ts` and script-written file detection in
  `pod.test.ts`. The other suggestion cases and listener-dependent suites remain unverified. Serial latency has one
  pass using the existing host-load adjustment and one skip because the host is too busy. Quiet-host latency remains
  unverified. Five script syntax checks pass. No behavioral disagreement remains. The index and history stay untouched.

### [ ] ALIGN-001: LIM-2527 review fixes. Protect suggestion inputs and confirmation

- **Priority:** P0
- **Owner:** Align local agent, workspace sharing restrictions and launch review
- **Direction:** Resolve all nine findings from the independent packet review and diagnose the intermittent expectations drawer timeout.
- **Conclusion:** Refresh permission at the point of use, require consent to the owner-configured recipient, and preserve the turn and preview that the person acted on.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify and test the revised permission, confirmation, weekly offer and inspection behavior before fixing it.
  - [x] Fix the clipped confirmation reproduced on a 390 by 600 pixel screen. The browser test now checks that a pointer can reach Confirm and that launching records the entered expectation.
  - [ ] Identify the trigger of the earlier intermittent 390 by 844 pixel timeout. The instrumented run at that size passed.
- **Evidence:**
  - [x] Node 24.22.3 on port 5010 reported 2,117 passed and 0 failed, including 1,093 server and browser checks and 646 local agent checks. All eight Align specifications validated. The retained test receipt remains in place.

### [ ] LIM-2526: Keep session analysis on the machine by default

- **Priority:** P0
- **Owner:** Align local agent, workspace sharing policy and trust copy
- **Direction:** Specify proposed data tiers and build local session analysis and limit checks in the LIM-2526 worktree.
- **Conclusion:** Retain metadata-only sharing by default. Run bounded local analysis after sync releases its lock. Require explicit device consent and workspace permission before derived findings leave.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify the data boundary, local processing, and limit evidence and feedback before code. All eight specifications validated.
  - [x] Add schema 32, sharing controls, local processing, previews and privacy tests. The targeted transport and signed-out processing tests passed.
- **Evidence:**
  - [x] Run the full Node 24 test gate and validate the Align specifications.
    `ALIGN_TEST_PORT=4900 npm test` passed 2,090 checks with zero failures on Node 24.22.3.
    Specification validation passed for all eight documents. The retained test receipt is stale.
- **Outcome:** Metadata remains the default. Schema 32 adds controls for sharing and retention. A person can
  inspect and delete their findings and mark false alarms or misses from the session.
- **Review follow-up:** The independent review found ten defects in sharing, approvals and local analysis.
  The operator confirmed that hosted Align must refuse derived results. Keep prior devices' named activity
  working under their existing explicit local choice while applying workspace bans.
  - [x] Specify and test the review findings, then fix the server, app and CLI.
    Server, browser and live CLI checks exercised the new sharing boundaries, approval values and feedback.
    The previous CLI still sent usage, hashes and opted-in named activity after upgrading from the prior schema.
  - [x] Run both clean installs, the full Node 24 gate and specification validation.
    Both installs succeeded on Node 24.22.3. The final `ALIGN_TEST_PORT=4900 npm test` passed 2,105 checks
    with zero failures, including the 150 ms hook latency check. All eight specification documents passed.
    The retained receipt is stale. The project verification command also stops at a stale documentation authority review.
- **Remaining integration:** This stack has no owner-question route or work-record implementation for these
  findings. Connect their stable ids when those routes are available.

- **Merge integration:** Preserved the lower branch's 31 migration SQL strings and source prefix exactly.
  Migration 32 is this branch's unchanged data-boundary SQL. The local package database retains the analysis
  tables; the lower branch made no local schema change. Combined analysis notices with budget notes and kept
  the existing context counters. Updated current schema checks, upgrade fixtures, table lists and sharing prose.
  Both changelog and roadmap keep this branch first without repeating prior entries.
- **Merge verification:** Node 26.3.0. Dependency directories were already present. Lint passed with two existing
  unused-variable warnings. Route type generation, app typecheck, package typecheck and package build passed.
  Budget checks passed 69/0, admin checks passed 80/0, and write-race checks passed 11/0. The 11 listener-free
  package files passed 393/0. The added combined analysis and budget prompt regression passed 1/0 separately.
  Two cases were excluded by name because they execute mutating git commands in temporary repositories:
  `sessions toward the same goal: a card with the other's edits and commits at the next prompt, once; an edit to a file it just changed is held once`
  and `a file a script wrote (no edit tool, no shell redirect) is found in the working tree by the sync pass and recorded for the pod`.
  The two serial latency checks passed with their existing host-load adjustment and no skips. All five script
  syntax checks passed. Conflict-marker and whitespace checks passed. Listener-dependent tests and quiet-host
  latency remain unverified. No behavioral disagreement remained. The index and history remain untouched.

### [x] LIM-2525: Help workspace owners review the goal list

- **Priority:** P0
- **Owner:** Align goals, Home, Sessions and product metrics
- **Direction:** Review the goal list periodically from existing workspace records and show earlier bindings on the Sessions page.
- **Conclusion:** Use readable records, a workspace aggregate when the proposed minimum is met, and the existing goal action flows. Review actions record an owner decision without changing any goal.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify review signals, visibility, state and binding history before changing code.
  - [x] Implement owner review and binding history with migration 31 and the existing action flows.
  - [x] Address the independent review's findings on aggregate privacy, target comparisons, write protection, legacy samples and goal page flows.
- **Evidence:**
  - [x] Cover review signals, privacy, lifecycle, migration and narrow browser layouts.
    The 17 packet checks passed in the production-server suite, including Chrome at 390 and 1280 pixels.
    The admin suite passed its migration and renumbering cases.
  - [x] Run both clean installs, the full Node 24 gate and spec validation. Record the outcome in the changelog.
    Both clean installs succeeded. `ALIGN_TEST_PORT=4800 npm test` on Node 24.22.3 passed 2,095 checks with zero failures.
    `litai spec validate specs/align --id-prefix align` accepted all eight documents. The retained test receipt is stale.
  - [x] Reproduce the review findings with regression tests, rerun the Node 24 gate and validate the revised spec.
    The fix pass added browser, API and migration regressions. On Node 24.22.3, both clean installs succeeded and
    `ALIGN_TEST_PORT=4800 npm test` passed 2,116 checks with zero failures. The spec validator accepted all eight
    documents. The retained test receipt is stale.
  - [x] Rebased on LIM-2524 before the budget merge. The prior-schema upgrade kept its readings and credential
    intact, and a fresh database passed. The isolated Node 24.22.3 gate passed 2,166 checks at port 4800,
    including the synchronized proposal form check and hook latency. All eight specification documents passed.

- **Merge verification:** Node 26.3.0: the first 30 migration SQL strings and their source prefix match the lower
  branch exactly. Migration 31 is the unchanged goal-list review SQL. The local package database matches both
  branches. Home keeps budget requests, budget crossings and the review link; Sessions keeps budget labels and
  earlier bindings. Goal links retain section scrolling, form focus and the existing drop confirmation.
  Lint passes with one existing unused-variable warning. Route type generation, app typecheck, package typecheck
  and package build pass. Budget checks pass 69/0, admin checks pass 77/0, and 393 listener-free package checks pass
  with zero failures. Two package cases that create git commits in fixtures were excluded. Both latency cases skip
  because bare process startup exceeds the host-load cutoff. All five script syntax checks pass. Both dependency
  directories were already present. No conflict markers or whitespace errors remain. Listener-dependent execution
  remains unverified. The index and history remain untouched.

### [x] LIM-2524 - Read measures from CI and a chosen machine

- **Priority:** P0
- **Owner:** Align measures, local agent and spend
- **Direction:** Accept opted-in CI and command readings, show spend during the outcome period, and surface due expectations.
- **Conclusion:** Build on the readings and expectations from LIM-2520. Version source settings with each measure. Keep readings separate and use a scoped credential or an exact local command approval. Compare recorded readings with estimated spend over the launch period.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify source, access, payload and period rules before code. The source and disclosure choices are proposed in decision 0004.
  - [x] Implement both reading sources, period displays and due expectations. Migration 30 preserves prior
    readings. The application suite passed all 15 packet checks, including the new views at 390 pixels.
  - [x] Fixed the eight review findings covering command origin, exact values, retries and machine eligibility,
    brief overflow, launch-time labels in session notes, source form validation and CI provenance wording.
  - [x] Seed 1488526920 failed on origin/main at bf583fdf. The stand-in's self-revoke left old sessions shared.
    Its self-revoke now ends sessions as the real server does. The pinned seed and the focused older-build
    enforcement tests passed under Node 24.22.3.
- **Evidence:**
  - [x] The review regressions passed, including both 390-pixel goal forms and the pinned share-state seed.
    The v2 suite reported 1,110 passed, and the standalone agent package run reported 639 passed.
  - [x] `ALIGN_TEST_PORT=4700 npm test` on Node 24.22.3 passed all 2,119 checks, including the hook latency
    limit. The retained receipt is stale.
  - [x] Specification validation accepted all eight updated Align documents.
  - [x] Rebased on LIM-2522 before the budget merge. The prior-schema upgrade preserved its readings, and a
    fresh database passed. The isolated Node 24.22.3 gate passed 2,121 checks at port 4700, including
    the hook latency check. All eight specification documents passed.

- **Merge verification:** Node 26.3.0: the first 29 server migration strings and source prefix match the lower
  branch exactly. Migration 30 is this branch's unchanged reading-source SQL. The local package database matches
  the lower branch. Lint, route type generation, app typecheck, package typecheck and package build pass.
  Budget checks pass 69/0, admin checks pass 71/0, and all 11 listener-free package files pass 395/0.
  Both serial latency cases skip because bare process startup exceeds the host-load cutoff. Limits stay unchanged.
  Syntax checks pass for all five checked scripts. No conflict markers or whitespace errors remain.
  Listener-dependent execution remains unverified. The index and history remain untouched.

### [ ] LIM-2522: Show earlier decisions on the same goal items

- **Priority:** P0
- **Owner:** Align change requests, their web review controls and decision records
- **Direction:** Show people earlier decisions on the items they are proposing to change or deciding on.
- **Conclusion:** Match stored revisions by element ID on the same goal and use the existing request read policy.
- **Completion prerequisites:** none
- **Implementation and evidence:**
  - [x] Specify revision indexing, precedent reads, visibility, presentation and event recording.
    The spec validation command accepted all eight documents.
  - [x] Index existing and new revisions, and expose earlier decisions to the app and connected clients.
    Server migration 29 follows the expectations migration and backfills from the base versions, counting missing bases.
  - [x] Test migration, matching, visibility, event recording and proposal and review controls at 390 px.
    The 14 packet server and browser checks passed on Node 24.22.3.
  - [x] Keep the backfill attached to the migration when its schema version changes, and test the runner with a shifted version.
    The regression covers the direct upgrade from schema 28 to 29 and a simulated migration at a later version.
    Both paths passed all six upgrade checks. `test-admin` reported 68 passed and 0 failed.
  - [x] Pass the full local test gate and spec validation. Record the outcome in the changelog.
    `ALIGN_TEST_PORT=4600 npm test` on Node 24.22.3 reported 2,074 passed and 0 failed.
    `litai spec validate specs/align --id-prefix align` accepted all eight documents.
    The retained test receipt is stale.
- **Merge verification:** Node 26.3.0: the first 28 server migrations match the lower branch byte for byte;
  migration 29 adds the precedent index. Lint, app type generation and typecheck, agent typecheck and build pass.
  Budget checks pass 69/0 and admin checks pass 68/0, including the direct and shifted index upgrades.
  The 393 listener-free agent checks first pass 391/2; the two affected files pass 17/0 when run sequentially.
  Serial latency reports 0 passed, 0 failed and 2 skipped because the host is too busy to measure. Limits stay
  unchanged. Syntax checks pass for the three listener-dependent scripts.
  No conflict markers remain. Listener-dependent execution remains unverified; the index and history stay unchanged.

### [x] LIM-2520: Record launch expectations, outcomes and measure readings

- **Owner:** Align goals, change requests, Home and MCP contracts
- **Direction:** Let a launcher state an expectation for a goal measure, report what
  happened, and record self-reported measure readings independently of goal versions.
  Show validation messages beside the affected outcome or reading field, using the form's labels.
- **Conclusion:** Keep expectations with the launch decision and readings with the
  measure id. A reading leaves goal content and agent delivery unchanged.
- **Completion prerequisites:** PROVENANCE-001
- **Implementation and evidence:**
  - [x] Specify the launch, outcome, reading, visibility and retention rules.
  - [x] Implement the records, app flows, MCP reads and product events in server schema 28.
  - [x] Exercise both launch paths, access, correction, history, retention and mobile layout.
    The packet checks passed in `scripts/test-v2.mjs`.
  - [x] Verify the upgrade from schema 27 to 28 and a fresh schema 28 database.
    Both SQLite checks passed. The upgrade preserved the stored goal version, change request and binding origin.
  - [x] Show which field needs a correction when an outcome or reading is refused.
    The Home browser regression reproduced the raw field name before the fix and passed with the inline message.
  - [x] Run the full test gate on Node 24 and validate the specifications.
    `ALIGN_TEST_PORT=4400 npm test` passed 2,054 checks on Node 24.22.3 with zero failures.
    `litai spec validate specs/align --id-prefix align` passed for all eight documents.

- **Merge verification:** The first 27 migration strings and their source prefix match the lower branch exactly.
  Migration 28 adds expectation records. Schema 27 records survive the upgrade, and fresh databases contain all
  budget, expectation, outcome and reading tables. Home retains both needs kinds, rankings and partial-read states.
  Lint, route generation, app and package typechecks, package build and four script syntax checks pass on Node 26.3.0.
  Budget domain checks pass 69/0, and eight listener-free package files pass 352/0. Both serial latency cases skip
  because bare process startup exceeds the host-load cutoff. Listener-dependent checks remain for the operator.
  The local database schema matches the lower branch. One lint rerun raced with test-directory cleanup;
  the final sequential lint run passes. The index and history remain untouched.

### [x] PROVENANCE-001: Show how sessions came to count toward goals

- **Priority:** P0
- **Owner:** Align workspace, interface and local agent specifications and implementation
- **Direction:** LIM-2521, section 5.6 of the attribution design, asks for binding origins and strict epoch retries.
- **Conclusion:** Store origin on the epoch alongside cause and authority. Use that record for Spend, so a later
  binding never changes where earlier usage counts. Keep old and rolled-up usage without an origin.
- **Completion prerequisites:** none
- **Outcome:** The server and local agent record origins, and Sessions, Spend and in-session status show them.
  Changed retries return `epoch_conflict` without changing the stored epoch.
- **Implementation and evidence:**
  - [x] Specify origin, retry identity, and the Sessions, Spend and local status displays.
    `litai spec validate specs/align --id-prefix align` passed for all eight documents.
  - [x] Add server and local migrations, carry origins through every share and binding path, and update the wire contract.
    Migration 27 records binding origins. Prior branch live CLI checks and agent package tests passed.
  - [x] Cover retries, privacy, rolled-up spend, and the session and spend displays at 390 pixels.
    `test-v2` passed 1,031 checks, including Chrome at 390 and 1,280 pixels.
  - [x] Run both clean installs and the full test gate with Node 24.22.3.
    `ALIGN_TEST_PORT=4500 npm test` passed 2,019 checks with zero failures. The retained receipt is stale.
- **Merge verification:** Main's migrations 24 through 26 remain unchanged and precede origin migration 27.
  Node 26.3.0: lint, route generation, app and package typechecks, package build and script syntax checks pass.
  Budget domain checks pass 67/0, including retries, captured teams, origin splits and retention. Eight listener-free
  package files pass 352/0. Serial latency passes one case and skips one because bare Node startup exceeds its
  host-load cutoff. The first lint attempt hit a temporary-directory cleanup race; the final sequential run passes.
  Tracked files contain no conflict markers and the whitespace check passes. Fresh listener-dependent checks
  remain for the operator. The index and history remain untouched.

### [ ] CONTEXT-001: Show the context Align adds to each session

- **Owner:** specs/align/local-agent.md and the local agent package
- **Direction:** Record exact returned character totals, addition counts and last times per session, and show them in status and sessions.
- **Conclusion:** Compare counted hooks with the current uncounted handlers using identical copied local homes.
  Counter storage stays outside shared hook state. Expire logs after 30 days without an addition, only in sync.
  Per the operator's review correction, list and sort names once outside the time budget, examine at most 500 paths
  and remove at most 100 files per pass, and resume after the saved last examined name. There is no persistent
  scanner process. Unshare and sign-out retain counter files; there is no separate local session deletion path.
- **Completion prerequisites:** none
- **Implementation and evidence:**
  - [x] Complete the six review repairs: bounded resumable retention, denial parity, safe counter opens, dead fixture
    removal, unsupported-runtime storage silence, and bounded command reads with visible lower bounds. Add 20
    regression cases. Whole-directory listing is outside the 10 millisecond lstat/unlink loop budget.
  - [x] Twenty-six paired cases cover all six counted handlers across both harnesses, four start sources, goal holds,
    stop latches, sibling collisions and a missing session reference. Outputs and shared file bytes match, excluding
    only `context-cost/`. The real hook's deadline and failure paths also preserve denials with broken counters.
    Test-only timing observes the production timer's installation and exit without changing its duration; the
    internal 300 millisecond limit stays separate from whole-process startup, which the serial suite measures.
  - [x] Keep the worker-based concurrency schedule. Two batches of 16 processes preserve all 36 model additions,
    delivered goal changes, stop and hold bookkeeping. Exact emitted lengths match raw counter records.
    Five real-hook storage cases cover read-only storage, a file occupying its directory, symlinks, FIFOs with and
    without a reader, and a directory occupying the counter path. All seven remaining fixtures have references.
  - [x] Eight retention checks preserve the injected-clock expiry and loop-budget cases, recent additions, absent or
    inaccessible storage, signed-out sync, a held sync lock and ordinary command reads. Fresh processes using the
    real elapsed clock remove all 50 late expired files among both 6,000 and 20,000 live logs. Separate checks prove
    one names-only listing, at most 500 lstat calls, saved-name deletion, wrapping and symlink preservation.
  - [x] Counter reads consume at most the last 1 MiB, handle short reads and torn records, and mark both JSON totals
    as lower bounds when capped. Text says `at least`, including when the capped tail has no complete addition.
    Status resolves each distinct folder once. Unsupported-runtime notices and denials change no storage and do
    not create an absent home. The specification, README and changelog describe the same behavior.
  - [x] Node 26.3.0: package `npm run build` and `npm run typecheck` pass. All 11 listener-free files pass with
    concurrency 4 (393 passed, 0 failed). App `npm run lint` passes. Copy lint and whitespace checks pass.
  - [ ] Whole-process serial latency remains open, with the tests and thresholds unchanged. An early run passed
    2/2 (hook p95 128.0/122.9 ms). The final rerun passed 1/2: 184.5 ms against 178.4 allowed, then 200.1 against
    212.4 ms. Its isolated retry passed 0/2: 430.4 against 251.3 ms and 252.0 against 209.9 ms. Retry bare-Node p95
    values were 161.3/119.9 ms. These results do not isolate counting overhead from host load.
  - [ ] Run listener-dependent server, browser and live-agent suites in a listener-capable environment.
- **Outcome:** All six review findings are addressed, with 393 listener-free checks passing. The serial latency
  gate remains open, so this broader item stays unchecked. No staging, commit, history mutation or outbound action
  was made. All edits stay in the authorized package, specification, changelog and active-work file.
- **Next action:** Recheck whole-process latency on a quiet host and run the listener-dependent suites in their
  authorized environment. Keep the serial thresholds unchanged.
- **Verification boundary:** No ports were opened. The unsupported-version branch was exercised by a test preload
  on Node 26.3.0, rather than a separate older runtime. The `litai` CLI is absent, so its peer survey and formal
  specification verification remain unknown.

### [ ] SPEND-004: Current budgets and crossing information

- **Owner:** specs/align/budgets.md, local-agent.md, interface.md, directives.md and retained implementation
- **Direction:** Refresh changed budgets on the next sync, refresh local figures after terminal reads, warn people
  during supported long turns, and show crossings on Spend and Home. Review fixes address clock differences,
  rejected figures and terminal cache failures or races.
- **Conclusion:** Private change stamps use the existing directive response. Unchanged cached passes add no budget
  reads. The existing reuse window, read and time caps, local-only hooks, separate message/context markers and
  Needs counts are preserved.
- **Merge review repair:** Integrate the reviewed budget base and this branch's delivery and browser information.
  Preserve filing-source migration 25; add crossings and indexed change stamps in migration 26. Keep hook reads
  local, guard mid-turn spending periods, preserve temporary refusals and both latency cases. Leave the index and
  history untouched. Required evidence is lint, typecheck, budget domain and agent tests, plus review of the
  listener-dependent tests for the merged code. Fresh listener-dependent execution remains for the operator.
- **Completion prerequisites:** none
- **Crossing lock review:** Compute burn without a write lock; only a missing current-month crossing may open a
  transaction, which rechecks live access and current figures. Busy starts must return the read without recording.
  Verify with lint, app typecheck and port-free budget tests, including contention, retry and concurrent uniqueness.
  Node 26.3.0: lint and app typecheck pass; budget domain tests pass 64/0. Before the fix, the two contention
  regressions fail with database locked (62/2). Fresh budget, grant and spend checks, live access recheck,
  concurrent uniqueness and change stamps pass. The merged contributor assertions now await their reads.
- **Outcome:** Changed budgets reach session snapshots on sync. Claude Code can show a user-only tool warning;
  Codex retains next-prompt delivery. Spend states current crossings and Home retains first observations for
  leads and owners outside Needs. Sync saves the clock offset in each snapshot for hooks to read with the shared tolerance; rejected
  figures preserve snapshots and pending crossings for retry. Terminal reads print figures before a best-effort
  update restricted to the selected team, using the sync lock without waiting and at most one current-folder
  attribution read. No daemon, polling, usage metering change, timeout increase or change to begin().
- **Implementation and evidence:**
  The following checked entries are prior branch evidence. Current merged verification is recorded separately below.
  - [x] Budget pass tests use an injected clock with unchanged production defaults and every existing assertion
    retained. A separate test verifies exactly two reads before the time cutoff and continuation next pass.
    Node 26.3.0: twenty consecutive budget-file runs pass (23 tests each); 315 listener-free agent units, lint,
    app and agent typechecks, syntax and the agent build pass. The unchanged serial hook latency check initially
    misses its 150 ms limit at p95 152.2 ms; one isolated retry passes. The initial miss remains recorded.
  - [x] Specifications amended before implementation; the agent README and changelog describe the resulting behavior.
  - [x] The budget domain suite covers change stamps, grants, expiry, removal, Home privacy, retained observations,
    unchanged Needs data and migration preservation. Listener-free agent tests cover cached passes, mixed releases,
    bounded sync, removal outside the rotating batch, persistent crossings and user-only hook delivery.
  - [x] The pre-review server, browser and live-agent suites passed in a listener-capable environment, as reported
    by the operator. They cover HTTP stamps and privacy, browser crossings, reloads and counts, and real CLI/tool
    delivery. This is prior evidence for the existing feature, not a run of the clock and terminal review fixes.
  - [x] New listener-free regressions cover server clocks ahead by seconds or saved minutes, strict local times,
    far-future rejection, preservation across the rotating batch, and retry after a rejected figure. Real CLI
    subprocesses with mocked transport cover unwritable caches, a held sync lock, printed figures before local
    refresh and the single current-folder attribution read. Database and credential failures remain best effort.
  - [x] Node 26.3.0: lint, app and agent typechecks, syntax, agent build, all no-server suites and listener-free agent
    units pass. The separate network-blocked serial hook latency test passes under its unchanged p95 limit.
  - [x] Prior merged budget branch check, before the context-counter repairs, on Node 26.3.0: budget domain 55/0,
    listener-free agent checks 393/0, focused budget checks 48/0,
    agent build and app typecheck pass. Lint passes after a temporary test-directory cleanup race on its first run.
    Static checks confirm both storage literals are 26, requirements and named scenarios precede Sources, and no
    conflict markers remain. Current context-counter results and the index check are recorded under CONTEXT-001.
  - [ ] Earlier whole-hook latency observations used a fixed 150 ms p95 limit. The first full-agent run
    passes at 79.3/76.2 ms (after delivery/below 80 percent). A later serial run is 105.2/177.3 ms; its single retry is
    184.6/169.2 ms. An interleaved comparison is 126.5/195.7 ms for the untouched base and 127.9/247.4 ms for the merge.
    Both builds fail the below-threshold comparison, so these observations cannot isolate a code regression.
    Current serial results with bare Node measured in the same run are recorded under CONTEXT-001; the gate remains open.
  - [ ] Prior full agent execution includes 279 listener failures, all listen EPERM on 127.0.0.1; 391 concurrent checks and
    its two initial serial checks pass. The server, browser and live-agent suites were not launched. Both touched
    server scripts pass syntax checks and were reviewed for schema literals, counts, exact copy and merged behavior.
  - [ ] Fresh server, browser and live-agent verification of the review fixes requires a listener-capable environment.
- **Next action:** Review the uncommitted fixes, investigate the whole-hook latency on a quiet host, then run the
  listener-based suites for this exact state where ports are available. Those fresh results remain UNKNOWN here. The `litai` guidance command fails with exit 127 because
  the CLI is not installed; its workflow survey and formal specification verification remain UNKNOWN. The parent
  stays unchecked until the remaining evidence is recorded. No outbound action is authorized.

### [ ] SPEND-003: Team budgets and budget requests

- **Owner:** specs/align/budgets.md and the retained implementation
- **Direction:** Let a team set a monthly budget in list-price estimates, see how fast it is used, and record a
  request for more with the decision of an accountable person.
- **Conclusion:** Budgets are per team and per UTC month. Nothing is stopped or held when a budget is reached.
  A request filed from a terminal always waits for a person; only a browser request can be recorded under the
  team's allowance, up to its monthly ceiling. The requester never decides their own request. Spend in no goal
  counts against the person's one home team, recorded when a session's spending period begins; usage from before
  this change is not attributed to a team. Budgets, burn, forecasts, history and spend in no goal are visible only to team members and workspace owners. The CSV names the same goal-bound team rows as the on-screen report. Read-only MCP exposure of budgets and budget requests is not built.
- **Review repair:** Address the numbered standalone-branch findings in order: clock and sync defects, owner decisions, then specification and document corrections. Preserve all existing assertions and limits. Leave edits uncommitted.
- **Next action:** Run the server, browser and live-agent acceptance suites in a listener-capable environment and resolve the hook latency gate before closing this item.
- **Prior branch review evidence:** Budget domain, all no-server suites, listener-free agent unit tests, typecheck and syntax checks pass. The unchanged whole-hook latency gate fails on this host, including the below-threshold case. Server, browser and live-agent execution needs a listener-capable environment.
- **Completion prerequisites:** none
- **Outcome:** Specified in budgets.md, with the interface, local-agent and workspace parts amended to match. The
  no-server suites and listener-free agent unit tests cover the fixes. Server and browser execution requires a listener-capable environment.
- **Implementation and evidence:**
  - [x] Schema version 24 for budgets, history, requests, decisions and home teams, plus version 25 to record the terminal filing device without rewriting existing records.
  - [x] Budget, burn, forecast, request, decision, second-look, withdrawal and home-team routes, with audit rows.
  - [x] Spend, Requests, Sessions and Home screens; budget requests are rows in Home's single Needs list.
  - [x] `align budget` and `align budget request`; 80 and 100 percent notes delivered by the existing hooks from
    local files, once per session, month and threshold.
  - [x] The budget domain suite covers authorization, decision audit, paging, rate limits, attribution and retention.
  - [x] Listener-free agent tests cover clock offsets, pending crossings, deterministic pass limits, terminal cache refresh, temporary refusals, cleanup, sync order and terminal wording.
  - [ ] The serial hook latency gate, using bare Node measured in the same run, passes for delivered thresholds and budgets below 80 percent.
  - [ ] Server, browser and live-agent suites execute successfully in a listener-capable environment. Coverage includes routes, filing sources, small-team privacy, independent month controls and request decisions.

### [x] SPEND-002: Export monthly team spend

- **Owner:** specs/align/workspaces.md and the retained spend implementation
- **Direction:** Download one UTC calendar month as a team CSV for charging estimated cost back to teams.
- **Conclusion:** Preserve exactly the on-screen team report's rows and numeric totals for the same reader and
  UTC month. Keep all no-goal usage in its existing unallocated row. Named home-team no-goal subtotals belong
  only in authorized budget reads. Keep estimates distinct from a bill and neutralize spreadsheet formulas.
- **Parity review:** The goal-bound team rows already share the table's visibility check. Removed the CSV's
  additional home-team no-goal subtotals and empty no-team row. The new role matrix covers hidden goals,
  unpriced counts, empty months and retained usage without changing the table or budget access.
- **Parity evidence:** The new test fails against the original export and passes after the
  repair (budget tests 50 passed, 0 failed). It checks six readers before and after retention. `npm run lint` and
  `npx tsc --noEmit -p .` pass; both edited test scripts pass syntax checks, and the diff passes whitespace checks.
  The full gate, including the HTTP and browser suite, then passed on this branch (2,168 passed, 0 failed). Parity compares table data with the same UTC window; the page currently requests all-time data
  and rounds currency for display, while the CSV retains six decimal places. Shared aggregates still permit
  deductions when only one hidden contributor remains.
- **Completion prerequisites:** none
- **Outcome:** The export route and the Spend download control ship with SPEND-003 with coverage in the export domain, HTTP and browser suites.
- **Implementation and evidence:**
  - [x] Specify the route, CSV fields, privacy and phone controls before implementation.
  - [x] Implement the export route, shared month validation, exact table row and amount parity with all no-goal usage unallocated, plus the Spend export form.
  - [x] HTTP authorization, the browser download and the 390 pixel controls are covered in test-v2. The budget domain suite covers CSV totals and privacy across retention.



### [x] TX-001: Recover from transaction and preview setup failures

- **Owner:** components/legacy-project-wrapper/implementation/lib/v2/db.ts
- **Direction:** Clean up every setup failure after a successful transaction start.
- **Conclusion:** Protect touch and session setup with the existing cleanup paths.
  Preview setup errors still throw; callback errors still return `ok: false`.
- **Completion prerequisites:** none
- **Outcome:** Setup cleanup and recovery regressions pass; the full local gate passes on the CI runtime.
- **Implementation and evidence:**
  - [x] Restore transaction depth and preview state, roll back, and close created sessions.
  - [x] Add regressions to test-v2 proving later commits, rollbacks and previews work.
    `node scripts/test-v2.mjs 3700 --tx-setup-only`: 2 passed, 0 failed;
    the same tests against the original database module: 0 passed, 2 failed.
  - [x] Run the regressions and `ALIGN_TEST_PORT=3700 npm test` with no failures.
    Full gate on Node 24.22.3: 1,922 passed, 0 failed. Completed Node 26 gate runs failed only
    the unchanged hook latency check; no test limits or dependency versions changed.

### [x] DEPS-001: Remove the known framework cache disclosure advisory

- **Priority:** P0
- **Owner:** components/legacy-project-wrapper/implementation dependency pins and test readiness
- **Direction:** Update next from 16.4.2 to exactly 16.4.6 and matching pinned framework packages that exist.
- **Conclusion:** Keep unrelated dependencies and every assertion unchanged; review releases 16.4.3 through 16.4.6.
  Diagnose the subsequent CI startup failure before changing the test. A reproduced readiness response from a
  previous server requires consuming the HTTP response body before a phase can stop its server.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Update the manifest and npm lockfile using Node 24
  - [x] Read releases 16.4.3 through 16.4.6; npm audit falls from 8 to 7 moderate findings, with no next advisory
- **Evidence:**
  - [x] Node 24.22.3: npm ci and npm ci --prefix packages/align-agent pass; ALIGN_TEST_PORT=3800 npm test passes, 1998 tests, 0 failures (including hook latency)
  - [x] Compare startup code and repeat fresh starts: 30 on 16.4.2 and 60 on 16.4.6;
    every first HTTP 200 follows storage creation. Reproduce the missing directory in the local-phase sequence.
  - [x] Consume readiness responses and repeat the failing phase sequence without changing storage assertions.
    Nineteen complete sequences pass 56 checks each with no stale response; diagnostic response headers had
    identified the previous local server in 4 of 10 sequences before the fix.
  - [x] Run the complete gate with Node 24 and ALIGN_TEST_PORT=3900 after both clean dependency installs.
    Node 24.22.3: 2,000 passed, 0 failed, including v2 1,016/0, OAuth 187/0 and live agent 65/0.
- **Outcome:** next and its matching framework packages are pinned to 16.4.6. Test readiness consumes the complete
  auth response before a phase can stop its server; dependency pins, product startup, assertions and limits are unchanged.

<a id="adopt-002"></a>
### [ ] ADOPT-002 — Native Literate AI rewrite

- **Completion prerequisites:** none
- **Owner:** project architecture / Components / Flavors / skills / assets
- **Direction:** Execute
  [ADR 0002](../decisions/0002-native-literate-ai-rewrite.md) through the
  [native rewrite program](native-rewrite-program.md), preserving retained source
  authority until each boundary independently qualifies.
- **Next action:** Produce the evidence-linked boundary inventory for
  `components/legacy-project-wrapper/implementation`.
- **Evidence:** Phase 1.2 lift-and-shift identity `sha256:316a4e6b641a46788febb1c21b004ad3c00b6d812c10006deb1d05a48207aa49`.

### [x] PRESEED-001 — Retire the hosted closing date

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (hosted config)
- **Direction:** Hosted Align must not require ALIGN_DELETE_BY or shut itself down; it was a demo-era restriction.
- **Conclusion:** Remove the closing-date check, the 410 close and their tests; data lifetime is governed by PRESEED-004's retention schedule.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Remove ALIGN_DELETE_BY from lib/config.ts, startup, proxy, Dockerfile, fly.toml and docs
  - [x] Update the hosted startup requirement in specs/align
- **Evidence:**
  - [x] test-v2 passes with no closing-date checks
  - [x] litai spec validate passes

### [x] PRESEED-002 — Hosted workspace creation gate and request access

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (workspaces)
- **Direction:** Gate hosted workspace creation behind single-use creation codes and a request-access form answered by hand; local mode stays open. Folds in the request-access and follow-up/LOI calls to action from GitHub issue #30.
- **Conclusion:** Codes are issued by an operator script (the v2 replacement for ws-admin); a global workspace cap and a creation kill switch are environment settings.
- **Depends on:** PRESEED-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Creation codes: hashed, single-use, expiring; required to create a hosted workspace
  - [x] Request-access form under /app with a separate follow-up/LOI interest choice; operator script lists, approves and issues codes
  - [x] ALIGN_CREATION (codes|open|closed) and ALIGN_MAX_WORKSPACES
- **Evidence:**
  - [x] test-v2 checks: creation refused without a code, code single-use, cap and kill switch, request stored
  - [x] Spec requirements updated and validated

### [x] PRESEED-003 — Abuse controls for hosted sign-up

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (auth)
- **Direction:** Add cheap abuse controls before inviting outsiders: bot check, durable rate limits, disposable-domain block, per-account caps.
- **Conclusion:** Turnstile through Better Auth's captcha plugin when keys are set, including the email-code send route; database-backed rate limits; disposable-domain block at workspace creation and access requests; environment-tunable caps.
- **Depends on:** PRESEED-002
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Captcha plugin with Turnstile on email-code send, sign-in, access requests and workspace creation
  - [x] Database-backed rate limits with per-IP and per-email rules for code sends
  - [x] Disposable-domain list and block
  - [x] Caps: owned workspaces per account, members per workspace, sessions per device per day
- **Evidence:**
  - [x] test-v2 checks with a local captcha verify stub, rate limits, block and caps
  - [x] Spec requirements updated and validated

### [x] PRESEED-004 — Account deletion and the retention schedule

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (lifecycle)
- **Direction:** People can delete their account, and data has a published lifetime.
- **Conclusion:** Session rows 13 months then rolled up without the person; audit log 1 year; removed members shown as Former member after 30 days; deleted workspaces restorable for 30 days then purged; Fly snapshots 7 days.
- **Depends on:** PRESEED-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Account deletion with fresh sign-in and last-owner guard
  - [x] Workspace soft delete, restore and purge
  - [x] Daily retention job: session roll-up, audit trim, former-member pseudonymisation, purge
  - [x] Published retention schedule (docs and spec); fly.toml snapshot retention
- **Evidence:**
  - [x] test-v2 checks with a controllable clock for every retention rule
  - [x] Spec requirements updated and validated

### [x] PRESEED-005 — Passkeys, session cap and sign-out everywhere

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (auth)
- **Direction:** Offer passkeys, cap sessions at 30 days absolute, add sign-out everywhere, and require a fresh sign-in for every sensitive action.
- **Conclusion:** Use @better-auth/passkey pinned to the better-auth version; keep 7-day rolling sessions.
- **Depends on:** PRESEED-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Passkey add, list, delete and sign-in with autofill
  - [x] 30-day absolute session cap
  - [x] Sign out everywhere, optionally unpairing devices and disconnecting apps
  - [x] Fresh sign-in on device approval, MCP consent, role changes, removal, transfer and deletion
- **Evidence:**
  - [x] test-v2 checks including a virtual authenticator passkey sign-in
  - [x] Spec requirements updated and validated

### [x] PRESEED-006 — Evidence on change requests

- **Priority:** P1
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (change requests)
- **Direction:** Evidence is advisory: typed links labelled by who reported them, an Align-attached goal snapshot, and an audited approval without evidence.
- **Conclusion:** Evidence is frozen per revision; agent-reported evidence is never shown as verified.
- **Depends on:** PRESEED-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Typed evidence links per revision (pr, ci_run, incident, dashboard, doc, other), https only
  - [x] Server-computed goal snapshot per revision
  - [x] Approved without evidence recorded in the decision and audit log
  - [x] Requests tab and MCP show evidence and its source
- **Evidence:**
  - [x] test-v2 checks for links, freezing, snapshot and the audited approval
  - [x] Spec requirements updated and validated

### [x] PRESEED-007 — Funnel events and operator report

- **Priority:** P1
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (metrics)
- **Direction:** Measure activation and retention without content, following the funnel convention in GitHub issue #30.
- **Conclusion:** A content-free events table and an operator report: funnel counts, time to first value, weekly active workspaces, week-1 and week-4 retention, share of sessions and spend bound to goals.
- **Depends on:** PRESEED-002, PRESEED-004, PRESEED-005, PRESEED-006
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Events table and recording points from access request to first MCP read
  - [x] Operator-recorded LOI sent and signed events; nothing self-asserted counts as signed
  - [x] Operator report script
- **Evidence:**
  - [x] test-v2 checks that each event is recorded once and holds no content
  - [x] Spec requirements updated and validated

### [x] PRESEED-008 — Security pack and public trust pages

- **Priority:** P1
- **Release target:** 2.0.0
- **Owner:** documentation / components/legacy-project-wrapper/implementation (public pages)
- **Direction:** Publish what buyers and directories ask for: privacy policy, DPA, subprocessors, retention, security overview and questionnaire answers.
- **Conclusion:** Drafts marked for counsel review, accurate to the code; public /privacy and /trust pages so the hosted allowlist serves them.
- **Depends on:** PRESEED-004, PRESEED-007
- **Completion prerequisites:** none
- **Implementation:**
  - [x] docs/trust: privacy policy, DPA note, subprocessors, retention, security overview, questionnaire answers
  - [x] Public /privacy and /trust pages and allowlist entries
- **Evidence:**
  - [x] test-v2 checks the pages are served hosted
  - [x] Every claim cross-checked against the code

### [x] PORT-001 — Port foundation: schema, stubs and test slots

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (v2 schema)
- **Direction:** Port the LIM-2437 and LIM-2445 / #30 features merged on main (PRs #32, #33, #35, #36) from the retired v1 app onto v2 without losing behaviour; owner decisions D1-D6 of 2026-10-30.
- **Conclusion:** One additive migration (limits_json, asks, ask mentions, value reports, event indexes), stub modules and empty UI and test slots so the ports build in parallel.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Migration 11, SCHEMA_VERSION 11, EVENT_PROPS and PERSON_COLUMNS additions
  - [x] Stub modules and UI slots; test marker blocks
- **Evidence:**
  - [x] Full npm test passes on the foundation commit

### [x] PORT-002 — Port limits as goal content and suggestions from notes

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (goals)
- **Direction:** Port the LIM-2437 and LIM-2445 / #30 features merged on main (PRs #32, #33, #35, #36) from the retired v1 app onto v2 without losing behaviour; owner decisions D1-D6 of 2026-10-30.
- **Conclusion:** Limits (must / must not / out of scope, at most 5) are part of each goal version, confirmed by the approval set, delivered with goal versions; pasted notes return suggestions and store nothing.
- **Depends on:** PORT-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Goal content, hash, change requests and directive snapshot carry limits
  - [x] Suggest route, Goals tab and goal page UI
- **Evidence:**
  - [x] test-v2 port:limits checks
  - [x] Spec requirements updated and validated

### [x] PORT-003 — Port asks and goal activity

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (asks, activity)
- **Direction:** Port the LIM-2437 and LIM-2445 / #30 features merged on main (PRs #32, #33, #35, #36) from the retired v1 app onto v2 without losing behaviour; owner decisions D1-D6 of 2026-10-30.
- **Conclusion:** Asks between teams with accept, decline, done, reopen, withdraw and mention; goal activity from bindings, usage and work signals, never prompts; retention for closed asks and value reports.
- **Depends on:** PORT-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Asks routes, rules and Asks tab
  - [x] Goal activity data and card
  - [x] Retention rules
- **Evidence:**
  - [x] test-v2 port:asks, port:activity and port:retention checks
  - [x] Spec requirements updated and validated

### [x] PORT-004 — Port MCP tools, paste lines and the decision value card

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (MCP, app surface)
- **Direction:** Port the LIM-2437 and LIM-2445 / #30 features merged on main (PRs #32, #33, #35, #36) from the retired v1 app onto v2 without losing behaviour; owner decisions D1-D6 of 2026-10-30.
- **Conclusion:** align_get_asks, align_get_goal_activity, align_get_limits and align_get_brief under the founder's 2026-10-29 read scoping in v2 terms; quoted paste lines; strict Host; the value card with per-decision value reports and notes; funnel reconciliation.
- **Depends on:** PORT-002, PORT-003
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Four MCP tools with scoping and instructions
  - [x] Paste lines and strict Host
  - [x] Value card, value reports, follow-up link, events and report section
- **Evidence:**
  - [x] test-oauth port:mcp and test-v2 port:value checks; paste-line tests
  - [x] Spec requirements updated and validated

### [x] PORT-005 — Port agent context: limits, accepted asks, drift notice, past sessions

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation/packages/align-agent
- **Direction:** Port the LIM-2437 and LIM-2445 / #30 features merged on main (PRs #32, #33, #35, #36) from the retired v1 app onto v2 without losing behaviour; owner decisions D1-D6 of 2026-10-30.
- **Conclusion:** The hook envelope carries the bound goal's limits and accepted asks as quoted, attributed data; a local-only drift notice shown to the user; align asks; align share --dir --past replaces the import script.
- **Depends on:** PORT-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Limits and accepted asks in the envelope and deltas
  - [x] Local drift notice with an off switch
  - [x] align asks and share --dir --past
- **Evidence:**
  - [x] align-agent tests for each behaviour
  - [x] Spec requirements updated and validated

### [x] REQ-001 — Requests and goal holds: server, app and spec

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (directives)
- **Direction:** Owner decision 2026-10-30: between informing and instructing agents, add typed requests (replan, checkpoint, switch goal) from a goal's approvers and workspace owners, plus an enforced goal hold; safe requests run on their own, anything that changes direction asks the developer first.
- **Conclusion:** New request, hold and release directives with per-session receipts (accepted, declined, auto-accepted), routes and UI on the goal page, audit, retention and MCP read-out; answers the instruct-or-inform open question.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Migration 12: directive kinds, requests, request targets, goal holds
  - [x] Routes, authorization, audit, events and retention
  - [x] Goal page card and hold banners; MCP directives output
- **Evidence:**
  - [x] test-v2 and test-oauth checks for every route, rule and receipt
  - [x] Spec requirements updated and validated

### [x] REQ-002 — Requests and goal holds: local agent

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation/packages/align-agent
- **Direction:** Owner decision 2026-10-30: between informing and instructing agents, add typed requests (replan, checkpoint, switch goal) from a goal's approvers and workspace owners, plus an enforced goal hold; safe requests run on their own, anything that changes direction asks the developer first.
- **Conclusion:** The agent tells the developer about every request, does checkpoints and replan drafts on its own, waits for the developer on switch goal, records accept or decline, and enforces goal holds like the stop latch.
- **Depends on:** REQ-001
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Request intake, notices and Align-written context
  - [x] ::align accept/decline and align requests
  - [x] Goal hold latch that fails closed
- **Evidence:**
  - [x] align-agent tests for each behaviour; live agent-to-server checks
  - [x] Spec requirements updated and validated

### [x] LAUNCH-001 — Launch releases an approved change to agents (#39 D1)

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (change requests)
- **Direction:** Founder ruling LIM-2454 33ad545d and owner answers 2026-10-31: approving records the decision; agents get the new version only at launch; anyone in the goal's approval set or a workspace owner may launch; one-step Approve and launch when the same person may do both; an unlaunched change is superseded if the goal gets a newer version or closes first.
- **Conclusion:** Split the approve transaction: approve holds the version unlaunched; launch (or not yet, replaceable) publishes through writeGoalVersion with goal_version directives in one transaction; MCP, feed and directives show the launched version only.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Approve without publishing; launch and not-yet routes; approve-and-launch
  - [x] Supersede unlaunched changes on a newer version or a closed goal
  - [x] Record wording, MCP outputs, value-card spans from the launch
- **Evidence:**
  - [x] The #39 D1 acceptance test (approve without launching, then launch; not yet; rebase) in test-v2, test-oauth and test-agent-live
  - [x] Spec requirements updated and validated

### [x] LAUNCH-002 — Accept if conditions on a counter (#39 D2)

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (change requests)
- **Direction:** Founder ruling LIM-2454 35376283 and owner answer 2026-10-31: a counter may carry a condition; only the requester acknowledges it, as a separate step from accepting the counter; it never gates approval or launch; no verified state.
- **Conclusion:** A condition field on counter revisions, an acknowledge action for the requester only, shown as Not confirmed yet until acknowledged, exposed through MCP as untrusted text.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Condition on counter revisions; acknowledge route
  - [x] Record UI and MCP outputs
- **Evidence:**
  - [x] The #39 D2 acceptance test in test-v2 and test-oauth
  - [x] Spec requirements updated and validated

### [x] PORT2-001 — Port main's Home attention queue, phone layout and README (#41, #42, #40, #22)

- **Priority:** P1
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (app surface) / README
- **Direction:** main's new v1 work, merged at 5b6d19f with v1 files resolved away, must not be lost on v2.
- **Conclusion:** A v2 Home that shows what needs you and others, active goals and which apps last read the plan, with one evidence class on every agent-status item (#39 E2); /app fits a 390px phone; the root README describes v2 in #22's structure.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Home attention queue on v2 data with evidence classes
  - [x] 390px layout checks
  - [x] Root README for v2
- **Evidence:**
  - [x] test-v2 checks for the queue, evidence classes and phone width
  - [x] Spec requirements updated and validated

### [x] PORT3-001 — Port main's #29: targets, allocation, steering, reallocation

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (allocation, agent)
- **Direction:** main merged #29 (7099ee1) on its old v2 layout; merged at db2be8c keeping the v2 tree, so its behaviour must be rebuilt on v2 without loss.
- **Conclusion:** Rebuild per-goal targets, the allocation view, steering and reallocations on v2's approval sets, directive path, launch and holds; agent-side allocation and steering in align-agent.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Server: targets, allocation, steering, reallocations with migration
  - [x] Agent: allocation and steering in hooks, sync and CLI
  - [x] UI: allocation on Spend, reallocations
- **Evidence:**
  - [x] test-v2 and align-agent tests for each behaviour
  - [x] Spec requirements updated and validated

### [x] PORT3-002 — Port Shruti's Lanes B and C: first run, understand then decide (#43, #47, #49)

- **Priority:** P0
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (app surface)
- **Direction:** main merged #43, #47 and #49 (v1 UI); v2 must keep their behaviour on its change-request page and Home.
- **Conclusion:** Change-request review: compare, what would change, one decision from the server's can flags, confirm before sending, freshness check; decline while a counter waits; a first-run card on Home until an app is seen.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Change-request review and decide flow
  - [x] Decline while a counter waits
  - [x] First-run card on Home
- **Evidence:**
  - [x] test-v2 checks including 390px and focus
  - [x] Spec requirements updated and validated

### [x] PORT3-003 — Port #44 cycle-2 layout fixes and audit the LIM-2455 checklist (#39)

- **Priority:** P1
- **Release target:** 2.0.0
- **Owner:** components/legacy-project-wrapper/implementation (app surface) / design/acceptance
- **Direction:** Shruti's draft #44 fixes phone chrome, Goals map stacking, tap targets and app copy on v1; her draft #39 is the founder's v2 acceptance checklist.
- **Conclusion:** Apply #44's intent where v2 has an equivalent; audit every #39 item to pass, fixed or open with a reason in design/acceptance/LIM-2455.v2-audit.md.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] #44 fixes on v2
  - [x] LIM-2455 audit with fixes
- **Evidence:**
  - [x] test-v2 checks for each fix
  - [x] Audit table committed
  - [x] Spec requirements updated and validated

### [ ] DEPLOY-001 — Merge #37 and deploy Align v2 hosted

- **Priority:** P0
- **Owner:** project core / hosting
- **Direction:** Founder ruling on #37 (2026-10-30): hold off main until after the Mon/Thu tester round on v1; then v2 replaces v1 on the hosted server. Target merge 2026-11-06, deploy the week of 2026-11-09.
- **Conclusion:** Merge #37 once the tester round and LIM-2454 review are done, tag v2.0.0 through litai release, and deploy only after the legal pages, secrets, image test and a backup and rollback rehearsal pass; v1 workspaces do not carry over.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [ ] Tester round on v1 done (Mon/Thu) and LIM-2454 questions answered
  - [ ] lib/trust/entity.ts and the [CONFIRM] answers filled in; counsel reviewed the privacy policy and DPA
  - [ ] Fly secrets set: ALIGN_SECRET, BETTER_AUTH_SECRET, ALIGN_EMAIL_API_KEY, Turnstile keys
  - [ ] main merged in again, fresh retained receipt, #37 merged
  - [ ] v2.0.0 planned, prepared, checked and published with litai release
- **Evidence:**
  - [ ] scripts/test-image.sh passes on a machine with Docker
  - [ ] Backup and rollback rehearsed on the hosted volume
  - [ ] Hosted smoke test after deploy, and fly ssh console shows the secrets set

### [ ] SPEND-001 — AI spend tracking across sessions that need alignment

- **Priority:** P0
- **Owner:** components/legacy-project-wrapper/implementation (metering, spend, allocation; align-agent)
- **Direction:** Owner question on #37 (2026-11-03): does Align track AI spend properly? The alignment E2E cycles (acycle1-3) tested how sessions coordinate, but not that every request's tokens and list-price estimate land once, under the right goal, as sessions move between goals.
- **Conclusion:** Show with real Claude Code sessions (and Codex through its rollouts) that each request is metered once and priced from the price table, uploaded only while shared and under the goal of its epoch through share, bind, alignment approve/revoke, switch_goal, hold, stop, goal close, re-share and sign-out; that the Spend tab (by goal, team, session), the allocation view, align allocation, MCP and the steering line agree with the local ledger; that private or unshared usage never leaves the machine; fix every difference with a regression test.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [ ] Spend tester added to the alignment E2E loop (two people, several sessions, moves between goals)
  - [ ] A reconciliation script: local ledger per session and epoch against the server's spend and allocation totals
  - [ ] Fixes for every spend difference found, each with a regression test and spec update
- **Evidence:**
  - [ ] An E2E cycle whose spend report finds no bugs, with the reconciliation totals matching to the micro-USD
  - [ ] test-v2 and align-agent tests for each fix; litai spec validate ok
  - [ ] Retained test receipt recorded on the commit that closes it

### [x] VERIFY-001 — Repair the retained-test blockers for PR 60

- **Priority:** P1
- **Owner:** components/legacy-project-wrapper/implementation (agent hooks and retained test harness)
- **Direction:** Run PR 60 on this machine, investigate failures on main, repair demonstrated defects and refresh the branch receipt without merging or deploying.
- **Conclusion:** The initial PR run passed 1787 checks and failed two. Clean main reproduces the dead-proxy fetch reset and folder-rule goal loss through a filesystem alias. Normalize folder identity and avoid stale HTTP connections in the live-test client; preserve all assertions and the latency budget.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Reproduce the two failures on clean main and retain diagnostic logs (main `cff1d34`: live 46/1, focused folder rule 0/1; network cause `ECONNRESET`)
  - [x] Repair canonical folder-rule comparisons with a symlink regression (focused alias and unchanged latency tests 2/0 on macOS arm64 / Node 26.3.0)
  - [x] Use fresh connections in the live-agent test client
- **Evidence:**
  - [x] Focused folder-rule and unchanged latency tests 2/0; repaired live client against unchanged main 62/0, including offline revoke and re-pairing
  - [x] Full retained suite passes: lint/typecheck/syntax, paste-lines 23/0, v2 937/0, OAuth 187/0, live agent 62/0, CLI 592/0; supported receipt committed in `75420dd` and candidate check matches (the collector's 937 count is tracked in VERIFY-002)
  - [x] `litai verify` and spec validation pass; `litai-verify` and `rebased-on-main` both pass at `75420dd` ([verification run](https://github.com/liminalworksinc/align/actions/runs/41958037099)); PR remains draft and nothing is deployed

### [ ] VERIFY-002 — Investigate retained aggregate test-count reporting

- **Priority:** P2
- **Owner:** retained harness reporting (local test-all adapter / upstream Literate AI collector)
- **Direction:** Investigate why the pinned collector records the v2 summary count rather than the complete test-all aggregate.
- **Conclusion:** The full run passed all eight steps: 1804 checks by the per-step totals, while the supported candidate records 937 tests. Keep the generated receipt unchanged. Determine the narrow owner and search upstream before any parent implementation; this count discrepancy does not bypass any failing gate.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [ ] Compare collector summary precedence with the Node 26 aggregate footer
  - [ ] Resolve ownership and record an upstream issue before changing parent authority if applicable
- **Evidence:**
  - [ ] A fixture reports the complete aggregate and still rejects a failure in any stage

### [ ] ALIGN-004: Consolidate local supervision into the Align CLI

- **Priority:** P0
- **Owner:** Align local agent
- **Direction:** Port the standalone local supervision runtime into the primary Align checkout and support it through the existing CLI.
- **Conclusion:** Ship one built agent with opt-in local supervision. Preserve the supervision ledger and workspace pairing independently so both modes can run on the same machine.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Port the tracked runtime and tests from align-local v0.3.2.
  - [x] Connect the observation commands, installer lifecycle, and local MCP registration to the existing agent build.
  - [x] Document upgrades and how workspace sharing and supervision coexist.
  - [x] Add opt-in local guardrails to the four built-in harness adapters.
  - [x] Deliver acknowledged local steering through the shared Claude Code and Codex hooks.
  - [x] Deliver acknowledged local steering through the Antigravity and OpenCode adapters.
  - [x] Integrate persistent local pause, resume and cancellation.
  - [x] Bring the supervisor's wake transports into the primary CLI.
  - [x] Register custom adapters, including authenticated loopback MCP for HTTP-only callers.
  - [x] Integrate opt-in provider passthrough and OTLP trace ingestion.
  - [x] Make the legacy service fixture portable and retain Antigravity MCP registration and opt-in quiet-session probing in the consolidated CLI (PR #124 follow-up).
- **Evidence:**
  - [x] Verify the follow-up on macOS: typecheck and build passed, as did 68 focused checks and all 206 imported supervision tests (overlapping suites).
  - [ ] Rerun the Linux app gate; the draft PR's previous Linux run failed.
  - [x] Pass the imported local supervision suite and the primary agent suite.
  - [x] Verify one built CLI can use an existing supervision ledger, preserve workspace pairing, and remove only supervision registrations.
  - [x] Rehearse retirement, installation, ingress and exact registration rollback against the pinned standalone build.
  - [x] Verify the app test gate and prepare the change for review.

The port uses the recorded v0.3.2 source revision. The built CLI runs the
observation daemon on a user-owned socket and serves local stdio MCP. Scratch
tests verified workspace denial, ledger preservation, ownership-checked cutover
and exact registration rollback. The new installer preserves hosted MCP and
other hook entries. It registers passive Antigravity and OpenCode adapters,
which recorded completed tool calls over the socket in scratch tests. The
diagnostics reported healthy registrations and detected a missing plugin.
The v2, OAuth, live-agent and agent package suites passed. The diagnostics
change was checked with the focused installer, hook timing and imported
supervision suites.

The foreground daemon and the user service definition accept an explicit
guardrail option. The shared Claude and Codex hooks apply a local denial only
after the workspace permits the tool. Antigravity and OpenCode return the local
denial in their native hook format. Scratch checks covered workspace stop
precedence, passive mode, rule management, a disconnected or slow daemon, and
the private MCP surface. The shared hook rechecks workspace stops and holds if
its deadline expires while waiting for local supervision. A stopped session
keeps the workspace's existing read-only tool permissions.

The shared hooks can receive queued steering with a separate opt-in. An offer
expires without consuming its message if the hook skips it. The ledger records
delivery after the hook acknowledges writing its output.
Scratch fixtures verified native Antigravity output, OpenCode context append,
tool interruption and stop-gate handling. An OpenCode client rejection kept the
offer queued. A local client receipt completed delivery, and the continuation's
next idle event kept a second gate queued.

Local control reuses the per-session ledger and a private file that the hooks
read even when the supervisor is offline. Scratch checks exercised both
workspace and local stops, legacy pause adoption, adapter pause behavior, and
cancellation of queued steering.

Terminal wake requires a separate supervisor opt-in and an exact queued
message ID. Hook delivery and wake share message reservations. Before sending,
wake checks the persisted pause and workspace authorization state. The
workspace and custom harness directories are carried into opted-in user service
definitions.

Managed adapter registration expands the legacy manifests inside each
adapter's config. Stdio goes through the Unix socket. The optional HTTP
bridge serves the same restricted MCP surface over loopback. The custom
hook command uses the manifest mappings and the supervisor's delivery
receipts. Retirement and uninstall preserve unrelated config entries.

Provider passthrough and OTLP share a separately authenticated loopback
listener. Both are opt-in and use the same local ledger. The proxy filters
forwarded metadata and delivers streaming responses. OTLP accepts bounded JSON
or gzip and records duplicate tool and spend identifiers once.

A scratch cutover used the pinned standalone package to create the old
registrations and ledger. Retirement removed only its empty Claude plugin
directories. The primary workspace hooks installed successfully, the new
supervisor read the old ledger and accepted a trace, and uninstall removed
empty configs created by the new installer. Rollback restored the old
registration bytes and preserved the workspace key.

The full application gate passed 2,831 checks on Node 24, including the v2,
OAuth, live-agent and agent package suites. The packed CLI installed offline
in a clean scratch home and exposed both workspace and supervision commands.

### [ ] ALIGN-005: Rehearse Pilot 1 coordination without activating it

- **Follow-on prototype:** [MVP v3 local coordination contract](local-mvp-v3-contract.md). The Wave 2 evidence below is an isolated rehearsal, not authority to activate Pilot 1, install the gate preview, or grant transfer consent.
- **Hosted MCP boundary follow-up:** [MCP and OAuth authority](../../specs/align/mcp.md) governs the existing Host-based origin, signed app audience, discovery, and refusal of browser `Origin`. Verify those boundaries and stop bearer credentials at ingress; do not activate hosted dispatch, Tasks or polling. [LIM-2529](../../specs/align/transfer-authorization.md) remains unchanged and no content transfer is enabled. Local evidence: seven in-memory MCP authority/SDK checks and 33 existing Apps connect-line checks passed; Next route type generation, TypeScript, and targeted lint also passed. No live hosted or full OAuth suite was run. The MCP spec governs existing discovery; neither it nor the local prototype authorizes a hosted Tasks or polling surface.

- **Owner:** Local bridge and workspace control plane.
- **Authority:** [Gate 0 audit](../GATE0_AUDIT.md), frozen at `daafbd78b5d09362fddf0d0186c0cee4a7cf5210` over baseline `d081ede4650d16d199a2c054564a01a0d989a483`. The local `pilot1/integration` branch merges the pinned control-plane, bridge, and three driver lanes. This is not a supervision cutover or a release.
- **Local acceptance, 2026-12-03 (macOS, Node 26.3.0):** From the implementation worktree, `node scripts/test-pilot1-integration.mjs` passed seven groups and `node scripts/test-coordination.mjs` passed five. The rehearsal uses two synthetic people and workspaces, exact Test-IDP OAuth/PKCE app grants, distinct paired devices and workstreams, and distinct in-memory ACP and Codex protocol fixtures. Claude's SDK-shaped driver is covered separately. REST and MCP calls use actual loopback HTTP and isolated SQLite; only the test script pumps the outbox.
  - Forward and reverse handoff separated `queued`, `dispatched`, `delivered`, and positive `acknowledged` receipts. On the forward path, the server committed a metadata-only result; the test discarded the HTTP response at the pump boundary, reopened SQLite, retried the same outbox key after backoff, and checked the accepted tombstone on a second reopen. Duplicate offers/reopen produced one initial synthetic launch. A pre-ACK refusal produced no launch or ACK, reconciled its durable failed outbox entry via a matching `rejected` receipt with the original dispatch sequence, and survived the same discarded-response replay.
  - Review kept the same task ID and created attempt 2 with the exact parent attempt ID. It used fresh scratch and a new fixture session; this is not live same-session continuation. Wrong OAuth grant/workspace, wrong device/workstream, stale attempt, expired and revoked grants, and default-off access failed closed. Content fields and the export endpoint were independently refused.
  - STOP followed `requested → dispatched → interrupt_sent → process_reaped → confirmed` only for the fixed owned child with observed OS exit. The injected Codex fixture reached `unconfirmed` after protocol interrupt, with no reaping or stopped result. No arbitrary process, descendant, or live adapter stop was established.
- **Compatibility:** Agent typecheck/build, 252 focused supervision and coordination checks, server Next type generation and TypeScript check, focused lint, and whitespace checks passed. The three existing size/quiet checks passed. The supervision `tools/list` MCP `result` still contains 9 tools and is 4,399 UTF-8 bytes (cap 4,400); the full JSON-RPC envelope is 4,433 bytes. Routine hooks injected 0 context bytes: 10 Claude/Codex calls returned empty stdout; 6 Antigravity/OpenCode calls returned the 2-byte no-op `{}`. These match the exact baseline.
- **Open gates:** Hosted disable is enforced in code; the hosted runtime and production-shaped hosted suite were not exercised here. Linux and the LitAI gate were not run. Real stock cross-harness execution, live resume / tool-free STOP with OS scope verification, second-host and cross-account operation, historical trace attribution, and cutover/release all remain open. There is no production sender, live provider execution, or above-metadata egress. Any future above-metadata capability is a separate gate under the [transfer-authorization spec](../../specs/align/transfer-authorization.md): release enablement, real author consent, owner ceiling, exact locally redacted payload digest, and single-use authorization with its required transaction/redemption boundary.

#### Phase 2: Standalone relay, hosted-shaped checks, and transfer design

- **Local merge:** `pilot1/v2-integration` from contract `64a653d96d84928e5aa37e57351ea44f53ed53c0`. The integrated code tip before this evidence note is `06cf25685a837e67b8d31f3d5719df1025737a4b`; it includes the hosted allowlist, opt-in metadata relay, bounded driver seams, and local transfer prototype. Nothing was pushed or deployed.
- **macOS / Node 26.3.0:** Server Next type generation, TypeScript, focused lint, and a fresh production build passed. `node scripts/test-pilot1-integration.mjs` passed 7/7 groups, `node scripts/test-coordination.mjs` 5/5, and `node scripts/test-coordination-hosted.mjs` 5/5. The last suite used a local production build, real local browser session, OAuth/PKCE, pairing, and SQLite, but a simulated hosted edge and email service. It checked startup flag and allowlist denial, Mode H Test-IDP refusal, and a restart narrowing authorization to one exact workspace. The standalone relay used a synthetic loopback peer; the existing end-to-end rehearsal still uses its test-only pump.
- **Agent checks and local boundaries:** `npm run typecheck` and `npm test` passed, including the package build: 1,064 passes, zero failures, and three TODOs (856 concurrent, two serial, 206 supervision). The separate `node --test --test-timeout=15000 --test-concurrency=4 test/coordination/*.test.ts` run passed 99/99, including synthetic stdio, relay replay and STOP evidence, and the redaction and in-memory transfer model. Defaults remain nine supervisor tools, 4,399 bytes for the MCP result (4,433 for the full envelope), and zero injected context bytes across 16 normal hooks (10 empty outputs and six `{}`). Hosted export is absent. SQLite schema remains 36, the LIM-2529 spec is unchanged, and no runtime sender or route is wired to the proposed content capabilities. The stock smoke preflight refused without opt-in (exit 2) and with opt-in but no owner-approved isolated profile manifest (exit 1); both refusals preceded provider startup.
- **Live stock smoke (2026-12-03):** With owner-provisioned isolated profiles (stock Claude Code 2.1.336 on a claude.ai login, stock Codex CLI 0.171.0 on a ChatGPT login, each in its own private `HOME`), `ALIGN_PILOT1_LIVE_SMOKE=1 node scripts/test-pilot1-live-smoke.mjs` passed all five steps: fixed-child STOP confirmed by owned exit; the Codex model chose Claude and the Claude model chose Codex, each through a fixed localhost grant with a durable metadata-only result; a script-triggered review resumed the same Claude protocol session as attempt 2 in the same scratch directory; and a live Codex STOP sent the interrupt and ended `unconfirmed` with no stopped result. Before this run, Codex answered `retain_local` to the original docs-typo routing prompt in 4 of 4 probes, so the prompt now states the workstream's second-reviewer policy; `retain_local` still fails the smoke. On macOS the Claude profile needs its own keychain under its `HOME`, or the login cannot be saved. After the prompt change, typecheck and the 305 supervision and coordination checks passed again.
- **Open gates:** No live process-tree STOP scope was established for a stock provider; Codex STOP stays `unconfirmed` by design. Do not fall back to personal profiles for the smoke. Actual hosting, Ubuntu 24/Node 24, and LitAI remain unverified. The [content proposal](../PILOT1_CONTENT_TRANSFER_PROPOSAL.md) remains default off and requires founder ratification and Sean's server review before production implementation. The local fixtures and in-memory model are not evidence of real browser transfer consent, durable transfer transactions, or permission to export. Keep cutover and activation separate.

#### Phase 4: Cross-harness collaboration follow-through

The user directed Align to update the specs, build the local Codex handoff and compiled hook, and build an opt-in relay and consent inbox. The branch work is for local implementation and synthetic verification. It does not change the authority of the existing ratified transfer contract for real content, production merge, deployment, or release. The work does not activate any personal harness or provider profile.

- [x] Update the three governing specs with proposed v3 requirements and keep real-data review gates explicit (`98b0c7af`).
- [x] Verify the separately built deny-only Go hook against the TypeScript oracle (`ed4a8e5c`). Agent typecheck/build, Go build and 11 focused tests passed, including all 38 lexical read-only cases. On macOS arm64, 1,000 cold calls measured 2.967 ms p95 / 3.547 ms p99 (targets: below 35 / 50 ms); warm TypeScript measured 0.011 / 0.030 ms. Ordinary calls still inject nothing. The hook was not installed; this does not show full interception of Antigravity subagents.
- [x] Verify the Codex app-server driver (`b2a19451`). Agent typecheck/build and 6 focused tests passed: mock two-round same-thread handoff, exact approvals, independent diff, deduplicated cumulative usage, and budget interrupt with owned child reap. Stock Codex verified only `initialize` / `initialized` and clean EOF in an isolated profile. Broader tests hit two legacy stdio timeouts on separate runs; the isolated legacy stdio file passed 23/23. No provider turn or generic STOP was verified.
- [x] Verify migration 37, relay and consent on a disposable loopback database using the production build, local test sign-in, OAuth/PKCE and paired devices. Pending requests store metadata only; recipient acceptance or a standing rule cannot substitute for author authorization. The sender's paired device must separately redeem a one-time grant before the exact fixed fixture is queued. Tests cover concurrent redemption, denial, rule revocation before delivery, target epoch changes, and claim/acknowledge/handback. The default MCP catalog remains nine tools; the opt-in scope adds seven. The consent page passed HTTP checks for enabled, disabled and invalid workspace requests.
- **Server verification (macOS arm64 / Node 26.3.0):** Next type generation, TypeScript, focused ESLint and production build passed. The build reported two filesystem tracing warnings in unchanged `lib/config.ts`. MCP authority passed 7/7, relay consent passed six subtests plus the parent, production coordination passed 5/5 groups, Pilot 1 integration passed 7/7 groups, and simulated hosted coordination passed 5/5 groups.
- **Open gates:** The v3 relay accepts only fixed synthetic payloads, is default off and cannot be enabled in hosted mode. No rendered browser inspection, real-data transfer, live connector or Antigravity-to-Codex routing, provider turn, standard MCP Tasks, generic STOP, push, deployment or harness installation. Raw traces remain local; the relay did not alter spend tracking, token budgets or rule alerts. Real transfer, owner ceilings and production release remain subject to the existing review and ratification gates.

#### Phase 3: MVP v3 Wave 2, local fixture only

- **Integrated code:** `mvp/v3-integration` starts at `431ef701`; code `ef92211ace4f497ff1192054162c1ff2220e5a8d` includes the trace/budget, gate preview, fixed Codex-shaped fixture, local MCP/STOP, hosted MCP ingress, and static consent preview branches in that order. No default wiring, new dependency, schema migration on the server, or change to LIM-2529. Server schema remains 36. No new hosted content routes, Tasks or polling, provider activity, real consent, daemon change, installation, push, or deployment.
- **Local rehearsal:** Both the docs typo and config compatibility cases use inert queued receipts, exact round/epoch/revision bindings, a validated reference-only delta for the follow-up review, and a separate simulated operator approval for each round. The second round resumes the same in-process fixture thread with a new turn. The fixed executor independently reads the result, verifies the typed check and reports the one-line replacement; supplied diff/spend claims do not enter the evidence. An independent synthetic meter records 25 and 125 micro-USD for the two turns; replay changes no totals. In the separate `$0.15` case, a trusted synthetic meter sample crosses the threshold while round 2 is active; a cooperative checkpoint cancels the receipt before any edit. Ten retries replay that same cancellation and ledger observations without new notifications. The owner-only, replay-safe `$1` grant raises the hard ceiling to `$1.15`, resolves old-epoch alerts, and does not restart the turn or grant consent. The unchanged soft threshold creates one new-epoch soft alert. The SQLite database and state are fixture-lifetime only; no crash recovery or enforceable provider spend cap is claimed.
- **Server checks (macOS arm64 / Node 26.3.0):** The first round of local harnesses found a healthy authenticated MCP request was rejected by Next's request wrapper because the bearer-stripping adapter expected a native Request. Using only the wrapper's public request fields preserves its body, signal, verified identity and scopes while still removing the bearer before SDK dispatch. A wrapped SDK initialize regression and subsequent isolated runs passed: authority 7/7 (0.961 s test duration), standard server build 20.29 s, `tsc --noEmit` 8.24 s, full ESLint 17.22 s (0 errors, two existing warnings); production loopback 5/5 groups (15.72 s), test-pump rehearsal 7/7 (41.63 s), production-shaped hosted 5/5 (19.12 s). The shape suite used a local build and simulated edge/mail; it proves no actual hosting or deployment.
- **Consent and STOP:** Static preview unit tests passed 9/9 (89.643 ms). The integrated desktop and 320 px browser check did not run: isolated Chrome failed at ProcessSingleton socket creation before navigation. Wave 1's earlier browser pass is separate evidence. Actual exit and containment were confirmed only for the known fixed, owned, no-descendant child; generic macOS protocol interrupts remain `unconfirmed`, even if parent exit is known. Linux cgroup v2 behavior was tested against in-memory port fixtures only; launcher, real delegation, descendant containment, and live STOP remain unverified. The LitAI CLI was not on PATH.
- **Agent and compatibility:** `npm run typecheck` (1.40 s) and `npm run build` (0.50 s) passed. `npm test` passed 1,109 of 1,112 checks with zero failures and three pre-existing TODOs (856/859 concurrent, 2/2 serial, 251/251 supervision; 384.83 s wall). Separate final supervision + coordination passed 355/355 (29.50 s); a concurrent-load run yielded 352/355 with legacy Codex/ACP stdio timing failures, and Wave 1 had intermittent Claude stdio timing failures (isolated 23/23). These are not reliability guarantees. The three focused integration tests independently passed (0.205 s test duration). Default discovery is still 9 tools / 4,399 B for the MCP result (4,433 B envelope); normal hooks inject 0 B. The separate opt-in fixture result is 7 tools / 4,341 B (4,375 B envelope), under the 4,400 B result limit.
- **Gate preview activation remains blocked:** In a separate clean run, 1,000 four-gate calls in-process measured p95 `0.006 ms` / p99 `0.021 ms`. The 1,000 checked end-to-end cold Node invocations of the built preview (no policy resolver, all silent) took 61.38 s wall; p95 `81.010 ms` / p99 `130.345 ms` failed the `35/50 ms` gate. Wave 1 cold results were `152.679/223.010 ms`, also failing; the in-process timings do not cover process startup. The identified read-only corpus is 38 command strings, not a comprehensive shell corpus. Leave the preview disabled; the next activation check requires meeting the cold-start gate without weakening the default-off or silence guarantees.

#### Phase 4 follow-through: Consent inbox and schema rehearsal

- [x] Implement a metadata-only inbox with separate send and receipt decisions, withdrawal through the companion relay API, and independent receipt-rule management. Rendered and integrated interaction checks remain open; the inbox branch alone does not supply the withdrawal endpoint.
- [x] REG-01: Remove the stale migration count from the historical budget test; the budget suite passed 69/69. The populated 36→37 rehearsal and cold restore passed 1/1 with production `migrate()` and disposable fixture data.
- [ ] SPEC-001: Decide whether and how schema 37 rolls out to hosted installations. Ordinary startup applies migration 37 even with the relay disabled; runtime off is not schema off. The local restore rehearsal does not attest to hosted rollout or rollback.
- [x] SPEC-002: Record deferred protocol and production behaviors in the MCP spec and the [v3 release review packet](v3-release-review-packet.md).
- [ ] SPEC-003: Record LitAI evidence only after a real run with reviewed output for the candidate; direct retained-tree checks are not a LitAI receipt.
- **Direct retained-tree checks (macOS arm64 / Node 26.3.0):** Next type generation, TypeScript, scoped ESLint, standard Next production build (two existing filesystem tracing warnings), and loopback relay HTTP checks passed (7/7 counting the parent and six subtests). The HTTP checks use the base relay API and do not verify integrated withdrawal or rendered interactions.

#### Align v3 synthetic preparation: five-lane integration

- **Candidate:** `mvp/v3-prep-integration`, code `00c326a86e44e1e32eb6b951926e49e2c8e4fcbb` on `9ac3a4386cf093d0124f1d8ee4de50862616742a`. Applied without conflicts, in order: native hook fixture hardening (`a7d6531a`), synthetic Codex authority/accounting (`86d662e9`), relay consent/retention (`49177592`), opt-in paired relay bridge (`dfb5ced0`), and consent inbox/schema restore rehearsal (`00c326a8`).
- **Invariants:** Migration 37 SQL is byte-for-byte unchanged from the base (SHA-256 `7176383b2886fe8e0dd2929197cce527f0b04c403bdb45629c77b54596b9463c`). Relay payloads remain exactly `{"fixture":"hello"}` and `{"fixture":"docs_review"}`. Loopback HTTP tests confirmed that the relay is default off and the default MCP catalog remains exactly nine tools. A standalone policy assertion and inspection of the hard-off guard confirmed hosted refusal; no hosted v3 HTTP was exercised. Ordinary startup can still apply schema 37 with the relay off.
- **Server/bridge seam:** Compared server handlers and bridge contract, then ran the loopback server and mocked bridge suites separately. They agree on numeric `opted_in` and session/epoch registration and heartbeat; MCP proposal/poll metadata and consent provenance; conditional `grant_id` on a redeemable author poll; separate paired-device redemption by exact fixture bytes, digest and length; and claim/acknowledge/handback with the bridge always supplying both target session and epoch. Only claim returns a fixture identifier. The bridge requires explicit cross-owner acceptance and takes the exact queued receipt out of band; it does not discover a queue, substitute a standing rule for explicit acceptance, or launch a turn. The integrated HTTP suite exercised pre-delivery withdrawal and no recall after delivery. No common server/bridge/browser end-to-end flow was run.

**Sequential verification on macOS arm64, Node 26.3.0**

| Gate | Result |
| --- | --- |
| Next type generation; TypeScript `--noEmit`; targeted ESLint on all 12 changed application/server source and test files (the agent package has its own typecheck/tests) | Passed |
| `npm run build` | Passed; two existing dynamic-filesystem tracing warnings in server config |
| `node --test scripts/test-mcp-authority.mjs` | 7/7 |
| `node --test scripts/test-v3-relay-consent.mjs` | 10/10 (parent plus nine subtests) |
| `node scripts/test-budgets.mjs` | 69/69 |
| `node --test scripts/test-migration-upgrade.mjs` | 1/1; populated schema 36 → 37, WAL-aware backup, cold restore into fresh scratch, and re-upgrade using production `migrate()` |
| `node scripts/test-admin.mjs` | 88/88 |
| `node scripts/test-coordination.mjs --production` | 5/5 groups |
| `node scripts/test-pilot1-integration.mjs` | 7/7 groups |
| `node scripts/test-coordination-hosted.mjs` | 5/5 groups on the local production build with a simulated hosted edge |
| Agent offline typecheck; offline build | Passed |
| Agent offline `test:gate-shim` | 16/16 required, zero skips; fixture-only preview/install/cleanup, not actual harness installation |
| Agent serial focused supervision: Codex protocol and ledger, relay bridge, local v3 contract, Codex fixture, rehearsal and trace/budget | 58/58, zero skips (includes 10 mocked bridge tests) |

The budget and migration commands ran unchanged from the candidate's archived implementation in a disposable **non-Git** OS temp directory, with cached dependencies copied using `cp -cR` (no symlinking into the worktree or downloads). Both harnesses derive scratch paths from their script location. The copy was removed afterward. Both emitted Node's module-type warning; budgets also logged two handled `unused test dependency` fixture-stub errors from the workspace-home apps section and exited 0 with zero test failures. All scheduled integration checks passed first run. For context, the separate hook lane reported a concurrent 2 s spawn timeout before isolated and sequential passes; the separate relay lane reported one hosted-fixture final-group expected-404/got-500 during an overlapping build before an isolated 5/5 rerun (cause unproven). Neither flake occurred in this sequential integration run. The native performance run belongs to the hook lane and was not rerun here.

**Open gates:** No live Codex/provider, actual harness hook install, profile edits, real content transfer, push or deployment. No rendered desktop/mobile consent review, shared end-to-end relay flow, live STOP, OS containment or Linux runtime verification; inventory and metering remain fixture evidence, not containment or billing. Trusted issuer and real subagent interception, origin redaction and preview (including Claude Web), real transfer/provider authorization and isolation, owner ceilings, RELAY-05 database backstops, and SPEC-001 hosted schema rollout/rollback remain open. Sean's pre-build review, renewed founder ratification, independent review, full release checks and separate activation decisions remain required; see the [v3 release review packet](v3-release-review-packet.md). `litai` was not on `PATH`: no LitAI receipt, marker update, or external peer survey was performed. This record does not approve live activation, a hosted migration, or release.

**Relay fixture follow-up:** Viewer transitions cancel undelivered fixture requests and void their unconsumed grants in the affected workspace, even with the relay off; delivered rows are not recalled. Claim, acknowledge, and handback require the caller's exact target session and epoch. The patched loopback checks cover both participant roles, re-promotion without revival, fresh explicit authority, missing and mismatched bindings, refusal after expiry and startup retention, and the nine-tool default catalog. Schema 37 and the hosted/default-off policies are unchanged. See the [real-transfer pre-build questions](v3-sean-prebuild-review.md); fixture evidence does not authorize real transfer.

- **Verification (macOS arm64, Node 26.3.0):** Sequential Next type generation, `tsc --noEmit`, targeted ESLint, production build (two existing filesystem tracing warnings), relay consent 12/12 (including the parent), MCP authority 7/7, admin 88/88, and `git diff --check` passed. The first relay run stopped the sequence after the expiry case hit the earlier quota test's full fixture; the full rerun passed after reordering the cases. The CLI was unavailable on `PATH`, so there is no LitAI receipt or external survey for this follow-up.

#### Align v3 hardened rehearsal: integrated fixed-fixture evidence

- **Candidate:** `mvp/v3-hardened-rehearsal`, tested code `dd54b13be74fb0df1de12674d4d262af888b1396` on pinned base `0de53e9599135145d4b0ad6bca44acd5fac722e4`. Applied without conflicts, in order: relay hardening (`6f2a9ba9` → `d1879e15`), production-loopback bridge E2E (`efa63475` → `3f9a389b`), disposable hook staging (`b83d84c9` → `24f6c6d5`), and disconnected Codex isolation/grant checks (`a6dcbcb0` → `dd54b13b`).
- **Invariants:** `lib/v2/db.ts` is byte-identical to the pinned base (Git blob `3773cb6805f2d999f92a863b8d2a2a263567db2e`); migration 37 SQL SHA-256 is `7176383b2886fe8e0dd2929197cce527f0b04c403bdb45629c77b54596b9463c`, with no migration 38. Relay payloads remain exactly `{"fixture":"hello"}` and `{"fixture":"docs_review"}`. Loopback HTTP asserted the nine-tool default MCP catalog and default-off routes, scope discovery, and consent page while schema 37 was present. Hosted refusal was checked by a standalone policy assertion plus a static check of the unchanged hard-off guard (`isV3RelayEnabled` requires `testIdpEnabled`, which excludes `HOSTED=1`); no hosted v3 HTTP test ran. Simulated hosted coordination below covers the separate Pilot 1 metadata surface.
- **Bridge and server:** The actual agent bridge exchanged both fixed fixtures with the built loopback server using local Test-IDP cookie/origin handling, separate scoped-app and paired-device authority, both explicit consent decisions in opposite orders, a bound claim, inert local review, and handback. No rendered browser was used and no turn was launched. The separate relay consent suite verified withdrawal on Viewer downgrade for either participant (including relay off), grant voiding and payload scrubbing before delivery, no recall after delivery, no revival on re-promotion, fresh explicit approval, missing/mismatched target-session and epoch refusal, and expiry/startup retention.

**Sequential verification (macOS 26.6.2 arm64, Node 26.3.0, npm 11.16.0, Go 1.26.4)**

| Gate | Result |
| --- | --- |
| Next typegen; `tsc --noEmit`; targeted ESLint for the six changed server source/test files | Passed |
| Standard `npm run build` (Next 16.4.6) | Passed; two existing Turbopack dynamic-filesystem tracing warnings at `lib/config.ts:28:14` and `:56:27`; npm printed an update notice, no update run |
| `node --test scripts/test-mcp-authority.mjs` | 7/7 |
| `node --test scripts/test-v3-relay-consent.mjs` | 12/12 (parent plus 11 subtests) |
| `node --test scripts/test-v3-bridge-e2e.mjs` | 3/3 (parent plus message and plan fixtures) |
| `node scripts/test-admin.mjs` | 88/88 |
| `node scripts/test-coordination.mjs --production` | 5/5 groups |
| `node scripts/test-pilot1-integration.mjs` | 7/7 groups |
| `node scripts/test-coordination-hosted.mjs` | 5/5 groups on local production build with simulated hosted edge |
| `node scripts/test-budgets.mjs` | 69/69 |
| `node --test scripts/test-migration-upgrade.mjs` | 1/1; populated schema 36 → 37, WAL-aware backup, cold restore and repeat upgrade using production `migrate()` |
| Agent offline `npm run typecheck`; `npm run build` | Passed |
| Agent offline `npm run test:gate-shim` | 16/16 required |
| Agent serial supervision: `codex-live`; `codex-ledger`; `codex-isolation`; `relay-bridge`; `gate-live-install` | 17/17; 2/2; 6/6; 10/10; 6/6 |
| Agent serial `local-v3-*`: `codex-fixture`; `contract`; `fixture`; `rehearsal`; `trace-budget` | 9/9; 7/7; 6/6; 3/3; 10/10 |

All gates passed on their first integrated run, with zero skips in the Node test suites. The agent suites totaled 92/92; no native performance benchmark was rerun. The unchanged budget and migration scripts ran from a disposable non-Git OS-temp `git archive` of the tested implementation using an APFS `cp -cR` copy of cached dependencies; their relative scratch paths therefore stayed out of the real checkout. The copy was removed after the checks. Both scripts logged Node's `MODULE_TYPELESS_PACKAGE_JSON` warning for `lib/v2/db.ts`; budgets also logged two handled `unused test dependency` fixture-stub errors and still exited 0 with no test failures. The offline agent checks emitted no warnings. `git diff --check` passed, and refs and worktree registrations outside the integration branch/worktree matched the pre-integration snapshots. `litai` was not on `PATH`; no LitAI receipt or external peer survey was performed.

**Activation and review remain open.** The native hook was staged only: tests touched disposable profiles and invoked the Go shim directly, not a real harness profile or `PreToolUse` interceptor. No trusted issuer, authenticated invocation binding, empty-stdout behavior in the harness, or actual spawn interception/coexistence was demonstrated. Codex containment reports unavailable; the integration suite did not launch a backend or repeat the lane's unsuccessful OS probe. The exact-byte provider-grant verifier remains disconnected, with only in-process fixture authority for expiry, revocation, and atomic single use; no production issuer or live provider was wired, and `synthetic_codex` remains selected. No rendered desktop/mobile consent review, live STOP, Linux containment, real-content transfer, external packet send, push, or deployment occurred. Origin/redaction/preview (including Claude Web), real transfer and provider authorization, owner ceilings and revocation, RELAY-05 database backstops, and SPEC-001 hosted rollout/rollback remain open. The [Sean pre-build draft](v3-sean-prebuild-review.md) remains local; Sean's review, renewed ratification, independent release checks, and separate activation decisions are still required.

#### Align v3 harness-native Wave 3: integrate the offline walkthroughs

Keep the candidate default-off. Compose the independently reviewed confirmation, lease, broker and generated harness adapter on fixed fixtures. Check walkthroughs A–E, distinguishing the relay Pause/Goal model from existing production-shaped loopback bridge evidence. No new runtime routes, signing chain, native implementation, real provider, or activation follows from this rehearsal.

**Observed walkthrough transcripts.** These are sequences asserted by tests against fixed generated inputs, not transcripts from real harnesses or users. The [proposed conversations](../design/v3-magic-ux-flows.md) are a separate design artifact.

| Walkthrough | Observed sequence | Surface and limits |
| --- | --- | --- |
| A — second opinion, no Goal | `prepared` → confirmation requested → turn refused before review approval, and again before separate egress approval → two `result_used` statuses → third turn `scope_unavailable`. Each turn uses a different exact redacted digest and a fresh outbound grant; the prior grant cannot authorize the next turn. A separate issuer approves each result for the local sink; receipt stays at turn 2 and exposes status, not the result. | [In-process conversation composition](../../components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/harness-native-e2e.test.ts#L162): same bound snapshot/thread, independent two-turn lease limit, simulated dispatch. No tools, checkout access, real account or spawned reviewer. |
| B — Claude Web | `unverified_origin` → `no_receipt`; no prepare call reaches the core and no lease is staged. | [In-process conversation composition](../../components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/harness-native-e2e.test.ts#L186): refusal only. No sanctioned origin/export or alternate route was demonstrated. |
| C — send one note, no Goal | `pending_consent` before and after the first decision → `accepted_awaiting_payload` after both decisions → exact one-time redemption → `queued` → bound claim → `delivered` → explicit local fixture review → `completed`. Both author-first and recipient-first orderings run. Withdrawal/claim has a single terminal outcome; delivery is not recalled. | [Existing bridge over loopback](../../components/legacy-project-wrapper/implementation/scripts/test-v3-bridge-e2e.mjs#L45) and [relay consent on loopback](../../components/legacy-project-wrapper/implementation/scripts/test-v3-relay-consent.mjs#L192), isolated Test-IDP on a cached build. Browser-authenticated HTTP responses, not rendered/browser UX or native decisions. Inert fixtures, no recipient execution. Sender cancel **before** proposal submission remains a design case, distinct from tested withdrawal of an existing proposal. |
| D — matching Goal receipt rule | Recipient creates a separate rule within owner ceilings → matching request gets receipt authority, but still needs author approval and separate redemption → changed Goal eligibility invalidates queued work. Mismatches and out-of-ceiling rules confer no authority; a fresh eligible item can use explicit acceptance instead. | [Disposable SQLite proof](../../components/legacy-project-wrapper/implementation/scripts/test-v3-relay-pause-proof.mjs#L178) only for **Goal-scoped** behavior. The existing loopback standing-rule check is separate; it does not implement the proposed Goal rule, authorize execution, or approve a send. |
| E — pause, recover, or stop | Pause holds pending, accepted and queued unclaimed items without extending deadlines. Unknown response means shared Pause is unknown; withdrawal still works and claimed copies are not recalled. Resume permits new items; revisiting a held item requires fresh confirmation and independent current authority before a new grant. Separately, cancel/drift blocks simulated dispatch; withheld result yields safe local fallback; uncertain dispatch stays `unknown` with no blind retry; end review does not report runtime STOP verified. | [SQLite Pause/Resume model](../../components/legacy-project-wrapper/implementation/scripts/test-v3-relay-pause-proof.mjs#L99), [model ordering checks](../../components/legacy-project-wrapper/implementation/scripts/test-v3-relay-pause-proof.mjs#L236) and [in-process conversation composition](../../components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/harness-native-e2e.test.ts#L195). No shared Pause/Resume HTTP route or real owned-runtime STOP in this wave. |

**Integration and cache provenance.** `04f6cc55` fast-forwarded to contract `d31a7da21695faabdc9725cbf8380ae741ecfe78`, then merged confirmation `a8b758b0`, lease/policy `11d82002`, relay model `e3c374d2`, broker `90faa7a3`, and conversation adapter `13822956`, in that order, through `09b4d78675b218d164b8f782ce1ba5f818abe676`. Integration code is test-only at `8674c30c91ce6dc4f34007db5fd66c34459919b4`. The ratified transfer-authorization prefix is unchanged; the contract pin appends a non-authoritative fixture section. Server schema remains 37, with no application migration/startup or route changes.

Fresh Next `build` **not run**: the configured Google Fonts fetch falls outside this offline wave. Under the coordinator's explicit cache disposition, used a read-only APFS clone of the verified `0b7458648b7e03fcda4a5de5af27e4c08b654bfb` production output (see [earlier build evidence](#align-v3-hardened-rehearsal-integrated-fixed-fixture-evidence)), `.next/BUILD_ID` `gaeCwtbOu3Bm9oxWMYEvu`, strictly as the server for loopback. Source worktree was clean at that commit. Tracked implementation differences are only the disconnected agent fixture additions and relay test/model scripts; app, server libraries, implemented trust docs and static assets, instrumentation, proxy, Next/TS config, package manifest/lockfile, and the server-imported agent coordination types and shared decimal are unchanged. None of the new fixture files is imported by the application. Neither implementation root had `.env`, `.env.local`, `.env.production` or `.env.production.local`. Dependencies were cloned locally without installing or editing packages. Typegen, no-emit and lint ran fresh; neither reused runtime output nor typegen is a fresh Next build.

**Checks (macOS arm64, Node 26.3.0, wall time).** Commands ran with disposable homes/profiles and local fixture state. Server-relative commands below ran from `components/legacy-project-wrapper/implementation`; agent commands ran from `packages/align-agent` under that directory.

| Checked inputs | Command | Result |
| --- | --- | --- |
| `8674c30c` (identical fixture before commit) | `node --test test/supervision/harness-native-e2e.test.ts` | 5/5, 0.21 s, 0 skipped. |
| same | `node_modules/.bin/tsc --ignoreConfig --target es2024 --module nodenext --lib es2024 --types node --strict --erasableSyntaxOnly --allowImportingTsExtensions --verbatimModuleSyntax --skipLibCheck --noEmit --pretty false test/supervision/harness-native-e2e.test.ts` | Passed, 0.13 s; separate from package TS config. |
| `09b4d786` (server/script inputs identical at `8674c30c`) | `node_modules/.bin/next typegen`; `node_modules/.bin/tsc --noEmit` | Passed, 0.46 s / 6.13 s. |
| same | `node --test scripts/test-mcp-authority.mjs` | 7/7, 0.33 s, 0 skipped. |
| same, cached Next build on loopback | `node --test scripts/test-v3-bridge-e2e.mjs`; `node --test scripts/test-v3-relay-consent.mjs` | 3/3 (2 cases + parent) in 3.08 s; 13/13 (12 cases + parent) in 5.85 s. Both 0 skipped. |
| same, disposable non-Git archive | `node --test scripts/test-v3-relay-pause-proof.mjs`; `node --test scripts/test-migration-upgrade.mjs`; `node scripts/test-budgets.mjs` | 8/8 in 0.19 s; 1/1 in 0.32 s (v36→37 with WAL-aware backup/cold restore); 69 passed, 0 failed in 8.90 s. Both Node suites 0 skipped. |
| `8674c30c` | `npm run lint`; `node_modules/.bin/eslint scripts/test-v3-relay-consent.mjs scripts/test-v3-relay-pause-proof.mjs scripts/fixtures/relay-pause-proof.mjs` | Passed: 15.91 s (0 errors, 2 pre-existing unused-variable warnings in goal libraries); 1.36 s (no diagnostics). |
| `8674c30c` | `npm run typecheck`; `npm run build` (agent) | Passed: 0.45 s / 0.55 s (TS 7.0.2). |
| `8674c30c` | `npm test` (agent; includes build, concurrent, serial and supervision) | 347.94 s; concurrent 856 passed / 859 reported (3 TODO); serial 2/2; supervision 342 passed / 351 reported (9 skipped). Total: 1,200 passed, 0 failed/cancelled, 9 skipped, 3 TODO. |
| `8674c30c` | `node --test --test-concurrency=1 test/coordination/*.test.ts` | 104/104, 15.43 s, 0 skipped. |

The nine supervision skips require the optional pre-existing Go gate shim; its build and performance checks were not part of this wave. The serial coordination baseline ran after `npm test` rather than concurrently with it; no legacy stdio timeout reproduced in this run. Budget and migration scripts emitted Node's existing `MODULE_TYPELESS_PACKAGE_JSON` warning; budgets also logged two handled fixture-stub errors and reported zero failures. The first composition draft did not pass: it added a non-contract field to the grant. The corrected composition passed all five cases and strict test typechecking, then passed again under the package suite. All six lane/base pins remain in ancestry; the ratified prefix was checked byte-for-byte (26,601 bytes). The ten new roadmap links and whitespace checks passed.

**Still open.** These generated fixtures establish no native approval/signing chain, real harness binding or provider/account/retention authorization, OS or Linux containment, whole-runtime STOP, cloud result delivery, or rendered consent experience. No new runtime entry points or activation. Claude Web origin and approved selection remain unresolved; CX-01/CX-02, RELAY-05 server-side evidence, SPEC-001 hosted rollout/rollback, independent experience/origin and release checks, Sean/founder review and renewed ratification remain separate gates. `litai` was not on `PATH`; no formal receipt or external peer survey was performed. No real payload, provider or hosted calls, normal user profiles, pushes, deployments, or changes to application data.

##### Wave 4: independent fixture review

Both independent reviewers pinned the Wave 3 candidate `199848ba45a9189a01b5290ce3a7892d94dc06f9`; the checked implementation is `8674c30c91ce6dc4f34007db5fd66c34459919b4`, with only roadmap changes since. Counts below overlap with each other and Wave 3; **do not add them**.

- **Contract review (swarm receipt #400):** 61 passed, 0 failed/skipped/TODO in 0.265 s on Node 26.3.0 from a disposable archive with an isolated home/environment. Confirmation 10, conversation adapter 14, composition 5, redaction 4, broker 10, lease/policy 10, SQLite model 8. Code review found exact and current fixture confirmation; a bounded lease that does not authorize egress; separate one-use synthetic dispatch and local result authorization; fail-closed redaction; model-only Pause with original deadlines and fresh reconfirmation; and scoped receipt-only Goal rules. No new runtime registrations, routes, or migrations. No loopback or build rerun by this reviewer.
- **UX/E2E review (swarm receipt #401):** 199 passed, 0 failed/skipped/TODO from an isolated checkout: A/B/E composition 5, focused agent baseline 93, loopback bridge 3 and relay 13 (including parents), SQLite Pause/Goal model 8, v36→37 restore 1, budget 69, MCP authority 7. Fresh agent build/typecheck, strict composition typecheck, Next typegen/server no-emit and whitespace checks passed. For loopback only, the reviewer independently matched tracked build inputs and 2,668 manifest/server/static files against the verified `0b7458648b7e03fcda4a5de5af27e4c08b654bfb` bundle (`gaeCwtbOu3Bm9oxWMYEvu`; aggregate SHA-256 `eb08b5d896c1927ae796e418cb7216e3f2f69640ebf510b574f9e9620c290b83`). The full agent/serial coordination baseline, native shim/benchmarks and ESLint were not rerun in this review. No fresh Next production build (external Fonts fetch), hosted/live or rendered/accessibility review.

**Findings and disposition.** Neither reviewer found a P0/P1 or a blocker within the disconnected fixture scope.

- **P2 — open real-content gate:** The [existing relay fixture](../../components/legacy-project-wrapper/implementation/scripts/test-v3-relay-consent.mjs#L163-L169) supplies the recipient an exact synthetic digest before the author decision, and the UI source also surfaces byte counts/identifiers. Loopback does not establish the proposed content-free pre-author envelope or sender-preview Cancel. Do not authorize real-content transfer on this evidence.
- **P3 — fixture copy:** [Pause closes the local review](../../components/legacy-project-wrapper/implementation/packages/align-agent/src/supervision/harness/fixture-conversation.ts#L130-L135) without making clear that Resume will not reopen its turns. The scope refusal blocks the turn but does not distinguish cap exhaustion from a changed target.
- **P3 — packaging:** Fixture modules are **unwired**, not necessarily absent from build output. Agent TypeScript includes `src` and the package lists `dist`; inspect the packaged artifact separately if absence is a release requirement.

These receipts are not clearance for release or activation. C remains existing loopback only; D Goal and E shared Pause/Resume remain model only. No real/durable approvals, native/OS authority, provider dispatch, real origin or content handling, cloud result return, whole-runtime STOP, runtime wiring, or schema changes were demonstrated or added. CX-01/CX-02, RELAY-05, SPEC-001, experience/origin and release checks, Sean/founder review, and renewed ratification remain open.

##### Rehearsal stack: separate macOS, Colima and spawned MCP evidence

Local branch `mvp/v3-rehearsal-stack` pins the harness-native baseline `87cc4df9a01adcd1839088cee1f1364b1056e1c3` and freezes the checked stack at `7f9a46282ddc37d3af90288fda6534c7046651c3` before this roadmap receipt. Applied the four pinned lanes in order: review pack (`e3d27b1d`), macOS (`a3743b71`), Colima (`fcbaf7fd`), and MCP stdio (`5fad5ca4`). The [experience critique](../design/v3-harness-native-critique.md) and [pinned review packet](v3-pinned-review-packet.md) are local review drafts, not implementation or approval. They distinguish local review from egress and official Codex client OAuth from a sanctioned independent broker contract; the P2 pre-author digest/byte-count and sender-preview Cancel gaps remain open.

| Integration check | Result and limit |
| --- | --- |
| [Standalone macOS rehearsal](../../components/legacy-project-wrapper/implementation/packages/align-agent/native/align-confirm-ux-rehearsal/README.md): `swift build --scratch-path "$scratch"` | Passed on macOS 26.6.2 arm64, Apple Swift 6.3.3 CLT, using disposable local scratch. Six fixed fields, explicit rehearsal warning, Cancel default and in-memory-only actions. No Swift tests rerun: the lane's two `swift test` attempts failed at `no such module 'XCTest'`; its one alternate `swift test --enable-swift-testing --disable-xctest` attempt failed at `no such module 'Testing'`. **0/7 executed**. No rendered, keyboard/focus, accessibility, user-presence or approval evidence. |
| Agent: `node_modules/.bin/tsc -p tsconfig.json --noEmit`; `npm run build` | Both passed on Node 26.3.0 and TypeScript 7.0.2, from an isolated archive with a copied cached toolchain, no installs. |
| [Colima fixture](../../components/legacy-project-wrapper/implementation/packages/align-agent/native/codex-sandbox-rehearsal/README.md): `ALIGN_COLIMA_REHEARSAL=1 node --test test/supervision/rehearsal/colima-synthetic-run.test.mjs` | **33/33**, zero failures/skips: 32 offline checks plus one real local smoke. Docker CLI 29.5.0 / existing Colima Engine 29.2.1, `DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`, `DOCKER_CONTEXT` unset; pinned cached Linux arm64 image, no pulls. Observed inspected fixed-message start, synthetic read and `EROFS` results, non-root UID/GID, no capabilities, `NoNewPrivs`, loopback-only interfaces/no non-loopback routes, clean exit and exact owned container removal. No network connection was attempted. The receipt explicitly keeps `liveCodexStop: unconfirmed`; this is not general isolation or real Codex lifecycle proof. |
| [Spawned MCP stdio fixture](../../components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/rehearsal/stdio-review.md): `node --test --test-timeout=15000 test/supervision/stdio-review-rehearsal.test.ts` | **8/8**, zero failures/skips. Real Node subprocess and bounded JSON-RPC over stdin/stdout, one closed test tool, separate parent IPC for synthetic decisions and per-turn exact grants. Exercises the two-turn cap, Cancel, drift, End revocation, Claude Web/cloud-return refusal, and modeled Pause/Resume/Withdraw. No SDK interoperability, real harness registration, real consent or verified STOP. No MCP tool invokes Colima or derives authority from its receipt. |
| Prior fresh Next build, baseline evidence only | Reported **16/16** for the baseline build; not rerun or counted as a check of this stack. Prior baseline and lane counts are not additive to this run. |

**Boundaries and cleanup.** The stack adds only two review documents, two standalone native fixture directories, and agent tests/test helpers. Runtime catalog, routes, exports, entrypoints, migrations, packaging declarations and the [governing transfer authorization specification](../../specs/align/transfer-authorization.md) are unchanged from the baseline. The built agent's `npm pack --offline --dry-run --ignore-scripts --json` listed 188 files; none is a new native or spawned/Colima rehearsal fixture. Eight pre-existing `src` fixture-named files still appear in `dist`; disconnected does not mean absent from all artifacts. The unchanged hosted Docker context allowlist and `COPY` steps exclude the local agent package; no hosted image was built. Whitespace and clean checkout checks passed; no non-integration ref changed. Disposable build and Docker client scratch were removed, and the fixture-label query showed no remaining containers. `litai` was not on `PATH`; no formal LitAI receipt or external peer survey ran.

###### Independent closeout on the pinned synthetic stack

**Independent verification (swarm receipt #422).** The reviewer ran from a disposable `git archive` of exact code `7f9a46282ddc37d3af90288fda6534c7046651c3`, not the roadmap tip. Swift build passed on macOS 26.6.2 arm64 / Apple Swift 6.3.3 CLT; **0/7 Swift tests executed**, with no retry after the test-module blockers above. Opted-in local Colima passed **33/33** (32 offline checks, one smoke); spawned MCP stdio passed **8/8**. Both Node suites had zero failures or skips; do not add these rerun counts to the integration results. The local-only [independent report](file:///Users/shayaunnejad/.gemini/antigravity/brain/b8803e13-cb6e-451a-9c20-277db1f444fc/rehearsal-independent-verification.md) and [run log](file:///Users/shayaunnejad/.gemini/antigravity/brain/b8803e13-cb6e-451a-9c20-277db1f444fc/.system_generated/tasks/task-24.log) back receipt #422. The scoped container query was empty before and after; the reviewer removed owned scratch and verified the shared worktree and protected refs. The built package listing above remains integration evidence, not an independent pack rerun. No further build or tests ran for the roadmap closeout.

- **P0/P1 — no regression found in the synthetic delta.** The reviewer verified the non-authorizing Swift model, separate Colima and MCP paths, closed fixture IPC with exact grants and no Goal, and unchanged production wiring, packaging declarations and governing spec.
- **P1 — production proof and authorization remain open.** No real harness registration or SDK interoperability, trusted OS consent or containment, whole-runtime STOP (`liveCodexStop: unconfirmed`), sanctioned live provider broker, or authoritative relay ordering/delivery/recovery was demonstrated.
- **P2 — Swift and real-content evidence gaps.** Run all seven authored Swift tests on a toolchain with the test framework. Rendering, keyboard/focus, accessibility and user presence still need separate verification. Pre-author digest/byte-count disclosure and sender-preview Cancel remain open; a fixture Cancel is not proof of cancellation before anything is sent remotely.
- **P3 — framing coverage.** The [child framing checks](../../components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/rehearsal/stdio-review-child.ts#L74-L91) bound size/count and reject incomplete EOF; the focused tests do not directly assert those exits. This is closed-profile coverage, not MCP robustness or conformance evidence.

**Next gate:** Disposition the [pinned review packet](v3-pinned-review-packet.md) and obtain formal Sean server-half disposition, renewed founder ratification and separate explicit authorization before any production-capable build. OS channel, lease versus exact grants, provider CX-01/CX-02, relay ordering/RELAY-05 and SPEC-001 rollout/rollback remain open; rendered/origin/release evidence and the Swift checks above are separate gates. No live credentials, real content, profile changes, provider/hosted calls, push, deployment or activation. ALIGN-005 stays open.

##### December 4 local integration candidate: fixture authority and schema-36 startup

**Scope and pin.** The [December 4 decision record](v3-pinned-review-packet.md#december-4-2026-decision-record) and [LIM-2529 amendment](../../specs/align/transfer-authorization.md#december-4-2026-amendment-bounded-same-owner-v3) supersede that rehearsal checkpoint for the approved *local-only* build. The branch `mvp/v3-production-local` started at ratification `56b05c15fbbdc26603c5d0752e8974e68e330a4e`; it cherry-picked OS `afb80afecb5b9b07fcc8cf934041a567df8e6ac6`, broker `9924b2f447ef1c18c39e7985cffbd3402441818d`, relay/startup `495c5f19a356693cbaf12d8de82d07c25e65a2af` and harness `c0e346ca3d6f0b10da98c27d9adbdd34c9eb1616`, in that order, with matching stable patch IDs. Code froze at `1103c187c84f1f9d1186ad8541543bca68a185e9`; this evidence is separate from the code. Neither the amendment nor the implementation has independent approval by virtue of the prior disposition.

The new [E2E test](../../components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/v3-local-stack.test.ts) drives a spawned JSON-RPC stdio child listing only inert `align_review_prepare` and metadata-only `align_review_poll`. The test parent alone invokes the Swift read-only formatter/verifier, signs synthetic decisions with one disposable Ed25519 key, rechecks them using the fixture verifier, and applies distinct lease and author decisions to the SQLite model. Separate disposable keys issue exact dispatch and private local result grants. The owned numeric-loopback OpenAI Responses mock sees only the exact redacted synthetic bytes, and polling receives only scoped enums/revisions via parent-pushed IPC. The tests cover a completed and separately redeemed review, an uncertain send without resending, and Cancel with no dispatch. No relay status is fabricated; disposable relay tests run separately. This exercises neither a real OS decision nor an approved authority channel, product registration, MCP SDK interoperability, or real provider traffic.

**Commands and results (integration run).** On macOS 26.6.2 arm64 with Node 26.3.0, npm 11.16.0, and Apple Swift 6.3.3 CLT. Run in the implementation root or its `packages/align-agent` as indicated. `env -i` supplied only tool `PATH`, owned scratch `HOME`/`TMPDIR`, and the test flags below; lock-matched cached dependencies were cloned into the worktree, with no installs. Counts from overlapping checks are **not additive**.

| Check | Command and result |
| --- | --- |
| Swift and binary-backed Node checks (agent) | `swift build --package-path native/align-confirm-helper --scratch-path "$scratch/swift"`; then `ALIGN_CONFIRM_HELPER_BINARY="$scratch/swift/debug/align-confirm-helper" node --test --test-timeout=15000 test/supervision/{v3-local-stack,confirm-os-helper,confirm-fixture}.test.ts`. **25/25** (3 integrated, 5 direct Swift binary, 7 TS OS verifier and 10 prior confirmation fixtures); no failures or skips. No `swift test`, preview launch, UI, keyboard, focus or accessibility verification. |
| Agent type checks and full suite | `npm run typecheck` (`tsc -p tsconfig.json --noEmit`); `./node_modules/.bin/tsc --ignoreConfig --strict --noEmit --target es2024 --module nodenext --lib es2024 --types node --skipLibCheck --allowImportingTsExtensions --erasableSyntaxOnly --verbatimModuleSyntax test/supervision/v3-local-stack.test.ts test/supervision/rehearsal/v3-local-stack-child.ts`; then `npm test` with the same helper binary (includes a fresh `npm run build`). TypeScript 7.0.2 checks and build passed. **1,248 passed / 1,260 entries**: concurrent 856/859 (3 existing TODOs), serial 2/2, supervision 390/399 (9 optional native gate-shim/install fixture skips). Zero failures or cancellations; the focused 25 entries are included, not additional. No optional native gate-shim build, performance suite, or nested coordination-only suite beyond the repository's default `npm test`. |
| Server types and fresh build | `node node_modules/next/dist/bin/next build` (Next 16.4.6; **59/59** static-generation entries) and `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit --incremental false` (TS 5.9.3): passed. `NEXT_TELEMETRY_DISABLED=1`; no Next env files present. Offline CSS-only font fixtures, no external font fetch or rendered-font proof; see recipe below. Two whole-project trace warnings in `lib/config.ts`. |
| Loopback bridge, unchanged consent and Pause, disposable RELAY-05, hosted-shaped SPEC-001 | `NEXT_TELEMETRY_DISABLED=1 node --test --test-concurrency=1 scripts/test-v3-bridge-e2e.mjs scripts/test-v3-relay-consent.mjs scripts/test-v3-relay-pause-proof.mjs scripts/test-v3-relay-disposable.mjs scripts/test-v3-relay-startup.mjs`: **33/33** entries (3 bridge incl. parent, 13 consent incl. parent, 8 prior Pause/proof, 8 disposable RELAY-05, 1 SPEC-001 script containing 7 assertions/scenarios); no failures/skips. Only local HTTP/HTTPS and disposable SQLite. Existing consent behavior is not proof of the new origin-local workflow. |
| Historical migration regression | `NEXT_TELEMETRY_DISABLED=1 ALIGN_TEST_IDP=1 node --test scripts/test-migration-upgrade.mjs`: unchanged script, sanitized explicitly non-hosted configuration, **1/1**. Populated v36 upgrades additively to 37, reruns and restores from a WAL-aware backup; Test IDP cannot override hosted refusal. |
| Independent of MCP: Colima rehearsal | `node --test test/supervision/rehearsal/colima-synthetic-run.test.mjs` without opt-in: **32 passed / 1 skipped**, no failure. No Docker smoke rerun, socket access, changes or pulls in this integration. The separate prior **33/33** Colima receipt remains baseline only; `liveCodexStop: unconfirmed`. |

Offline Next recipe (swarm #457): `NEXT_FONT_GOOGLE_MOCKED_RESPONSES="$PWD/node_modules/.cache/v3pl-integration/google-fonts.mjs"` pointed outside `.next` at this fixed CSS module. Next's mock loader does not fetch a stylesheet or a font file here.

```js
const face = (name, weight) => `@font-face { font-family: '${name}'; font-style: normal; font-weight: ${weight}; src: local('${name}'); }`;
export default {
  'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@300..700&display=swap': face('Space Grotesk', '300 700'),
  'https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&display=swap': face('Space Mono', 400) + face('Space Mono', 700),
};
```

**Boundaries and packaging.** Default agent discovery still returns the same **9 tools / 4,399 bytes**; the previous seven-tool fixture stays separate. No new app route, entrypoint, catalog wiring or packaging declarations. The historical migration block is byte-identical to `56b05c15` (81,568 bytes between the declaration and the operator comment, SHA-256 `93732f5d97ffb3ef04735e1973bcde7680509c217a76063905d0dc95f981e014`); no migration 38. Hosted-shaped local startup stays at 36 even with the relay flag, keeps v3 off, rejects Test IDP before opening a fresh DB, preserves v36 on restart/restore, and refuses 37 and 38 without changing the test files. The built agent's `npm pack --offline --dry-run --ignore-scripts --json` listed **195** entries; no test child, native helper, or Colima rehearsal payload. Eight added, disconnected source modules do compile to `dist` and are included: absence of fixture implementation from every artifact is not claimed. The unchanged hosted Docker build-context allowlist/COPY exclude agent and test scripts but the build stage includes `lib/`; the local full-checkout Next trace manifests name disposable relay `lib/` files and native source even though there is no named fixture payload or bundled relay-model import in `.next/server`. No actual hosted image was built; verify the exact image footprint before release.

**Release blocker and open authority proofs.** The unchanged [admin CLI](../../components/legacy-project-wrapper/implementation/scripts/align-admin.mjs#L157-L165) refuses versions other than the [catalog version 37](../../components/legacy-project-wrapper/implementation/lib/v2/core.mts#L20-L22), so it would refuse the observed capped schema-36 database (#447/#451; source inspection only, CLI not run). Do not change the cap or route flags to satisfy the operator script; agree on explicit compatibility before release. Mixed-version/hosted storage lifecycle and the full server release suite remain unverified. Still needed: independent dated review of the new amendment and candidate, trusted native invocation/identity, protected informed Cancel/accessibility, exact on-origin preview and real-content redaction, sanctioned dedicated account/model/terms and CX-01/CX-02 sole egress/current dispatch and crash-safe result-use, containment/STOP, any approved relay envelope/exact claim and recovery protocol, and separately authorized hosted rollout/rollback and exact packaging evidence. Cloud return and Claude Web remain unavailable. No provisioner, real credentials/content, provider, OAuth or profile action, hosted environment change, push, release or activation. ALIGN-005 stays open.

**Refs and cleanup.** `main`, `origin/main`, `mvp/v3-rehearsal-stack`, and all five `v3p/*` source refs individually match their baseline pins; the all-other-ref and worktree registration snapshots match. Removed only owned `.next`, `next-env.d.ts`, cloned dependencies, `dist` and disposable test/home/build scratch; clean including ignored files. Whitespace and five local links/anchors checked. `litai` was not on `PATH`; no formal LitAI receipt or external peer survey. The integration used pinned local peer commits only.

###### Independent closeout: focused checks passed, full agent suite still open

**Pins and receipts.** [Integration receipt #459](#december-4-local-integration-candidate-fixture-authority-and-schema-36-startup) records the original run on exact code `1103c187c84f1f9d1186ad8541543bca68a185e9`, based on ratification `56b05c15fbbdc26603c5d0752e8974e68e330a4e`; `47c3b0722de1ebed5e929bcb6a4329800f18c031` records it without changing that code. The [independent report](file:///Users/shayaunnejad/.gemini/antigravity/brain/36bb274b-7632-4570-8d93-19786a892973/v3-local-independent-verification.md) (#462, #464) checks those exact pins. It confirms that the amendment reflects the recorded December 4 decisions; neither that check nor the local tests authorize a live path or release.

- **Scoped independent passes (#462):** Swift build and binary-backed Node **25/25** (including **3/3** spawned E2E), agent package/fixture type checks and build, offline Next **59/59** static-generation entries plus server type check, loopback bridge/consent/Pause/RELAY-05/SPEC-001 **33/33**, and unchanged local migration **1/1**. No P0/P1 code regression was identified in these completed checks. No Swift test suite, rendered UI, Colima smoke, or independent package run. Counts overlap the integration run; do not add them.
- **Full agent suite not independently verified:** #459 recorded **1,248/1,260** passed in integration (9 skips, 3 TODOs, no failures). In the first independent `npm test` (#462), **1,244/1,260** passed (4 failures, 9 skips, 3 TODOs): three unchanged tests unexpectedly discovered verifier-conversation metadata with scratch under harness app data; a fourth unchanged fold assertion was not attributed to that cause. This is not synthetic-only full-suite evidence. The one authorized exact-pin rerun outside harness app data (#464, [count-only task-132 receipt](file:///Users/shayaunnejad/.gemini/antigravity/brain/36bb274b-7632-4570-8d93-19786a892973/.system_generated/tasks/task-132.log)) recorded **1,239/1,260** passed, **one unidentified supervision failure**, **17 skips** (including 8 without the Swift helper binary), and **3 TODOs**. The failing assertion cannot be identified from the retained receipt or attributed to any earlier failure. No further attempt. **Follow-up:** identify and resolve or disposition the supervision failure on a separately authorized fixture-only runner outside harness discovery paths, with the local helper and sanitized failure evidence; obtain a complete independent default-suite receipt before claiming that gate.

**Release blockers and unresolved proofs.** The source-only admin CLI comparison (#447/#451) still shows that the CLI requires catalog schema 37 and would reject capped schema 36. The verifier also found that the unchanged [runtime Docker COPY](../../components/legacy-project-wrapper/implementation/Dockerfile#L29-L33) omits the direct `excerpt-retention.mts` and transitive `v3-relay-retention.mts` imports of the shipped operator CLI (#462); exact-image behavior was not executed. Resolve operator compatibility and verify the exact image's admin functions and fixture footprint; broad local Next tracing names fixture sources without proving image inclusion or exclusion (#458). Live gates are unchanged: trusted OS invocation/identity, actual informed Cancel/accessibility and origin/redaction; sanctioned provider account/model/terms, sole egress, current dispatch and crash-safe result use; containment and whole-runtime STOP; approved relay envelope, claim and recovery; and separately authorized hosted rollout/rollback and storage compatibility. The focused stack proves one successful broker transfer per lease, not two successful successive transfers with fresh grants (#462). ALIGN-005 remains open. Independent scratch was removed. This closeout changes the roadmap only; no new tests, builds, code change, push, deployment or activation.

##### December 4 live path build: real review, change and relay (built, verified locally, committed on a local branch, not pushed)

**Direction (Sean, December 4).** Make v3 code complete on real content: same-owner review, changes to the local repository with undo, and the cross-owner relay. Sign-off from every reviewer is assumed for this build. Friction budget: one approval per repository and one per person, one tool call per ask, no per-action approval windows. A dedicated provider key was supplied for opt-in live checks, which use the cheapest model.

**Conclusion and scope.** The fixture lease, grant and broker authorize one fixed body each, so the live path is new modules under `packages/align-agent/src/supervision/v3/` that keep the same fail-closed checks. The fixture modules stay as test doubles. Review runs in the daemon and needs no container. Changes run tools in a sealed container and land as a checked patch. Requests between people use device routes under `/api/v2/v3/relay/` and migration 38; migration 37 is unchanged. Everything is off unless `align v3 on` wrote its marker, and the default catalog stays at 9 tools. Worktree `align.worktrees/v3-live`, branch `agent/v3-live-integration` from `17ff837f`, local commits only. Push, pull requests, deploy, hosted migration, enabling the relay on a hosted server and the first `align v3 on` on a real profile are separate actions and are not part of this build. The contract is the December 4 live-path amendment in `specs/align/transfer-authorization.md`, with the commands and tools in `specs/align/local-agent.md`.

**Base defects fixed first.**

- [x] The admin CLI accepts schema 36 through 38 (`STABLE_SCHEMA_VERSION` through `SCHEMA_VERSION` in `lib/v2/core.mts`), and refuses anything else without touching the database.
- [x] The runtime image copies every module the admin CLI imports. `scripts/test-admin.mjs` walks the import graph against the Dockerfile.
- [x] `scripts/test-admin.mjs` was red on `17ff837f`: 8 upgrade checks expected schema 37 from ordinary startup, which stops at 36. Now 96 passed, 0 failed.
- [x] Agent tests are hermetic. `test/hermetic.ts` is loaded before every test file: home is a temporary folder per file, and a file system call that names the real home's Align folders or a coding app's data fails the file. `test/supervision/hermetic-home.test.ts` checks the guard itself.

**Milestones.**

- [x] M1: a real review through the real transport with the cheapest model (`test/supervision/v3-live-openai.test.ts`, opt-in).
- [x] M2: a real change in the same conversation, run in the sealed container, applied and recorded. The last full run: `model=gpt-6-luna review_files=2 change_steps=4 transfers=7 bytes=16344 cost_usd=0.000379`.
- [x] M3: a request between two people with nothing stubbed between their computers: both sign in with the real `align login`, each computer runs the agent's own relay client over HTTP, and the server is a production build on loopback (`scripts/test-v3-live-relay-agents.mjs`, in `scripts/test-all.sh`). The approval key on each side is the software test double.
- [x] M4: `align v3 on` in a temporary home with the Secure Enclave helper, a live key check, the container image, and the daemon serving the tools over its stdio shim. Run once by hand, before turning v3 on showed a window. It was not repeated afterwards, because the window needs a person.
- [x] The requirement text is folded into `specs/align/transfer-authorization.md`, `local-agent.md` and `mcp.md`, and the spec validation that CI runs passes.
- [x] A review of the first build, with each gap it found closed (below).
- [ ] The acceptance checks twice from a clean clone.
- [ ] The live run at the Mac: the approval window answered by a person inside a coding app session, the time that window takes to come up, whether Antigravity honors the hook denial for a shell launch, how long one tool call may block in each coding app, which folder each coding app starts its tool program in, and the two relay pages in a browser.

**Review of the first build, and what closed each gap.**

- A signed decision covered only the words shown, so it could be presented for another repository, destination, person, amount or request. The id a decision signs now commits to what the decision is for, and "Allow once" to the one request shown. The server computes the same value for a person rule (`lib/v2/v3-approval.mts`), and `scripts/test-v3-live-relay-schema.mjs` compares the two.
- `align v3 on` created the approval key and stored the provider key without asking anyone. Creating the key now shows a window that the new key signs, turning v3 on again with an existing key shows a window, and so does `align v3 resume`. Nothing is stored or switched before approval. No flag or environment variable can point Align at another window program.
- A repository rule did not name the provider key. It is now bound to a fingerprint of the key, and the fingerprint is checked again against the key in the request when it is written.
- The hook rules were decided by the daemon and blocked only with guardrails on. Every hook client now decides them itself, in every hook mode and with the daemon stopped. A third rule leaves the commands that widen what Align may do, `receipt --show` and `requests --json` to the person. The folder with the keys stays closed after v3 is turned off.
- The folder to work in came from the agent. It now comes from the program the coding app started, `cwd` is optional, and a `cwd` outside the session is refused with `outside_session`.
- A request another person wrote rode along into any of the recipient's coding app sessions. It now reaches only a session shared with that request's workspace and no other, and every other session gets a notice with no summary and no text. A draft runs only in a repository shared with the request's workspace, one at a time, with at most 4 waiting and 12 per sender in a day.
- The key check at setup left the machine without a record. Each one is now recorded as a transfer before its first byte.
- A repeat request built its snapshot again. The answer is now kept under a digest of the tree's listing and the rules in force, and only content no kept answer has seen is read.
- The text of a deny-listed file could still leave in the diff, in three ways. A committed `.env` that was deleted or renamed had its last committed text shown as a deletion or a rename. A request that named paths showed every file its snapshot leaves out elsewhere as deleted, text included. A folder replaced by a file of the same name showed what the folder had held. The diff is now asked for by path. git is given a path only when it differs from the last commit, is in the snapshot's tree, is not deny-listed, and is not a folder of anything held back. A deny-listed file is also never read into the cache, in its staged version or as it is in the folder. `test/supervision/v3-ask.test.ts` and `test/supervision/v3-snapshot.test.ts` hold these cases, and each one fails when its fix is taken out.
- The time to the approval window was not measured. Align's part is now measured and guarded in the suite, and the window program reports the rest, which `align v3 status` shows. Measured on a real checkout, a first use took about a second. These changes cut that to the figures in the evidence: the directories of the last commit are copied into the cache as one pack, the words of the prompt are found in a file's bytes without building text, the diff comes from one command, and git is started directly and not through its launcher.
- No single command ran every test with nothing skipped. `npm run test:complete` does, and it fails on a skip. Its first run found the live review and change refused as `rule_suspended`: the rule was bound to a fixed name while the real transport sent with its own key. A transport that holds a key now says which, and `test/supervision/v3-ask.test.ts` covers that without a live key.
- The first run from a clean clone found two defects in the tests. The two relay steps of the server gate refused to run in a plain clone, because the shared server fixture asked for a linked worktree. It now asks for one only when it starts a dev server, which writes into the checkout. A production start reads the build that is already there. And one base check in `scripts/test-v2.mjs` clicked a button while the page was still scrolling to it, and failed once. The click is now repeated until the confirmation shows.
- The gate steps were then run in a Linux container, as CI runs them, and three agent tests depended on the machine they ran on. The test that an image not pinned by digest is refused passed only where a container program is installed. It now names one, and the lookup takes its usual install places as a parameter, so the case of no program is tested on any machine. A base test of the installer (`test/supervise-upgrade.test.ts`) looked for the service label inside the service file, where only a launchd file carries it. It now checks the file's name on both systems. A base test of the database vacuum (`test/supervision/vacuum.test.ts`) counted on a 1 ms slice not finishing the work, and a fast disk finished it. Its clock is now stepped by hand, and the test fails when the time limit is taken out of the source.

**Evidence, December 4, from the worktree at the committed tree.**

| Check | Result |
| --- | --- |
| `npm run test:complete` in `packages/align-agent`: build, Swift helper, gate shim, every suite with the sealed container, the built helper and the gate shim required, three live requests, the timing bench | 1,612 tests: 1,609 passed, 0 failed, 0 skipped, 0 cancelled, 3 marked todo |
| Swift helper self-test | 169 passed, 0 failed |
| Timing, 601-file synthetic repository, 50 runs each | Warm review to the model: p50 174 ms, p95 183 ms. Warm change, sealed container: p50 229 ms, p95 240 ms. Budget: p50 under 1,500 ms. |
| Time from the tool call to the window program, same repository, 30 runs each | First use: p50 152 ms, p95 161 ms. Later request that needs a window: p50 121 ms, p95 125 ms. Window program from start to having checked its challenge: p50 6 ms, p95 8 ms. Limits in the suite: 350 ms at p50, 400 ms at p95. |
| The same on a clone of this repository (1,526 files, 13.8 MB) with three files edited, measured by hand, reading only | First use: p50 299 ms. A request after it: p50 226 ms. Cloned a moment ago, before git rewrote its index: first use p50 494 ms, where it was 963 ms before these changes. |
| The same in this worktree (1,623 files, 15.4 MB, 138 changed files), measured by hand, reading only | First use: p50 632 ms, was 1,128 ms. A request after it: p50 430 ms, was 691 ms. |
| The same by size, synthetic repository with packed objects | 3,000 files: first use p50 157 ms. 10,000 files: first use p50 506 ms, was 951 ms. |
| `bash scripts/test-all.sh` (server gate, includes the agent's default suite) | All 17 steps passed. test-v2 1,321, test-oauth 187, test-admin 96, test-agent-live 85, budgets 69, paste-lines 33, transfer-preview 26, live relay 13, relay schema 11, MCP authority 7, relay with both agents 6, migration drill 1, each with 0 failed. The agent's default suite inside it: 1,607 tests, 0 failed, 10 skipped. Those 10 need the built helper, the gate shim or a provider key, and `npm run test:complete` runs them. |
| The spec validation and the locks check that CI runs | Pass. |

**Where the build differs from the December 4 spec report.** Each is recorded in the amendment text.

- The tools are served on the supervisor's observation-mode endpoint. `align v3 on` does not install hooks.
- The hook gate is three fixed rules that each hook client decides itself. It holds in every hook mode, and the folder with the keys stays closed with v3 off.
- A review runs in the daemon with no tools and no container. Only a change uses the container.
- Files nobody changed or named share 128 KB per review. Resent history is at most a quarter of the input limit. The left-out list shows 25 entries with counts.
- A tool call returns a handle after 45 seconds by default.
- `cwd` is optional, because the session's folder comes from the program the coding app started.
- Turning v3 on and resuming each show an approval window.
- The relay schema is migration 38. An approval key's public half is confirmed by its owner in a browser. A person rule is made in the native window and registered with the signed decision.
- Draft branches for a person are a second window (`align v3 drafts`), not part of the first one. A draft runs only in a repository shared with the request's workspace, under that repository's standing rule, with limits on how many wait and how many one person can cause in a day.
- An arrived request rides along only into a session shared with its workspace and no other. Every other session gets a notice without the text.
- `align v3 off` keeps the provider key and approval key unless `--forget-keys` is given.
- Pause, resume and withdraw are commands, not tools.
- `align v3 status` shows how long the last approval window took to come up.

**Open.**

- The window within 500 ms is not shown end to end, and Align's part alone goes over it on a large repository or with a very large uncommitted change. Align works out the first request before the window, because the window states that request's size and "Allow once" binds it. Meeting 500 ms at any size needs the window to come up first and state the request once it is worked out. That changes the window program and what a person sees first, so it is left as a decision.
- The deny list goes by a file's name. A file that held credentials and now has an ordinary name is sent like any other file, with secret-shaped values removed.
- The live run at the Mac, listed under the milestones.
- The authority check of the spec gate that CI runs fails on the base `17ff837f`, and so on this branch. It passes on `origin/main` at `b1757f3f`. The causes are in documents this build did not write: `docs/roadmap/v3-pinned-review-packet.md` has a Status the tool does not know, `docs/roadmap/v3-release-review-packet.md` and `docs/roadmap/v3-sean-prebuild-review.md` have no lifecycle header, and 13 files under `docs/` link to Markdown under `specs/`, which is outside the declared documentation root. This entry names spec files as plain paths for that reason. The repair is left to whoever lands the base branch.
- Three tests of the paired agent's `share --yes` path (`test/share-yes-metadata.test.ts`) are marked todo by an earlier decision. They run, and the full run prints their count.

##### December 4 hardening pass and branch unification (`agent/v3-deep-fixes`, local only, not pushed)

**Scope.** Branched from `d707c40d`, closed the remaining audit findings across local snapshot/diff/change/landing/runner/redactor, authority/Swift helper/CLI/gate/MCP/packaging, and cross-owner relay/server/retention (`f8fd31dc`, 64 files), folded the plain-clone and Linux portability fixes (`45c9c4f6`, `187013b8`), folded the lost-answer and late-arrival relay upload reconciliation (`e16e87b6`), and merged remote `main` commit `e8123ae7` cleanly into `specs/align/transfer-authorization.md` (`582b4f86`). Migration 37 and `lib/v2/db.ts` are unchanged from `d707c40d`.

**Evidence at `582b4f86`.**

| Check | Result |
| --- | --- |
| Swift helper release self-test (`--self-test --vectors vectors.json`) | 175 passed, 0 failed |
| macOS `bash scripts/test-all.sh 3195` (`ALIGN_V3_RUNNER_REQUIRED=1`, Colima Docker) | All 17 steps passed: 3,500 passed, 0 failed (`test-v2` 1,321, `test-oauth` 187, `test-admin` 96, `test-agent-live` 85, `budgets` 69, `paste-lines` 33, `transfer-preview` 26, `live-relay`, `live-relay-agents`, `live-relay-schema`, `migration-drill`, `mcp-authority`, `align-agent`) |
| Fresh shallow-clone 2-CPU Linux container (`node:24-bookworm-slim`, Node v24.23.0, user `node`) | All build, lint, syntax, server, relay, hosted-coordination, and full `align-agent` suites passed (`npm-ci`, `npm-ci-agent`, `lint`, `syntax`, `paste-lines` 37, `mcp-authority`, `test-admin` 96, `invite-races`, `budgets` 69, `transfer-preview` 26, `live-relay-schema`, `migration-drill`, `next-build`, `test-oauth` 187, `live-relay`, `live-relay-agents`, `test-agent-live` 85, `align-agent`, `coordination-hosted` 5 groups; raw `tsc` before `next typegen` skipped in harness, covered by `next-build`) |
| Remote `main` merge check (`git merge-base --is-ancestor e8123ae7 HEAD`) | Ancestor confirmed; zero conflicts remaining in `specs/align/transfer-authorization.md` |

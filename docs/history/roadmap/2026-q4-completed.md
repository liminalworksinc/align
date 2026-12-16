# Completed roadmap items and Align v3 sub-wave history (2026 Q4)

- **Status:** historical
- **Owning queue item:** [ALIGN-005](../../roadmap/active-work.md#align-005-rehearse-pilot-1-coordination-without-activating-it)
- **Completion / archival evidence:** [Active work queue](../../roadmap/active-work.md) and commit history on `main`.

This archive preserves completed October-November 2026 roadmap items and historical Align v3 rehearsal sub-wave diaries moved out of `docs/roadmap/active-work.md` per its detailed-roadmap lifecycle policy.

## Completed Oct-Nov 2026 items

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

### [x] DEPLOY-001: Merge #37 and deploy Align v2 hosted (superseded / closed)

- **Priority:** P0
- **Owner:** project core / hosting
- **Status note:** PR #37 merged to `main` in November 2026 and Align v2 replaced v1 on Fly.io (Fly release 30, commit `9e618da3`, noted in ADR 0006). Subsequent v2/v3 release and hosted schema gates are tracked under `ALIGN-005` and the current release review process.

## Historical ALIGN-005 rehearsal sub-waves (Dec 3-4, 2026)

#### Phase 2: Standalone relay, hosted-shaped checks, and transfer design

- **Local merge:** `pilot1/v2-integration` from contract `64a653d96d84928e5aa37e57351ea44f53ed53c0`. The integrated code tip before this evidence note is `06cf25685a837e67b8d31f3d5719df1025737a4b`; it includes the hosted allowlist, opt-in metadata relay, bounded driver seams, and local transfer prototype. Nothing was pushed or deployed.
- **macOS / Node 26.3.0:** Server Next type generation, TypeScript, focused lint, and a fresh production build passed. `node scripts/test-pilot1-integration.mjs` passed 7/7 groups, `node scripts/test-coordination.mjs` 5/5, and `node scripts/test-coordination-hosted.mjs` 5/5. The last suite used a local production build, real local browser session, OAuth/PKCE, pairing, and SQLite, but a simulated hosted edge and email service. It checked startup flag and allowlist denial, Mode H Test-IDP refusal, and a restart narrowing authorization to one exact workspace. The standalone relay used a synthetic loopback peer; the existing end-to-end rehearsal still uses its test-only pump.
- **Agent checks and local boundaries:** `npm run typecheck` and `npm test` passed, including the package build: 1,064 passes, zero failures, and three TODOs (856 concurrent, two serial, 206 supervision). The separate `node --test --test-timeout=15000 --test-concurrency=4 test/coordination/*.test.ts` run passed 99/99, including synthetic stdio, relay replay and STOP evidence, and the redaction and in-memory transfer model. Defaults remain nine supervisor tools, 4,399 bytes for the MCP result (4,433 for the full envelope), and zero injected context bytes across 16 normal hooks (10 empty outputs and six `{}`). Hosted export is absent. SQLite schema remains 36, the LIM-2529 spec is unchanged, and no runtime sender or route is wired to the proposed content capabilities. The stock smoke preflight refused without opt-in (exit 2) and with opt-in but no owner-approved isolated profile manifest (exit 1); both refusals preceded provider startup.
- **Live stock smoke (2026-12-03):** With owner-provisioned isolated profiles (stock Claude Code 2.1.336 on a claude.ai login, stock Codex CLI 0.171.0 on a ChatGPT login, each in its own private `HOME`), `ALIGN_PILOT1_LIVE_SMOKE=1 node scripts/test-pilot1-live-smoke.mjs` passed all five steps: fixed-child STOP confirmed by owned exit; the Codex model chose Claude and the Claude model chose Codex, each through a fixed localhost grant with a durable metadata-only result; a script-triggered review resumed the same Claude protocol session as attempt 2 in the same scratch directory; and a live Codex STOP sent the interrupt and ended `unconfirmed` with no stopped result. Before this run, Codex answered `retain_local` to the original docs-typo routing prompt in 4 of 4 probes, so the prompt now states the workstream's second-reviewer policy; `retain_local` still fails the smoke. On macOS the Claude profile needs its own keychain under its `HOME`, or the login cannot be saved. After the prompt change, typecheck and the 305 supervision and coordination checks passed again.
- **Open gates:** No live process-tree STOP scope was established for a stock provider; Codex STOP stays `unconfirmed` by design. Do not fall back to personal profiles for the smoke. Actual hosting, Ubuntu 24/Node 24, and LitAI remain unverified. The [content proposal](../../PILOT1_CONTENT_TRANSFER_PROPOSAL.md) remains default off and requires founder ratification and Sean's server review before production implementation. The local fixtures and in-memory model are not evidence of real browser transfer consent, durable transfer transactions, or permission to export. Keep cutover and activation separate.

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
- [x] SPEC-002: Record deferred protocol and production behaviors in the MCP spec and the [v3 release review packet](../v3-review/v3-release-review-packet.md).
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

**Open gates:** No live Codex/provider, actual harness hook install, profile edits, real content transfer, push or deployment. No rendered desktop/mobile consent review, shared end-to-end relay flow, live STOP, OS containment or Linux runtime verification; inventory and metering remain fixture evidence, not containment or billing. Trusted issuer and real subagent interception, origin redaction and preview (including Claude Web), real transfer/provider authorization and isolation, owner ceilings, RELAY-05 database backstops, and SPEC-001 hosted schema rollout/rollback remain open. Sean's pre-build review, renewed founder ratification, independent review, full release checks and separate activation decisions remain required; see the [v3 release review packet](../v3-review/v3-release-review-packet.md). `litai` was not on `PATH`: no LitAI receipt, marker update, or external peer survey was performed. This record does not approve live activation, a hosted migration, or release.

**Relay fixture follow-up:** Viewer transitions cancel undelivered fixture requests and void their unconsumed grants in the affected workspace, even with the relay off; delivered rows are not recalled. Claim, acknowledge, and handback require the caller's exact target session and epoch. The patched loopback checks cover both participant roles, re-promotion without revival, fresh explicit authority, missing and mismatched bindings, refusal after expiry and startup retention, and the nine-tool default catalog. Schema 37 and the hosted/default-off policies are unchanged. See the [real-transfer pre-build questions](../v3-review/v3-sean-prebuild-review.md); fixture evidence does not authorize real transfer.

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

**Activation and review remain open.** The native hook was staged only: tests touched disposable profiles and invoked the Go shim directly, not a real harness profile or `PreToolUse` interceptor. No trusted issuer, authenticated invocation binding, empty-stdout behavior in the harness, or actual spawn interception/coexistence was demonstrated. Codex containment reports unavailable; the integration suite did not launch a backend or repeat the lane's unsuccessful OS probe. The exact-byte provider-grant verifier remains disconnected, with only in-process fixture authority for expiry, revocation, and atomic single use; no production issuer or live provider was wired, and `synthetic_codex` remains selected. No rendered desktop/mobile consent review, live STOP, Linux containment, real-content transfer, external packet send, push, or deployment occurred. Origin/redaction/preview (including Claude Web), real transfer and provider authorization, owner ceilings and revocation, RELAY-05 database backstops, and SPEC-001 hosted rollout/rollback remain open. The [Sean pre-build draft](../v3-review/v3-sean-prebuild-review.md) remains local; Sean's review, renewed ratification, independent release checks, and separate activation decisions are still required.

#### Align v3 harness-native Wave 3: integrate the offline walkthroughs

Keep the candidate default-off. Compose the independently reviewed confirmation, lease, broker and generated harness adapter on fixed fixtures. Check walkthroughs A–E, distinguishing the relay Pause/Goal model from existing production-shaped loopback bridge evidence. No new runtime routes, signing chain, native implementation, real provider, or activation follows from this rehearsal.

**Observed walkthrough transcripts.** These are sequences asserted by tests against fixed generated inputs, not transcripts from real harnesses or users. The [proposed conversations](../../design/v3-magic-ux-flows.md) are a separate design artifact.

| Walkthrough | Observed sequence | Surface and limits |
| --- | --- | --- |
| A — second opinion, no Goal | `prepared` → confirmation requested → turn refused before review approval, and again before separate egress approval → two `result_used` statuses → third turn `scope_unavailable`. Each turn uses a different exact redacted digest and a fresh outbound grant; the prior grant cannot authorize the next turn. A separate issuer approves each result for the local sink; receipt stays at turn 2 and exposes status, not the result. | In-process conversation composition (`components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/harness-native-e2e.test.ts`, L162): same bound snapshot/thread, independent two-turn lease limit, simulated dispatch. No tools, checkout access, real account or spawned reviewer. |
| B — Claude Web | `unverified_origin` → `no_receipt`; no prepare call reaches the core and no lease is staged. | In-process conversation composition (`components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/harness-native-e2e.test.ts`, L186): refusal only. No sanctioned origin/export or alternate route was demonstrated. |
| C — send one note, no Goal | `pending_consent` before and after the first decision → `accepted_awaiting_payload` after both decisions → exact one-time redemption → `queued` → bound claim → `delivered` → explicit local fixture review → `completed`. Both author-first and recipient-first orderings run. Withdrawal/claim has a single terminal outcome; delivery is not recalled. | Existing bridge over loopback (`components/legacy-project-wrapper/implementation/scripts/test-v3-bridge-e2e.mjs`, L45) and relay consent on loopback (`components/legacy-project-wrapper/implementation/scripts/test-v3-relay-consent.mjs`, L192), isolated Test-IDP on a cached build. Browser-authenticated HTTP responses, not rendered/browser UX or native decisions. Inert fixtures, no recipient execution. Sender cancel **before** proposal submission remains a design case, distinct from tested withdrawal of an existing proposal. |
| D — matching Goal receipt rule | Recipient creates a separate rule within owner ceilings → matching request gets receipt authority, but still needs author approval and separate redemption → changed Goal eligibility invalidates queued work. Mismatches and out-of-ceiling rules confer no authority; a fresh eligible item can use explicit acceptance instead. | Disposable SQLite proof (`components/legacy-project-wrapper/implementation/scripts/test-v3-relay-pause-proof.mjs`, L178) only for **Goal-scoped** behavior. The existing loopback standing-rule check is separate; it does not implement the proposed Goal rule, authorize execution, or approve a send. |
| E — pause, recover, or stop | Pause holds pending, accepted and queued unclaimed items without extending deadlines. Unknown response means shared Pause is unknown; withdrawal still works and claimed copies are not recalled. Resume permits new items; revisiting a held item requires fresh confirmation and independent current authority before a new grant. Separately, cancel/drift blocks simulated dispatch; withheld result yields safe local fallback; uncertain dispatch stays `unknown` with no blind retry; end review does not report runtime STOP verified. | SQLite Pause/Resume model (`components/legacy-project-wrapper/implementation/scripts/test-v3-relay-pause-proof.mjs`, L99), model ordering checks (`components/legacy-project-wrapper/implementation/scripts/test-v3-relay-pause-proof.mjs`, L236) and in-process conversation composition (`components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/harness-native-e2e.test.ts`, L195). No shared Pause/Resume HTTP route or real owned-runtime STOP in this wave. |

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

- **P2 — open real-content gate:** The existing relay fixture (`components/legacy-project-wrapper/implementation/scripts/test-v3-relay-consent.mjs`, L163-L169) supplies the recipient an exact synthetic digest before the author decision, and the UI source also surfaces byte counts/identifiers. Loopback does not establish the proposed content-free pre-author envelope or sender-preview Cancel. Do not authorize real-content transfer on this evidence.
- **P3 — fixture copy:** Pause closes the local review (`components/legacy-project-wrapper/implementation/packages/align-agent/src/supervision/harness/fixture-conversation.ts`, L130-L135) without making clear that Resume will not reopen its turns. The scope refusal blocks the turn but does not distinguish cap exhaustion from a changed target.
- **P3 — packaging:** Fixture modules are **unwired**, not necessarily absent from build output. Agent TypeScript includes `src` and the package lists `dist`; inspect the packaged artifact separately if absence is a release requirement.

These receipts are not clearance for release or activation. C remains existing loopback only; D Goal and E shared Pause/Resume remain model only. No real/durable approvals, native/OS authority, provider dispatch, real origin or content handling, cloud result return, whole-runtime STOP, runtime wiring, or schema changes were demonstrated or added. CX-01/CX-02, RELAY-05, SPEC-001, experience/origin and release checks, Sean/founder review, and renewed ratification remain open.

##### Rehearsal stack: separate macOS, Colima and spawned MCP evidence

Local branch `mvp/v3-rehearsal-stack` pins the harness-native baseline `87cc4df9a01adcd1839088cee1f1364b1056e1c3` and freezes the checked stack at `7f9a46282ddc37d3af90288fda6534c7046651c3` before this roadmap receipt. Applied the four pinned lanes in order: review pack (`e3d27b1d`), macOS (`a3743b71`), Colima (`fcbaf7fd`), and MCP stdio (`5fad5ca4`). The [experience critique](../v3-review/v3-harness-native-critique.md) and [pinned review packet](../../roadmap/v3-pinned-review-packet.md) are local review drafts, not implementation or approval. They distinguish local review from egress and official Codex client OAuth from a sanctioned independent broker contract; the P2 pre-author digest/byte-count and sender-preview Cancel gaps remain open.

| Integration check | Result and limit |
| --- | --- |
| Standalone macOS rehearsal (`components/legacy-project-wrapper/implementation/packages/align-agent/native/align-confirm-ux-rehearsal/README.md`): `swift build --scratch-path "$scratch"` | Passed on macOS 26.6.2 arm64, Apple Swift 6.3.3 CLT, using disposable local scratch. Six fixed fields, explicit rehearsal warning, Cancel default and in-memory-only actions. No Swift tests rerun: the lane's two `swift test` attempts failed at `no such module 'XCTest'`; its one alternate `swift test --enable-swift-testing --disable-xctest` attempt failed at `no such module 'Testing'`. **0/7 executed**. No rendered, keyboard/focus, accessibility, user-presence or approval evidence. |
| Agent: `node_modules/.bin/tsc -p tsconfig.json --noEmit`; `npm run build` | Both passed on Node 26.3.0 and TypeScript 7.0.2, from an isolated archive with a copied cached toolchain, no installs. |
| Colima fixture (`components/legacy-project-wrapper/implementation/packages/align-agent/native/codex-sandbox-rehearsal/README.md`): `ALIGN_COLIMA_REHEARSAL=1 node --test test/supervision/rehearsal/colima-synthetic-run.test.mjs` | **33/33**, zero failures/skips: 32 offline checks plus one real local smoke. Docker CLI 29.5.0 / existing Colima Engine 29.2.1, `DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`, `DOCKER_CONTEXT` unset; pinned cached Linux arm64 image, no pulls. Observed inspected fixed-message start, synthetic read and `EROFS` results, non-root UID/GID, no capabilities, `NoNewPrivs`, loopback-only interfaces/no non-loopback routes, clean exit and exact owned container removal. No network connection was attempted. The receipt explicitly keeps `liveCodexStop: unconfirmed`; this is not general isolation or real Codex lifecycle proof. |
| Spawned MCP stdio fixture (`components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/rehearsal/stdio-review.md`): `node --test --test-timeout=15000 test/supervision/stdio-review-rehearsal.test.ts` | **8/8**, zero failures/skips. Real Node subprocess and bounded JSON-RPC over stdin/stdout, one closed test tool, separate parent IPC for synthetic decisions and per-turn exact grants. Exercises the two-turn cap, Cancel, drift, End revocation, Claude Web/cloud-return refusal, and modeled Pause/Resume/Withdraw. No SDK interoperability, real harness registration, real consent or verified STOP. No MCP tool invokes Colima or derives authority from its receipt. |
| Prior fresh Next build, baseline evidence only | Reported **16/16** for the baseline build; not rerun or counted as a check of this stack. Prior baseline and lane counts are not additive to this run. |

**Boundaries and cleanup.** The stack adds only two review documents, two standalone native fixture directories, and agent tests/test helpers. Runtime catalog, routes, exports, entrypoints, migrations, packaging declarations and the governing transfer authorization specification (`specs/align/transfer-authorization.md`) are unchanged from the baseline. The built agent's `npm pack --offline --dry-run --ignore-scripts --json` listed 188 files; none is a new native or spawned/Colima rehearsal fixture. Eight pre-existing `src` fixture-named files still appear in `dist`; disconnected does not mean absent from all artifacts. The unchanged hosted Docker context allowlist and `COPY` steps exclude the local agent package; no hosted image was built. Whitespace and clean checkout checks passed; no non-integration ref changed. Disposable build and Docker client scratch were removed, and the fixture-label query showed no remaining containers. `litai` was not on `PATH`; no formal LitAI receipt or external peer survey ran.

###### Independent closeout on the pinned synthetic stack

**Independent verification (swarm receipt #422).** The reviewer ran from a disposable `git archive` of exact code `7f9a46282ddc37d3af90288fda6534c7046651c3`, not the roadmap tip. Swift build passed on macOS 26.6.2 arm64 / Apple Swift 6.3.3 CLT; **0/7 Swift tests executed**, with no retry after the test-module blockers above. Opted-in local Colima passed **33/33** (32 offline checks, one smoke); spawned MCP stdio passed **8/8**. Both Node suites had zero failures or skips; do not add these rerun counts to the integration results. The local independent verification report and run log (retained off-repo) back receipt #422. The scoped container query was empty before and after; the reviewer removed owned scratch and verified the shared worktree and protected refs. The built package listing above remains integration evidence, not an independent pack rerun. No further build or tests ran for the roadmap closeout.

- **P0/P1 — no regression found in the synthetic delta.** The reviewer verified the non-authorizing Swift model, separate Colima and MCP paths, closed fixture IPC with exact grants and no Goal, and unchanged production wiring, packaging declarations and governing spec.
- **P1 — production proof and authorization remain open.** No real harness registration or SDK interoperability, trusted OS consent or containment, whole-runtime STOP (`liveCodexStop: unconfirmed`), sanctioned live provider broker, or authoritative relay ordering/delivery/recovery was demonstrated.
- **P2 — Swift and real-content evidence gaps.** Run all seven authored Swift tests on a toolchain with the test framework. Rendering, keyboard/focus, accessibility and user presence still need separate verification. Pre-author digest/byte-count disclosure and sender-preview Cancel remain open; a fixture Cancel is not proof of cancellation before anything is sent remotely.
- **P3 — framing coverage.** The child framing checks (`components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/rehearsal/stdio-review-child.ts`, L74-L91) bound size/count and reject incomplete EOF; the focused tests do not directly assert those exits. This is closed-profile coverage, not MCP robustness or conformance evidence.

**Next gate:** Disposition the [pinned review packet](../../roadmap/v3-pinned-review-packet.md) and obtain formal Sean server-half disposition, renewed founder ratification and separate explicit authorization before any production-capable build. OS channel, lease versus exact grants, provider CX-01/CX-02, relay ordering/RELAY-05 and SPEC-001 rollout/rollback remain open; rendered/origin/release evidence and the Swift checks above are separate gates. No live credentials, real content, profile changes, provider/hosted calls, push, deployment or activation. ALIGN-005 stays open.

##### December 4 local integration candidate: fixture authority and schema-36 startup

**Scope and pin.** The [December 4 decision record](../../roadmap/v3-pinned-review-packet.md#december-4-2026-decision-record) and LIM-2529 amendment (`specs/align/transfer-authorization.md`) supersede that rehearsal checkpoint for the approved *local-only* build. The branch `mvp/v3-production-local` started at ratification `56b05c15fbbdc26603c5d0752e8974e68e330a4e`; it cherry-picked OS `afb80afecb5b9b07fcc8cf934041a567df8e6ac6`, broker `9924b2f447ef1c18c39e7985cffbd3402441818d`, relay/startup `495c5f19a356693cbaf12d8de82d07c25e65a2af` and harness `c0e346ca3d6f0b10da98c27d9adbdd34c9eb1616`, in that order, with matching stable patch IDs. Code froze at `1103c187c84f1f9d1186ad8541543bca68a185e9`; this evidence is separate from the code. Neither the amendment nor the implementation has independent approval by virtue of the prior disposition.

The new E2E test (`components/legacy-project-wrapper/implementation/packages/align-agent/test/supervision/v3-local-stack.test.ts`) drives a spawned JSON-RPC stdio child listing only inert `align_review_prepare` and metadata-only `align_review_poll`. The test parent alone invokes the Swift read-only formatter/verifier, signs synthetic decisions with one disposable Ed25519 key, rechecks them using the fixture verifier, and applies distinct lease and author decisions to the SQLite model. Separate disposable keys issue exact dispatch and private local result grants. The owned numeric-loopback OpenAI Responses mock sees only the exact redacted synthetic bytes, and polling receives only scoped enums/revisions via parent-pushed IPC. The tests cover a completed and separately redeemed review, an uncertain send without resending, and Cancel with no dispatch. No relay status is fabricated; disposable relay tests run separately. This exercises neither a real OS decision nor an approved authority channel, product registration, MCP SDK interoperability, or real provider traffic.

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

**Release blocker and open authority proofs.** The unchanged admin CLI (`components/legacy-project-wrapper/implementation/scripts/align-admin.mjs`, L157-L165) refuses versions other than the catalog version 37 (`components/legacy-project-wrapper/implementation/lib/v2/core.mts`, L20-L22), so it would refuse the observed capped schema-36 database (#447/#451; source inspection only, CLI not run). Do not change the cap or route flags to satisfy the operator script; agree on explicit compatibility before release. Mixed-version/hosted storage lifecycle and the full server release suite remain unverified. Still needed: independent dated review of the new amendment and candidate, trusted native invocation/identity, protected informed Cancel/accessibility, exact on-origin preview and real-content redaction, sanctioned dedicated account/model/terms and CX-01/CX-02 sole egress/current dispatch and crash-safe result-use, containment/STOP, any approved relay envelope/exact claim and recovery protocol, and separately authorized hosted rollout/rollback and exact packaging evidence. Cloud return and Claude Web remain unavailable. No provisioner, real credentials/content, provider, OAuth or profile action, hosted environment change, push, release or activation. ALIGN-005 stays open.

**Refs and cleanup.** `main`, `origin/main`, `mvp/v3-rehearsal-stack`, and all five `v3p/*` source refs individually match their baseline pins; the all-other-ref and worktree registration snapshots match. Removed only owned `.next`, `next-env.d.ts`, cloned dependencies, `dist` and disposable test/home/build scratch; clean including ignored files. Whitespace and five local links/anchors checked. `litai` was not on `PATH`; no formal LitAI receipt or external peer survey. The integration used pinned local peer commits only.

###### Independent closeout: focused checks passed, full agent suite still open

**Pins and receipts.** [Integration receipt #459](#december-4-local-integration-candidate-fixture-authority-and-schema-36-startup) records the original run on exact code `1103c187c84f1f9d1186ad8541543bca68a185e9`, based on ratification `56b05c15fbbdc26603c5d0752e8974e68e330a4e`; `47c3b0722de1ebed5e929bcb6a4329800f18c031` records it without changing that code. The independent verification report (#462, #464) checks those exact pins. It confirms that the amendment reflects the recorded December 4 decisions; neither that check nor the local tests authorize a live path or release.

- **Scoped independent passes (#462):** Swift build and binary-backed Node **25/25** (including **3/3** spawned E2E), agent package/fixture type checks and build, offline Next **59/59** static-generation entries plus server type check, loopback bridge/consent/Pause/RELAY-05/SPEC-001 **33/33**, and unchanged local migration **1/1**. No P0/P1 code regression was identified in these completed checks. No Swift test suite, rendered UI, Colima smoke, or independent package run. Counts overlap the integration run; do not add them.
- **Full agent suite not independently verified:** #459 recorded **1,248/1,260** passed in integration (9 skips, 3 TODOs, no failures). In the first independent `npm test` (#462), **1,244/1,260** passed (4 failures, 9 skips, 3 TODOs): three unchanged tests unexpectedly discovered verifier-conversation metadata with scratch under harness app data; a fourth unchanged fold assertion was not attributed to that cause. This is not synthetic-only full-suite evidence. The one authorized exact-pin rerun outside harness app data (#464, count-only task-132 receipt) recorded **1,239/1,260** passed, **one unidentified supervision failure**, **17 skips** (including 8 without the Swift helper binary), and **3 TODOs**. The failing assertion cannot be identified from the retained receipt or attributed to any earlier failure. No further attempt. **Follow-up:** identify and resolve or disposition the supervision failure on a separately authorized fixture-only runner outside harness discovery paths, with the local helper and sanitized failure evidence; obtain a complete independent default-suite receipt before claiming that gate.

**Release blockers and unresolved proofs.** The source-only admin CLI comparison (#447/#451) still shows that the CLI requires catalog schema 37 and would reject capped schema 36. The verifier also found that the unchanged runtime Docker COPY (`components/legacy-project-wrapper/implementation/Dockerfile`, L29-L33) omits the direct `excerpt-retention.mts` and transitive `v3-relay-retention.mts` imports of the shipped operator CLI (#462); exact-image behavior was not executed. Resolve operator compatibility and verify the exact image's admin functions and fixture footprint; broad local Next tracing names fixture sources without proving image inclusion or exclusion (#458). Live gates are unchanged: trusted OS invocation/identity, actual informed Cancel/accessibility and origin/redaction; sanctioned provider account/model/terms, sole egress, current dispatch and crash-safe result use; containment and whole-runtime STOP; approved relay envelope, claim and recovery; and separately authorized hosted rollout/rollback and storage compatibility. The focused stack proves one successful broker transfer per lease, not two successful successive transfers with fresh grants (#462). ALIGN-005 remains open. Independent scratch was removed. This closeout changes the roadmap only; no new tests, builds, code change, push, deployment or activation.

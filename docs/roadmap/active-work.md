# Active work

This file is the durable resumption queue for user-directed and discovered work. Before
implementation, follow `skills/agent/record-user-directed-work/SKILL.md`.
Keep detailed designs in focused roadmap documents and link them here.
Record release scope in the [release-goal manifest](release-goals.json); the release
gate cross-checks it against this queue.

Completed October-November 2026 items (including `DEPLOY-001` and all 30 closed v2.0.0/porting/preseed items) and historical `ALIGN-005` rehearsal sub-wave diaries are archived in [2026 Q4 completed items and Align v3 history](../history/roadmap/2026-q4-completed.md).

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

### [ ] INBOX-001: Review workspace decisions from Home

- **Owner:** Workspace Home
- **Direction:** Resume the most important decisions with their sources and next responsible person visible.
- **Scope:** A read-only brief over the existing ranked workspace list. Preserve permissions, explicit holds, due outcomes and partial-read warnings. No additional data collection.
- **Completion prerequisites:** none
- **Evidence:**
  - [x] Selection, conflicting states, partial coverage and links to the original reviews passed in `node --test scripts/test-decision-inbox.mjs`.
  - [ ] Exercise Home with a keyboard and a narrow viewport.

### [ ] ALIGN-003: Preserve consent and turn evidence through sync and upgrades

- **Priority:** P0
- **Owner:** Align local agent, workspace session sharing and limits
- **Direction:** Address the independent reviews of data sharing, local analysis, model limit checks and excerpts.
- **Conclusion:** Use the recorded turn for attribution and recheck current permission at dispatch and response. Preserve choices, deletion scope and supported prior records across upgrades (`ALIGN-002` completed and archived).
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Compare both reviews with the staged work and update the owning specifications; repair dispatch, attribution, upgrades, grants, counts, cleanup, and reader-facing wording.
  - [x] Merge integration verified on migration 35 (all 590 listener-free and domain checks passed).
  - [ ] Exercise a full older-client downgrade, expiry of a second excerpt during a held writer, and stale revoke through the browser (API coverage already passes).
- **Evidence:**
  - [x] Node 24 full suite passed 2,291 checks (0 failures); spec validation passed.

### [ ] LIM-2528: Check limits with a decision model and share selected excerpts

- **Priority:** P0
- **Owner:** Align local agent, workspace policy and Sessions
- **Direction:** Add a model check of completed turns and deliberate sharing of selected session text.
- **Conclusion:** Use existing sharing tiers and turn-bound goals; require separate machine consent, fresh workspace permission, and explicit confirmation of each excerpt (schema 34).
- **Depends on:** LIM-2526 and LIM-2527
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify and implement local model checks, named-reader excerpts, ADR 0008, and nine independent review fixes (veto boundary, final reply selection, ordered consent, preview escaping, secure deletion, and schema 33-to-34 upgrade).
  - [ ] Verify live provider authentication, retention, and quiet-machine serial hook latency.
- **Evidence:**
  - [x] Node 24 full suite passed 2,251 checks (0 failures); spec validation passed.

### [ ] LIM-2527: Suggest a goal for a session

- **Priority:** P0
- **Owner:** Align local agent, binding provenance and session data boundary
- **Direction:** Offer a bindable goal from local rules, the existing session, or a decision provider; let the person confirm, choose another goal, or dismiss.
- **Conclusion:** Keep suggestions and feedback on the machine (schema 33); carry only the confirmed goal and origin through the normal binding path.
- **Completion prerequisites:** LIM-2526
- **Implementation:**
  - [x] Specify and implement all three suggestion paths, local feedback, provenance, and schema 33 migration.
  - [ ] Verify live provider / harness fork pinning and quiet-host serial hook latency.
- **Evidence:**
  - [x] Node 24 full suite passed 2,228 checks (0 failures); spec validation passed.

### [ ] ALIGN-001: LIM-2527 review fixes. Protect suggestion inputs and confirmation

- **Priority:** P0
- **Owner:** Align local agent, workspace sharing restrictions and launch review
- **Direction:** Resolve all nine findings from the independent packet review and diagnose the intermittent expectations drawer timeout.
- **Conclusion:** Refresh permission at the point of use, require consent to the owner-configured recipient, and preserve the turn and preview acted on.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify, test, and fix all nine review findings and the clipped confirmation on 390x600 screens.
  - [ ] Identify the trigger of the earlier intermittent 390x844 expectations drawer timeout (instrumented runs passed).
- **Evidence:**
  - [x] Node 24 suite passed 2,117 checks (0 failures); spec validation passed.

### [ ] LIM-2526: Keep session analysis on the machine by default

- **Priority:** P0
- **Owner:** Align local agent, workspace sharing policy and trust copy
- **Direction:** Specify proposed data tiers and build local session analysis and limit checks.
- **Conclusion:** Retain metadata-only sharing by default (schema 32). Run bounded local analysis after sync releases its lock; require explicit consent and workspace permission before derived findings leave.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify and implement schema 32, sharing controls, local analysis, previews, privacy tests, and all ten review fixes.
  - [ ] Connect stable finding IDs to owner-question and work-record routes once those routes land.
- **Evidence:**
  - [x] Node 24 full suite passed 2,105 checks (0 failures); spec validation passed.

### [ ] LIM-2522: Show earlier decisions on the same goal items

- **Priority:** P0
- **Owner:** Align change requests, their web review controls and decision records
- **Direction:** Show people earlier decisions on the items they are proposing to change or deciding on.
- **Conclusion:** Match stored revisions by element ID on the same goal (schema 29) and apply existing request read policy.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify, index, and test revision precedent matching, shifted-version migration 29, and 390 px review controls.
  - [ ] Complete quiet-host serial latency verification.
- **Evidence:**
  - [x] Node 24 full suite passed 2,074 checks (0 failures); spec validation passed.

### [ ] CONTEXT-001: Show the context Align adds to each session

- **Priority:** P0
- **Owner:** `specs/align/local-agent.md` and the local agent package
- **Direction:** Record exact returned character totals, addition counts, and last times per session, and show them in status and sessions.
- **Conclusion:** Keep counter storage outside shared hook state with bounded resumable 30-day retention (at most 500 paths examined and 100 files removed per sync pass) and capped 1 MiB lower-bound reads.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Complete all six review repairs (bounded resumable retention, denial parity, safe counter opens, dead fixture removal, unsupported-runtime silence, and bounded reads) with 393 passing listener-free checks.
  - [ ] Recheck whole-process serial hook latency on a quiet host and run listener-dependent suites against current state.

### [ ] SPEND-004: Current budgets and crossing information

- **Priority:** P0
- **Owner:** `specs/align/budgets.md`, `specs/align/local-agent.md`, `specs/align/interface.md`, `specs/align/directives.md` and retained implementation
- **Direction:** Refresh changed budgets on the next sync, refresh local figures after terminal reads, warn people during supported long turns, and show crossings on Spend and Home (migration 26).
- **Conclusion:** Use private change stamps on the existing directive response, keep hook reads local with saved server clock offsets, and compute burn outside write locks.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Specify, implement, and verify migration 26, lock-free crossing reads, clock-offset handling, and terminal refresh across budget domain and listener-free agent suites.
  - [ ] Verify quiet-host whole-hook serial latency and fresh listener-dependent server/browser/live-agent runs.

### [ ] SPEND-003: Team budgets and budget requests

- **Priority:** P0
- **Owner:** `specs/align/budgets.md` and the retained implementation
- **Direction:** Let a team set a monthly budget in list-price estimates, see burn and forecasts, and record budget requests with accountable person decisions.
- **Conclusion:** Budgets are per team and UTC month (schemas 24-25) and never stop work; terminal requests always wait for a person; no-goal spend uses captured home team attribution.
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Implement schemas 24-25, routes, Spend/Requests/Sessions/Home screens, `align budget` / `align budget request`, and 80/100 percent local hook notes.
  - [ ] Verify quiet-host serial hook latency and listener-dependent server/browser/live-agent checks.

<a id="adopt-002-native-literate-ai-rewrite"></a>

### [x] ADOPT-002: Native Literate AI rewrite (superseded / retired)

- **Priority:** P1 (retired)
- **Status:** Superseded. The Literate AI scaffolding directories (`components/`, `.literate/`, `flavors/`, `skills/`) were removed and Align continues directly on its native Next.js 16 + SQLite + `@liminal/align-agent` codebase with behavioral contracts in `specs/align/`. Kept here only as a historical breadcrumb for contributors.

### [ ] SPEND-001: AI spend tracking across sessions that need alignment

- **Priority:** P0
- **Owner:** repository root (`app/`, `lib/`, `packages/align-agent`: metering, spend, allocation)
- **Direction:** Prove with real Claude Code and Codex sessions that every request's tokens and list-price estimate land once under the right goal as sessions move across share, bind, alignment, switch-goal, hold, stop, goal close, re-share, and sign-out.
- **Conclusion:** Reconcile local ledger per session and epoch against server spend, allocation, MCP, and steering views to the micro-USD; confirm unshared usage never leaves the machine.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [ ] Add a spend tester and local-vs-server reconciliation script to the alignment E2E loop and fix any discrepancies with regression tests.

### [x] VERIFY-002: Investigate retained aggregate test-count reporting (superseded / retired)

- **Priority:** P2 (retired)
- **Status:** Superseded. The upstream Literate AI collector is no longer used; `npm test` (`scripts/test-all.sh`) and GitHub Actions (`app-tests.yml`) report aggregate pass/fail counts directly.

### [ ] ALIGN-004: Consolidate local supervision into the Align CLI

- **Priority:** P0
- **Owner:** Align local agent
- **Direction:** Port the standalone local supervision runtime (`align-local` v0.3.2) into the primary Align checkout and support it through the existing CLI.
- **Conclusion:** Ship one built agent with opt-in local supervision (`align supervise`), preserving workspace pairing and supervision ledgers independently.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Port observation commands, installer lifecycle, local MCP registration, guardrails, steering, pause/resume, wake transports, custom adapters, passthrough/OTLP ingestion, and portable service fixtures.
  - [x] Verify on macOS (full application gate passed 2,831 checks on Node 24; offline packed CLI verified).
  - [ ] Rerun and confirm the Linux CI app gate.

<a id="align-005-rehearse-pilot-1-coordination-without-activating-it"></a>

### [ ] ALIGN-005: Rehearse Pilot 1 coordination without activating it

- **Priority:** P0
- **Owner:** Local bridge, Align v3 local agent, and workspace control plane
- **Authority & companion docs:**
  - [Gate 0 audit](../GATE0_AUDIT.md) and [Pilot 1 content transfer proposal](../PILOT1_CONTENT_TRANSFER_PROPOSAL.md)
  - [MVP v3 local coordination contract](local-mvp-v3-contract.md) and [Align v3 pinned pre-build decision packet](v3-pinned-review-packet.md)
  - Align v3 design pack: [harness-native UX](../design/v3-harness-native-ux.md), [conversation walkthroughs](../design/v3-magic-ux-flows.md), [UX-to-contract map](../design/v3-ux-to-contract-map.md), and [ecosystem architecture](../design/v3-ecosystem-architecture.md)
  - Governing specifications: `specs/align/transfer-authorization.md`, `specs/align/local-agent.md`, and `specs/align/mcp.md`
  - Historical Waves 1-4 and Dec 3-4 rehearsal receipts: [2026 Q4 completed items and Align v3 history](../history/roadmap/2026-q4-completed.md#historical-align-005-rehearsal-sub-waves-dec-3-4-2026) and archived review packets under `docs/history/v3-review/`
- **Depends on:** none
- **Completion prerequisites:** none

#### Current status: Align v3 live path build & hardening pass (Dec 4-6, 2026)

- **Live path implementation (`packages/align-agent/src/supervision/v3/`, `/api/v2/v3/relay/`, migration 38):**
  - [x] Admin CLI accepts schemas 36 through 38 (`STABLE_SCHEMA_VERSION` through `SCHEMA_VERSION`); runtime Docker image copies all admin CLI transitive imports; agent tests run with hermetic home guards (`test/hermetic.ts`).
  - [x] M1 (real review over live transport), M2 (real change in sealed container applied and recorded), M3 (two-person cross-owner relay with real `align login` and loopback server), and M4 (`align v3 on` with Secure Enclave helper, live key check, container image, and daemon stdio shim) completed locally.
  - [x] First-build security and reliability review gaps closed: approval IDs commit to exact scope/request/key fingerprint; `align v3 on` and `align v3 resume` require interactive approval windows; hook clients enforce the three fixed deny rules independently; deny-listed files cannot leak via git diffs or cache; snapshot packing and diffing optimized; plain-clone and Linux portability fixes folded.
  - [x] Hardening pass and branch unification (`agent/v3-deep-fixes`, commits `f8fd31dc` through `68bd2150`): closed audit findings across snapshot/diff/change/landing/runner/redactor, authority/Swift helper/CLI/gate/MCP/packaging, and relay/server/retention; folded lost-answer and late-arrival relay upload reconciliation (`e16e87b6`); merged remote `main` commit `e8123ae7` cleanly into `specs/align/transfer-authorization.md` (`582b4f86`). Migration 37 and `lib/v2/db.ts` preserved.
  - [x] December 6 full-build review fixes ported onto unwrapped `main` (from commits `34f21250` and `752d8222`): 86 of 92 findings held across seven areas (81 fixed with regression tests, 1 needed no change, 4 waiting on product decisions plus the replaced-key one-time-answer question, all listed in `specs/align/transfer-authorization.md`). Server/relay fixes cover ending one rule without voiding unrelated grants, revoking open one-time decisions signed by a replaced approval key, workspace soft-delete ending relay rules and accounts, former-member relay pseudonymisation, drained multi-batch retention, six-times escaped upload body sizing, `held_by_other` release clarity in `app/app/relay/view.tsx`, and deadline payload expiry. Live-provider fixes report costs to the millionth of a dollar (never printing a non-zero cost as `$0.00`) and allow five seconds per host address inside the 30-second connect deadline.
- **Verification evidence (at `582b4f86` / `68bd2150`):**
  - Swift helper release self-test: 175 passed, 0 failed.
  - macOS `bash scripts/test-all.sh` (`ALIGN_V3_RUNNER_REQUIRED=1`, Colima Docker): all 17 steps passed (3,500 passed, 0 failed).
  - Fresh shallow-clone 2-CPU Linux container (`node:24-bookworm-slim`, Node v24.23.0): all build, lint, syntax, server, relay, hosted-coordination, and `align-agent` suites passed.
- **Open gates:**
  - [ ] SPEC-001: Decide hosted schema 37/38 rollout and rollback posture (hosted startup currently remains capped at schema 36; relay hard-off on hosted).
  - [x] SPEC-003 (superseded / retired): `litai` scaffolding was removed; spec and doc validation now runs through `node scripts/check-docs.mjs` and `npm test`.
  - [ ] Run the full acceptance checks twice from a clean clone.
  - [ ] Complete live interactive Mac verification: approval window answered in a coding app session, end-to-end latency against the 500 ms target on large repos, Antigravity shell-launch hook denial behavior, per-app tool call timeouts/working directories, and rendered browser relay pages.
  - [ ] Resolve whether `align v3` opens the approval window before sizing large uncommitted diffs to hold under 500 ms on any repo size, and review the three `test/share-yes-metadata.test.ts` TODO items.

### [ ] ONBOARD-001: Wave 1 quickstart, README parity, and product screenshot automation

- **Priority:** P0
- **Owner:** Onboarding scripts, README / i18n docs, and docs hygiene gate
- **Direction:** Eliminate first-60-seconds local setup friction and keep all 14 READMEs (`README.md` + 13 `docs/i18n/README.*.md` files) accurate and CI-checked.
- **Conclusion:** Ship a zero-dependency `npm run quickstart` launcher (`scripts/quickstart.mjs`), automated dark/light PNG capture (`scripts/capture-readme-assets.mjs`), synced Quick Start instructions (`cd ~/.align-app`, `npm run quickstart`, and installed `align` CLI commands) across all 14 READMEs, and drift guards in `scripts/check-docs.mjs`.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] Added `npm run quickstart` (`scripts/quickstart.mjs`) to verify Node 24+, ensure dependencies and `packages/align-agent/dist/cli.js` are built, boot local mode, extract the prefilled sign-in URL (`next=/app?sample=1`), and open the browser when interactive.
  - [x] Added `scripts/capture-readme-assets.mjs` (`puppeteer-core`) to capture 2x dark and light PNG previews of `/`, Northstar proposals, and Teammate Inbox against a running local server.
  - [x] Fixed missing `cd ~/.align-app`, synced the 7 drifted `docs/i18n/` locales off raw `node dist/cli.js` onto `align login` / `align install` / `align on`, removed the premature `api.star-history.com` chart block from all 14 READMEs, and enforced all guards in `scripts/check-docs.mjs`.
  - [x] Captured and committed real 2x dark and light `docs/assets/preview-landing-*.png` and `docs/assets/preview-inbox-*.png` product screenshots embedded in `README.md`.
  - [ ] Consider re-enabling a Star History chart once the repository passes 200 GitHub stars.

### [ ] ALIGN-V4-001: Align v4 multiplayer control plane, Phase A Align Cloud, and Phase B traction gate

- **Priority:** P0
- **Owner:** Align local agent, web app, server schema 39, distribution, and Align Cloud operations
- **Direction:** Unify Align into one local-first multiplayer control plane across five coding harnesses, ship attested `agent-v0.3.0` distribution and Phase A Align Cloud readiness, and gate Phase B Postgres/billing work on real external team traction.
- **Conclusion:** Waves 1 through 4A and Phase A Cloud readiness are complete on schema 39 (migrations `1..38` untouched). Phase B multi-machine scaling stays deferred until Align Cloud reaches at least 20 active external teams.
- **Depends on:** none
- **Completion prerequisites:** none
- **Implementation:**
  - [x] **Wave 1 (schema 38):** Mode-aware local defaults (`isV3LiveRelayOn`, `defaultSchemaMax`, `mayCreateByEmailCode` under `ALIGN_CREATION=open`), public `/` interactive Northstar landing preview, 4-item daily-loop workspace navigation (`Inbox`, `Live Agents`, `Plan`, `Spend & Audit`), `npm run quickstart`, 14-README parity + drift guards, and unified read-only local CLI topology (`align status`, `align doctor`, `align start`, trimmed `align --help`).
  - [x] **Wave 2 (local v3 schema 3):** Multi-provider `ReviewProvider` broker (OpenAI, Anthropic, and SSRF-hardened OpenAI-compatible/local endpoints over direct `node:https` preserving post-TLS `beforeWrite` receipts), Tier 1 zero-Docker `patch_worktree` sandbox + `align undo`, and non-blocking multi-provider `align on`.
  - [x] **Wave 3 (schema 39):** Atomic Migration 39 (`lib/v2/migrations/m39.mts`), 5-harness `HarnessAdapter` hot/cold control plane (Claude Code, Codex, Antigravity, Cursor, Gemini CLI + OpenCode), cross-OS approval helpers (`touch-id`, `passkey`, `software-key` TTY with strict non-conflation), zero-bytes-at-rest `/app/h/<token>` handoff invites + `align ask` + `align sent --share-card`, and honest enforcement/unmetered-spend UI badges.
  - [x] **Wave 4 Lane 4A (distribution):** Attested `agent-v0.3.0` release packaging (`@liminal/align-agent`, universal macOS Touch ID helper, Homebrew tap formula, and `--cli-only` installer fast path).
  - [x] **Wave 4 Lane 4B (Phase A Cloud docs & screenshots):** Updated `fly.toml` configuration (`ALIGN_V3_RELAY=1`, `ALIGN_SCHEMA_MAX=39`, `cpus=2`, `memory=4gb`, `soft_limit=700`, `hard_limit=1000`), added the Phase A Align Cloud runbook and Litestream WAL backup guidance to `docs/HOSTING.md`, captured 2x dark/light landing and Teammate Inbox screenshots in `docs/assets/`, and updated `README.md`.
  - [ ] **Wave 4 Lane 4B live deploy (pending):** Execute the live Fly.io deployment (`fly deploy`) with the updated `fly.toml`, verify live HTTPS health checks, volume snapshots, and Phase A Align Cloud smoke tests in production.
  - [ ] **Phase B traction gate (>=20 active external teams):** Only after Phase A Align Cloud reaches at least 20 active external teams, start Phase B: async `lib/v2/store/` Postgres driver (`SAVEPOINT` foresight, `LISTEN/NOTIFY` SSE fan-out), Migration 40 (`v2_workspace_plans`, `v2_billing_events`, `v2_oauth_clients`), Stripe Free/Team/Enterprise billing, and the GitHub App PR Receipt Bot (updating `docs/trust/subprocessors.md` in the same PR as any new external host).

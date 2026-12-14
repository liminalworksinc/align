# Project guide

[Align README](../README.md) · [README translations](i18n/) · [Getting started](user/getting-started.md) · [`align` CLI guide](../packages/align-agent/README.md)

Align keeps your team and your coding apps aligned with the approved plan. Team and company goals carry immutable versions, explicit approval sets, and decision records on **Goal proposals** (`/app/w/<ws>/requests`), while the local `align` CLI delivers launched goal changes into running Claude Code, Codex, Antigravity, Cursor, Gemini CLI, and OpenCode sessions, meters spend locally, and supports multi-provider BYOK reviews, zero-Docker and sealed-container undoable sandbox edits with macOS Touch ID or Linux/SSH Ed25519 TTY approval, and a **Teammate inbox** (`/app/inbox` and `/app/h/<token>`). Connected AI apps read goals and decision records through a read-only OAuth MCP server (`/api/mcp`).

Start with [getting started](user/getting-started.md) for local mode and hosted mode setup, CLI pairing, isolated reviews, and daily usage. If you already run a custom harness, see [evaluate an existing harness](user/evaluate-existing-harness.md) for an inspection-first path and a synthetic acceptance fixture.
See [active work](roadmap/active-work.md) for current development status and [archived 2026 Q4 completed work](history/roadmap/2026-q4-completed.md) for closed milestones.

## Operations, protocols, and trust

- [Operations and configuration](OPERATIONS.md): local mode settings, hosted mode (`HOSTED=1`), operator script, team budgets, and test suites
- [README translations](i18n/): internationalized Align READMEs in 14 languages
- [Hosting guide](HOSTING.md): Docker image, Fly.io deployment, volumes, and rollback
- [MCP setup](MCP.md): connecting AI apps via `/api/mcp` and `packages/align-connect`
- [Retention schedule](RETENTION.md): automated data purge and rollup rules
- [Allocation experiment](ALLOCATION_EXPERIMENT.md): agent-time target shares and steering
- [Wire contract (v2)](v2/WIRE.md): HTTP API contract used by the `align` CLI
- [Security and trust pack](trust/security-overview.md): security overview, [privacy policy](trust/privacy-policy.md), [subprocessors](trust/subprocessors.md), [DPA](trust/dpa.md), and [questionnaire](trust/questionnaire.md)
- [Archived v1 docs](archive/README.md): notes from the retired first prototype

## Specifications and design references

- Behavioral specifications: [`specs/align/`](../specs/align/spec.md)
- [Native rewrite program](roadmap/native-rewrite-program.md)
- [Local coordination contract](roadmap/local-mvp-v3-contract.md)
- [Pinned pre-build decision packet](roadmap/v3-pinned-review-packet.md)
- [Pilot 1 Gate 0 audit](GATE0_AUDIT.md) and [Pilot 1 content transfer proposal](PILOT1_CONTENT_TRANSFER_PROPOSAL.md)
- Coordination design pack: [coding-app UX](design/v3-harness-native-ux.md), [conversation walkthroughs](design/v3-magic-ux-flows.md), [UX-to-contract map](design/v3-ux-to-contract-map.md), and [ecosystem architecture](design/v3-ecosystem-architecture.md)
- Archived review packets: [Sean pre-build review](history/v3-review/v3-sean-prebuild-review.md), [release review packet](history/v3-review/v3-release-review-packet.md), [coding-app critique](history/v3-review/v3-harness-native-critique.md), and [historical HTML critique](history/v3-review/v3-design-critique.md)

## Decisions

- [Legacy project lift-and-shift decision](decisions/0001-legacy-project-lift-and-shift.md)
- [Native Literate AI rewrite decision](decisions/0002-native-literate-ai-rewrite.md)
- [Owner decisions, 2026-10-30 and 2026-10-31](decisions/0003-owner-decisions-v2.md)
- [Measure source and disclosure rules](decisions/0004-proposed-measure-sources.md)
- [Goal-list review and unbound usage](decisions/0005-goal-list-review.md)
- [Session data boundary](decisions/0006-session-data-boundary.md)
- [Consent for goal suggestions](decisions/0007-goal-suggestion-consent.md)
- [Model limit checks and deliberate excerpts](decisions/0008-limit-checks-and-excerpts.md)

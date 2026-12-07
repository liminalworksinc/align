# Project guide

Align keeps your team and your coding apps aligned with the approved plan. Team and company goals carry immutable versions, explicit approval sets, and decision records on **Goal proposals** (`/w/<ws>/requests`), while the local `align` CLI delivers launched goal changes into running Claude Code and Codex sessions, meters spend locally, and supports isolated Codex code reviews, undoable sandbox edits with macOS Touch ID approval, and a **Teammate inbox** (`/app/inbox`). Connected AI apps read goals and decision records through a read-only OAuth MCP server (`/api/mcp`).

Start with [getting started](user/getting-started.md) for local mode and hosted mode setup, CLI pairing, isolated reviews, and daily usage.
See [active work](roadmap/active-work.md) for current development status and [archived 2026 Q4 completed work](history/roadmap/2026-q4-completed.md) for closed milestones.

## Design and roadmap references

- [Native rewrite program](roadmap/native-rewrite-program.md)
- [Local coordination contract](roadmap/local-mvp-v3-contract.md)
- [Pinned pre-build decision packet](roadmap/v3-pinned-review-packet.md)
- [Pilot 1 Gate 0 audit](GATE0_AUDIT.md) and [Pilot 1 content transfer proposal](PILOT1_CONTENT_TRANSFER_PROPOSAL.md)
- Coordination design pack: [coding-app UX](design/v3-harness-native-ux.md), [conversation walkthroughs](design/v3-magic-ux-flows.md), [UX-to-contract map](design/v3-ux-to-contract-map.md), and [ecosystem architecture](design/v3-ecosystem-architecture.md)
- Archived review packets: [Sean pre-build review](history/v3-review/v3-sean-prebuild-review.md), [release review packet](history/v3-review/v3-release-review-packet.md), [coding-app critique](history/v3-review/v3-harness-native-critique.md), and [historical HTML critique](history/v3-review/v3-design-critique.md)

## Development

This project is built with [Literate AI](https://github.com/jordanhubbard/literate-ai). Specifications live in `specs/align/`.
The [framework flow](user/framework-flow.md) explains the specification-led lifecycle,
and the [project map](user/project-layout.md) identifies the authority for a change.

```mermaid
flowchart LR
    Spec[Component specification] --> Plan[Resolved plan]
    Flavor[Selected Flavors] --> Plan
    Parent[Exact repository ancestor DAG] --> Plan
    Default[Removable +make preference] -.-> Plan
    Skill[Exact skills] --> Plan
    Plan --> Generate[Disposable source]
    Generate --> Verify[Validate, build, and test]
```

See [readable specifications](user/specifications.md),
[models and generation](user/models-and-generation.md),
[private test matrices](user/test-matrix.md),
[security](user/security.md), [skill boundaries](architecture/skills.md), the
[authority learning loop](architecture/authority-learning-loop.md), the
[mission-specification map](architecture/mission-specification-composition.md), and the
[traceability rule](architecture/design-traceability.md) when those concerns apply.

Initialize from an organization or product repository with
`litai init PATH --from URL[#REVISION]`. Literate AI resolves every ancestor without
executing repository code, then records exact commits and inherited catalog provenance.
Use `litai update` to re-resolve that chain and `litai reparent URL|none` to review an
explicit parent change.

## Adoption decisions

- [Legacy project lift-and-shift decision](decisions/0001-legacy-project-lift-and-shift.md)
- [Native Literate AI rewrite decision](decisions/0002-native-literate-ai-rewrite.md)
- [Owner decisions, 2026-10-30 and 2026-10-31](decisions/0003-owner-decisions-v2.md)
- [Measure source and disclosure rules](decisions/0004-proposed-measure-sources.md)
- [Goal-list review and unbound usage](decisions/0005-goal-list-review.md)
- [Session data boundary](decisions/0006-session-data-boundary.md)
- [Consent for goal suggestions](decisions/0007-goal-suggestion-consent.md)
- [Model limit checks and deliberate excerpts](decisions/0008-limit-checks-and-excerpts.md)

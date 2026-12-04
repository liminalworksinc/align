# Local review desk — synthetic preview only

This is the isolated consent and control experience rehearsal for [ALIGN-005](../../../docs/roadmap/active-work.md#align-005-rehearse-pilot-1-coordination-without-activating-it). It is **not design canon, an authorization implementation, or release evidence**. It does not implement the production outbox, `align_inbox`, or the foundation's inert `LocalV3StandingRulePrototype` DTO.

Open `index.html` directly from disk. There is no server, installation, or build step. The active actor and scenario switchers are explicitly fictional display controls, not a sign-in or identity proof. The fixture resets on reload. Do not paste or substitute real session material.

## What to review

- The inbox displays a bounded fictional request as literal, untrusted text on the same page. The author may rehearse acceptance or denial for the exact current selection and named recipient. The owner, model, and other person cannot decide for the author. Pending and denied requests have no effect; a denied selection does not fall back to a rule.
- The separate workstream rule card is keyed by author, workspace, workstream, capability, and the exact recipient record. Revoke as the author, or switch scenarios to see an expired request, changed recipient, or rebound session fail closed. The rule never auto-accepts anything or issues a grant.
- Switch to the workspace owner to rehearse an epoch-bound STOP request and a fixture budget top-up. STOP does not establish interruption or process exit. The budget top-up is not a transfer grant, cannot change permissions, and resolves old fixture alert episodes without reviving them. Re-observing the same evidence does not create another alert.

All view and state transitions are in memory. There is no network, transfer, local delivery, queue, real consent, browser authentication, telemetry, storage, process control, route, or production import. There is no grant to issue, consume, or revoke here. A browser click alone is not evidence of a person or authority to transfer.

## Governing decisions

The [local MVP v3 contract](../../../docs/roadmap/local-mvp-v3-contract.md), [LIM-2529](../../../specs/align/transfer-authorization.md), [ADR 0006](../../../docs/decisions/0006-session-data-boundary.md), and the [Pilot 1 content proposal](../../../docs/PILOT1_CONTENT_TRANSFER_PROPOSAL.md) retain authority. LIM-2529 was ratified by the founder with hooks; proposed additions or changes (including Pilot 1 capability, scope, and human-choice details) require founder ratification. **Sean must review the server half and server-facing contract before any restricted production build.** Merging, building, deploying, and releasing require their respective approvals. No prototype action bypasses the real release switch, verified recent author sign-in, current ceiling / reader / device / source checks, on-machine redaction, or the exact-payload, single-use server grant and transaction boundary.

## Focused check

```sh
node --test design/prototypes/consent-inbox/preview.test.cjs
```

The focused suite covers inert decisions, exact recipient and selection binding, revocation, UTF-8 bounds, owner-only controls, and alert replay. It does not exercise browser authentication, actual process exit, server grants, persistence, or production routes.

# Align v3 release review packet

**Status: local synthetic preparation only.** This packet records what must be
reviewed. It does not approve a build for real content, a merge, a deployment,
activation of a capability, or a release. The relay remains default off and
unavailable on hosted installations. No real content, customer data, personal
provider profile, or provider turn is part of this work.

The transfer-authorization specification (`specs/align/transfer-authorization.md`)
governs above-metadata transfers. The MCP relay proposal (`specs/align/mcp.md`,
section "v3 relay extension (local integration proposal, 2026-12-03)")
describes the local fixture, not production authorization. The
[Pilot 1 content proposal](../../PILOT1_CONTENT_TRANSFER_PROPOSAL.md) is separate;
this work does not activate it or change its consent requirements.

## Independent decisions and evidence

| Gate | Evidence or decision required | Status |
| --- | --- | --- |
| Sean's server-side pre-build review | Review the real-transfer server contract before its build: principal and scope binding, exact bytes and epoch, transaction for consume plus enqueue, revocation/expiry and delivery races, content-free audit/retention. Record the reviewed revision and disposition. An independent reviewer covers the remainder. | Open; a synthetic build is not this review. |
| Renewed founder ratification | Ratify the v3 transfer and human-consent choices, including author vs. recipient, same-owner provider egress, withdrawal boundary, and what may leave the origin to solicit consent. Record a separate decision for any departure from the ratified transfer contract. | Open; receipt consent and local verification do not substitute. |
| Origin redaction and preview | Independently verify local selection, redaction before preview and digest, exact preview/byte binding, refusal of unsupported or uncertain inputs, and never sending raw traces. Decide what metadata, if any, may leave before author consent. The existing Pilot 1 proposal forbids off-machine content-derived digests to solicit consent; a predefined fixture digest proves nothing about safety of real digests. | Open; fixed fixtures are not evidence of redaction. |
| Owner ceilings | Show owner settings can narrow allowed capability, audience, scope and retention, and are checked at grant issue, redemption/commit and delivery. A ceiling must never act as author or recipient consent; tighter policy must invalidate outstanding authority without waiting. | Open; the fixture receipt rule is not a ceiling. |
| Provider isolation and provider authority | Review scratch/process boundaries, profile separation, exact session and worktree binding, and owned cleanup independently from the authorization for provider identity, recipient, capability and input. An authorized local handoff or receipt is not provider egress authority. Test against sanctioned isolated profiles only after authorization. | Open; no live provider or cross-harness claim. |
| Migration and rollback (SPEC-001) | Ordinary startup applies migration 37 even with relay disabled. Decide whether to isolate that schema or permit hosted rollout with relay still disabled. Before approval, choose a release-compatible backup mechanism, test restore and the schema-36 binary/operator tooling against the recovered copy, and agree on rollback owner, trigger, write freeze, restore point, and treatment of post-backup writes. Decide on separate review of database-level hardening rather than rewriting migration 37. | Open; disposable SQLite restore is not a hosted volume or rollback rehearsal. |
| Release and activation | Independently review the integrated revision, verify the existing transfer findings, the full main gate, supported hosts, and the retained baseline, and get distinct merge, deployment, release, and capability-activation decisions. Capture the approved software/config and evidence; keep opt-ins off unless explicitly authorized. | Open; no push, deploy, or activation. |

## What the synthetic checks can establish

- Browser inbox contract: scoped sender/recipient, exact target session and epoch,
  kind, byte count and digest, separate send/receipt consent, withdrawal until
  delivery, and no automatic replay after recent sign-in. Creating a receipt rule
  is separate from accepting a request. No grant or payload is displayed.
- Schema rehearsal: use `node --test scripts/test-migration-upgrade.mjs` from the
  retained server root. It seeds schema 36 with disposable records, backs up
  via SQLite with the WAL open, runs the production migration function, checks
  all legacy schema/rows and new empty relay tables, restores the v36 backup
  into a fresh directory, and upgrades the restored copy. No down migration,
  hosted volume or rollback compatibility is implied.
- Browser review still needs a sanctioned browser agent on the integrated local
  build: desktop and narrow layouts, metadata display, distinct author/recipient
  controls, expired sign-in, empty/unavailable states, withdrawal, and rule
  management. HTTP and type checks do not replace that review.

## Explicit deferrals

- **SPEC-002:** Standard MCP Tasks, push/general queue discovery, atomic Accept +
  rule, real-data relay, general provider STOP, live connector and hosted
  enablement are not part of this rehearsal. Transactional app checks do not
  attest that database-level backstops have landed.
- **SPEC-003:** A release reviewer must see actual LitAI output from the reviewed
  candidate. The CLI was not on `PATH` for this slice; direct retained-tree checks
  and any earlier results are not a LitAI receipt. Verify project authority and
  spec validation, including the governed decision-record traceability marker;
  update the marker only if the reviewed LitAI output supports doing so.

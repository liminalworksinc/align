## Summary

<!-- Describe what changed and why. Link any related issues (for example: Fixes #123). -->

## Testing run

<!-- List the verification commands you ran from an isolated git worktree (never port 3100). -->

- [ ] `npm run lint`
- [ ] `npx next typegen && npx tsc --noEmit`
- [ ] `node scripts/check-docs.mjs`
- [ ] `npm test` (or `bash scripts/test-all.sh <port>`)
- [ ] `npm run --prefix packages/align-agent test:confirm-helper` (if touching `packages/align-agent/`)

## Checklist

- [ ] Branch is rebased onto the latest `main` (`rebased-on-main` check)
- [ ] Docs and trust sync checked (`docs/trust/`, `docs/RETENTION.md`, and `docs/trust/subprocessors.md` updated if server behavior, retention, or external hosts changed)
- [ ] No historical SQL migrations `1..39` in `lib/v2/migrations/` were modified (any schema change uses a new numbered migration and bumps `SCHEMA_VERSION` in `lib/v2/core.mts`)
- [ ] `node scripts/check-docs.mjs` passes with zero errors
- [ ] No secrets, machine-local paths, em dashes, or AI attribution included

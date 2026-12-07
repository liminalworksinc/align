# Align contributor and agent guide

Read and follow `AGENTS.md` at the repository root.

## Quick reference

- **Layout:** `app/` (Next.js 16 web app and APIs), `lib/` (domain, SQLite migrations, OAuth, MCP, trust), `packages/align-agent/` (`align` CLI, hooks, sandbox, Touch ID helper), `packages/align-connect/` (stdio MCP bridge), `specs/align/` (behavioral specs), `docs/` (guides, wire contract, trust pack, ADRs, roadmap), `scripts/` (tests, admin CLI, docs checks).
- **Commands (run from a worktree, never port `3100`):**
  - `npm run lint`
  - `npx next typegen && npx tsc --noEmit`
  - `npm run build`
  - `npm test` (or `bash scripts/test-all.sh <port>`)
  - `npm run --prefix packages/align-agent test:confirm-helper`
  - `node scripts/check-docs.mjs`
- **Hard invariants:**
  - Never mutate historical SQL migrations `1..38` in `lib/v2/migrations/`.
  - Never commit secrets, machine-local home directory paths, local file-scheme URLs, em dashes, or AI attribution (`Co-Authored-By`, tool names) in commits or docs.
  - Check `node_modules/next/dist/docs/` for Next.js 16 APIs and conventions.

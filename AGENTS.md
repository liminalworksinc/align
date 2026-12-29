# Align contributor and agent guide

## Repository layout

- `app/`: Next.js 16 web application (`/`, `/app`, `/app/inbox`, `/app/h/<token>`, `/app/w/<ws>/requests`, `/api/v2/*`, `/api/mcp`, `/oauth/*`, `/privacy`, `/trust`).
- `lib/`: Core server domain, SQLite storage and migrations (`lib/v2/`), OAuth (`lib/oauth/`), MCP (`lib/mcp/`), trust pages (`lib/trust/`), config, and startup checks.
- `packages/align-agent/`: Local `align` CLI, coding-harness hooks (Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode), zero-Docker and container sandbox runners, macOS Touch ID and Linux/SSH Ed25519 TTY approval helpers, and Align background service.
- `packages/align-connect/`: Stdio MCP bridge for clients without OAuth support.
- `packages/policy-compiler/`: Compiles one approved rule set to Cedar, OPA, SQL, Python and JavaScript and checks each output in its real engine. Not used by the app. Tests: `npm --prefix packages/policy-compiler test`.
- `specs/align/`: Behavioral contract specifications (goals, proposals, directives, budgets, MCP, local agent, transfer authorization, metrics, workspaces, interface).
- `docs/`: User guide (`docs/user/getting-started.md`), operational guides (`HOSTING.md`, `MCP.md`, `RETENTION.md`, `ALLOCATION_EXPERIMENT.md`), wire contract (`docs/v2/WIRE.md`), trust/security pack (`docs/trust/`), ADRs (`docs/decisions/`), design docs (`docs/design/`), roadmap (`docs/roadmap/`), and archives.
- `scripts/`: Operator script (`align-admin.mjs`), end-to-end test harnesses (`test-all.sh`, `test-v2.mjs`, `test-oauth.mjs`, `test-agent-live.mjs`, `test-budgets.mjs`, `test-v3-live-relay*.mjs`), docs checks (`check-docs.mjs`), and the check that every test script runs in both gates (`check-gates.mjs`).

## Key commands

Requires Node.js 24 or later. Always run test suites from a git worktree (never the main checkout) and never use port `3100`:

| Command | What it does |
| --- | --- |
| `npm run lint` | ESLint |
| `npx next typegen && npx tsc --noEmit` | Check the types |
| `npm run build` | Build the web app |
| `npm test` | Every check, through `scripts/test-all.sh` (default port 3600) |
| `bash scripts/test-all.sh <port>` | The same on a port you choose (it also uses `<port>+1`) |
| `npm run --prefix packages/align-agent test:confirm-helper` | macOS Touch ID helper and agent confirmation tests |
| `node scripts/check-docs.mjs` | Check links, paths and matching translations in the documents |
| `node scripts/check-gates.mjs` | Check that every `scripts/test-*` file runs in `test-all.sh` and `app-tests.yml` |

## Hard invariants

- **Never mutate historical SQL migrations `1..45`** in `lib/v2/migrations/`. Always add a new numbered migration and update `SCHEMA_VERSION` in `lib/v2/core.mts`.
- **Never commit secrets or local paths.** Keep `.env` files, keys, credentials, machine-local home directory paths, and local file-scheme URLs out of tracked files.
- **No AI attribution or em dashes.** Do not include `Co-Authored-By`, AI tool names, or em dashes in commit messages, docs, or user-facing text.
- **Next.js 16 conventions.** This repository uses Next.js 16 (`proxy.ts`, `cacheComponents`, Turbopack). Check `node_modules/next/dist/docs/` before relying on older Next.js patterns.
- **Trust docs stay in sync with code.** `app/privacy` and `app/trust` build directly from `docs/trust/` and `docs/RETENTION.md`, and `scripts/test-v2.mjs` verifies that `docs/trust/subprocessors.md` names every external host the server can call.

# Contributing to Align

Thank you for your interest in contributing to Align (`liminalworksinc/align`). Align keeps coding agents on the approved plan through versioned team goals, multi-provider BYOK reviews, zero-Docker and sealed-container undoable sandbox edits confirmed via macOS Touch ID or Linux/SSH Ed25519 TTY, and requests between teammates.

Before participating, please read our [Code of Conduct](CODE_OF_CONDUCT.md). If you believe you have found a security vulnerability, do not open a public issue or pull request; follow the private reporting instructions in [SECURITY.md](SECURITY.md).

## Ways to contribute

- **Bug fixes**: Reproduce and fix issues across the Next.js web app (`app/`, `lib/`), the local `align` CLI and coding-app hooks (`packages/align-agent/`), the stdio MCP bridge (`packages/align-connect/`), or self-hosting setups.
- **Features and improvements**: Help improve goals, proposals, teammate requests, sandboxed edits, budgets, or MCP support. For larger changes, open a feature request first so we can align on design and contract specs in `specs/align/`.
- **Documentation**: Clarify setup guides, operational runbooks, architecture docs, or troubleshooting notes.
- **README translations**: Add a new language or keep existing translations in `docs/i18n/` synchronized with [README.md](README.md).
- **Showcase workflows**: Share real-world setups, hook patterns, or team workflows via issues or documentation PRs.

## Repository layout

For full architectural context and contributor rules, see [AGENTS.md](AGENTS.md) and [specs/align/spec.md](specs/align/spec.md).

- `app/`: Next.js 16 web application (`/`, `/app`, `/app/inbox`, `/app/h/<token>`, `/app/w/<ws>/requests`, `/api/v2/*`, `/api/mcp`, `/oauth/*`, `/privacy`, `/trust`).
- `lib/`: Core server domain, SQLite storage and migrations (`lib/v2/`), OAuth (`lib/oauth/`), MCP (`lib/mcp/`), trust pages (`lib/trust/`), and config.
- `packages/align-agent/`: Local `align` CLI, coding-harness hooks (Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode), zero-Docker and container sandbox runners, macOS Touch ID and Linux/SSH Ed25519 TTY approval helpers, and Align background service.
- `packages/align-connect/`: Stdio MCP bridge for clients without OAuth support.
- `specs/align/`: Behavioral contract specifications.
- `docs/`: User guide ([docs/user/getting-started.md](docs/user/getting-started.md)), hosting and MCP guides, retention policy ([docs/RETENTION.md](docs/RETENTION.md)), trust pack (`docs/trust/`), and README translations (`docs/i18n/`).
- `scripts/`: Operator tooling, end-to-end test harnesses, and docs validation ([scripts/check-docs.mjs](scripts/check-docs.mjs)).

## Local development setup

### Prerequisites

- **Node.js 24 or later**
- Git with worktree support
- For macOS Touch ID helper tests: macOS with Xcode command line tools

### Setup and worktree workflow

Always develop and run test suites from a dedicated git worktree (never directly against your main checkout), and never run tests on port `3100` (port `3100` is reserved for normal local dev servers).

Create a worktree for your branch, then install the packages of the web app and of the local agent in it:

```sh
git worktree add ../align-my-change -b feat/my-change main
cd ../align-my-change
npm ci
npm ci --prefix packages/align-agent
```

### Verification commands

Run the checks relevant to your change before opening a pull request:

| Command | What it checks |
| --- | --- |
| `npm run lint` | Lint |
| `npx next typegen && npx tsc --noEmit` | Next.js route types, then TypeScript |
| `npm run build` | The production build |
| `node scripts/check-docs.mjs` | Links, paths and commands in the documents, `docs/i18n/` included |
| `node scripts/check-gates.mjs` | Every `scripts/test-*` file runs in both `test-all.sh` and CI. A new one must be added to both |
| `npm test` | All test scripts, from port 3600 up. `bash scripts/test-all.sh 3620` uses another port |
| `npm run --prefix packages/align-agent test:confirm-helper` | The macOS Touch ID helper and the agent's confirmation tests |

## Project conventions and hard invariants

Please follow these repository rules on every pull request:

1. **Never mutate historical SQL migrations `1..45`**: Do not edit existing migration files `1..45` in `lib/v2/migrations/`. Always add a new numbered migration and increment `SCHEMA_VERSION` in `lib/v2/core.mts`.
2. **Never commit secrets or local paths**: Keep `.env` files, keys, credentials, machine-local home directory paths, and local file-scheme URLs out of tracked files.
3. **Keep trust and retention docs in sync with code**: The `/privacy` and `/trust` pages build directly from `docs/trust/` and [docs/RETENTION.md](docs/RETENTION.md). Automated tests (`scripts/test-v2.mjs`) verify that [docs/trust/subprocessors.md](docs/trust/subprocessors.md) lists every external host the server can call.
4. **No em dashes or AI attribution**: Do not include `Co-Authored-By`, AI tool names, or em dashes in commit messages, documentation, or user-facing copy. Use standard ASCII punctuation (commas, colons, parentheses, or hyphens) instead.
5. **Follow Next.js 16 conventions**: This repository uses Next.js 16 (`proxy.ts`, `cacheComponents`, Turbopack). Check `node_modules/next/dist/docs/` before relying on older Next.js patterns.
6. **Keep PR branches rebased on `main`**: CI enforces the `rebased-on-main` check, so rebase your branch onto the latest `main` before requesting review.

## Contributing README translations

We welcome new README translations in `docs/i18n/` and updates that keep existing translations aligned with the English [README.md](README.md).

### File naming

Place translated README files in `docs/i18n/` using BCP 47 / ISO locale tags:

- `docs/i18n/README.<locale>.md` (for example: `docs/i18n/README.zh-CN.md`, `docs/i18n/README.ja.md`, `docs/i18n/README.es.md`, `docs/i18n/README.pt-BR.md`)

### Translation checklist

1. **Keep the language switcher bar synchronized**:
   - When adding a new language, add its link to the language switcher bar at the top of [README.md](README.md) and every existing file in `docs/i18n/`.
   - Bold the current language without a self-link, and check relative link paths (`docs/i18n/README.<locale>.md` from root [README.md](README.md); `../../README.md` for English and `README.<locale>.md` for sibling translations inside `docs/i18n/`).
2. **Preserve technical accuracy**:
   - Keep CLI commands, environment variable names, API routes, file paths, and code snippets exact and untranslated.
   - Keep asset and doc relative paths adjusted for the `docs/i18n/` depth (`../../docs/assets/...`, `../../packages/align-agent/README.md`, `../OPERATIONS.md`, etc.).
   - Do not invent features, packages, or license claims that are not in the English README.
   - Do not use em dashes anywhere in translated files.
3. **Validate links and hygiene**:
   - Run `node scripts/check-docs.mjs` and confirm it passes with zero errors. The commands in a translation's Quick Start must be exactly the ones in `README.md`. The script recursively scans `docs/i18n/` for broken relative Markdown links and leaked local paths.

## Submitting a pull request

1. Fork the repository or create a feature branch from an up-to-date `main` branch.
2. Keep pull requests focused on one logical change.
3. Run the verification commands listed above and include the results in your PR description.
4. Fill out the pull request template checklist completely.
5. Wait for CI checks (`app-tests` and `rebased-on-main`) to pass and respond to reviewer feedback.

Thank you for helping make Align safer and more reliable for teams running coding agents.

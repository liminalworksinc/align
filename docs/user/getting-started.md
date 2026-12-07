# Getting started

[Project guide](../README.md) -> getting started

## What is this project?

Align keeps AI coding agents aligned with the approved plan for your team and organization. People sign in as themselves, define versioned company and team goals with explicit approval sets and limits, and propose changes that take effect only after approval and launch. The local `align` CLI pairs a developer's machine, delivers launched goal updates and stop directives into shared Claude Code and Codex sessions at their next turn, and meters token usage locally. Connected AI apps read approved goals and decision records through a read-only OAuth MCP endpoint (`/api/mcp`).

## Installation

Align's retained implementation lives in `components/legacy-project-wrapper/implementation/` and requires Node.js 24 or later. See `components/legacy-project-wrapper/implementation/README.md` for complete Mode L and hosted configuration details. Standalone binary packaging and service distribution are tracked in [active work](../roadmap/active-work.md).

### Run the web server locally (Mode L)

Mode L binds `127.0.0.1:3100` (loopback only), stores state in a single SQLite file at `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), and creates a local owner account (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`):

```sh
cd components/legacy-project-wrapper/implementation
npm ci
npm run dev        # or: npm run build && npm start
```

On startup, the server prints a one-time sign-in link (also written to `data/v2/sign-in.txt`). Open the link in a browser, enter the 6-digit code, and create a workspace or the built-in Northstar sample workspace on `/app`. Verify readiness with `curl -sf http://127.0.0.1:3100/app/sign-in >/dev/null`. To generate a fresh code while the server is running, run `npm run sign-in-link`. Delete `data/` to reset local state.

For internet-facing deployments (`HOSTED=1`), set `ALIGN_HOSTS`, `ALIGN_PUBLIC_ORIGIN`, `ALIGN_SECRET`, `BETTER_AUTH_SECRET`, `ALIGN_DATA_DIR` (outside the app directory), and a sign-in provider (email API or Google/GitHub OAuth). See `components/legacy-project-wrapper/implementation/docs/HOSTING.md` for container image, volume, and rollback instructions.

### Build and pair the local agent CLI

```sh
cd components/legacy-project-wrapper/implementation/packages/align-agent
npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # approve the code at /app/device
node dist/cli.js install                                # install Claude Code and Codex hooks
```

To remove hooks and sign out later, run `node dist/cli.js uninstall` and `node dist/cli.js logout`.

## Usage

- **Manage goals and change requests (`/app`):** Open Home to review change requests, team asks, and alignment requests waiting on you, inspect active goals, and see when connected AI apps last read goals. Approving a change request records the decision; launching it publishes the new goal version to bound agent sessions.
- **Share coding sessions and inspect budgets (`align` CLI):** Share a session toward a goal with `align share`, check bound goal status with `align status`, inspect team budget figures with `align budget`, or file a budget request with `align budget request`. Optional local supervision (`align supervise install` and `align supervise up`) records local execution briefs in `~/.align-local`.
- **Connect AI apps via MCP:** Open the workspace Apps tab for the `/api/mcp` URL and paste-ready setup commands for Claude Code and Codex, or use `packages/align-connect` for MCP clients without OAuth support.

---

## Development workflow

This project uses [Literate AI](https://github.com/jordanhubbard/literate-ai) to keep specifications in `specs/align/` as durable authority alongside the retained implementation in `components/legacy-project-wrapper/implementation/`. The commands below are for contributors, not end users.

Validate project authority, locks, and the Align specification corpus using the pinned CLI wrapper (writes nothing and calls no model):

```console
./scripts/litai.sh verify --gate authority --gate locks --gate source-intelligence --gate html-observability
./scripts/litai.sh spec validate specs/align --id-prefix align
```

Run the retained test suite from `components/legacy-project-wrapper/implementation/`:

```console
npm run lint
npx next typegen && npx tsc --noEmit
npm test
```

```mermaid
flowchart LR
    Spec[Specification] --> Recipe((Exact recipe))
    Flavor[Selected Flavors] --> Recipe
    Skill[Pinned skills] --> Recipe
    Workflow[Workflow] --> Recipe
    Route[Routing] --> Recipe
    Recipe --> Source[Disposable source + tests + SBOM]
    Source --> Build[Authorized build and verification]
```

`+flavor` selects a variation and `-flavor` removes one. Explicit Component and Flavor requirements outrank defaults, so `-bazel` removes the scaffold's Bazel preference before prompt assembly. Read the [framework flow](framework-flow.md) before adding a lifecycle driver that compiles or runs generated source, and use the [project map](project-layout.md) to change the owning artifact.

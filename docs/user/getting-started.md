# Getting started

[Project guide](../README.md) -> getting started

## What Align does

Align keeps your team and your coding apps on the approved plan. People sign in as themselves, define versioned company and team goals with explicit approval sets and limits, and propose updates on **Goal proposals** (`/w/<ws>/requests`) that reach sessions only after approval and launch.

The local `align` CLI pairs your computer, delivers launched goal updates and stop directives into shared Claude Code and Codex sessions, and meters token usage locally. On macOS, you can also run `align on` to enable isolated Codex code reviews, undoable sandbox edits with Touch ID approval, and a **Teammate inbox** (`/app/inbox`) for sharing reviews and edit requests across teammates. Connected AI apps read approved goals and decision records through a read-only OAuth MCP endpoint (`/api/mcp`).

## Installation

Align's implementation lives in `components/legacy-project-wrapper/implementation/` and requires Node.js 24 or later. See `components/legacy-project-wrapper/implementation/README.md` for full local mode and hosted mode configuration details. Standalone packaging and service distribution are tracked in [active work](../roadmap/active-work.md).

### Run the web app in local mode

Local mode binds `127.0.0.1:3100` (loopback only), stores state in a single SQLite file at `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), and creates a local owner account (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`):

```sh
cd components/legacy-project-wrapper/implementation
npm ci
npm run dev        # or: npm run build && npm start
```

On startup, the server prints a one-time sign-in link (also written to `data/v2/sign-in.txt`). Open the link in a browser, enter the 6-digit code, and create a workspace or the built-in Northstar sample workspace on `/app`. Verify readiness with `curl -sf http://127.0.0.1:3100/app/sign-in >/dev/null`. To generate a fresh code while the server is running, run `npm run sign-in-link`. Delete `data/` to reset local state.

For hosted mode deployments (`HOSTED=1`), set `ALIGN_HOSTS`, `ALIGN_PUBLIC_ORIGIN`, `ALIGN_SECRET`, `BETTER_AUTH_SECRET`, `ALIGN_DATA_DIR` (outside the app directory), and a sign-in provider (email API or Google/GitHub OAuth). See `components/legacy-project-wrapper/implementation/docs/HOSTING.md` for container image, volume, and rollback instructions.

### Build and pair the `align` CLI

```sh
cd components/legacy-project-wrapper/implementation/packages/align-agent
npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # approve the code at /app/device
node dist/cli.js install                                # install Claude Code and Codex hooks
```

To remove hooks and sign out later, run `node dist/cli.js uninstall` and `node dist/cli.js logout`.

### Turn on isolated Codex reviews, sandbox edits, and Teammate inbox

Once paired, turn on local coordination with:

```sh
align on
```

`align on` walks through macOS Touch ID approval setup (confirmed in your browser at `/app/approval-key`), your provider key, the isolated sandbox container image, and Teammate inbox linking. You can inspect or control it at any time with top-level commands:

- `align status` to check active settings, limits, saved permissions, and connected hooks.
- `align sent` to inspect every payload sent off your computer (`align sent --show <sha256>` prints exact bytes).
- `align undo` to reverse the most recent sandbox edit applied to a repository.
- `align inbox` to view code reviews and edit requests between teammates (or open `/app/inbox` in the web app).
- `align permissions` to review or remove saved permissions for a repository or teammate.
- `align limit <dollars>` to set your daily spending limit.
- `align off` to end all saved permissions and stop running sandboxes.

The older `align v3 <subcommand>` prefix remains available as a compatibility alias.

## Daily usage

- **Goals and goal proposals (`/app`, `/w/<ws>/requests`):** Open Home to see goal proposals, team asks, budget requests, and alignment requests waiting on you, active goals, and when connected AI apps last read goals. Approving a proposal marks it "Approved, not yet launched"; launching publishes the new version to connected coding-app sessions.
- **Teammate inbox (`/app/inbox`):** Review incoming code reviews and edit requests from teammates. Choose **Allow once**, **Always allow**, or **Decline**, or let a teammate's edit requests land on a new draft branch without touching your working files (`align drafts <name or email> on`).
- **Coding sessions, budgets, and the Align background service:** Share a session toward a goal with `align share`, check status with `align status`, inspect monthly team budgets with `align budget`, or file a budget request with `align budget request`. Optional local supervision (`align supervise install` and `align supervise up`) runs the Align background service and keeps local execution briefs in `~/.align-local`.
- **Connect AI apps via MCP:** Open the workspace Apps tab for the `/api/mcp` URL and paste-ready setup commands for Claude Code and Codex, or use `packages/align-connect` for MCP clients without OAuth support.

---

## Development workflow

This project uses [Literate AI](https://github.com/jordanhubbard/literate-ai) to keep specifications in `specs/align/` as durable authority alongside the implementation in `components/legacy-project-wrapper/implementation/`. The commands below are for contributors, not end users.

Validate project authority, locks, and the Align specification corpus using the pinned CLI wrapper (writes nothing and calls no model):

```console
./scripts/litai.sh verify --gate authority --gate locks --gate source-intelligence --gate html-observability
./scripts/litai.sh spec validate specs/align --id-prefix align
```

Run the implementation test suite from `components/legacy-project-wrapper/implementation/`:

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

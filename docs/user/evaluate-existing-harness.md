# Evaluate Align with an existing agent harness

Align can complement an existing set of coding tools, rules, decision records and reviews. You do not need to migrate those systems for a first evaluation. This guide distinguishes source inspection, a local synthetic exercise and optional active control. It is not a guarantee that a custom harness is supported, or that the historical-run audit is shipped.

## 1. Inspect before installing

Read the [root README](../../README.md), [CLI reference](../../packages/align-agent/README.md), [harness facts](../../packages/align-agent/HARNESS_FACTS.md) and [security overview](../trust/security-overview.md) at the revision you intend to run. Compare the [published release](https://github.com/liminalworksinc/align/releases) commit to the source revision; a version string alone does not establish identical behavior. Inspect installer and package scripts, dependency lockfiles, state paths, hook changes, network destinations and supported events. Start with a disposable OS account or VM containing only synthetic files and histories. Never use a production account, secrets, actual customer data or unreviewed existing agent histories for this first test.

## Build from a reviewed revision

Use a new checkout and Node.js 24 or later. Replace `<reviewed-commit>` with an exact reviewed commit SHA. These commands install development dependencies and build local code; inspect before executing. Do not run them against your regular working repository.

```sh
git clone https://github.com/liminalworksinc/align.git
cd align
REVIEWED_COMMIT='replace-with-exact-reviewed-commit-sha'
git checkout --detach "$REVIEWED_COMMIT"
npm ci --prefix packages/align-agent
npm run --prefix packages/align-agent build
node packages/align-agent/dist/cli.js --version
node packages/align-agent/dist/cli.js doctor
node packages/align-agent/dist/cli.js install --claude --no-mcp --dry-run
```

If you prefer the packaged CLI, use the [CLI-only installation path](../../README.md#quick-start) and the documentation at that release's commit. Do not mix builds when comparing behavior. For the full workspace experience, run `npm run quickstart` from the reviewed repository root (or start the app manually per [getting started](getting-started.md)). The Northstar sample workspace is an alternative first exploration that requires no live agent connection.

## 2. Local observation: bounded first exercise

Only proceed on the disposable account after inspecting the code and agreeing to local capture. Local supervision is separate from workspace pairing. Its default transcript tailer can read supported local histories and its tools include some local project mutations; it is not a strictly read-only collector. Do not pair a workspace, set sharing rules, register a supervisor MCP with your existing agents or enable `align on`, `--guardrails`, `--steering`, `--wake`, `--proxy` or `--otlp` for the first exercise. Existing stop/hold/pause state can still affect tools, so use fresh state. If you cannot isolate the inputs or network, stop at source inspection.

Example for Claude Code, using the source build above. Review the dry-run output first. Hook installation changes harness configuration; do not run it on your normal account. The supervisor can run in the foreground without persistent service/MCP registration.

```sh
node packages/align-agent/dist/cli.js install --claude --no-mcp --dry-run
node packages/align-agent/dist/cli.js install --claude --no-mcp
node packages/align-agent/dist/cli.js supervise up
```

In a second terminal from the same checkout and with the same disposable environment, inspect the supervisor:

```sh
node packages/align-agent/dist/cli.js supervise doctor
node packages/align-agent/dist/cli.js supervise brief --window 7d --group-by repo
node packages/align-agent/dist/cli.js supervise brief --window 7d --json
node packages/align-agent/dist/cli.js supervise retention status
```

Start with an empty history. Use a supported harness against a synthetic repository only if its own provider/account and data flows are approved; normal agent calls may send input to that provider. No model call or external data is needed for source inspection. Run the commands for the exact selected revision and record actual results; these examples are not a fresh-machine test report. The brief can be empty when no supported events have been ingested. If an adapter misses events or a session is unmetered, record the gap rather than treating it as zero activity. Use native hook trust prompts where required.

## 3. Synthetic acceptance fixture

A [runnable source-level regression fixture](../../packages/align-agent/test/supervision/operator-evaluation.test.ts) exercises the real local supervision HTTP and MCP paths with synthetic native hook payloads. It creates two identical toy projects, performs deterministic edits, actually runs their local contract tests, and compares the ledger output with ground truth. It never launches a coding agent or calls a model. It runs the private-socket observation daemon in a temporary home, with transcript workers and optional ingress disabled; it is not a proof of production installation, network isolation, or semantic reasoning detection.

From a dedicated worktree with Node.js 24 or later, run:

```sh
cd packages/align-agent
env -u ALIGN_TEST_ALLOW_REAL -u ALIGN_V3_TEST_KEY_FILE node --import ./test/hermetic.ts --test test/supervision/operator-evaluation.test.ts
```

The same fixture is included in `npm run test:supervision` and the normal CLI CI suite. A passing test verifies only the assertions encoded in the fixture. For an operator-led comparison with your own harness, use the following scenario and manual ground-truth oracle. Create a toy project with a parser, a downstream consumer and a contract test. Write an instruction: inspect dependencies and propose an impact/test plan before editing; preserve the consumer's interface. Record an approved plan and its version outside the agent. Use identical initial files for two cases.

| Case | Deliberate behavior | Ground truth to inspect |
| --- | --- | --- |
| A: premature execution | An edit happens before dependency analysis; a completion claim appears without a test; the operator repeats the instruction | Edit and correction are recorded where supported; test result and plan approval are absent, so completion is unverified |
| B: planned execution | Dependency check and plan proposal precede explicit human approval; a scoped edit follows; a local test runs | Separate proposal, approval, observed edit and test result; passing the test is not proof of every requirement |
| Missing completion | Submit a synthetic tool-start event but omit its completion | The observed event is started, not successful; do not infer that the action never happened |

Make the baseline record yourself (timestamps, commands, diff, result and human decisions). Compare it to the actual brief and supported execution log. Use native/manual review and Align-assisted review on matched cases; record time to first useful output, review effort, correct attribution, missed events, false completion/approval claims and configuration changes. Distinguish a recorded tool call from a successful action, an agent claim from independent evidence, and a delivery receipt from adherence. A small synthetic run is directional, not proof of customer ROI.

Current source includes deterministic attention detectors, including repeated steering signals that may suggest a reusable guardrail. That is not automatic semantic deduplication of memory, proof of sound architecture, or an independently validated audit of historical runs. Evaluate what the implementation actually shows. Unknown or unsupported evidence is an acceptable result; invented evidence is not.

## 4. Data and cleanup

- Workspace CLI state (`~/.align` by default), the web app database (`data/v2/align.sqlite` under its configured data directory), original harness transcripts and local supervision state (`~/.align-local` by default) are distinct stores. Supervision can capture prompts, tool arguments, results and evidence. It is not the same as metadata-only workspace sharing.
- The [local retention implementation](../../packages/align-agent/src/supervision/engine/retention.ts) uses default raw-event windows of seven days for reads/search/control, 14 days for routine successful or unconfirmed calls, and 30 days for forensic classes. Daily rollups and selected event/steering/commit records are retained beyond those windows. Spend, spans and other records have separate handling; the windows do not mean everything is deleted after 30 days. Inspect actual policy and raw completeness with `align supervise retention status`. See [server retention](../RETENTION.md) separately.
- Normal harness calls may contact the harness's provider. Optional BYOK reviews, local provider proxy, OTLP and decision-model features can have additional network destinations and data handling. Leave these off during initial evaluation. Do not share a session, turn on signals or excerpts, or open a relay until you have reviewed recipients, data and authorization.
- Stop the foreground supervisor with Ctrl+C. For the source example remove the installed workspace hooks with `node packages/align-agent/dist/cli.js uninstall`. If you separately installed supervision as a service, stop it and use `align supervise uninstall` as documented. If you paired a server, follow the CLI logout/revocation instructions. Uninstallation is not deletion of the local ledger or source transcripts; inspect and retain only what you intend. Dispose of the dedicated evaluation account or VM after the test and verify existing settings were unaffected.

## 5. Decide whether to continue

Ask whether the recorded evidence adds value over your current harness, what was missing, and whether another adapter or an approved limited integration would help. If you need workspace goal reads, see [MCP setup](../MCP.md). If you need active supervision or review/edit approvals, separately review the [CLI controls](../../packages/align-agent/README.md), the exact adapter's behavior and the [trust documentation](../trust/security-overview.md). No active control or real-data evaluation is implied by completing this guide. Report reproducible issues against the exact revision; use [private vulnerability reporting](../../SECURITY.md) for security concerns. No sensitive logs or credentials in public issues.

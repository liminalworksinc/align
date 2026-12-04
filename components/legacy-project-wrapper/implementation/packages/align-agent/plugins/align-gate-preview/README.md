# Align local gate preview

This is a repository fixture, not a live install. It ships disabled and adds no
skills, rules, MCP tools, user settings, or grants. From the agent package,
run `npm run build`, then `node scripts/stage-gate-plugin.mjs stage local`.
The bundle is staged under `dist/fixture-plugins/local/align-gate-preview`.
`node scripts/stage-gate-plugin.mjs doctor local` inspects that bundle without
running its hook. Rebuilding removes staging; use a new label for another copy.

The staged process has no policy resolver. It exercises the bounded input and
empty-stdout contract, not live enforcement. The fixture-only `runAlignGateHook`
API accepts an independent policy resolver and metadata-only record sink. It
returns a static denial for the first matching enforce gate (routing, planning,
budget, deterministic must-not). Observe gates can record a would-deny and do
not mask a later applicable enforce gate. Missing policy, no match, advisory
results, and internal faults all produce zero stdout; **none grants permission**.
The separate managed fixture caller must check its own authority, current
binding and metering. Budget evidence is neither billed-spend proof nor a cap
on total spend. No provider, external service, or live harness has been tested.

Planning considers only known file inspection tools and a bounded shell subset
under a separately enforced read-only execution policy. Expansions, wrappers,
unrecognized options, nonliteral commands and unknown tools do not prove
read-only behavior. Artifact writes require an independently confined writer
bound to the exact fixture call and path. The gate does not implement path
confinement, a command sandbox, process containment, or access control.

## Fixture evidence and release stop

After building, run `node --test test/supervision/align-hook.test.ts` for the
synthetic protocol and staged-bundle checks. The 38-case inspection corpus is
embedded in that suite; it classifies strings without executing them. Run
`node --test test/supervision/perf/gate-hook.bench.test.ts` for 1,000 in-process
calls. Set `ALIGN_GATE_COLD_BENCH=1` to additionally make 1,000 cold Node process
calls and assert p95 < 35 ms and p99 < 50 ms. On macOS / Node 26.3.0, the first
in-process run passed (0.014 / 0.044 ms) but cold startup missed the target
(152.679 / 223.010 ms, including process launch). These are separate measurements;
the in-process result does not establish live hook latency. Keep the preview
disabled. A malformed/failed evaluation gives no hook opinion; if telemetry
alone fails after detecting a covered denial, that denial still applies.

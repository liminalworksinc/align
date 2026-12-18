// Benchmark (D24, PLAN PR 5 task 13): the wall-clock bound on reading large command lines for cloud leases
// (engine/leases.ts). registerLeases runs inside ingestEvent's transaction, on the hook path, for every shell and git
// result, so one command line must never cost more than a hook may take: a parse and a registration of a command near
// the 64 KB limit stay under 25 ms (the hook's p99 limit), and a large command that names no lease stays under 1 ms.
// Each limit is asserted on the median of the timed calls (see timed()); the slowest single call is printed. Every command, VM name, zone, project, notebook link and session here is SYNTHETIC. Run it alone
// (npm run test:supervision:perf): wall-clock numbers measured beside other test files also measure how busy the
// machine is. With CI set, the limits are relaxed 3x. The results of these shapes are checked in
// test/supervision/mc-leases.test.ts, which holds no wall-clock guard.
import "../mc-support/no-network.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { colabMention, parseGcloudCreate, registerLeases } from "../../../src/supervision/engine/leases.ts";
import type { ExecEventInput } from "../../../src/supervision/engine/ingest.ts";
import { MC_T0, seedMission, seedSession } from "../mc-support/fixtures.ts";
import { tmpDb } from "../helpers.ts";

const SLACK = process.env.CI ? 3 : 1;
const KB = 1024;
/** Just under the 64 KB a command may be to be read at all. */
const NEAR_LIMIT = 63 * KB;
const fill = (unit: string, bytes = NEAR_LIMIT): string => unit.repeat(Math.floor(bytes / unit.length));
const CREATE = "gcloud compute instances create vm-first --zone=us-central1-a";
const NOTEBOOK = "https://colab.research.google.com/drive/1SyntheticNotebookIdAbc123";

/** Large command lines that name a lease, by shape. `vm` is the first VM name the parser must report (null: none). */
const SHAPES: { name: string; cmd: string; vm: string | null }[] = [
  // The fillers of the leaf's large-input test: comments, line continuations, heredoc markers, redirects, substitutions.
  ...["a#", "a`\n", "a^\n", "c <<A\n", "x = y << z\n", "std::cout << value << endl;\n", ">&", "\"$(echo x)\" ", "`echo x` "]
    .map((unit) => ({ name: `a create, then ${JSON.stringify(unit)} repeated`, cmd: `${CREATE} && ${fill(unit)}`, vm: "vm-first" })),
  { name: "creates joined by ;", cmd: fill("gcloud compute instances create vm-a --zone=us-central1-a; "), vm: "vm-a" },
  { name: "creates of three names joined by &&", cmd: `${fill("gcloud compute instances create vm-a vm-b vm-c --zone=us-central1-a --project=demo-project-1 && ")}true`, vm: "vm-a" },
  { name: "gcloud list commands, then a create", cmd: `${fill("gcloud compute instances list --format=json && ")}${CREATE}`, vm: "vm-first" },
  { name: "exports, then a create", cmd: `${fill("export CLOUDSDK_COMPUTE_ZONE=us-east1-b; ")}${CREATE}`, vm: "vm-first" },
  { name: "gcloud config set commands, then a create", cmd: `${fill("gcloud config set compute/zone europe-west4-a; ")}${CREATE}`, vm: "vm-first" },
  { name: "one create with thousands of names", cmd: `gcloud compute instances create ${fill("vm-a ")} --zone=us-central1-a`, vm: "vm-a" },
  { name: "one create with thousands of flags", cmd: `gcloud compute instances create vm-a ${fill("--labels=a=b ")}`, vm: "vm-a" },
  { name: "a create inside 500 nested $( )", cmd: `${"echo $(".repeat(500)}${CREATE}${")".repeat(500)}`, vm: "vm-first" },
  { name: "a create inside 2,000 nested ( )", cmd: `${"(".repeat(2_000)}${CREATE}${")".repeat(2_000)}`, vm: "vm-first" },
  { name: "a long single-quoted word, then a create", cmd: `echo '${fill("x y z ")}' && ${CREATE}`, vm: "vm-first" },
  { name: "a long double-quoted word with variables, then a create", cmd: `echo "${fill("$A ${B} ")}" && ${CREATE}`, vm: "vm-first" },
  { name: "a long pipeline, then a create", cmd: `${fill("a | ")}${CREATE}`, vm: "vm-first" },
  { name: "backslashes, then a create", cmd: `${fill("\\\\")} && ${CREATE}`, vm: "vm-first" },
  { name: "a heredoc of creates read by bash", cmd: `bash <<'EOF'\n${fill("gcloud compute instances create vm-h --zone us-central1-a\n")}EOF`, vm: "vm-h" },
  { name: "heredoc markers that never close", cmd: `cat <<A\n${fill("c <<A\n")}\n${CREATE}`, vm: null },
  { name: "a PowerShell command line", cmd: `powershell -Command "${fill("Write-Host x; ")} gcloud compute instances create vm-p --zone=us-central1-a"`, vm: "vm-p" },
  { name: "a cmd command line", cmd: `cmd /c ${fill("echo x & ")} gcloud compute instances create vm-c --zone=us-central1-a`, vm: "vm-c" },
  { name: "the word gcloud with no create", cmd: fill("gcloud auth list; "), vm: null },
  { name: "Colab links", cmd: fill(`open ${NOTEBOOK} ; `), vm: null },
  { name: "the Colab host with no link", cmd: fill("colab.research.google.com "), vm: null },
];

/** Large command lines that name no lease: registerLeases must leave them after a length check and a few substring tests. */
const PLAIN: { name: string; cmd: string }[] = [
  { name: "npm commands", cmd: fill("npm test && npm run build && ") },
  { name: "the word create with no gcloud", cmd: fill("create table t (a int); ") },
  { name: "a command over the 64 KB limit", cmd: `${CREATE} ${"x".repeat(64 * KB)}` },
  { name: "a Colab link over the 64 KB limit", cmd: `open ${NOTEBOOK} ${"x".repeat(64 * KB)}` },
];

/**
 * `n` timed runs of f, after two untimed ones and a garbage collection (the perf suite runs with --expose-gc): the
 * median and the slowest. The limits are asserted on the median. A parser that got slow is slow on every call, so the
 * median shows it; one pause of the machine or the collector inside one call raises only the slowest, which is
 * printed and never asserted.
 */
function timed(f: () => void, n = 9): { median: number; max: number } {
  f();
  f();
  (globalThis as { gc?: () => void }).gc?.();
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = performance.now();
    f();
    ms.push(performance.now() - a);
  }
  ms.sort((x, y) => x - y);
  return { median: ms[Math.floor(ms.length / 2)], max: ms[ms.length - 1] };
}

const shell = (session_id: string, target: string): ExecEventInput => ({ ts: MC_T0, session_id, harness: "claude-code", kind: "shell", target, status: "ok" });

test(`parseGcloudCreate and colabMention on ${SHAPES.length} shapes of command line near 64 KB: the median call under 25 ms`, () => {
  let worst = { name: "", ms: 0 };
  let slowestMedian = { name: "", ms: 0 };
  for (const s of SHAPES) {
    assert.ok(s.cmd.length <= 64 * KB, `${s.name}: ${s.cmd.length} characters is inside the limit`);
    let got: ReturnType<typeof parseGcloudCreate> = null;
    const parse = timed(() => { got = parseGcloudCreate(s.cmd); });
    assert.equal((got as { names: string[] } | null)?.names[0] ?? null, s.vm, `${s.name}: the timed call read the command`);
    const colab = timed(() => { colabMention(s.cmd); });
    const ms = Math.max(parse.max, colab.max);
    if (ms > worst.ms) worst = { name: s.name, ms };
    const mid = Math.max(parse.median, colab.median);
    if (mid > slowestMedian.ms) slowestMedian = { name: s.name, ms: mid };
    assert.ok(parse.median < 25 * SLACK, `${s.name}: parseGcloudCreate took ${parse.median.toFixed(2)} ms (median of 9)`);
    assert.ok(colab.median < 25 * SLACK, `${s.name}: colabMention took ${colab.median.toFixed(2)} ms (median of 9)`);
  }
  console.log(`[bench] lease parsing, ${SHAPES.length} shapes near 64 KB: the slowest median took ${slowestMedian.ms.toFixed(2)} ms (${slowestMedian.name}); the slowest single call took ${worst.ms.toFixed(2)} ms (${worst.name})`);
  console.log(`[bench] load average: ${os.loadavg().map((x) => x.toFixed(1)).join(" ")} on ${os.availableParallelism()} CPUs`);
});

test(`registerLeases on the same ${SHAPES.length} shapes: the median call under 25 ms, and for a large command that names no lease under 1 ms`, () => {
  const { db } = tmpDb();
  const mission = String(seedMission(db).mission_id);
  let worst = { name: "", ms: 0 };
  let rows = 0;
  SHAPES.forEach((s, i) => {
    // A session of its own per shape: a session holds at most 10 leases, and the same target is registered once.
    const session = String(seedSession(db, { mission_id: mission, session_id: `synthetic-lease-bench-${i}` }).session_id);
    const ev = shell(session, s.cmd);
    let added = 0;
    const t = timed(() => { added += registerLeases(db, ev, MC_T0); });
    rows += added;
    if (t.max > worst.ms) worst = { name: s.name, ms: t.max };
    assert.ok(t.median < 25 * SLACK, `${s.name}: registerLeases took ${t.median.toFixed(2)} ms (median of 9)`);
    // The first call registers what the command names; the timed repeats find it there and add nothing.
    const expected = s.vm !== null || s.name === "Colab links" ? 1 : 0;
    assert.equal(added, expected, `${s.name}: ${added} lease rows`);
  });
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM watches WHERE created_by = 'auto_watcher' AND status = 'active'").get() as { n: number }).n), rows);
  let plainWorst = { name: "", ms: 0 };
  const session = String(seedSession(db, { mission_id: mission, session_id: "synthetic-lease-bench-plain" }).session_id);
  for (const s of PLAIN) {
    const ev = shell(session, s.cmd);
    let added = 0;
    const t = timed(() => { added += registerLeases(db, ev, MC_T0); }, 99);
    if (t.max > plainWorst.ms) plainWorst = { name: s.name, ms: t.max };
    assert.equal(added, 0, `${s.name}: no lease`);
    assert.ok(t.median < 1 * SLACK, `${s.name}: registerLeases took ${t.median.toFixed(3)} ms (median of 99)`);
  }
  console.log(`[bench] registerLeases, ${SHAPES.length} shapes near 64 KB: the slowest call took ${worst.ms.toFixed(2)} ms (${worst.name}); ${rows} lease rows`);
  console.log(`[bench] registerLeases, ${PLAIN.length} large commands with no lease: the slowest of 99 calls each took ${plainWorst.ms.toFixed(3)} ms (${plainWorst.name})`);
  db.close();
});

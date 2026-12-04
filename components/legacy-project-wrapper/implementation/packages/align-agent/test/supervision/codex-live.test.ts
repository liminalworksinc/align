import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openSyntheticCodexLedger, type SyntheticCodexAuthorizations, type SyntheticCodexTurnScope } from "../../src/supervision/coordination/codex-ledger.ts";
import { openLocalV3ScratchWorkspace } from "../../src/supervision/coordination/context-pack.ts";
import { createLiveCodexOrchestratorDriver } from "../../src/supervision/coordination/drivers/codex-live.ts";
import { selectLocalV3Codex } from "../../src/supervision/coordination/local-v3-live.ts";

type Options = Parameters<typeof createLiveCodexOrchestratorDriver>[0];
const mockCode = `import { createInterface } from 'node:readline';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const rl = createInterface({input:process.stdin});
const send = x => console.log(JSON.stringify(x));
const countFile=join(process.env.HOME,'turn-count');
const threadId='thread-fixture';
let resumed=false, initialized=false, turnId, scenario;
const usage=(totalTokens,id=turnId,thread=threadId)=>send({method:'thread/tokenUsage/updated',params:{threadId:thread,turnId:id,tokenUsage:{total:{totalTokens}}}});
const terminal=(status,id=turnId)=>send({method:'turn/completed',params:{threadId,turn:{id,status,items:[]}}});
rl.on('close',()=>{
 if(scenario==='bad final frame')console.log('not JSON');
 if(scenario==='unfinished final frame')process.stdout.write('{');
 if(scenario==='fail exit')process.exitCode=1;
 if(scenario==='late usage')usage(19);
});
rl.on('line',line=>{
 const {method,id,params:p}=JSON.parse(line);
 const r=result=>send({id,result});
 if(method==='initialize')return r({userAgent:'synthetic app-server'});
 if(method==='initialized'){initialized=true;return}
 if(!initialized)process.exit(2);
 if(method==='thread/start'||method==='thread/resume'){
  resumed=method==='thread/resume';
  if(resumed&&p.threadId!==threadId)process.exit(2);
  return r({thread:{id:threadId},cwd:process.cwd(),approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false}});
 }
 if(method==='turn/start'){
  const plan=JSON.parse(p.input[0].text);
  scenario=plan.goal;
  let count=0;
  try{count=Number(readFileSync(countFile,'utf8'))}catch{}
  writeFileSync(countFile,String(++count));
  if(p.threadId!==threadId||(!resumed&&plan.references))process.exit(2);
  turnId=scenario==='reuse turn one'?'turn-1':'turn-'+count;
  usage(999,'unrelated');usage(888,turnId,'foreign-thread');
  if(scenario==='usage before acceptance')usage(12);
  if(scenario==='foreign acceptance')return r({threadId:'other-thread',turn:{id:turnId,status:'inProgress'}});
  if(scenario==='missing acceptance thread')return r({turn:{id:turnId,status:'inProgress'}});
  r({threadId,turn:{id:turnId,status:'inProgress'}});
  if(scenario!=='no usage'&&scenario!=='usage before acceptance'){
   const total=resumed?42:12;
   usage(total);usage(total);usage(2);
  }
  if(scenario==='Stop at threshold'||scenario==='Stop without acknowledgement')return;
  if(scenario==='no terminal'){rl.close();process.stdin.destroy();return;}
  if(scenario==='edit documentation')writeFileSync('README.md','A small example.\\n');
  if(scenario==='unexpected note')writeFileSync('notes.tmp','temporary fixture note\\n');
  if(scenario==='other fixture file')writeFileSync('OTHER.md','An unrelated note.\\n');
  terminal('completed');return;
 }
 if(method==='turn/interrupt'){
  if(p.threadId!==threadId||p.turnId!==turnId)process.exit(2);
  if(scenario!=='Stop without acknowledgement')r({});
  terminal('interrupted');return;
 }
 process.exit(2);
});`;

function auth(scope: SyntheticCodexTurnScope): SyntheticCodexAuthorizations {
  const expiresAt = Date.now() + 60_000;
  return { localApproval: { ...scope, id: `local-${scope.binding.round}`, kind: "synthetic_local_approval", expiresAt },
    providerGrant: { ...scope, id: `grant-${scope.binding.round}`, kind: "synthetic_provider_grant", expiresAt } };
}

function setup(t: TestContext) {
  const fixture = mkdtempSync(join(realpathSync(tmpdir()), "align-codex-live-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const home = join(fixture, "home"), root = join(fixture, "repo"), receipts = join(fixture, "receipts");
  for (const dir of [home, root, receipts]) mkdirSync(dir, { mode: 0o700 });
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: root,
    env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  writeFileSync(join(root, "README.md"), "A smal example.\n");
  writeFileSync(join(root, "OTHER.md"), "An example note.\n");
  git("add", "README.md", "OTHER.md");
  git("-c", "user.name=Synthetic Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture base");
  const baseSha = git("rev-parse", "HEAD");
  const workspace = openLocalV3ScratchWorkspace(root, ["README.md", "OTHER.md"]);
  const script = join(home, "mock.mjs"); writeFileSync(script, mockCode);
  const ledger = openSyntheticCodexLedger(receipts);
  t.after(() => ledger.close());
  const binding = { workstreamId: "ws_doc", taskId: "task_doc", requestId: "req_first", ownerId: "fixture-owner",
    plannerSessionId: "sess_planner", executorSessionId: "sess_executor", executorEpoch: 1, round: 1, baseSha, headSha: baseSha };
  const plan = { workstream_id: binding.workstreamId, goal: "Review documentation typo", steps: [{ id: "edit", action: "Correct the typo", files: ["README.md"] }],
    verify: [{ check: "docs_assertion", expect: "pass" }], replan_if: ["ambiguous_requirement"], idempotency_key: "first" };
  const opts: Options = { workspace, ledger, mock: { script, home, accountId: "fixture-account" }, policyRevision: "fixture-1", current: () => true,
    authorizeFixture: auth, budget: () => "continue", verify: () => "completed" };
  const count = () => existsSync(join(home, "turn-count")) ? Number(readFileSync(join(home, "turn-count"), "utf8")) : 0;
  return { root, git, receipts, ledger, count, binding, plan, opts };
}

test("first and later authorizations bind the actual thread and exact projected bytes", async t => {
  const w = setup(t);
  const opts: Options = { ...w.opts, authorizeFixture: scope => {
    const { binding, threadId, bytes, digest, destination, accountId, policyRevision } = scope;
    const expected = JSON.stringify({ goal: binding.round === 1 ? w.plan.goal : "edit documentation", steps: w.plan.steps, verify: w.plan.verify,
      ...(binding.round === 2 ? { references: [{ path: "README.md", op: "read" }] } : {}) });
    assert.equal(threadId, "thread-fixture");
    assert.equal(bytes, Buffer.byteLength(expected));
    assert.equal(digest, createHash("sha256").update(expected).digest("hex"));
    assert.deepEqual({ destination, accountId, policyRevision }, { destination: "codex-app-server", accountId: "fixture-account", policyRevision: "fixture-1" });
    return auth(scope);
  }, verify: (binding, diff) => {
    assert.equal(diff.files, binding.round - 1);
    if (binding.round === 2) assert.equal(readFileSync(join(w.root, "README.md"), "utf8"), "A small example.\n");
    return binding.round === 1 ? "plan_review" : "completed";
  } };
  assert.deepEqual(selectLocalV3Codex("default"), { mode: "fixture", driver: "default" });
  const { driver: d } = selectLocalV3Codex("default", { mode: "synthetic_codex", options: opts });
  if (typeof d === "string") assert.fail("expected synthetic driver");
  const first = await d.round(w.binding, w.plan);
  assert.equal(first.status, "plan_review");
  assert.deepEqual(first.diff, { files: 0, additions: 0, deletions: 0 });
  assert.deepEqual(first.usage, { totalTokens: 12, deltaTokens: 12, complete: true });
  const binding = { ...w.binding, requestId: "req_second", round: 2, parentRequestId: "req_review" };
  const plan = { ...w.plan, task_id: binding.taskId, parent_request_id: binding.parentRequestId, idempotency_key: "second", goal: "edit documentation" };
  const context = { workstream_id: binding.workstreamId, task_id: binding.taskId, dispatch_request_id: binding.requestId,
    round: binding.round, source_session_id: binding.plannerSessionId, target_session_id: binding.executorSessionId,
    target_epoch: binding.executorEpoch, base_sha: binding.baseSha, head_sha: binding.headSha,
    files: [{ path: "README.md", event_id: 1, op: "read" }], diff_stat: first.diff };
  await assert.rejects(d.round(binding, plan, { ...context, target_epoch: 2 }));
  const second = await d.round(binding, plan, context);
  assert.equal(second.status, "completed"); assert.equal(second.threadId, first.threadId); assert.notEqual(second.turnId, first.turnId);
  assert.deepEqual(second.diff, { files: 1, additions: 1, deletions: 1 });
  assert.deepEqual(second.usage, { totalTokens: 42, deltaTokens: 30, complete: true });
});

test("missing, expired and mismatched approvals do not send content; consumed proof cannot send again", async t => {
  const w = setup(t);
  let supplied: Options["authorizeFixture"] = () => undefined;
  const options = { ...w.opts, authorizeFixture: (scope: SyntheticCodexTurnScope) => supplied(scope) };
  const d = createLiveCodexOrchestratorDriver(options);
  const deny = async () => { await assert.rejects(d.round(w.binding, w.plan)); assert.equal(w.count(), 0); };
  await deny();
  supplied = scope => ({ ...auth(scope), providerGrant: undefined! }); await deny();
  supplied = scope => ({ ...auth(scope), localApproval: { ...auth(scope).localApproval, threadId: "different-thread" } }); await deny();
  for (const patch of [{ expiresAt: 1 }, { digest: "0".repeat(64) }, { bytes: 1 }, { threadId: "different-thread" },
    { accountId: "different-account" }, { destination: "different-destination" }, { policyRevision: "different-revision" },
    { binding: { ...w.binding, headSha: "0".repeat(40) } }]) {
    supplied = scope => ({ ...auth(scope), providerGrant: { ...auth(scope).providerGrant, ...patch } as SyntheticCodexAuthorizations["providerGrant"] });
    await deny();
  }
  supplied = auth;
  assert.equal((await d.round(w.binding, w.plan)).status, "completed");
  const replay = createLiveCodexOrchestratorDriver(options);
  await assert.rejects(replay.round(w.binding, w.plan));
  assert.equal(w.count(), 1);
});

test("accepted turn identifiers are not reusable across the full fixture thread history", async t => {
  const w = setup(t);
  const d = createLiveCodexOrchestratorDriver({ ...w.opts, verify: () => "plan_review" });
  assert.equal((await d.round(w.binding, w.plan)).turnId, "turn-1");
  let binding = { ...w.binding, round: 2, requestId: "req_second", parentRequestId: "req_review1" };
  let plan = { ...w.plan, task_id: binding.taskId, parent_request_id: binding.parentRequestId };
  assert.equal((await d.round(binding, plan)).turnId, "turn-2");
  binding = { ...binding, round: 3, requestId: "req_third", parentRequestId: "req_review2" };
  plan = { ...plan, parent_request_id: binding.parentRequestId, goal: "reuse turn one" };
  const result = await d.round(binding, plan);
  assert.equal(result.status, "blocked"); assert.equal(result.turnId, null);
  assert.deepEqual(result.usage, { totalTokens: 42, deltaTokens: 0, complete: false });
});

for (const scenario of ["bad final frame", "unfinished final frame", "fail exit", "missing acceptance thread", "foreign acceptance", "no terminal", "no usage"]) {
  test(`${scenario}: no successful handback and durable incomplete usage`, async t => {
    const w = setup(t);
    const d = createLiveCodexOrchestratorDriver({ ...w.opts, verify: () => assert.fail("verification must not run") });
    const result = await d.round(w.binding, { ...w.plan, goal: scenario });
    assert.equal(result.status, "blocked");
    assert.equal(result.stop?.confirmed, false);
    assert.equal(result.usage.complete, false);
    assert.equal(result.totalTokens, ["missing acceptance thread", "foreign acceptance", "no usage"].includes(scenario) ? 0 : 12);
    const reopened = openSyntheticCodexLedger(w.receipts);
    try { assert.deepEqual(reopened.usage(1), result.usage); } finally { reopened.close(); }
  });
}

for (const [scenario, total] of [["late usage", 19], ["usage before acceptance", 12]] as const) {
  test(`${scenario}: owned usage is included`, async t => {
    const w = setup(t);
    const result = await createLiveCodexOrchestratorDriver(w.opts).round(w.binding, { ...w.plan, goal: scenario });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.usage, { totalTokens: total, deltaTokens: total, complete: true });
  });
}

for (const scenario of ["unexpected note", "other fixture file"]) {
  test(`${scenario}: independent inventory blocks verification`, async t => {
    const w = setup(t);
    // The inventory doesn't delegate path authority to Git ignore rules.
    writeFileSync(join(w.root, ".git", "info", "exclude"), "notes.tmp\n");
    const d = createLiveCodexOrchestratorDriver({ ...w.opts, verify: () => assert.fail("verification must not run") });
    const result = await d.round(w.binding, { ...w.plan, goal: scenario });
    assert.equal(result.status, "blocked"); assert.equal(result.diff, null);
    assert.equal(result.usage.complete, true); // inventory and usage evidence are independent
  });
}

test("preexisting unexpected or out-of-plan fixture paths are refused before the turn", async t => {
  const w = setup(t);
  const d = createLiveCodexOrchestratorDriver(w.opts);
  await assert.rejects(d.round(w.binding, { ...w.plan, steps: [{ ...w.plan.steps[0], files: ["NOT-REGISTERED.md"] }] }));
  writeFileSync(join(w.root, "notes.tmp"), "fixture note\n");
  await assert.rejects(d.round(w.binding, w.plan));
  assert.equal(w.count(), 0);
});

for (const scenario of ["Stop at threshold", "Stop without acknowledgement"]) {
  test(`${scenario}: report write, acknowledgement and reap separately without confirming STOP`, async t => {
    const w = setup(t);
    const d = createLiveCodexOrchestratorDriver({ ...w.opts,
      budget: (_binding, total) => total >= 10 ? "stop" : "continue", verify: () => assert.fail("interrupted") });
    const result = await d.round(w.binding, { ...w.plan, goal: scenario });
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.usage, { totalTokens: 12, deltaTokens: 12, complete: false });
    assert.deepEqual(result.stop, { interrupt_sent: true, interrupt_acknowledged: scenario === "Stop at threshold", process_reaped: true, confirmed: false });
    await assert.rejects(d.round(w.binding, w.plan));
  });
}

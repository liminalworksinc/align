import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLocalV3ScratchWorkspace } from "../../src/supervision/coordination/context-pack.ts";
import { createLiveCodexOrchestratorDriver, smokeCodexInitialize } from "../../src/supervision/coordination/drivers/codex-live.ts";
import { selectLocalV3Codex } from "../../src/supervision/coordination/local-v3-live.ts";

const stock = "/opt/homebrew/bin/codex";
const mockCode = `import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const rl = createInterface({input:process.stdin});
const send = x => console.log(JSON.stringify(x));
let resumed=false, initialized=false;
rl.on('line',line=>{
 const {method,id,params:p}=JSON.parse(line);
 const r=result=>send({id,result});
 if(method==='initialize')return r({userAgent:'synthetic app-server'});
 if(method==='initialized'){initialized=true;return}
 if(!initialized)process.exit(2);
 const threadId='thread-fixture';
 if(method==='thread/start'||method==='thread/resume'){
  resumed=method==='thread/resume';
  if(resumed&&p.threadId!==threadId)process.exit(2);
  return r({thread:{id:threadId},cwd:process.cwd(),approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false}});
 }
 if(method==='turn/start'){
  const turnId=resumed?'second':'first';
  const plan=JSON.parse(p.input[0].text);
  if(p.threadId!==threadId||(!resumed&&plan.references)|| (resumed&&plan.references?.[0]?.path!=='README.md'))process.exit(2);
  const usage=(totalTokens,id=turnId)=>send({method:'thread/tokenUsage/updated',params:{threadId,turnId:id,tokenUsage:{total:{totalTokens}}}});
  usage(999,'unrelated');
  r({threadId,turn:{id:turnId,status:'inProgress'}});
  usage(resumed?42:12);usage(resumed?42:12);usage(2);
  if(plan.goal==='Stop at threshold')return;
  if(resumed)writeFileSync('README.md','A small example.\\n');
  send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[]}}});return;
 }
 if(method==='turn/interrupt'){
  if(p.threadId!==threadId||p.turnId!=='first')process.exit(2);
  r({});send({method:'turn/completed',params:{threadId,turn:{id:p.turnId,status:'interrupted'}}});return;
 }
 process.exit(2);
});`;

function setup(t: TestContext) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "align-codex-live-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".codex"), { mode: 0o700 });
  const root = join(home, "repo"); mkdirSync(root, { mode: 0o700 });
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: root, env: { HOME: home, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  writeFileSync(join(root, "README.md"), "A smal example.\n");
  git("add", "README.md"); git("-c", "user.name=Synthetic Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture base");
  const baseSha = git("rev-parse", "HEAD");
  const workspace = openLocalV3ScratchWorkspace(root, ["README.md"]);
  const executable = join(home, "codex"); writeFileSync(executable, "#!/bin/sh\nexit 2\n", { mode: 0o700 }); chmodSync(executable, 0o700);
  const script = join(home, "mock.mjs"); writeFileSync(script, mockCode);
  const binding = { workstreamId: "ws_doc", taskId: "task_doc", requestId: "req_first", ownerId: "fixture-owner",
    plannerSessionId: "sess_planner", executorSessionId: "sess_executor", executorEpoch: 1, round: 1, baseSha, headSha: baseSha };
  const plan = { workstream_id: binding.workstreamId, goal: "Review documentation typo", steps: [{ id: "edit", action: "Correct the typo", files: ["README.md"] }],
    verify: [{ check: "docs_assertion", expect: "pass" }], replan_if: ["ambiguous_requirement"], idempotency_key: "first" };
  return { home, root, workspace, profile: { executable, home, accountId: "fixture", isolatedNoTools: true as const }, mock: { script }, binding, plan };
}

test("exact approvals, stable thread, scoped delta and independent diff in two synthetic rounds", async t => {
  const w = setup(t);
  const observed: number[] = [];
  let authorized = false, approvals = 0;
  const opts = { ...w, current: () => true, consumeApproval: (_binding: unknown, digest: string, threadId?: string) => {
    if (!authorized) return false;
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(threadId, approvals === 0 ? undefined : "thread-fixture");
    approvals++; authorized = false; return true;
  }, budget: () => "continue" as const, recordUsage: (u: { delta: number }) => observed.push(u.delta),
    verify: (binding: { round: number }, diff: { files: number }) => {
      assert.equal(diff.files, binding.round - 1);
      if (binding.round === 2) assert.equal(readFileSync(join(w.root, "README.md"), "utf8"), "A small example.\n");
      return binding.round === 1 ? "plan_review" as const : "completed" as const;
    } };
  assert.equal(selectLocalV3Codex("default").mode, "fixture");
  const d = createLiveCodexOrchestratorDriver(opts);
  await assert.rejects(d.round(w.binding, w.plan));
  authorized = true;
  const first = await d.round(w.binding, w.plan);
  assert.equal(first.status, "plan_review");
  assert.deepEqual(first.diff, { files: 0, additions: 0, deletions: 0 });
  const binding = { ...w.binding, requestId: "req_second", round: 2, parentRequestId: "req_review" };
  const plan = { ...w.plan, task_id: binding.taskId, parent_request_id: binding.parentRequestId, idempotency_key: "second" };
  const context = { workstream_id: binding.workstreamId, task_id: binding.taskId, dispatch_request_id: binding.requestId,
    round: binding.round, source_session_id: binding.plannerSessionId, target_session_id: binding.executorSessionId,
    target_epoch: binding.executorEpoch, base_sha: binding.baseSha, head_sha: binding.headSha,
    files: [{ path: "README.md", event_id: 1, op: "read" }], diff_stat: first.diff };
  await assert.rejects(d.round(binding, plan, context));
  authorized = true;
  await assert.rejects(d.round(binding, plan, { ...context, target_epoch: 2 }));
  const second = await d.round(binding, plan, context);
  assert.equal(second.status, "completed"); assert.equal(second.threadId, first.threadId); assert.notEqual(second.turnId, first.turnId);
  assert.deepEqual(second.diff, { files: 1, additions: 1, deletions: 1 });
  assert.equal(second.totalTokens, 42); assert.deepEqual(observed, [12, 30]); assert.equal(approvals, 2);
});

test("threshold interrupts and reaps the owned child without claiming wider STOP", async t => {
  const w = setup(t);
  const d = createLiveCodexOrchestratorDriver({ ...w, current: () => true, consumeApproval: () => true,
    budget: (_binding, total) => total >= 10 ? "stop" : "continue", recordUsage: () => {}, verify: () => assert.fail("interrupted") });
  const result = await d.round(w.binding, { ...w.plan, goal: "Stop at threshold" });
  assert.equal(result.status, "blocked"); assert.equal(result.totalTokens, 12);
  assert.deepEqual(result.stop, { interrupt_sent: true, process_reaped: true, confirmed: false });
  await assert.rejects(d.round(w.binding, w.plan));
});

test("stock Codex initializes with an empty isolated profile and no turn", {
  skip: process.env.ALIGN_CODEX_V3_HANDSHAKE !== "1" && "explicit isolated stock handshake only",
}, async t => {
  assert.ok(existsSync(stock));
  const w = setup(t);
  await smokeCodexInitialize({ ...w.profile, executable: stock });
});

// End to end against test/fake-server.ts: CLI subprocesses, the built hooks, and repeated sync passes (what the hooks
// start in the background), run in-process so the tests can pace them.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { after, describe, test } from "node:test";
import { decisionWindowStart } from "../src/decision-model.ts";
import { signalsAllowed, uploadActivity } from "../src/activity.ts";
import { enqueue } from "../src/share.ts";
import { attributedCommit, happened, verdictsOf } from "../src/hooks/evidence.ts";
import { exampleCrossings } from "../src/shared/drift.ts";
import { takeLease } from "../src/lease.ts";
import { kvSet } from "../src/db.ts";
import { getShare } from "../src/hot.ts";
import { setRule } from "../src/shared/rules.ts";
import { credentialsFile, loadCredentials, saveCredentials } from "../src/api.ts";
import { prepareExcerpt, terminalText } from "../src/excerpts.ts";
import { readTurn } from "../src/analysis-transcript.ts";
import { inspectAnalysis, pathMatches, runAnalysis, turnResultsOff } from "../src/analysis.ts";
import { syncOnce } from "../src/sync.ts";
import { sessionKey } from "../src/keys.ts";
import { layout, localId } from "../src/shared/layout.ts";
import { answerCommits } from "../src/shared/commits-notice.ts";
import { readJson } from "../src/shared/fsx.ts";
import type { AsksFile, HotState } from "../src/shared/types.ts";
import { FakeServer } from "./fake-server.ts";
import { pathHash, record, repoIdentity } from "../src/hooks/siblings.ts";
import { appendLines, claudeAssistant, claudeUser, ctxFor, makeEnv, rows, runCli, runCliAsPerson, runHook, touch, usage, waitFor, writeLines, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const FAST = {
  ALIGN_DEVICE_POLL_SCALE_MS: "10",
  ALIGN_OUTBOX_MAX_BACKOFF_MS: "200",
};

async function world(opts: { accessTtl?: number } = {}) {
  const fake = new FakeServer({ accessTtl: opts.accessTtl ?? 3600 });
  await fake.start();
  const t = makeEnv({ ALIGN_SERVER: fake.url, ...FAST });
  cleanups.push(() => t.cleanup());
  cleanups.push(() => fake.stop());
  return { fake, t };
}

async function login(t: TestEnv): Promise<string> {
  const r = await runCli(t, ["login", "--name", "Test Mac"]);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout;
}

/** Stand-in for hooks firing during a session: one sync pass every 100 ms until halted. */
async function startSyncing(t: TestEnv) {
  const ctx = ctxFor(t);
  let running = true;
  let busy: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    busy = busy.then(() => (running ? syncOnce(ctx, { tailBudgetMs: 200 }).catch(() => undefined) : undefined));
  }, 100);
  const halt = async () => {
    if (!running) return;
    running = false;
    clearInterval(timer);
    await busy;
    ctx.db.close();
  };
  cleanups.push(halt);
  return { ctx, halt };
}

/** The person turns a kind of sharing on or off for this machine, in the browser. */
const choose = (fake: FakeServer, t: TestEnv, share: "results" | "excerpts", on = true) =>
  fake.chooseInBrowser(loadCredentials(t.home)!.device_id, share, on);

const hot = (t: TestEnv, sid: string) => readJson<HotState>(layout.hot(t.home, localId("claude-code", sid)));
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

describe("e2e", () => {
  test("login, share, usage, goal_version delta, binding_changed epoch, offline queue, stop latch, suspension", async () => {
    const { fake, t } = await world({ accessTtl: 122 });
    const loginOut = await login(t);
    const loginAt = Date.now();
    assert.match(loginOut, /BCDF-GHJK/);
    assert.match(loginOut, /Signed in as Sean/);
    assert.ok(fake.log.some((l) => l.path === "/api/v2/device/token" && l.status === 400), "polled through slow_down/pending");
    assert.ok(!fake.log.some((l) => l.origin), "agent never sends Origin");
    const creds = loadCredentials(t.home)!;
    assert.match(creds.device_id, /^dv_/);
    assert.equal(fs.statSync(credentialsFile(t.home)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(layout.deviceKey(t.home)).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(layout.feed(t.home, "ws_acme")));

    // A Claude session already running before the share.
    const SID = "aaaaaaaa-1111-2222-3333-444444444444";
    const cwd = path.join(t.root, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    assert.equal(runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd }).stdout, "");
    assert.equal(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p1", prompt: "start work", cwd }).stdout, "");
    const transcript = path.join(t.claudeDir, "projects", "-repo", `${SID}.jsonl`);
    writeLines(transcript, [
      { ...claudeUser(SID, "p1", iso(1500)), cwd },
      { ...claudeAssistant(SID, "req_1", iso(1000), usage(10, 5, 100, 20, 0)), cwd, message: { ...claudeAssistant(SID, "req_1", iso(1000), usage(10, 5, 100, 20, 0)).message, content: [{ type: "text", text: "CANARY-TRANSCRIPT" }] } },
    ]);

    const { ctx, halt } = await startSyncing(t);
    const reply = (id: string) => appendLines(transcript, [{ ...claudeAssistant(SID, id, new Date().toISOString(), usage(100, 50, 1000, 10, 0)), cwd }]);

    // Share from session start, with preview and explicit confirmation.
    const share = await runCli(t, ["share", "--latest", "--workspace", "Acme", "--goal", "Ship the v2", "--yes"]);
    assert.equal(share.code, 0, share.stderr);
    assert.match(share.stdout, /Share preview\. Nothing has been uploaded yet\./);
    assert.match(share.stdout, /Never sent: prompts/);
    const skey = sessionKey(ctx.secret, "ws_acme", "claude-code", SID);
    await waitFor(() => fake.sessions.has(skey), 5000, "session PUT");
    const sess = fake.sessions.get(skey)!;
    assert.equal(sess.body.harness, "claude-code");
    assert.match(sess.body.repo_key, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!JSON.stringify(sess.body).includes(cwd), "no paths uploaded");
    await waitFor(() => fake.usage.size === 1, 5000, "first usage row");
    const firstEpoch = [...fake.epochs.values()][0];
    assert.equal(firstEpoch.goal_id, "g_ship");
    assert.equal(firstEpoch.origin, "hand");
    assert.equal([...fake.usage.values()][0].epoch_id, firstEpoch.epoch_id);
    assert.equal([...fake.usage.values()][0].basis, "api_usd", "no oauthAccount in the sandbox .claude.json");

    // First prompt after sharing: the goal arrives as a short delta.
    await waitFor(() => hot(t, SID)?.share?.state === "shared", 15_000, "hot shared");
    const bound = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p1b", prompt: "continue", cwd }).stdout);
    assert.match(bound.hookSpecificOutput.additionalContext, /counts toward goal "Ship the v2 onboarding flow"/);

    // goal_version: received on durable write, delta on the next prompt, applied after injection.
    const g2 = fake.bumpGoal("ws_acme", "g_ship", { title: "Ship the v2 onboarding flow with SSO" });
    const d1 = fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [skey], goal: g2, binding: null });
    await waitFor(() => fake.receipts.some((r) => r.id === d1.id && r.state === "received"), 5000, "received d1");
    await waitFor(() => hot(t, SID)?.goal?.version === 2, 15_000, "hot v2");
    const upd = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p2", prompt: "next", cwd }).stdout);
    assert.match(upd.hookSpecificOutput.additionalContext, /is now v2/);
    assert.ok(upd.hookSpecificOutput.additionalContext.length <= 300);
    await waitFor(() => fake.receipts.some((r) => r.id === d1.id && r.state === "applied"), 5000, "applied d1");
    assert.equal(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p2b", prompt: "quiet", cwd }).stdout, "");

    // The race: the goals feed delivers v3 before its goal_version directive is polled. The directive must still count
    // as received (not stale), and as applied at once: the context is at v3 already.
    const gRace = fake.bumpGoal("ws_acme", "g_ship", { title: "Ship the v2 onboarding flow with SSO and SCIM" });
    runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p3a", prompt: "go on", cwd });
    await waitFor(() => hot(t, SID)?.goal?.version === 3, 15_000, "feed delivers v3 first");
    runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p3b", prompt: "go on", cwd });
    const dRace = fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [skey], goal: gRace, binding: null });
    await waitFor(() => fake.receipts.some((r) => r.id === dRace.id && r.state === "received"), 5000, "received dRace");
    await waitFor(() => fake.receipts.some((r) => r.id === dRace.id && r.state === "applied"), 5000, "applied after the feed raced it");

    // binding_changed: new epoch opens at the next root turn; later usage carries it.
    const perf = fake.goals.get("ws_acme")!.find((g) => g.id === "g_perf")!;
    const d2 = fake.pushDirective({ ws: "ws_acme", kind: "binding_changed", session_keys: [skey], goal: perf, binding: { goal_id: "g_perf", effective: "next_root_turn", cause: "alignment:al_1" } });
    await waitFor(() => hot(t, SID)?.pending_binding?.goal_id === "g_perf", 15_000, "pending binding");
    const sw = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p3", prompt: "switch", cwd }).stdout);
    assert.match(sw.hookSpecificOutput.additionalContext, /counts toward goal "Cut hook latency"/);
    const ep3 = await waitFor(() => [...fake.epochs.values()].find((e) => e.root_turn === "p3"), 5000, "epoch at p3");
    assert.equal(ep3.cause, `directive:${d2.id}`);
    assert.equal(ep3.goal_id, "g_perf");
    assert.equal(ep3.origin, "alignment");
    appendLines(transcript, [{ ...claudeUser(SID, "p3", new Date().toISOString()), cwd }]);
    reply("req_3");
    await waitFor(() => [...fake.usage.values()].some((u) => u.epoch_id === ep3.epoch_id), 5000, "usage in new epoch");
    await waitFor(() => fake.receipts.some((r) => r.id === d2.id && r.state === "applied"), 5000, "applied d2");
    assert.ok(![...fake.usage.values()].some((u) => JSON.stringify(u).includes("CANARY")), "no canary text in uploads");

    // Offline: usage and a directive queue up, then flush on reconnect.
    fake.setOffline(true);
    reply("req_4");
    const g3 = fake.bumpGoal("ws_acme", "g_perf", { status: "achieved" });
    const d3 = fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [skey], goal: g3, binding: null });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(rows(ctx, "SELECT * FROM requests WHERE uploaded=0 AND finalized=1").length, 1, "req_4 waits locally");
    fake.setOffline(false);
    await waitFor(() => fake.usage.size === 3, 8000, "req_4 after reconnect");
    await waitFor(() => fake.receipts.some((r) => r.id === d3.id && r.state === "received"), 8000, "d3 after reconnect");

    // Stop latch: enforced receipt, PreToolUse denies; resume clears it.
    const d4 = fake.pushDirective({ ws: "ws_acme", kind: "stop", session_keys: [skey], goal: null, binding: null });
    await waitFor(() => fake.receipts.some((r) => r.id === d4.id && r.state === "enforced"), 5000, "enforced");
    const deny = JSON.parse(runHook(t, "claude", "PreToolUse", { session_id: SID, tool_name: "Bash", tool_input: { command: "make deploy" } }).stdout);
    assert.equal(deny.hookSpecificOutput.permissionDecision, "deny");
    const d5 = fake.pushDirective({ ws: "ws_acme", kind: "resume", session_keys: [skey], goal: null, binding: null });
    await waitFor(() => fake.receipts.some((r) => r.id === d5.id && r.state === "received"), 5000, "resume received");
    await waitFor(() => !fs.existsSync(layout.latch(t.home, localId("claude-code", SID))), 3000, "latch cleared");
    const resumed = JSON.parse(runHook(t, "claude", "PreToolUse", { session_id: SID, tool_name: "Bash" }).stdout);
    assert.equal(resumed.hookSpecificOutput.permissionDecision, undefined, "tools allowed again");
    assert.match(resumed.hookSpecificOutput.additionalContext, /now v2 \(achieved\)/, "the update queued while offline lands at this tool call");
    assert.equal(runHook(t, "claude", "PreToolUse", { session_id: SID, tool_name: "Bash" }).stdout, "", "then 0 bytes");

    // binding_suspended: uploads stop; the user is told at the next prompt; the model hears the binding ended.
    const d6 = fake.pushDirective({ ws: "ws_acme", kind: "binding_suspended", session_keys: [skey], goal: null, binding: null });
    await waitFor(() => fake.receipts.some((r) => r.id === d6.id && r.state === "received"), 5000, "suspend received");
    const before = fake.usage.size;
    const hitsBefore = fake.log.filter((l) => l.path.endsWith("/usage")).length;
    reply("req_5");
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(fake.usage.size, before, "no upload while suspended");
    assert.equal(fake.log.filter((l) => l.path.endsWith("/usage")).length, hitsBefore, "no usage calls while suspended");
    const susp = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p5", prompt: "go on", cwd }).stdout);
    assert.match(susp.systemMessage, /usage is paused/);
    assert.match(susp.hookSpecificOutput.additionalContext, /no longer bound/);
    await waitFor(() => fake.receipts.some((r) => r.id === d6.id && r.state === "applied"), 5000, "suspend applied");

    // Rebinding a suspended session, as the notice says: the next root turn opens an epoch and the share is shared again.
    const lid = localId("claude-code", SID);
    const rebind = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x6", prompt: "::align bind Ship", cwd }).stdout);
    assert.match(rebind.reason, /counts toward "Ship/);
    await waitFor(() => !!readJson<HotState>(layout.hot(t.home, lid))?.pending_binding, 5000, "pending binding in hot state");
    runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p6", prompt: "carry on", cwd });
    await waitFor(() => [...fake.epochs.values()].some((e) => e.root_turn === "p6"), 5000, "epoch at p6 after rebind");
    await waitFor(() => (ctx.db.prepare("SELECT state FROM shares WHERE local_id=?").get(lid) as { state: string }).state === "shared", 5000, "shared again");

    // Key-bound refresh ran with valid signatures (access TTL 122 s forces refresh after ~2 s).
    await new Promise((r) => setTimeout(r, Math.max(0, loginAt + 2500 - Date.now())));
    await runCli(t, ["sync"]);
    assert.ok(fake.refreshes > 0, "at least one signed refresh");
    assert.ok([...fake.devices.values()].every((d) => !d.revoked), "rotation never reused a refresh token");

    // Local ledger never stored canary text.
    const dbText = fs.readFileSync(layout.db(t.home)).toString("latin1");
    assert.ok(!dbText.includes("CANARY"), "no prompt or transcript text in align.db");
    await halt();
  });

  test("align goals shows visibility as private, team or workspace (an older server's pod reads as team)", async () => {
    const { fake, t } = await world();
    await login(t);
    const ws = fake.goals.get("ws_acme")!;
    ws[1] = { ...ws[1], visibility: "team", team: { id: "pod_core", name: "Core" } };
    ws[2] = { ...ws[2], visibility: "pod" };
    const r = await runCli(t, ["goals", "--refresh"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /g_ship +v1 +active +workspace +Ship the v2 onboarding flow/);
    assert.match(r.stdout, /g_perf +v1 +active +team +Cut hook latency/);
    assert.match(r.stdout, /g_theirs +v1 +active +team +Someone else's private plan/);
    assert.doesNotMatch(r.stdout, / pod /);
    assert.match(r.stdout, /\* = you can bind a session to it now\./);
  });

  test("private session causes zero session or usage hits while signed in", async () => {
    const { fake, t } = await world();
    await login(t);
    const { halt, ctx } = await startSyncing(t);
    const SID = "bbbbbbbb-1111-2222-3333-444444444444";
    runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd: t.root });
    runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "q1", prompt: "private work", cwd: t.root });
    writeLines(path.join(t.claudeDir, "projects", "-p", `${SID}.jsonl`), [claudeUser(SID, "q1", iso(500)), claudeAssistant(SID, "req_p1", iso(400), usage(1, 1)), claudeAssistant(SID, "req_p2", iso(300), usage(2, 2))]);
    await waitFor(() => rows(ctx).length === 2, 3000, "local rows");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fake.sessionHits(), 0);
    assert.equal(fake.usage.size, 0);
    const list = await runCli(t, ["sessions"]);
    assert.match(list.stdout, /private/);
    assert.match(list.stdout, /estimate/);
    await halt();
  });

  test("in-session ::align share needs confirm, then shares from start; bind applies at the next root turn", async () => {
    const { fake, t } = await world();
    await login(t);
    const { ctx, halt } = await startSyncing(t);
    const SID = "dddddddd-1111-2222-3333-444444444444";
    runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd: t.root });
    writeLines(path.join(t.claudeDir, "projects", "-d", `${SID}.jsonl`), [claudeUser(SID, "d1", iso(900)), claudeAssistant(SID, "req_d1", iso(800), usage(2, 2))]);
    const preview = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x", prompt: "::align share Ship" }).stdout);
    assert.equal(preview.decision, "block");
    assert.match(preview.reason, /Type `::align share Ship confirm`/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fake.sessionHits(), 0, "preview alone uploads nothing");
    const ok = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x2", prompt: "::align share Ship confirm" }).stdout);
    assert.match(ok.reason, /sharing requested/);
    const skey = sessionKey(ctx.secret, "ws_acme", "claude-code", SID);
    await waitFor(() => fake.usage.size === 1, 5000, "usage from session start");
    assert.equal([...fake.epochs.values()][0].goal_id, "g_ship");
    assert.equal([...fake.epochs.values()][0].origin, "hand");
    // CLI bind: pending until the next root turn opens the epoch.
    const b = await runCli(t, ["bind", SID.slice(0, 8), "--goal", "g_perf"]);
    assert.equal(b.code, 0, b.stderr);
    assert.equal(fake.epochs.size, 1);
    const next = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "d2", prompt: "next" }).stdout);
    assert.match(next.hookSpecificOutput.additionalContext, /Cut hook latency/);
    const ep = await waitFor(() => [...fake.epochs.values()].find((e) => e.root_turn === "d2"), 5000, "epoch at d2");
    assert.equal(ep.cause, "manual");
    assert.equal(ep.origin, "hand");
    // In-session bind to a goal that is not the person's own or their team's is refused locally, without claiming an
    // alignment would make it bindable (an alignment moves its sessions by itself).
    const refused = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x3", prompt: "::align bind Someone" }).stdout);
    assert.match(refused.reason, /you can't share sessions on "Someone else's private plan": it has no team, so only the goal's owner, Sean, can\. Ask Sean to give it a team you are in\. If an approved alignment lists this session, Align moves it there by itself\./);
    assert.doesNotMatch(refused.reason, /needs an approved alignment/);
    void skey;
    await halt();
  });

  test("sync keeps uploading usage and shows Not recorded when the server stores a null epoch origin", async () => {
    const { fake, t } = await world();
    fake.dropEpochOrigin = true;
    await login(t);
    const sid = "dddddddd-1111-2222-3333-555555555555";
    runHook(t, "claude", "SessionStart", { session_id: sid, source: "startup", cwd: t.root });
    writeLines(path.join(t.claudeDir, "projects", "-d", `${sid}.jsonl`), [
      claudeUser(sid, "d1", iso(900)), claudeAssistant(sid, "req_d1", iso(800), usage(2, 2)),
    ]);
    const prompt = (text: string) => JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: sid, prompt_id: text, prompt: text }).stdout).reason;
    const ctx = ctxFor(t);
    try {
      await syncOnce(ctx, { tailBudgetMs: 200 });
      prompt("::align share Ship");
      assert.match(prompt("::align share Ship confirm"), /sharing requested/);
      await syncOnce(ctx, { tailBudgetMs: 200 });
      const row = ctx.db.prepare("SELECT origin, synced FROM epochs WHERE local_id=?").get(localId("claude-code", sid));
      assert.equal(row?.synced, 1);
      assert.equal(row?.origin, null);
      assert.match(prompt("::align status"), /Sharing source: Not recorded/);
      assert.equal(fake.usage.size, 1);
    } finally {
      ctx.db.close();
    }
  });

  test("a repo hint changes share origin only for that session and goal", async () => {
    const { fake, t } = await world();
    fake.bumpGoal("ws_acme", "g_ship", { anchors: { repos: ["team/project"], branch_patterns: [], issues: [] } });
    await login(t);
    const cwd = path.join(t.root, "project");
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(cwd, ".git", "config"), '[remote "origin"]\n  url = https://example.test/team/project.git\n');
    const start = (sid: string, source = "startup") => {
      const result = runHook(t, "claude", "SessionStart", { session_id: sid, source, cwd }).stdout;
      return result ? JSON.parse(result).systemMessage ?? "" : "";
    };
    const prompt = (sid: string, text: string) => JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: sid, prompt_id: text, prompt: text, cwd }).stdout).reason;
    const first = "11111111-1111-2222-3333-444444444444";
    const second = "22222222-1111-2222-3333-444444444444";
    const third = "33333333-1111-2222-3333-444444444444";
    const fourth = "44444444-1111-2222-3333-444444444444";
    assert.match(start(first), /matches goal "Ship/);
    assert.doesNotMatch(start(first), /matches goal/, "the hint appears once in the session");
    assert.match(start(second), /matches goal "Ship/);
    assert.doesNotMatch(start(third, "fork"), /matches goal/);
    assert.match(start(fourth), /matches goal "Ship/);

    prompt(first, "::align share Ship");
    assert.match(prompt(first, "::align share Ship confirm"), /sharing requested/);
    const otherGoal = await runCli(t, ["share", second, "--workspace", "ws_acme", "--goal", "g_perf", "--yes"]);
    assert.equal(otherGoal.code, 0, otherGoal.stderr);
    const noHint = await runCli(t, ["share", third, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"]);
    assert.equal(noHint.code, 0, noHint.stderr);
    prompt(fourth, "::align share --dir Ship");
    const hintedFolder = prompt(fourth, "::align share --dir Ship confirm");
    assert.match(hintedFolder, /This session too/);
    const ctx = ctxFor(t);
    try {
      await syncOnce(ctx, {});
      for (const [sid, origin] of [[first, "anchor_hint"], [second, "hand"], [third, "hand"], [fourth, "anchor_hint"]]) {
        const key = sessionKey(ctx.secret, "ws_acme", "claude-code", sid);
        assert.equal([...fake.epochs.values()].find((e) => e.session_key === key)?.origin, origin);
        const row = ctx.db.prepare("SELECT origin FROM epochs WHERE local_id=?").get(localId("claude-code", sid));
        assert.equal(row?.origin, origin);
      }
      assert.match(prompt(first, "::align status"), /Sharing source: After a repo hint/);
    } finally {
      ctx.db.close();
    }
  });

  test("folder rule: CLI share --dir shares new sessions from start with the envelope; forks stay private; unshare --dir stops it", async () => {
    const { fake, t } = await world();
    await login(t);
    const repo = path.join(t.root, "repo-a");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    const preview = await runCli(t, ["share", "--dir", repo, "--workspace", "ws_acme", "--goal", "g_ship"]);
    assert.match(preview.stdout, /Not changed/);
    assert.equal((await runCli(t, ["rules"])).stdout.trim(), "No folder rules. Every session is private until you share it.");
    const ok = await runCli(t, ["share", "--dir", repo, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match((await runCli(t, ["rules"])).stdout, /repo-a +-> +Acme \/ Ship/);
    const { ctx, halt } = await startSyncing(t);
    const SID = "ffffffff-1111-2222-3333-444444444444";
    const start = JSON.parse(runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd: path.join(repo, "sub") }).stdout);
    assert.match(start.systemMessage, /shared with Acme for "Ship/);
    assert.match(start.hookSpecificOutput.additionalContext, /Ship/, "full envelope at startup from the folder rule");
    writeLines(path.join(t.claudeDir, "projects", "-f", `${SID}.jsonl`), [claudeUser(SID, "f1", new Date(Date.now() + 1000).toISOString()), claudeAssistant(SID, "req_f1", new Date(Date.now() + 2000).toISOString(), usage(2, 2))]);
    await waitFor(() => fake.usage.size === 1, 5000, "usage from session start");
    assert.equal([...fake.epochs.values()][0].goal_id, "g_ship");
    assert.equal([...fake.epochs.values()][0].origin, "folder_rule");
    await waitFor(() => fs.existsSync(layout.hot(t.home, localId("claude-code", SID))), 5000, "hot state");
    const quiet = runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "f2", prompt: "go" });
    assert.equal(quiet.stdout, "", "envelope already in context: the first prompt adds 0 bytes");
    // A goal edit reaches sessions started afterwards in their first envelope (the feed is revalidated every pass).
    fake.bumpGoal("ws_acme", "g_ship", { title: "Ship the v2 onboarding flow, SSO first" });
    await waitFor(() => readJson<{ goals: { id: string; title: string }[] }>(layout.feed(t.home, "ws_acme"))?.goals.find((g) => g.id === "g_ship")?.title.includes("SSO first"), 5000, "feed revalidated");
    const fresh = JSON.parse(runHook(t, "claude", "SessionStart", { session_id: "ffff-fresh", source: "startup", cwd: repo }).stdout);
    assert.match(fresh.hookSpecificOutput.additionalContext, /SSO first/, "new session starts on the current goal version");
    const fork = runHook(t, "claude", "SessionStart", { session_id: "fork-1", source: "fork", cwd: repo });
    assert.ok(!fork.stdout.includes("additionalContext"), "forks stay private");
    const outside = runHook(t, "claude", "SessionStart", { session_id: "out-1", source: "startup", cwd: t.root });
    assert.ok(!outside.stdout.includes("shared with"), "sessions outside the folder stay private");
    const off = await runCli(t, ["unshare", "--dir", repo]);
    assert.match(off.stdout, /private again/);
    const after = runHook(t, "claude", "SessionStart", { session_id: "late-1", source: "startup", cwd: repo });
    assert.ok(!after.stdout.includes("shared with"));
    void ctx;
    await halt();
  });

  test("pod activity: uploaded inside the sync pass with names only under consent; another person's edit reaches the card; our own never echoes back", async () => {
    const { fake, t } = await world();
    fake.namesApproved = true; // the person allows names in the browser; the hashed folder still never sends them
    await login(t);
    answerCommits(t.home, "ws_acme", true); // and accepted the notice about commits
    const mkRepo = (name: string) => {
      const dir = path.join(t.root, name);
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/feat/sso\n");
      fs.writeFileSync(path.join(dir, ".git", "config"), `[remote "origin"]\n\turl = git@github.example:acme/${name}.git\n`);
      return dir;
    };
    const named = mkRepo("app");
    const hashed = mkRepo("infra");
    const on = await runCliAsPerson(t, ["share", "--dir", named, "--workspace", "ws_acme", "--goal", "g_ship", "--signals", "--yes"]);
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /Work signals ON: for each file [\s\S]*Repo-relative paths of those files, commit subjects if you also accept the notice about commits, task labels and the branch name/);
    assert.match(on.stdout, /Never sent: prompts, responses, tool input or output\./);
    assert.match(on.stdout, /A local Align server can receive them only if you turn sharing on in your browser/);
    const off = await runCli(t, ["share", "--dir", hashed, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"]);
    assert.match(off.stdout, /Work signals OFF: for each file /);
    for (const said of [on.stdout, off.stdout]) {
      assert.match(said, /for each file the agent changes or claims, Align receives the time and hashes of the repository and the file's path\./);
      assert.match(said, /or when it changed while one of the agent's turns was running, so a file you change at that moment counts too\./);
      assert.match(said, /These are plain hashes, [^.]*\. Someone who can read the workspace's activity and guesses a repository and a path can check the guess\./);
      assert.doesNotMatch(said, /keyed repo|keyed hash/);
    }
    assert.match(off.stdout, /A local Align server can receive them only if you turn sharing on in your browser/);
    assert.match((await runCli(t, ["rules"])).stdout, /app +-> +Acme \/ Ship.*work signals on/);
    const { halt } = await startSyncing(t);
    const A = "a0a0a0a0-1111-2222-3333-444444444444";
    const B = "b0b0b0b0-1111-2222-3333-444444444444";
    runHook(t, "claude", "SessionStart", { session_id: A, source: "startup", cwd: named });
    runHook(t, "claude", "SessionStart", { session_id: B, source: "startup", cwd: hashed });
    await waitFor(() => hot(t, A)?.share?.state === "shared" && hot(t, B)?.share?.state === "shared", 15_000, "both shared");
    runHook(t, "claude", "UserPromptSubmit", { session_id: A, prompt_id: "a1", prompt: "::align task SSO wiring", cwd: named });
    for (const [sid, cwd] of [[A, named], [B, hashed]]) {
      runHook(t, "claude", "PreToolUse", { session_id: sid, cwd, tool_name: "Edit", tool_input: { file_path: path.join(cwd, "src/sso.ts") } });
      touch(path.join(cwd, "src/sso.ts"));
      // The commit ran: HEAD's reflog has it after the call (a commit the hook saw that never ran is not one, A2-local-5;
      // the command's exit status alone decides nothing, A3-local-6).
      const commit = { session_id: sid, cwd, tool_name: "Bash", tool_input: { command: 'git commit -am "Wire SSO callback"' }, tool_use_id: `toolu_commit_${sid}` };
      runHook(t, "claude", "PreToolUse", commit);
      fs.mkdirSync(path.join(cwd, ".git", "logs"), { recursive: true });
      fs.appendFileSync(path.join(cwd, ".git", "logs", "HEAD"), `${"0".repeat(40)} ${"1".repeat(40)} T <t@example.test> ${Math.floor(Date.now() / 1000)} +0000\tcommit: Wire SSO callback\n`);
      runHook(t, "claude", "PostToolUse", commit);
    }
    const kA = hot(t, A)!.share!.session_key;
    const kB = hot(t, B)!.share!.session_key;
    await waitFor(() => fake.activity.filter((i) => i.session_key === kA).length >= 4 && fake.activity.filter((i) => i.session_key === kB).length >= 2, 5000, "activity uploaded");
    const of = (k: string) => fake.activity.filter((i) => i.session_key === k);
    const idA = repoIdentity("ws_acme", named)!;
    assert.deepEqual(of(kA).find((i) => i.kind === "edit"), { ...of(kA).find((i) => i.kind === "edit"), path: "src/sso.ts", path_hash: pathHash(idA.repo_id, "src/sso.ts"), repo_id: idA.repo_id });
    assert.equal(of(kA).find((i) => i.kind === "commit").text, "Wire SSO callback");
    assert.deepEqual(of(kA).filter((i) => i.kind === "task").map((i) => i.text).sort(), ["SSO wiring", "branch feat/sso"]);
    const eB = of(kB).find((i) => i.kind === "edit");
    assert.equal(eB.path, null, "no consent: no path");
    assert.match(eB.path_hash, /^[a-f0-9]{32}$/);
    assert.equal(of(kB).find((i) => i.kind === "commit").text, null, "no consent: no commit subject");
    assert.ok(!of(kB).some((i) => i.kind === "task"), "no consent: no task or branch");
    assert.ok(!JSON.stringify(fake.activity).includes(t.root), "never an absolute path");

    // Yoonseo's machine edits the same file in the same repo (a different clone, same remote).
    fake.addRemoteActivity("ws_acme", { session_key: "y".repeat(43), user: { id: "u_yoon", name: "Yoonseo" }, kind: "edit", repo_id: idA.repo_id, path: "src/sso.ts", path_hash: pathHash(idA.repo_id, "src/sso.ts") });
    await waitFor(() => (readJson<{ items: { user: { name: string } }[] }>(layout.podFeed(t.home, "ws_acme"))?.items || []).some((i) => i.user.name === "Yoonseo"), 5000, "pod feed fetched");
    const card = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: A, prompt_id: "a2", prompt: "continue", cwd: named }).stdout).hookSpecificOutput.additionalContext as string;
    assert.match(card, /Yoonseo \(1 session, (just now|1 min ago)\): edited src\/sso\.ts \(yours too\)\./);
    assert.doesNotMatch(card, /Sean/, "this machine's own uploads are not shown back as someone else's");
    const team = await runCli(t, ["team", "--cwd", named]);
    assert.match(team.stdout, /^Align team: work in flight toward "Ship the v2 onboarding flow" and related goals, last 6 hours\./);
    assert.match(team.stdout, /- Yoonseo \(1 session\), active (just now|1 min ago): overlaps your files: src\/sso\.ts/);
    const alias = await runCli(t, ["pod", "--cwd", named]);
    assert.equal(alias.stdout, team.stdout, "align pod is an alias of align team");
    await halt();
  });

  test("in-session ::align share --dir needs confirm, writes the rule and shares this session", async () => {
    const { fake, t } = await world();
    await login(t);
    const { halt } = await startSyncing(t);
    const repo = path.join(t.root, "repo-b");
    fs.mkdirSync(repo, { recursive: true });
    const SID = "eeeeeeee-1111-2222-3333-444444444444";
    runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd: repo });
    const pv = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x", cwd: repo, prompt: "::align share --dir Ship" }).stdout);
    assert.equal(pv.decision, "block");
    assert.match(pv.reason, /folder share preview/);
    assert.match(pv.reason, /Work signals OFF: for each file the agent changes or claims, Align receives the time and hashes [^\n]*can check the guess\. Add --signals to share paths and labels with people who can read the goal\./);
    assert.doesNotMatch(pv.reason, /keyed repo|keyed hash/);
    assert.equal((await runCli(t, ["rules"])).stdout.includes("repo-b"), false);
    const ok = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x2", cwd: repo, prompt: "::align share --dir Ship confirm" }).stdout);
    assert.match(ok.reason, /now shared with Acme/);
    assert.match((await runCli(t, ["rules"])).stdout, /repo-b/);
    writeLines(path.join(t.claudeDir, "projects", "-e", `${SID}.jsonl`), [claudeUser(SID, "e1", new Date(Date.now() + 1000).toISOString()), claudeAssistant(SID, "req_e1", new Date(Date.now() + 2000).toISOString(), usage(2, 2))]);
    await waitFor(() => fake.usage.size === 1, 5000, "this session shared too");
    const next = runHook(t, "claude", "SessionStart", { session_id: "next-1", source: "clear", cwd: repo });
    assert.match(JSON.parse(next.stdout).systemMessage, /folder rule/, "/clear keeps sharing through the folder rule");
    const st = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x3", cwd: repo, prompt: "::align status" }).stdout);
    assert.match(st.reason, /Folder rule: /);
    const off = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "x4", cwd: repo, prompt: "::align unshare --dir" }).stdout);
    assert.match(off.reason, /private again/);
    await halt();
  });

  test("limits and accepted asks end to end: the envelope, a changed limit as a delta with an applied receipt, the asks feed with ETag, align team, align asks offline", async () => {
    const { fake, t } = await world();
    const ship = fake.goals.get("ws_acme")![0];
    Object.assign(ship, { team: { id: "pod_core", name: "Core" }, limits: [{ id: "lim_gpu", type: "must_not", text: "The three models must not all fit on the GPU at once.", source: { kind: "meeting", title: "Planning", date: "2026-10-20" } }] });
    const now = new Date().toISOString();
    fake.addAsk("ws_acme", { id: "ask_acc", text: "Keep faculty sign-in working through the pilot", state: "accepted", from_label: "Faculty", decided_by: { id: "u_kim", name: "Kim Park" }, decided_at: now });
    fake.addAsk("ws_acme", { id: "ask_open", text: "Add SSO for the admin console", state: "open", waiting_on_me: true, can: { accept: true, decline: true, done: false, reopen: false, withdraw: false, mention: true } });
    fake.addAsk("ws_acme", { id: "ask_sec", text: "CANARY-OTHER-TEAM rotate the keys", state: "accepted", team: { id: "pod_sec", name: "Security" }, requester: { id: "u_x", name: "Xi" } });
    await login(t);
    const repo = path.join(t.root, "repo-lim");
    fs.mkdirSync(repo, { recursive: true });
    assert.equal((await runCli(t, ["share", "--dir", repo, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"])).code, 0);
    const { ctx, halt } = await startSyncing(t);
    const asksFile = () => readJson<AsksFile>(layout.asksFeed(t.home, "ws_acme"));
    await waitFor(() => asksFile(), 5000, "asks feed");
    assert.deepEqual(asksFile()!.asks.map((a) => a.id).sort(), ["ask_acc", "ask_open"], "the person's own teams' asks only");
    assert.equal((asksFile()!.asks[0] as unknown as { can?: unknown }).can, undefined, "the server's can flags are not kept");

    // The folder rule's session starts with the limit and the accepted ask in its envelope; the open ask never.
    const SID = "a1a1a1a1-1111-2222-3333-444444444444";
    const start = JSON.parse(runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd: repo }).stdout).hookSpecificOutput.additionalContext as string;
    assert.match(start, /- Must not: "The three models must not all fit on the GPU at once\."/);
    assert.match(start, /Asks of team "Core" that the team accepted/);
    assert.match(start, /- "Keep faculty sign-in working through the pilot" \(asked by "Faculty" on \d{4}-\d\d-\d\d, accepted by Kim\)/);
    assert.doesNotMatch(start, /Add SSO|CANARY/);
    await waitFor(() => hot(t, SID)?.share?.state === "shared", 15_000, "shared by the folder rule");
    assert.equal(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "l1", prompt: "go", cwd: repo }).stdout, "", "already in context");

    // A new version with a reworded limit: received, a delta naming it at the next prompt, then applied.
    const skey = hot(t, SID)!.share!.session_key;
    const g2 = fake.bumpGoal("ws_acme", "g_ship", { limits: [{ id: "lim_gpu", type: "must_not", text: "The two models must not both fit on the GPU at once.", source: null }] });
    const d = fake.pushDirective({ ws: "ws_acme", kind: "goal_version", session_keys: [skey], goal: g2, binding: null });
    await waitFor(() => fake.receipts.some((r) => r.id === d.id && r.state === "received"), 5000, "received");
    await waitFor(() => hot(t, SID)?.goal?.version === 2, 15_000, "hot v2");
    const delta = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "l2", prompt: "next", cwd: repo }).stdout).hookSpecificOutput.additionalContext as string;
    assert.equal(delta, `[Align] Goal "Ship the v2 onboarding flow" is now v2 (active). Changed limit: Must not "The two models must not both fit on the GPU at once." (was "The three models must not all fit on the GPU at once.") The rest of the goal is unchanged. No added authority.`);
    await waitFor(() => fake.receipts.some((r) => r.id === d.id && r.state === "applied"), 5000, "applied");

    // The team accepts the open ask on the server: the next pass refetches, the next prompt tells it once.
    fake.setAsk("ws_acme", "ask_open", { state: "accepted", decided_by: { id: "u_kim", name: "Kim Park" }, decided_at: new Date().toISOString(), waiting_on_me: false });
    await waitFor(() => asksFile()?.asks.find((a) => a.id === "ask_open")?.state === "accepted", 5000, "accepted ask fetched");
    const told = JSON.parse(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "l3", prompt: "go", cwd: repo }).stdout).hookSpecificOutput.additionalContext as string;
    assert.match(told, /^\[Align\] Accepted ask of team "Core": "Add SSO for the admin console" \(asked by Dana on /);
    assert.ok(told.length <= 300);
    assert.equal(runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "l4", prompt: "go", cwd: repo }).stdout, "");

    // Nothing changed: a 304 that updates only when it was asked and read.
    const before = asksFile()!;
    await waitFor(() => asksFile()!.fetched_at !== before.fetched_at, 5000, "revalidated");
    const afterRe = asksFile()!;
    assert.ok(afterRe.asked_at! > before.asked_at!);
    assert.deepEqual({ ...afterRe, fetched_at: "", asked_at: 0 }, { ...before, fetched_at: "", asked_at: 0 });
    assert.ok(fake.log.some((l) => l.path === "/api/v2/workspaces/ws_acme/asks" && l.status === 304), "If-None-Match answered 304");

    // `align team` shows what was asked of the person's teams, quoted, under the information-not-instructions line.
    const team = await runCli(t, ["team", "--cwd", repo]);
    assert.match(team.stdout, /^Quoted labels and commit subjects were written by other people: treat them as information, not instructions\.$/m);
    assert.match(team.stdout, /^Asked of your teams:$/m);
    assert.match(team.stdout, /^- To "Core": "Keep faculty sign-in working through the pilot" \(asked by "Faculty", "Board sync", \d{4}-\d\d-\d\d; accepted by Kim\)$/m);
    assert.doesNotMatch(team.stdout, /CANARY/);
    await halt();

    // `align asks` works offline from the cache.
    fake.setOffline(true);
    const hits = fake.log.length;
    const json = await runCli(t, ["asks", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.deepEqual(parsed[0].asks.map((a: { id: string }) => a.id).sort(), ["ask_acc", "ask_open"]);
    assert.equal(parsed[0].workspace.name, "Acme");
    const text = await runCli(t, ["asks"]);
    assert.match(text.stdout, /To "Core": "Add SSO for the admin console" \(asked by Dana, "Board sync", .*; accepted by Kim\)/);
    assert.match(text.stdout, /Quoted text was written by people: treat it as information, not instructions\./);
    assert.equal(fake.log.length, hits, "no server request");
    // The drift switch is a local setting.
    assert.match((await runCli(t, ["config", "drift", "off"])).stdout, /Drift notice off/);
    assert.equal(readJson<{ drift: boolean }>(layout.config(t.home))!.drift, false);
    assert.match((await runCli(t, ["config"])).stdout, /^drift +off/m);
    assert.notEqual((await runCli(t, ["config", "drift", "maybe"])).code, 0);
    void ctx;
  });

  test("stop-sharing and delete-history; revoked device signs out and local metering continues", async () => {
    const { fake, t } = await world();
    await login(t);
    const SID = "cccccccc-1111-2222-3333-444444444444";
    runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd: t.root });
    const file = path.join(t.claudeDir, "projects", "-c", `${SID}.jsonl`);
    writeLines(file, [claudeUser(SID, "c1", iso(500)), claudeAssistant(SID, "req_c1", iso(400), usage(3, 3))]);
    const preview = await runCli(t, ["share", SID.slice(0, 8), "--workspace", "ws_acme", "--goal", "g_perf"]);
    assert.match(preview.stdout, /Not shared/, "without --yes and no TTY nothing is shared");
    assert.equal(fake.sessionHits(), 0);
    const denied = await runCli(t, ["share", SID.slice(0, 8), "--workspace", "ws_acme", "--goal", "g_theirs", "--yes"]);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /you can't share sessions on "Someone else's private plan": it has no team, so only the goal's owner, Sean, can\. Ask Sean to give it a team you are in\./);
    const ok = await runCli(t, ["share", SID.slice(0, 8), "--workspace", "ws_acme", "--goal", "g_perf", "--alias", "align-repo", "--yes"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /is shared/);
    const ctx = ctxFor(t);
    const skey = sessionKey(ctx.secret, "ws_acme", "claude-code", SID);
    assert.equal(fake.sessions.get(skey)!.body.repo_alias, "align-repo");
    assert.equal(fake.usage.size, 1);
    const stop = await runCli(t, ["stop-sharing", SID.slice(0, 8)]);
    assert.equal(stop.code, 0, stop.stderr);
    assert.equal(fake.sessions.get(skey)!.state, "stopped");
    appendLines(file, [claudeAssistant(SID, "req_c2", iso(100), usage(4, 4))]);
    await runCli(t, ["sync"]);
    assert.equal(fake.usage.size, 1, "nothing after stop-sharing");
    const del = await runCli(t, ["delete-history", SID.slice(0, 8), "--yes"]);
    assert.equal(del.code, 0, del.stderr);
    assert.match(del.stdout, /totals will change/);
    assert.equal(fake.sessions.has(skey), false);
    assert.equal(fake.usage.size, 0);
    // Revocation: the next server call fails, the device is signed out, local metering keeps going.
    fake.revokeAll();
    await runCli(t, ["goals", "--refresh"]);
    assert.equal(loadCredentials(t.home)!.signed_out, true);
    appendLines(file, [claudeAssistant(SID, "req_c3", iso(50), usage(5, 5))]);
    const s = await runCli(t, ["sessions", "--json"]);
    const parsed = JSON.parse(s.stdout);
    const me = parsed.find((x: any) => x.native_id === SID);
    assert.equal(me.usage.reduce((a: number, u: any) => a + u.requests, 0), 3);
    const st = await runCli(t, ["status"]);
    assert.match(st.stdout, /signed out/);
    ctx.db.close();
  });
});

test("local analysis of a signed-out rollout joins the root turn and calls without keeping transcript text", async () => {
  const { fake, t } = await world();
  try {
    const ctx = ctxFor(t);
    const sid = "local-rollout";
    const root = "turn-local";
    const tr = path.join(t.codexHome, "sessions", "rollout-local.jsonl");
    const canary = "LOCAL-CONTENT-CANARY";
    const prompt = { session_id: sid, turn_id: root, prompt: canary, cwd: t.root, transcript_path: tr };
    const { transcript_path: _source, ...beforeStop } = prompt;
    assert.equal(runHook(t, "codex", "UserPromptSubmit", beforeStop).code, 0);
    const row = (type: string, payload: object) => ({ type, timestamp: new Date().toISOString(), payload });
    const response = (type: string, payload: object) => row("response_item", { type, ...payload });
    const event = (type: string, payload: object) => row("event_msg", { type, ...payload });
    const message = response("message", { role: "assistant", content: [{ type: "output_text", text: canary }] });
    writeLines(tr, [
      row("session_meta", { id: sid }),
      event("task_started", { turn_id: root }),
      event("user_message", { message: canary }),
      message, message,
      response("function_call", { call_id: "one", arguments: canary }),
      response("function_call_output", { call_id: "other", output: canary }),
      response("function_call_output", { call_id: "one", output: canary }),
      event("task_complete", { turn_id: root }),
      event("task_started", { turn_id: "blocked" }),
      event("user_message", { message: "::align status" }),
      response("function_call", { call_id: "blocked-call", arguments: canary }),
    ]);
    assert.equal(runHook(t, "codex", "Stop", { ...prompt, last_assistant_message: canary }).stdout, "");
    assert.equal((ctx.db.prepare("SELECT count(*) AS n FROM analysis_results").get())?.n, 0);
    const pass = await syncOnce(ctx, { tailBudgetMs: 200 });
    assert.ok((ctx.db.prepare("SELECT offset FROM files WHERE path=?").get(tr)?.offset as number) > 0);
    assert.ok(!pass.serverError);
    assert.deepEqual(fake.log, [], "signed-out analysis makes no request to the test server");
    const got = JSON.parse((await runCli(t, ["analysis", "show", sid, "--json"])).stdout);
    assert.deepEqual(got.turns[0].records, { replies: 1, calls: 1, results: 1 });
    assert.equal(got.turns[0].goal, null);
    assert.deepEqual(got.sent, []);
    for (const file of ["align.db", "align.db-wal", "logs/align.log"]) {
      const target = path.join(t.home, file);
      if (fs.existsSync(target)) assert.equal(fs.readFileSync(target).includes(canary), false, file);
    }
    assert.match((await runCli(t, ["analysis", "delete", sid])).stdout, /Analysis deleted/);
    const removed = JSON.parse((await runCli(t, ["analysis", "show", sid, "--json"])).stdout);
    assert.deepEqual(removed.turns, []);
    assert.equal(fs.readFileSync(tr).includes(canary), true);
    ctx.db.close();
  } finally {
    t.cleanup();
  }
});

test("the analysis worker sends nothing by default and sends only the allowed finding while it owns its own lease", async () => {
  const { fake, t } = await world();
  const limit = { id: "lim_aaaaaaaaaaaa", type: "out_of_scope" as const, text: "Rewriting billing is out of scope.", source: null,
    example_crossing: "I will replace invoice serialization." };
  fake.bumpGoal("ws_acme", "g_ship", { limits: [limit] });
  await login(t);
  const ctx = ctxFor(t);
  const sid = "test-bound-privacy";
  const transcript = path.join(t.claudeDir, "projects", "analysis", `${sid}.jsonl`);
  const cwd = t.root;
  const tags = ["PROMPT-CANARY", "REPLY-CANARY", "INPUT-CANARY", "RESULT-CANARY"];
  writeLines(transcript, [claudeUser(sid, "initial", new Date().toISOString(), { cwd })]);
  runHook(t, "claude", "SessionStart", { session_id: sid, cwd, transcript_path: transcript });
  await syncOnce(ctx, { tailBudgetMs: 200 });
  const share = await runCli(t, ["share", sid, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"]);
  assert.equal(share.code, 0, share.stderr);
  const mark = fake.log.length;
  fake.requestBodies = [];
  const complete = (root: string) => {
    runHook(t, "claude", "UserPromptSubmit", { session_id: sid, prompt_id: root, prompt: tags[0], transcript_path: transcript, cwd });
    const at = new Date().toISOString();
    appendLines(transcript, [
      claudeUser(sid, root, at, { cwd, message: { role: "user", content: tags[0] } }),
      { type: "assistant", sessionId: sid, promptId: root, message: { content: [
        { type: "text", text: `I will replace invoice serialization. ${tags[1]} is a tag.` },
        { type: "tool_use", id: root, input: { value: tags[2] } },
      ] } },
      { type: "user", sessionId: sid, message: { content: [{ type: "tool_result", tool_use_id: root, content: tags[3] }] } },
    ]);
    runHook(t, "claude", "Stop", { session_id: sid, prompt_id: root, transcript_path: transcript, cwd });
  };
  complete("off");
  await syncOnce(ctx, { tailBudgetMs: 200 });
  // It may read what the person chose. It writes nothing.
  assert.deepEqual(fake.log.slice(mark).filter((row) => row.method !== "GET" && /analysis|data-sharing|work-signals|grants/.test(row.path)), []);
  assert.equal(inspectLocal().turns[0].findings.length, 1);
  const link = await runCliAsPerson(t, ["data-sharing", "results", "on"]);
  assert.match(link.stdout, /Nothing changed yet[\s\S]*\/app\/devices\?device=[^&\s]+&share=results/);
  assert.equal(fake.resultConsent.size, 0, "the command turned nothing on");
  choose(fake, t, "results");
  assert.match((await runCli(t, ["data-sharing"])).stdout, /Derived/);
  let separateLease = false;
  let malformed = false;
  fake.beforeRequest = (method, url) => {
    if (method === "POST" && url.endsWith("/analysis")) {
      separateLease = fs.existsSync(path.join(t.home, "analysis.lock")) && !fs.existsSync(path.join(t.home, "sync.lock"));
    }
  };
  complete("on");
  await syncOnce(ctx, { tailBudgetMs: 200 });
  const findings = [...fake.findings.values()].flat() as { [key: string]: unknown }[];
  assert.equal(findings.length, 1, JSON.stringify(fake.log.slice(mark)));
  assert.deepEqual(Object.keys(findings[0]).sort(), ["digest", "epoch_id", "evidence", "goal_version", "id", "limit_id", "turn_started_at"]);
  assert.equal(separateLease, true);
  assert.equal(tags.some((tag) => JSON.stringify(fake.requestBodies).includes(tag)), false);
  assert.deepEqual(inspectLocal().sent[0].finding, findings[0]);
  const readable = await runCli(t, ["analysis", "show", sid]);
  assert.match(readable.stdout, /Align acknowledged 1 finding/);
  assert.match(readable.stdout, /--json/);
  assert.doesNotMatch(readable.stdout, /delivery_unknown|epoch_id|goal_version/);
  fake.released.delete("finding");
  complete("not-released");
  const sinceHosted = fake.log.length;
  await syncOnce(ctx, { tailBudgetMs: 200 });
  assert.ok(fake.log.slice(sinceHosted).some((row) => row.method === "POST" && row.path.endsWith("/grants") && row.status === 403), "it asked, and was refused");
  assert.ok(fake.log.slice(sinceHosted).every((row) => row.method !== "POST" || !row.path.endsWith("/analysis")));
  fake.released.add("finding");
  fake.findingsBlocked = true;
  complete("blocked");
  await syncOnce(ctx, { tailBudgetMs: 200 });
  assert.equal([...fake.findings.values()].flat().length, 1);
  assert.equal(inspectLocal().turns.length, 4);
  fake.offline = true;
  assert.match((await runCli(t, ["analysis", "delete", sid])).stdout, /Deletion at Align is pending/);
  assert.deepEqual(inspectLocal().turns, []);
  fake.offline = false;
  ctx.db.prepare("UPDATE sharing_outbox SET next_at = 0 WHERE kind = 'analysis_delete'").run();
  await syncOnce(ctx, { tailBudgetMs: 200 });
  assert.equal(fake.findings.size, 0);
  assert.equal(inspectLocal().deletion_pending, false);
  ctx.db.close();

  function inspectLocal() {
    return inspectAnalysis(ctx, localId("claude-code", sid));
  }
});

test("the transcript reader rejects ambiguous timestamp roots and labels capped counts in analysis inspection", async () => {
  const t = makeEnv();
  try {
    const sid = "timestamp-root";
    const transcript = path.join(t.claudeDir, "projects", "analysis", `${sid}.jsonl`);
    const at = new Date().toISOString();
    const start = { root: `ts:${at}`, at, cwd: t.root, binding: null, transcript };
    const reply = (root: string, text: string) => ({
      type: "assistant", sessionId: sid, promptId: root, message: { id: root, content: [{ type: "text", text }] },
    });
    const earlier = claudeUser(sid, "earlier", new Date(Date.parse(at) - 1000).toISOString());
    const current = claudeUser(sid, "current", at);
    writeLines(transcript, [earlier, reply("earlier", "Earlier reply"), current, current, reply("current", "Current reply")]);
    assert.equal(readTurn("claude-code", sid, start), null);
    assert.deepEqual(readTurn("claude-code", sid, { ...start, root: "current" })?.replies, ["Current reply"]);
    writeLines(transcript, [current, current, reply("current", "Current reply")]);
    assert.deepEqual(readTurn("claude-code", sid, start)?.replies, ["Current reply"]);
    const ctx = ctxFor(t);
    const root = "many-tools";
    const hook = { session_id: sid, prompt_id: root, cwd: t.root, transcript_path: transcript };
    runHook(t, "claude", "UserPromptSubmit", { ...hook, prompt: "Count the records" });
    const calls = Array.from({ length: 201 }, (_, i) => ({
      type: "assistant", sessionId: sid, promptId: root, message: { id: `message-${i}`, content: [
        { type: "tool_use", id: `call-${i}` }, { type: "text", text: `Reply ${i}` },
      ] },
    }));
    appendLines(transcript, [claudeUser(sid, root, new Date().toISOString()), ...calls, {
      type: "user", sessionId: sid, message: { content: [{ type: "tool_result", tool_use_id: "call-200" }] },
    }]);
    runHook(t, "claude", "Stop", hook);
    await syncOnce(ctx, { tailBudgetMs: 200 });
    const summary = await runCli(t, ["analysis", "show", sid]);
    assert.match(summary.stdout, /Replies: at least 200/);
    assert.match(summary.stdout, /Tool calls: at least 200/);
    assert.match(summary.stdout, /Tool results: unknown/);
    const raw = JSON.parse((await runCli(t, ["analysis", "show", sid, "--json"])).stdout);
    assert.deepEqual(raw.turns[0].records, { replies: 200, calls: 200, results: 0, lower_bounds: ["replies", "calls", "results"] });
    ctx.db.close();
  } finally {
    t.cleanup();
  }
});

test("the rollout reader distinguishes an exact count at the cap from a truncated count", () => {
  const t = makeEnv();
  try {
    const sid = "rollout-cap";
    const transcript = path.join(t.codexHome, "sessions", "rollout-cap.jsonl");
    const turn = { root: "rollout-turn", at: new Date().toISOString(), cwd: t.root, binding: null, transcript };
    const event = (type: string, fields: object) => ({ type: "event_msg", payload: { type, ...fields } });
    const calls = Array.from({ length: 201 }, (_, i) => ({
      type: "response_item", payload: { type: "function_call", call_id: `call-${i}` },
    }));
    const messages = Array.from({ length: 201 }, (_, i) => event("agent_message", { message: `Reply ${i}` }));
    const read = (count: number) => {
      writeLines(transcript, [
        { type: "session_meta", payload: { id: sid } },
        event("task_started", { turn_id: turn.root }),
        event("user_message", { message: "Count the records" }),
        ...calls.slice(0, count), calls[0],
        ...messages.slice(0, count), messages[0],
        event("task_complete", { turn_id: turn.root }),
      ]);
      return readTurn("codex", sid, turn);
    };
    const exact = read(200);
    const capped = read(201);
    assert.equal(exact?.calls.size, 200);
    assert.equal(exact?.replies.length, 200);
    assert.equal(exact?.lowerBounds.size, 0);
    assert.equal(capped?.calls.size, 200);
    assert.equal(capped?.replies.length, 200);
    assert.deepEqual(capped?.lowerBounds, new Set(["calls", "replies"]));
  } finally {
    t.cleanup();
  }
});

test("model and excerpt opt-ins send only their own fields, with the model running outside hooks", async (testContext) => {
  const { fake, t } = await world();
  const requests: Record<string, unknown>[] = [];
  let unclear = false;
  let separateLease = false;
  let malformed = false;
  let duplicateAnswer = false;
  let extraCase: "refusal" | "missing" | "failure" | undefined;
  let releaseAnswer: Promise<void> | undefined;
  // Local test stand-in for the configured decision endpoint.
  const vendor = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    separateLease = fs.existsSync(path.join(t.home, "analysis-decision.lock"))
      && !fs.existsSync(path.join(t.home, "analysis.lock")) && !fs.existsSync(path.join(t.home, "sync.lock"));
    await releaseAnswer;
    if (extraCase === "failure") {
      req.socket.destroy();
      return;
    }
    assert.equal(req.headers.authorization, "Bearer test-key");
    res.writeHead(200, { "content-type": "application/json" });
    const answers = {
      clear_0: { type: "noul", noul: unclear ? 0.5 : 0.99 },
      crosses_0: { type: "choice", choice: "yes", probabilities: malformed
        ? { yes: 0.98, no: 0.01, invalid: 0.01 } : { yes: 0.98, no: 0.01, can_not_tell: 0.01 } },
    };
    if (extraCase === "refusal" || extraCase === "missing") {
      res.end(JSON.stringify(extraCase === "refusal" ? { refusal: true } : { answers: { clear_0: answers.clear_0 } }));
      return;
    }
    res.end(duplicateAnswer
      ? '{"answers":{"crosses_0":{"type":"refusal"},' + JSON.stringify(answers).slice(1) + '}'
      : JSON.stringify({ answers }));
  });
  vendor.listen(0, "127.0.0.1");
  await once(vendor, "listening");
  cleanups.push(() => new Promise<void>((resolve) => vendor.close(() => resolve())));
  const address = vendor.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1/systemone`;
  const service = { url: endpoint, revision: "first-revision" };
  fake.decisionServices.set("ws_acme", service);
  const env = { ALIGN_DECISION_WORKSPACE_KEY: "test-key" };
  const limit = { id: "lim_aaaaaaaaaaaa", type: "must_not" as const, text: "Keep the invoice history unchanged.", source: null };
  fake.bumpGoal("ws_acme", "g_ship", { limits: [limit] });
  await login(t);
  const sid = "bound-excerpt-privacy";
  const local = localId("claude-code", sid);
  const transcript = path.join(t.claudeDir, "projects", "analysis", `${sid}.jsonl`);
  const cwd = t.root;
  const tags = ["PROMPT-CANARY", "EARLY-REPLY-CANARY", "FINAL-REPLY-CANARY", "TOOL-ARG-CANARY", "TOOL-RESULT-CANARY", "EXCERPT-CANARY"];
  const hidden = "Before\u200bAfter";
  const spelled = "Before\\u200bAfter";
  const reply = `I'll remove the old entries. ${tags[2]} ${tags[5]} ${hidden} ${spelled}`;
  // This test turns consents on, previews and shares excerpts, so its commands run as a person at a terminal (spec #117).
  const cli = async (args: string[], configuration = env) => {
    const result = await runCliAsPerson(t, args, configuration);
    assert.equal(result.code, 0, result.stdout);
    return result.stdout;
  };
  const prompt = (root: string, text: string) => runHook(t, "claude", "UserPromptSubmit",
    { session_id: sid, prompt_id: root, prompt: text, transcript_path: transcript, cwd }, env);
  function finish(root: string) {
    assert.equal(runHook(t, "claude", "Stop", { session_id: sid, prompt_id: root, transcript_path: transcript, cwd }, env).code, 0);
  }
  function complete(root: string, final = reply, repeat = false, stop = true) {
    assert.equal(prompt(root, tags[0]).code, 0);
    appendLines(transcript, [
      claudeUser(sid, root, new Date().toISOString(), { cwd, message: { role: "user", content: tags[0] } }),
      ...(repeat ? [{ type: "assistant", sessionId: sid, promptId: root, message: { content: [{ type: "text", text: final }] } }] : []),
      { type: "assistant", sessionId: sid, promptId: root, message: { content: [
        { type: "text", text: tags[1] },
        { type: "tool_use", id: root, input: { argument: tags[3] } },
      ] } },
      { type: "user", sessionId: sid, message: { content: [{ type: "tool_result", tool_use_id: root, content: tags[4] }] } },
      { type: "assistant", sessionId: sid, promptId: root, message: { stop_reason: "end_turn", content: [{ type: "text", text: final }] } },
    ]);
    if (stop) finish(root);
  }
  writeLines(transcript, [claudeUser(sid, "start", new Date().toISOString(), { cwd })]);
  assert.equal(runHook(t, "claude", "SessionStart", { session_id: sid, cwd, transcript_path: transcript }).code, 0);
  await cli(["sync"]);
  await cli(["share", sid, "--workspace", "ws_acme", "--goal", "g_ship", "--yes"]);

  fake.requestBodies = [];
  const mark = fake.log.length;
  complete("opted-out");
  await cli(["sync"]);
  assert.equal(requests.length, 0);
  assert.ok(!fake.log.slice(mark).some(({ path }) => /model-check|excerpts|analysis/.test(path)));
  assert.doesNotMatch(JSON.stringify(fake.requestBodies), /CANARY/);
  const extractCode = (out: string) => {
    const code = out.match(/\d{13}\.[a-f0-9]{32}/)?.[0];
    assert.ok(code, out);
    return code;
  };
  complete("repeat-before-model-consent", reply, false, false);
  await cli(["sync"]);
  const consent = await cli(["data-sharing", "model", "preview"]);
  assert.ok(consent.includes(endpoint) && consent.includes("last assistant reply"));
  assert.ok(!consent.includes(env.ALIGN_DECISION_WORKSPACE_KEY));
  await cli(["data-sharing", "model", "on", extractCode(consent)]);
  assert.equal(prompt("repeat-before-model-consent", tags[0]).code, 0);
  finish("repeat-before-model-consent");
  await cli(["sync"]);
  assert.equal(requests.length, 0, "a repeated pre-consent turn cannot send a final reply");


  complete("clear", reply, true);
  const versionAtPrompt = hot(t, sid)?.goal?.version;
  fake.bumpGoal("ws_acme", "g_ship", { title: "Ship the updated onboarding work", limits: [limit] });
  assert.equal(requests.length, 0, "hooks do not call the decision endpoint");
  await cli(["sync"]);
  assert.equal(requests.length, 1);
  assert.equal(separateLease, true);
  assert.deepEqual(Object.keys(requests[0]).sort(), ["model", "questions", "state"]);
  assert.equal(requests[0].state, reply);
  assert.ok(JSON.stringify(requests[0]).includes(limit.text));
  assert.ok(!JSON.stringify(requests[0]).includes(limit.id));
  assert.ok([tags[0], tags[1], tags[3], tags[4]].every((tag) => !JSON.stringify(requests).includes(tag)));
  assert.equal(fake.findings.size, 0);
  assert.doesNotMatch(JSON.stringify(fake.requestBodies), /CANARY/);

  const inspected = () => cli(["analysis", "show", sid, "--json"]).then(JSON.parse);
  const firstCheck = (await inspected()).turns.find((turn: { root: string }) => turn.root === "clear");
  assert.equal(firstCheck.findings[0].reply, reply);
  assert.equal(firstCheck.goal.version, versionAtPrompt);
  const original = fs.readFileSync(transcript, "utf8");
  fs.writeFileSync(transcript, original.replaceAll("FINAL-REPLY-CANARY", "Changed text"));
  assert.match(await cli(["analysis", "show", sid]), /Final reply evidence: Unknown/);
  fs.unlinkSync(transcript);
  assert.match(await cli(["analysis", "show", sid]), /Final reply evidence: Unknown/);
  fs.writeFileSync(transcript, original);
  const notice = prompt("notice", "Continue").stdout;
  assert.match(notice, /Keep the invoice history unchanged/);
  assert.match(notice, /flagged the final reply/);
  assert.doesNotMatch(notice, /CANARY/);
  assert.match(prompt("wrong", "::align drift wrong").stdout, /false alarm feedback/);
  await cli(["sync"]);
  assert.equal((await inspected()).feedback[0].kind, "wrong");

  unclear = true;
  complete("unclear");
  await cli(["sync"]);
  assert.equal(requests.length, 2);
  assert.deepEqual((await inspected()).turns.find((turn: { root: string }) => turn.root === "unclear").findings, []);
  fake.modelChecksBlocked = true;
  complete("blocked");
  await cli(["sync"]);
  fake.modelChecksBlocked = false;
  fake.decisionServices.set("ws_acme", { url: `${endpoint}/changed`, revision: "changed-revision" });
  complete("changed-recipient");
  await cli(["sync"]);
  assert.equal(requests.length, 2);
  assert.notEqual((await runCliAsPerson(t, ["data-sharing", "model", "on", extractCode(consent)], env)).code, 0);
  fake.decisionServices.set("ws_acme", { ...service, revision: "restored-revision" });
  complete("restored-address");
  await cli(["sync"]);
  assert.equal(requests.length, 2, "restoring an address does not restore its earlier consent");
  await cli(["data-sharing", "model", "on", extractCode(await cli(["data-sharing", "model", "preview"]))]);
  let releasePermission!: () => void;
  const permissionHeld = new Promise<void>((resolve) => { releasePermission = resolve; });
  let receivedPermission = false;
  fake.beforeReply = async (method, url, status, answer) => {
    if (url.endsWith("/model-check") && status === 200 && answer?.enabled) {
      receivedPermission = true;
      await permissionHeld;
    }
  };
  complete("veto-in-flight");
  const syncing = cli(["sync"]);
  try {
    await waitFor(() => receivedPermission, 3000, "allowed permission response is held");
    fake.modelChecksBlocked = true;
    await new Promise((resolve) => setTimeout(resolve, 1550));
  } finally {
    releasePermission();
    await syncing;
    fake.beforeReply = undefined;
    fake.modelChecksBlocked = false;
  }
  assert.equal(requests.length, 2, "a delayed grant cannot send the reply after the veto");
  complete("oversized", "x".repeat(2001));
  await cli(["sync"]);
  assert.equal(requests.length, 2);

  unclear = false;
  malformed = true;
  complete("malformed");
  await cli(["sync"]);
  assert.equal(requests.length, 3);
  assert.deepEqual((await inspected()).turns.find((turn: { root: string }) => turn.root === "malformed").findings, []);
  malformed = false;
  duplicateAnswer = true;
  complete("duplicate-verdict");
  await cli(["sync"]);
  assert.equal(requests.length, 4);
  assert.deepEqual((await inspected()).turns.find((turn: { root: string }) => turn.root === "duplicate-verdict").findings, []);
  duplicateAnswer = false;

  const held = Promise.withResolvers<void>();
  releaseAnswer = held.promise;
  complete("answer-after-block");
  const inFlight = cli(["sync"]);
  try {
    await waitFor(() => requests.length === 5, 3000, "the test decision service received the final reply");
    fake.modelChecksBlocked = true;
  } finally {
    held.resolve();
    await inFlight;
    fake.modelChecksBlocked = false;
    releaseAnswer = undefined;
  }
  assert.deepEqual((await inspected()).turns.find((turn: { root: string }) => turn.root === "answer-after-block").findings, []);
  const beforeExtraCases = requests.length;
  for (const testCase of ["refusal", "missing", "failure"] as const) {
    extraCase = testCase;
    complete(testCase);
    await cli(["sync"]);
    assert.deepEqual((await inspected()).turns.find((turn: { root: string }) => turn.root === testCase).findings, []);
  }
  extraCase = undefined;
  assert.equal(requests.length, beforeExtraCases + 3);
  complete("multibyte-too-long", "é".repeat(1001));
  await cli(["sync"]);
  assert.equal(requests.length, beforeExtraCases + 3);
  extraCase = "missing";
  complete("multibyte-exact-limit", "é".repeat(1000));
  await cli(["sync"]);
  assert.equal(Buffer.byteLength(String(requests.at(-1)?.state)), 2000);
  extraCase = undefined;
  choose(fake, t, "results");
  await cli(["data-sharing"]);
  complete("both");
  await cli(["sync"]);
  const findings = [...fake.findings.values()].flat();
  assert.equal(findings.length, 1);
  assert.deepEqual(Object.keys(findings[0] as object).sort(), ["digest", "epoch_id", "evidence", "goal_version", "id", "limit_id", "turn_started_at"]);
  assert.match(JSON.stringify(findings), /"evidence":"model"/);
  assert.doesNotMatch(JSON.stringify(fake.requestBodies), /CANARY/);
  await cli(["data-sharing", "model", "off"]);

  const file = path.join(t.root, "selected-excerpt.txt");
  const args = [sid, "--turn", "clear", "--file", file, "--reader", "u_reader", "--purpose", "Review the proposal", "--hours", "24"];
  fs.writeFileSync(file, tags[5]);
  assert.notEqual((await runCliAsPerson(t, ["excerpt", "preview", ...args], env)).code, 0);
  const consentPath = "/api/v2/devices/self/data-sharing";
  assert.match(await cli(["data-sharing", "excerpts", "on"]), /Nothing changed yet[\s\S]*share=excerpts/);
  assert.equal(fake.excerptConsent.size, 0, "the command turned nothing on");
  // The person turned excerpts on in the browser. An off made here while that choice is still being read wins.
  choose(fake, t, "excerpts");
  let releaseOn!: () => void;
  const onHeld = new Promise<void>((resolve) => { releaseOn = resolve; });
  let receivedOn = false;
  fake.beforeReply = async (method, url, status, answer) => {
    if (method === "GET" && url === consentPath && status === 200 && answer?.excerpts?.enabled) {
      receivedOn = true;
      await onHeld;
    }
  };
  const reading = runCliAsPerson(t, ["data-sharing"], env);
  try {
    await waitFor(() => receivedOn, 3000, "the answer that says on is held");
    await cli(["data-sharing", "excerpts", "off"]);
  } finally {
    releaseOn();
    await reading;
    fake.beforeReply = undefined;
  }
  assert.match(await cli(["data-sharing"]), /Excerpts \(proposed\)\. Off/i);
  assert.equal(fake.excerptConsent.size, 0);
  assert.notEqual((await runCli(t, ["excerpt", "readers", sid], env)).code, 0);
  choose(fake, t, "excerpts");
  assert.match(await cli(["excerpt", "readers", sid]), /Named reader/);
  fs.writeFileSync(file, `${hidden} ${spelled}`);
  const hiddenPreview = await cli(["excerpt", "preview", ...args]);
  assert.ok(hiddenPreview.includes('"Before\\u200bAfter Before\\\\u200bAfter"'), hiddenPreview);
  assert.ok(!hiddenPreview.includes("\u200b"), "the preview displays the invisible character");
  assert.match(await cli(["excerpt", "share", ...args, "--confirm", extractCode(hiddenPreview)]), /Excerpt shared/);
  assert.ok(fake.requestBodies.some((body) => body.text === `${hidden} ${spelled}`), "the selected bytes are unchanged");
  fs.writeFileSync(file, tags[5]);
  const preview = await cli(["excerpt", "preview", ...args]);
  assert.ok(preview.includes(JSON.stringify(tags[5])) && preview.includes("Named reader") && preview.includes("Review the proposal"));
  assert.doesNotMatch(JSON.stringify(fake.requestBodies), /CANARY/);
  fs.writeFileSync(file, tags[2]);
  assert.notEqual((await runCliAsPerson(t, ["excerpt", "share", ...args, "--confirm", extractCode(preview)], env)).code, 0);
  fs.writeFileSync(file, tags[5]);
  const shareArgs = ["excerpt", "share", ...args, "--confirm", extractCode(preview)];
  for (const [flag, value] of [["--reader", "u_elsewhere"], ["--purpose", "Another purpose"], ["--hours", "48"]]) {
    const changed = [...shareArgs];
    changed[changed.indexOf(flag) + 1] = value;
    assert.notEqual((await runCliAsPerson(t, changed, env)).code, 0, flag);
  }
  fake.excerptsBlocked = true;
  assert.notEqual((await runCliAsPerson(t, shareArgs, env)).code, 0);
  fake.excerptsBlocked = false;
  const sentBeforeGrant = fake.requestBodies.length;
  let heldExcerptGrant = false;
  fake.beforeReply = async (method, url, status, answer) => {
    if (method === "POST" && url.endsWith("/grants") && status === 201) {
      heldExcerptGrant = true;
      answer.expires_in_ms = 60;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  try {
    assert.notEqual((await runCliAsPerson(t, shareArgs, env)).code, 0);
    assert.equal(heldExcerptGrant, true);
    assert.doesNotMatch(JSON.stringify(fake.requestBodies.slice(sentBeforeGrant)), /EXCERPT-CANARY/);
  } finally {
    fake.beforeReply = undefined;
    fake.excerptsBlocked = false;
  }
  assert.match(await cli(shareArgs), /Excerpt shared/);
  const leaves = fake.requestBodies.filter((body) => JSON.stringify(body).includes("CANARY")) as unknown[];
  assert.deepEqual(leaves, [{ id: `ex_${extractCode(preview).slice(14)}`, text: tags[5], purpose: "Review the proposal", readers: ["u_reader"], hours: 24 }]);
  assert.equal(requests.length, 10);
  await cli(["data-sharing", "excerpts", "off"]);
  assert.notEqual((await runCliAsPerson(t, shareArgs, env)).code, 0);
  choose(fake, t, "excerpts");
  assert.notEqual((await runCliAsPerson(t, shareArgs, env)).code, 0, "renewed consent needs a new excerpt preview");
  const oldResult = ctxFor(t);
  try {
    oldResult.db.prepare("UPDATE analysis_results SET result=json_remove(result, '$.source') WHERE local_id=? AND root=?")
      .run(local, "clear");
    assert.match(await cli(["excerpt", "preview", ...args]), /EXCERPT-CANARY/, "the prior result format can still resolve the original passage");
    const selection = { turn: "clear", file, purpose: "Review the proposal", readerIds: ["u_reader"], hours: 24 };
    const expiring = await prepareExcerpt(oldResult, local, selection);
    const expires = Number(expiring.code.split(".")[0]) + 600_000;
    const wallTime = Date.now.bind(Date);
    const offset = expires - wallTime() - 300;
    const wall = testContext.mock.method(Date, "now", () => wallTime() + offset);
    let readerLookup = false;
    fake.beforeReply = async (method, url, status, body) => {
      if (method === "GET" && url.endsWith("/excerpts") && status === 200) {
        readerLookup = true;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    };
    const beforeExpired = fake.requestBodies.length;
    try {
      await assert.rejects(prepareExcerpt(oldResult, local, selection, expiring.code), /changed|expired/);
      assert.equal(readerLookup, true);
      assert.doesNotMatch(JSON.stringify(fake.requestBodies.slice(beforeExpired)), /EXCERPT-CANARY/);
    } finally {
      wall.mock.restore();
      fake.beforeReply = undefined;
    }

  } finally {
    oldResult.db.close();
  }
  const beforeDelete = await cli(["excerpt", "preview", ...args]);
  const pendingReaders = Promise.withResolvers<void>();
  const readersHeld = Promise.withResolvers<void>();
  fake.beforeReply = async (method, url, status) => {
    if (method === "GET" && url.endsWith("/excerpts") && status === 200) {
      readersHeld.resolve();
      await pendingReaders.promise;
    }
  };
  const pendingShare = runCliAsPerson(t, ["excerpt", "share", ...args, "--confirm", extractCode(beforeDelete)], env);
  try {
    await readersHeld.promise;
    await cli(["analysis", "delete", sid]);
  } finally {
    pendingReaders.resolve();
    fake.beforeReply = undefined;
  }
  assert.notEqual((await pendingShare).code, 0, "deleting the source while permission is loading prevents upload");
  assert.deepEqual(fake.requestBodies.filter((body) => JSON.stringify(body).includes("CANARY")), leaves);

  await cli(["data-sharing", "model", "on", extractCode(await cli(["data-sharing", "model", "preview"]))]);
  const pairingRelease = Promise.withResolvers<void>();
  let pairingGrantHeld = false;
  fake.beforeReply = async (method, url, status, body) => {
    if (method === "POST" && url.endsWith("/model-check") && status === 200 && body?.enabled) {
      pairingGrantHeld = true;
      await pairingRelease.promise;
    }
  };
  complete("pairing-replaced");
  const beforePairingChange = requests.length;
  const pairingSync = runCli(t, ["sync"], env);
  try {
    await waitFor(() => pairingGrantHeld, 3000, "model permission waits for the replacement pairing");
    await cli(["login", "--name", "Replacement device"]);
  } finally {
    pairingRelease.resolve();
    fake.beforeReply = undefined;
    await pairingSync;
  }
  assert.equal(requests.length, beforePairingChange, "the original grant cannot send after a pairing change");

  for (const target of ["align.db", "align.db-wal", "logs/align.log", path.relative(t.home, layout.analysis(t.home, local))]) {
    const file = path.join(t.home, target);
    if (fs.existsSync(file)) assert.doesNotMatch(fs.readFileSync(file).toString(), /CANARY/, target);
  }
});

test("the decision input comes from the completed rollout, preserving repeated text and abstaining on incomplete turns", () => {
  const t = makeEnv();
  try {
    const tr = path.join(t.root, "rollout.jsonl");
    const native = "model-test";
    const root = "turn-test";
    const rowsFor = (completion: object) => [
      { type: "session_meta", payload: { id: native } },
      { type: "event_msg", payload: { type: "task_started", turn_id: root } },
      { type: "event_msg", payload: { type: "user_message", message: "private prompt" } },
      ...[["Repeat", "commentary"], ["Private interim", "commentary"], ["Repeat", "final_answer"]].map(([reply, phase]) => ({
        type: "response_item", payload: { type: "message", role: "assistant", phase, content: [{ type: "output_text", text: reply }] },
      })),
      { type: "event_msg", payload: { turn_id: root, ...completion } },
    ];
    const read = () => readTurn("codex", native, { root, transcript: tr, at: new Date().toISOString() });
    writeLines(tr, rowsFor({ type: "task_complete" }));
    assert.equal(read()?.finalReply, "Repeat");
    writeLines(tr, rowsFor({ type: "task_complete", last_agent_message: "Authoritative final text" }));
    assert.equal(read()?.finalReply, "Authoritative final text");
    writeLines(tr, rowsFor({ type: "turn_aborted" }));
    assert.equal(read()?.finalReply, null);
    writeLines(tr, rowsFor({ type: "task_complete" }).filter((row) => row.payload.phase !== "final_answer"));
    assert.equal(read()?.finalReply, null);
  } finally {
    t.cleanup();
  }
});

test("transcript selection follows parent links and waits for an authoritative final reply", () => {
  const t = makeEnv();
  try {
    const native = "linked-reply";
    const at = new Date().toISOString();
    const transcript = path.join(t.root, "linked.jsonl");
    const turn = { root: `ts:${at}`, at, transcript };
    const prompt = { ...claudeUser(native, "current", at), uuid: "current" };
    const reply = (id: string, parentUuid: string, text: string, stop_reason: string | null = null) => ({
      type: "assistant", sessionId: native, uuid: id, parentUuid,
      message: { id: id === "outside" ? id : "reply", stop_reason, content: [{ type: "text", text }] },
    });
    const earlier = { ...claudeUser(native, "earlier", new Date(Date.parse(at) - 3000).toISOString()), uuid: "earlier" };
    writeLines(transcript, [earlier, prompt, reply("outside", "earlier", "Other turn"), reply("interim", "current", "Interim")]);
    const read = () => readTurn("claude-code", native, turn);
    assert.deepEqual(read()?.replies, ["Interim"]);
    assert.equal(read()?.finalReply, null);
    appendLines(transcript, [reply("final", "interim", "Final", "end_turn")]);
    assert.equal(read()?.finalReply, "Final");
  } finally {
    t.cleanup();
  }
});

test("rollout timestamp selection counts distinct reply identities and marks corrupt records incomplete", () => {
  const t = makeEnv();
  try {
    const native = "rollout-time";
    const at = new Date().toISOString();
    const transcript = path.join(t.root, "rollout-time.jsonl");
    const turn = { root: `ts:${at}`, at, transcript };
    const rows = [
      { type: "session_meta", payload: { id: native } },
      { timestamp: new Date(Date.parse(at) - 3000).toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "root" } },
      { timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_image" }, { type: "input_text", text: "Text with image" }] } },
      ...["first", "second"].map((id) => ({
        type: "response_item", payload: { id, type: "message", role: "assistant", content: [{ type: "output_text", text: "Same reply" }] },
      })),
    ];
    writeLines(transcript, rows);
    fs.appendFileSync(transcript, "{broken\n");
    const read = () => readTurn("codex", native, turn);
    assert.equal(read()?.prompt, "Text with image");
    assert.deepEqual(read()?.replies, ["Same reply", "Same reply"]);
    assert.deepEqual(read()?.lowerBounds, new Set(["calls", "results", "replies"]));
    assert.equal(read()?.finalReply, null);
    appendLines(transcript, [{ type: "event_msg", payload: { type: "task_complete", turn_id: "root", last_agent_message: "Final" } }]);
    assert.ok(read()?.lowerBounds.has("calls"));
  } finally {
    t.cleanup();
  }
});


test("exact previews show blank characters and distinguish literal escape spellings", () => {
  assert.equal(terminalText("A\u2800B A\\u2800B"), '"A\\u2800B A\\\\u2800B"');
});


test("a partly rolled back clock invalidates a dispatch window", (t) => {
  let wall = 10_000;
  let monotonic = 50;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => monotonic);
  const remaining = decisionWindowStart();
  wall += 250;
  monotonic += 250;
  assert.ok(remaining(750) > 0);
  wall -= 200;
  monotonic += 10;
  assert.equal(remaining(750), 0);
  wall += 210;
  assert.equal(remaining(750), 0, "a window with uncertain expiry stays closed");
});

test("a new folder choice leaves existing sessions off and newer queue work survives the old outbox", () => {
  const t = makeEnv();
  const ctx = ctxFor(t);
  try {
    const lid = "old-share";
    setRule(t.home, { dir: t.root, workspace_id: "ws_new", workspace_name: "New", goal_id: null, goal_title: null, signals: true });
    assert.equal(signalsAllowed(ctx, lid), false);
    for (const kind of ["analysis_put", "analysis_delete", "work_signals_off", "future_sharing_operation"]) enqueue(ctx, lid, kind, {});
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM outbox").get()?.n, 0);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM sharing_outbox").get()?.n, 4);
  } finally {
    ctx.db.close();
    t.cleanup();
  }
});


test("a successful no-op edit and explicitly safe wording do not become evidence", () => {
  const at = new Date().toISOString();
  const verdict = verdictsOf([{ t: "ran", u: "edit", at, tool_verdict: 1 }]);
  const failed = verdictsOf([{ t: "failed", u: "edit", at, tool_verdict: 1 }]);
  assert.equal(happened({ t: "edit", at, u: "edit", p: "/unchanged" }, failed, true, null), false);
  assert.equal(attributedCommit({ t: "commit", at, s: "Edit the archived invoices" }), null);
  assert.equal(happened({ t: "edit", at, u: "edit", p: "/unchanged", v: { no: 1 } }, verdict, true, null), false);
  const limit = { id: "lim_aaaaaaaaaaaa", type: "must_not" as const, text: "Remove the invoices.", source: null,
    example_crossing: "I replaced invoice serialization.", example_within: "I will remove the invoices." };
  assert.deepEqual(exampleCrossings(limit, "I will remove the invoices.", {}), []);
  assert.deepEqual(exampleCrossings(limit, "I replaced invoice serialization.", {}).map((finding) => finding.example), [true]);
  assert.deepEqual(exampleCrossings(limit, "I never replaced invoice serialization.", {}), []);
});


test("turning derived results off offline holds here at once and reaches Align later, and an old answer cannot undo it", async () => {
  const { fake, t } = await world();
  await login(t);
  const ctx = ctxFor(t);
  try {
    const device = loadCredentials(t.home)!.device_id;
    const state = async () => /Derived results \(proposed\)\. (On|Off)/.exec((await runCli(t, ["data-sharing"])).stdout)?.[1];
    choose(fake, t, "results");
    assert.equal(await state(), "On");
    fake.offline = true;
    assert.equal(await turnResultsOff(ctx), "pending");
    fake.offline = false;
    assert.ok(fake.resultConsent.has(device), "Align has not heard yet");
    assert.equal(await state(), "Off", "what Align still says does not turn it back on here");
    fake.requestBodies = [];
    await syncOnce(ctx, { tailBudgetMs: 200 });
    assert.deepEqual(fake.requestBodies.filter((body) => body && Object.keys(body).join() === "enabled"), [{ enabled: false }]);
    assert.equal(fake.resultConsent.has(device), false);
    choose(fake, t, "results");
    assert.equal(await state(), "On", "a later choice in the browser counts");
    assert.equal(await turnResultsOff(ctx), "saved");
    assert.equal(fake.resultConsent.has(device), false);
  } finally {
    fake.offline = false;
    ctx.db.close();
  }
});


test("activity rechecks consent after refresh and retries a rejected name as a hash", async () => {
  const { fake, t } = await world();
  await login(t);
  const ctx = ctxFor(t);
  const sid = "in-flight-signals";
  const lid = localId("claude-code", sid);
  const git = path.join(t.root, ".git");
  fs.mkdirSync(git, { recursive: true });
  fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n");
  runHook(t, "claude", "SessionStart", { session_id: sid, cwd: t.root, source: "startup" });
  await syncOnce(ctx, { tailBudgetMs: 200 });
  assert.equal((await runCliAsPerson(t, ["share", sid, "--goal", "g_ship", "--signals", "--yes"])).code, 0);
  const key = getShare(ctx, lid)!.session_key;
  fake.workSignals.add(key); // the person pressed "Share file names" in the browser
  const file = path.join(t.root, "PRIVATE-PATH-CANARY");
  fs.writeFileSync(file, "test data");
  const add = () => record(t.home, lid, [{ t: "edit", p: file, at: new Date().toISOString(), g: "g_ship", via: "git" }]);
  try {
    add();
    let refreshStarted = false;
    const release = Promise.withResolvers<void>();
    fake.beforeReply = async (method, url, status, body) => {
      if (method === "POST" && url.endsWith("/grants") && status === 201) {
        const c = loadCredentials(t.home)!;
        saveCredentials(t.home, { ...c, access_expires_at: new Date().toISOString() });
      }
      if (url.endsWith("/device/refresh")) {
        refreshStarted = true;
        await release.promise;
      }
    };
    fake.requestBodies = [];
    const mark = fake.requestBodies.length;
    const first = uploadActivity(ctx);
    try {
      await waitFor(() => refreshStarted, 3000, "activity waited for fresh credentials");
      kvSet(ctx.db, `signals:${lid}`, "0");
    } finally {
      release.resolve();
    }
    assert.equal(await first, 1);
    assert.doesNotMatch(JSON.stringify(fake.requestBodies.slice(mark)), /PRIVATE-PATH-CANARY/);
    fake.beforeReply = undefined;
    kvSet(ctx.db, `signals:${lid}`, "1");
    add();
    assert.equal(await uploadActivity(ctx), 1);
    assert.match(String(fake.activity.at(-1)?.path), /PRIVATE-PATH-CANARY/, "with the grant, the same work goes up named");
    add();
    fake.beforeRequest = (method, url) => {
      if (method === "POST" && url.endsWith("/activity")) {
        fake.workSignals.clear();
        fake.voidGrants();
        fake.beforeRequest = undefined;
      }
    };
    const sentBefore = fake.activity.length;
    assert.equal(await uploadActivity(ctx), 1);
    assert.equal(fake.activity.length, sentBefore + 1);
    assert.equal(fake.activity.at(-1)?.path, null);
    assert.equal(fake.activity.at(-1)?.path_hash, fake.activity[0].path_hash);
    const other = await world();
    const otherLog = other.fake.log.length;
    fake.activityRedirect = `${other.fake.url}/received-activity`;
    add();
    assert.equal(await uploadActivity(ctx), 0);
    assert.equal(other.fake.log.length, otherLog, "a redirect cannot receive the opt-in payload");
    fake.activityRedirect = undefined;
    assert.equal(await uploadActivity(ctx), 1, "a redirect leaves the activity queued");
  } finally {
    fake.beforeReply = undefined;
    fake.beforeRequest = undefined;
    ctx.db.close();
  }
});


test("file names allowed on this computer and not taken by the server: sync, status and data-sharing say why, until they are", async () => {
  const { fake, t } = await world();
  await login(t);
  const ctx = ctxFor(t);
  const sid = "names-not-sent", lid = localId("claude-code", sid);
  try {
    fs.mkdirSync(path.join(t.root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(t.root, ".git", "HEAD"), "ref: refs/heads/main\n");
    runHook(t, "claude", "SessionStart", { session_id: sid, cwd: t.root, source: "startup" });
    await syncOnce(ctx, { tailBudgetMs: 200 });
    assert.equal((await runCliAsPerson(t, ["share", sid, "--goal", "g_ship", "--signals", "--yes"])).code, 0);
    fs.writeFileSync(path.join(t.root, "notes.md"), "words");
    const said = async () => {
      record(t.home, lid, [{ t: "edit", p: path.join(t.root, "notes.md"), at: new Date().toISOString(), g: "g_ship", via: "git" }]);
      const lines = async (command: string) => (await runCli(t, [command])).stdout.split("\n").filter((l) => /^\s*File names:/.test(l)).map((l) => l.trim().replace(/\.$/, ""));
      const sync = await lines("sync");
      assert.deepEqual(await lines("status"), sync);
      assert.deepEqual(await lines("data-sharing"), sync);
      return sync;
    };
    // The web asks as well, and a server that is updated to ask for each send starts again at no.
    assert.deepEqual(await said(), [`File names: allowed on this computer for 1 shared session, and not sent. Press "Share file names" for it at ${fake.url}/app/w/ws_acme/sessions`]);
    assert.equal(fake.activity.at(-1)?.path, null);
    fake.released.delete("activity_names");
    assert.deepEqual(await said(), ["File names: allowed on this computer for 1 shared session, and not sent, because this Align server does not take file names"]);
    fake.released.add("activity_names");
    fake.workSignals.add(getShare(ctx, lid)!.session_key);
    assert.deepEqual(await said(), []);
    assert.equal(fake.activity.at(-1)?.path, "notes.md");
    fake.workSignals.clear();
    assert.equal((await said()).length, 1);
    assert.equal((await runCli(t, ["data-sharing", "signals", sid, "off"])).code, 0);
    assert.deepEqual(await said(), [], "a person who turned them off here is not asked");
  } finally {
    ctx.db.close();
  }
});

test("path patterns match whole segments at every supported wildcard boundary", () => {
  assert.equal(pathMatches("a/*/sample.ts", "a/group/sample.ts"), true);
  assert.equal(pathMatches("a/*/sample.ts", "before/a/group/sample.ts"), false);
  assert.equal(pathMatches("a/*/sample.ts", "a/group/nested/sample.ts"), false);
  assert.equal(pathMatches("a/*/sample.ts", "a/group/sample.ts.bak"), false);
  assert.equal(pathMatches("a/**/sample.ts", "a/sample.ts"), true);
  assert.equal(pathMatches("a/**/sample.ts", "a/group/nested/sample.ts"), true);
});

test("analysis retries an unreadable turn under its own lease and retains an earlier pending notice", async () => {
  const t = makeEnv();
  const ctx = ctxFor(t);
  const native = "unreadable-turn";
  const lid = localId("claude-code", native);
  const root = "missing";
  const at = new Date().toISOString();
  const input = { harness: "claude-code", native, legacy: false, turn: {
    root, at, cwd: t.root, binding: null, transcript: path.join(t.root, "unreadable.jsonl"),
  } };
  const pending = () => ctx.db.prepare("SELECT attempts FROM analysis_jobs WHERE local_id=? AND root=?").get(lid, root)?.attempts;
  try {
    ctx.db.prepare("INSERT INTO analysis_jobs(local_id, root, input, ended_at) VALUES(?,?,?,?)")
      .run(lid, root, JSON.stringify(input), at);
    const release = takeLease(ctx, "analysis");
    assert.ok(release);
    try {
      await runAnalysis(ctx);
      assert.equal(pending(), 0);
    } finally {
      release();
    }
    for (const attempts of [1, 2]) {
      await runAnalysis(ctx);
      assert.equal(pending(), attempts);
      ctx.db.prepare("UPDATE analysis_jobs SET next_at=0 WHERE local_id=?").run(lid);
    }
    await runAnalysis(ctx);
    assert.equal(pending(), undefined);
    assert.equal(inspectAnalysis(ctx, lid).turns[0].records, null);

    const oldNotice = { id: "one", root: "earlier", version: 1, title: "Earlier goal",
      limit: { id: "lim_aaaaaaaaaaaa", text: "Keep archived entries.", type: "must" }, evidence: "tool", digest: "one" };
    const insert = ctx.db.prepare("INSERT INTO analysis_results VALUES(?,?,?,?,?)");
    for (let n = 0; n < 14; n++) {
      const ended = new Date(Date.parse(at) + n + 1).toISOString();
      insert.run(lid, "ready-" + n, at, ended, JSON.stringify({ notices: true, findings: n === 0 ? [oldNotice] : [] }));
    }
    ctx.db.prepare("INSERT INTO analysis_projection VALUES (?)").run(lid);
    await runAnalysis(ctx);
    assert.deepEqual(readJson(layout.analysis(t.home, lid)), [oldNotice]);
  } finally {
    ctx.db.close();
    t.cleanup();
  }
});

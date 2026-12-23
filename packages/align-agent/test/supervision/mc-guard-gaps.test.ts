// Gaps an independent review of the guard found (2026-12-22): a guard that fails while a lock may hold, a push only one
// of the two shell readers sees, brace lists too long to read, a question to the goal's owner shown as the person's, an
// owner's answer delivered twice, and git's help read as a push. All data is SYNTHETIC; no command here is run.
import "./mc-support/no-network.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Db } from "../../src/supervision/db/open.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { isGitPush } from "../../src/supervision/engine/commands.ts";
import { addGuardrail, checkGuardrails } from "../../src/supervision/engine/guardrails.ts";
import { APPROVALS_BRACE_TEXT, approvalsTamperReason, lockTamperReason } from "../../src/supervision/engine/guard-text.ts";
import { buildHandoff } from "../../src/supervision/engine/handoff.ts";
import { cleanPrompt } from "../../src/supervision/engine/ingest.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { handOverAnswer, openEscalation, openOwnerQuestion, quotedMessageIds } from "../../src/supervision/engine/mailbox.ts";
import { checkMission, COULD_NOT_CHECK, resetGuardLogForTests, setGuardVerifier, type GuardStep } from "../../src/supervision/engine/mission-guard.ts";
import { capabilitiesOf, writesElsewhere } from "../../src/supervision/engine/mode-rules.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { classifyOutbound } from "../../src/supervision/engine/outbound.ts";
import { gatherUpdateFacts, openDecisions } from "../../src/supervision/engine/updates.ts";
import { handleHook, parseHookInput, type HookSink } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { buildUiState } from "../../src/supervision/ui/state.ts";
import { newWatchdogState, watchdogPass } from "../../src/supervision/workers/watchdog.ts";
import { fakeRepo, MIN, T0, tmpDb } from "./helpers.ts";
import { fakeVerifier, seedMission, seedSession } from "./mc-support/fixtures.ts";

const posixOnly = { skip: process.platform === "win32" ? "POSIX paths" : false };
const V = fakeVerifier();
const quiet = { log: () => undefined };

const view = (command: string, cwd: string, session_id = "ses_synthetic_gap") => ({
  harness: "claude-code", flavor: "claude" as const, tool_name: "Bash", tool_input: { command }, cwd,
  items: normalizeTool("Bash", { command }, cwd).items, session_id, call_id: "call_synthetic_gap",
});
const session = (repo_root: string | null = null, session_id = "ses_synthetic_gap") => ({ session_id, mission_id: null, workstream_id: "relay@feature", repo_root, git_branch: "feature" });

let calls = 0;
/** One PreToolUse through the whole handler, as align-d answers it. */
function pre(db: Db, home: string, cwd: string, command: string, now: number) {
  const sink: HookSink = { taken: [], evaluated: false };
  const out = handleHook(db, home, parseHookInput("claude", "PreToolUse", {
    session_id: "ses_synthetic_gap", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: `call-gap-${++calls}`,
  }, new Map())!, now, true, null, true, true, true, { sink });
  return { refused: out.exit_code === 2 ? out.stderr : null, evaluated: sink.evaluated };
}

// ---- A guard that fails -----------------------------------------------------------------------------------------------

test("lock tables that cannot be read: the call is left to the offline check, which refuses it, and is never reported as checked", async () => {
  const { db, home } = tmpDb();
  const root = fakeRepo("unread", "feature");
  setGuardVerifier(V);
  resetGuardLogForTests();
  const now = Date.now();
  setMode(db, { scope: "repo", target_id: root, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, now);
  writeLockMirror(db, home, V, now);
  assert.match(pre(db, home, root, "rm src/a.ts", now + 1).refused ?? "", /design only/);
  assert.deepEqual(pre(db, home, root, "ls", now + 2), { refused: null, evaluated: true });
  db.exec("ALTER TABLE scope_modes RENAME TO scope_modes_gone");
  const left = pre(db, home, root, "rm src/a.ts", now + 3);
  assert.deepEqual(left, { refused: null, evaluated: false }, "align-d does not claim to have checked it");
  const offline = (command: string) => localMissionDenial(home, "claude", { session_id: "ses_synthetic_gap", cwd: root, tool_name: "Bash", tool_input: { command } }, now + 4);
  assert.equal(await offline("rm src/a.ts"), FALLBACK_TEXT);
  assert.equal(await offline("ls"), null, "reading goes on");
  // A send is refused by align-d itself.
  assert.equal(pre(db, home, root, "git push origin feature", now + 5).refused?.trim(), COULD_NOT_CHECK);
  db.exec("ALTER TABLE scope_modes_gone RENAME TO scope_modes");
  assert.equal(pre(db, home, root, "ls", now + 6).evaluated, true);
  setGuardVerifier(null);
});

test("a fault under a lock on text refuses a commit, and with no lock the call runs and the offline check is left to look", () => {
  const { db, home } = tmpDb();
  resetGuardLogForTests();
  const failAt = (step: GuardStep) => ({ ...quiet, probe: (s: GuardStep) => { if (s === step) throw new Error("synthetic fault"); } });
  const commit = view('git commit -m "synthetic subject"', "/synthetic/relay");
  const free = checkMission(db, home, V, commit, session(), T0, failAt("state"));
  assert.equal(free.decision, "allow");
  assert.equal(free.unchecked, true);
  addBoundary(db, "deny_outbound_terms", { terms: ["Project Synthetic"] }, "block", "human_cli", T0);
  assert.equal(checkMission(db, home, V, commit, session(), T0, failAt("boundaries")).reason, COULD_NOT_CHECK);
  assert.equal(checkMission(db, home, V, commit, session(), T0).decision, "allow", "without a fault it runs");
});

test("reads that fail inside the guard end in a refusal, not in a lock that does not apply", posixOnly, () => {
  // Which repositories are locked cannot be read: a deletion that may take one along is not placed.
  const tree = [{ folder: "/synthetic", cap: "edit_code" as const, tree: true }];
  assert.equal(writesElsewhere(tree, null, T0, () => { throw new Error("synthetic fault"); }).truncated, true);
  assert.equal(writesElsewhere(tree, null, T0, () => []).truncated, false);
  // A `.git` that is there and cannot be read may belong to the locked repository.
  if (process.getuid?.() === 0) return;
  const { db, home } = tmpDb();
  resetGuardLogForTests();
  const root = fakeRepo("pointer", "feature");
  setMode(db, { scope: "repo", target_id: root, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T0);
  const lane = fs.mkdtempSync(path.join(path.dirname(root), "lane-"));
  fs.writeFileSync(path.join(lane, ".git"), `gitdir: ${root}/.git\n`, { mode: 0o000 });
  assert.equal(checkMission(db, home, V, view("rm src/a.ts", lane), session(lane), T0, quiet).reason, COULD_NOT_CHECK);
  fs.chmodSync(path.join(lane, ".git"), 0o600);
  const plain = fs.mkdtempSync(path.join(path.dirname(root), "plain-"));
  assert.equal(checkMission(db, home, V, view("rm src/a.ts", plain), session(null), T0, quiet).decision, "allow");
});

// ---- Both readers' pushes ---------------------------------------------------------------------------------------------

/** Pushes only the second reader sees, each to `main`. */
const HIDDEN = ["expect -c 'spawn git push origin main'", "busybox sh -c 'git push origin main'"];

test("a push only the second reader sees is checked next to an allowed one the first reader sees", () => {
  const { db } = tmpDb();
  const root = fakeRepo("decoy", "feature");
  addGuardrail(db, { scope: "repo", target_id: root, enforcement: "block", rule_type: "deny_git_push", rule_spec: { branches: ["main"] } });
  const denied = (target: string) => checkGuardrails(db, {
    session_id: "ses_synthetic_gap", workstream_id: "decoy@feature", repo_root: root, cwd: root, git_branch: "feature", harness: "claude-code", kind: "shell", tool_name: "Bash", target,
  } as never).decision === "deny";
  for (const hidden of HIDDEN) {
    assert.ok(denied(hidden), hidden);
    assert.ok(denied(`git push origin feature; ${hidden}`), `after a decoy: ${hidden}`);
    assert.ok(denied(`${hidden}; git push origin feature`), `before a decoy: ${hidden}`);
  }
  for (const fine of ["git push origin feature", "git push origin feature; bash -c 'git push origin feature'", "git status; bash -c 'git fetch'"]) assert.ok(!denied(fine), fine);
});

// ---- Git's help -------------------------------------------------------------------------------------------------------

test("asking git push for its help is no push in any reader, and an option that only looks like help is", () => {
  const cwd = "/synthetic/relay";
  const read = (command: string) => {
    const input = view(command, cwd);
    const outbound = classifyOutbound(input, "/synthetic/home");
    return { outbound: outbound.length, push: capabilitiesOf(input.items, outbound, { git_branch: "feature", cwd, repo_root: cwd, home: "/synthetic/home", platform: process.platform, tool_name: "Bash" } as never).has("push") };
  };
  for (const command of ["git push --help", "git push -h", "git -C /synthetic/relay push --help", "git push --help origin main", "git send-pack --help"]) {
    assert.equal(isGitPush(command), false, command);
    assert.deepEqual(read(command), { outbound: 0, push: false }, command);
  }
  for (const command of ["git push", "git push origin main", "git push origin -h", "git push -o --help origin main", "git push origin main --help", "git push -h origin", "git push --help; git push origin main"]) {
    assert.equal(isGitPush(command), true, command);
    assert.equal(read(command).push, true, command);
  }
});

// ---- Brace lists ------------------------------------------------------------------------------------------------------

test("a long brace list runs when none of its words could spell a guarded folder, and is refused when one could", posixOnly, () => {
  const home = "/synthetic/home/.align-local";
  const ctx = { home, cwd: "/synthetic/work", userHome: "/synthetic/home", platform: process.platform };
  const open = (target: string, cwd = ctx.cwd) => approvalsTamperReason({ kind: "shell", target }, { ...ctx, cwd });
  const locked = (target: string, cwd = ctx.cwd) => lockTamperReason({ kind: "shell", target }, { ...ctx, cwd });
  for (const target of [
    "mkdir -p data/{2020..2026}/{01..12}/{raw,clean}", "mkdir -p {a,b,c}/{d,e,f}/{g,h,i}/{j,k,l}/{m,n,o}", "touch ~/notes/{2020..2026}-{01..12}-{01..31}.md",
    "mkdir -p /synthetic/data/.cache/{1..300}/{x,y}", "touch .align-{1..300}", "mkdir -p x{,-old}/{1..90}/{a.b,c.d}",
  ]) {
    for (const cwd of [ctx.cwd, "/synthetic/home", "/synthetic/home/.align-local-old"]) {
      assert.equal(open(target, cwd), null, `${target} in ${cwd}`);
      assert.equal(locked(target, cwd), null, `${target} in ${cwd}`);
    }
  }
  const RM = "rm -rf";
  for (const target of [
    `${RM} ~/.align-loc{a..z}{a..z}/x`, `mkdir -p {1..99}/{x,~/.align-local/approvals}`, `touch ~/{.a,.b,.c}{lign-,x}{local,y}{1..9}{1..9}/f ~/{.a,.b,.c}{lign-,x}{local,y}{/x,/y}{,1,2,3,4,5,6,7,8}/approvals`,
    `touch ~/{1..99}/{a,../.align-local}/approvals/k`, `${RM} ~/{a,b,.*}/{1..99}/x`,
  ]) {
    assert.ok(open(target, "/synthetic/home"), target);
    assert.ok(locked(target, "/synthetic/home"), target);
  }
  assert.equal(open(`${RM} ~/.align-loc{a..z}{a..z}/x`), APPROVALS_BRACE_TEXT);
  // In the supervision home itself the key folder's own name is what a word must not spell.
  assert.ok(open("mkdir -p {appr,x}{ovals,y}/{1..99}", home));
  // The walk is linear: 64 KB of lists in one word.
  const from = process.cpuUsage();
  for (const word of ["{a,b}/".repeat(11_000), "{a,".repeat(16_000) + "b" + "}".repeat(16_000), `{${"a/,".repeat(20_000)}b}`, "{a..z}".repeat(11_000), "{".repeat(64_000)]) open(`mkdir -p ${word}`);
  const used = process.cpuUsage(from);
  assert.ok((used.user + used.system) / 1000 < 5000, `${(used.user + used.system) / 1000} ms`);
});

// ---- A question to the goal's owner ------------------------------------------------------------------------------------

const OWNER_TEXT = "Synthetic owner question: did the work cross the limit?";
const LOCAL_TEXT = "Synthetic local question: which port?";

function asked(kinds: readonly ("owner" | "local")[]) {
  const { db, home } = tmpDb();
  const now = Date.now();
  const mission = String(seedMission(db, { created_at: now - 10 * MIN, updated_at: now }).mission_id);
  seedSession(db, { session_id: "ses_synthetic_q", mission_id: mission, harness: "codex", last_active_at: now });
  if (kinds.includes("owner")) openOwnerQuestion(db, { question_id: "aq_synthetic", session_id: "ses_synthetic_q", question: OWNER_TEXT, expires_at: now + 72 * 60 * MIN }, now);
  if (kinds.includes("local")) openEscalation(db, { session_id: "ses_synthetic_q", harness: "codex", workstream_id: "relay@feature", kind: "clarification", question: LOCAL_TEXT } as never, now);
  return { db, home, now: now + 1_000, mission };
}

test("a question to the goal's owner never reads as waiting on the person here, and lists show it as the owner's", async () => {
  for (const kinds of [["owner"], ["local"], ["owner", "local"]] as const) {
    const local = kinds.includes("local" as never) ? 1 : 0;
    const owner = kinds.includes("owner" as never) ? 1 : 0;
    const name = kinds.join(" and ");
    const { db, home, now, mission } = asked(kinds);
    // The notice.
    const ctx = { db, home, wake: null, steering: false, verifier: { current: V }, key: Buffer.alloc(32), every() {}, track: (p: unknown) => p, isStopped: () => false, push: { gate: () => null, delivery: null } } as unknown as Parameters<typeof watchdogPass>[0];
    await watchdogPass(ctx, {} as never, newWatchdogState(), now);
    assert.equal(db.prepare("SELECT 1 FROM notifications WHERE title LIKE '%question for you%'").all().length > 0, local === 1, `notice, ${name}`);
    // The Mission Control page and terminal screen.
    const ui = JSON.stringify(buildUiState(db, { verifier: V, now, dayStart: now - 60 * MIN, home: "/synthetic/home", platform: process.platform, version: "0.0.0", service: { running: true, guardrails: true, observe: false }, confirm: "none", gauges: null } as never));
    assert.equal(ui.includes(LOCAL_TEXT), local === 1, `page, ${name}`);
    assert.ok(!ui.includes(OWNER_TEXT), `page, ${name}`);
    assert.equal(ui.includes("1 open question from agents"), local === 1, `mission row, ${name}`);
    assert.ok(!ui.includes("2 open questions"), name);
    // The update: open items name the owner; decisions for the person do not hold it.
    const facts = gatherUpdateFacts(db, { id: mission, title: "Synthetic mission", repo_root: null, git_branch: null, pr_number: null, ticket_id: null, status: "active", verify_cmd: null, created_at: now - 60 * MIN }, { now, window: { from: now - 60 * MIN, to: now + 1, label: "the last hour" } as never, home: "/synthetic/home", platform: process.platform });
    assert.equal(facts.unresolved.filter((u) => u.kind === "owner_question").length, owner, `update, ${name}`);
    assert.equal(openDecisions(facts).length, local, `decisions, ${name}`);
    if (owner) assert.match(facts.unresolved.find((u) => u.kind === "owner_question")!.text, /^Codex's question is waiting on the goal's owner \(since /);
    // The handoff.
    const packet = buildHandoff(db, mission, now, "/synthetic/home", V)!.packet;
    assert.equal(packet.unresolved.escalations.length, local, `handoff, ${name}`);
    assert.equal(packet.unresolved.owner_questions, owner || undefined, `handoff, ${name}`);
  }
});

test("an owner's answer relayed into a session's prompt is delivered once, and is not taken for the person's words", () => {
  const { db, home } = tmpDb();
  const root = fakeRepo("relayed", "feature");
  const now = Date.now();
  pre(db, home, root, "ls", now);
  openOwnerQuestion(db, { question_id: "aq_synthetic", session_id: "ses_synthetic_gap", question: OWNER_TEXT, expires_at: now + 72 * 60 * MIN }, now);
  const { message_id } = handOverAnswer(db, { question_id: "aq_synthetic", directive_id: "dir_synthetic", action: "continue", owner: "Dana Lee", goal_title: "Ship [v2], then stop", body: "Carry on. SYNTHETIC-ANSWER" }, now + 1);
  const body = (db.prepare("SELECT body FROM mailbox_messages WHERE message_id = ?").get(message_id) as { body: string }).body;
  assert.deepEqual(quotedMessageIds(`Relayed:\n${body}`), [message_id]);
  assert.deepEqual(quotedMessageIds("[Align workspace: something else, id m_0123456789abcdef]"), []);
  const prompt = (text: string, at: number) => handleHook(db, home, parseHookInput("claude", "UserPromptSubmit", { session_id: "ses_synthetic_gap", cwd: root, prompt: text }, new Map())!, at, false, null, true, true, true).stdout;
  assert.doesNotMatch(prompt(body, now + 2), /SYNTHETIC-ANSWER/, "the relay already showed it");
  assert.doesNotMatch(prompt("go on", now + 3), /SYNTHETIC-ANSWER/, "and it is delivered");
  assert.equal(cleanPrompt(body), null);
  assert.equal(cleanPrompt("Align workspace is where the goals live"), "Align workspace is where the goals live");
  // One that was not relayed still arrives with the next prompt.
  openOwnerQuestion(db, { question_id: "aq_synthetic_2", session_id: "ses_synthetic_gap", question: OWNER_TEXT, expires_at: now + 72 * 60 * MIN }, now);
  handOverAnswer(db, { question_id: "aq_synthetic_2", directive_id: "dir_synthetic_2", action: "continue", owner: "Dana Lee", goal_title: "Ship it", body: "SECOND-ANSWER" }, now + 4);
  assert.match(prompt("go on", now + 5), /SECOND-ANSWER/);
});

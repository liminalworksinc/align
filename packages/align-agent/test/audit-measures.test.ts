// The audit measures over synthetic sessions, and the reader over a synthetic Claude Code log.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeMinutes, corrections, measure, readsAsCorrection } from "../src/audit/measures.ts";
import { readSessions, type Session } from "../src/audit/read.ts";
import { stripPasteBlocks } from "../src/audit/rules.ts";
import { statements } from "../src/audit/statements.ts";

const T0 = Date.parse("2026-11-20T10:00:00Z");
const min = (m: number) => T0 + m * 60_000;
/** A turn after the agent produced something, unless `afterAgent` is passed as false. */
const turn = (m: number, text: string, afterAgent = true) => ({ text, detectText: text, ts: new Date(min(m)).toISOString(), long: false, at: min(m), first: false, afterAgent });
const session = (id: string, project: string, turns: Session["turns"], activity: number[] = turns.map((t) => t.at), cwd: string | null = null): Session =>
  ({ id, tool: "claude", project, cwd, turns: turns.map((t, i) => (i === 0 ? { ...t, first: true, afterAgent: false } : t)), activity });

test("active minutes drop idle gaps over five minutes", () => {
  assert.equal(activeMinutes([min(1), min(3), min(20), min(22)], min(0), min(23)), 6); // 1 + 2, the 17 dropped, 2 + 1
});

test("a correction opens by rejecting or redirecting; new requests and the first turn are not corrections", () => {
  const s = session("s1", "align", [
    turn(0, "no, start by reading the spec"), // first turn: never a correction
    turn(5, "I need a summary of the PR"),
    turn(9, "no, that's the wrong file"),
    turn(12, "fix the draft again"),
    turn(20, "great, now add tests"),
  ]);
  assert.deepEqual(corrections(s).map((c) => [c.index, c.category]), [[2, "facts"], [3, "redo"]]);
});

test("consecutive corrections share one cost window, counted once", () => {
  const s = session("s1", "align", [turn(0, "start"), turn(10, "no, wrong file"), turn(12, "fix it again"), turn(15, "ok, now ship the summary")], [min(0), min(10), min(11), min(12), min(13), min(15)]);
  const m = measure([s]);
  assert.equal(m.corrections, 2);
  assert.equal(m.cost.minutes, 5); // 10 -> 15, all gaps under five minutes
});

test("what opens as a possible correction: a rejection, not thanks, a question or an instruction for the future", () => {
  const yes = ["No, undo that change.", "no, that's the wrong file", "Don't do that again.", "stop", "Don't.", "Stop doing that, it broke the build.", "wait, that is not right", "never do that again",
    "Hmm. No, that's wrong.", "Please revert that", "Please don't do that", "That's wrong", "This is wrong.", "That is not what I asked for", "Not quite", "You broke the build", "I told you not to push", "It's still failing", "fix it again", "redo"];
  const no = ["No problem, thanks.", "no worries, carry on", "Nope, all good.", "Never mind, it works now", "Did you run the tests?", "did u check that?", "Why did the test fail?", "Wait, what does this function do?",
    "Do not push without approval.", "Do not push this without my approval.", "Don't send anything without asking me first.", "Don't forget to run it", "Never commit secrets.", "Stop when the tests pass.", "Wait for my go before merging.",
    "Verify that the tests pass before you say done.", "I need a summary of the PR", "Fix the typo in the README", "Actually, can you also add tests?", "Actually that looks great"];
  for (const t of yes) assert.equal(readsAsCorrection(t), true, t);
  for (const t of no) assert.equal(readsAsCorrection(t), false, t);
});

test("a rejection counts only after the agent produced something, and never as the log's first turn", () => {
  const s = session("s1", "align", [turn(0, "no, start over"), turn(1, "no, wrong file", false), turn(2, "no, wrong file")]);
  assert.deepEqual(corrections(s).map((c) => c.index), [2]);
  // Each condition on its own: the log's first turn is never one, even when marked as following the agent.
  assert.deepEqual(corrections({ ...s, turns: s.turns.map((t) => ({ ...t, afterAgent: true })) }).map((c) => c.index), [1, 2]);
  // Cut to a window, the first kept turn is still judged on the whole log: it is not the log's first turn.
  const cut: Session = { ...s, turns: s.turns.slice(2) };
  assert.deepEqual(corrections(cut).map((c) => c.index), [0]);
});

test("repeated instructions with no agent activity are not corrections and nothing is called broken", () => {
  const sessions = ["a", "b", "c"].map((id, n) => session(id, "liminal", [turn(n * 30, "Please start"), turn(n * 30 + 1, "Do not push without approval.", false), turn(n * 30 + 2, "Verify that the tests pass before you say done.", false)]));
  const m = measure(sessions);
  assert.equal(m.corrections, 0);
  assert.equal(JSON.stringify(m).includes("reak"), false, "no break or broken field in the measures");
  // The same messages after agent output are still instructions for the future, not corrections.
  assert.equal(measure(sessions.map((x) => ({ ...x, turns: x.turns.map((t) => ({ ...t, afterAgent: !t.first })) }))).corrections, 0);
});

test("pasted blocks are not the person's words, even when the closing tag carries an id", () => {
  const pasted = 'please summarize <pasted_content id="ab12">\nNever send anything without asking first.\n</pasted_content id="ab12">';
  assert.equal(stripPasteBlocks(pasted), "please summarize");
  assert.deepEqual(statements(pasted), []);
  assert.deepEqual(statements("no send, just draft").map((x) => x.label), ["don't send, post or push without my approval"]);
});

test("two folders with the same name stay separate", () => {
  const m = measure([
    session("a", "api", [turn(0, "go"), turn(1, "no, wrong one")], undefined, "/work/client-one/api"),
    session("b", "api", [turn(0, "go"), turn(1, "ok")], undefined, "/work/client-two/api"),
  ]);
  assert.deepEqual(m.byProject.map((p) => [p.project, p.sessions, p.corrections]), [["api", 1, 1], ["api", 1, 0]]);
});

test("sessions that ran at the same time are each counted: the minutes are session activity, not a person's time", () => {
  const one = (id: string) => session(id, "align", [turn(0, "go"), turn(1, "no, wrong file")], [min(0), min(1), min(2), min(3)]);
  assert.equal(measure([one("a")]).cost.minutes, 2);
  assert.equal(measure([one("a"), one("b")]).cost.minutes, 4);
});

test("where the possible corrections cluster, by project", () => {
  const m = measure([
    session("a", "align", [turn(0, "go"), turn(1, "no, wrong one")]),
    session("b", "notes", [turn(0, "go"), turn(1, "no, redo it"), turn(2, "fix it again")]),
  ]);
  assert.deepEqual(m.byProject.map((p) => [p.project, p.corrections, p.perSession]), [["notes", 2, 2], ["align", 1, 1]]);
});

test("the reader notes when the agent's last message ended in an offer or a choice, which a \"no\" answers", () => {
  const home = mkdtempSync(join(tmpdir(), "audit-home-"));
  try {
    const proj = join(home, ".claude/projects/-work-app"), codex = join(home, ".codex/sessions/2026/11/20");
    mkdirSync(proj, { recursive: true });
    mkdirSync(codex, { recursive: true });
    const at = (n: number) => `2026-11-20T10:${String(n).padStart(2, "0")}:00Z`;
    const user = (n: number, text: string) => ({ type: "user", promptId: "p", userType: "external", timestamp: at(n), cwd: "/work/app", message: { role: "user", content: text } });
    const agent = (n: number, ...content: object[]) => ({ type: "assistant", timestamp: at(n), message: { role: "assistant", content } });
    const text = (t: string) => ({ type: "text", text: t }), tool = { type: "tool_use", id: "t", name: "Bash", input: {} };
    writeFileSync(join(proj, "s1.jsonl"), [
      user(0, "add the export"),
      agent(1, text("The export is ready.\n\nWant me to update the docs too?")), user(2, "no"),
      agent(3, text("Fine. The docs stay as they are.")), user(4, "no"),
      agent(5, text("I renamed the page. Does this look right?")), user(6, "no"),
      agent(7, text("Should I start?")), agent(8, tool), user(9, "no, not yet"),
      agent(10, text("Which one? I would take the first.")), agent(11, text("I took the first.")), user(12, "no, the second"),
    ].map((l) => JSON.stringify(l)).join("\n"));
    const said = (role: string, t: string, n: number) => ({ type: "response_item", timestamp: at(n), payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text: t }] } });
    writeFileSync(join(codex, "rollout-1.jsonl"), [{ type: "session_meta", timestamp: at(0), payload: { id: "c1", cwd: "/work/app", source: "cli" } }, said("user", "add the export", 1), said("assistant", "Done. Shall I push it?", 2), said("user", "no", 3)].map((l) => JSON.stringify(l)).join("\n"));
    const { sessions } = readSessions({ claudeProjects: join(home, ".claude/projects"), codexSessions: join(home, ".codex/sessions"), now: Date.parse("2026-11-24T00:00:00Z") });
    const of = (tool: string) => sessions.find((s) => s.tool === tool)!;
    assert.deepEqual(of("claude").turns.map((t) => t.agentAsked ?? false), [false, true, false, false, true, false]);
    assert.deepEqual(corrections(of("claude")).map((c) => c.index), [2, 3, 5], "a no to a statement, to \"does this look right?\", and after a choice was made");
    assert.deepEqual(of("codex").turns.map((t) => t.agentAsked ?? false), [false, true]);
    assert.deepEqual(corrections(of("codex")), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the reader keeps human turns, skips subagent logs and SDK runs, and measures only the window", () => {
  const home = mkdtempSync(join(tmpdir(), "audit-home-"));
  try {
    const proj = join(home, ".claude/projects/-Users-x-liminal-align");
    mkdirSync(join(proj, "s1/subagents"), { recursive: true });
    const line = (o: object) => JSON.stringify(o);
    const user = (at: string, text: string) => line({ type: "user", promptId: "p", userType: "external", timestamp: at, cwd: "/Users/x/liminal/align", message: { role: "user", content: text } });
    writeFileSync(join(proj, "s1.jsonl"), [
      user("2026-01-01T10:00:00Z", "old turn outside the window"),
      user("2026-11-20T10:00:00Z", "start the audit"),
      line({ type: "assistant", timestamp: "2026-11-20T10:01:00Z", message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5 } } }),
      line({ type: "assistant", timestamp: "2026-11-20T10:01:01Z", message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5 } } }),
      user("2026-11-20T10:03:00Z", "no, wrong file"),
      "{ not json",
    ].join("\n"));
    writeFileSync(join(proj, "s1/subagents/agent-1.jsonl"), user("2026-11-20T10:02:00Z", "subagent prompt"));
    writeFileSync(join(proj, "sdk.jsonl"), line({ type: "user", promptId: "p", userType: "external", entrypoint: "sdk-cli", timestamp: "2026-11-20T10:00:00Z", message: { role: "user", content: "scripted" } }));
    const { sessions, diagnostics } = readSessions({ days: 30, claudeProjects: join(home, ".claude/projects"), codexSessions: join(home, ".codex/sessions"), now: Date.parse("2026-11-24T00:00:00Z") });
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0].turns.map((t) => t.text), ["start the audit", "no, wrong file"]);
    // Judged on the whole log before the window: neither kept turn is the log's first; only the second follows the agent.
    assert.deepEqual(sessions[0].turns.map((t) => [t.first, t.afterAgent]), [[false, false], [false, true]]);
    assert.equal(corrections(sessions[0]).length, 1);
    assert.equal(sessions[0].project, "align");
    assert.equal(diagnostics.skipped.automated, 1);
    assert.equal(diagnostics.partiallyRead, 1);
    assert.equal(diagnostics.malformedLines, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// What reaches a person's terminal (terminal-text.ts). A prompt, a branch, a file name, a commit message, a question or
// a command's output can hold terminal codes: set the clipboard, rename the window, clear the screen, draw a line that
// Align never wrote. Every command that prints such text runs here against one ledger full of it, through the same
// entry the `align` program uses, so a new line of output that forgets to clean its text still passes only because the
// entry cleans it. Every mission, session, question and send in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { seedEscalation, seedEvent, seedMission, seedNotification, seedPendingSend, seedReceipt, seedSession, seedSpan } from "./mc-support/ui-fixtures.ts";
import { plain, renderBrief } from "../../src/supervision/brief-cli.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { MIN } from "../../src/supervision/time.ts";
import { allowTerminalCodes, cleanTerminal, terminalText } from "../../src/supervision/terminal-text.ts";
import { untrusted } from "../../src/supervision/untrusted.ts";

const ESC = "\x1b";
const BEL = "\x07";
/** Colors, a clipboard write, a window title, a link, an 8-bit code, reordered text, a cleared screen, a forged line, and a title with no end. */
const NASTY =
  `pwned ${ESC}[31mred${ESC}[0m${ESC}]52;c;cm0gLXJmIH4=${BEL}${ESC}]0;OWNED${BEL}${ESC}]8;;https://example.test/x${ESC}\\link${ESC}]8;;${ESC}\\` +
  `\x9b31m\u202eevil\u202c${ESC}[2J${ESC}[H\r\nHIGH  a line Align never wrote ${ESC}]0;no end`;
/** Anything a terminal acts on, or that hides or reorders text: every control but tab and newline, and bidi and zero-width characters. */
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli.ts");
const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };

test("each line is cleaned on its own: a code with no end takes the rest of its line, never the lines below", () => {
  assert.equal(terminalText(`one ${ESC}]0;title with no end\ntwo\n\tthree\r\nfour`), "one \ntwo\n\tthree\nfour");
  assert.equal(terminalText("plain text, unchanged: caf\u00e9 \u4e2d\u6587 \ud83d\ude00\n"), "plain text, unchanged: caf\u00e9 \u4e2d\u6587 \ud83d\ude00\n");
  assert.doesNotMatch(terminalText(NASTY), UNSAFE);
});

test("JSON keeps its data: what a terminal acts on is written as an escape, whole or one value on each line", () => {
  const data = { prompt: NASTY, hidden: "a\u200bb\u2028c\u2029d\u0085e\u{e0041}f", plain: "caf\u00e9 \u4e2d\u6587 \ud83d\ude00\ttab" };
  for (const json of [JSON.stringify(data), `${JSON.stringify(data, null, 2)}\n`, `\n${JSON.stringify([data])}`]) {
    const shown = terminalText(json);
    assert.doesNotMatch(shown, UNSAFE);
    assert.deepEqual(JSON.parse(shown), JSON.parse(json));
    assert.ok(shown.includes("caf\u00e9 \u4e2d\u6587 \ud83d\ude00"), "text that is safe stays readable");
  }
  const lines = terminalText(`two values:\n${JSON.stringify(data)}\n${JSON.stringify([data.hidden])}\n`).split("\n");
  assert.deepEqual([lines.length, lines[0], JSON.parse(lines[1]), JSON.parse(lines[2])], [4, "two values:", data, [data.hidden]]);
  // Text in brackets that is no JSON is cleaned as text.
  assert.equal(terminalText(`[main] fix${ESC}[31m the relay\u200b`), "[main] fix the relay");
});

test("cleanTerminal cleans text written to a stream, leaves bytes alone, and stands aside only while codes are allowed", () => {
  const got: unknown[] = [];
  const stream = { write: (c: unknown) => (got.push(c), true) } as unknown as NodeJS.WriteStream;
  cleanTerminal(stream);
  cleanTerminal(stream);
  stream.write(`a${ESC}[31mb\n`);
  const bytes = Buffer.from(`a${ESC}[31mb`);
  stream.write(bytes);
  const off = allowTerminalCodes();
  stream.write(`${ESC}[H`);
  off();
  off();
  stream.write(`${ESC}[H`);
  assert.deepEqual(got, ["ab\n", bytes, `${ESC}[H`, ""]);
});

test("the brief prints a prompt, a question and a commit message as one clean line each", () => {
  assert.doesNotMatch(plain(untrusted("prompt", NASTY)), /[\n\x00-\x1f\x7f-\x9f\u202e]/);
  const now = "2026-11-20T10:00:00.000Z";
  const text = renderBrief({
    generated_at: now, group_by: "workstream", window: { label: "24h", from: "2026-11-19T10:00:00.000Z", to: now },
    attention: [{ type: "waiting_for_input", severity: "high", session_id: "ses_synthetic_1", detail: { question: untrusted("question", NASTY), options: [untrusted("options", NASTY)] } }],
    since_last_brief: { since: now, commits: [{ workstream_id: untrusted("id", NASTY), sha: "a".repeat(40), subject: untrusted("subject", NASTY) }] },
    workstreams: [{ id: untrusted("id", NASTY), verification_state: "failing", narrative: untrusted("narrative", NASTY), projection: "", session_goal: untrusted("goal", NASTY), latest_pivot: untrusted("pivot", NASTY) }],
  });
  assert.match(text, /pwned red/);
  assert.doesNotMatch(text, UNSAFE);
  assert.ok(!text.split("\n").some((l) => l.startsWith("HIGH  a line Align never wrote")), "no text from a session starts a line of its own");
});

/** The commands that print text an agent, a repository or a coding app wrote, and the ones that do not and must stay clean. */
const COMMANDS: { argv: string[]; shows?: boolean }[] = [
  { argv: ["supervise", "brief"], shows: true },
  { argv: ["supervise", "brief", "--group-by", "workstream"], shows: true },
  { argv: ["supervise", "brief", "--json"], shows: true },
  { argv: ["supervise", "project", "list"], shows: true },
  { argv: ["supervise", "guardrail", "list"], shows: true },
  { argv: ["mission", "list"], shows: true },
  { argv: ["mission", "list", "--json"], shows: true },
  { argv: ["mission", "show", "MISSION"], shows: true },
  { argv: ["mission", "status"] },
  { argv: ["handoff", "MISSION"], shows: true },
  { argv: ["update", "MISSION", "--for", "team"], shows: true },
  { argv: ["update", "MISSION", "--for", "pr"], shows: true },
  { argv: ["audit", "--spend"] },
  { argv: ["audit", "--pr-receipt"] },
  { argv: ["sent", "--pending"], shows: true },
  { argv: ["sent", "--external"], shows: true },
  { argv: ["sent", "--pending", "--json"], shows: true },
  { argv: ["lane", "list"], shows: true },
  { argv: ["watch", "list"], shows: true },
  { argv: ["mode", "status", "--scope", "mission", "--target", "MISSION"], shows: true },
  { argv: ["boundary", "list"] },
  { argv: ["fleet", "status"] },
  { argv: ["focus"] },
  { argv: ["approve-action", "ACTION"] },
  { argv: ["top", "--once"], shows: true },
  { argv: ["top", "--json"], shows: true },
  { argv: ["top", "--offline", "--once"], shows: true },
  { argv: ["sync"] },
  { argv: ["sessions"], shows: true },
  { argv: ["status"] },
  { argv: ["mission", "show", NASTY] },
  { argv: ["watch", NASTY] },
  { argv: [NASTY] },
  { argv: ["deny-action", "ACTION"], shows: true },
];

test("no command prints a terminal code, a hidden character or a reordering character, whatever the ledger holds", posixOnly, async (t) => {
  // Socket paths have a length limit, so the homes are made under /tmp.
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const d = await startDaemon({ home: sup, workers: false, privateSocket: true, guardrails: true, wake: null, env: { HOME: base, PATH: process.env.PATH } });
  t.after(async () => {
    await d.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const { db } = d.ctx;
  const now = Date.now();
  const at = now - 5 * MIN;
  const repo = `/synthetic/relay-refactor ${NASTY}`;
  const ws = "relay-refactor@main";
  const m = seedMission(db, { title: NASTY, repo_root: repo, git_branch: NASTY, created_at: at, updated_at: at });
  const mission_id = String(m.mission_id);
  seedSession(db, { session_id: "ses_nasty_1", mission_id, repo_root: repo, git_branch: NASTY, workstream_id: ws, cwd: repo, started_at: at, last_active_at: now - MIN, session_goal: NASTY, latest_user_prompt: `now ${NASTY}`, latest_user_prompt_at: now - 2 * MIN });
  seedEvent(db, { ts: at, session_id: "ses_nasty_1", repo_root: repo, kind: "file_edit", target: `src/${NASTY}.ts`, is_test: 0, is_verify: 0, cmd_prefix: null, exit_code: null });
  seedEvent(db, { ts: at + 1000, session_id: "ses_nasty_1", repo_root: repo, status: "error", exit_code: 1, target: `npm test -- ${NASTY}`, cmd_prefix: `npm test ${NASTY}`, error_summary: NASTY });
  seedSpan(db, { session_id: "ses_nasty_1", repo_root: repo, ended_at: now - 2 * MIN, summary: NASTY, status: "failing", outcome_tail: NASTY, commands_run: 1, commands_failed: 1 });
  seedEscalation(db, { session_id: "ses_nasty_1", workstream_id: ws, question_text: NASTY, options_json: JSON.stringify([NASTY]), created_at: now - MIN });
  const held = seedPendingSend(db, { ts: now - MIN, mission_id, session_id: "ses_nasty_1", recipient_or_target: NASTY, subject_or_summary: NASTY, preview: NASTY });
  seedReceipt(db, { ts: now - MIN, mission_id, session_id: "ses_nasty_1", recipient_or_target: NASTY, subject_or_summary: NASTY });
  seedNotification(db, { created_at: now - MIN, mission_id, title: NASTY, body: NASTY });
  db.prepare("INSERT INTO projects (project_id, label, description, created_at, updated_at) VALUES ('relay', ?, ?, ?, ?)").run(NASTY, NASTY, at, at);
  db.prepare("INSERT INTO workstream_projects (workstream_id, project_id, source, decided_at) VALUES (?, 'relay', 'human', ?)").run(ws, at);
  db.prepare("INSERT INTO guardrails (guardrail_id, scope, target_id, enforcement, rule_type, label, created_at) VALUES ('gr_nasty', 'workstream', ?, 'observe', 'intent_note', ?, ?)").run(ws, NASTY, at);
  db.prepare(`INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, created_at, updated_at)
              VALUES ('ln_nasty', ?, ?, ?, ?, 'main', 4700, 4709, ?, ?)`).run(mission_id, repo, `/synthetic/lane ${NASTY}`, NASTY, at, at);
  db.prepare(`INSERT INTO watches (watch_id, mission_id, kind, label, target_json, created_by, created_at, expires_at, last_state_summary)
              VALUES ('wt_00000000000000aa', ?, 'github_pr', ?, '{"pr":12}', 'agent_cli', ?, ?, ?)`).run(mission_id, NASTY, at, now + 60 * MIN, NASTY);
  db.prepare(`INSERT INTO scope_modes (mode_id, scope, target_id, mode, set_by, reason, created_at, expires_at)
              VALUES ('sm_00000000000000aa', 'mission', ?, 'draft_only', 'agent_cli', ?, ?, ?)`).run(mission_id, NASTY, at, now + 60 * MIN);
  db.prepare("INSERT INTO permanent_boundaries (boundary_id, kind, config_json, created_at) VALUES ('pb_00000000000000aa', 'deny_outbound_terms', ?, ?)").run(JSON.stringify({ terms: [NASTY] }), at);

  // The workspace side reads sessions from the coding app's own log: a folder name is text a repository chose.
  const id = "11111111-2222-4333-8444-555555555555";
  const line = { sessionId: id, timestamp: new Date(at).toISOString(), cwd: `${base}/pwned${ESC}[31m\x9bred`, gitBranch: NASTY };
  const logs = path.join(base, ".claude", "projects", "-synthetic-relay");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, `${id}.jsonl`), [
    { ...line, type: "user", promptId: "p1", uuid: "u1", message: { role: "user", content: NASTY } },
    { ...line, type: "assistant", requestId: "r1", uuid: "a1", message: { id: "m1", role: "assistant", model: "synthetic-model", stop_reason: "end_turn", content: [{ type: "text", text: NASTY }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");

  const list = COMMANDS.map((c) => c.argv.map((w) => (w === "MISSION" ? mission_id : w === "ACTION" ? String(held.action_id) : w)));
  const mark = "@@ command ";
  const driver = `
    const { runCli } = await import(${JSON.stringify(pathToFileURL(CLI).href)});
    for (const [i, argv] of JSON.parse(process.argv[1]).entries()) {
      process.stdout.write("\\n${mark}" + i + "\\n");
      process.stderr.write("\\n${mark}" + i + "\\n");
      await runCli(argv);
    }
    process.exitCode = 0;`;
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: base, ALIGN_HOME: path.join(base, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1", ALIGN_NO_BROWSER: "1", ALIGN_NO_AUTOSTART: "1", ALIGN_SERVER: "http://127.0.0.1:9" });
  const child = spawn(process.execPath, ["--input-type=module", "-e", driver, JSON.stringify(list)], { env, cwd: base, stdio: ["ignore", "pipe", "pipe"] });
  const text = { out: "", err: "" };
  child.stdout.setEncoding("utf8").on("data", (c: string) => (text.out += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (text.err += c));
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 0, text.err.slice(-2000));
  const parts = (s: string) => new Map(s.split(`\n${mark}`).slice(1).map((p) => [Number(p.slice(0, p.indexOf("\n"))), p.slice(p.indexOf("\n") + 1)]));
  const out = parts(text.out);
  const err = parts(text.err);
  for (const [i, c] of COMMANDS.entries()) {
    const name = `align ${terminalText(c.argv.join(" ")).split("\n")[0].slice(0, 60)}`;
    const printed = `${out.get(i) ?? ""}${err.get(i) ?? ""}`;
    assert.ok(printed.trim(), `${name} printed something`);
    if (c.argv.includes("--json")) assert.doesNotThrow(() => JSON.parse(out.get(i)!), `${name} is JSON a program can read`);
    if (c.shows) assert.match(printed, /pwned/, `${name} shows the text, so this test covers it:\n${printed}`);
    const bad = UNSAFE.exec(printed);
    assert.equal(bad, null, `${name} printed ${JSON.stringify(bad?.[0])} near ${JSON.stringify(printed.slice(Math.max(0, (bad?.index ?? 0) - 60), (bad?.index ?? 0) + 40))}`);
  }
  assertNoShimRun();
});

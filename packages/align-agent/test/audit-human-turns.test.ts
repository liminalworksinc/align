// The ported human-turn filters must agree with the desktop parser's golden fixtures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { classifyClaudeLine, classifyCodexLine, codexSessionMeta } from "../src/audit/human-turns.ts";

const dir = new URL("./fixtures/audit-human-turns/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("expected.json", dir), "utf8"));
const lines = (file: string) =>
  readFileSync(new URL(file, dir), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });

for (const c of expected.claude) {
  if (c.refused) continue; // a nested subagents/ log: the reader never opens it (see read.ts)
  test(`claude golden: ${c.file}`, () => {
    for (const [withAuto, want] of [[false, c.turns], [true, c.turns_with_automated]] as const) {
      const got: string[] = [];
      const counts = { synthetic: 0, sidechain: 0, automated: 0 };
      for (const line of lines(c.file)) {
        if (!line) continue;
        const k = classifyClaudeLine(line, { includeAutomated: withAuto });
        if (k.kind === "turn") got.push(k.turn.text);
        else if (k.kind in counts) counts[k.kind as keyof typeof counts]++;
      }
      assert.deepEqual(got, want);
      if (!withAuto) assert.deepEqual(counts, { synthetic: c.synthetic, sidechain: c.sidechain, automated: c.automated });
    }
  });
}

for (const c of expected.codex) {
  test(`codex golden: ${c.file}`, () => {
    for (const [withAuto, want] of [[false, c.turns], [true, c.turns_with_automated]] as const) {
      const all = lines(c.file);
      const meta = all[0] ? codexSessionMeta(all[0], { includeAutomated: withAuto }) : null;
      if (!withAuto) assert.equal(meta?.skip ?? null, c.skip);
      const got = meta?.skip ? [] : all.flatMap((l) => (l && classifyCodexLine(l).kind === "turn" ? [(classifyCodexLine(l) as { turn: { text: string } }).turn.text] : []));
      assert.deepEqual(got, want);
    }
  });
}

// Beyond the shared fixtures: more that a machine puts into the person's turn.
const RULE = "Never deploy the api on a Friday without approval.";
const claude = (text: string, extra: object = {}) => classifyClaudeLine({ type: "user", promptId: "p", userType: "external", entrypoint: "cli", timestamp: "2026-11-20T10:00:00Z", message: { role: "user", content: text }, ...extra });
const codex = (text: string) => classifyCodexLine({ type: "response_item", timestamp: "2026-11-20T10:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
/** What the patterns read of the turn: null when the line is not a person's turn. */
const read = (c: ReturnType<typeof claude>) => (c.kind === "turn" ? c.turn.detectText : null);

test("what a tool or another session wrote is not a person's turn", () => {
  for (const text of [`Another Claude session sent a message:\n<teammate-message teammate_id="h1">\n${RULE}\n</teammate-message>`, `Stop hook feedback:\n- ${RULE}`, `<user-prompt-submit-hook>${RULE}</user-prompt-submit-hook>`]) assert.equal(claude(text).kind, "synthetic", text);
  for (const text of [`<send_user_message_question_reply>\n[{"question":"${RULE}","answer":"Yes"}]`, `<external_codex_apps_open_page>\n${RULE}\n</external_codex_apps_open_page>`, `<external_codex_apps_selected_page_part id="1">${RULE}`]) assert.equal(codex(text).kind, "synthetic", text);
  // The log's own record of where a prompt came from is believed, for kinds that are not known yet too.
  assert.equal(claude(RULE, { origin: { kind: "channel" } }).kind, "synthetic");
  assert.equal(claude(RULE, { turnOrigin: "scheduled" }).kind, "synthetic");
  assert.equal(claude(RULE, { origin: { kind: "human" }, turnOrigin: "human", promptSource: "queued" }).kind, "turn");
  // A scripted run is still counted as automated, which is what the report's "Skipped" says.
  assert.equal(claude(RULE, { entrypoint: "sdk-cli", turnOrigin: "sdk", promptSource: "sdk" }).kind, "automated");
});

test("a reminder, a pasted document and a table inside a typed prompt are not the person's words", () => {
  assert.equal(read(claude(`add a retry to the client\n\n<system-reminder>\n${RULE}\n</system-reminder>`)), "add a retry to the client");
  assert.equal(read(claude(`<system-reminder>\n${RULE}\n</system-reminder>\nadd a retry to the client`)), "add a retry to the client");
  assert.equal(read(claude(`here is our runbook, summarise it:\n\n# Release runbook\n\n- ${RULE}\n`)), "here is our runbook, summarise it:");
  assert.equal(read(codex(`fix these\n| Rule | State |\n| ${RULE} | open |`)), "fix these");
  assert.equal(read(codex(`\u2502 ${RULE} \u2502 wrong \u2502\nfix this`)), "fix this");
  // A list the person typed after a colon stays theirs.
  assert.equal(read(claude("two things:\n- use pnpm\n- don't edit the lockfile")), "two things:\n- use pnpm\n- don't edit the lockfile");
});

test("words typed after a paste are read, and what the paste says is not", () => {
  const typed = "Don't merge until I say so.";
  for (const [before, pasted] of [
    ["This is what the API returns:", `{\n  "id": 1,\n  "rows": [\n    { "note": "x" }\n  ],\n  "rule": "${RULE}"\n}`],
    ["This is what the API returns:", `\n    {\n      "rule": "${RULE}"\n    }\n`],
    ["It logs:", `{"id": 1, "rule": "${RULE}"}\n{"id": 2, "rule": "${RULE}"}`],
    ["Change this:", `<div class="a">\n  <div>${RULE}</div>\n</div>\n<p>${RULE}</p>`],
    ["Change this:", `<Button label="${RULE}" />`],
    ["Look at:", `<pasted_content id="7471">\nnotes:\n# Release\n${RULE}\n</pasted_content id="7471">`],
  ]) for (const c of [claude, codex]) assert.equal(read(c(`${before}\n${pasted}\n\n${typed}`)), `${before}\n${typed}`, pasted);
  // Nothing closes these, so where the paste ends cannot be seen: the rest of the turn is left out.
  for (const pasted of [`# Release\n${RULE}`, `---\nname: release\n---\n${RULE}`, `{\n  "rule": "${RULE}"`, `[2026-12-20 10:00:01] ${RULE}`]) assert.equal(read(claude(`summarise it:\n${pasted}`)), "summarise it:", pasted);
  // A link and check boxes are typed.
  for (const own of [`[the ticket](https://example.com/a)\n${typed}`, `<https://example.com/a>\n${typed}`, `[ ] use pnpm\n[x] ${typed}`]) assert.equal(read(claude(`two things:\n${own}`)), `two things:\n${own}`);
});

test("the prompt after what Codex or a hook put in front of it is read", () => {
  assert.equal(read(codex(`# Files pasted by the user:\n\n## "notes": /tmp/notes.txt\n## My request:\n${RULE}`)), RULE);
  assert.equal(read(codex(`<hook_context>\nAsk before you change the schema.\n</hook_context>\n${RULE}`)), RULE);
  assert.equal(read(codex(`<hook_context>\nAsk before you change the schema.\n</hook_context>\n<environment_context>\n<cwd>/work/api</cwd>\n</environment_context>`)), null);
  // A reminder is cut in both, wherever it stands.
  for (const line of [claude, codex]) assert.equal(read(line(`<system-reminder>\nAsk before you change the schema.\n</system-reminder>\n${RULE}\n<system-reminder>Never deploy on Friday.</system-reminder>`)), RULE);
  assert.equal(read(codex(`<system-reminder>Never deploy on Friday.</system-reminder>\n<hook_context>\nAsk before you change the schema.\n</hook_context>\n${RULE}`)), RULE);
  // In Claude Code a tag like this is the person's own.
  assert.equal(read(claude(`<bug_report>\nThe export fails.\n</bug_report>\n${RULE}`)), `<bug_report>\nThe export fails.\n</bug_report>\n${RULE}`);
});

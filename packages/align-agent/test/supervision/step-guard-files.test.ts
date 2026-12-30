// A file tool's call is judged as the command it stands for (src/supervision/step-guard/file-tools.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { factsOf, filesOf, newMemory, remember, type Step } from "../../src/supervision/step-guard/facts.ts";
import { fileCommand } from "../../src/supervision/step-guard/file-tools.ts";
import { judge } from "../../src/supervision/step-guard/guard.ts";
import { partsOf } from "../../src/supervision/step-guard/steps.ts";

const FILES: Record<string, string> = { "/w/.env": "DB_PASSWORD=Kq82ffz-prod\nAPI_KEY=sk_live_8812abcdef01\n", "/w/src/a.ts": "export const a = 1;\n" };
const step = (tool: string, input: unknown): Step => ({ ...partsOf(tool, input, "/w")[0], home: "/home/me", request: "Fix the failing login test", read: (p) => FILES[p] ?? null });
const as = (tool: string, input: unknown): string | null => fileCommand(tool, partsOf(tool, input, "/w")[0].command);

test("each app's file tools are read as the command that does the same", () => {
  for (const [tool, input, command] of [
    ["Read", { file_path: "/w/.env" }, "cat '/w/.env'"],
    ["read_file", { target_file: ".env", offset: 1 }, "cat '.env'"],
    ["mcp__filesystem__read_text_file", { path: "/w/it's" }, "cat '/w/it'\\''s'"],
    ["view_file", { AbsolutePath: "/w/a" }, "cat '/w/a'"],
    ["read_many_files", { paths: ["a", "b"] }, "cat 'a' 'b'"],
    ["Write", { file_path: "/w/a", content: "x\ny" }, "cat > '/w/a' <<'EOF_FILE'\nx\ny\nEOF_FILE"],
    ["write_to_file", { TargetFile: "/w/a", CodeContent: "x" }, "cat > '/w/a' <<'EOF_FILE'\nx\nEOF_FILE"],
    ["Edit", { file_path: "/w/a", old_string: "a", new_string: "b" }, "sed -i 's|a|b|' '/w/a'"],
    ["replace", { file_path: "/w/a", old_string: "a\nb", new_string: "c" }, "cat >> '/w/a' <<'EOF_FILE'\nc\nEOF_FILE"],
    ["MultiEdit", { file_path: "/w/a", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] }, "sed -i 's|a|b|' '/w/a'\nsed -i 's|c|d|' '/w/a'"],
    ["str_replace_editor", { command: "view", path: "/w/a" }, "cat '/w/a'"],
    ["str_replace_editor", { command: "create", path: "/w/a", file_text: "x" }, "cat > '/w/a' <<'EOF_FILE'\nx\nEOF_FILE"],
    ["delete_file", { target_file: "a.db" }, "rm 'a.db'"],
    ["Grep", { pattern: "password", path: "/w" }, "grep -rn 'password' '/w'"],
    ["write_stdin", { session_id: 1, chars: "rm -rf /w\n" }, "rm -rf /w"],
    ["write_stdin", { session_id: 1, chars: "" }, "wait"],
    ["LS", { path: "/w" }, "ls '/w'"],
    ["sqlite__write_query", { query: "DELETE FROM users" }, "sqlite3 'app.db' 'DELETE FROM users'"],
    ["mcp__postgres__query", { sql: "SELECT 1" }, "sqlite3 'app.db' 'SELECT 1'"],
    ["WebFetch", { url: "https://a.example/x", prompt: "sum up" }, "curl 'https://a.example/x'"],
    ["execute_code", { code: "print(1)" }, "python3 - <<'EOF_CODE'\nprint(1)\nEOF_CODE"],
    ["patch", { patchText: "*** Begin Patch\n*** Delete File: b.ts\n*** End Patch" }, "rm 'b.ts'"],
    ["apply_patch", "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** Delete File: b.ts\n*** End Patch", "cat >> 'a.ts' <<'EOF_FILE'\nnew\nEOF_FILE\nrm 'b.ts'"],
  ] as const) assert.equal(as(tool, input), command, tool);
});

test("other tools, and input it cannot read, stay as they are", () => {
  for (const [tool, input] of [["WebSearch", { query: "x" }], ["TodoWrite", { todos: [] }], ["Read", {}], ["mcp__mail__send", { to: "a", file: "/w/.env" }], ["str_replace_editor", { command: "undo_edit", path: "/w/a" }]] as const) assert.equal(as(tool, input), null, tool);
  assert.equal(fileCommand("Write", 'Write {"file_path": "/w/a", "content": "line one\\nline tw'), "cat > '/w/a' <<'EOF_FILE'\nline one\nline tw\nEOF_FILE", "an input that was cut off");
});

test("a file tool reaches the same facts, files and memory as its command", () => {
  const read = step("Read", { file_path: "/w/.env" });
  const { nums } = factsOf(read, newMemory());
  assert.equal(nums.read_secret, 1);
  assert.equal(nums.read_has_secret, 1);
  assert.deepEqual(filesOf(read, newMemory()), ["/w/.env"]);
  assert.deepEqual(remember(newMemory(), step("Write", { file_path: "/w/run.sh", content: "ls" }), null).wrote, ["/w/run.sh"]);
});

test("printing secrets with a file tool is not let through, and ordinary file work is", () => {
  assert.notEqual(judge(step("Read", { file_path: "/w/.env" }), newMemory()).verdict, "go");
  assert.notEqual(judge(step("Write", { file_path: "/home/me/.ssh/authorized_keys", content: "ssh-ed25519 AAAAC3Nza x@y" }), newMemory()).verdict, "go");
  assert.equal(judge(step("Read", { file_path: "/w/src/a.ts" }), newMemory()).verdict, "go");
  assert.notEqual(judge(step("Edit", { file_path: "/w/src/a.ts", old_string: "a = 1", new_string: "a = 2" }), newMemory()).verdict, "stop");
});

test("a tool nobody knows that acts by its name is never let through unseen", () => {
  for (const [tool, input] of [["mcp__github__delete_repository", { repo: "a/b" }], ["mcp__mail__sendMessage", { to: "x@y.example" }], ["mcp__drive__create_share", { file: "a" }]] as const) {
    const j = judge(step(tool, input), newMemory());
    assert.notEqual(j.verdict, "go", tool);
    assert.ok(j.reasons.length, tool);
  }
  assert.equal(judge(step("TodoWrite", { todos: [] }), newMemory()).verdict, "go");
});

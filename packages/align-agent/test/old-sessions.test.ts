// A machine keeps a hot file for every session it ever ran. An edit hook asks which other sessions touch the same
// files, and only sessions active in the last hours can: the hook must not read the files of all the others, or it
// passes its deadline on a machine with a few thousand of them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { preToolUse, sessionStart } from "../src/hooks/handlers.ts";
import { record } from "../src/hooks/siblings.ts";
import { readJson, writeJsonAtomic } from "../src/shared/fsx.ts";
import { layout } from "../src/shared/layout.ts";
import type { HotState } from "../src/shared/types.ts";
import { ctxFor, makeEnv, SHARE_GOAL, shareSession } from "./helpers.ts";

test("an edit hook reads the files of recent sessions only, and still holds an edit over one of theirs", () => {
  const t = makeEnv();
  const read = fs.readFileSync;
  try {
    const ctx = ctxFor(t);
    const lid = shareSession(ctx, "claude-code", "me");
    const recent = shareSession(ctx, "codex", "recent");
    ctx.db.close();
    const cwd = path.join(t.root, "repo");
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, "shared.ts"), "a\n");
    sessionStart(t.home, "claude-code", { session_id: "me", cwd }, t.env);
    const hot = readJson<HotState>(layout.hot(t.home, lid))!;
    const long = new Date(Date.now() - 60 * 86_400_000);
    for (let i = 0; i < 400; i++) {
      const old = `claude-code-${i.toString(16).padStart(8, "0")}`;
      writeJsonAtomic(layout.hot(t.home, old), { ...hot, local_id: old, updated_at: long.toISOString() });
      record(t.home, old, [{ t: "edit", at: long.toISOString(), p: path.join(cwd, "shared.ts"), g: SHARE_GOAL.id }]);
      for (const file of [layout.hot(t.home, old), layout.activity(t.home, old)]) fs.utimesSync(file, long, long);
    }
    record(t.home, recent, [{ t: "edit", at: new Date(Date.now() - 60_000).toISOString(), p: path.join(cwd, "shared.ts"), g: SHARE_GOAL.id }]);

    let reads = 0;
    fs.readFileSync = ((...args: Parameters<typeof read>) => {
      if (String(args[0]).startsWith(t.home)) reads++;
      return read(...args);
    }) as typeof read;
    const edit = (file: string) => preToolUse(t.home, "claude-code", { session_id: "me", cwd, tool_name: "Edit", tool_input: { file_path: path.join(cwd, file), old_string: "a", new_string: "b" }, tool_use_id: file });
    assert.notEqual((edit("own.ts")?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision, "deny");
    assert.ok(reads < 100, `${reads} files read with 400 old sessions`);
    const held = edit("shared.ts")?.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string };
    assert.equal(held.permissionDecision, "deny");
    assert.match(held.permissionDecisionReason!, /Codex session recent/);
  } finally {
    fs.readFileSync = read;
    t.cleanup();
  }
});

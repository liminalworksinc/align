// Live synthetic allow + fail-closed deny probes against the real compiled dist/hook.js,
// malformed stdin fallback deny tests, and multi-harness transcript metering verification.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { ADAPTERS, resolveHarnessPaths } from "../../src/adapters/registry.ts";
import { writeJsonAtomic } from "../../src/shared/fsx.ts";
import { layout, localId } from "../../src/shared/layout.ts";
import { discover, tailAll } from "../../src/tailer.ts";
import { ctxFor, makeEnv, PKG, runCli, type TestEnv } from "../helpers.ts";

const envs: TestEnv[] = [];
after(() => envs.forEach((e) => e.cleanup()));

const DIST_HOOK = path.join(PKG, "dist", "hook.js");

function invokeHookRaw(
  t: TestEnv,
  harness: string,
  event: string,
  stdin: string,
): { stdout: string; stderr: string; code: number } {
  const r = spawnSync(process.execPath, [DIST_HOOK, harness, event], {
    input: stdin,
    encoding: "utf8",
    timeout: 5_000,
    env: { ...t.env, ALIGN_NO_SYNC: "1" },
  });
  return { stdout: r.stdout || "", stderr: r.stderr || "", code: r.status ?? -1 };
}

describe("Live synthetic allow + fail-closed deny probes across all 5 harnesses", () => {
  test("every adapter doctor synthetic probe passes end-to-end", async () => {
    const t = makeEnv();
    envs.push(t);
    // Install all 5 harnesses in the sandbox home
    const ins = await runCli(t, ["install", "--claude", "--codex", "--antigravity", "--cursor", "--gemini"]);
    assert.equal(ins.code, 0, ins.stderr);

    const userHome = t.env.HOME!;
    const hPaths = resolveHarnessPaths(
      {
        home: userHome,
        alignHome: t.home,
        claudeDir: t.claudeDir,
        claudeJson: path.join(userHome, ".claude.json"),
        codexHome: t.codexHome,
        launchAgents: path.join(userHome, "Library", "LaunchAgents"),
      },
      t.env,
    );
    const hookJs = path.join(t.home, "bin", "current", "hook.js");

    for (const id of ["claude-code", "codex", "antigravity", "cursor", "gemini-cli"] as const) {
      const checks = await ADAPTERS[id].doctor({
        paths: hPaths,
        env: t.env,
        alignHome: t.home,
        nodePath: process.execPath,
        hookJs,
        runSyntheticProbes: true,
      });
      const probe = checks.find((c) => c.name === `${id} probe`);
      assert.ok(probe, `doctor must run synthetic probe for ${id}`);
      assert.notEqual(probe.level, "fail", `${id} synthetic probe failed: ${probe.detail}`);
      const hooksCheck = checks.find((c) => c.name === `${id} hooks`);
      assert.equal(hooksCheck?.level, "ok", `${id} hooks check expected ok, got ${JSON.stringify(hooksCheck)}`);
    }
  });

  test("malformed JSON stdin on latched pre-tool fails closed with exact harness fallback wire contract", () => {
    const t = makeEnv();
    envs.push(t);
    // Drop a latch in ALIGN_HOME so anyLatch(home) is true when session_id cannot be parsed.
    writeJsonAtomic(layout.latch(t.home, localId("cursor", "latched-any")), {
      v: 1,
      stopped: true,
      directive_id: "dir_1",
      seq: 1,
      at: new Date().toISOString(),
    });

    const claude = invokeHookRaw(t, "claude", "PreToolUse", "{not-json");
    assert.equal(claude.code, 0);
    assert.equal(JSON.parse(claude.stdout).hookSpecificOutput.permissionDecision, "deny");

    const codex = invokeHookRaw(t, "codex", "PreToolUse", "{not-json");
    assert.equal(codex.code, 0);
    assert.equal(JSON.parse(codex.stdout).hookSpecificOutput.permissionDecision, "deny");

    const agy = invokeHookRaw(t, "antigravity", "PreToolUse", "{not-json");
    assert.equal(agy.code, 0);
    assert.equal(JSON.parse(agy.stdout).decision, "deny");

    const cursor = invokeHookRaw(t, "cursor", "beforeShellExecution", "{not-json");
    assert.equal(cursor.code, 2, "Cursor fallback deny must exit 2");
    assert.equal(JSON.parse(cursor.stdout).permission, "deny");

    const gemini = invokeHookRaw(t, "gemini-cli", "BeforeTool", "{not-json");
    assert.equal(gemini.code, 2, "Gemini CLI fallback deny must exit 2");
    assert.equal(JSON.parse(gemini.stdout).decision, "deny");
  });

  test("in-chat `::align status` command blocks prompt cleanly across Antigravity, Cursor, and Gemini CLI", () => {
    const t = makeEnv();
    envs.push(t);

    const agy = invokeHookRaw(
      t,
      "antigravity",
      "PreInvocation",
      JSON.stringify({ conversationId: "agy-cmd", lastUserInput: "::align status", workspacePaths: [t.root] }),
    );
    assert.equal(agy.code, 0);
    assert.equal(JSON.parse(agy.stdout).terminationBehavior, "terminate");
    assert.match(JSON.parse(agy.stdout).injectSteps[0].errorMessage.userMessage, /Align status/i);

    const cursor = invokeHookRaw(
      t,
      "cursor",
      "beforeSubmitPrompt",
      JSON.stringify({ conversation_id: "cur-cmd", prompt: "::align status", cwd: t.root }),
    );
    assert.equal(cursor.code, 0);
    assert.equal(JSON.parse(cursor.stdout).continue, false);
    assert.match(JSON.parse(cursor.stdout).user_message, /Align status/i);

    const gemini = invokeHookRaw(
      t,
      "gemini-cli",
      "BeforeAgent",
      JSON.stringify({ session_id: "gem-cmd", prompt: "::align status", cwd: t.root }),
    );
    assert.equal(gemini.code, 0);
    assert.equal(JSON.parse(gemini.stdout).decision, "deny");
    assert.match(JSON.parse(gemini.stdout).reason, /Align status/i);
  });
});

describe("Multi-harness transcript discovery and metering honesty", () => {
  test("meters Antigravity JSONL and Gemini CLI JSONL + JSON snapshot while never fabricating Cursor usage", () => {
    const t = makeEnv();
    envs.push(t);
    const ctx = ctxFor(t);
    const userHome = t.env.HOME!;

    // 1. Antigravity transcript under ~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl
    const agyFile = path.join(userHome, ".gemini", "antigravity", "brain", "conv-meter-1", ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    fs.writeFileSync(
      agyFile,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          conversation_id: "conv-meter-1",
          step_index: 1,
          model: "claude-sonnet-4-6",
          input_tokens: 1200,
          output_tokens: 300,
          cache_read_tokens: 400,
          created_at: new Date().toISOString(),
        }),
      ].join("\n") + "\n",
    );

    // 2. Gemini CLI JSONL chat + legacy whole-session JSON snapshot under ~/.gemini/tmp/<hash>/chats/
    const chatsDir = path.join(userHome, ".gemini", "tmp", "projhash1", "chats");
    fs.mkdirSync(chatsDir, { recursive: true });
    const gemJsonl = path.join(chatsDir, "session-jsonl.jsonl");
    fs.writeFileSync(
      gemJsonl,
      JSON.stringify({
        sessionId: "gem-sess-1",
        id: "m1",
        model: "gemini-2.5-pro",
        timestamp: new Date().toISOString(),
        tokens: { input: 2000, output: 250, cached: 500, thoughts: 150 },
      }) + "\n",
    );
    const gemSnap = path.join(chatsDir, "session-snap.json");
    fs.writeFileSync(
      gemSnap,
      JSON.stringify({
        sessionId: "gem-sess-2",
        messages: [
          {
            id: "s1",
            model: "gemini-2.5-flash",
            timestamp: new Date().toISOString(),
            tokens: { input: 1000, output: 100, cached: 200, thoughts: 50 },
          },
        ],
      }),
    );

    // 3. Cursor transcript under ~/.cursor/projects/<hash>/agent-transcripts/<id>/<id>.jsonl
    const cursorFile = path.join(userHome, ".cursor", "projects", "p1", "agent-transcripts", "c1", "c1.jsonl");
    fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
    fs.writeFileSync(cursorFile, JSON.stringify({ role: "assistant", text: "done" }) + "\n");

    // Cursor discoverTranscripts finds the file for session discovery, but tailAll never fabricates requests for Cursor.
    const hPaths = resolveHarnessPaths(ctx.paths, ctx.env);
    assert.equal(ADAPTERS.cursor.discoverTranscripts(hPaths, 0).length, 1);
    const discovered = discover(ctx);
    assert.ok(discovered.some((d) => d.harness === "antigravity" && d.file === agyFile));
    assert.ok(discovered.some((d) => d.harness === "gemini-cli" && d.file === gemJsonl));
    assert.ok(discovered.some((d) => d.harness === "gemini-cli" && d.file === gemSnap));
    assert.equal(discovered.some((d) => d.harness === "cursor"), false, "unmetered Cursor must not enter token meter tailer");

    tailAll(ctx);

    const rows = (ctx.db.prepare("SELECT harness, model, input, output, cache_read FROM requests ORDER BY harness, model").all() as Array<{
      harness: string;
      model: string;
      input: number;
      output: number;
      cache_read: number;
    }>).map((r) => ({ ...r }));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.find((r) => r.harness === "antigravity"), {
      harness: "antigravity",
      model: "claude-sonnet-4-6",
      input: 1200,
      output: 300,
      cache_read: 400,
    });
    assert.deepEqual(rows.find((r) => r.model === "gemini-2.5-pro"), {
      harness: "gemini-cli",
      model: "gemini-2.5-pro",
      input: 1500, // 2000 input - 500 cached = 1500 fresh input
      output: 400, // 250 output + 150 thoughts folded
      cache_read: 500,
    });
    assert.deepEqual(rows.find((r) => r.model === "gemini-2.5-flash"), {
      harness: "gemini-cli",
      model: "gemini-2.5-flash",
      input: 800,
      output: 150,
      cache_read: 200,
    });
    assert.equal(rows.some((r) => r.harness === "cursor"), false, "zero fabricated Cursor rows");
  });

  test("Gemini CLI: a subagent's requests count to the session its log's folder names", () => {
    const t = makeEnv();
    envs.push(t);
    const ctx = ctxFor(t);
    const chats = path.join(t.env.HOME!, ".gemini", "tmp", "projhash1", "chats");
    fs.mkdirSync(path.join(chats, "gem-main"), { recursive: true });
    for (const [file, sessionId, kind] of [["session-2026-12-22T10-00-gem-main.jsonl", "gem-main", "main"], ["gem-main/gem-sub.jsonl", "gem-sub", "subagent"]]) {
      fs.writeFileSync(path.join(chats, file), [
        { sessionId, projectHash: "projhash1", startTime: new Date().toISOString(), kind },
        { id: `m-${kind}`, type: "gemini", timestamp: new Date().toISOString(), model: "gemini-3.8-flash", tokens: { input: 1000, output: 100, cached: 0 } },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    }
    tailAll(ctx);
    const rows = ctx.db.prepare("SELECT s.native_id AS session, r.query_source AS source FROM requests r JOIN sessions s ON s.local_id = r.local_id ORDER BY source").all().map((x) => ({ ...x }));
    assert.deepEqual(rows, [{ session: "gem-main", source: "main" }, { session: "gem-main", source: "subagent" }]);
    assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 1);
  });
});

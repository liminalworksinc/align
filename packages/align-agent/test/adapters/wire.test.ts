// Comprehensive unit tests for hot HarnessAdapter wire translation across all 6 harnesses.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { HOT_ADAPTERS, normalizeHarnessId, resolveHotAdapter } from "../../src/adapters/hot.ts";
import { localGate } from "../../src/supervision/v3/gate-local.ts";

describe("HarnessAdapter alias normalization and capability honesty", () => {
  test("normalizes canonical slugs and legacy aliases", () => {
    const cases: [string, string | null][] = [
      ["claude", "claude-code"],
      ["claude-code", "claude-code"],
      ["CLAUDE", "claude-code"],
      ["codex", "codex"],
      ["agy", "antigravity"],
      ["antigravity", "antigravity"],
      ["antigravity-client", "antigravity"],
      ["cursor", "cursor"],
      ["gemini", "gemini-cli"],
      ["gemini-cli", "gemini-cli"],
      ["opencode", "opencode"],
      ["unknown-harness", null],
      ["", null],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeHarnessId(input), expected, `normalizeHarnessId(${JSON.stringify(input)})`);
      assert.equal(resolveHotAdapter(input)?.id ?? null, expected);
    }
  });

  test("declares honest enforcement and metering capabilities per harness", () => {
    assert.equal(HOT_ADAPTERS["claude-code"].capabilities.enforcementTier, "hard_fail_closed");
    assert.equal(HOT_ADAPTERS["claude-code"].capabilities.localMetering, "exact_tokens");
    assert.equal(HOT_ADAPTERS["claude-code"].capabilities.userVisibleToolNotice, true);
    assert.deepEqual(HOT_ADAPTERS["claude-code"].capabilities.bypassesPreTool, []);

    assert.equal(HOT_ADAPTERS.codex.capabilities.enforcementTier, "hard_fail_closed");
    assert.equal(HOT_ADAPTERS.codex.capabilities.localMetering, "exact_tokens");
    assert.equal(HOT_ADAPTERS.codex.capabilities.userVisibleToolNotice, false);
    assert.deepEqual(HOT_ADAPTERS.codex.capabilities.bypassesPreTool, ["web_search"]);

    assert.equal(HOT_ADAPTERS.antigravity.capabilities.enforcementTier, "hard_fail_closed");
    assert.equal(HOT_ADAPTERS.antigravity.capabilities.localMetering, "exact_tokens");
    assert.equal(HOT_ADAPTERS.antigravity.capabilities.midTurnContextInject, false);

    assert.equal(HOT_ADAPTERS.cursor.capabilities.enforcementTier, "hard_fail_closed");
    assert.equal(HOT_ADAPTERS.cursor.capabilities.nativeCrashFailClosed, true);
    assert.equal(HOT_ADAPTERS.cursor.capabilities.localMetering, "partial_unmetered");
    assert.equal(HOT_ADAPTERS.cursor.capabilities.midTurnContextInject, false);

    assert.equal(HOT_ADAPTERS["gemini-cli"].capabilities.enforcementTier, "hard_fail_closed");
    assert.equal(HOT_ADAPTERS["gemini-cli"].capabilities.nativeCrashFailClosed, false);
    assert.equal(HOT_ADAPTERS["gemini-cli"].capabilities.localMetering, "exact_tokens");

    assert.equal(HOT_ADAPTERS.opencode.capabilities.localMetering, "plugin_reported");
    assert.equal(HOT_ADAPTERS.opencode.capabilities.promptBlock, false);
  });
});

describe("Claude Code hot adapter wire format", () => {
  const a = HOT_ADAPTERS["claude-code"];

  test("parses PreToolUse, formats allow/deny/inject/userMessage, and fallback deny", () => {
    const ev = a.parseHookPayload(
      "PreToolUse",
      { session_id: "s-cc", prompt_id: "p-1", cwd: "/repo", tool_name: "Edit", tool_input: { file_path: "src/a.ts" }, tool_use_id: "tu_1" },
      "/fallback",
    )!;
    assert.equal(ev.kind, "pre_tool");
    assert.equal(ev.sessionId, "s-cc");
    assert.equal(ev.rootTurnId, "p-1");
    assert.equal(ev.tool?.name, "Edit");
    assert.equal(ev.tool?.callId, "tu_1");
    assert.deepEqual(a.parseEditPaths("Edit", { file_path: "src/a.ts" }, "/repo"), ["/repo/src/a.ts"]);

    const allowEmpty = a.formatHookResponse(ev, { action: "allow" });
    assert.equal(allowEmpty.stdout, "");
    assert.equal(allowEmpty.exitCode, 0);

    const deny = a.formatHookResponse(ev, { action: "deny", reason: "stopped by team" });
    assert.equal(deny.exitCode, 0);
    assert.deepEqual(JSON.parse(deny.stdout), {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "stopped by team" },
    });

    const inject = a.formatHookResponse(ev, { action: "allow", injectContext: "[Align] Goal v2", userMessage: "Budget 80%" });
    assert.deepEqual(JSON.parse(inject.stdout), {
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "[Align] Goal v2" },
      systemMessage: "Budget 80%",
    });

    const fb = a.formatFallbackDeny("PreToolUse", "timeout");
    assert.equal(fb.exitCode, 0);
    assert.equal(JSON.parse(fb.stdout).hookSpecificOutput.permissionDecision, "deny");
  });
});

describe("Codex hot adapter wire format", () => {
  const a = HOT_ADAPTERS.codex;

  test("parses apply_patch and never emits forbidden PreToolUse fields or PreToolUse systemMessage", () => {
    const ev = a.parseHookPayload(
      "PreToolUse",
      {
        session_id: "s-cx",
        turn_id: "t-1",
        cwd: "/repo",
        tool_name: "apply_patch",
        tool_input: { command: "*** Begin Patch\n*** Update File: lib/x.ts\n*** End Patch" },
      },
      "/fallback",
    )!;
    assert.equal(ev.rootTurnId, "t-1");
    assert.deepEqual(a.parseEditPaths("apply_patch", ev.tool?.input as Record<string, unknown>, "/repo"), ["/repo/lib/x.ts"]);

    const deny = a.formatHookResponse(ev, { action: "deny", reason: "held", userMessage: "should not appear on PreToolUse" });
    const parsedDeny = JSON.parse(deny.stdout);
    assert.equal(parsedDeny.hookSpecificOutput.permissionDecision, "deny");
    assert.equal("continue" in parsedDeny, false);
    assert.equal("stopReason" in parsedDeny, false);
    assert.equal("suppressOutput" in parsedDeny, false);
    assert.equal("systemMessage" in parsedDeny, false);

    const noticeOnTool = a.formatHookResponse(ev, { action: "allow", userMessage: "deferred" });
    assert.equal(noticeOnTool.stdout, "");

    const promptEv = a.parseHookPayload("UserPromptSubmit", { session_id: "s-cx", prompt: "::align status" }, "/repo")!;
    const blocked = a.formatHookResponse(promptEv, { action: "block_prompt", reason: "status ok" });
    assert.deepEqual(JSON.parse(blocked.stdout), { decision: "block", reason: "status ok" });
  });
});

describe("Antigravity hot adapter wire format", () => {
  const a = HOT_ADAPTERS.antigravity;

  test("unwraps nested toolCall, decodes double-encoded args, and always emits valid JSON", () => {
    const ev = a.parseHookPayload(
      "PreToolUse",
      {
        conversation_id: "conv-123",
        workspace_paths: ["/work/proj"],
        toolCall: {
          id: "call_7",
          name: "write_file",
          args: { Path: '"/work/proj/app.ts"', Content: '"hello"' },
        },
      },
      "/fallback",
    )!;
    assert.equal(ev.sessionId, "conv-123");
    assert.equal(ev.cwd, "/work/proj");
    assert.equal(ev.tool?.callId, "call_7");
    assert.equal(ev.tool?.name, "write_file");
    assert.deepEqual(ev.tool?.input, { Path: "/work/proj/app.ts", Content: "hello" });
    assert.deepEqual(a.parseEditPaths(ev.tool?.name, ev.tool?.input as Record<string, unknown>, ev.cwd), ["/work/proj/app.ts"]);

    const allow = a.formatHookResponse(ev, { action: "allow" });
    assert.equal(allow.stdout, "{}");
    assert.equal(allow.exitCode, 0);

    const deny = a.formatHookResponse(ev, { action: "deny", reason: "goal on hold" });
    assert.deepEqual(JSON.parse(deny.stdout), { decision: "deny", reason: "goal on hold" });

    const preInv = a.parseHookPayload("PreInvocation", { conversation_id: "conv-123", prompt: "ship it" }, "/work/proj")!;
    const inject = a.formatHookResponse(preInv, { action: "allow", injectContext: "[Align] Active goal" });
    assert.deepEqual(JSON.parse(inject.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: "[Align] Active goal" } }],
    });

    const start = a.parseHookPayload("SessionStart", { conversationId: "conv-123" }, "/work/proj")!;
    assert.deepEqual(JSON.parse(a.formatHookResponse(start, { action: "allow", injectContext: "[Align] Active goal" }).stdout), {
      injectSteps: [{ systemMessage: { systemMessage: "[Align] Active goal" } }],
    });

    const typed = a.parseHookPayload("PreInvocation", { conversationId: "conv-123", lastUserInput: "::align status", modelName: "gemini-3.6-flash-medium" }, "/work/proj")!;
    assert.equal(typed.prompt, "::align status");
    assert.equal(typed.model, "gemini-3.6-flash-medium");
    assert.deepEqual(JSON.parse(a.formatHookResponse(typed, { action: "block_prompt", reason: "status ok" }).stdout), {
      injectSteps: [{ errorMessage: { userMessage: "status ok" } }],
      terminationBehavior: "terminate",
    });

    const stopEv = a.parseHookPayload("Stop", { conversation_id: "conv-123" }, "/work/proj")!;
    const cont = a.formatHookResponse(stopEv, { action: "continue_stop", reason: "check tests" });
    assert.deepEqual(JSON.parse(cont.stdout), { decision: "continue", reason: "check tests" });

    const fb = a.formatFallbackDeny("PreToolUse", "deadline");
    assert.equal(fb.exitCode, 0);
    assert.deepEqual(JSON.parse(fb.stdout), { decision: "deny", reason: "deadline" });
  });
});

describe("Cursor hot adapter wire format", () => {
  const a = HOT_ADAPTERS.cursor;

  test("normalizes beforeShellExecution, formats permission/context/block, and uses exit 2 fallback", () => {
    const shellEv = a.parseHookPayload(
      "beforeShellExecution",
      { conversation_id: "cur-1", generation_id: "gen-9", command: "rm -rf build", cwd: "/repo" },
      "/fallback",
    )!;
    assert.equal(shellEv.kind, "pre_tool");
    assert.equal(shellEv.sessionId, "cur-1");
    assert.equal(shellEv.rootTurnId, "gen-9");
    assert.equal(shellEv.tool?.name, "Shell");
    assert.deepEqual(shellEv.tool?.input, { command: "rm -rf build", cwd: "/repo" });

    const allow = a.formatHookResponse(shellEv, { action: "allow" });
    assert.deepEqual(JSON.parse(allow.stdout), { permission: "allow" });
    assert.equal(allow.exitCode, 0);

    const deny = a.formatHookResponse(shellEv, { action: "deny", reason: "Blocked by Align stop latch" });
    assert.equal(deny.exitCode, 0);
    assert.deepEqual(JSON.parse(deny.stdout), {
      permission: "deny",
      user_message: "Blocked by Align stop latch",
      agent_message: "Blocked by Align stop latch",
    });

    const promptEv = a.parseHookPayload("beforeSubmitPrompt", { conversation_id: "cur-1", prompt: "hello" }, "/repo")!;
    const inject = a.formatHookResponse(promptEv, { action: "allow", injectContext: "[Align] Goal envelope" });
    assert.deepEqual(JSON.parse(inject.stdout), {}, "beforeSubmitPrompt has no context field");
    for (const event of ["sessionStart", "postToolUse"]) {
      const at = a.parseHookPayload(event, { conversation_id: "cur-1", tool_name: "Read" }, "/repo")!;
      assert.deepEqual(JSON.parse(a.formatHookResponse(at, { action: "allow", injectContext: "[Align] Goal envelope" }).stdout), { additional_context: "[Align] Goal envelope" }, event);
    }

    const blocked = a.formatHookResponse(promptEv, { action: "block_prompt", reason: "paused locally" });
    assert.deepEqual(JSON.parse(blocked.stdout), { continue: false, user_message: "paused locally" });

    const fb = a.formatFallbackDeny("beforeShellExecution", "malformed stdin");
    assert.equal(fb.exitCode, 2);
    assert.equal(fb.stderr, "malformed stdin");
    assert.equal(JSON.parse(fb.stdout).permission, "deny");
  });
});

describe("Gemini CLI hot adapter wire format", () => {
  const a = HOT_ADAPTERS["gemini-cli"];

  test("normalizes BeforeTool/BeforeAgent, emits strict JSON stdout, and uses exit 2 fallback", () => {
    const ev = a.parseHookPayload(
      "BeforeTool",
      { session_id: "gem-1", cwd: "/repo", tool_name: "write_file", tool_input: { file_path: "README.md" }, call_id: "c1" },
      "/fallback",
    )!;
    assert.equal(ev.kind, "pre_tool");
    assert.equal(ev.tool?.name, "write_file");
    assert.deepEqual(a.parseEditPaths("write_file", { file_path: "README.md" }, "/repo"), ["/repo/README.md"]);

    const allow = a.formatHookResponse(ev, { action: "allow" });
    assert.equal(allow.stdout, "{}");
    assert.equal(allow.exitCode, 0);

    const deny = a.formatHookResponse(ev, { action: "deny", reason: "goal hold active" });
    assert.deepEqual(JSON.parse(deny.stdout), { decision: "deny", reason: "goal hold active" });

    const beforeAgent = a.parseHookPayload("BeforeAgent", { session_id: "gem-1", prompt: "work on feature" }, "/repo")!;
    const inject = a.formatHookResponse(beforeAgent, { action: "allow", injectContext: "[Align] Goal context" });
    assert.deepEqual(JSON.parse(inject.stdout), {
      hookSpecificOutput: { hookEventName: "BeforeAgent", additionalContext: "[Align] Goal context" },
    });

    const blockPrompt = a.formatHookResponse(beforeAgent, { action: "block_prompt", reason: "::align reply" });
    assert.deepEqual(JSON.parse(blockPrompt.stdout), { decision: "deny", reason: "::align reply" });

    const fb = a.formatFallbackDeny("BeforeTool", "deadline exceeded");
    assert.equal(fb.exitCode, 2);
    assert.equal(fb.stderr, "deadline exceeded");
    assert.deepEqual(JSON.parse(fb.stdout), { decision: "deny", reason: "deadline exceeded" });
  });
});

describe("v3 localGate multi-harness payload normalization", () => {
  test("blocks protected v3 paths across Antigravity nested toolCall and Cursor beforeShellExecution", () => {
    const supHome = fs.mkdtempSync(path.join(os.tmpdir(), "align-gate-multi-"));
    try {
      fs.mkdirSync(path.join(supHome, "v3"), { recursive: true, mode: 0o700 });
      const keyFile = path.join(supHome, "v3", "openai.key");
      fs.writeFileSync(keyFile, "sk-test", { mode: 0o600 });

      const agyBlocked = localGate(supHome, {
        conversation_id: "conv-gate",
        workspace_paths: [supHome],
        toolCall: {
          id: "tc_gate",
          name: "read_file",
          args: { Path: JSON.stringify(keyFile) },
        },
      });
      assert.ok(agyBlocked, "Antigravity nested toolCall reading v3 key must be blocked by localGate");

      const cursorBlocked = localGate(supHome, {
        conversation_id: "cur-gate",
        command: `cat ${keyFile}`,
        cwd: supHome,
      });
      assert.ok(cursorBlocked, "Cursor beforeShellExecution reading v3 key must be blocked by localGate");

      const benign = localGate(supHome, {
        conversation_id: "cur-gate",
        command: "echo hello",
        cwd: supHome,
      });
      assert.equal(benign, null);
    } finally {
      fs.rmSync(supHome, { recursive: true, force: true });
    }
  });
});

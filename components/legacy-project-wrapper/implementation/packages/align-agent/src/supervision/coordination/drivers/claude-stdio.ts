import { randomUUID } from "node:crypto";
import { fixturePrompt, object, runTurn } from "./stdio.ts";
import type { StdioOptions } from "./stdio.ts";
import type { HarnessDriver } from "../types.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const incompatible = () => new Error("Owned Claude stream protocol unavailable");

/** Claude Code's stock stream-json mode, using the Agent SDK streaming envelopes.
 * The runner supplies resumeSessionId only after durable parent, cwd and account checks.
 * Reused session ID alone never acknowledges a turn: the first assistant event and
 * terminal result must independently bind the new input UUID in the launched session.
 * https://code.claude.com/docs/en/agent-sdk/typescript
 */
export function createClaudeStdioDriver(input: StdioOptions): HarnessDriver {
  const options = { ...input, profile: { ...input.profile } };
  return {
    kind: "claude_agent_sdk",
    async start(context) {
      const { attempt, resumeSessionId } = context;
      if (resumeSessionId !== undefined && (!uuid.test(resumeSessionId) || attempt.attemptNumber <= 1
        || !attempt.parentAttemptId || attempt.parentAttemptId === attempt.attemptId || options.purpose === "request_codex")) throw incompatible();
      if (resumeSessionId === undefined && (attempt.attemptNumber !== 1 || attempt.parentAttemptId !== undefined)) throw incompatible();
      const prompt = fixturePrompt(context, options, "claude");
      const session = resumeSessionId ?? randomUUID();
      const messageId = randomUUID();
      const args = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--max-turns", "1",
        "--permission-mode", "dontAsk", "--tools", "", "--disallowedTools", "mcp__*",
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands",
        "--setting-sources", "", "--settings", '{"disableAllHooks":true,"autoMemoryEnabled":false}',
        resumeSessionId === undefined ? "--session-id" : "--resume", session];
      return runTurn(context, options, "claude", args, async turn => {
        const initId = randomUUID();
        let initAccepted = false, sent = false, initialized = false, started = false, terminal = false;
        let interruptId: string | undefined;
        const interrupted = Promise.withResolvers<"sent" | "failed">();
        void turn.closed.then(() => interrupted.resolve("failed"));
        function exactUser(frame: Record<string, unknown>): boolean {
          const ids = frame.user_message_uuids;
          return frame.user_message_uuid === messageId && (ids === undefined
            || (Array.isArray(ids) && ids.length === 1 && ids[0] === messageId));
        }
        turn.observe(frame => {
          if (frame.type === "control_request") { turn.fail(); return; } // no tool approvals or callbacks
          if (frame.type === "control_response") {
            const reply = object(frame.response);
            if (interruptId !== undefined && reply?.request_id === interruptId) {
              interrupted.resolve(reply.subtype === "success" ? "sent" : "failed");
              return;
            }
            if (!initAccepted && reply?.request_id === initId) {
              if (reply.subtype !== "success" || !object(reply.response)) { turn.fail(); return; }
              initAccepted = true;
              sent = true;
              turn.send({ type: "user", uuid: messageId, session_id: session, parent_tool_use_id: null,
                message: { role: "user", content: [{ type: "text", text: prompt }] } });
            }
            return;
          }
          if (terminal) return;
          if (frame.type === "system" && frame.subtype === "init") {
            if (!sent || initialized || frame.session_id !== session || frame.cwd !== context.worktreePath
              || !Array.isArray(frame.tools) || frame.tools.length !== 0
              || !Array.isArray(frame.mcp_servers) || frame.mcp_servers.length !== 0) { turn.fail(); return; }
            initialized = true;
            return;
          }
          if (frame.type === "assistant") {
            if (frame.session_id !== session || frame.parent_tool_use_id !== null) return;
            const message = object(frame.message);
            const content = message?.content;
            if (!Array.isArray(content) || content.some(block => {
              const type = object(block)?.type;
              return type !== "text" && type !== "thinking" && type !== "redacted_thinking";
            })) { turn.fail(); return; }
            if (!exactUser(frame) || started) return;
            if (!initialized || message?.type !== "message" || message.role !== "assistant"
              || typeof frame.error === "string") { turn.fail(); return; }
            started = true;
            turn.ack(session);
            return;
          }
          if (frame.type !== "result" || frame.session_id !== session || !exactUser(frame)) return;
          terminal = true;
          if (!started) { turn.fail(); return; }
          if (interruptId !== undefined && (frame.terminal_reason === "aborted_streaming" || frame.terminal_reason === "aborted_tools")) {
            turn.finish("interrupted");
          } else if (frame.subtype === "success" && frame.is_error === false && frame.terminal_reason === "completed"
            && (!Object.hasOwn(frame, "permission_denials") || (Array.isArray(frame.permission_denials) && frame.permission_denials.length === 0))) {
            // The second docs turn omits the corrected word; this exact local check
            // supplements the resumed session/turn IDs with a synthetic memory check.
            if (resumeSessionId !== undefined && context.task.fixtureKind === "docs_typo" && frame.result !== "green") {
              turn.finish("failed");
              return;
            }
            turn.finish("completed", frame.result);
          } else turn.finish("failed");
        });
        turn.onInterrupt(async () => {
          if (!started || terminal) return "failed";
          interruptId = randomUUID();
          turn.send({ type: "control_request", request_id: interruptId, request: { subtype: "interrupt" } });
          return interrupted.promise;
        });
        turn.send({ type: "control_request", request_id: initId, request: { subtype: "initialize", hooks: {}, sdkMcpServers: [] } });
      });
    },
  };
}

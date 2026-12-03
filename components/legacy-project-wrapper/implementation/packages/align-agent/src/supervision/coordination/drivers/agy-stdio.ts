import type { HarnessDriver } from "../types.ts";
import { fixturePrompt, identifier, object, rpc, runTurn } from "./stdio.ts";
import type { StdioOptions } from "./stdio.ts";

const MAX_REPLY_LENGTH = 4096;

/** One fresh ACP session and one prompt on the owned child. The profile must enforce
 * no tools locally: blank client capabilities and denied requests cannot sandbox AGY. */
export function createAgyStdioDriver(input: StdioOptions): HarnessDriver {
  const options = { ...input, profile: { ...input.profile } };
  return Object.freeze<HarnessDriver>({
    kind: "agy_acp",
    async start(context) {
      if (context.resumeSessionId !== undefined) throw new Error("ACP resume is not supported");
      const prompt = fixturePrompt(context, options, "agy");
      return runTurn(context, options, "agy", ["acp"], async (turn) => {
        let activeSession: string | undefined;
        let started = false;
        let cancelSent = false;
        let replyText = "";
        function fail(): void {
          activeSession = undefined;
          turn.fail();
        }
        const protocol = rpc(turn, true, (message) => {
          const params = object(message.params);
          if (message.method !== "session/request_permission" || activeSession === undefined ||
              params?.sessionId !== activeSession ||
              !(Number.isSafeInteger(message.id) || identifier(message.id))) {
            fail(); // No filesystem, terminal, authentication, or other delegated requests.
            return;
          }
          turn.send({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
        });

        const initialized = await protocol.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        if (initialized.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");
        const created = await protocol.request("session/new", { cwd: context.worktreePath, mcpServers: [] });
        const sessionId = identifier(created.sessionId);
        if (!sessionId) throw new Error("Invalid ACP session ID");

        const unsubscribe = turn.observe((message) => {
          if (message.jsonrpc !== "2.0" || message.method !== "session/update" ||
              Object.hasOwn(message, "id") || Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) return;
          const params = object(message.params);
          if (activeSession === undefined || params?.sessionId !== activeSession) return;
          const update = object(params.update);
          if ((update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") &&
              (update.status === "in_progress" || update.status === "completed")) {
            fail();
            return;
          }
          const content = object(update?.content);
          if (update?.sessionUpdate !== "agent_message_chunk" || content?.type !== "text" ||
              typeof content.text !== "string") return;
          if (content.text.length > MAX_REPLY_LENGTH - replyText.length) {
            fail();
            return;
          }
          replyText += content.text;
          if (!started && content.text.trim().length !== 0) {
            started = true;
            turn.ack(sessionId);
          }
        });
        turn.onInterrupt(async () => {
          if (activeSession !== sessionId) return "failed";
          if (!cancelSent) {
            protocol.notify("session/cancel", { sessionId });
            cancelSent = true;
          }
          return "sent"; // The notification does not acknowledge interruption or process exit.
        });
        try {
          activeSession = sessionId;
          await protocol.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, (reply) => {
            // Close the observation window before later frames can supply ACK or output.
            if (activeSession !== sessionId) return;
            activeSession = undefined;
            if (reply.stopReason === "end_turn" && started) turn.finish("completed", replyText);
            else if (reply.stopReason === "cancelled" && cancelSent) turn.finish("interrupted");
            else turn.fail();
          });
        } finally {
          activeSession = undefined;
          unsubscribe();
        }
      });
    },
  });
}

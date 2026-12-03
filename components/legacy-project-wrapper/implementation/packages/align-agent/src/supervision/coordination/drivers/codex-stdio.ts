import type { HarnessDriver, HarnessHandle, HarnessResult } from "../types.ts";
import { fixturePrompt, identifier, object, rpc, runTurn } from "./stdio.ts";
import type { StdioOptions } from "./stdio.ts";

// Stock App Server v2: https://developers.openai.com/codex/app-server
// Wire types verified against openai/codex rust-v0.171.0, app-server-protocol/schema/typescript.
const MAX_BEFORE_ACK = 32;
type Status = HarnessResult["status"];
type Decision = "delegate_claude" | "retain_local";
type Answer = { readonly phase: "final" | "unphased"; readonly decision: Decision | undefined };
type Event = { readonly turnId: string } & (
  | { readonly kind: "blocked" }
  | { readonly kind: "answer"; readonly answer: Answer }
  | { readonly kind: "terminal"; readonly status: Status }
);

function protocolError(): Error {
  return new Error("Codex stdio protocol declined or unavailable");
}

function allowedItem(value: unknown): boolean {
  const type = object(value)?.type;
  return type === "userMessage" || type === "agentMessage" || type === "reasoning";
}

function terminalStatus(value: unknown): Status | undefined {
  if (value === "completed" || value === "failed" || value === "interrupted") return value;
  return undefined;
}

function projectAnswer(item: Record<string, unknown>): Answer | undefined {
  if (item.type !== "agentMessage" || !identifier(item.id) || typeof item.text !== "string"
    || item.delivery != null || object(item.moderation)?.moderated === true) return undefined;
  const phase = item.phase === "final_answer" ? "final" : item.phase == null ? "unphased" : undefined;
  if (!phase) return undefined;
  return { phase, decision: item.text === "delegate_claude" || item.text === "retain_local" ? item.text : undefined };
}

/** Owner-local, synthetic prompts only. The pre-provisioned no-tools profile is a prerequisite:
 * a read-only sandbox and refusing server requests are not by themselves tool isolation. */
export function createCodexStdioDriver(input: StdioOptions): HarnessDriver {
  const options = { ...input, profile: { ...input.profile } };
  return Object.freeze<HarnessDriver>({
    kind: "codex_app_server",
    async start(context): Promise<HarnessHandle> {
      if (context.resumeSessionId !== undefined) throw protocolError();
      const prompt = fixturePrompt(context, options, "codex");
      return runTurn(context, options, "codex", ["app-server"], async (turn) => {
        const protocol = rpc(turn, false);
        const beforeAck: Event[] = [];
        let threadId: string | undefined;
        let turnId: string | undefined;
        let startRequested = false;
        let stopped = false;
        let terminal: Status | undefined;
        let explicitAnswer: Answer | undefined;
        let unphasedAnswer: Answer | undefined;
        let multipleExplicit = false;
        let multipleUnphased = false;
        let interrupt: ReturnType<HarnessHandle["interrupt"]> | undefined;

        function fail(): void {
          stopped = true;
          beforeAck.length = 0;
          turn.fail();
        }

        function finishTerminal(): void {
          if (stopped || !terminal) return;
          stopped = true;
          // Some providers omit MessagePhase. Only one unphased answer can be used, and
          // never in preference to a phased final answer or in place of ambiguous finals.
          const answer = explicitAnswer ? (multipleExplicit ? undefined : explicitAnswer.decision)
            : (multipleUnphased ? undefined : unphasedAnswer?.decision);
          turn.finish(terminal, terminal === "completed" ? answer : undefined);
        }

        function apply(event: Event): void {
          if (stopped || terminal || event.turnId !== turnId) return;
          if (event.kind === "blocked") fail();
          else if (event.kind === "terminal") {
            terminal = event.status;
            finishTerminal();
          } else if (event.answer.phase === "final") {
            multipleExplicit = explicitAnswer !== undefined;
            explicitAnswer = event.answer;
          } else {
            multipleUnphased = unphasedAnswer !== undefined;
            unphasedAnswer = event.answer;
          }
        }

        function receive(event: Event): void {
          if (turnId) apply(event);
          else if (beforeAck.length < MAX_BEFORE_ACK) beforeAck.push(event);
          else fail();
        }

        const unsubscribe = turn.observe((message) => {
          if (stopped || terminal || !threadId || !startRequested) return;
          const params = object(message.params);
          if (params?.threadId !== threadId) return;
          if (message.method === "turn/completed" || message.method === "turn/started") {
            const wireTurn = object(params.turn);
            const id = identifier(wireTurn?.id);
            if (!id) return;
            if (Array.isArray(wireTurn?.items) && !wireTurn.items.every(allowedItem)) {
              receive({ kind: "blocked", turnId: id });
            } else if (message.method === "turn/completed") {
              const status = terminalStatus(wireTurn?.status);
              receive(status ? { kind: "terminal", turnId: id, status } : { kind: "blocked", turnId: id });
            }
            return;
          }

          const id = identifier(params.turnId);
          if (!id) return;
          if (message.method === "item/started" || message.method === "item/completed") {
            const item = object(params.item);
            if (!item || !allowedItem(item)) receive({ kind: "blocked", turnId: id });
            else if (message.method === "item/completed") {
              const answer = projectAnswer(item);
              if (answer) receive({ kind: "answer", turnId: id, answer });
            }
          } else if (typeof message.method === "string" && (
            message.method.startsWith("item/") && !message.method.startsWith("item/reasoning/")
              && message.method !== "item/agentMessage/delta"
            || message.method === "turn/diff/updated" || message.method === "turn/plan/updated"
          )) receive({ kind: "blocked", turnId: id });
        });
        void turn.closed.then(() => {
          stopped = true;
          beforeAck.length = 0;
          unsubscribe();
        });

        turn.onInterrupt(() => {
          if (interrupt) return interrupt;
          if (stopped || terminal || !threadId || !turnId) return Promise.resolve("unsupported");
          const ids = { threadId, turnId };
          interrupt = (async (): Promise<"sent" | "failed"> => {
            try {
              const result = await protocol.request("turn/interrupt", ids);
              // {} is a request receipt, not a terminal turn event or OS stop confirmation.
              return Object.keys(result).length === 0 ? "sent" : "failed";
            } catch {
              return "failed";
            }
          })();
          return interrupt;
        });

        const initialized = await protocol.request("initialize", {
          clientInfo: { name: "align_pilot", title: "Align Pilot", version: "1" },
        });
        if (typeof initialized.userAgent !== "string" || !initialized.userAgent) throw protocolError();
        protocol.notify("initialized", undefined);
        const opened = await protocol.request("thread/start", {
          cwd: context.worktreePath, approvalPolicy: "never", sandbox: "read-only", ephemeral: true,
        });
        const thread = object(opened.thread);
        const sandbox = object(opened.sandbox);
        const id = identifier(thread?.id);
        if (!id || thread?.ephemeral !== true || !Array.isArray(thread.turns) || thread.turns.length !== 0
          || opened.cwd !== context.worktreePath || opened.approvalPolicy !== "never"
          || (Object.hasOwn(thread, "cwd") && thread.cwd !== context.worktreePath)
          || thread.path != null || thread.forkedFromId != null || thread.parentThreadId != null
          || sandbox?.type !== "readOnly" || sandbox.networkAccess !== false
          || (Object.hasOwn(opened, "instructionSources")
            && (!Array.isArray(opened.instructionSources) || opened.instructionSources.length !== 0))) throw protocolError();
        threadId = id;
        // Configured thread model/provider is not runtime attribution. The helper reports unknown.
        startRequested = true;
        await protocol.request("turn/start", {
          threadId, input: [{ type: "text", text: prompt, text_elements: [] }],
        }, (accepted) => {
          const wireTurn = object(accepted.turn);
          const acceptedId = identifier(wireTurn?.id);
          if (stopped || !acceptedId || wireTurn?.status !== "inProgress"
            || (Object.hasOwn(accepted, "threadId") && accepted.threadId !== threadId)
            || (Array.isArray(wireTurn.items) && !wireTurn.items.every(allowedItem))) throw protocolError();
          turnId = acceptedId;
          turn.ack(id);
          for (const event of beforeAck.splice(0)) apply(event);
        });
      });
    },
  });
}

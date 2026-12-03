import { randomUUID } from "node:crypto";
import { FIXTURE_KINDS } from "../types.ts";
import type {
  FixtureKind, HarnessAcknowledgement, HarnessDriver, HarnessHandle, HarnessResult,
  HarnessStartContext, ModelProvenance, Task,
} from "../types.ts";

/** Local offline injection only. The fixture owns its input; no prompt, tools, or SDK options enter here. */
export interface ClaudeFixtureRequest {
  readonly fixtureKind: FixtureKind;
  /** UUID for the sole SDKUserMessage represented by this fixture. */
  readonly messageId: string;
  readonly signal: AbortSignal;
  /** SDK `resume`, derived only from the exact recorded local predecessor. */
  readonly resume?: string;
}

/** A dedicated, one-turn in-memory port shaped like the SDK's streaming Query. */
export interface ClaudeFixtureQuery extends AsyncIterable<unknown> {
  readonly kind: "offline_fixture";
  interrupt?(): Promise<unknown>;
  /** Release this fixture's own stream and unblock outstanding reads. */
  close(): void;
}

export type OpenClaudeFixture = (request: ClaudeFixtureRequest) => ClaudeFixtureQuery;

type TaskRun = {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly scope: string;
  readonly worktreePath: string;
  completedSession?: string;
};

type InterruptResult = Awaited<ReturnType<HarnessHandle["interrupt"]>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function sessionUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

function modelToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && /^[a-z0-9][a-z0-9_.:-]*$/i.test(value)
    && !/^(default|unknown)$/i.test(value);
}

function scopeOf(task: Task): string {
  return JSON.stringify([
    task.workstreamId, task.grantId, task.ownerPrincipal, task.requesterPrincipal,
    task.adapterId, task.repoId, task.baseSha, task.fixtureKind,
  ]);
}

/**
 * Models a strict subset of the documented Claude Agent SDK streaming input protocol:
 * https://code.claude.com/docs/en/agent-sdk/typescript#sdkmessage
 * The mock must echo `user_message_uuid` on turn evidence and on its result. Older or
 * uncorrelated streams do not earn acknowledgement/completion. No SDK is loaded here.
 */
export function createClaudeFixtureDriver(
  openFixture: OpenClaudeFixture,
  options: { readonly supportsResume?: boolean } = {},
): HarnessDriver {
  const supportsResume = options.supportsResume === true;
  // Ephemeral ownership/continuity only. The runner owns authorization and durable replay.
  const runs = new Map<string, TaskRun>();
  const sessions = new Set<string>();
  const opened = new WeakSet<ClaudeFixtureQuery>();

  return {
    kind: "claude_agent_sdk",
    async start(context: HarnessStartContext): Promise<HarnessHandle> {
      const { task, attempt, worktreePath, signal } = context;
      if (signal.aborted) throw new Error("Claude fixture start cancelled");
      if (!FIXTURE_KINDS.includes(task.fixtureKind) || !task.taskId || !attempt.attemptId
        || attempt.taskId !== task.taskId || task.activeAttemptId !== attempt.attemptId
        || !Number.isSafeInteger(attempt.attemptNumber) || attempt.attemptNumber < 1) {
        throw new Error("Invalid Claude fixture attempt");
      }

      const scope = scopeOf(task);
      const prior = runs.get(task.taskId);
      let resume: string | undefined;
      if (attempt.attemptNumber === 1 && attempt.parentAttemptId === undefined) {
        if (prior) throw new Error("Claude fixture attempt already opened");
      } else {
        if (!prior?.completedSession || scope !== prior.scope
          || attempt.parentAttemptId !== prior.attemptId || attempt.attemptId === prior.attemptId
          || attempt.attemptNumber !== prior.attemptNumber + 1) {
          throw new Error("No owned Claude fixture predecessor for this revision");
        }
        // An exact revision still belongs to the task, but a fresh scratch location or
        // missing SDK capability means a new fixture session rather than attachment.
        if (supportsResume && worktreePath === prior.worktreePath) resume = prior.completedSession;
      }
      const run: TaskRun = { attemptId: attempt.attemptId, attemptNumber: attempt.attemptNumber, scope, worktreePath };
      runs.set(task.taskId, run);
      const messageId = randomUUID();
      const controller = new AbortController();
      let query: ClaudeFixtureQuery;
      try {
        query = openFixture({ fixtureKind: task.fixtureKind, messageId, signal: controller.signal, ...(resume ? { resume } : {}) });
        if (query?.kind !== "offline_fixture" || typeof query[Symbol.asyncIterator] !== "function"
          || typeof query.close !== "function" || opened.has(query)) {
          throw new Error();
        }
        opened.add(query);
      } catch {
        controller.abort();
        throw new Error("Claude fixture stream could not be opened");
      }

      const ack = Promise.withResolvers<HarnessAcknowledgement>();
      const result = Promise.withResolvers<HarnessResult>();
      // Some callers only wait for the result. Preserve rejection for ACK callers without
      // an unhandled rejection when no turn was acknowledged.
      void ack.promise.catch(() => {});
      let sessionId: string | undefined;
      let started = false;
      let finished = false;
      let reportedModel: string | undefined;
      let conflictingModels = false;
      let sentInterrupt: Promise<InterruptResult> | undefined;

      function model(): ModelProvenance {
        return reportedModel && !conflictingModels
          ? { kind: "attested", source: "harness_protocol", modelId: reportedModel }
          : { kind: "unknown" };
      }

      function finish(status: HarnessResult["status"]): void {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", cancel);
        if (status === "failed") controller.abort();
        try { query.close(); } catch { status = "failed"; }
        if (status === "completed") run.completedSession = sessionId;
        if (!started) ack.reject(new Error("Claude fixture ended without turn acknowledgement"));
        result.resolve({ status, model: model() });
      }

      // Cancellation is local abandonment, not a terminal frame and not OS STOP evidence.
      function cancel(): void { finish("failed"); }
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();

      async function consume(): Promise<void> {
        try {
          for await (const value of query) {
            if (finished) return;
            const frame = record(value);
            if (!frame || typeof frame.type !== "string") { finish("failed"); return; }

            if (frame.type === "system" && frame.subtype === "init") {
              const id = frame.session_id;
              if (sessionId !== undefined || !sessionUuid(id)
                || (resume === undefined ? sessions.has(id) : id !== resume)) { finish("failed"); return; }
              sessionId = id;
              sessions.add(id);
              // init.model is the session configuration, not an observed execution.
              continue;
            }

            if (frame.type !== "assistant" && frame.type !== "stream_event" && frame.type !== "result") continue;
            if (!sessionId || frame.session_id !== sessionId) { finish("failed"); return; }
            // No replay/user/auxiliary turn or uncorrelated terminal frame proves this turn.
            if (frame.user_message_uuid !== messageId) continue;

            if (frame.type === "result") {
              if (frame.terminal_reason === "aborted_streaming" || frame.terminal_reason === "aborted_tools") {
                finish("interrupted");
              } else if (started && frame.subtype === "success" && frame.is_error === false
                && (frame.terminal_reason === undefined || frame.terminal_reason === "completed")) {
                finish("completed");
              } else {
                finish("failed");
              }
              return;
            }
            if (frame.parent_tool_use_id !== null) continue;
            const event = record(frame.event);
            const message = frame.type === "assistant"
              ? (frame.error === undefined && frame.aborted !== true ? record(frame.message) : undefined)
              : (event?.type === "message_start" ? record(event.message) : undefined);
            if (message?.type !== "message" || message.role !== "assistant") continue;

            const id = message.model;
            if (modelToken(id)) {
              if (reportedModel !== undefined && reportedModel !== id) conflictingModels = true;
              reportedModel = id;
            }
            if (!started) {
              started = true;
              ack.resolve({ harnessSessionId: sessionId, model: model() });
            }
          }
        } catch {
          // The SDK-shaped fixture may throw private text. Do not expose the exception.
        }
        finish("failed");
      }
      if (!finished) void consume();

      return {
        acknowledged: ack.promise,
        result: result.promise,
        async interrupt(): Promise<InterruptResult> {
          if (finished || !sessionId) return "failed";
          if (sentInterrupt) return sentInterrupt;
          const request = Promise.resolve().then(async (): Promise<InterruptResult> => {
            if (finished) return "failed";
            try {
              if (typeof query.interrupt !== "function") return "unsupported";
              await query.interrupt();
              // A resolved SDK control call is only a protocol action, not a terminal result.
              return "sent";
            } catch {
              return "failed";
            }
          });
          sentInterrupt = Promise.race([request, result.promise.then(() => "failed" as const)]);
          return sentInterrupt;
        },
      };
    },
  };
}

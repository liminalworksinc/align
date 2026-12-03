import { isAbsolute } from "node:path";
import type {
  FixtureKind, HarnessAcknowledgement, HarnessDriver, HarnessHandle, HarnessResult, ModelProvenance,
} from "../types.ts";

// Documented Codex App Server message shapes, exercised against inert in-process fixtures only.
// https://developers.openai.com/codex/app-server
// Base protocol schemas: openai/codex, rust-v0.171.0, codex-rs/app-server-protocol/schema/typescript.
type Request = {
  readonly id: number;
  readonly method: "initialize" | "thread/start" | "turn/start" | "turn/interrupt";
  readonly params: Readonly<Record<string, unknown>>;
};

export interface CodexFixtureConnection {
  readonly kind: "offline_fixture";
  /** Send one request; resolve to a decoded reply envelope, including its request ID. */
  exchange(request: Request): Promise<unknown>;
  notify(message: { readonly method: "initialized" }): void;
  /** Observe messages other than exchange replies, and connection loss. Return a local unsubscribe. */
  observe(onMessage: (message: unknown) => void, onDisconnect: () => void): () => void;
}

const fixtureInput: Readonly<Record<FixtureKind, string>> = {
  docs_typo: "Offline docs fixture: identify the intended README typo correction. Do not call tools or edit files.",
  unit_test: "Offline unit-test fixture: describe a small assertion for a synthetic example. Do not call tools or edit files.",
  wait_for_stop: "Offline stop fixture: the mock controls turn timing. Do not call tools or edit files.",
};
const usedConnections = new WeakSet<CodexFixtureConnection>();
const unknownModel: ModelProvenance = Object.freeze({ kind: "unknown" });
const MAX_PENDING_EVENTS = 32;

type TurnEvent = { readonly turnId: string } & (
  | { readonly type: "route"; readonly modelId: string }
  | { readonly type: "terminal"; readonly status: HarnessResult["status"] | undefined }
);

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function identifier(value: unknown): string | undefined {
  // Opaque protocol identifiers only: never preserve arbitrary text from a response.
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,199}$/.test(value) ? value : undefined;
}

function terminalStatus(value: unknown): HarnessResult["status"] | undefined {
  if (value === "completed" || value === "failed" || value === "interrupted") return value;
  return undefined;
}

function protocolError(): Error {
  return new Error("Codex fixture protocol declined or unavailable");
}

/** Pure local fixture injection. No transport, process launch, provider client or session resume. */
export function createCodexDriver(openFixture: () => CodexFixtureConnection): HarnessDriver {
  return {
    kind: "codex_app_server",
    async start({ task, attempt, worktreePath, signal }): Promise<HarnessHandle> {
      if (!Object.hasOwn(fixtureInput, task.fixtureKind) || task.taskId !== attempt.taskId
        || task.activeAttemptId !== attempt.attemptId || !isAbsolute(worktreePath)
        || worktreePath.includes("\0") || signal.aborted) throw protocolError();
      const input = fixtureInput[task.fixtureKind];
      let connection: CodexFixtureConnection;
      try {
        connection = openFixture();
        if (connection.kind !== "offline_fixture" || usedConnections.has(connection)) throw protocolError();
        usedConnections.add(connection);
      } catch {
        throw protocolError();
      }

      const acknowledgement = Promise.withResolvers<HarnessAcknowledgement>();
      // The bridge can opt to await only the result on rejection paths.
      void acknowledgement.promise.catch(() => {});
      const result = Promise.withResolvers<HarnessResult>();
      const unavailable = Promise.withResolvers<void>();
      let off: (() => void) | undefined;
      let requestId = 0;
      let finished = false;
      let disconnected = false;
      let threadId: string | undefined;
      let turnId: string | undefined;
      let interruptInFlight = false;
      let interruptRequest: ReturnType<HarnessHandle["interrupt"]> | undefined;
      let model = unknownModel;
      const pending: TurnEvent[] = [];

      function releaseIfDone(): void {
        if (!finished || interruptInFlight) return;
        signal.removeEventListener("abort", fail);
        const unsubscribe = off;
        off = undefined;
        try { unsubscribe?.(); } catch { /* Only a local subscription is being released. */ }
      }

      function finish(status: HarnessResult["status"]): void {
        if (finished) return;
        finished = true;
        pending.length = 0;
        if (!turnId) acknowledgement.reject(protocolError());
        result.resolve({ status, model });
        releaseIfDone();
      }

      function fail(): void {
        disconnected = true;
        unavailable.resolve();
        finish("failed");
      }

      async function exchange(method: Request["method"], params: Request["params"]) {
        if (disconnected) throw protocolError();
        const id = ++requestId;
        const reply = object(await Promise.race([
          connection.exchange({ method, id, params }), unavailable.promise,
        ]));
        const body = object(reply?.result);
        if (disconnected || reply?.id !== id || Object.hasOwn(reply, "error") || !body) throw protocolError();
        return body;
      }

      function apply(event: TurnEvent): void {
        if (finished || event.turnId !== turnId) return;
        if (event.type === "route") {
          model = { kind: "attested", source: "harness_protocol", modelId: event.modelId };
        } else if (!event.status) {
          fail();
        } else {
          finish(event.status);
        }
      }

      function onMessage(value: unknown): void {
        if (finished) return;
        const message = object(value);
        if (!message) return;
        if (typeof message.method === "string" && Object.hasOwn(message, "id")) {
          // No server requests are serviced: no tool approval, input, or arbitrary callbacks.
          fail();
          return;
        }
        const params = object(message.params);
        if (!threadId || params?.threadId !== threadId) return;
        let event: TurnEvent;
        if (message.method === "turn/completed") {
          const turn = object(params.turn);
          const id = identifier(turn?.id);
          if (!id) return;
          event = { type: "terminal", turnId: id, status: terminalStatus(turn?.status) };
        } else if (message.method === "model/rerouted") {
          const id = identifier(params.turnId);
          const modelId = identifier(params.toModel);
          if (!id || !modelId) return;
          event = { type: "route", turnId: id, modelId };
        } else {
          return;
        }
        // Matching lifecycle events can arrive while the turn/start reply is in flight.
        // Keep only bounded, projected fields and don't trust the ID until the reply binds it.
        if (turnId) apply(event);
        else if (pending.length === MAX_PENDING_EVENTS) fail();
        else pending.push(event);
      }

      async function begin(): Promise<void> {
        try {
          signal.addEventListener("abort", fail, { once: true });
          if (signal.aborted) throw protocolError();
          off = connection.observe(onMessage, fail);
          if (disconnected) throw protocolError();
          const handshake = await exchange("initialize", {
            clientInfo: { name: "align_pilot_fixture", title: "Align Pilot Fixture", version: "1" },
          });
          if (typeof handshake.userAgent !== "string" || handshake.userAgent.length === 0) throw protocolError();
          connection.notify({ method: "initialized" });
          const started = await exchange("thread/start", {
            cwd: worktreePath, approvalPolicy: "never", sandbox: "read-only", ephemeral: true,
          });
          const thread = object(started.thread);
          const sandbox = object(started.sandbox);
          const id = identifier(thread?.id);
          if (!thread || !id || thread.ephemeral !== true || !Array.isArray(thread.turns) || thread.turns.length !== 0
            || started.cwd !== worktreePath || started.approvalPolicy !== "never"
            || sandbox?.type !== "readOnly" || sandbox.networkAccess !== false) throw protocolError();
          threadId = id;
          // thread/start's model is the selected thread configuration, not observed execution.
          const accepted = await exchange("turn/start", { threadId, input: [{ type: "text", text: input }] });
          const turn = object(accepted.turn);
          const acceptedId = identifier(turn?.id);
          if (!acceptedId || turn?.status !== "inProgress"
            || (Object.hasOwn(accepted, "threadId") && accepted.threadId !== threadId)) throw protocolError();
          turnId = acceptedId;
          acknowledgement.resolve({ harnessSessionId: threadId, model: unknownModel });
          for (const event of pending.splice(0)) apply(event);
        } catch {
          fail();
        } finally {
          releaseIfDone();
        }
      }

      void begin();
      return {
        acknowledged: acknowledgement.promise,
        result: result.promise,
        interrupt() {
          if (interruptRequest) return interruptRequest;
          const ownedThread = threadId;
          const ownedTurn = turnId;
          if (finished || !ownedThread || !ownedTurn) return Promise.resolve("unsupported");
          interruptInFlight = true;
          interruptRequest = Promise.resolve().then(async () => {
            try {
              if (finished) return "unsupported";
              const reply = await exchange("turn/interrupt", { threadId: ownedThread, turnId: ownedTurn });
              // {} acknowledges the explicit request, not terminal status, child exit or OS stop.
              return Object.keys(reply).length === 0 ? "sent" : "failed";
            } catch {
              return "failed";
            } finally {
              interruptInFlight = false;
              releaseIfDone();
            }
          });
          return interruptRequest;
        },
      };
    },
  };
}

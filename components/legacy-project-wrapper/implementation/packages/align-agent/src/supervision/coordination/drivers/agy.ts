import { isAbsolute } from "node:path";
import type {
  FixtureKind, HarnessAcknowledgement, HarnessDriver, HarnessResult, HarnessStartContext, ModelProvenance,
} from "../types.ts";

/** In-process fixture seam, not a transport. Give each driver its own mock connection. The mock
 * must route only new turn updates to prompt callbacks (not history replay), and must never
 * launch or contact a harness, model, filesystem, terminal, or MCP server. */
export interface AgyAcpFixtureClient {
  readonly kind: "offline_fixture";
  initialize(params: { protocolVersion: 1; clientCapabilities: Record<string, never> }, callbacks: {
    requestPermission: (request: unknown) => { outcome: { outcome: "cancelled" } };
  }): Promise<unknown>;
  newSession(params: { cwd: string; mcpServers: readonly [] }): Promise<unknown>;
  loadSession?(params: { sessionId: string; cwd: string; mcpServers: readonly [] }): Promise<unknown>;
  prompt(params: { sessionId: string; prompt: readonly [{ type: "text"; text: string }] }, callbacks: {
    sessionUpdate: (notification: unknown) => void;
    /** Fixture-simulated explicit execution telemetry for this prompt only. Never populate from
     * ACP session model selection, agentInfo, requested settings, labels, defaults or content. */
    executionModelObserved: (observation: unknown) => void;
  }): Promise<unknown>;
  /** ACP session/cancel notification: resolves on send, not on exit or completed interruption. */
  cancel?(params: { sessionId: string }): Promise<void>;
}

export interface AgyFixturePermission {
  readonly taskId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly parentAttemptId?: string;
  readonly ownerPrincipal: string;
  readonly requesterPrincipal: string;
  readonly workstreamId: string;
  readonly adapterId: string;
  readonly grantId: string;
  readonly repoId: string;
  readonly baseSha: string;
  readonly fixtureKind: FixtureKind;
  readonly worktreePath: string;
}

export interface AgyDriverOptions {
  readonly client: AgyAcpFixtureClient;
  /** Trusted local owner check. Approval is for starting this read-only fixture, never for tools. */
  readonly requestOwnerPermission?: (fixture: AgyFixturePermission) => boolean | Promise<boolean>;
}

const INSTRUCTIONS = "Read-only offline planner fixture. Do not use tools, read or write files, run commands, access the network, or delegate. Use only the synthetic example in this message. Reply with at most three short lines.";
const FIXTURE_PROMPTS: Record<FixtureKind, string> = {
  docs_typo: `${INSTRUCTIONS} In a fictional README, the heading says 'Instalation'. Identify the typo and propose its correction without making any changes.`,
  unit_test: `${INSTRUCTIONS} Plan two test cases for the fictional function clampToZero(n), which returns max(0, n). Do not implement or run tests.`,
  wait_for_stop: `${INSTRUCTIONS} This fixture rehearses cancellation. Wait for the client's cancellation without taking any action.`,
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function opaqueId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[^\s\u0000-\u001f\u007f]+$/u.test(value);
}

function fixturePermission({ task, attempt, worktreePath }: HarnessStartContext): AgyFixturePermission {
  if (!Object.hasOwn(FIXTURE_PROMPTS, task.fixtureKind) ||
      ![task.taskId, attempt.attemptId, task.workstreamId, task.grantId, task.ownerPrincipal,
        task.requesterPrincipal, task.adapterId, task.repoId].every(opaqueId) ||
      typeof task.baseSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(task.baseSha) ||
      attempt.taskId !== task.taskId || task.activeAttemptId !== attempt.attemptId ||
      !Number.isSafeInteger(attempt.attemptNumber) || attempt.attemptNumber < 1 ||
      (attempt.attemptNumber === 1 ? attempt.parentAttemptId !== undefined
        : !opaqueId(attempt.parentAttemptId) || attempt.parentAttemptId === attempt.attemptId) ||
      !isAbsolute(worktreePath) || worktreePath.includes("\0")) {
    throw new Error("Invalid ACP fixture context");
  }
  // Project an immutable, local-only approval request. Nothing from it enters the fixture prompt.
  return Object.freeze({
    taskId: task.taskId, attemptId: attempt.attemptId, attemptNumber: attempt.attemptNumber,
    parentAttemptId: attempt.parentAttemptId, ownerPrincipal: task.ownerPrincipal,
    requesterPrincipal: task.requesterPrincipal, workstreamId: task.workstreamId,
    adapterId: task.adapterId, grantId: task.grantId, repoId: task.repoId, baseSha: task.baseSha,
    fixtureKind: task.fixtureKind, worktreePath,
  });
}

function isOwnedContinuation(previous: AgyFixturePermission, current: AgyFixturePermission): boolean {
  return current.parentAttemptId === previous.attemptId && current.attemptNumber === previous.attemptNumber + 1 &&
    current.taskId === previous.taskId && current.workstreamId === previous.workstreamId &&
    current.grantId === previous.grantId && current.ownerPrincipal === previous.ownerPrincipal &&
    current.requesterPrincipal === previous.requesterPrincipal && current.adapterId === previous.adapterId &&
    current.repoId === previous.repoId && current.baseSha === previous.baseSha &&
    current.fixtureKind === previous.fixtureKind && current.worktreePath === previous.worktreePath;
}

function checkNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("ACP fixture start cancelled");
}

const UNKNOWN_MODEL = Object.freeze({ kind: "unknown" } as const);

/** Only one active turn per mock connection. Session reuse is in-memory and bound to an
 * immediately preceding successful turn on the same owned fixture and worktree.
 * The bridge owns grant validation and creating the scratch path; this adapter never opens it. */
export function createAgyDriver({ client, requestOwnerPermission }: AgyDriverOptions): HarnessDriver {
  if (client?.kind !== "offline_fixture") throw new Error("Only an offline ACP fixture client is supported");
  let busy = false;
  let capabilities: { loadSession: boolean } | undefined;
  let previous: { fixture: AgyFixturePermission; sessionId: string } | undefined;
  const createdSessionIds = new Set<string>();

  return Object.freeze<HarnessDriver>({
    kind: "agy_acp",
    async start(context) {
      const { signal } = context;
      checkNotAborted(signal);
      const fixture = fixturePermission(context);
      if (busy) throw new Error("ACP fixture connection is busy");
      busy = true;

      let sessionId: string;
      try {
        let allowed = false;
        try { allowed = (await requestOwnerPermission?.(fixture)) === true; } catch { /* fail closed */ }
        if (!allowed) throw new Error("Local owner approval required for ACP fixture");
        checkNotAborted(signal);
        if (!capabilities) {
          let hello: Record<string, unknown> | undefined;
          try {
            hello = record(await client.initialize({ protocolVersion: 1, clientCapabilities: {} }, {
              // Gate 0 permits no tool approval, including requests generated during session/load.
              requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
            }));
          } catch { throw new Error("ACP fixture initialization failed"); }
          if (hello?.protocolVersion !== 1) throw new Error("Unsupported ACP fixture protocol");
          capabilities = { loadSession: record(hello.agentCapabilities)?.loadSession === true };
        }
        checkNotAborted(signal);
        const candidate = previous;
        previous = undefined;
        const scope = { cwd: fixture.worktreePath, mcpServers: [] as const };
        if (candidate && capabilities.loadSession && typeof client.loadSession === "function" &&
            isOwnedContinuation(candidate.fixture, fixture)) {
          sessionId = candidate.sessionId;
          let loaded: Record<string, unknown> | undefined;
          try { loaded = record(await client.loadSession({ ...scope, sessionId })); }
          catch { throw new Error("ACP fixture session load failed"); }
          if (!loaded || Object.hasOwn(loaded, "error") ||
              (Object.hasOwn(loaded, "sessionId") && loaded.sessionId !== sessionId)) {
            throw new Error("ACP fixture session load failed");
          }
        } else {
          let created: Record<string, unknown> | undefined;
          try { created = record(await client.newSession(scope)); }
          catch { throw new Error("ACP fixture session creation failed"); }
          if (!opaqueId(created?.sessionId) || createdSessionIds.has(created.sessionId)) {
            throw new Error("ACP fixture did not create a fresh session");
          }
          sessionId = created.sessionId;
          createdSessionIds.add(sessionId);
        }
        checkNotAborted(signal);
      } catch (error) {
        busy = false;
        throw error;
      }

      const acknowledgement = Promise.withResolvers<HarnessAcknowledgement>();
      // The result may be the only promise the caller awaits; prevent an unhandled rejection.
      void acknowledgement.promise.catch(() => {});
      let model: ModelProvenance = UNKNOWN_MODEL;
      let active = true;
      let cancel: Promise<"sent" | "failed"> | undefined;
      const acknowledge = () => acknowledgement.resolve(Object.freeze({ harnessSessionId: sessionId, model }));
      const interrupt = async (): Promise<"sent" | "unsupported" | "failed"> => {
        const sendCancel = client.cancel;
        if (!active || typeof sendCancel !== "function") return "unsupported";
        cancel ??= Promise.resolve().then(async () => {
          if (!active) return "failed";
          try {
            await sendCancel.call(client, { sessionId });
            return "sent";
          } catch { return "failed"; }
        });
        return cancel;
      };
      const abort = () => { void interrupt(); };
      signal.addEventListener("abort", abort, { once: true });
      const result = (async (): Promise<HarnessResult> => {
        try {
          const reply = record(await client.prompt({
            sessionId, prompt: [{ type: "text", text: FIXTURE_PROMPTS[fixture.fixtureKind] }],
          }, {
            sessionUpdate(notification) {
              const update = record(notification);
              if (!active || update?.sessionId !== sessionId) return;
              // Only output from the current turn is positive start evidence; history replay,
              // plan/selection updates and permission callbacks are not acknowledgements.
              const event = record(update.update);
              const content = record(event?.content);
              if (event?.sessionUpdate === "agent_message_chunk" && content?.type === "text" &&
                  typeof content.text === "string" && content.text.length > 0) acknowledge();
            },
            executionModelObserved(observation) {
              const event = record(observation);
              if (!active || event?.sessionId !== sessionId || !opaqueId(event.modelId)) return;
              model = Object.freeze({ kind: "attested", source: "harness_protocol", modelId: event.modelId,
                ...(opaqueId(event.providerId) ? { providerId: event.providerId } : {}) });
            },
          }));
          if (reply?.stopReason === "end_turn") {
            acknowledge(); // An accepted, completed prompt response is positive evidence even with no chunks.
            // A concurrent cancellation may still be on its way to this session. Never reuse it.
            if (!cancel && !signal.aborted) previous = { fixture, sessionId };
            return { status: "completed", model };
          }
          if (reply?.stopReason === "cancelled") return { status: "interrupted", model };
          return { status: "failed", model };
        } catch {
          return { status: "failed", model };
        } finally {
          active = false;
          signal.removeEventListener("abort", abort);
          acknowledgement.reject(new Error("ACP fixture turn was not acknowledged"));
          busy = false;
        }
      })();
      return Object.freeze({ acknowledged: acknowledgement.promise, result, interrupt });
    },
  });
}

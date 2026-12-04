import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertLocalV3FixtureRevision, diffLocalV3CodexFixture, inventoryLocalV3CodexFixture, type LocalV3FixtureDiff, type LocalV3ScratchWorkspace } from "../context-pack.ts";
import type { CodexRoundBinding, SyntheticCodexAuthorizations, SyntheticCodexLedger, SyntheticCodexTurnScope } from "../codex-ledger.ts";
import { parseLocalV3ContextPack, parseLocalV3DispatchPlan } from "../local-v3.ts";
import { identifier, object, validateStdioProfile, type StdioProfile } from "./stdio.ts";

const unavailable = () => new Error("Scoped Codex protocol unavailable");
const MAX_FRAME = 256 * 1024;
const MAX_STREAM = 8 * 1024 * 1024;
type Wire = Record<string, unknown>;
type ChildOptions = { executable: string; args: readonly string[]; home: string; cwd: string };
function connect({ executable, args, home, cwd }: ChildOptions) {
  const child = spawn(executable, [...args], { cwd, shell: false, detached: false, stdio: ["pipe", "pipe", "ignore"], env: {
    HOME: home, CODEX_HOME: join(home, ".codex"), PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"),
  } });
  const closed = Promise.withResolvers<{ code: number | null }>();
  let reaped = false, ended = false, drained = false, failed = false, next = 0, bytes = 0, pending = Buffer.alloc(0);
  let observer: (msg: Wire) => void = () => {};
  let onFailure: () => void = () => {};
  const requests = new Map<number, (msg: Wire | undefined) => void>();
  function fail() {
    if (failed) return;
    failed = true;
    for (const finish of requests.values()) finish(undefined);
    requests.clear();
    onFailure();
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.on("exit", () => { reaped = true; });
  child.stdout.on("end", () => { ended = true; if (pending.length) fail(); });
  child.on("close", code => {
    drained = true;
    if (!ended || requests.size || !reaped || code !== 0) fail();
    closed.resolve({ code });
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (failed) return;
    try {
      bytes += chunk.length;
      if (bytes > MAX_STREAM) throw unavailable();
      pending = Buffer.concat([pending, chunk]);
      for (let i = pending.indexOf(10); !failed && i >= 0; i = pending.indexOf(10)) {
        if (i > MAX_FRAME) throw unavailable();
        const raw = pending.subarray(0, i);
        pending = pending.subarray(i + 1);
        const msg = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
        if (!msg || (typeof msg.method === "string" && Object.hasOwn(msg, "id"))) throw unavailable();
        if (typeof msg.method === "string") observer(msg);
        else if (typeof msg.id === "number" && Number.isSafeInteger(msg.id)) {
          const finish = requests.get(msg.id);
          if (!finish) throw unavailable();
          finish(msg);
        } else throw unavailable();
      }
      if (pending.length > MAX_FRAME) throw unavailable();
    } catch { fail(); }
  });
  function send(msg: Wire, onWrite?: () => void) {
    if (failed || drained || !child.stdin.writable) throw unavailable();
    const line = JSON.stringify(msg);
    if (Buffer.byteLength(line) > MAX_FRAME) throw unavailable();
    child.stdin.write(line + "\n", error => { if (error) fail(); else onWrite?.(); });
  }
  async function request(method: string, params: Wire, validate?: (response: Wire) => void, onWrite?: () => void): Promise<Wire> {
    const id = ++next;
    const reply = Promise.withResolvers<Wire>();
    const timer = setTimeout(fail, 3_000);
    function settle(msg: Wire | undefined) {
      clearTimeout(timer);
      requests.delete(id);
      const result = object(msg?.result);
      if (!result || !msg || Object.hasOwn(msg, "error")) { reply.reject(unavailable()); fail(); return; }
      try { validate?.(result); reply.resolve(result); } catch { reply.reject(unavailable()); fail(); }
    }
    requests.set(id, settle);
    try { send({ id, method, params }, onWrite); } catch { fail(); settle(undefined); }
    return reply.promise;
  }
  async function drain() {
    child.stdin.end();
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const result = await Promise.race([closed.promise, delay(300, null, { ref: false })]);
      if (result) return { ...result, reaped, clean: !failed };
      if (!reaped) child.kill(signal); // Only the owned direct child, not a process group.
    }
    const result = await Promise.race([closed.promise, delay(750, null, { ref: false })]);
    if (!result) {
      fail();
      child.stdout.destroy();
      child.stdin.destroy();
      return { code: null, reaped, clean: false };
    }
    return { ...result, reaped, clean: !failed };
  }
  let cleanup: ReturnType<typeof drain> | undefined;
  const close = () => cleanup ??= drain();
  return { request, close, drained: closed.promise, listen: (fn: typeof observer, fault: () => void) => { observer = fn; onFailure = fault; if (failed) fault(); },
    async initialize() {
      const result = await request("initialize", { clientInfo: { name: "align_v3", title: "Align v3", version: "1" } });
      if (typeof result.userAgent !== "string" || !result.userAgent) throw unavailable();
      send({ method: "initialized" });
    } };
}

/** Initialization only: no thread, turn, content, profile fallback, or provider call. */
export async function smokeCodexInitialize(profile: StdioProfile): Promise<void> {
  const executable = validateStdioProfile(profile, "codex");
  const rpc = connect({ executable, args: ["app-server"], home: profile.home, cwd: profile.home });
  try { await rpc.initialize(); }
  finally { const exit = await rpc.close(); if (!exit.clean) throw unavailable(); }
}

export type { CodexRoundBinding } from "../codex-ledger.ts";
type Decision = "completed" | "plan_review" | "blocked";
interface Options {
  workspace: LocalV3ScratchWorkspace;
  /** Trusted in-process fixture setup only; never expose this selector or callback to a model. */
  mock: { script: string; home: string; accountId: string };
  ledger: SyntheticCodexLedger;
  policyRevision: string;
  current: (binding: Readonly<CodexRoundBinding>) => boolean;
  authorizeFixture: (scope: SyntheticCodexTurnScope) => SyntheticCodexAuthorizations | undefined;
  budget: (binding: Readonly<CodexRoundBinding>, cumulativeTokens: number) => "continue" | "stop";
  verify: (binding: Readonly<CodexRoundBinding>, diff: LocalV3FixtureDiff) => Decision;
}

const safeItems = (value: unknown) => Array.isArray(value) && value.every(item => {
  const type = object(item)?.type;
  return type === "userMessage" || type === "agentMessage" || type === "reasoning";
});

/** Synthetic only. The stock path is initialize-only; app-server assertions, event monitoring and
 * inventory comparison are not OS containment. Real turns need independently enforced filesystem,
 * process, tools and network controls and separately reviewed provider identity, exact redaction,
 * author/consent/policy authority, one-use consumption and transfer receipts before wiring. */
export function createLiveCodexOrchestratorDriver({ workspace, mock, ledger, policyRevision, current, authorizeFixture, budget, verify }: Options) {
  const { home, script, accountId } = mock;
  function validateFixtureSetup() {
    if (!identifier(accountId) || !identifier(policyRevision) || !isAbsolute(home) || realpathSync(home) !== home ||
        dirname(script) !== home || realpathSync(script) !== script) throw unavailable();
    const temp = realpathSync(tmpdir());
    const rel = relative(temp, home);
    const overlapsScratch = [relative(home, workspace.root), relative(workspace.root, home)]
      .some(value => !value || (!isAbsolute(value) && value !== ".." && !value.startsWith("../")));
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith("../") || overlapsScratch) throw unavailable();
    const directory = lstatSync(home), source = lstatSync(script);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o7777) !== 0o700 ||
        !source.isFile() || source.uid !== directory.uid || source.nlink !== 1 || (source.mode & 0o022) || source.size > MAX_FRAME) throw unavailable();
    ledger.assertSeparateFrom(home, workspace.root);
  }
  validateFixtureSetup();
  let last: { binding: Readonly<CodexRoundBinding>; threadId: string; nextAllowed: boolean; total: number } | undefined;
  let expectedInventory = inventoryLocalV3CodexFixture(workspace);
  let busy = false, closed = false;
  return Object.freeze({
    async round(bindingValue: CodexRoundBinding, planValue: unknown, contextValue?: unknown) {
      if (busy || closed) throw unavailable();
      busy = true;
      let rpc: ReturnType<typeof connect> | undefined;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      let reserved = false;
      let round = 0;
      try {
        const binding = Object.freeze({ ...bindingValue });
        round = binding.round;
        const plan = parseLocalV3DispatchPlan(planValue);
        const context = contextValue === undefined ? undefined : parseLocalV3ContextPack(contextValue);
        validateFixtureSetup();
        assertLocalV3FixtureRevision(workspace, binding.baseSha, binding.headSha);
        const before = inventoryLocalV3CodexFixture(workspace);
        if (diffLocalV3CodexFixture(expectedInventory, before).files) throw unavailable();
        if (!Number.isSafeInteger(round) || round < 1 || round > 100 ||
            plan.workstream_id !== binding.workstreamId || (plan.executor && plan.executor !== "codex") ||
            (last ? (!last.nextAllowed || binding.round !== last.binding.round + 1 || binding.taskId !== last.binding.taskId ||
              binding.workstreamId !== last.binding.workstreamId || binding.ownerId !== last.binding.ownerId ||
              binding.plannerSessionId !== last.binding.plannerSessionId || binding.executorSessionId !== last.binding.executorSessionId ||
              binding.executorEpoch !== last.binding.executorEpoch || binding.baseSha !== last.binding.baseSha ||
              plan.task_id !== binding.taskId || plan.parent_request_id !== binding.parentRequestId || !binding.parentRequestId)
              : (round !== 1 || plan.task_id !== undefined || binding.parentRequestId !== undefined))) throw unavailable();
        if (context && (round === 1 || context.workstream_id !== binding.workstreamId || context.task_id !== binding.taskId ||
            context.dispatch_request_id !== binding.requestId || context.round !== round ||
            context.source_session_id !== binding.plannerSessionId || context.target_session_id !== binding.executorSessionId ||
            context.target_epoch !== binding.executorEpoch || context.base_sha !== binding.baseSha || context.head_sha !== binding.headSha ||
            Buffer.byteLength(JSON.stringify(context)) > 6_000)) throw unavailable();
        if (plan.steps.some(step => step.files.some(path => !before.has(path))) || context?.files.some(file => !before.has(file.path))) throw unavailable();
        // This projection is for fixtures only, not real source redaction.
        const input = JSON.stringify({ goal: plan.goal, steps: plan.steps, verify: plan.verify, references: context?.files.map(f => ({ path: f.path, op: f.op })) });
        const initialTotal = last?.total ?? 0;
        if (!current(binding) || budget(binding, initialTotal) !== "continue") throw unavailable();
        const connection = connect({ executable: process.execPath, args: [script], home, cwd: workspace.root });
        rpc = connection;
        await connection.initialize();
        const origin = last?.threadId;
        const opened = await connection.request(origin ? "thread/resume" : "thread/start", {
          ...(origin ? { threadId: origin } : {}), cwd: workspace.root, approvalPolicy: "never", sandbox: "read-only",
        });
        const returnedThreadId = identifier(object(opened.thread)?.id);
        const sandbox = object(opened.sandbox);
        if (!returnedThreadId || (origin && returnedThreadId !== origin) || opened.cwd !== workspace.root || opened.approvalPolicy !== "never" ||
            sandbox?.type !== "readOnly" || sandbox.networkAccess !== false) throw unavailable();
        const threadId = returnedThreadId;

        // Even round one binds both authorizations to the actual returned thread. Opening a fixture
        // thread sends no turn content; only after atomic one-use reservation may bytes be sent.
        const scope = Object.freeze({ binding, threadId, digest: createHash("sha256").update(input).digest("hex"),
          bytes: Buffer.byteLength(input), destination: "codex-app-server" as const, accountId, policyRevision });
        const auth = authorizeFixture(scope);
        assertLocalV3FixtureRevision(workspace, binding.baseSha, binding.headSha);
        if (diffLocalV3CodexFixture(before, inventoryLocalV3CodexFixture(workspace)).files ||
            !current(binding) || budget(binding, initialTotal) !== "continue") throw unavailable();
        ledger.reserve(scope, auth, Date.now());
        reserved = true;

        const terminal = Promise.withResolvers<void>();
        let terminalStatus: unknown, protocolFault = false, stopping = false;
        let turnId: string | undefined;
        const queued: Wire[] = [];
        let interruptSent = false, interruptAcknowledged: Promise<boolean> | undefined;
        function fault() { protocolFault = true; terminal.resolve(); }
        function stop() {
          if (stopping || !turnId) return;
          stopping = true;
          if (terminalStatus !== undefined) return; // Already terminal, but never accept the result.
          interruptAcknowledged = connection.request("turn/interrupt", { threadId, turnId }, undefined,
            () => { interruptSent = true; }).then(r => Object.keys(r).length === 0, () => false);
          abortTimer = setTimeout(fault, 1_500);
        }
        function observe(msg: Wire) {
          const p = object(msg.params);
          if (!p || p.threadId !== threadId) return;
          if (!turnId) {
            if (queued.length >= 32) fault(); else queued.push(msg);
            return;
          }
          if (msg.method === "turn/completed") {
            const turn = object(p.turn);
            if (!turn || turn.id !== turnId) return;
            if (terminalStatus !== undefined || (turn.status !== "completed" && turn.status !== "failed" && turn.status !== "interrupted") ||
                (Object.hasOwn(turn, "items") && !safeItems(turn.items))) fault();
            terminalStatus = turn.status;
            terminal.resolve();
          } else if (p.turnId === turnId) {
            if ((msg.method === "item/started" || msg.method === "item/completed") && !safeItems([p.item])) stop();
            if (msg.method === "thread/tokenUsage/updated") {
              const total = object(object(p.tokenUsage)?.total)?.totalTokens;
              if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) { fault(); stop(); return; }
              const usage = ledger.observe(round, threadId, turnId, total);
              if (budget(binding, usage.totalTokens) !== "continue") stop();
            }
          }
        }
        connection.listen(observe, fault);
        try {
          await connection.request("turn/start", { threadId, input: [{ type: "text", text: input, text_elements: [] }] }, accepted => {
            const turn = object(accepted.turn);
            const id = identifier(turn?.id);
            if (!id || turn?.status !== "inProgress" || accepted.threadId !== threadId ||
                (Object.hasOwn(turn, "items") && !safeItems(turn.items))) throw unavailable();
            ledger.accept(round, threadId, id);
            turnId = id;
            for (const msg of queued.splice(0)) observe(msg);
          });
          const timeout = new AbortController();
          try {
            const result = await Promise.race([terminal.promise, connection.drained.then(() => "closed" as const),
              delay(15_000, "timeout" as const, { signal: timeout.signal, ref: false })]);
            if (result === "closed" && terminalStatus === undefined) fault();
            if (result === "timeout") { fault(); stop(); }
          } finally { timeout.abort(); }
        } catch { fault(); }
        const exit = await connection.close();
        const acknowledged = interruptAcknowledged ? await interruptAcknowledged : false;
        const usage = ledger.finish(round, !!turnId && terminalStatus === "completed" && !stopping && !protocolFault && exit.clean);
        const blocked = () => {
          closed = true;
          return { status: "blocked" as const, threadId, turnId: turnId ?? null, diff: null, totalTokens: usage.totalTokens, usage,
            // A successful pipe write and a scoped response do not establish wider termination.
            stop: { interrupt_sent: interruptSent, interrupt_acknowledged: acknowledged, process_reaped: exit.reaped, confirmed: false as const } };
        };
        if (!usage.complete || !turnId || !current(binding)) return blocked();
        let diff: LocalV3FixtureDiff;
        try {
          assertLocalV3FixtureRevision(workspace, binding.baseSha, binding.headSha);
          const after = inventoryLocalV3CodexFixture(workspace);
          const planned = new Set(plan.steps.flatMap(step => step.files));
          for (const [file, old] of before) {
            const next = after.get(file);
            if (!planned.has(file) && (old.text !== next?.text || old.mode !== next.mode)) return blocked();
          }
          diff = diffLocalV3CodexFixture(before, after);
          expectedInventory = after;
        } catch { return blocked(); }
        const decision = verify(binding, diff);
        if (decision === "blocked") return blocked();
        last = { binding, threadId, nextAllowed: decision === "plan_review", total: usage.totalTokens };
        return { status: decision, threadId, turnId, diff, totalTokens: usage.totalTokens, usage, stop: null };
      } catch {
        if (reserved) {
          closed = true; // The consumed attempt is not retried, even if acknowledgement was lost.
          try { ledger.finish(round, false); } catch { /* reserved attempts default to incomplete */ }
        }
        throw unavailable();
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
        try { if (rpc && !(await rpc.close()).clean) closed = true; }
        finally { busy = false; }
      }
    },
  });
}

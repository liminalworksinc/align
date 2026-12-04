import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertLocalV3FixtureRevision, type LocalV3ScratchWorkspace } from "../context-pack.ts";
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
  const closed = Promise.withResolvers<{ reaped: boolean; code: number | null }>();
  let exited = false, failed = false, next = 0, bytes = 0, pending = Buffer.alloc(0);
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
  child.on("exit", () => { exited = true; });
  child.on("close", code => { closed.resolve({ reaped: exited, code }); fail(); });
  child.stdout.on("data", (chunk: Buffer) => {
    if (failed) return;
    try {
      bytes += chunk.length;
      if (bytes > MAX_STREAM) throw unavailable();
      pending = Buffer.concat([pending, chunk]);
      for (let i = pending.indexOf(10); i >= 0; i = pending.indexOf(10)) {
        if (i > MAX_FRAME) throw unavailable();
        const raw = pending.subarray(0, i);
        pending = pending.subarray(i + 1);
        const msg = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
        if (!msg || (typeof msg.method === "string" && Object.hasOwn(msg, "id"))) throw unavailable();
        if (typeof msg.method === "string") observer(msg);
        else if (typeof msg.id === "number") {
          const finish = requests.get(msg.id);
          if (!finish) throw unavailable();
          finish(msg);
        } else throw unavailable();
      }
      if (pending.length > MAX_FRAME) throw unavailable();
    } catch { fail(); }
  });
  function send(msg: Wire) {
    if (failed || !child.stdin.writable) throw unavailable();
    const line = JSON.stringify(msg);
    if (Buffer.byteLength(line) > MAX_FRAME) throw unavailable();
    child.stdin.write(line + "\n");
  }
  async function request(method: string, params: Wire, validate?: (response: Wire) => void): Promise<Wire> {
    const id = ++next;
    const reply = Promise.withResolvers<Wire>();
    const timer = setTimeout(() => settle(undefined), 3_000);
    function settle(msg: Wire | undefined) {
      clearTimeout(timer);
      requests.delete(id);
      const result = object(msg?.result);
      if (!result || !msg || Object.hasOwn(msg, "error")) { reply.reject(unavailable()); return; }
      try { validate?.(result); reply.resolve(result); } catch { reply.reject(unavailable()); }
    }
    requests.set(id, settle);
    try { send({ id, method, params }); } catch { settle(undefined); }
    return reply.promise;
  }
  let cleanup: Promise<{ reaped: boolean; code: number | null }> | undefined;
  function close() {
    cleanup ??= (async () => {
      child.stdin.end();
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const result = await Promise.race([closed.promise, delay(300, null, { ref: false })]);
        if (result) return result;
        if (!exited) child.kill(signal); // this ChildProcess only, not a numeric process group
      }
      return await Promise.race([closed.promise, delay(750, { reaped: false, code: null }, { ref: false })]);
    })();
    return cleanup;
  }
  return { request, close, listen: (fn: typeof observer, fault: () => void) => { observer = fn; onFailure = fault; if (failed) fault(); },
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
  finally { const exit = await rpc.close(); if (!exit.reaped || exit.code !== 0) throw unavailable(); }
}

export interface CodexRoundBinding {
  workstreamId: string; taskId: string; requestId: string; parentRequestId?: string;
  ownerId: string; plannerSessionId: string; executorSessionId: string; executorEpoch: number;
  round: number; baseSha: string; headSha: string;
}
type Decision = "completed" | "plan_review" | "blocked";
type Diff = { files: number; additions: number; deletions: number };
type Verified = (binding: Readonly<CodexRoundBinding>, diff: Readonly<Diff>) => Decision;
interface Options {
  workspace: LocalV3ScratchWorkspace;
  profile: StdioProfile;
  /** Trusted test setup only. There is no user/model-supplied executable selector. */
  mock?: { script: string };
  current: (binding: Readonly<CodexRoundBinding>) => boolean;
  /** Atomic one-shot operator approval for these exact bytes and binding, including the thread. */
  consumeApproval: (binding: Readonly<CodexRoundBinding>, digest: string, threadId: string | undefined) => boolean;
  /** Separate provider authorization. No stock turn path is wired by default. */
  consumeProviderGrant?: (binding: Readonly<CodexRoundBinding>, digest: string, threadId: string) => boolean;
  budget: (binding: Readonly<CodexRoundBinding>, cumulativeTokens: number) => "continue" | "stop";
  recordUsage: (usage: Readonly<{ threadId: string; turnId: string; total: number; delta: number }>) => void;
  verify: Verified;
}

function numstat(root: string): Diff {
  const out = execFileSync("/usr/bin/git", ["--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", "HEAD", "--"], {
    cwd: root, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    timeout: 2_000, maxBuffer: 256 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  const diff: Diff = { files: 0, additions: 0, deletions: 0 };
  for (const line of out.split("\0").filter(Boolean)) {
    const m = /^(\d+)\t(\d+)\t[\s\S]+$/.exec(line);
    if (!m) throw unavailable();
    diff.files++; diff.additions += Number(m[1]); diff.deletions += Number(m[2]);
    if (diff.files > 1_000 || diff.additions > 1_000_000 || diff.deletions > 1_000_000) throw unavailable();
  }
  return diff;
}

/** Dedicated owned App Server; no attaching to arbitrary sessions and no turn launch from relay content. */
export function createLiveCodexOrchestratorDriver({ workspace, profile, mock, current, consumeApproval, consumeProviderGrant, budget, recordUsage, verify }: Options) {
  const executable = validateStdioProfile(profile, "codex");
  let last: { binding: Readonly<CodexRoundBinding>; threadId: string; turnId: string; nextAllowed: boolean } | undefined;
  let cumulative = 0, busy = false, closed = false;
  return Object.freeze({
    async round(bindingValue: CodexRoundBinding, planValue: unknown, contextValue?: unknown) {
      if (busy || closed || (!mock && !consumeProviderGrant)) throw unavailable();
      busy = true;
      let rpc: ReturnType<typeof connect> | undefined;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      let started = false;
      try {
        const binding = Object.freeze({ ...bindingValue });
        const plan = parseLocalV3DispatchPlan(planValue);
        const context = contextValue === undefined ? undefined : parseLocalV3ContextPack(contextValue);
        assertLocalV3FixtureRevision(workspace, binding.baseSha, binding.headSha);
        if (!Number.isSafeInteger(binding.round) || binding.round < 1 || binding.round > 100 ||
            plan.workstream_id !== binding.workstreamId || (plan.executor && plan.executor !== "codex") ||
            (last ? (!last.nextAllowed || binding.round !== last.binding.round + 1 || binding.taskId !== last.binding.taskId ||
              binding.workstreamId !== last.binding.workstreamId || binding.ownerId !== last.binding.ownerId ||
              binding.plannerSessionId !== last.binding.plannerSessionId || binding.executorSessionId !== last.binding.executorSessionId ||
              binding.executorEpoch !== last.binding.executorEpoch || binding.baseSha !== last.binding.baseSha ||
              plan.task_id !== binding.taskId || plan.parent_request_id !== binding.parentRequestId || !binding.parentRequestId)
              : (binding.round !== 1 || plan.task_id !== undefined || binding.parentRequestId !== undefined))) throw unavailable();
        if (context && (binding.round === 1 || context.workstream_id !== binding.workstreamId || context.task_id !== binding.taskId ||
            context.dispatch_request_id !== binding.requestId || context.round !== binding.round ||
            context.source_session_id !== binding.plannerSessionId || context.target_session_id !== binding.executorSessionId ||
            context.target_epoch !== binding.executorEpoch || context.base_sha !== binding.baseSha || context.head_sha !== binding.headSha ||
            Buffer.byteLength(JSON.stringify(context)) > 6_000)) throw unavailable();
        // Prompt only after exact approval; excludes raw traces, content snippets, and idempotency keys.
        const input = JSON.stringify({ goal: plan.goal, steps: plan.steps, verify: plan.verify, references: context?.files.map(f => ({ path: f.path, op: f.op })) });
        const digest = createHash("sha256").update(input).digest("hex");
        if (!current(binding) || budget(binding, cumulative) !== "continue" || !consumeApproval(binding, digest, last?.threadId)) throw unavailable();
        const connection = connect({ executable: mock ? process.execPath : executable, args: mock ? [mock.script] : ["app-server"], home: profile.home, cwd: workspace.root });
        rpc = connection;
        started = true;
        await connection.initialize();
        const origin = last?.threadId;
        const method = origin ? "thread/resume" : "thread/start";
        const opened = await connection.request(method, { ...(origin ? { threadId: origin } : {}), cwd: workspace.root, approvalPolicy: "never", sandbox: "read-only" });
        const threadId = identifier(object(opened.thread)?.id);
        const sandbox = object(opened.sandbox);
        if (!threadId || (origin && threadId !== origin) || opened.cwd !== workspace.root || opened.approvalPolicy !== "never" ||
            sandbox?.type !== "readOnly" || sandbox.networkAccess !== false) throw unavailable();
        assertLocalV3FixtureRevision(workspace, binding.baseSha, binding.headSha);
        if (!current(binding) || budget(binding, cumulative) !== "continue" || (!mock && !consumeProviderGrant?.(binding, digest, threadId))) throw unavailable();

        const terminal = Promise.withResolvers<"completed" | "interrupted" | "failed">();
        let turnId: string | undefined;
        const queued: Wire[] = [];
        let interrupted: Promise<boolean> | undefined;
        let stopped = false;
        function stop() {
          if (interrupted || !turnId) return;
          interrupted = connection.request("turn/interrupt", { threadId, turnId }).then(r => Object.keys(r).length === 0, () => false);
          abortTimer = setTimeout(() => terminal.resolve("failed"), 1_500);
        }
        const safeItem = (value: unknown) => ["userMessage", "agentMessage", "reasoning"].includes(String(object(value)?.type));
        function observe(msg: Wire) {
          if (stopped) return;
          const p = object(msg.params);
          if (!p || p.threadId !== threadId) return;
          if (!turnId) {
            if (queued.length >= 32) terminal.resolve("failed"); else queued.push(msg);
            return;
          }
          if (msg.method === "turn/completed") {
            const turn = object(p.turn);
            if (turn?.id !== turnId) return;
            stopped = true;
            const status = turn.status;
            terminal.resolve((Array.isArray(turn.items) && !turn.items.every(safeItem)) ? "failed" :
              status === "completed" || status === "interrupted" ? status : "failed");
          } else if (p.turnId === turnId) {
            if ((msg.method === "item/started" || msg.method === "item/completed") && !safeItem(p.item)) stop();
            if (msg.method === "thread/tokenUsage/updated") {
              const total = object(object(p.tokenUsage)?.total)?.totalTokens;
              if (typeof total !== "number" || !Number.isSafeInteger(total) || total <= cumulative) return;
              const delta = total - cumulative;
              cumulative = total;
              recordUsage(Object.freeze({ threadId: threadId!, turnId, total, delta }));
              if (budget(binding, cumulative) !== "continue") stop();
            }
          }
        }
        connection.listen(observe, () => terminal.resolve("failed"));
        await connection.request("turn/start", { threadId, input: [{ type: "text", text: input, text_elements: [] }] }, accepted => {
          const turn = object(accepted.turn);
          turnId = identifier(turn?.id);
          if (!turnId || turnId === last?.turnId || turn?.status !== "inProgress" ||
              (Object.hasOwn(accepted, "threadId") && accepted.threadId !== threadId) ||
              (Array.isArray(turn.items) && !turn.items.every(safeItem))) throw unavailable();
          for (const msg of queued.splice(0)) observe(msg);
        });
        const timeout = new AbortController();
        let status: "completed" | "interrupted" | "failed";
        try { status = await Promise.race([terminal.promise, delay(15_000, "failed" as const, { signal: timeout.signal, ref: false })]); }
        finally { timeout.abort(); }
        const exit = await connection.close();
        if (interrupted || status !== "completed" || !exit.reaped || exit.code !== 0 || !current(binding)) {
          closed = true;
          return { status: "blocked" as const, threadId, turnId: turnId!, diff: null, totalTokens: cumulative,
            stop: { interrupt_sent: interrupted ? await interrupted : false, process_reaped: exit.reaped, confirmed: false } };
        }
        assertLocalV3FixtureRevision(workspace, binding.baseSha, binding.headSha);
        const diff = Object.freeze(numstat(workspace.root));
        const decision = verify(binding, diff);
        last = { binding, threadId, turnId: turnId!, nextAllowed: decision === "plan_review" };
        return { status: decision, threadId, turnId: turnId!, diff, totalTokens: cumulative, stop: null };
      } catch {
        if (started) closed = true; // no automatic retries after a possibly executed request
        throw unavailable();
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
        if (rpc) await rpc.close();
        busy = false;
      }
    },
  });
}

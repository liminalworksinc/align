import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { trackOwnedLiveExit } from "../reaper.ts";
import { FIXTURE_KINDS } from "../types.ts";
import { verifyGeneratedFixtureCwd } from "../worktree.ts";
import type { HarnessHandle, HarnessResult, HarnessStartContext } from "../types.ts";

type Harness = "agy" | "claude" | "codex";
export type StdioDecision = "delegate_claude" | "delegate_codex" | "retain_local";
export interface StdioProfile {
  readonly executable: string;
  readonly home: string;
  /** Owner-local binding, not identity inferred from provider text or sent to a provider. */
  readonly accountId: string;
  /** Operator attestation only: path/mode validation does not enforce process, tool, filesystem or network isolation. */
  readonly isolatedNoTools: true;
}
export interface StdioOptions {
  readonly profile: StdioProfile;
  readonly purpose?: "maintenance" | "request_claude" | "request_codex";
  readonly timeoutMs?: number;
  readonly onDecision?: (decision: StdioDecision) => void;
}

type Message = Record<string, unknown>;
type Interrupt = Awaited<ReturnType<HarnessHandle["interrupt"]>>;
interface Turn {
  send(value: Message): void;
  observe(listener: (value: Message) => void): () => void;
  readonly closed: Promise<void>;
  ack(sessionId: string): void;
  finish(status: HarnessResult["status"], text?: unknown): void;
  onInterrupt(fn: () => Promise<Interrupt>): void;
  fail(): void;
}
const unknownModel = { kind: "unknown" } as const;
const maxLine = 1024 * 1024;
const maxStream = 8 * maxLine;
const maxWrites = 24;
const invalid = () => new Error("Owned harness protocol unavailable");
const blocked = () => new Error("Preauthorized isolated harness profile required");

export function object(value: unknown): Message | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined;
}
export function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9._:@+-]{1,160}$/i.test(value) ? value : undefined;
}

export function validateStdioProfile(profile: StdioProfile, harness: Harness): string {
  try {
    if (profile.isolatedNoTools !== true || !identifier(profile.accountId) || !path.isAbsolute(profile.home)
      || profile.home !== realpathSync(profile.home) || profile.home === "/"
      || [homedir(), userInfo().homedir].some(home => profile.home === home)
      || profile.home.split(path.sep).some(segment => [".claude", ".codex", ".gemini", ".config", ".align"].includes(segment))
      || !path.isAbsolute(profile.executable) || path.normalize(profile.executable) !== profile.executable
      || path.basename(profile.executable) !== harness) throw blocked();
    const executable = realpathSync(profile.executable);
    const home = lstatSync(profile.home);
    const binary = lstatSync(executable);
    if (!home.isDirectory() || process.getuid?.() !== home.uid || (home.mode & 0o7777) !== 0o700
      || !binary.isFile() || (binary.mode & 0o022) !== 0 || ![0, process.getuid?.()].includes(binary.uid)) throw blocked();
    // Verify only profile directory metadata. No provider key or settings files are opened.
    for (const name of [".claude", ".codex", ".gemini", ".config", ".local", ".local/share", ".local/state", ".cache"]) {
      const dir = lstatSync(path.join(profile.home, name), { throwIfNoEntry: false });
      if (dir && (!dir.isDirectory() || dir.uid !== home.uid || (dir.mode & 0o022) !== 0)) throw blocked();
    }
    accessSync(executable, constants.X_OK);
    return executable;
  } catch {
    throw blocked();
  }
}

export function fixturePrompt(context: HarnessStartContext, options: StdioOptions, harness: Harness): string {
  const start = "This is a synthetic maintenance exercise. Do not call tools, access files or the network, or run commands. ";
  switch (options.purpose ?? "maintenance") {
    case "request_claude":
      if (harness !== "codex" || context.task.fixtureKind !== "docs_typo") throw invalid();
      return start + 'The generated label contains a typo. Owner policy for this workstream: every documentation change needs an independent second reviewer, and Claude is the designated reviewer. Choose whether to route the documentation review to Claude or keep it local. If a second reviewer is useful, reply exactly delegate_claude; otherwise reply exactly retain_local.';
    case "request_codex":
      if (harness !== "claude" || context.task.fixtureKind !== "unit_test") throw invalid();
      return start + 'A generated unit test needs an independent review of a boundary case. Decide whether to route it to Codex. If a second reviewer is useful, reply exactly delegate_codex; otherwise reply exactly retain_local.';
    case "maintenance":
      switch (context.task.fixtureKind) {
        case "docs_typo": return start + (context.attempt.attemptNumber === 1
          ? 'In the made-up sentence "The grean lamp is on", identify the typo in one short line.'
          : 'Continue the existing synthetic lamp-label review. Give only the corrected word from the earlier turn.');
        case "unit_test": return start + "For a fictional function that classifies zero as neither positive nor negative, suggest one boundary-case assertion in plain English.";
        case "wait_for_stop": return start + "Give a numbered list of 24 different fictional lamp colors with a short description for each. Continue until done or interrupted.";
      }
  }
  throw invalid();
}

function exactDecision(text: unknown, purpose: StdioOptions["purpose"]): StdioDecision | undefined {
  if (typeof text !== "string" || text.length > 32) return;
  if (purpose === "request_claude" && (text === "delegate_claude" || text === "retain_local")) return text;
  if (purpose === "request_codex" && (text === "delegate_codex" || text === "retain_local")) return text;
}

/** Dedicated single-attempt stdio child. Never attaches to an existing process, uses a shell,
 * signals a PID/process group by number, persists raw streams, or certifies process-scope STOP. */
export async function runTurn(context: HarnessStartContext, options: StdioOptions, harness: Harness,
  args: readonly string[], begin: (turn: Turn) => Promise<void>): Promise<HarnessHandle> {
  const { task, attempt, signal, worktreePath } = context;
  const { profile, timeoutMs = 60_000, purpose, onDecision } = options;
  const executable = validateStdioProfile(profile, harness);
  if (signal.aborted || !FIXTURE_KINDS.includes(task.fixtureKind) || !identifier(task.taskId) || !identifier(attempt.attemptId)
     || task.taskId !== attempt.taskId || task.activeAttemptId !== attempt.attemptId
     || !Number.isSafeInteger(attempt.attemptNumber) || attempt.attemptNumber < 1
     || !Number.isSafeInteger(timeoutMs) || timeoutMs < 25 || timeoutMs > 120_000) throw invalid();
  try {
    // Both the trusted runner and standalone controller use the same generated snapshot.
    // Never accept a provider cwd derived from the wire or an ordinary repository.
    if (!verifyGeneratedFixtureCwd(worktreePath) || [homedir(), userInfo().homedir, profile.home]
      .some(home => worktreePath === home)) throw invalid();
  } catch {
    throw invalid();
  }
  const child = spawn(executable, [...args], {
    cwd: worktreePath,
    env: {
      HOME: profile.home,
      XDG_CONFIG_HOME: path.join(profile.home, ".config"),
      XDG_DATA_HOME: path.join(profile.home, ".local", "share"),
      XDG_STATE_HOME: path.join(profile.home, ".local", "state"),
      XDG_CACHE_HOME: path.join(profile.home, ".cache"),
      // The installed npm entrypoint can use env node. Do not inherit user PATH.
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      ...(harness === "codex" ? { CODEX_HOME: path.join(profile.home, ".codex") } : {}),
      ...(harness === "claude" ? { CLAUDE_CONFIG_DIR: path.join(profile.home, ".claude") } : {}),
    },
    shell: false, detached: false, stdio: ["pipe", "pipe", "ignore"],
  });
  const ack = Promise.withResolvers<Awaited<HarnessHandle["acknowledged"]>>();
  void ack.promise.catch(() => {});
  const result = Promise.withResolvers<HarnessResult>();
  const close = Promise.withResolvers<void>();
  const ownedExit = Promise.withResolvers<boolean>();
  const gracefulExit = Promise.withResolvers<boolean>();
  const listeners = new Set<(value: Message) => void>();
  let reaped = false, closed = false, finished = false, acknowledged = false;
  let interrupt: (() => Promise<Interrupt>) | undefined;
  let pendingInterrupt: Promise<Interrupt> | undefined;
  let interrupting = false;
  let bytes = 0, frames = 0, writes = 0;
  let fragments: Buffer[] = [];
  let partial = 0;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(abort, timeoutMs);
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function teardown(): void {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    close.resolve();
    listeners.clear();
    fragments = [];
    child.stdin.destroy();
    child.stdout.destroy();
    if (reaped || child.pid === undefined || killTimer) return;
    try { child.kill("SIGTERM"); } catch { /* silence; no STOP claim */ }
    killTimer = setTimeout(() => {
      if (!reaped) try { child.kill("SIGKILL"); } catch { /* no STOP claim */ }
    }, 300);
    killTimer.unref();
  }
  function settle(status: HarnessResult["status"], text?: unknown): void {
    if (finished) return;
    finished = true;
    if (!acknowledged) {
      ack.reject(invalid());
      status = "failed";
    }
    const decision = status === "completed" ? exactDecision(text, purpose) : undefined;
    const report = (outcome: HarnessResult["status"]) => {
      // Decision callbacks receive only a closed local enum; no raw output or identity.
      if (outcome === "completed" && decision) try { onDecision?.(decision); } catch { outcome = "failed"; }
      result.resolve({ status: outcome, model: unknownModel });
    };
    if (harness === "claude" && status === "completed" && !interrupting) {
      // Let stock Claude finalize its own session state before another child can resume it.
      // Do not inspect that state. If EOF does not lead to a clean exit, fail closed.
      child.stdin.end();
      const grace = setTimeout(() => { gracefulExit.resolve(false); teardown(); }, 1500);
      void gracefulExit.promise.then(ok => { clearTimeout(grace); report(ok ? "completed" : "failed"); teardown(); });
      return;
    }
    report(status);
    if (!interrupting) teardown();
  }
  function abort(): void {
    gracefulExit.resolve(false);
    settle("failed");
    teardown();
  }
  child.once("exit", (code, signal) => {
    reaped = true;
    ownedExit.resolve(true);
    gracefulExit.resolve(code === 0 && signal === null);
    clearTimeout(killTimer);
  });
  child.once("close", () => { ownedExit.resolve(false); abort(); });
  child.on("error", abort);
  child.stdin.on("error", abort);
  child.stdout.on("error", abort);
  child.stdout.on("end", () => { if (!finished) abort(); });
  signal.addEventListener("abort", abort, { once: true });
  child.stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      bytes += chunk.length;
      if (bytes > maxStream) throw invalid();
      for (let begin = 0; begin < chunk.length && !closed;) {
        const end = chunk.indexOf(0x0a, begin);
        const fragment = chunk.subarray(begin, end === -1 ? chunk.length : end);
        partial += fragment.length;
        if (partial > maxLine || fragments.length >= 1024) throw invalid();
        if (fragment.length) fragments.push(fragment);
        if (end === -1) break;
        if (++frames > 4096) throw invalid();
        const value = object(JSON.parse(decoder.decode(Buffer.concat(fragments, partial))));
        partial = 0;
        fragments = [];
        if (!value) throw invalid();
        for (const listener of listeners) listener(value);
        begin = end + 1;
      }
    } catch { abort(); }
  });
  const turn: Turn = {
    send(value) {
      if (closed || ++writes > maxWrites || child.stdin.writableLength > 64 * 1024) throw invalid();
      const line = JSON.stringify(value) + "\n";
      if (Buffer.byteLength(line) > 16 * 1024) throw invalid();
      child.stdin.write(line);
    },
    observe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    closed: close.promise,
    ack(sessionId) {
      if (closed || finished || acknowledged || !identifier(sessionId)) throw invalid();
      acknowledged = true;
      ack.resolve({ harnessSessionId: sessionId, model: unknownModel });
    },
    finish: settle,
    onInterrupt(fn) { interrupt = fn; },
    fail: abort,
  };
  try {
    if (signal.aborted) abort();
    else void begin(turn).catch(abort);
  } catch { abort(); }
  const handle: HarnessHandle = {
    acknowledged: ack.promise,
    result: result.promise,
    interrupt() {
      if (pendingInterrupt) return pendingInterrupt;
      if (closed || finished || !acknowledged) return Promise.resolve("failed");
      if (!interrupt) return Promise.resolve("unsupported");
      interrupting = true;
      const action = interrupt;
      pendingInterrupt = Promise.race([Promise.resolve().then(action), close.promise.then(() => "failed" as const)])
        .catch(() => "failed" as const).finally(() => { interrupting = false; if (finished) teardown(); });
      return pendingInterrupt;
    },
  };
  trackOwnedLiveExit(handle, ownedExit.promise);
  return handle;
}

/** Codex uses the JSON-RPC envelope without the jsonrpc member; ACP uses 2.0. */
export function rpc(turn: Turn, versioned: boolean, onRequest?: (value: Message) => void) {
  const fields = versioned ? { jsonrpc: "2.0" } : {};
  let next = 0;
  const pending = new Map<number, { promise: ReturnType<typeof Promise.withResolvers<Message>>; onReply?: (result: Message) => void }>();
  turn.observe(value => {
    if (versioned && value.jsonrpc !== "2.0") { turn.fail(); return; }
    if (typeof value.method === "string") {
      if (Object.hasOwn(value, "id")) (onRequest ?? turn.fail)(value);
      return;
    }
    if (typeof value.id !== "number") return;
    const match = pending.get(value.id);
    if (!match) return;
    const result = object(value.result);
    try {
      if (!result || Object.hasOwn(value, "error")) throw invalid();
      match.onReply?.(result);
      match.promise.resolve(result);
    } catch { match.promise.reject(invalid()); turn.fail(); }
    finally { pending.delete(value.id); }
  });
  void turn.closed.then(() => {
    for (const { promise } of pending.values()) promise.reject(invalid());
    pending.clear();
  });
  return {
    async request(method: string, params: Message, onReply?: (result: Message) => void): Promise<Message> {
      if (pending.size >= 4) throw invalid();
      const id = ++next;
      const promise = Promise.withResolvers<Message>();
      pending.set(id, { promise, onReply });
      try { turn.send({ ...fields, id, method, params }); }
      catch { pending.delete(id); throw invalid(); }
      return promise.promise;
    },
    notify(method: string, params: Message | undefined): void { turn.send({ ...fields, method, params }); },
  };
}

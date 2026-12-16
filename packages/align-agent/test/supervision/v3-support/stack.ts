// TEST SUPPORT. A complete v3 runtime in a temporary Align home, with a software approval key that answers from a
// script and an in-process transport that answers from a queue. Nothing here reaches a network, a real Align home or
// a real repository: every repository is synthetic and lives in a temporary directory.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executorArgv } from "../../../src/supervision/v3/executor.ts";
import { OPENAI_HOST, OPENAI_PATH, TEST_MODEL } from "../../../src/supervision/v3/config.ts";
import { Runner } from "../../../src/supervision/v3/runner.ts";
import { createRuntime, pausedSince, resume } from "../../../src/supervision/v3/runtime.ts";
import type { V3Runtime } from "../../../src/supervision/v3/runtime.ts";
import { mockTransport } from "../../../src/supervision/v3/transport.ts";
import type { MockReply, MockTransport } from "../../../src/supervision/v3/transport.ts";
import type { Transport, V3Config, V3Limits } from "../../../src/supervision/v3/types.ts";
import { mustEnroll, softwareHelper } from "./software-helper.ts";
import type { SoftwareHelper } from "./software-helper.ts";

// Git must not read the developer's own configuration, and snapshot code takes its git environment from process.env.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

export interface SyntheticRepo {
  readonly root: string;
  git(...args: string[]): string;
  write(rel: string, text: string): void;
  read(rel: string): string;
  exists(rel: string): boolean;
}

/** A synthetic repository with one commit holding `files`. */
export function syntheticRepo(parent: string, files: Record<string, string>): SyntheticRepo {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, "repo-")));
  const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { env: process.env, encoding: "utf8" }).trim();
  const write = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Synthetic Tester");
  git("config", "user.email", "synthetic@example.invalid");
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  git("add", "-A");
  git("commit", "-q", "-m", "Synthetic first commit");
  return {
    root, git, write,
    read: rel => fs.readFileSync(path.join(root, rel), "utf8"),
    exists: rel => fs.existsSync(path.join(root, rel)),
  };
}

/** A completed Responses API body with one assistant message. */
export function textReply(text: string, usage = { input_tokens: 100, output_tokens: 20 }): MockReply {
  return {
    kind: "response", status: 200,
    body: JSON.stringify({
      object: "response", status: "completed", error: null,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], usage,
    }),
  };
}

/** A reply whose side effect happens after the request was written, while the provider is "answering". */
export function lateReply(reply: MockReply, whileAnswering: () => void): MockReply {
  if (reply.kind !== "response") throw new Error("test setup: only a response can arrive late");
  const body = reply.body;
  return { kind: "response", status: reply.status, body: () => { whileAnswering(); return typeof body === "function" ? body() : body; } };
}

/** A completed Responses API body that calls one tool. */
export function toolReply(name: string, args: unknown, id = `call_${Math.random().toString(16).slice(2, 10)}`): MockReply {
  return {
    kind: "response", status: 200,
    body: JSON.stringify({
      object: "response", status: "completed", error: null,
      output: [
        { type: "reasoning", id: `rs_${id}`, encrypted_content: "opaque", summary: [] },
        { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) },
      ],
      usage: { input_tokens: 200, output_tokens: 30 },
    }),
  };
}

export interface Stack {
  readonly rt: V3Runtime;
  readonly home: string;
  readonly scratch: string;
  readonly helper: SoftwareHelper;
  readonly transport: MockTransport;
  /** Replies the transport gives, in order. With an empty queue it answers a plain review text. */
  readonly replies: (MockReply | ((body: Buffer) => MockReply))[];
  readonly notifications: { title: string; text: string }[];
  /** Add to move the clock forward. */
  readonly clock: { skewMs: number };
  /**
   * The provider key the in-process transport says it is sending with, as a fingerprint. Null: the key the runtime
   * reads at that moment, as the real transport does. Set it to act as a key that was replaced after a request began.
   */
  readonly wire: { keyId: string | null };
  /** Write a synthetic provider key file into this stack's home, as `align v3 on` does. Never a real key. */
  setKey(text: string): void;
  /** Every request body sent so far, parsed. */
  sentJson(): Record<string, unknown>[];
}

export interface StackOptions {
  readonly limits?: Partial<V3Limits>;
  readonly enrolled?: boolean;
  /** Run change tools as a plain local process in a temporary directory. See Launch in runner.ts. */
  readonly localRunner?: boolean;
  readonly model?: string;
  /** Use this transport instead of the in-process one. Only the opt-in live test passes a real one. */
  readonly transport?: Transport;
}

const runners: Runner[] = [];
const runtimes: V3Runtime[] = [];
/** Stop every tool process the stacks of this test file started. Call it from `after`, or the test run never ends. */
export function stopStacks(): void {
  for (const runner of runners.splice(0)) runner.stopAll();
  for (const rt of runtimes.splice(0)) { try { rt.stopRunner(); } catch { /* nothing was started */ } }
}

export async function makeStack(scratch: string, options: StackOptions = {}): Promise<Stack> {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "home-")));
  const env: NodeJS.ProcessEnv = { ...process.env, ALIGN_HOME: base, ALIGN_V3: "1", ALIGN_OPENAI_MODEL: options.model ?? TEST_MODEL };
  delete env.ALIGN_OPENAI_API_KEY;
  delete env.ALIGN_OPENAI_MAX_USD_PER_DAY;
  const clock = { skewMs: 0 };
  const now = (): number => Date.now() + clock.skewMs;
  const helper = softwareHelper(now);
  const replies: Stack["replies"] = [];
  const wire: Stack["wire"] = { keyId: null };
  let configuredKey: () => string | null = () => null;
  const transport = mockTransport(body => {
    const next = replies.shift();
    if (next === undefined) return textReply("Looks fine.");
    return typeof next === "function" ? next(body) : next;
  }, { host: OPENAI_HOST, path: OPENAI_PATH, keyId: () => wire.keyId ?? configuredKey() ?? "no-key" });
  const notifications: Stack["notifications"] = [];
  let runner: Runner | undefined;
  if (options.localRunner) {
    const work = path.join(base, "work");
    let n = 0;
    runner = new Runner({ docker: "unused", host: null, image: "unused", memoryMb: 0, cpus: 0, pids: 0, workMb: 0, home: path.join(base, "v3") }, () => {
      const root = path.join(work, String(n++));
      fs.mkdirSync(root, { recursive: true });
      const [, ...args] = executorArgv();
      return { command: process.execPath, args, env: { PATH: process.env.PATH ?? "", ALIGN_EXECUTOR_ROOT: root } };
    });
    runners.push(runner);
  }
  const rt = createRuntime({
    env, now, helper, transport: options.transport ?? transport, runner, recover: true,
    notify: (title, text) => { notifications.push({ title, text }); },
    configure: (cfg: V3Config): V3Config => Object.freeze({ ...cfg, limits: Object.freeze({ ...cfg.limits, ...options.limits }) }),
  });
  runtimes.push(rt);
  configuredKey = rt.keyId;
  if (options.enrolled !== false) await mustEnroll(rt.db, rt.cfg, helper);
  return {
    rt, home: rt.cfg.home, scratch, helper, transport, replies, notifications, clock, wire,
    setKey: text => {
      if (!text.startsWith("synthetic-")) throw new Error("test setup: a provider key in a test starts with synthetic-");
      fs.writeFileSync(path.join(rt.cfg.home, "openai.key"), `${text}\n`, { mode: 0o600 });
    },
    sentJson: () => transport.sent.map(body => JSON.parse(body.toString("utf8")) as Record<string, unknown>),
  };
}

/**
 * End a pause the way `align v3 resume` does once the person has approved in the window. A test that is about the
 * window itself runs the command instead.
 */
export function endPause(cfg: V3Config): void {
  const since = pausedSince(cfg);
  if (since !== null && !resume(cfg, since)) throw new Error("test setup: the pause did not end");
}

export function scratchDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Every exact-bytes blob Align stored, as text. Used to prove a planted secret is nowhere in what was recorded. */
export function storedBlobs(home: string): string[] {
  const dir = path.join(home, "blobs");
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(dir);
  return out;
}

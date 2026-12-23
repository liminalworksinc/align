// Fake outside-world ports for Mission Control tests (PLAN PR 5 tasks 4 and 5): GitHub, Google Cloud and the desktop
// notifier, a recording ExecPort, and for the watchdog worker a fake wake port, a fake process check and a stand-in
// for align-d's timers. Every repository, machine, zone, project, title and log line a test puts in them is
// SYNTHETIC. Nothing here starts a program, opens a connection or sets a real timer: a fake answers from its script
// and records what it was asked.
//
// The port types come from the real modules (type-only imports, erased when the tests run), so a fake cannot drift
// from the port it stands in for.
import type { DatabaseSync } from "node:sqlite";
import type { WakeDeps } from "../../../src/supervision/engine/wake.ts";
import type { CloudPort, CloudSpec, CloudState } from "../../../src/supervision/platform/gcloud.ts";
import type { GhChecks, GhPull, GhResult, GhRun, GithubPort } from "../../../src/supervision/platform/gh.ts";
import type { NotifyPort } from "../../../src/supervision/platform/notify.ts";
import type { MissionControlCtx, MissionControlPorts } from "../../../src/supervision/workers/watchdog.ts";
import { fakeExec, type ExecCall, type ExecOpts, type ExecResult, type ExecScript, type FakeExec } from "./fixtures.ts";

export { fakeExec };
export type { ExecCall, ExecOpts, ExecResult, ExecScript, FakeExec };

/** "file arg1 arg2" for each recorded call, in order. */
export function execLines(calls: readonly ExecCall[]): string[] {
  return calls.map((c) => [c.file, ...c.args].join(" "));
}

/**
 * A recording ExecPort (the fixtures.ts fakeExec shape) scripted by how a command line starts: the first route whose
 * key the line starts with answers. An unrouted call returns code 127 like fakeExec, so a port reads it as "not
 * installed". Example: routedExec({ "gh api repos/sample-org/demo-repo/pulls/12": { stdout: "{...}" } }).
 */
export function routedExec(routes: Record<string, Partial<ExecResult> | ((call: { file: string; args: string[]; opts: ExecOpts }) => Partial<ExecResult>)>): FakeExec {
  const keys = Object.keys(routes).sort((a, b) => b.length - a.length);
  return fakeExec((call) => {
    const line = [call.file, ...call.args].join(" ");
    const key = keys.find((k) => line === k || line.startsWith(k));
    if (key === undefined) return undefined;
    const hit = routes[key];
    return typeof hit === "function" ? hit(call) : hit;
  });
}

type Answer<A extends unknown[], R> = R | ((...args: A) => R | Promise<R>);
const answer = async <A extends unknown[], R>(a: Answer<A, R> | undefined, args: A, missing: R): Promise<R> =>
  a === undefined ? missing : typeof a === "function" ? (a as (...x: A) => R | Promise<R>)(...args) : a;

export interface GithubScript {
  pull?: Answer<[repo: string, pr: number], GhResult<GhPull>>;
  checks?: Answer<[repo: string, sha: string], GhResult<GhChecks>>;
  run?: Answer<[repo: string, run_id: number], GhResult<GhRun>>;
  failedLogTail?: Answer<[repo: string, run_id: number, lines: number], GhResult<string>>;
  whoRepo?: Answer<[cwd: string], GhResult<string>>;
}
export interface FakeGithub extends GithubPort {
  /** Every question asked, in order. */
  readonly calls: { method: keyof GithubPort; args: unknown[] }[];
  /** Replace part of the script (a later pass of a test sees a new state). */
  set(next: GithubScript): void;
}

/** The answer of a fake GitHub method that has no script: an error a test cannot mistake for a real state. */
export const FAKE_GH_UNSCRIPTED = "fakeGithub: no scripted answer";

/** A GithubPort that answers from `script` (a value, or a function of the arguments) and records every call. */
export function fakeGithub(script: GithubScript = {}): FakeGithub {
  const calls: FakeGithub["calls"] = [];
  let s: GithubScript = { ...script };
  const missing = <T>(): GhResult<T> => ({ ok: false, reason: "error", note: FAKE_GH_UNSCRIPTED });
  return {
    calls,
    set(next) {
      s = { ...s, ...next };
    },
    pull(repo, pr) {
      calls.push({ method: "pull", args: [repo, pr] });
      return answer(s.pull, [repo, pr], missing<GhPull>());
    },
    checks(repo, sha) {
      calls.push({ method: "checks", args: [repo, sha] });
      return answer(s.checks, [repo, sha], missing<GhChecks>());
    },
    run(repo, run_id) {
      calls.push({ method: "run", args: [repo, run_id] });
      return answer(s.run, [repo, run_id], missing<GhRun>());
    },
    failedLogTail(repo, run_id, lines) {
      calls.push({ method: "failedLogTail", args: [repo, run_id, lines] });
      return answer(s.failedLogTail, [repo, run_id, lines], missing<string>());
    },
    whoRepo(cwd) {
      calls.push({ method: "whoRepo", args: [cwd] });
      return answer(s.whoRepo, [cwd], missing<string>());
    },
  };
}

export interface FakeCloud extends CloudPort {
  /** Every machine asked about, in order. */
  readonly calls: CloudSpec[];
  set(next: Answer<[spec: CloudSpec], CloudState>): void;
}

/** A CloudPort that answers from `script` (a state, or a function of the spec; default TERMINATED) and records every call. */
export function fakeCloud(script: Answer<[spec: CloudSpec], CloudState> = { ok: true, state: "TERMINATED", created_at_ms: null }): FakeCloud {
  const calls: CloudSpec[] = [];
  let s = script;
  return {
    calls,
    set(next) {
      s = next;
    },
    state(spec) {
      calls.push({ ...spec });
      return answer(s, [spec], { ok: false, reason: "error", note: "fakeCloud: no scripted answer" } as CloudState);
    },
  };
}

export interface FakeNotify extends NotifyPort {
  /** Every banner shown, in order. */
  readonly shown: { title: string; body: string; severity: "high" | "medium" | "low" }[];
}

/**
 * A NotifyPort that shows nothing. `ok: false` makes every banner fail with a fixed note; `available: false` models a
 * machine with no notifier; `result` decides per banner.
 */
export function fakeNotify(o: {
  name?: NotifyPort["name"];
  available?: boolean;
  ok?: boolean;
  result?: (title: string, body: string, severity: "high" | "medium" | "low") => { ok: boolean; note: string };
} = {}): FakeNotify {
  const shown: FakeNotify["shown"] = [];
  return {
    name: o.name ?? "osascript",
    shown,
    available: () => o.available ?? true,
    async show(title, body, severity) {
      shown.push({ title, body, severity });
      if (o.result) return o.result(title, body, severity);
      return o.ok === false ? { ok: false, note: "The notifier failed (synthetic)." } : { ok: true, note: "Shown (synthetic)." };
    },
  };
}

export interface FakeWake {
  deps: WakeDeps;
  /** Every program the wake port was asked to run or start, in order ("codex queue ...", "claude agents --json"). */
  readonly runs: { cmd: string; args: string[] }[];
  readonly posts: { url: string; body: unknown }[];
}

/**
 * A WakeDeps that runs nothing: every command "succeeds" with empty output unless `run` says otherwise, and each call
 * is recorded. `onCall` runs before a call answers, so a test can look at the ledger at the moment of a push.
 */
export function fakeWake(o: {
  now?: () => number;
  run?: (cmd: string, args: string[]) => { code: number; stdout: string; stderr: string } | undefined;
  onCall?: (cmd: string, args: string[]) => void;
} = {}): FakeWake {
  const runs: FakeWake["runs"] = [];
  const posts: FakeWake["posts"] = [];
  const deps: WakeDeps = {
    env: {},
    async run(cmd, args) {
      runs.push({ cmd, args: [...args] });
      o.onCall?.(cmd, args);
      return o.run?.(cmd, args) ?? { code: 0, stdout: "", stderr: "" };
    },
    async start(cmd, args) {
      runs.push({ cmd, args: [...args] });
      o.onCall?.(cmd, args);
      return { ok: true, note: "running" };
    },
    async post(url, body) {
      posts.push({ url, body });
      return { status: 200 };
    },
    ...(o.now ? { now: o.now } : {}),
  };
  return { deps, runs, posts };
}

export interface FakeKill {
  (pid: number, signal: 0): true;
  /** Every pid asked about, in order. */
  readonly calls: number[];
  /** Processes that have exited (ESRCH) and processes of another user (EPERM). Change them between passes. */
  readonly gone: Set<number>;
  readonly denied: Set<number>;
}

/** The `process.kill(pid, 0)` check with no process behind it: throws ESRCH for a pid in `gone`, EPERM for one in `denied`. */
export function fakeKill(o: { gone?: number[]; denied?: number[] } = {}): FakeKill {
  const calls: number[] = [];
  const gone = new Set(o.gone ?? []);
  const denied = new Set(o.denied ?? []);
  const kill = ((pid: number, signal: 0): true => {
    if (signal !== 0) throw new Error("fakeKill: only signal 0 (the existence check) is allowed");
    calls.push(pid);
    if (gone.has(pid)) throw Object.assign(new Error("kill ESRCH (synthetic)"), { code: "ESRCH" });
    if (denied.has(pid)) throw Object.assign(new Error("kill EPERM (synthetic)"), { code: "EPERM" });
    return true;
  }) as FakeKill;
  return Object.assign(kill, { calls, gone, denied });
}

export interface FakeDaemon {
  /** The worker context: the daemon's `every` and `track` without real timers. Fields may be reassigned by a test. */
  ctx: MissionControlCtx;
  /** The timers the worker registered, in order. Nothing fires until tick() is called. */
  readonly timers: { ms: number; name: string; fn: () => void }[];
  /** Work handed to track() that has not settled yet. */
  readonly inflight: Set<Promise<unknown>>;
  /** Run every registered timer named `name` once, as the daemon's interval would. */
  tick(name: string): void;
  /** Wait until nothing tracked is in flight (work that starts more work included). */
  settle(): Promise<void>;
  /** What the daemon's close() does first: from now on isStopped() is true. */
  stop(): void;
}

/** A stand-in for the parts of align-d the Mission Control worker is given. Sets no timer and starts nothing. */
export function fakeDaemon(db: DatabaseSync, home: string, over: Partial<MissionControlCtx> = {}): FakeDaemon {
  const timers: FakeDaemon["timers"] = [];
  const inflight = new Set<Promise<unknown>>();
  let stopped = false;
  const ctx: MissionControlCtx = {
    db,
    home,
    wake: null,
    steering: false,
    verifier: { current: null },
    every: (ms, fn, name) => {
      timers.push({ ms, name, fn });
    },
    track: <T>(p: Promise<T>): Promise<T> => {
      inflight.add(p);
      p.finally(() => inflight.delete(p)).catch(() => {});
      return p;
    },
    isStopped: () => stopped,
    ...over,
  };
  return {
    ctx,
    timers,
    inflight,
    tick(name) {
      for (const t of timers) if (t.name === name) t.fn();
    },
    async settle() {
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
    stop() {
      stopped = true;
    },
  };
}

/** Ports with every outside door closed (no notifier, no GitHub, no cloud, no dispatch) unless a test opens one. */
export function fakePorts(over: Partial<MissionControlPorts> = {}): MissionControlPorts {
  return { platform: "linux", env: {}, notify: null, github: null, cloud: null, dispatch: null, kill: fakeKill(), ...over };
}

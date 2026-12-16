// Supervisor for the sealed container that runs change tools. The container has no network, no host mounts, a
// read-only root, no capabilities and a non-root user. Its work directory is a memory filesystem that dies with it.
// The daemon speaks first and the container only answers. Everything it returns is untrusted data.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_FRAME_BYTES, WORK_DIR, executorArgv } from "./executor.ts";
import { V3Refusal } from "./types.ts";

/** Pinned by digest. The executor needs only `node` and a POSIX shell. */
export const DEFAULT_RUNNER_IMAGE = "node@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54";
const UNPRIVILEGED = "65534:65534";
const START_TIMEOUT_MS = 30_000;
const DOCKER_TIMEOUT_MS = 20_000;

export interface RunnerConfig {
  /** Absolute path of the docker CLI. */
  readonly docker: string;
  /** DOCKER_HOST value, or null for the CLI default. */
  readonly host: string | null;
  /** Image reference. Must be pinned by digest. */
  readonly image: string;
  readonly memoryMb: number;
  readonly cpus: number;
  readonly pids: number;
  readonly workMb: number;
  /** Align v3 home. Containers are labelled with it so one home never stops another home's containers. */
  readonly home: string;
}

const SOCKETS = [".colima/default/docker.sock", ".docker/run/docker.sock", ".orbstack/run/docker.sock", ".rd/docker.sock"];
const DOCKER_PATHS = ["/opt/homebrew/bin/docker", "/usr/local/bin/docker", "/usr/bin/docker"];

function isSocket(file: string): boolean {
  try { return fs.statSync(file).isSocket(); } catch { return false; }
}

/** The first reachable container runtime socket, as a DOCKER_HOST value. */
export function findDockerHost(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ALIGN_V3_DOCKER_HOST || env.DOCKER_HOST;
  if (explicit) return explicit;
  for (const rel of SOCKETS) {
    const file = path.join(os.homedir(), rel);
    if (isSocket(file)) return `unix://${file}`;
  }
  return isSocket("/var/run/docker.sock") ? "unix:///var/run/docker.sock" : null;
}

/**
 * True when the container program reaches its runtime through a socket file on this machine. The program runs with a
 * private, empty configuration (see dockerEnv), so it has no contexts and the only address it uses is DOCKER_HOST.
 * That must be a unix:// socket path, or absent, which means the program's own default, unix:///var/run/docker.sock.
 * Colima, Docker Desktop, OrbStack and Rancher Desktop all serve such a socket. tcp://, ssh:// and every other kind of
 * address can reach another machine, and the container is sent the repository.
 */
export function hostIsLocal(host: string | null): boolean {
  if (host === null) return true;
  return host.startsWith("unix://") && path.isAbsolute(host.slice("unix://".length));
}

/** The container program: the one named, then one on PATH, then the usual places it is installed (`usual`). */
export function findDockerCli(env: NodeJS.ProcessEnv = process.env, usual: readonly string[] = DOCKER_PATHS): string | null {
  const candidates = [env.ALIGN_V3_DOCKER, ...(env.PATH ?? "").split(path.delimiter).map(dir => dir && path.join(dir, "docker")), ...usual];
  for (const file of candidates) {
    if (!file || !path.isAbsolute(file)) continue;
    try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next */ }
  }
  return null;
}

interface SavedRunner { docker?: string; host?: string; image?: string; memoryMb?: number; cpus?: number }

/** Runner settings from `<home>/config.json` and the environment. Null when no container runtime is available. */
export function loadRunnerConfig(home: string, env: NodeJS.ProcessEnv = process.env, usual: readonly string[] = DOCKER_PATHS): RunnerConfig | null {
  let saved: SavedRunner = {};
  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")) as { runner?: SavedRunner };
    if (value && typeof value.runner === "object" && value.runner) saved = value.runner;
  } catch { /* defaults */ }
  const docker = env.ALIGN_V3_DOCKER || saved.docker || findDockerCli(env, usual);
  const host = env.ALIGN_V3_DOCKER_HOST || saved.host || findDockerHost(env);
  if (!docker) return null;
  const image = env.ALIGN_V3_RUNNER_IMAGE || saved.image || DEFAULT_RUNNER_IMAGE;
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new V3Refusal("runner_unavailable", "The container image must be pinned by digest.", "Set the image as name@sha256:<digest> and run `align on` again.");
  }
  return Object.freeze({
    docker, host: host ?? null, image, home,
    memoryMb: Number.isSafeInteger(saved.memoryMb) && saved.memoryMb! >= 128 ? saved.memoryMb! : 1024,
    cpus: typeof saved.cpus === "number" && saved.cpus > 0 ? saved.cpus : 2,
    pids: 256, workMb: 512,
  });
}

const homeLabel = (home: string): string => createHash("sha256").update(home).digest("hex").slice(0, 16);

/** The exact `docker run` flags. Exported so a test can assert the seal without starting anything. */
export function sealFlags(cfg: RunnerConfig, name: string): string[] {
  const [uid, gid] = UNPRIVILEGED.split(":");
  return [
    "run", "--interactive", "--rm", "--pull", "never", "--name", name,
    "--label", `align.v3.home=${homeLabel(cfg.home)}`,
    "--network", "none",
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--user", UNPRIVILEGED,
    "--pids-limit", String(cfg.pids),
    "--memory", `${cfg.memoryMb}m`, "--memory-swap", `${cfg.memoryMb}m`,
    "--cpus", String(cfg.cpus),
    "--ipc", "none",
    "--log-driver", "none",
    "--tmpfs", `${WORK_DIR}:rw,exec,nosuid,nodev,size=${cfg.workMb}m,uid=${uid},gid=${gid},mode=0700`,
    "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=64m,uid=${uid},gid=${gid},mode=0700`,
    "--workdir", WORK_DIR,
    "--env", "HOME=/tmp",
    "--entrypoint", "",
    cfg.image,
  ];
}

function dockerEnv(cfg: RunnerConfig): NodeJS.ProcessEnv {
  // The docker CLI gets a private, empty configuration: no contexts, credential helpers or plugins from the person's profile.
  const config = path.join(cfg.home, "runner", "docker-config");
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: path.join(cfg.home, "runner"), DOCKER_CONFIG: config, ...(cfg.host ? { DOCKER_HOST: cfg.host } : {}) };
}

function docker(cfg: RunnerConfig, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cfg.docker, args, { env: dockerEnv(cfg), encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export class RunnerError extends Error {}

export type Frame = Record<string, unknown>;
/**
 * How a session's process is started. Production never passes one: every session is the sealed container. Tests pass
 * one to run the same executor program as a plain local process, where no container runtime is available.
 */
export interface Launch { readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }
interface Waiter { resolve: (frame: Frame) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }

const UNANSWERED = "?";
const GONE_WAIT_MS = 5_000;

/**
 * The containers a listing still shows, asked again for a few seconds: a forced removal returns while the runtime is
 * still taking the container down. Empty means the runtime confirmed they are gone. A runtime that does not answer is
 * reported as one entry, UNANSWERED, never as gone.
 */
async function goneWithin(cfg: RunnerConfig, listing: string[], onlyIds?: ReadonlySet<string>): Promise<string[]> {
  const deadline = Date.now() + GONE_WAIT_MS;
  for (;;) {
    const left = docker(cfg, listing);
    if (left.status !== 0) return [UNANSWERED];
    let ids = left.stdout.split(/\s+/).filter(Boolean);
    if (onlyIds) ids = ids.filter(id => onlyIds.has(id));
    if (ids.length === 0 || Date.now() >= deadline) return ids;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** Synchronous confirmation helper for stopAll(), without freezing the event loop via Atomics.wait. */
function goneSync(cfg: RunnerConfig, listing: string[]): string[] {
  const deadline = Date.now() + GONE_WAIT_MS;
  for (let attempt = 0; attempt < 15; attempt++) {
    const left = docker(cfg, listing);
    if (left.status !== 0) return [UNANSWERED];
    const ids = left.stdout.split(/\s+/).filter(Boolean);
    if (ids.length === 0 || Date.now() >= deadline) return ids;
  }
  const final = docker(cfg, listing);
  return final.status === 0 ? final.stdout.split(/\s+/).filter(Boolean) : [UNANSWERED];
}

/** One running container. Requests are strictly one at a time. */
export class RunnerSession {
  readonly name: string;
  readonly startedAt = Date.now();
  #child: ChildProcessWithoutNullStreams;
  #cfg: RunnerConfig;
  #buffer = Buffer.alloc(0);
  #waiter: Waiter | null = null;
  #expectId: number | "ready" | null = "ready";
  #nextId = 1;
  #dead: Error | null = null;
  #stderr = "";
  #onDeath: (session: RunnerSession) => void;
  #sealed: boolean;
  #started = false;
  #closePromise: Promise<boolean> | null = null;
  readonly ready: Promise<void>;

  constructor(cfg: RunnerConfig, onDeath: (session: RunnerSession) => void, launch?: Launch) {
    this.#cfg = cfg;
    this.#onDeath = onDeath;
    this.name = `align-v3-${randomBytes(6).toString("hex")}`;
    this.#sealed = launch === undefined;
    const start: Launch = launch ?? { command: cfg.docker, args: [...sealFlags(cfg, this.name), ...executorArgv()], env: dockerEnv(cfg) };
    this.#child = spawn(start.command, [...start.args], { env: start.env, stdio: ["pipe", "pipe", "pipe"] });
    this.#child.stdout.on("data", (chunk: Buffer) => this.#onData(chunk));
    this.#child.stderr.on("data", (chunk: Buffer) => { if (this.#stderr.length < 4096) this.#stderr += chunk.toString("utf8"); });
    this.#child.stdin.on("error", () => { /* reported through close */ });
    this.#child.on("error", err => this.#fail(new RunnerError(`container runtime could not start: ${err.message}`)));
    // Before the container is ready, what was printed is the container runtime's own message (the image is pinned and
    // has run nothing yet), and it tells the person what to fix. After that the container has run commands the model
    // chose, so what it printed is kept out of every message.
    this.#child.on("close", code => this.#fail(new RunnerError(`container exited (${code})${!this.#started && this.#stderr ? `: ${this.#stderr.trim().slice(0, 400)}` : ""}`)));
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { const err = new RunnerError("container did not start in time"); this.#fail(err); reject(err); }, START_TIMEOUT_MS);
      this.#waiter = { timer, reject, resolve: frame => { if (frame.ready === true) { this.#started = true; resolve(); } else { const err = new RunnerError("unexpected first frame"); this.#fail(err); reject(err); } } };
    });
    // A failed start is reported to whoever takes the session, never as an unhandled rejection.
    this.ready.catch(() => {});
  }

  get alive(): boolean { return this.#dead === null; }

  #fail(err: Error): void {
    if (this.#dead) return;
    this.#dead = err;
    const waiter = this.#waiter;
    this.#waiter = null;
    if (waiter) { clearTimeout(waiter.timer); waiter.reject(err); }
    try { this.#child.kill("SIGKILL"); } catch { /* gone */ }
    this.#onDeath(this);
  }

  #onData(chunk: Buffer): void {
    if (this.#dead) return;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      if (this.#buffer.length < 4) return;
      const length = this.#buffer.readUInt32BE(0);
      // An oversized, unparseable or unexpected frame ends the ask: the container is killed, nothing is retried.
      if (length > MAX_FRAME_BYTES) return this.#fail(new RunnerError("oversized frame from the container"));
      if (this.#buffer.length < 4 + length) return;
      const body = this.#buffer.subarray(4, 4 + length);
      this.#buffer = this.#buffer.subarray(4 + length);
      let frame: Frame;
      try {
        const parsed: unknown = JSON.parse(body.toString("utf8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
        frame = parsed as Frame;
      } catch { return this.#fail(new RunnerError("unreadable frame from the container")); }
      const waiter = this.#waiter;
      const expected = this.#expectId;
      const matches = expected === "ready" ? frame.ready === true && frame.id === undefined : frame.id === expected && typeof frame.ok === "boolean";
      if (!waiter || expected === null || !matches) return this.#fail(new RunnerError("unexpected frame from the container"));
      this.#waiter = null;
      this.#expectId = null;
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  }

  /** Sends one request and waits for its response. Throws RunnerError when the container breaks protocol or dies. */
  async request(op: string, payload: Frame, timeoutMs: number): Promise<Frame> {
    await this.ready;
    if (this.#dead) throw this.#dead;
    if (this.#waiter) throw new RunnerError("a request is already running in this container");
    const id = this.#nextId++;
    const body = Buffer.from(JSON.stringify({ ...payload, id, op }), "utf8");
    if (body.length > MAX_FRAME_BYTES) throw new RunnerError("request is too large for one frame");
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    const answer = new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(new RunnerError(`the container did not answer ${op} in time`)), timeoutMs);
      this.#waiter = { resolve, reject, timer };
      this.#expectId = id;
    });
    this.#child.stdin.write(Buffer.concat([head, body]));
    return answer;
  }

  /** Kills and removes the container, then asks the runtime to confirm it is gone. */
  async close(): Promise<boolean> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = (async () => {
      this.#fail(new RunnerError("closed"));
      if (!this.#sealed) return true;
      docker(this.#cfg, ["rm", "--force", this.name]);
      return (await goneWithin(this.#cfg, ["ps", "--all", "--quiet", "--filter", `name=^${this.name}$`])).length === 0;
    })();
    return this.#closePromise;
  }
}

export interface StopReport { readonly confirmed: boolean; readonly remaining: readonly string[] }

/** Owns every container of one Align home: one warm and idle, plus those in use. */
export class Runner {
  readonly cfg: RunnerConfig;
  #idle: RunnerSession | null = null;
  #active = new Set<RunnerSession>();
  #starting = new Set<RunnerSession>();
  #stopped = false;
  #stopEpoch = 0;
  #everStarted = false;
  #launch: (() => Launch) | undefined;

  /** `launch` is for tests only. See Launch. */
  constructor(cfg: RunnerConfig, launch?: () => Launch) { this.cfg = cfg; this.#launch = launch; }

  /** True when a sealed container would be started on a runtime that may be on another machine. */
  #remote(): boolean { return !this.#launch && !hostIsLocal(this.cfg.host); }

  get #marker(): string { return path.join(this.cfg.home, "runner", "stop-unconfirmed"); }
  get #startedMarker(): string { return path.join(this.cfg.home, "runner", "started"); }

  /** A reason new asks are blocked, or null. Set when a stop could not be confirmed, cleared by a confirmed stop. */
  blocked(): string | null {
    try { return fs.readFileSync(this.#marker, "utf8").trim() || "a container stop was not confirmed"; } catch { return null; }
  }

  /** True when the pinned image is present locally. `align v3 on` pulls it. */
  imagePresent(): boolean {
    if (this.#launch) return true;
    return docker(this.cfg, ["image", "inspect", "--format", "{{.Id}}", this.cfg.image]).status === 0;
  }

  pullImage(): boolean {
    const r = spawnSync(this.cfg.docker, ["pull", "--quiet", this.cfg.image], { env: dockerEnv(this.cfg), encoding: "utf8", timeout: 300_000 });
    return r.status === 0;
  }

  #start(): RunnerSession {
    this.#everStarted = true;
    if (!this.#launch) {
      try {
        fs.mkdirSync(path.dirname(this.#startedMarker), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.#startedMarker, `${Date.now()}\n`, { mode: 0o600 });
      } catch { /* best-effort marker */ }
    }
    return new RunnerSession(this.cfg, session => {
      this.#active.delete(session);
      this.#starting.delete(session);
      if (this.#idle === session) this.#idle = null;
    }, this.#launch?.());
  }

  /** Starts the idle container when there is none. Never throws: a failed warm start surfaces on the next take. */
  warm(): void {
    if (this.#stopped || this.blocked() || this.#remote() || (this.#idle && this.#idle.alive)) return;
    const session = this.#start();
    this.#idle = session;
    session.ready.catch(() => {
      if (this.#idle === session) this.#idle = null;
      void session.close().catch(() => {});
    });
  }

  /** Resolves once the idle container has started, or at once when there is none. True when one is ready. */
  async whenWarm(): Promise<boolean> {
    const idle = this.#idle;
    if (!idle) return false;
    try { await idle.ready; } catch { return false; }
    return idle.alive;
  }

  /** A ready container for one ask. Uses the warm one when it is alive, and starts its replacement. */
  async take(): Promise<RunnerSession> {
    const blocked = this.blocked();
    if (blocked) throw new V3Refusal("stop_unconfirmed", `Align could not confirm that an earlier container stopped (${blocked}).`, "Run `align on` or `align pause` to clear it.");
    if (this.#remote()) {
      throw new V3Refusal("runner_unavailable",
        "Changes run only in a container on this Mac. The container runtime Align is set to use is not reached through a socket on this Mac, so nothing was sent to it.",
        "Set DOCKER_HOST, ALIGN_V3_DOCKER_HOST or runner.host in config.json to a local socket, such as the one Colima or Docker Desktop makes, or remove it. Then ask again.");
    }
    this.#stopped = false;
    const epoch = this.#stopEpoch;
    let session = this.#idle && this.#idle.alive ? this.#idle : this.#start();
    this.#idle = null;
    this.#starting.add(session);
    try {
      await session.ready;
    } catch {
      this.#starting.delete(session);
      await session.close().catch(() => false);
      if (this.#stopEpoch !== epoch) throw new RunnerError("the container runner was stopped while starting");
      if (this.blocked()) throw new V3Refusal("stop_unconfirmed", `Align could not confirm that an earlier container stopped (${this.blocked()}).`, "Run `align on` or `align pause` to clear it.");
      // The warm container may have died while idle. One fresh start, then give up.
      session = this.#start();
      this.#starting.add(session);
      try {
        await session.ready;
      } catch (err) {
        this.#starting.delete(session);
        await session.close().catch(() => false);
        if (this.#stopEpoch !== epoch) throw new RunnerError("the container runner was stopped while starting");
        throw new V3Refusal("runner_unavailable", `The sealed container could not start: ${(err as Error).message}`,
          "Start the container runtime (for example `colima start`), then ask again.");
      }
    }
    this.#starting.delete(session);
    if (this.#stopEpoch !== epoch || !session.alive || this.blocked()) {
      await this.release(session);
      throw new RunnerError("the container runner was stopped while starting");
    }
    this.#active.add(session);
    this.warm();
    return session;
  }

  /**
   * Ends one ask's container: kills and removes it and asks the runtime to confirm it is gone. A removal the runtime
   * did not confirm blocks new asks, the same as an unconfirmed stop, because a copy of the repository may still be
   * in it. Never throws. True when the container is confirmed gone.
   */
  async release(session: RunnerSession): Promise<boolean> {
    let gone = false;
    try { gone = await session.close(); } catch { gone = false; }
    this.#active.delete(session);
    this.#starting.delete(session);
    if (!gone) {
      try {
        fs.mkdirSync(path.dirname(this.#marker), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.#marker, `still present: ${session.name}`, { mode: 0o600 });
      } catch { /* the next stop or status looks again */ }
    }
    return gone;
  }

  /** Removes leftover `align.v3.home=<label>` containers not owned by an active/starting/idle session. Returns how many were reaped. */
  async reapOrphans(): Promise<number> {
    if (this.#launch || this.#remote()) return 0;
    const label = `label=align.v3.home=${homeLabel(this.cfg.home)}`;
    const listed = docker(this.cfg, ["ps", "--all", "--format", "{{.ID}} {{.Names}}", "--filter", label]);
    if (listed.status !== 0) return 0;
    const known = new Set<string>();
    for (const s of this.#active) known.add(s.name);
    for (const s of this.#starting) known.add(s.name);
    if (this.#idle) known.add(this.#idle.name);
    const orphanIds: string[] = [];
    for (const row of listed.stdout.split(/\r?\n/)) {
      const trimmed = row.trim();
      if (!trimmed) continue;
      const [id, name] = trimmed.split(/\s+/);
      if (id && (!name || !known.has(name))) orphanIds.push(id);
    }
    if (orphanIds.length === 0) return 0;
    docker(this.cfg, ["rm", "--force", ...orphanIds]);
    const remaining = await goneWithin(this.cfg, ["ps", "--all", "--quiet", "--filter", label], new Set(orphanIds));
    const remainingSet = new Set(remaining);
    return orphanIds.filter(id => !remainingSet.has(id)).length;
  }

  /**
   * Clears an unconfirmed stop by checking again only the containers it names, so a change running in another container
   * of this home is left alone. A stop of everything that got no answer from the runtime is tried again whole. True
   * when nothing blocks new asks any more.
   */
  recheckUnconfirmed(): boolean {
    const reason = this.blocked();
    if (reason === null) return true;
    const named = (/^still present: (.+)$/.exec(reason)?.[1] ?? "").split(/,\s*/).filter(name => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name));
    if (named.length === 0) return this.stopAll().confirmed;
    if (this.#launch) { fs.rmSync(this.#marker, { force: true }); return true; }
    docker(this.cfg, ["rm", "--force", ...named]);
    // Gone is the runtime saying it has no such container. Any other failure is no answer, never a confirmation.
    const left = (): string[] | null => {
      const out: string[] = [];
      for (const name of named) {
        const r = docker(this.cfg, ["container", "inspect", "--format", "{{.Id}}", name]);
        if (r.status === 0) out.push(name);
        else if (!/no such (container|object)/i.test(r.stderr)) return null;
      }
      return out;
    };
    const deadline = Date.now() + GONE_WAIT_MS;
    let remaining = left();
    while (remaining !== null && remaining.length > 0 && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      remaining = left();
    }
    if (remaining !== null && remaining.length === 0) { fs.rmSync(this.#marker, { force: true }); return true; }
    fs.writeFileSync(this.#marker, remaining === null ? reason : `still present: ${remaining.join(", ")}`, { mode: 0o600 });
    return false;
  }

  /** Kills and removes every container of this home and confirms with the runtime. Blocks new asks when unconfirmed. */
  stopAll(): StopReport {
    this.#stopEpoch++;
    this.#stopped = true;
    const sessions = [...this.#active, ...this.#starting, ...(this.#idle ? [this.#idle] : [])];
    const hadLocal = sessions.length > 0;
    for (const session of sessions) session.close().catch(() => {});
    this.#active.clear();
    this.#starting.clear();
    this.#idle = null;
    if (this.#launch) return { confirmed: true, remaining: [] };
    const mayHaveContainers = hadLocal || this.#everStarted || this.blocked() !== null || fs.existsSync(this.#startedMarker);
    const filter = ["ps", "--all", "--quiet", "--filter", `label=align.v3.home=${homeLabel(this.cfg.home)}`];
    const listed = docker(this.cfg, filter);
    if (listed.status !== 0 && !mayHaveContainers) return { confirmed: true, remaining: [] };
    const ids = listed.status === 0 ? listed.stdout.split(/\s+/).filter(Boolean) : [];
    if (ids.length) docker(this.cfg, ["rm", "--force", ...ids]);
    const remaining = listed.status !== 0 ? [UNANSWERED] : ids.length === 0 ? [] : goneSync(this.cfg, filter);
    const unanswered = remaining.includes(UNANSWERED);
    const confirmed = remaining.length === 0;
    fs.mkdirSync(path.dirname(this.#marker), { recursive: true, mode: 0o700 });
    if (confirmed) fs.rmSync(this.#marker, { force: true });
    else fs.writeFileSync(this.#marker, unanswered ? "the container runtime did not answer" : `still present: ${remaining.join(", ")}`, { mode: 0o600 });
    return { confirmed, remaining: unanswered ? [] : remaining };
  }
}

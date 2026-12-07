import { setTimeout as delay } from "node:timers/promises";
import { BridgeJournal, HEARTBEAT_MS } from "./journal.ts";
import type { Lease, LocalAttempt } from "./journal.ts";
import { acknowledgement, modelProvenance } from "./provenance.ts";
import { observeOwnedStop, ownedFixtureDriver } from "./reaper.ts";
import { FIXTURE_KINDS } from "./types.ts";
import type { Attempt, AttemptResult, ControlCommand, ControlProgress, DeliveryReceipt, FixtureKind, HarnessDriver,
  HarnessHandle, HarnessResult, StopScopeEvidence, Task, WorkstreamGrant } from "./types.ts";
import { generatedScratch, provisionWorktree } from "./worktree.ts";
import type { OwnerRepository } from "./worktree.ts";

export interface Dispatch {
  readonly task: Task;
  readonly attempt: Attempt;
  readonly receipt: DeliveryReceipt;
}
export interface OwnerApproval {
  readonly grant: WorkstreamGrant;
  readonly repository: OwnerRepository;
  readonly fixtures: readonly FixtureKind[];
}
export interface RunnerOptions {
  readonly journal: BridgeJournal;
  readonly approval: (task: Readonly<Task>) => OwnerApproval | undefined;
  /** Locally composed, trusted synthetic driver; not a wire field or a production launcher. */
  readonly driver?: HarnessDriver;
  /** Explicit trusted, local composition only; a policy/dispatch cannot activate a live harness. */
  readonly live?: { readonly driver: HarnessDriver; readonly accountId: string };
  readonly relayScope?: string;
  readonly now?: () => number;
}
interface Live {
  readonly dispatch: Dispatch;
  readonly lease: Lease;
  readonly abort: AbortController;
  readonly handle: Promise<HarnessHandle>;
  stopping?: Promise<ControlCommand>;
  completion?: Promise<LocalAttempt>;
}
export interface StartResult {
  readonly record: LocalAttempt;
  readonly started: boolean;
  readonly completion?: Promise<LocalAttempt>;
}

const STOP_MS = 5_000;
const RUN_MS = 35_000;
const LIVE_RUN_MS = 125_000;
const ID = /^[A-Za-z0-9._:@+-]{1,160}$/;
function id(value: unknown): boolean { return typeof value === "string" && ID.test(value); }
function timestamp(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function allowedKeys(value: object, keys: string): boolean {
  return value !== null && typeof value === "object" && Object.keys(value).every((key) => keys.split(" ").includes(key));
}
export function checkedDispatch(dispatch: Dispatch, now: number): Dispatch {
  if (!allowedKeys(dispatch, "task attempt receipt")) throw new Error("Invalid fixture dispatch");
  const { task: t, attempt: a, receipt: r } = dispatch;
  if (!t || !a || !r || !allowedKeys(t, "taskId workstreamId grantId requesterPrincipal ownerPrincipal adapterId repoId baseSha fixtureKind activeAttemptId status createdAt expiresAt") ||
      !allowedKeys(a, "taskId attemptId attemptNumber parentAttemptId idempotencyKey status createdAt") ||
      !allowedKeys(r, "receiptId taskId attemptId deliverySeq adapterId stage recordedAt") ||
      ![t.taskId, t.workstreamId, t.grantId, t.requesterPrincipal, t.ownerPrincipal, t.adapterId, t.repoId,
        a.attemptId, a.idempotencyKey, r.receiptId].every(id) || (a.parentAttemptId !== undefined && !id(a.parentAttemptId)) ||
      !timestamp(t.createdAt) || !timestamp(t.expiresAt) || t.createdAt >= t.expiresAt || t.expiresAt <= now ||
      !timestamp(a.createdAt) || !timestamp(r.recordedAt) || !timestamp(a.attemptNumber) || a.attemptNumber < 1 ||
      !timestamp(r.deliverySeq) || r.deliverySeq < 1 || r.stage !== "dispatched" ||
      !["queued", "running"].includes(t.status) || !["queued", "running"].includes(a.status) ||
      !FIXTURE_KINDS.includes(t.fixtureKind) ||
      a.taskId !== t.taskId || a.attemptId !== t.activeAttemptId || r.taskId !== t.taskId || r.attemptId !== a.attemptId || r.adapterId !== t.adapterId) {
    throw new Error("Invalid, stale, or unauthorized fixture dispatch");
  }
  // Break caller aliases so a validated dispatch cannot change across an asynchronous boundary.
  return Object.freeze({ task: Object.freeze({ ...t }), attempt: Object.freeze({ ...a }), receipt: Object.freeze({ ...r }) });
}
function approved(approval: OwnerApproval | undefined, task: Task, now: number): approval is OwnerApproval {
  if (!approval || !approval.grant || !approval.repository) return false;
  const { grant, repository, fixtures } = approval;
  return grant.revokedAt === undefined && timestamp(grant.createdAt) && grant.createdAt <= now &&
    timestamp(grant.expiresAt) && now < grant.expiresAt && now < task.expiresAt &&
    grant.grantId === task.grantId && grant.workstreamId === task.workstreamId && grant.ownerPrincipal === task.ownerPrincipal &&
    grant.granteePrincipal === task.requesterPrincipal && grant.adapterId === task.adapterId && grant.repoId === task.repoId &&
    repository.repoId === task.repoId && repository.baseSha === task.baseSha && id(grant.oauthGrantId) &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.baseSha) && grant.scopes.includes("delegate") && fixtures.includes(task.fixtureKind);
}
export function checkedCommand(command: ControlCommand): ControlCommand {
  if (!allowedKeys(command, "commandId taskId attemptId issuerPrincipal adapterId verb idempotencyKey requestedAt state recordedAt") ||
      ![command.commandId, command.taskId, command.attemptId, command.issuerPrincipal, command.adapterId, command.idempotencyKey].every(id) ||
      !timestamp(command.requestedAt) || !timestamp(command.recordedAt) || command.verb !== "stop" ||
      (command.state !== "requested" && command.state !== "dispatched")) throw new Error("Invalid STOP command");
  return Object.freeze({ ...command });
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(signal.reason);
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", fail));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

/** Default-off local lifecycle. No poller, subprocess arguments, result sender, or live harness activation. */
export class BridgeRunner {
  readonly #opts: RunnerOptions;
  readonly #live = new Map<string, Live>();
  readonly #now: () => number;
  constructor(options: RunnerOptions) {
    if (options.live && (options.driver || options.relayScope || !id(options.live.accountId) ||
        !["claude_agent_sdk", "codex_app_server"].includes(options.live.driver.kind))) {
      throw new Error("Live fixture composition requires an explicit local harness and account");
    }
    this.#opts = { ...options, ...(options.live ? { live: Object.freeze({ ...options.live }) } : {}) };
    this.#now = options.now ?? Date.now;
  }
  async drain(): Promise<void> { await Promise.allSettled([...this.#live.values()].map((run) => run.completion)); }
  cancel(): void { for (const live of this.#live.values()) live.abort.abort(); }
  recover(): number { return this.#opts.journal.recoverExpired(this.#now()); }

  start(input: Dispatch): StartResult {
    const now = this.#now();
    const dispatch = checkedDispatch(input, now);
    const { task, attempt, receipt } = dispatch;
    const approval = this.#opts.approval(task);
    if (!approved(approval, task, now)) throw new Error("Local owner approval does not cover this fixture");
    const { journal } = this.#opts;
    this.recover();
    const { record, lease } = journal.claim(task, attempt, receipt, this.#now(), this.#opts.relayScope);
    if (!lease) return { record, started: false };
    const abort = new AbortController();
    const handle = Promise.resolve().then(() => {
      const before = this.#now();
      const latest = this.#opts.approval(task);
      if (abort.signal.aborted || !journal.owns(lease, before) || !approved(latest, task, before)) throw new Error("Fixture lease inactive");
      const repository = { ...latest.repository };
      const selected = this.#opts.live;
      let resumeSessionId: string | undefined;
      let scratch: ReturnType<typeof generatedScratch> | undefined;
      let worktreePath: string;
      if (repository.checkoutPolicy === "generated_fixture_checkout") {
        if (!selected) throw new Error("Generated checkout requires trusted live fixture composition");
        let previous: ReturnType<BridgeJournal["parentLaunch"]>;
        if (attempt.parentAttemptId) {
          previous = journal.parentLaunch(lease, attempt.parentAttemptId, before);
          if (!previous || previous.launch.harness !== selected.driver.kind ||
              previous.launch.accountId !== selected.accountId || previous.launch.repoId !== task.repoId ||
              previous.launch.baseSha !== task.baseSha) throw new Error("No matching completed owned parent launch");
          resumeSessionId = previous.sessionId;
        }
        scratch = generatedScratch(repository, task.repoId, task.baseSha, journal.stateDirectory, previous?.launch.scratch);
        worktreePath = scratch.worktreePath;
      } else {
        if (selected || (repository.checkoutPolicy !== undefined && repository.checkoutPolicy !== "no_checkout")) {
          throw new Error("Live fixture needs approved generated scratch");
        }
        worktreePath = provisionWorktree(repository, task.repoId, task.baseSha, journal.stateDirectory);
      }
      const checkedAt = this.#now();
      const rechecked = this.#opts.approval(task);
      if (!journal.owns(lease, checkedAt) || !approved(rechecked, task, checkedAt) || rechecked.repository.root !== repository.root ||
          rechecked.repository.checkoutPolicy !== repository.checkoutPolicy) {
        throw new Error("Fixture launch no longer authorized");
      }
      if (scratch && selected && !journal.recordLaunch(lease, { harness: selected.driver.kind, accountId: selected.accountId,
        repoId: task.repoId, baseSha: task.baseSha, scratch, resumeSessionId }, checkedAt)) throw new Error("Live launch fence lost");
      return (selected?.driver ?? this.#opts.driver ?? ownedFixtureDriver).start({ task, attempt, worktreePath, signal: abort.signal,
        ...(selected && resumeSessionId ? { resumeSessionId } : {}) });
    });
    const live: Live = { dispatch, lease, abort, handle };
    this.#live.set(attempt.attemptId, live);
    const completion = live.completion = this.#run(live);
    return { record, started: true, completion };
  }

  async #run(live: Live): Promise<LocalAttempt> {
    const { journal } = this.#opts;
    const { task, attempt } = live.dispatch;
    const { lease, abort } = live;
    const heartbeat = setInterval(() => {
      try {
        const now = this.#now();
        if (!approved(this.#opts.approval(task), task, now) || !journal.renew(lease, now)) abort.abort();
      } catch { abort.abort(); }
    }, HEARTBEAT_MS);
    const timeout = setTimeout(() => abort.abort(), this.#opts.live ? LIVE_RUN_MS : RUN_MS);
    let result: HarnessResult = { status: "failed" };
    try {
      // Attach handlers to both driver promises immediately; a failed start cannot become a positive ACK.
      const handle = await abortable(live.handle, abort.signal);
      const ack = handle.acknowledged.then((value) => {
        const now = this.#now();
        const observed = acknowledgement(value);
        const prior = this.#opts.live && attempt.parentAttemptId ? journal.parentLaunch(lease, attempt.parentAttemptId, now) : undefined;
        if (abort.signal.aborted || !approved(this.#opts.approval(task), task, now) ||
            (this.#opts.live && attempt.parentAttemptId && (!prior || observed.harnessSessionId !== prior.sessionId)) ||
            !journal.acknowledge(lease, observed, now)) throw new Error("Stale fixture ACK");
      });
      const terminal = handle.result;
      [, result] = await abortable(Promise.all([ack, terminal]), abort.signal);
    } catch { abort.abort(); }
    try {
      const stop = live.stopping && await live.stopping;
      const identity = { taskId: task.taskId, attemptId: attempt.attemptId };
      const now = this.#now();
      const stillApproved = approved(this.#opts.approval(task), task, now);
      const output: AttemptResult = stop?.state === "confirmed" ? { ...identity, status: "stopped", stopCommandId: stop.commandId }
        : { ...identity, status: stillApproved && !abort.signal.aborted && result.status === "completed" ? "completed" : "failed" };
      const observedModel = stillApproved && !abort.signal.aborted ? modelProvenance(result.model) : { kind: "unknown" as const };
      const localModel = observedModel.kind === "attested" ? observedModel : journal.get(attempt.attemptId)?.acknowledgment?.model;
      if (!journal.finish(lease, output, now, localModel)) this.recover();
      return journal.get(attempt.attemptId)!;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      this.#live.delete(attempt.attemptId);
    }
  }

  stop(input: ControlCommand): Promise<ControlCommand> {
    const command = checkedCommand(input);
    const { journal } = this.#opts;
    const now = this.#now();
    this.recover();
    const existing = journal.getControl(command);
    if (existing?.state === "confirmed" || existing?.state === "unconfirmed") return Promise.resolve(existing);
    const live = this.#live.get(command.attemptId);
    if (!live || !journal.owns(live.lease, now)) throw new Error("STOP does not target this runner's owned active attempt");
    const { task } = live.dispatch;
    const approval = this.#opts.approval(task);
    // Requester commands only; this offline lane is not an owner or device authentication surface.
    if (task.taskId !== command.taskId || task.adapterId !== command.adapterId || command.issuerPrincipal !== task.requesterPrincipal ||
        !approved(approval, task, now) || !approval.grant.scopes.includes("stop")) {
      throw new Error("STOP is not authorized for this attempt");
    }
    if (existing && live.stopping) return live.stopping;
    journal.beginControl(live.lease, command, now);
    live.stopping = this.#stop(live, command);
    return live.stopping;
  }

  async #stop(live: Live, command: ControlCommand): Promise<ControlCommand> {
    const { journal } = this.#opts;
    let current: ControlProgress["state"] = "dispatched";
    const advance = (progress: ControlProgress) => {
      const advanced = journal.advanceControl(live.lease, command, current, progress);
      if (advanced) current = progress.state;
      return advanced;
    };
    const timer = new AbortController();
    const timeout = delay(STOP_MS, null, { signal: timer.signal });
    let evidence: StopScopeEvidence;
    try {
      const handle = await Promise.race([live.handle, timeout]);
      const now = this.#now();
      const approval = this.#opts.approval(live.dispatch.task);
      const sent = handle && approved(approval, live.dispatch.task, now) && approval.grant.scopes.includes("stop") &&
        journal.owns(live.lease, now) ? await Promise.race([handle.interrupt(), timeout]) : null;
      if (handle && sent === "sent" && advance({ state: "interrupt_sent", recordedAt: this.#now() })) {
        const observed = await Promise.race([observeOwnedStop(handle, STOP_MS, this.#now), timeout]);
        if (observed?.reaped) advance({ state: "process_reaped", recordedAt: this.#now() });
        evidence = observed?.evidence ?? { status: "unconfirmed", reason: "timeout", observedAt: this.#now() };
      } else if (handle && sent !== "sent") {
        // Absence of an accepted protocol interrupt or an owned observation cannot certify STOP.
        evidence = { status: "unconfirmed", reason: sent === null ? "timeout" : "interrupt_failed", observedAt: this.#now() };
      } else evidence = { status: "unconfirmed", reason: handle ? "identity_lost" : "timeout", observedAt: this.#now() };
    } catch { evidence = { status: "unconfirmed", reason: "observation_failed", observedAt: this.#now() }; }
    finally { timer.abort(); }
    if (evidence.status === "confirmed" && current !== ("process_reaped" as ControlProgress["state"])) {
      evidence = { status: "unconfirmed", reason: "identity_lost", observedAt: this.#now() };
    }
    const last: ControlProgress = evidence.status === "confirmed" ? { state: "confirmed", evidence, recordedAt: this.#now() }
      : { state: "unconfirmed", evidence, recordedAt: this.#now() };
    if (advance(last)) return journal.getControl(command)!;
    this.recover();
    const persisted = journal.getControl(command);
    if (persisted?.state === "confirmed" || persisted?.state === "unconfirmed") return persisted;
    return { ...command, state: "unconfirmed", recordedAt: this.#now(), evidence: { status: "unconfirmed", reason: "identity_lost", observedAt: this.#now() } };
  }
}

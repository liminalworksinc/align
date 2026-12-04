import { randomUUID } from "node:crypto";
import {
  LocalV3ContextError, assertLocalV3FixtureRevision, readLocalV3FixtureFile, replaceLocalV3FixtureFile,
  type LocalV3ContextScope, type LocalV3ScratchWorkspace,
} from "../context-pack.ts";
import {
  LOCAL_V3_LIMITS, localV3IntentDigest, parseLocalV3ContextPack, parseLocalV3DispatchPlan, parseLocalV3Handback,
  type LocalV3ContextPack, type LocalV3DispatchPlan, type LocalV3Handback,
} from "../local-v3.ts";

/** Hard-coded in-process app-server rehearsal only. No launcher, tool execution, provider or persistence API. */
export const LOCAL_V3_CODEX_FIXTURES = Object.freeze({
  docs_typo: Object.freeze({
    file: "README.md", check: "docs_assertion", before: "# Fixture\n\nA smal example.\n", after: "# Fixture\n\nA small example.\n",
  }),
  config_compat: Object.freeze({
    file: "fixture.json", check: "config_compat_assertion", before: '{\n  "mode": "legacy"\n}\n', after: '{\n  "mode": "compatible"\n}\n',
  }),
} as const);

export const LOCAL_V3_CODEX_FIXTURE_POLICY = Object.freeze({
  transport: "in_process_fixture", sandbox: "one_preexisting_allowlisted_file", network_access: false,
  command_execution: false, approval: "operator_once_per_round",
} as const);

type FixtureKind = keyof typeof LOCAL_V3_CODEX_FIXTURES;
type Stats = LocalV3ContextPack["diff_stat"];
type Decision = NonNullable<LocalV3Handback["decision_needed"]>;
const ZERO_STATS = Object.freeze({ files: 0, additions: 0, deletions: 0 });
const SHA256 = /^[a-f0-9]{64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const MUTATION_METER = Object.freeze({ tokens: 40, micros: 125 });
const NO_MUTATION_METER = Object.freeze({ tokens: 12, micros: 25 });
const REQUEST_ID = /^req_[A-Za-z0-9][A-Za-z0-9_-]*$/;

export type LocalV3CodexBinding = LocalV3ContextScope & {
  readonly owner_id: string;
  readonly intent_digest: string;
  readonly idempotency_key: string;
  readonly expires_at: number;
  readonly parent_request_id?: string;
};

export type LocalV3CodexProposal = Readonly<{
  dispatch_request_id: string; task_id: string; round: number;
}>;
export type LocalV3CodexReview = Readonly<{
  binding: LocalV3CodexBinding; plan: LocalV3DispatchPlan; policy: typeof LOCAL_V3_CODEX_FIXTURE_POLICY;
}>;
export type LocalV3CodexTurn = Readonly<{
  thread_id: string; turn_id: string; thread_method: "thread/start" | "thread/resume";
}>;
export type LocalV3CodexUsage = Readonly<{
  source: "synthetic_fixture"; request_key: string; measured_tokens: number; metered_micros: number;
}>;
export type LocalV3CodexEvidence = Readonly<{
  status: "completed" | "plan_review" | "interrupted" | "blocked";
  verification: Readonly<{ check: typeof LOCAL_V3_CODEX_FIXTURES[FixtureKind]["check"]; status: LocalV3Handback["verification"] }>;
  diff_stat: Stats | null;
  usage: LocalV3CodexUsage;
  decision_needed?: Decision;
}>;

export class LocalV3CodexFixtureError extends Error {
  readonly code: "refused" | "stale" | "approval_required" | "conflict";
  constructor(code: LocalV3CodexFixtureError["code"]) {
    super(`Local Codex fixture ${code}`);
    this.code = code;
  }
}
function fail(code: LocalV3CodexFixtureError["code"]): never {
  throw new LocalV3CodexFixtureError(code);
}
function validRequestID(id: unknown): id is string {
  return typeof id === "string" && id.length <= LOCAL_V3_LIMITS.idBytes && REQUEST_ID.exec(id)?.[0] === id;
}
function freezeTree<T>(data: T): T {
  if (data && typeof data === "object") {
    for (const value of Object.values(data)) freezeTree(value);
    Object.freeze(data);
  }
  return data;
}
function fixtureDiff(before: string, after: string): Stats {
  if (before === after) return ZERO_STATS;
  // With the fixed fixture's equal-length one-line replacements this is the actual line delta.
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  if (oldLines.length !== newLines.length) return fail("refused");
  const changed = oldLines.filter((line, index) => line !== newLines[index]).length;
  return Object.freeze({ files: 1, additions: changed, deletions: changed });
}

/** Consumes exactly one independently attributed usage delta for each trusted, ordered fixture turn.
 * Reject cross-thread, duplicate or regressing cumulative notifications before producing evidence.
 * Synthetic micro-USD and token totals are carried independently; no quota/token conversion. */
function usageMeter(thread_id: string) {
  let tokens = 0;
  let micros = 0;
  const seen = new Set<string>();
  return (event: { thread_id: string; turn_id: string; tokens: number; micros: number }): LocalV3CodexUsage | undefined => {
    if (event.thread_id !== thread_id || seen.has(event.turn_id) || !Number.isSafeInteger(event.tokens) ||
        !Number.isSafeInteger(event.micros) || event.tokens <= tokens || event.micros < micros ||
        event.micros > LOCAL_V3_LIMITS.maxMicros) return undefined;
    const evidence = Object.freeze({ source: "synthetic_fixture", request_key: `fixture:${thread_id}:${event.turn_id}`,
      measured_tokens: event.tokens - tokens, metered_micros: event.micros - micros } as const);
    tokens = event.tokens;
    micros = event.micros;
    seen.add(event.turn_id);
    return evidence;
  };
}

/** Separate capabilities: keep `operator` exclusively in a trusted human-driven fixture adapter.
 * `current()` must resolve existing plan and exact live bindings independently (no fixture model claims).
 * Do not expose either capability as a generic tool. Thread identity survives approved rounds in this
 * instance; it is intentionally not restorable after process loss. No transfer consent is modeled. */
export function createLocalV3CodexFixture(options: {
  readonly workspace: LocalV3ScratchWorkspace;
  readonly kind: FixtureKind;
  readonly owner_id: string;
  readonly current: () => LocalV3CodexBinding | undefined;
  readonly now?: () => number;
}) {
  const { workspace, owner_id, current, now = Date.now } = options;
  if (!Object.hasOwn(LOCAL_V3_CODEX_FIXTURES, options.kind) || typeof owner_id !== "string" || !owner_id ||
      typeof current !== "function" || typeof now !== "function") return fail("refused");
  const fixture = LOCAL_V3_CODEX_FIXTURES[options.kind];
  type ProposalState = {
    binding: LocalV3CodexBinding; plan: LocalV3DispatchPlan; approved: boolean; used: boolean;
  };
  type RunState = { proposal: ProposalState; turn: LocalV3CodexTurn; steer?: "request_plan_review";
    interrupted: boolean; evidence?: LocalV3CodexEvidence; handback?: Readonly<{ request_id: string; digest: string; key: string }> };
  const proposals = new WeakMap<LocalV3CodexProposal, ProposalState>();
  const reviews = new WeakMap<LocalV3CodexReview, ProposalState>();
  let latest: LocalV3CodexProposal | undefined;
  let active: RunState | undefined;
  let thread: Readonly<{ id: string; binding: LocalV3CodexBinding; meter: ReturnType<typeof usageMeter> }> | undefined;
  let cumulativeTokens = 0;
  let cumulativeMicros = 0;

  function readBinding(): LocalV3CodexBinding {
    try {
      const value = current();
      const time = now();
      if (!value || value.owner_id !== owner_id || typeof value.intent_digest !== "string" ||
          SHA256.exec(value.intent_digest)?.[0] !== value.intent_digest || typeof value.idempotency_key !== "string" ||
          value.idempotency_key.length > LOCAL_V3_LIMITS.idempotencyKeyBytes ||
          IDEMPOTENCY_KEY.exec(value.idempotency_key)?.[0] !== value.idempotency_key ||
          !Number.isSafeInteger(value.source_epoch) || value.source_epoch < 1 || value.source_epoch > LOCAL_V3_LIMITS.maxEpoch ||
          !Number.isSafeInteger(value.expires_at) || !Number.isSafeInteger(time) || time < 0 || time >= value.expires_at ||
          (value.round === 1 ? value.parent_request_id !== undefined : !validRequestID(value.parent_request_id)) ||
          value.parent_request_id === value.dispatch_request_id) return fail("stale");
      const { files: _files, diff_stat: _stats, ...scope } = parseLocalV3ContextPack({
        workstream_id: value.workstream_id, task_id: value.task_id, dispatch_request_id: value.dispatch_request_id,
        round: value.round, source_session_id: value.source_session_id, target_session_id: value.target_session_id,
        target_epoch: value.target_epoch, base_sha: value.base_sha, head_sha: value.head_sha,
        files: [], diff_stat: ZERO_STATS,
      });
      assertLocalV3FixtureRevision(workspace, scope.base_sha, scope.head_sha);
      return Object.freeze({ ...scope, source_epoch: value.source_epoch, owner_id: value.owner_id,
        intent_digest: value.intent_digest, idempotency_key: value.idempotency_key,
        expires_at: value.expires_at, parent_request_id: value.parent_request_id });
    } catch (error) {
      if (error instanceof LocalV3CodexFixtureError) throw error;
      return fail(error instanceof LocalV3ContextError && error.code === "refused" ? "refused" : "stale");
    }
  }

  function assertCurrent(binding: LocalV3CodexBinding): void {
    if (JSON.stringify(readBinding()) !== JSON.stringify(binding)) return fail("stale");
  }
  function proposalState(proposal: LocalV3CodexProposal): ProposalState {
    const found = proposals.get(proposal);
    if (!found || proposal !== latest) return fail("refused");
    assertCurrent(found.binding);
    return found;
  }
  function runState(turn: LocalV3CodexTurn): RunState {
    if (!active || active.turn !== turn) return fail("refused");
    return active;
  }

  function assertNextRound(binding: LocalV3CodexBinding): void {
    const prior = active?.proposal.binding;
    if (!thread || !prior || !active?.handback || active.evidence?.status !== "plan_review" ||
        binding.round !== prior.round + 1 || binding.parent_request_id !== active.handback.request_id ||
        binding.dispatch_request_id === prior.dispatch_request_id) return fail("stale");
    const pinned = thread.binding;
    if (binding.workstream_id !== pinned.workstream_id || binding.task_id !== pinned.task_id ||
        binding.owner_id !== pinned.owner_id || binding.base_sha !== pinned.base_sha ||
        binding.source_session_id !== pinned.source_session_id || binding.source_epoch !== pinned.source_epoch ||
        binding.target_session_id !== pinned.target_session_id || binding.target_epoch !== pinned.target_epoch) return fail("stale");
  }

  function open(proposal: LocalV3CodexProposal, resumeID?: string): LocalV3CodexTurn {
    const state = proposalState(proposal);
    const { binding } = state;
    if (state.used) return fail("conflict");
    if (!state.approved) return fail("approval_required");
    if (resumeID === undefined) {
      if (thread || binding.round !== 1) return fail("conflict");
      const id = randomUUID();
      thread = { id, binding, meter: usageMeter(id) };
    } else {
      assertNextRound(binding);
      if (thread?.id !== resumeID) return fail("stale");
    }
    state.used = true;
    state.approved = false;
    if (!thread) return fail("stale");
    const turn = Object.freeze({ thread_id: thread.id, turn_id: randomUUID(),
      thread_method: resumeID === undefined ? "thread/start" : "thread/resume" } as const);
    active = { proposal: state, turn, interrupted: false };
    return turn;
  }

  const coordinator = Object.freeze({
    propose(untrusted: unknown): LocalV3CodexProposal {
      const binding = readBinding();
      let plan;
      try { plan = freezeTree(parseLocalV3DispatchPlan(untrusted)); } catch { return fail("refused"); }
      if (plan.workstream_id !== binding.workstream_id || (plan.executor !== undefined && plan.executor !== "codex") ||
          plan.task_id !== (binding.round === 1 ? undefined : binding.task_id) || plan.parent_request_id !== binding.parent_request_id ||
          plan.idempotency_key !== binding.idempotency_key ||
          localV3IntentDigest("align_dispatch_plan", plan) !== binding.intent_digest ||
          (plan.max_budget_micros !== undefined && plan.max_budget_micros < MUTATION_METER.micros) ||
          plan.steps.length !== 1 || plan.steps.some((step) => step.files.length !== 1 || step.files[0] !== fixture.file) ||
          plan.verify.length !== 1 || plan.verify[0]?.check !== fixture.check) return fail("refused");
      if (latest) {
        const prior = proposals.get(latest);
        if (prior && JSON.stringify(prior.binding) === JSON.stringify(binding) &&
            prior.plan.idempotency_key === plan.idempotency_key) return latest;
        assertNextRound(binding);
      } else if (binding.round !== 1) return fail("stale");
      latest = Object.freeze({ dispatch_request_id: binding.dispatch_request_id, task_id: binding.task_id, round: binding.round });
      proposals.set(latest, { binding, plan, approved: false, used: false });
      return latest;
    },
    start(proposal: LocalV3CodexProposal): LocalV3CodexTurn { return open(proposal); },
    resume(proposal: LocalV3CodexProposal, threadID: string): LocalV3CodexTurn {
      if (typeof threadID !== "string") return fail("refused");
      return open(proposal, threadID);
    },
    steer(turn: LocalV3CodexTurn, decision: "request_plan_review"): "sent" | "unsupported" {
      const run = runState(turn);
      if (run.interrupted || run.evidence || decision !== "request_plan_review" ||
          !run.proposal.plan.replan_if.includes("ambiguous_requirement")) return "unsupported";
      assertCurrent(run.proposal.binding);
      run.steer = decision;
      return "sent";
    },
    interrupt(turn: LocalV3CodexTurn): "sent" | "unsupported" {
      const run = runState(turn);
      if (run.evidence) return "unsupported";
      // The exact in-memory turn is the entire scope; receipt is not terminal or OS containment evidence.
      run.interrupted = true;
      return "sent";
    },
    finish(turn: LocalV3CodexTurn): LocalV3CodexEvidence {
      const run = runState(turn);
      if (run.evidence) return run.evidence; // terminal evidence retrieval only, even if the scope has expired
      if (!run.interrupted) assertCurrent(run.proposal.binding);
      let status: LocalV3CodexEvidence["status"] = "blocked";
      let verification: LocalV3Handback["verification"] = "not_run";
      let diff_stat: Stats | null = null;
      let decision_needed: Decision | undefined;
      if (run.interrupted) {
        status = "interrupted";
        diff_stat = ZERO_STATS; // checkpoint prevented this turn's only possible mutation
      } else if (run.steer) {
        status = "plan_review";
        decision_needed = "ambiguous_requirement";
        diff_stat = ZERO_STATS;
      } else {
        try {
          const before = readLocalV3FixtureFile(workspace, fixture.file);
          if (before !== fixture.before) return refuseFixture();
          replaceLocalV3FixtureFile(workspace, fixture.file, fixture.before, fixture.after);
          const after = readLocalV3FixtureFile(workspace, fixture.file);
          diff_stat = fixtureDiff(before, after);
          verification = after === fixture.after ? "passed" : "failed";
          status = verification === "passed" ? "completed" : "blocked";
        } catch {
          verification = "failed"; // absence of trustworthy local evidence cannot complete a plan
        }
      }
      return closeTurn();

      function refuseFixture(): LocalV3CodexEvidence {
        verification = "failed";
        return closeTurn();
      }
      function closeTurn(): LocalV3CodexEvidence {
        // Fake app-server usage is independent of plan/handback fields and emitted once per turn.
        // Charge the fixture's mutation-attempt meter even if its typed assertion does not pass.
        const delta = status === "interrupted" || status === "plan_review" ? NO_MUTATION_METER : MUTATION_METER;
        cumulativeTokens += delta.tokens;
        cumulativeMicros += delta.micros;
        const usage = thread?.meter({ thread_id: turn.thread_id, turn_id: turn.turn_id,
          tokens: cumulativeTokens, micros: cumulativeMicros });
        if (!usage) return fail("conflict");
        const evidence = freezeTree({ status, verification: { check: fixture.check, status: verification }, diff_stat, usage,
          ...(decision_needed === undefined ? {} : { decision_needed }) });
        run.evidence = evidence;
        return evidence;
      }
    },
    /** `requestID` is allocated by the trusted local journal. Parsed claims can never seed metering or diff counts. */
    handback(turn: LocalV3CodexTurn, requestID: string, untrusted: unknown): LocalV3Handback {
      const run = runState(turn);
      const { binding, plan } = run.proposal;
      assertCurrent(binding);
      const evidence = run.evidence;
      let handback;
      try { handback = parseLocalV3Handback(untrusted); } catch { return fail("refused"); }
      if (!validRequestID(requestID) || requestID === binding.dispatch_request_id || requestID === binding.parent_request_id ||
          !evidence || handback.task_id !== binding.task_id || handback.parent_request_id !== binding.dispatch_request_id ||
          handback.round !== binding.round || handback.epoch !== binding.target_epoch ||
          handback.completed_steps.some((id) => !plan.steps.some((step) => step.id === id)) ||
          (handback.failed_step_id !== undefined && !plan.steps.some((step) => step.id === handback.failed_step_id)) ||
          (evidence.status === "completed" && handback.completed_steps.length !== plan.steps.length) ||
          (evidence.status !== "completed" && handback.completed_steps.length !== 0) ||
          (evidence.verification.status === "not_run" && handback.failed_step_id !== undefined) ||
          handback.status !== (evidence.status === "interrupted" ? "blocked" : evidence.status) ||
          handback.verification !== evidence.verification.status || handback.decision_needed !== evidence.decision_needed) return fail("refused");
      if (evidence.status === "completed") {
        try {
          if (readLocalV3FixtureFile(workspace, fixture.file) !== fixture.after) return fail("stale");
        } catch { return fail("stale"); }
      }
      // A changed claim conflicts with the same receipt even when that claim is discarded from output.
      const digest = localV3IntentDigest("align_handback", handback);
      if (run.handback && (run.handback.request_id !== requestID || run.handback.digest !== digest || run.handback.key !== handback.idempotency_key)) return fail("conflict");
      run.handback = { request_id: requestID, digest, key: handback.idempotency_key };
      const { diff_stat: _claimedDiff, spend_micros: _claimedSpend, ...metadata } = handback;
      return freezeTree({ ...metadata, ...(evidence.diff_stat === null ? {} : { diff_stat: evidence.diff_stat }) });
    },
  });

  const operator = Object.freeze({
    review(proposal: LocalV3CodexProposal): LocalV3CodexReview {
      const state = proposalState(proposal);
      if (state.used) return fail("conflict");
      const review = Object.freeze({ binding: state.binding, plan: state.plan, policy: LOCAL_V3_CODEX_FIXTURE_POLICY });
      reviews.set(review, state);
      return review;
    },
    /** Call only on exact independent human approval of this reviewed plan, never upon a model assertion. */
    approve(review: LocalV3CodexReview): void {
      const state = reviews.get(review);
      if (!state || !latest || proposals.get(latest) !== state) return fail("refused");
      assertCurrent(state.binding);
      if (state.used || state.approved) return fail("conflict");
      const before = readLocalV3FixtureFile(workspace, fixture.file);
      if (before !== fixture.before) return fail("stale");
      reviews.delete(review);
      state.approved = true;
    },
  });
  return Object.freeze({ operator, coordinator });
}

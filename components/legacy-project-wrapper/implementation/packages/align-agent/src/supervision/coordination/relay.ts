import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BridgeJournal } from "./journal.ts";
import type { RelayAttempt } from "./journal.ts";
import { BridgeRunner, checkedCommand, checkedDispatch } from "./runner.ts";
import type { OwnerApproval } from "./runner.ts";
import { FIXTURE_KINDS, WORKSTREAM_SCOPES } from "./types.ts";
import type { ControlCommand, ControlState, DeliveryReceipt, FixtureKind, Task, WorkstreamGrant, WorkstreamScope } from "./types.ts";
import { privateDirectory, readOwnerFile } from "./worktree.ts";

const ID = /^[A-Za-z0-9._:@+-]{1,160}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const TOKEN = /^alnd_[A-Za-z0-9_-]{43}$/;
const RECEIPT_STAGES = ["delivered", "acknowledged", "rejected"] as const;
const CONTROL_STATES = ["dispatched", "interrupt_sent", "process_reaped", "confirmed", "unconfirmed"] as const;
const MAX_RESPONSE = 8192;
const REQUEST_MS = 5000;
type ReceiptStage = typeof RECEIPT_STAGES[number];
type Action = "poll" | "receipt" | "result" | "control-progress";

function object(value: unknown, fields: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid bridge metadata shape");
  const result = value as Record<string, unknown>;
  const keys = fields.split(" ");
  if (Object.keys(result).length !== keys.length || !keys.every((key) => Object.hasOwn(result, key))) throw new Error("Invalid bridge metadata fields");
  return result;
}
function text(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid bridge metadata value");
  return value;
}
function millis(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid bridge timestamp");
  return value;
}

interface Policy {
  readonly origin: string;
  readonly tokenFile: string;
  readonly approval: OwnerApproval;
  readonly scope: string;
}

/**
 * Version 1 owner policy JSON, in a private directory: enabled=true, endpoint=canonical origin,
 * transport=loopback|approved_https, tokenFile=private sibling basename, exact server-issued grant,
 * repository={repoId,root,baseSha}, fixtures=allowlisted fixture kinds. The sibling file holds only the
 * short-lived paired-device access token (optional trailing newline); no refresh or legacy-state reads.
 */
function loadPolicy(file: string): Policy {
  const dir = path.dirname(file);
  if (!path.isAbsolute(file) || privateDirectory(dir) !== dir) throw new Error("Bridge policy needs a canonical private owner directory");
  let decoded: unknown;
  try { decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readOwnerFile(file, 4096))); }
  catch { throw new Error("Bridge policy must be private owner-local JSON"); }
  const p = object(decoded, "version enabled endpoint transport tokenFile grant repository fixtures");
  if (p.version !== 1 || p.enabled !== true || typeof p.endpoint !== "string") throw new Error("Bridge relay is not explicitly enabled");
  let url: URL;
  try { url = new URL(p.endpoint); }
  catch { throw new Error("Bridge endpoint is not an approved origin"); }
  if (p.endpoint !== url.origin || (p.transport === "loopback" ?
    url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) :
    p.transport !== "approved_https" || url.protocol !== "https:")) throw new Error("Bridge endpoint is not an approved origin");
  const tokenName = text(p.tokenFile, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
  const tokenFile = path.join(dir, tokenName);
  if (tokenFile === file) throw new Error("Use a separate private bridge credential file");
  const g = object(p.grant, "grantId workstreamId ownerPrincipal granteePrincipal oauthGrantId adapterId repoId scopes createdAt expiresAt");
  if (!Array.isArray(g.scopes) || !g.scopes.includes("delegate") || !g.scopes.every((x) => WORKSTREAM_SCOPES.includes(x)) ||
      new Set(g.scopes).size !== g.scopes.length) throw new Error("Invalid bridge lifecycle scopes");
  const grant: WorkstreamGrant = { grantId: text(g.grantId, ID), workstreamId: text(g.workstreamId, ID), ownerPrincipal: text(g.ownerPrincipal, ID),
    granteePrincipal: text(g.granteePrincipal, ID), oauthGrantId: text(g.oauthGrantId, ID), adapterId: text(g.adapterId, ID),
    repoId: text(g.repoId, ID), scopes: (g.scopes as WorkstreamScope[]).slice().sort(), createdAt: millis(g.createdAt), expiresAt: millis(g.expiresAt) };
  const r = object(p.repository, "repoId root baseSha");
  if (r.repoId !== grant.repoId || typeof r.root !== "string" || !path.isAbsolute(r.root)) throw new Error("Invalid bridge repository binding");
  const repository = { repoId: grant.repoId, root: r.root, baseSha: text(r.baseSha, SHA) };
  if (!Array.isArray(p.fixtures) || !p.fixtures.length || new Set(p.fixtures).size !== p.fixtures.length ||
      !p.fixtures.every((x) => FIXTURE_KINDS.includes(x))) throw new Error("Invalid bridge fixture list");
  const fixtures = (p.fixtures as FixtureKind[]).slice().sort();
  const now = Date.now();
  if (grant.createdAt > now || grant.expiresAt <= now || grant.createdAt >= grant.expiresAt) throw new Error("Bridge grant is not current");
  const approval = { grant, repository, fixtures };
  const scope = createHash("sha256").update(JSON.stringify([url.origin, approval])).digest("hex");
  return { origin: url.origin, tokenFile, approval, scope };
}

class RetryableRelay extends Error {}

function accessToken(policy: Policy): string {
  const parent = path.dirname(policy.tokenFile);
  if (privateDirectory(parent) !== parent) throw new Error("Bridge credential path changed");
  return text(readOwnerFile(policy.tokenFile, 49).toString("utf8").replace(/\n$/, ""), TOKEN);
}

async function request(policy: Policy, action: Action, metadata: object, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw signal.reason;
  const token = accessToken(policy);
  const url = new URL(`/api/v2/coordination/${action}`, policy.origin);
  const budget = AbortSignal.timeout(REQUEST_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST", redirect: "manual", cache: "no-store",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(metadata), signal: signal ? AbortSignal.any([signal, budget]) : budget,
    });
  } catch { throw new RetryableRelay("Bridge relay request did not complete"); }
  if (response.url !== url.href || response.redirected || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Bridge relay does not follow redirects");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429 || response.status >= 500) throw new RetryableRelay("Bridge server is temporarily unavailable");
    throw new Error(`Bridge server refused ${action} (HTTP ${response.status})`);
  }
  if (!response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    await response.body?.cancel().catch(() => {});
    throw new Error("Bridge server did not return JSON metadata");
  }
  const reader = response.body.getReader();
  const bytes: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      let chunk;
      try { chunk = await reader.read(); }
      catch { throw new RetryableRelay("Bridge reply did not complete"); }
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > MAX_RESPONSE) throw new Error("Bridge reply exceeded metadata limit");
      bytes.push(chunk.value);
    }
  } finally { void reader.cancel().catch(() => {}); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes, length))); }
  catch { throw new Error("Bridge server returned invalid JSON metadata"); }
}

/** Foreground relay. The transport has no live driver hook or above-metadata API. */
export class BridgeRelay {
  readonly #policy: Policy;
  readonly #journal: BridgeJournal;
  readonly #runner: BridgeRunner;
  #cycling = false;
  #closing = false;
  constructor(policyFile: string, stateDirectory: string) {
    this.#policy = loadPolicy(policyFile);
    // Validate the explicit credential before creating durable state. It is never journaled or logged.
    accessToken(this.#policy);
    this.#journal = new BridgeJournal(stateDirectory);
    this.#runner = new BridgeRunner({ journal: this.#journal, relayScope: this.#policy.scope, approval: (t) => this.#approval(t) });
  }
  #approval(t: Task): OwnerApproval | undefined {
    const { approval } = this.#policy;
    const { grant } = approval;
    if (t.grantId !== grant.grantId || t.workstreamId !== grant.workstreamId || t.ownerPrincipal !== grant.ownerPrincipal ||
        t.requesterPrincipal !== grant.granteePrincipal || t.adapterId !== grant.adapterId || t.repoId !== grant.repoId ||
        t.baseSha !== approval.repository.baseSha || !approval.fixtures.includes(t.fixtureKind)) return;
    return approval;
  }
  async close(): Promise<void> {
    if (this.#closing) return;
    if (this.#cycling) throw new Error("Wait for the bridge cycle before closing");
    this.#closing = true;
    this.#runner.cancel();
    await this.#runner.drain();
    this.#journal.close();
  }
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try { await this.cycle(signal); }
      catch (error) { if (!signal.aborted && !(error instanceof RetryableRelay)) throw error; }
      if (!signal.aborted) await delay(1000, undefined, { signal }).catch(() => {});
    }
  }
  async cycle(signal?: AbortSignal): Promise<void> {
    if (this.#cycling || this.#closing) throw new Error("Bridge relay is not ready for another cycle");
    this.#cycling = true;
    try {
      if (Date.now() >= this.#policy.approval.grant.expiresAt) throw new Error("Bridge grant expired");
      this.#runner.recover();
      const { workstreamId } = this.#policy.approval.grant;
      const polled = object(await request(this.#policy, "poll", { workstreamId }, signal), "dispatch control");
      if (signal?.aborted) return;
      if (polled.dispatch !== null) {
        const dispatch = checkedDispatch(polled.dispatch as Parameters<BridgeRunner["start"]>[0], Date.now());
        if (!this.#approval(dispatch.task)) throw new Error("Relay offer does not match the local owner policy");
        const claim = this.#runner.start(dispatch);
        // The journal, not the completion promise, supplies every outbound event.
        void claim.completion?.catch(() => {});
      }
      if (polled.control !== null) this.#receiveStop(polled.control);
      for (const item of this.#journal.relayPending(this.#policy.scope, Date.now())) await this.#publish(item, signal);
    } finally { this.#cycling = false; }
  }
  #receiveStop(raw: unknown): void {
    // The server may return a previously reported intermediate state; don't execute it again.
    const c = object(raw, "commandId taskId attemptId issuerPrincipal adapterId verb idempotencyKey requestedAt state recordedAt");
    if (!["dispatched", "interrupt_sent", "process_reaped"].includes(String(c.state))) throw new Error("Invalid relay STOP state");
    const command = checkedCommand({ ...c, state: "dispatched" } as ControlCommand);
    const { grant } = this.#policy.approval;
    if (command.adapterId !== grant.adapterId || command.issuerPrincipal !== grant.granteePrincipal || !grant.scopes.includes("stop")) return;
    const bound = this.#journal.relayAttempt(command.attemptId, this.#policy.scope);
    if (!bound || bound.local.taskId !== command.taskId || bound.receiptStage !== "acknowledged") return;
    if (this.#journal.getControl(command) || c.state !== "dispatched") return;
    if (bound.local.state === "orphaned_timeout") {
      this.#journal.relayMarkOrphanStop(this.#policy.scope, command, Date.now());
      return;
    }
    if (bound.local.state !== "active") return;
    try { void this.#runner.stop(command).catch(() => {}); }
    catch { /* Never signal a run that this instance cannot positively own. */ }
  }
  async #receipt(item: RelayAttempt, stage: ReceiptStage, signal?: AbortSignal): Promise<RelayAttempt> {
    const { taskId, attemptId, dispatchSeq } = item.local;
    const response = object(await request(this.#policy, "receipt", { taskId, attemptId, deliverySeq: dispatchSeq, stage }, signal),
      "receiptId taskId attemptId deliverySeq adapterId stage recordedAt") as unknown as DeliveryReceipt;
    text(response.receiptId, ID);
    millis(response.recordedAt);
    const seq = millis(response.deliverySeq);
    if (response.taskId !== taskId || response.attemptId !== attemptId || response.adapterId !== this.#policy.approval.grant.adapterId ||
        response.stage !== stage || seq <= (item.receiptSeq ?? dispatchSeq)) throw new Error("Mismatched bridge receipt");
    const { scope } = this.#policy;
    this.#journal.relayReceipt(scope, attemptId, stage, seq);
    const current = this.#journal.relayAttempt(attemptId, scope)!;
    if ((current.receiptSeq ?? 0) < seq || ((current.receiptSeq ?? 0) === seq && current.receiptStage !== stage)) {
      throw new Error("Bridge receipt could not be durably recorded");
    }
    return current;
  }
  async #publish(item: RelayAttempt, signal?: AbortSignal): Promise<void> {
    const { attemptId, taskId } = item.local;
    const { scope } = this.#policy;
    const now = Date.now();
    const pending = this.#journal.relayResult(scope, attemptId, now);
    try {
      if (pending && item.local.delivery !== "acknowledged") {
        if (pending.result.status !== "failed") throw new Error("Bridge pre-ACK result must be a refusal");
        if (item.receiptStage !== "rejected") await this.#receipt(item, "rejected", signal);
        this.#journal.accept(pending.deliveryKey, Date.now());
        return;
      }
      if (!item.receiptStage) item = await this.#receipt(item, "delivered", signal);
      if (item.local.delivery !== "acknowledged") return;
      if (item.receiptStage === "delivered") item = await this.#receipt(item, "acknowledged", signal);
      if (item.receiptStage !== "acknowledged") return;
      const history = this.#journal.relayControl(attemptId).slice(1);
      for (let i = item.controlSteps; i < history.length; i++) {
        const control = history[i];
        const { commandId, state } = control;
        const projection = { taskId, attemptId, commandId, state,
          ...(state === "confirmed" ? { scope: control.evidence.scope } : state === "unconfirmed" ? { reason: control.evidence.reason } : {}) };
        const confirmed = await request(this.#policy, "control-progress", projection, signal);
        this.#validateControl(confirmed, control);
        if (!this.#journal.relayControlSent(scope, attemptId, i) &&
            (this.#journal.relayAttempt(attemptId, scope)?.controlSteps ?? 0) <= i) {
          throw new Error("Bridge control progress could not be durably recorded");
        }
      }
      if (!pending) return;
      const { result } = pending;
      const body = result.status === "stopped" ? { taskId, attemptId, status: result.status, stopCommandId: result.stopCommandId }
        : { taskId, attemptId, status: result.status };
      const echo = object(await request(this.#policy, "result", body, signal), Object.keys(body).join(" "));
      if (!Object.entries(body).every(([k, v]) => echo[k] === v)) throw new Error("Mismatched bridge result reply");
      this.#journal.accept(pending.deliveryKey, Date.now());
    } catch (error) {
      if (pending && error instanceof RetryableRelay) this.#journal.retry(pending, now);
      throw error;
    }
  }
  #validateControl(raw: unknown, control: ControlCommand): void {
    const { state } = control;
    const terminal = state === "confirmed" || state === "unconfirmed";
    const echo = object(raw, "commandId taskId attemptId issuerPrincipal adapterId verb idempotencyKey requestedAt state recordedAt" + (terminal ? " evidence" : ""));
    if (!(CONTROL_STATES as readonly ControlState[]).includes(state) || !["commandId", "taskId", "attemptId", "issuerPrincipal", "adapterId", "verb", "idempotencyKey", "requestedAt", "state"].every((k) => echo[k] === control[k as keyof ControlCommand])) {
      throw new Error("Mismatched bridge control reply");
    }
    millis(echo.recordedAt);
    if (terminal) {
      const proof = object(echo.evidence, state === "confirmed" ? "status scope observedAt" : "status reason observedAt");
      if (proof.status !== control.evidence.status || (state === "confirmed" ? proof.scope !== control.evidence.scope : proof.reason !== control.evidence.reason)) {
        throw new Error("Mismatched bridge control evidence");
      }
      millis(proof.observedAt);
    }
  }
}

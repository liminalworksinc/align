// The single choke point between a prepared request and the transport. It does not trust its caller: the grant is
// rechecked against the actual bytes right before the write, money is reserved first, and every attempt that got as
// far as a reservation is recorded. If the daemon stops between the reservation and the write, no byte has left and no
// row is written, and the reservation still counts for that day when the daemon starts again. Nothing in this file logs.
import { destinationAudience, destinationPort, destinationScheme, parseResponseForProvider } from "./provider.ts";
import type { ReviewProvider } from "./provider.ts";
import type {
  DispatchOutcome, Grant, GrantCheck, GrantClaim, RefusalCode, SendState, TokenUsage, Transport, TransportResult, V3Config, WireFacts,
} from "./types.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
/**
 * The provider sends nothing until it has written the whole answer, so the wait has to cover writing every output token
 * the request allows. This is a slow rate (20 tokens a second). An answer cut off by the wait is billed and lost, and
 * it is never asked for again automatically, so waiting too long costs less than giving up too early.
 */
const ANSWER_MS_PER_OUTPUT_TOKEN = 50;

export interface BrokerPorts {
  /** Atomically verify and consume the grant for exactly these bytes. Must be called once, right before the write. */
  readonly consumeGrant: (grant: Grant, claim: GrantClaim, actualBytes: Buffer, now: number) => GrantCheck;
  /** Reserve worst-case cost. Null means the daily limit would be passed. */
  readonly reserveSpend: (conversationId: string, micros: number, now: number) => string | null;
  readonly settleSpend: (reservationId: string, actualMicros: number) => void;
  readonly keepSpend: (reservationId: string) => void;
  readonly releaseSpend: (reservationId: string) => void;
  readonly worstCaseMicros: (inputBytes: number, maxOutputTokens: number) => number;
  readonly actualMicros: (inputTokens: number, outputTokens: number, usage?: TokenUsage) => number;
  /** Optional usage-aware settlement hook (falls back to actualMicros when omitted). */
  readonly actualUsageMicros?: (usage: TokenUsage) => number;
  /** Persist one transfer row with its exact bytes. Returns a row id. */
  readonly recordTransfer: (row: BrokerTransfer, bytes: Buffer, now: number) => number;
  readonly updateTransfer: (id: number,
    patch: { outcome: BrokerTransfer["outcome"]; inputTokens?: number; outputTokens?: number; costMicros?: number }) => void;
}
export interface BrokerTransfer {
  readonly grantId: string; readonly ruleId: string; readonly conversationId: string; readonly turn: number; readonly step: number;
  readonly direction: "to_provider"; readonly destination: string; readonly account: string; readonly model: string;
  readonly redactions: number; readonly outcome: "sent" | "unknown" | "refused" | "discarded";
  readonly inputTokens?: number; readonly outputTokens?: number; readonly costMicros?: number;
}
export interface DispatchRequest {
  readonly grant: Grant; readonly claim: GrantClaim; readonly body: Buffer;
  readonly maxOutputTokens: number; readonly redactions: number;
  /**
   * True while the rule and conversation that authorized this request are still valid. Checked before the write and
   * again before the result is released.
   */
  readonly stillAuthorized: () => boolean;
  /**
   * The fingerprint of the provider key the rule was approved with. When the transport is about to send with another
   * key, nothing is written. Left out by callers that hold no rule, such as the setup check.
   */
  readonly keyId?: string | null;
}

type GateState = "unchecked" | "ok" | RefusalCode;
type TransferExtra = Pick<BrokerTransfer, "inputTokens" | "outputTokens" | "costMicros">;
interface Prepared {
  readonly grant: Grant;
  readonly claim: GrantClaim;
  /** A private copy, so the bytes checked against the grant are the bytes written and recorded. */
  readonly body: Buffer;
  readonly maxOutputTokens: number;
  readonly stillAuthorized: () => boolean;
  readonly keyId: string | null;
  readonly row: Omit<BrokerTransfer, "outcome" | keyof TransferExtra>;
}

/** Anything that is not a known failure counts as invalid. */
function grantRefusal(check: GrantCheck): RefusalCode {
  return check === "mismatch" ? "grant_mismatch" : check === "expired" ? "grant_expired" : check === "used" ? "grant_used"
    : "grant_invalid";
}
function refused(reason: RefusalCode, httpStatus?: number | null): DispatchOutcome {
  return typeof httpStatus === "number" ? { outcome: "refused", reason, httpStatus } : { outcome: "refused", reason };
}
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
/** A port or caller callback that throws counts as the refusing answer for its step. */
function attempt<T>(work: () => T, onThrow: T): T {
  try { return work(); } catch { return onThrow; }
}

export class Broker {
  readonly #ports: BrokerPorts;
  readonly #cfg: V3Config;
  readonly #transport: Transport;
  readonly #provider: ReviewProvider | null;
  readonly #inFlight = new Set<string>();

  constructor(ports: BrokerPorts, cfg: V3Config, transport: Transport, provider?: ReviewProvider) {
    this.#ports = ports;
    this.#cfg = cfg;
    this.#transport = transport;
    this.#provider = provider ?? null;
  }

  async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const prepared = attempt(() => this.#prepare(request), null);
    if (!prepared) return refused("grant_invalid");
    const conversationId = prepared.claim.conversationId;
    if (this.#inFlight.has(conversationId)) return refused("conversation_closed");
    this.#inFlight.add(conversationId);
    try {
      return await this.#run(prepared);
    } catch {
      return refused("send_unknown"); // Not reachable by design. If it ever is, the caller must not retry.
    } finally {
      this.#inFlight.delete(conversationId);
    }
  }

  /** Shape checks with no side effects. Null means the request is not one this broker may carry. */
  #prepare(request: DispatchRequest): Prepared | null {
    const { destination, limits } = this.#cfg;
    const audience = destinationAudience(destination);
    const { grant, claim, body, maxOutputTokens, redactions, stillAuthorized } = request;
    if (!grant || !isName(grant.id) || !claim || claim.kind !== "dispatch" ||
        claim.audience !== audience ||
        // The grant names the account label and the model, and they are the ones this broker sends with.
        claim.account !== destination.account || claim.model !== destination.model ||
        (request.keyId !== undefined && request.keyId !== null && !isName(request.keyId)) ||
        this.#transport.host !== destination.host || this.#transport.path !== destination.path ||
        (this.#transport.scheme !== undefined && this.#transport.scheme !== destinationScheme(destination)) ||
        (this.#transport.port !== undefined && this.#transport.port !== destinationPort(destination)) ||
        !isName(claim.ruleId) || !isName(claim.conversationId) || !isCount(claim.turn) || !isCount(claim.step) ||
        !Buffer.isBuffer(body) || body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES ||
        !isCount(maxOutputTokens) || maxOutputTokens === 0 || maxOutputTokens > limits.outputTokens ||
        !isCount(redactions) || typeof stillAuthorized !== "function") return null;
    return {
      grant, claim, body: Buffer.from(body), maxOutputTokens, stillAuthorized, keyId: request.keyId ?? null,
      row: Object.freeze({
        grantId: grant.id, ruleId: claim.ruleId, conversationId: claim.conversationId, turn: claim.turn, step: claim.step,
        direction: "to_provider", destination: audience, account: destination.account,
        model: destination.model, redactions,
      }),
    };
  }

  async #run(prepared: Prepared): Promise<DispatchOutcome> {
    const ports = this.#ports;
    const cfg = this.#cfg;
    const { grant, claim, body, maxOutputTokens, row } = prepared;
    const authorized = () => attempt(() => prepared.stillAuthorized() === true, false);
    const record = (outcome: BrokerTransfer["outcome"], extra: TransferExtra = {}): number | null => attempt(() => {
      const id = ports.recordTransfer({ ...row, outcome, ...extra }, body, cfg.now());
      return Number.isSafeInteger(id) ? id : null;
    }, null);
    const discard = (id: number | null) => {
      if (id !== null) attempt(() => ports.updateTransfer(id, { outcome: "discarded" }), undefined);
    };

    if (!authorized()) return refused("authority_ended");

    const worst = attempt(() => ports.worstCaseMicros(body.byteLength, maxOutputTokens), null);
    const reservation = isCount(worst) ? attempt(() => ports.reserveSpend(claim.conversationId, worst, cfg.now()), null) : null;
    if (!isCount(worst) || !isName(reservation)) {
      record("refused");
      return refused("spend_cap_reached");
    }

    let gate = "unchecked" as GateState;
    // The receipt row for this send. It is written before the first byte, as "unknown", and updated afterwards, so a
    // crash between the write and the response still leaves a record of what may have left the machine.
    let receipt: number | null = null;
    const finalize = (outcome: BrokerTransfer["outcome"], extra: TransferExtra = {}): number | null => {
      if (receipt === null) return record(outcome, extra);
      const id = receipt;
      return attempt(() => { ports.updateTransfer(id, { outcome, ...extra }); return id; }, null);
    };
    const beforeWrite = (wire?: WireFacts): boolean => {
      if (gate !== "unchecked") return false; // One check per dispatch. A grant is never consumed twice.
      if (!authorized()) { gate = "authority_ended"; return false; }
      // The rule was approved with one provider key. Another key in this request's header suspends the rule.
      if (prepared.keyId !== null && wire !== undefined && wire.keyId !== prepared.keyId) { gate = "rule_suspended"; return false; }
      const check = attempt<GrantCheck>(() => ports.consumeGrant(grant, claim, body, cfg.now()), "invalid");
      gate = check === "ok" ? "ok" : grantRefusal(check);
      if (gate !== "ok") return false;
      receipt = record("unknown", { costMicros: worst });
      if (receipt === null) { gate = "record_failed"; return false; } // No receipt, no send.
      return true;
    };
    let result: TransportResult;
    try {
      const timeoutMs = cfg.limits.requestTimeoutMs + maxOutputTokens * ANSWER_MS_PER_OUTPUT_TOKEN;
      result = await this.#transport.post(body, { timeoutMs, beforeWrite });
    } catch {
      result = { send: gate === "ok" ? "unknown" : "no_send", status: null, body: null };
    }
    // A transport that reports a write the gate did not allow broke its contract. Treat that as uncertain.
    const send: SendState = result.send === "no_send" || gate === "ok" ? result.send : "unknown";

    if (send === "no_send") {
      attempt(() => ports.releaseSpend(reservation), undefined);
      finalize("refused", { costMicros: 0 });
      return refused(gate === "ok" || gate === "unchecked" ? "send_failed" : gate);
    }

    if (send === "sent") {
      const status = result.status;
      const response = status === 200 && result.body
        ? (this.#provider ? this.#provider.parseResponse(result.body) : parseResponseForProvider(cfg.destination.provider, result.body))
        : null;
      if (response) {
        const { inputTokens, outputTokens, usage } = response;
        // Money and the receipt come before release. If either cannot be written, the response is withheld.
        const cost = attempt(() => {
          let actual: number;
          if (ports.actualUsageMicros && usage) {
            actual = ports.actualUsageMicros(usage);
          } else if (inputTokens !== null && outputTokens !== null) {
            actual = usage !== undefined
              ? ports.actualMicros(inputTokens, outputTokens, usage)
              : ports.actualMicros(inputTokens, outputTokens);
          } else {
            actual = worst;
          }
          if (!isCount(actual)) return null;
          ports.settleSpend(reservation, actual);
          return actual;
        }, null);
        if (cost === null) attempt(() => ports.keepSpend(reservation), undefined);
        const id = finalize(cost === null ? "discarded" : "sent", {
          ...(inputTokens !== null ? { inputTokens } : {}), ...(outputTokens !== null ? { outputTokens } : {}),
          costMicros: cost ?? worst,
        });
        if (cost === null || id === null) return refused("record_failed");
        if (!authorized()) {
          discard(id);
          return refused("authority_ended");
        }
        return { outcome: "sent", response, costMicros: cost };
      }
      // The provider rejected a 4xx request before generating anything. Any other failure may have been billed.
      const rejected = status !== null && status >= 400 && status <= 499;
      if (rejected) attempt(() => ports.settleSpend(reservation, 0), undefined);
      else attempt(() => ports.keepSpend(reservation), undefined);
      finalize("sent", { costMicros: rejected ? 0 : worst });
      return refused("bad_response", status);
    }

    // Unknown: the bytes may have arrived. Keep the money and never retry.
    attempt(() => ports.keepSpend(reservation), undefined);
    finalize("unknown", { costMicros: worst });
    return { outcome: "unknown", costMicros: worst };
  }
}

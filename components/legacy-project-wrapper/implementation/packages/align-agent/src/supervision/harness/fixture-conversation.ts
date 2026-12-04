import {
  EXAMPLE_SCOPE, FOLLOW_UPS, LOCAL_FALLBACK, MAX_FIXTURE_TURNS, REVIEW_EXAMPLE, WEB_EXAMPLE,
} from "./fixture-examples.ts";

const TOOL = "align_fixture_conversation";
const SIMPLE_ACTIONS = Object.freeze([
  "request_confirmation", "start_review", "receipt", "end_review", "pause_handoffs",
  "resume_handoffs", "request_held_confirmation", "withdraw_handoff",
] as const);

type FollowUp = typeof FOLLOW_UPS[number];
type Action = { action: typeof SIMPLE_ACTIONS[number] }
  | { action: "prepare"; example: typeof REVIEW_EXAMPLE | typeof WEB_EXAMPLE }
  | { action: "follow_up"; question: FollowUp };

type MaybeAsync<T> = T | Promise<T>;
type TurnOutcome = "confirmation_required" | "scope_unavailable" | "not_sent" | "dispatch_unknown"
  | "awaiting_return" | "result_discarded" | "result_used";

/** Trusted test composition only. Not handlers injectable by MCP clients. The
 * core owns every authority decision, original deadline, and race boundary. */
export interface FixtureConversationCore {
  /** Inert staging only; prepared means nothing was sent or run. */
  prepare(example: typeof REVIEW_EXAMPLE): MaybeAsync<"prepared" | "unavailable">;
  /** Requests external review of a decision. Does not collect or return proof. */
  requestConfirmation(target: "review" | "held_handoff"): MaybeAsync<"requested" | "unavailable">;
  /** Rechecks independently established fixture authority on every invocation.
   * confirmation_required must mean no attempt/dispatch occurred. A result used
   * on an allowed local surface says nothing about return to this conversation. */
  runTurn(request: {
    readonly example: typeof REVIEW_EXAMPLE;
    readonly question: "initial" | FollowUp;
    readonly turn: number;
  }): MaybeAsync<TurnOutcome>;
  /** Revokes future turns only. Never asserts runtime STOP. */
  endReview(): MaybeAsync<"ended" | "unknown">;
  /** Any "shared" outcome is a simulated authoritative observation, not imposed here. */
  pauseHandoffs(): MaybeAsync<"paused" | "unknown">;
  /** Reopens new requests only. Neither releases holds nor renews review authority. */
  resumeHandoffs(): MaybeAsync<"resumed" | "unknown">;
  /** The single generated handoff; reports the authoritative race outcome. */
  withdrawHandoff(): MaybeAsync<"withdrawn" | "too_late" | "unknown">;
}

type ReceiptStatus = "staged" | Exclude<TurnOutcome, "confirmation_required" | "scope_unavailable">;
type SafeReceipt = {
  readonly scope: "generated_fixture";
  readonly origin: typeof EXAMPLE_SCOPE.from;
  readonly reviewer: typeof EXAMPLE_SCOPE.to;
  readonly destination: typeof EXAMPLE_SCOPE.destination;
  readonly turn: number;
  readonly status: ReceiptStatus;
  readonly dispatch: "not_sent" | "simulated_send" | "unknown";
};

type Reply = {
  readonly mode: "fixture_only";
  readonly status: string;
  readonly message: string;
  readonly scope?: typeof EXAMPLE_SCOPE;
  readonly receipt?: SafeReceipt;
  readonly localFallback?: typeof LOCAL_FALLBACK;
};

function reply(status: string, message: string, fields: Pick<Reply, "scope" | "receipt" | "localFallback"> = {}): Reply {
  return { mode: "fixture_only", status, message, ...fields };
}

function shape(fields: Record<string, object>) {
  return { type: "object", properties: fields, required: Object.keys(fields), additionalProperties: false };
}

function toolDefinition() {
  return {
    name: TOOL,
    description: "Rehearse a generated Align conversation with no approval, real input, or provider. Not a live connector.",
    inputSchema: {
      type: "object",
      oneOf: [
        shape({ action: { const: "prepare" }, example: { enum: [REVIEW_EXAMPLE, WEB_EXAMPLE] } }),
        shape({ action: { const: "follow_up" }, question: { enum: [...FOLLOW_UPS] } }),
        shape({ action: { enum: [...SIMPLE_ACTIONS] } }),
      ],
    },
  };
}

/** Validates the same closed choices described in the listing. No text, paths,
 * target/account selectors, authority inputs or extra fields cross this seam. */
function parse(raw: unknown): Action | undefined {
  if (raw === null || typeof raw !== "object") return;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return;
  const keys = Reflect.ownKeys(raw);
  if (keys.length < 1 || keys.length > 2) return;
  const value = (key: string): unknown => Object.getOwnPropertyDescriptor(raw, key)?.value;
  const action = value("action");
  if (action === "prepare" && keys.length === 2) {
    const example = value("example");
    if (example === REVIEW_EXAMPLE || example === WEB_EXAMPLE) return { action, example };
  }
  if (action === "follow_up" && keys.length === 2) {
    const question = value("question");
    if (question === "returning_reader" || question === "next_action") return { action, question };
  }
  if (keys.length === 1) {
    for (const known of SIMPLE_ACTIONS) if (known === action) return { action: known };
  }
}

/** In-process MCP tool surface, for one generated conversation. No MCP server,
 * runtime registration, network transport, or default adapter is created. */
export function createFixtureConversationAdapter(options: {
  readonly optIn?: boolean;
  readonly core: FixtureConversationCore;
}) {
  if (options.optIn !== true) return undefined;
  const core = options.core;
  let review: "empty" | "prepared" | "confirmation_requested" | "closed" = "empty";
  let paused = false;
  let localPauseRevision = 0;
  let busy = false;

  let attempts = 0;
  const asked = new Set<FollowUp>();
  let receipt: SafeReceipt | undefined;

  function reviewClosed() { return review === "closed"; }

  function pauseLocally() {
    paused = true;
    localPauseRevision++;
    // This single-review rehearsal never reopens an old review on resume.
    if (review !== "empty") review = "closed";
  }

  function record(status: ReceiptStatus) {
    const dispatch = status === "dispatch_unknown" ? "unknown"
      : status === "staged" || status === "not_sent" ? "not_sent" : "simulated_send";
    receipt = {
      scope: "generated_fixture", origin: EXAMPLE_SCOPE.from, reviewer: EXAMPLE_SCOPE.to,
      destination: EXAMPLE_SCOPE.destination, turn: attempts, status, dispatch,
    };
  }

  async function turn(question: "initial" | FollowUp): Promise<Reply> {
    if (review !== "confirmation_requested" || paused) {
      return reply("review_unavailable", "A current separate decision and an unpaused fixture are required. No turn requested.");
    }
    if (attempts >= MAX_FIXTURE_TURNS || (question === "initial" ? attempts !== 0 : attempts === 0 || asked.has(question))) {
      return reply("turn_unavailable", "No turn requested. Start once, then choose an unused generated follow-up within the limit.");
    }
    let result: TurnOutcome;
    try {
      result = await core.runTurn({ example: REVIEW_EXAMPLE, question, turn: attempts + 1 });
    } catch {
      result = "dispatch_unknown";
    }
    if (result === "confirmation_required") {
      return reply(result, "Waiting for a separate fixture decision. Nothing was sent for this turn. Chat is not approval.");
    }
    if (result === "scope_unavailable") {
      review = "closed";
      return reply(result, "The core refused the current scope. No new turn ran. This review will not renew or change targets.");
    }
    attempts++;
    if (question !== "initial") asked.add(question);
    switch (result) {
      case "result_used":
        record(result);
        return reply(result, "The core released the generated result for local use only. No result was returned to this conversation.");
      case "awaiting_return":
        record(result);
        review = "closed";
        return reply(result, "Simulated send recorded. Separate local result-use permission is pending; no result is available here and no further turns will be requested.", { localFallback: LOCAL_FALLBACK });
      case "result_discarded":
        record(result);
        review = "closed";
        return reply(result, "Simulated send recorded. The result was discarded by the core. Nothing from the result was returned here.", { localFallback: LOCAL_FALLBACK });
      case "not_sent":
        record(result);
        review = "closed";
        return reply(result, "The core reported no send. This review won't retry or switch routes.", { localFallback: LOCAL_FALLBACK });
      default:
        record("dispatch_unknown");
        review = "closed";
        return reply("dispatch_unknown", "Simulated send status is unknown. Reconcile outside this conversation; no retry or alternate route.");
    }
  }

  async function run(action: Action): Promise<Reply> {
    switch (action.action) {
      case "prepare": {
        if (action.example === WEB_EXAMPLE) {
          return reply("unverified_origin", "Claude Web import isn't available here. No verified selected export; Align hasn't attached the conversation.");
        }
        if (paused || review !== "empty") return reply("prepare_unavailable", "No new draft was prepared in this fixture.");
        if (await core.prepare(REVIEW_EXAMPLE) !== "prepared") return reply("prepare_unavailable", "The core did not confirm staging.");
        const blocked = paused || reviewClosed();
        review = blocked ? "closed" : "prepared";
        record("staged");
        return blocked
          ? reply("staged_while_closed", "The earlier draft was staged locally. Nothing ran or was sent; this draft won't reopen here.")
          : reply("prepared", "Generated draft staged locally. Nothing ran or was sent. No Goal needed.", { scope: EXAMPLE_SCOPE });
      }
      case "request_confirmation":
        if (paused || review !== "prepared") return reply("confirmation_unavailable", "No decision was requested.");
        if (await core.requestConfirmation("review") !== "requested") return reply("confirmation_unavailable", "The core did not confirm a decision request.");
        if (paused || reviewClosed()) return reply("confirmation_requested_while_closed", "The core confirmed an earlier decision request. This conversation won't start the review.");
        review = "confirmation_requested";
        return reply("confirmation_requested", "Separate fixture decision requested; this conversation cannot approve it. No turn was requested.");
      case "start_review": return turn("initial");
      case "follow_up": return turn(action.question);
      case "receipt":
        return receipt ? reply("receipt", "Last observed fixture review event only; no content, proof or payload locator.", { receipt: { ...receipt } })
          : reply("no_receipt", "No fixture review event has been observed.");
      case "end_review":
        // A closed local conversation does not imply that core authority was revoked.
        review = "closed";
        return await core.endReview() === "ended"
          ? reply("ended", "Core confirmed that future review turns are revoked. Runtime stop is not verified.")
          : reply("end_unknown", "No further turns here. Core revocation and runtime stop are not confirmed.");
      case "pause_handoffs":
        return await core.pauseHandoffs() === "paused"
          ? reply("paused", "Paused locally; shared fixture pause confirmed. Undelivered holds keep their original deadlines. No recall or stop.")
          : reply("pause_local", "Paused locally. Shared pause not confirmed. No recall or stop.");
      case "resume_handoffs": {
        if (!paused) return reply("not_paused", "No local pause to resume. Nothing was replayed.");
        const revision = localPauseRevision;
        if (await core.resumeHandoffs() !== "resumed") return reply("resume_unknown", "Still paused locally; the core did not confirm resume. Nothing was replayed.");
        if (revision !== localPauseRevision) return reply("pause_local", "A newer local pause remains in effect. Nothing was replayed.");
        paused = false;
        return reply("resumed", "New handoffs may be requested. Held items retain their deadlines and still need fresh confirmation and current checks. Nothing was released.");
      }
      case "request_held_confirmation":
        if (paused) return reply("held", "Still paused locally. No decision requested; withdrawal remains available.");
        return await core.requestConfirmation("held_handoff") === "requested"
          ? reply("confirmation_requested", "Fresh decision requested for the eligible held fixture item. This does not clear the hold or release the item.")
          : reply("confirmation_unavailable", "The core did not confirm a decision request for a live held item. Nothing was released.");
      case "withdraw_handoff": {
        const result = await core.withdrawHandoff();
        if (result === "withdrawn") return reply(result, "Core confirmed withdrawal before delivery in the fixture.");
        if (result === "too_late") return reply(result, "The fixture item passed the withdrawal boundary. It can't be recalled here.");
        return reply("withdrawal_unknown", "Withdrawal is unconfirmed. Reconcile with the core; don't assume the item was withdrawn.");
      }
    }
  }

  return Object.freeze({
    listTools: () => ({ tools: [toolDefinition()] }),
    async callTool(name: unknown, args: unknown) {
      let action: Action | undefined;
      try { if (name === TOOL) action = parse(args); } catch { /* Reject non-JSON input without reflection. */ }
      let output: Reply;
      if (!action) output = reply("invalid_request", "Only generated fixture tools and their closed choices are accepted.");
      else if (busy) {
        if (action.action === "pause_handoffs") {
          pauseLocally();
          output = reply("pause_local", "Paused locally. No shared pause was requested while another call was in progress. No recall or stop.");
        } else if (action.action === "end_review") {
          review = "closed";
          output = reply("end_unknown", "No further turns here. Core revocation was not requested while another call was in progress; runtime stop is not verified.");
        } else {
          output = reply("busy", "Another fixture call is in progress. This action was not applied. No automatic retry.");
        }
      } else {
        busy = true;
        if (action.action === "pause_handoffs") pauseLocally();
        try {
          output = await run(action);
        } catch {
          // Exceptions may contain core internals. Never echo them or claim success.
          if (action.action === "prepare" || action.action === "request_confirmation") review = "closed";
          output = reply("core_unconfirmed", "The core did not confirm the action. Do not assume success or retry automatically.");
        } finally {
          busy = false;
        }
      }
      const { scope, receipt, localFallback } = output;
      const text = scope
        ? `${output.message}\nFrom: ${scope.from}\nTo: ${scope.to}\nScope: ${scope.scope}\nDestination: ${scope.destination}\nLimits: ${scope.limits}\nNext: ${scope.whatHappensNext}`
        : receipt
          ? `${output.message}\nFrom: ${receipt.origin}\nTo: ${receipt.reviewer} → ${receipt.destination}\nTurn: ${receipt.turn}; status: ${receipt.status}; dispatch: ${receipt.dispatch}.`
          : localFallback ? `${output.message}\n${localFallback}` : output.message;
      return {
        isError: output.status === "invalid_request",
        content: [{ type: "text" as const, text }],
        structuredContent: output,
      };
    },
  });
}

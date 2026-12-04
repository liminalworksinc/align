import { setTimeout as delay } from "node:timers/promises";
import { TextDecoder } from "node:util";
import {
  LOCAL_V3_LIMITS as limits, LOCAL_V3_REQUEST_STATES, parseLocalV3Request, parseLocalV3Session,
  parseLocalV3ToolInput, type LocalV3Request, type LocalV3Session, type LocalV3ToolInput, type LocalV3ToolName,
} from "../coordination/local-v3.ts";
import { LOCAL_V3_TOOL_NAMES, localV3ToolsListResult } from "./local-v3-listed.ts";

// Applied to raw arguments before decoding. Larger, escaped representations of otherwise valid
// inputs can be refused. A future transport must independently bound its envelope while reading it.
export const LOCAL_V3_ARGUMENT_BYTES = 32_768;
const SESSION_LIMIT = 32;
const MAX_WAITERS = 8;
const POLL_MS = 250;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface LocalV3FixtureBinding {
  readonly owner_id: string;
  readonly workstream_id: string;
  readonly session_id: string;
  readonly epoch: number;
}

type Input<K extends LocalV3ToolName> = LocalV3ToolInput<K>;
const receiptFields = [
  "request_id", "workstream_id", "target_session_id", "target_epoch", "kind", "state", "task_id", "round",
  "parent_request_id", "handback_status", "verification", "decision_needed",
] as const satisfies readonly (keyof LocalV3Request)[];
export type LocalV3FixtureReceipt = Pick<LocalV3Request, (typeof receiptFields)[number]>;

/** Trusted, synchronous, fixture-only storage adapters, not execution adapters. Mutations can only
 * record inert proposals or replay their receipts. Adapters must recheck current owner/sender/target
 * binding, expiry, lineage and idempotency in the same transaction as the write, and authorize all
 * reads including every poll. Return null for unavailable/unauthorized rows. Do not persist prose. */
export interface LocalV3FixtureEffects {
  isCurrent(binding: LocalV3FixtureBinding): boolean;
  sessions(binding: LocalV3FixtureBinding): readonly LocalV3Session[];
  proposeSend(binding: LocalV3FixtureBinding, input: Omit<Input<"align_send">, "wait_sec">): LocalV3FixtureReceipt | null;
  proposePlan(binding: LocalV3FixtureBinding, input: Input<"align_dispatch_plan">): LocalV3FixtureReceipt | null;
  proposeHandback(binding: LocalV3FixtureBinding, input: Input<"align_handback">): LocalV3FixtureReceipt | null;
  poll(binding: LocalV3FixtureBinding, input: { readonly id: string }): LocalV3FixtureReceipt | null;
}

type ControlInput = Input<"align_control">;
export type LocalV3FixtureControlReceipt =
  | { readonly action: "stop"; readonly target_id: string; readonly status: "confirmed" | "unconfirmed" }
  | { readonly action: "grant_budget"; readonly target_id: string; readonly status: "applied" }
  | { readonly action: "ack_alert"; readonly target_id: string; readonly status: "acknowledged" };

type Code = "unknown_tool" | "invalid_arguments" | "not_available" | "control_refused" | "invalid_result" | "fixture_error" | "cancelled" | "busy";
type ToolContent = [{ type: "text"; text: string }];
export type LocalV3FixtureToolResult<T = LocalV3FixtureReceipt | { items: readonly LocalV3Session[] }> =
  | { content: ToolContent; structuredContent: T; isError?: never }
  | { content: ToolContent; isError: true; structuredContent?: never };
class FixtureError {
  constructor(readonlyCode: Code) { this.code = readonlyCode; }
  readonly code: Code;
}
const fail = (code: Code): never => { throw new FixtureError(code); };
const content = (value: unknown): ToolContent => [{ type: "text", text: JSON.stringify(value) }];
const success = <T>(value: T): LocalV3FixtureToolResult<T> => ({ content: content(value), structuredContent: value });
const refusal = (error: unknown) => ({ content: content({ error: error instanceof FixtureError ? error.code : "fixture_error" }), isError: true as const });

function decode<K extends LocalV3ToolName>(name: K, bytes: Uint8Array): Input<K> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > LOCAL_V3_ARGUMENT_BYTES) return fail("invalid_arguments");
  try { return parseLocalV3ToolInput(name, JSON.parse(decoder.decode(bytes))); }
  catch { return fail("invalid_arguments"); }
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return fail("invalid_result");
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) return fail("invalid_result");
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !("value" in field)) return fail("invalid_result");
    out[key] = field.value;
  }
  return out;
}

function trustedBinding(mode: unknown, value: LocalV3FixtureBinding): LocalV3FixtureBinding {
  if (mode !== "local_fixture") throw new TypeError("Explicit local fixture opt-in required");
  const { owner_id, workstream_id, session_id, epoch } = record(value, ["owner_id", "workstream_id", "session_id", "epoch"]);
  if (typeof owner_id !== "string" || owner_id.length > limits.idBytes || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(owner_id)) {
    throw new TypeError("Invalid fixture owner binding");
  }
  const session = parseLocalV3Session({ session_id, workstream_id, epoch, role: "general", phase: "idle", hook_health: "unknown", last_heartbeat_at: 0 });
  return Object.freeze({ owner_id, workstream_id: session.workstream_id, session_id: session.session_id, epoch: session.epoch });
}

function sessions(value: unknown, binding: LocalV3FixtureBinding): LocalV3Session[] {
  if (!Array.isArray(value) || value.length > SESSION_LIMIT || Reflect.ownKeys(value).length !== value.length + 1) return fail("invalid_result");
  const out: LocalV3Session[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    if (!item?.enumerable || !("value" in item)) return fail("invalid_result");
    let session: LocalV3Session;
    try { session = parseLocalV3Session(item.value); } catch { return fail("invalid_result"); }
    if (session.workstream_id !== binding.workstream_id || seen.has(session.session_id) ||
        (session.session_id === binding.session_id && session.epoch !== binding.epoch)) return fail("invalid_result");
    seen.add(session.session_id);
    out.push(session);
  }
  return out;
}

/** Explicitly strip storage fields inside trusted adapters before returning a receipt. The dispatcher
 * rejects extra output fields rather than accepting arbitrary backend objects across the boundary. */
export function localV3FixtureReceipt(request: LocalV3Request): LocalV3FixtureReceipt {
  const parsed = parseLocalV3Request(request);
  return Object.fromEntries(receiptFields.filter((key) => Object.hasOwn(parsed, key)).map((key) => [key, parsed[key]])) as LocalV3FixtureReceipt;
}

function receipt(value: LocalV3FixtureReceipt | null, binding: LocalV3FixtureBinding): LocalV3FixtureReceipt {
  if (value === null) return fail("not_available");
  const out = record(value, receiptFields);
  try {
    // Reuse the canonical receipt parser for public IDs, enums and lineage; dummy private fields
    // only satisfy the internal shape and are immediately dropped, never read from adapter output.
    const validated = localV3FixtureReceipt({ ...out, sender_id: "local", idempotency_key: "local", intent_digest: "0".repeat(64),
      created_at: 0, expires_at: 1, updated_at: out.state === "expired" ? 1 : 0 } as LocalV3Request);
    if (validated.workstream_id === binding.workstream_id &&
        (validated.target_session_id !== binding.session_id || validated.target_epoch === binding.epoch)) return validated;
  } catch { /* Never disclose adapter output or parser details. */ }
  return fail("invalid_result");
}

export function createLocalV3FixtureDispatcher(options: { mode: "local_fixture"; binding: LocalV3FixtureBinding; effects: LocalV3FixtureEffects }) {
  const binding = trustedBinding(options.mode, options.binding);
  const { effects } = options;
  let waiters = 0;
  function current(signal?: AbortSignal): void {
    if (signal?.aborted) fail("cancelled");
    if (effects.isCurrent(binding) !== true) fail("not_available");
  }
  function poll(id: string, signal?: AbortSignal): LocalV3FixtureReceipt {
    current(signal);
    const out = receipt(effects.poll(binding, { id }), binding);
    return (id.startsWith("req_") ? out.request_id : out.task_id) === id ? out : fail("invalid_result");
  }
  function terminal(out: LocalV3FixtureReceipt): boolean {
    return LOCAL_V3_REQUEST_STATES.slice(3).some((state) => state === out.state);
  }
  async function wait(id: string, initial: LocalV3FixtureReceipt, seconds: number, signal?: AbortSignal): Promise<LocalV3FixtureReceipt> {
    if (!seconds || terminal(initial)) return initial;
    waiters++;
    try {
      const deadline = performance.now() + 1000 * seconds;
      let out: LocalV3FixtureReceipt;
      do {
        const remaining = deadline - performance.now();
        if (remaining > 0) {
          try { await delay(Math.min(POLL_MS, Math.ceil(remaining)), undefined, { signal }); }
          catch (error) { if (signal?.aborted) return fail("cancelled"); throw error; }
        }
        // No awaited adapter or transaction; re-authorize on every read, including the deadline.
        out = poll(id, signal);
        if (id.startsWith("req_") && receiptFields.some((field) => field !== "state" && out[field] !== initial[field])) {
          return fail("invalid_result");
        }
      } while (!terminal(out) && performance.now() < deadline);
      return out;
    } finally { waiters--; }
  }

  return Object.freeze({
    listTools: localV3ToolsListResult,
    async callTool(name: string, argumentBytes: Uint8Array, signal?: AbortSignal): Promise<LocalV3FixtureToolResult> {
      try {
        if (!LOCAL_V3_TOOL_NAMES.includes(name as LocalV3ToolName)) return fail("unknown_tool");
        if (name === "align_control") {
          decode(name, argumentBytes);
          return fail("control_refused");
        }
        current(signal);
        switch (name) {
          case "align_sessions": {
            const input = decode(name, argumentBytes);
            if (input.workstream_id !== undefined && input.workstream_id !== binding.workstream_id) return fail("not_available");
            return success({ items: sessions(effects.sessions(binding), binding) });
          }
          case "align_send": {
            const { wait_sec = 0, ...input } = decode(name, argumentBytes);
            if (wait_sec && waiters >= MAX_WAITERS) return fail("busy");
            const out = receipt(effects.proposeSend(binding, input), binding);
            if (out.kind !== input.kind || out.target_session_id !== input.target_id) return fail("invalid_result");
            return success(await wait(out.request_id, out, wait_sec, signal));
          }
          case "align_dispatch_plan": {
            const input = decode(name, argumentBytes);
            if (input.workstream_id !== binding.workstream_id) return fail("not_available");
            const out = receipt(effects.proposePlan(binding, input), binding);
            if (out.kind !== "dispatch_plan" || (input.task_id !== undefined && out.task_id !== input.task_id) ||
                out.parent_request_id !== input.parent_request_id) return fail("invalid_result");
            return success(out);
          }
          case "align_handback": {
            const input = decode(name, argumentBytes);
            if (input.epoch !== binding.epoch) return fail("not_available");
            const out = receipt(effects.proposeHandback(binding, input), binding);
            if (out.kind !== "handback" || out.task_id !== input.task_id || out.round !== input.round ||
                out.parent_request_id !== input.parent_request_id || out.handback_status !== input.status ||
                out.verification !== input.verification || out.decision_needed !== input.decision_needed) return fail("invalid_result");
            return success(out);
          }
          case "align_poll": {
            const { id, wait_sec = 0 } = decode(name, argumentBytes);
            if (wait_sec && waiters >= MAX_WAITERS) return fail("busy");
            return success(await wait(id, poll(id, signal), wait_sec, signal));
          }
          case "align_inbox":
            decode(name, argumentBytes);
            return success({ items: [] });
          default: return fail("unknown_tool");
        }
      } catch (error) { return refusal(error); }
    },
  });
}

/** Separate operator capability. Never mount this callable on a model dispatcher. Authorize each
 * exact current intent using independent operator state; apply must recheck that authority, scope,
 * idempotency and target epochs at the effect boundary. No caller fields establish authority. */
export function createLocalV3FixtureOperatorControl(options: {
  mode: "local_fixture";
  binding: LocalV3FixtureBinding;
  authorize(binding: LocalV3FixtureBinding, input: ControlInput): boolean;
  apply(binding: LocalV3FixtureBinding, input: ControlInput): LocalV3FixtureControlReceipt | null | Promise<LocalV3FixtureControlReceipt | null>;
}) {
  const binding = trustedBinding(options.mode, options.binding);
  const { authorize, apply } = options;
  return async (bytes: Uint8Array): Promise<LocalV3FixtureToolResult<LocalV3FixtureControlReceipt>> => {
    try {
      const input = Object.freeze(decode("align_control", bytes));
      if ((input.action === "grant_budget" && input.target_id !== binding.workstream_id) || authorize(binding, input) !== true) {
        return fail("control_refused");
      }
      const value = await apply(binding, input);
      if (value === null) return fail("not_available");
      const { action, target_id, status } = record(value, ["action", "target_id", "status"]);
      if (action !== input.action || target_id !== input.target_id) return fail("invalid_result");
      switch (action) {
        case "stop": if (status === "confirmed" || status === "unconfirmed") return success({ action, target_id, status }); break;
        case "grant_budget": if (status === "applied") return success({ action, target_id, status }); break;
        case "ack_alert": if (status === "acknowledged") return success({ action, target_id, status }); break;
      }
      return fail("invalid_result");
    } catch (error) { return refusal(error); }
  };
}

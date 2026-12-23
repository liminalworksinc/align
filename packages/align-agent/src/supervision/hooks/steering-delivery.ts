import { randomUUID } from "node:crypto";
import { tx, type Db } from "../db/open.ts";
import { acknowledgeHookMessage, formatMessages, peerLabels, pendingForHook, type MessageRow, type Mode } from "../engine/mailbox.ts";
import { recordSteeringDelivery, recordSteeringInterrupt, type HookInput } from "./handler.ts";

const OFFER_TTL_MS = 2000;

type HookModes = Partial<Record<HookInput["event"], readonly Mode[]>>;

const workspaceModes: HookModes = {
  session_start: ["next_turn"],
  prompt: ["next_turn", "mid_turn_advisory"],
  pre_tool: ["mid_turn_interrupt", "mid_turn_advisory"],
  stop: ["stop_gate"],
};
const adapterContextModes: readonly Mode[] = ["next_turn", "mid_turn_advisory", "mid_turn_interrupt"];
const modesByHarness: Partial<Record<HookInput["flavor"], HookModes>> = {
  claude: workspaceModes,
  codex: workspaceModes,
  antigravity: { pre_tool: ["mid_turn_interrupt"], pre_invocation: adapterContextModes, stop: ["stop_gate"] },
  // Cursor shows the model no context from a prompt hook, so what waits for one goes in after the next tool call.
  cursor: { session_start: ["next_turn"], post_tool: ["next_turn", "mid_turn_advisory"], pre_tool: ["mid_turn_interrupt"], stop: ["stop_gate"] },
  "gemini-cli": { session_start: ["next_turn"], prompt: ["next_turn", "mid_turn_advisory"], pre_tool: ["mid_turn_interrupt"], stop: ["stop_gate"] },
  opencode: { pre_tool: ["mid_turn_interrupt"], system_transform: adapterContextModes, idle: ["stop_gate"] },
  manifest: { ...workspaceModes, pre_invocation: adapterContextModes },
};

interface Reservation {
  input: Pick<HookInput, "session_id" | "harness" | "native_event" | "cwd">;
  interrupt?: HookInput;
  message: MessageRow;
  expiresAt: number;
}

/** Reserve a message briefly so concurrent hooks cannot emit the same instruction. */
export class SteeringDelivery {
  private reservations = new Map<string, Reservation>();
  private waking = new Map<string, string | null>();

  beginWake(message: MessageRow, now: number): boolean {
    if (this.waking.has(message.message_id)) return false;
    if (message.to_session_id && [...this.waking.values()].includes(message.to_session_id)) return false;
    if ([...this.reservations.values()].some((r) => r.expiresAt > now && r.message.message_id === message.message_id)) return false;
    this.waking.set(message.message_id, message.to_session_id);
    return true;
  }

  endWake(messageId: string): void {
    this.waking.delete(messageId);
  }

  /**
   * Offer the session's next pending message for this hook. `peerOnly` offers only messages from other agent sessions
   * (origin 'agent_peer'): align-d asks for that when mission mode alone turned offers on, so the supervisor's own
   * channel (origin NULL rows, for example from `align supervise steer`) still reaches a session only under --steering.
   */
  offer(db: Db, input: HookInput, now: number, opts: { peerOnly?: boolean } = {}) {
    if (!input.session_id || input.agent_id || input.continuation_active) return;
    const modes = modesByHarness[input.flavor]?.[input.event];
    if (!modes) return;
    const reserved = new Set<string>();
    for (const [key, value] of this.reservations) {
      if (value.expiresAt <= now) this.reservations.delete(key);
      else reserved.add(value.message.message_id);
    }
    const pending = pendingForHook(db, input.session_id, modes, now)
      .filter((row) => !reserved.has(row.message_id) && !this.waking.has(row.message_id) && (!opts.peerOnly || row.origin === "agent_peer"));
    const message = pending.find((row) => row.mode === "mid_turn_interrupt") ?? pending[0];
    if (!message) return;
    const token = randomUUID();
    const { session_id, harness, native_event, cwd } = input;
    this.reservations.set(token, {
      input: { session_id, harness, native_event, cwd },
      interrupt: input.event === "pre_tool" && message.mode === "mid_turn_interrupt" ? input : undefined,
      message, expiresAt: now + OFFER_TTL_MS,
    });
    setTimeout(() => this.reservations.delete(token), OFFER_TTL_MS).unref();
    return { token, mode: message.mode, text: formatMessages([message], peerLabels(db)) };
  }

  acknowledge(db: Db, token: string, now: number): boolean {
    const entry = this.reservations.get(token);
    if (!entry) return false;
    this.reservations.delete(token);
    if (entry.expiresAt <= now) return false;
    const { input, message } = entry;
    return tx(db, () => {
      if (!acknowledgeHookMessage(db, message, input.session_id, `${input.harness}:${input.native_event}`, now)) return false;
      recordSteeringDelivery(db, input, message, now);
      if (entry.interrupt) recordSteeringInterrupt(db, entry.interrupt, now);
      return true;
    });
  }
}

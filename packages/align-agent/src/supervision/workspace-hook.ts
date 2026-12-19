import http from "node:http";
import { isPrivateSocket } from "./endpoint.ts";
import { LOCKED_OBSERVATION_TIMEOUT_MS, lockMirrorPresent } from "./lock-refusal.ts";

export { LOCKED_OBSERVATION_TIMEOUT_MS } from "./lock-refusal.ts";

const MAX_BODY = 4 * 1024 * 1024;
export const OBSERVATION_TIMEOUT_MS = 75;
const MAX_REPLY = 64 * 1024;

export interface SteeringOffer {
  token: string;
  mode: "next_turn" | "mid_turn_advisory" | "mid_turn_interrupt" | "stop_gate";
  text: string;
}

interface HookReply {
  /** The service checked this call against the guardrails. Without it, nothing is known about them. */
  checked?: boolean;
  denial?: string;
  offer?: SteeringOffer;
  /**
   * align-d checked the call itself (response header x-align-evaluated: 1, B4.2): the client does not run its offline
   * lock check (mission-lock.ts). Absent when align-d failed open or was not reached.
   */
  evaluated?: boolean;
  /** align-d took the request but did not answer in time: the offline check's refusal says so (mission-lock.ts LATE_TEXT). */
  late?: boolean;
}
/** Why the hook client itself stopped the tool call: the workspace agent, a local pause, or the v3 gate. */
export type HookDenial = "workspace" | "pause" | "gate" | null;

/**
 * How long observeHook waits for align-d: LOCKED_OBSERVATION_TIMEOUT_MS for a checked PreToolUse while the lock mirror
 * is in `lockHome` (the supervision home; one lstat, the mirror exists only while a lock is live), else
 * OBSERVATION_TIMEOUT_MS. The home is given, never derived from the socket path: align-d's endpoint is not always a
 * file in the home (the Windows named pipe, D29).
 */
export function observationTimeout(evaluateGuardrails: boolean, lockHome: string | null): number {
  return evaluateGuardrails && lockHome !== null && lockMirrorPresent(lockHome) ? LOCKED_OBSERVATION_TIMEOUT_MS : OBSERVATION_TIMEOUT_MS;
}

/**
 * Forward an observation and optionally read a local guardrail denial or steering offer. `lockHome`: the supervision
 * home whose lock mirror makes a checked PreToolUse wait longer (observationTimeout); null keeps the short wait.
 */
export function observeHook(
  socketPath: string,
  harness: string,
  event: string,
  body: string,
  denied: HookDenial = null,
  postToolInstalled = true,
  evaluateGuardrails = false,
  steering = false,
  lockHome: string | null = null,
  waitMs?: number,
): Promise<HookReply | null> | undefined {
  if (!isPrivateSocket(socketPath)) return;
  const length = Buffer.byteLength(body);
  if (length > MAX_BODY) return;
  // A hook set without completion events must leave tool call accounting to the tailer.
  const query = postToolInstalled ? "" : "?legacy=1";
  const signal = AbortSignal.timeout(Math.max(waitMs ?? 0, observationTimeout(evaluateGuardrails, lockHome)));
  return new Promise<HookReply | null>((resolve) => {
    const done = () => resolve(signal.aborted && evaluateGuardrails ? { late: true } : null);
    const request = http.request(
      {
        socketPath,
        method: "POST",
        path: "/hook/" + encodeURIComponent(harness) + "/" + encodeURIComponent(event) + query,
        signal,
        headers: {
          "content-type": "application/json",
          "content-length": length,
          ...(denied === "workspace" ? { "x-align-workspace-denied": "1" } : {}),
          ...(denied === "pause" ? { "x-align-local-paused": "1" } : {}),
          ...(denied === "gate" ? { "x-align-v3-gate": "1" } : {}),
          ...(evaluateGuardrails ? { "x-align-guardrails": "1" } : {}),
          ...(steering ? { "x-align-steering": "1" } : {}),
        },
      },
      (response) => {
        response.on("error", done);
        response.on("aborted", done);
        if ((evaluateGuardrails || steering) && response.statusCode === 200) {
          const evaluated = response.headers["x-align-evaluated"] === "1";
          const settle = () => resolve(evaluated ? { evaluated: true } : null);
          let raw = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            raw += chunk;
            if (raw.length > MAX_REPLY) {
              done();
              response.destroy();
            }
          });
          response.on("end", () => {
            try {
              const result = JSON.parse(raw);
              const output = result.stdout && JSON.parse(result.stdout);
              const checked = evaluateGuardrails && result.guardrails_checked === true;
              if (evaluateGuardrails && (harness === "claude" || harness === "codex")) {
                const decision = output?.hookSpecificOutput;
                if (result.exit_code === 2 && decision?.hookEventName === "PreToolUse" && decision.permissionDecision === "deny"
                  && typeof decision.permissionDecisionReason === "string" && decision.permissionDecisionReason) {
                  return resolve({ ...(checked ? { checked } : {}), denial: decision.permissionDecisionReason, ...(evaluated ? { evaluated } : {}) });
                }
              } else if (evaluateGuardrails && result.exit_code === 0 && output?.decision === "deny" && typeof output.reason === "string" && output.reason) {
                return resolve({ ...(checked ? { checked } : {}), denial: output.reason, ...(evaluated ? { evaluated } : {}) });
              } else if (evaluateGuardrails && result.exit_code === 0 && output?.permission === "deny") {
                // Cursor's shape: { permission: "deny", user_message, agent_message }.
                const reason = typeof output.agent_message === "string" && output.agent_message ? output.agent_message
                  : typeof output.user_message === "string" && output.user_message ? output.user_message : null;
                if (reason) return resolve({ ...(checked ? { checked } : {}), denial: reason, ...(evaluated ? { evaluated } : {}) });
              }
              const offer = result.offer;
              if (steering && offer && /^[a-f0-9-]{36}$/.test(offer.token)
                && ["next_turn", "mid_turn_advisory", "mid_turn_interrupt", "stop_gate"].includes(offer.mode)
                && typeof offer.text === "string" && offer.text.length > 0 && offer.text.length <= 9500) {
                return resolve({ ...(checked ? { checked } : {}), offer, ...(evaluated ? { evaluated } : {}) });
              }
              if (checked) return resolve({ checked, ...(evaluated ? { evaluated } : {}) });
            } catch {
              /* A malformed reply has no authority over the workspace decision. */
              return done();
            }
            settle();
          });
        } else {
          response.on("end", done);
          response.resume();
        }
      },
    );
    request.on("error", done);
    request.end(body);
  });
}

export async function acknowledgeSteering(socketPath: string, token: string): Promise<void> {
  if (!isPrivateSocket(socketPath)) return;
  await new Promise<void>((resolve) => {
    const request = http.request({
      socketPath, method: "POST", path: "/steering/ack/" + token, signal: AbortSignal.timeout(OBSERVATION_TIMEOUT_MS),
    }, (response) => {
      response.on("end", resolve);
      response.on("error", resolve);
      response.on("aborted", resolve);
      response.resume();
    });
    request.on("error", resolve);
    request.end();
  });
}

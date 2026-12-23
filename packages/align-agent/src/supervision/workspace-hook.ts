import { randomUUID } from "node:crypto";
import http from "node:http";
import { isPrivateSocket, requestOptions } from "./endpoint.ts";
import { ipcProofLimit } from "./platform/ipc.ts";
import { LOCKED_OBSERVATION_TIMEOUT_MS, lockMirrorPresent, proofGateArmed } from "./lock-refusal.ts";

import { sendEnvHeader } from "./engine/send-env.ts";
export { LOCKED_OBSERVATION_TIMEOUT_MS } from "./lock-refusal.ts";

const MAX_BODY = 4 * 1024 * 1024;
export const OBSERVATION_TIMEOUT_MS = 75;
const MAX_REPLY = 64 * 1024;
/**
 * How long a Stop that reads the Proof Gate's answer (readsMission, B4.6 PR 4 row) waits for align-d while the gate
 * may hold a stop here (the PROOF_GATE_FLAG file is in the supervision home: some mission has a check command). The
 * gate reads only the ledger (a few ms), but a stop that gives up early lets a session stop without its check, so it
 * gets the locked wait rather than the 75 ms one. align-d answers at once when there is nothing to hold, so this is
 * the most a stalled align-d costs a turn's end. With no flag the stop keeps the 75 ms wait and still asks.
 */
export const MISSION_STOP_TIMEOUT_MS = 1_000;
/** The longest Proof Gate text a client accepts (reply.mission.stop_continue, 1..9,500 characters). */
export const MISSION_STOP_MAX_CHARS = 9_500;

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
  /**
   * The Proof Gate held this stop (B4.5): the text the session gets to keep working, in place of a stop_gate offer.
   * Read only when the client asked for it (readsMission, request header x-align-mission: 1). A reply that carries it
   * carries no offer: the gate's answer wins the one stop slot.
   */
  mission?: { stop_continue: string };
}
/** Why the hook client itself stopped the tool call: the workspace agent, a local pause, or the v3 gate. */
export type HookDenial = "workspace" | "pause" | "gate" | null;

/**
 * How long observeHook waits for align-d: MISSION_STOP_TIMEOUT_MS for a stop that reads the Proof Gate's answer
 * (readsMission) while the gate may hold one (proofGateArmed(lockHome); with no home given it may); LOCKED_OBSERVATION_TIMEOUT_MS for a checked PreToolUse while the lock mirror
 * is in `lockHome` (the supervision home; one lstat, the mirror exists only while a lock is live), else
 * OBSERVATION_TIMEOUT_MS. So a stop on a machine where no mission has a check command waits no longer than before the
 * gate. The home is given, never derived from the socket path: align-d's endpoint is not always a file in the home
 * (the Windows named pipe, D29).
 */
export function observationTimeout(evaluateGuardrails: boolean, lockHome: string | null, readsMission = false): number {
  if (readsMission && (lockHome === null || proofGateArmed(lockHome))) return MISSION_STOP_TIMEOUT_MS;
  return evaluateGuardrails && lockHome !== null && lockMirrorPresent(lockHome) ? LOCKED_OBSERVATION_TIMEOUT_MS : OBSERVATION_TIMEOUT_MS;
}

/** reply.mission.stop_continue when it is a string of 1..MISSION_STOP_MAX_CHARS characters, else null. */
function missionStopText(result: unknown): string | null {
  const mission = result && typeof result === "object" ? (result as { mission?: unknown }).mission : undefined;
  const text = mission && typeof mission === "object" ? (mission as { stop_continue?: unknown }).stop_continue : undefined;
  return typeof text === "string" && text.length > 0 && text.length <= MISSION_STOP_MAX_CHARS ? text : null;
}

/**
 * Forward an observation and optionally read a local guardrail denial or steering offer. `lockHome`: the supervision
 * home whose lock mirror makes a checked PreToolUse wait longer (observationTimeout); null keeps the short wait.
 * `readsMission` (a Stop or idle event, B4.6 PR 4 row): ask for the Proof Gate's answer (x-align-mission: 1), wait
 * MISSION_STOP_TIMEOUT_MS for it, and return it as reply.mission. The gate's answer wins over a steering offer.
 * `onTaken` runs with true once align-d has recorded the event, and with false when it was not sent (align-d is off, or
 * the event is too large). Without it align-d may still record the event late. The caller notes the loss (missed-calls.ts).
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
  readsMission = false,
  waitMs?: number,
  onTaken?: (taken: boolean) => void,
): Promise<HookReply | null> | undefined {
  const length = Buffer.byteLength(body);
  if (!isPrivateSocket(socketPath) || length > MAX_BODY) return void onTaken?.(false);
  // A hook set without completion events must leave tool call accounting to the tailer.
  const query = postToolInstalled ? "" : "?legacy=1";
  const timeout = Math.max(waitMs ?? 0, observationTimeout(evaluateGuardrails, lockHome, readsMission));
  const signal = AbortSignal.timeout(timeout);
  return new Promise<HookReply | null>((resolve) => {
    const done = () => resolve(signal.aborted && evaluateGuardrails ? { late: true } : null);
    const request = http.request(
      {
        // { socketPath } on macOS and Linux (unchanged bytes); on Windows the pipe agent, which sends nothing until
        // align-d passes the D40 proof within ipcProofLimit(timeout) (50 ms of the 75 ms budget).
        ...requestOptions(socketPath, { proofTimeoutMs: ipcProofLimit(timeout) }),
        method: "POST",
        path: "/hook/" + encodeURIComponent(harness) + "/" + encodeURIComponent(event) + query,
        signal,
        headers: {
          "content-type": "application/json",
          "content-length": length,
          ...(denied === "workspace" ? { "x-align-workspace-denied": "1" } : {}),
          ...(denied === "pause" ? { "x-align-local-paused": "1" } : {}),
          ...(denied === "gate" ? { "x-align-v3-gate": "1" } : {}),
          ...(evaluateGuardrails ? { "x-align-guardrails": "1", ...sendEnvHeader(process.env) } : {}),
          ...(steering ? { "x-align-steering": "1" } : {}),
          ...(readsMission ? { "x-align-mission": "1" } : {}),
        },
      },
      (response) => {
        if (response.statusCode === 200) onTaken?.(true);
        response.on("error", done);
        response.on("aborted", done);
        if ((evaluateGuardrails || steering || readsMission) && response.statusCode === 200) {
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
              // The Proof Gate held the stop: its text wins the stop slot over any offer in the same reply.
              const stopContinue = readsMission ? missionStopText(result) : null;
              if (stopContinue !== null) return resolve({ mission: { stop_continue: stopContinue }, ...(evaluated ? { evaluated } : {}) });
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
    request.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") onTaken?.(false);
      done();
    });
    request.end(body);
  });
}

/** Resolve false only for transport failure or a server error. A 4xx is definitive. */
function sendAcknowledgment(socketPath: string, token: string, key: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.request({
      ...requestOptions(socketPath, { proofTimeoutMs: ipcProofLimit(OBSERVATION_TIMEOUT_MS) }),
      method: "POST",
      path: "/steering/ack/" + token,
      headers: { "x-align-retry-key": key },
      signal,
    }, (response) => {
      const status = response.statusCode ?? 500;
      // A refusal is definitive as soon as its headers arrive, even if the body breaks.
      if (status >= 400 && status < 500) resolve(true);
      response.on("end", () => resolve(response.complete && status < 500));
      response.on("error", () => resolve(false));
      response.on("aborted", () => resolve(false));
      response.resume();
    });
    request.on("error", () => resolve(false));
    request.end();
  });
}

export async function acknowledgeSteering(socketPath: string, token: string): Promise<void> {
  if (!isPrivateSocket(socketPath)) return;
  const key = randomUUID();
  // One retry on an ambiguous reply, sharing the original hook time budget.
  const signal = AbortSignal.timeout(OBSERVATION_TIMEOUT_MS);
  if (await sendAcknowledgment(socketPath, token, key, signal)) return;
  if (!signal.aborted && isPrivateSocket(socketPath)) await sendAcknowledgment(socketPath, token, key, signal);
}

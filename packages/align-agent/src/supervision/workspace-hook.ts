import http from "node:http";
import { isPrivateSocket } from "./endpoint.ts";

const MAX_BODY = 4 * 1024 * 1024;
const OBSERVATION_TIMEOUT_MS = 75;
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
}
/** Why the hook client itself stopped the tool call: the workspace agent, a local pause, or the v3 gate. */
export type HookDenial = "workspace" | "pause" | "gate" | null;

/**
 * Forward an observation and optionally read a local guardrail denial or steering offer. Null or undefined when the
 * service gave no usable answer within `waitMs`.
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
  waitMs = OBSERVATION_TIMEOUT_MS,
): Promise<HookReply | null> | undefined {
  if (!isPrivateSocket(socketPath)) return;
  const length = Buffer.byteLength(body);
  if (length > MAX_BODY) return;
  // A hook set without completion events must leave tool call accounting to the tailer.
  const query = postToolInstalled ? "" : "?legacy=1";
  return new Promise<HookReply | null>((resolve) => {
    const done = () => resolve(null);
    const request = http.request(
      {
        socketPath,
        method: "POST",
        path: "/hook/" + encodeURIComponent(harness) + "/" + encodeURIComponent(event) + query,
        signal: AbortSignal.timeout(waitMs),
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
                  return resolve({ checked, denial: decision.permissionDecisionReason });
                }
              } else if (evaluateGuardrails && harness === "cursor") {
                if (result.exit_code === 0 && output?.permission === "deny" && typeof output.agent_message === "string" && output.agent_message) {
                  return resolve({ checked, denial: output.agent_message });
                }
              } else if (evaluateGuardrails && result.exit_code === 0 && output?.decision === "deny" && typeof output.reason === "string" && output.reason) {
                return resolve({ checked, denial: output.reason });
              }
              const offer = result.offer;
              if (steering && offer && /^[a-f0-9-]{36}$/.test(offer.token)
                && ["next_turn", "mid_turn_advisory", "mid_turn_interrupt", "stop_gate"].includes(offer.mode)
                && typeof offer.text === "string" && offer.text.length > 0 && offer.text.length <= 9500) {
                return resolve({ checked, offer });
              }
              if (checked) return resolve({ checked });
            } catch {
              /* A malformed reply has no authority over the workspace decision. */
            }
            done();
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

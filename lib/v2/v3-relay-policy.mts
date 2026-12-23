/** The minimum schema that has the live relay's full tables and columns (migration 39). */
export const LIVE_RELAY_SCHEMA = 39;

/**
 * The live relay (teammate requests) between two people's computers. It uses real sign-in and requires the database to be
 * at LIVE_RELAY_SCHEMA (lib/v2/v3-live-relay.ts).
 * - Explicit override wins in every mode: ALIGN_V3_RELAY=1 turns it on, ALIGN_V3_RELAY=0 turns it off.
 * - Any other non-empty value (for example "true") returns false so typos fail closed.
 * - Unset or empty: on in local mode (HOSTED !== "1"), off in hosted mode (HOSTED === "1").
 */
export function isV3LiveRelayOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ALIGN_V3_RELAY;
  if (raw === "1") return true;
  if (raw === "0") return false;
  if (raw !== undefined && raw !== "") return false;
  return env.HOSTED !== "1";
}

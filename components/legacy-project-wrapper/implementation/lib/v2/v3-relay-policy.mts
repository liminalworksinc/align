/** The first schema that has the live relay's tables (migration 38). */
export const LIVE_RELAY_SCHEMA = 38;
/** The live relay between two people's computers. It uses real sign-in and requires the database to be at
 *  LIVE_RELAY_SCHEMA (lib/v2/v3-live-relay.ts). */
export const isV3LiveRelayOn = (env: NodeJS.ProcessEnv = process.env) => env.ALIGN_V3_RELAY === "1";

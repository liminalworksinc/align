import { testIdpEnabled } from "./core.mts";

// A local rehearsal is not permission to enable this transport on a hosted instance.
export const isV3RelayEnabled = () => process.env.ALIGN_V3_RELAY === "1" && testIdpEnabled();

/** The first schema that has the live relay's tables (migration 38). */
export const LIVE_RELAY_SCHEMA = 38;
/** The live relay between two people's computers. It uses real sign-in, so it does not depend on the test identity
 *  provider or the rehearsal's fixture list. The database must also be at LIVE_RELAY_SCHEMA (lib/v2/v3-live-relay.ts). */
export const isV3LiveRelayOn = (env: NodeJS.ProcessEnv = process.env) => env.ALIGN_V3_RELAY === "1";

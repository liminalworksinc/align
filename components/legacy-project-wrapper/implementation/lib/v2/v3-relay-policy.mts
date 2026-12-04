import { testIdpEnabled } from "./core.mts";

// A local rehearsal is not permission to enable this transport on a hosted instance.
export const isV3RelayEnabled = () => process.env.ALIGN_V3_RELAY === "1" && testIdpEnabled();

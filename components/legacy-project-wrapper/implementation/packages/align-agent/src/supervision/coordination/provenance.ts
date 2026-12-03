import type { HarnessAcknowledgement, ModelProvenance } from "./types.ts";

const ID = /^[A-Za-z0-9._:/@+-]{1,160}$/;

/** Only a trusted driver's observed harness protocol fields qualify; never infer from UI or requested configuration. */
export function modelProvenance(observed?: ModelProvenance): ModelProvenance {
  if (observed?.kind !== "attested" || observed.source !== "harness_protocol" ||
      typeof observed.modelId !== "string" || !ID.test(observed.modelId)) return { kind: "unknown" };
  const { modelId, providerId } = observed;
  return typeof providerId === "string" && ID.test(providerId)
    ? { kind: "attested", source: "harness_protocol", modelId, providerId }
    : { kind: "attested", source: "harness_protocol", modelId };
}

export function acknowledgement(observed: HarnessAcknowledgement): HarnessAcknowledgement {
  const { harnessSessionId, model } = observed;
  return typeof harnessSessionId === "string" && ID.test(harnessSessionId)
    ? { harnessSessionId, model: modelProvenance(model) }
    : { model: modelProvenance(model) };
}

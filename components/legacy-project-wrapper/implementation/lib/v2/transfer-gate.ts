import { V2Error } from "./errors";
import { released, type TransferCapability } from "./transfer-release";

// The refusals of the release switch (lib/v2/transfer-release.ts, LIM-2529).
//
// Never gated: deleting findings, turning any sharing off, stopping a share, revoking a device or an excerpt, and
// everything that is metadata. Stopping must work on a server that has released nothing.

const WHAT: Record<TransferCapability, string> = {
  activity_names: "file names and labels",
  finding: "derived findings",
  finding_delete: "deleting derived findings",
  model_check: "model limit checks",
  suggestion: "model goal suggestions",
  excerpt: "excerpts",
};

export const notReleased = (capability: TransferCapability) =>
  new V2Error(403, "capability_not_released", `This Align server has not switched on sharing ${WHAT[capability]}. Metadata is still shared.`);

/** For a request that would store content or open a send: 403 capability_not_released unless switched on. */
export function needReleased(capability: TransferCapability) {
  if (!released(capability)) throw notReleased(capability);
}

/** For a permission read. True when the capability is off, so the caller answers "not enabled" as it does for an
 *  owner's block. `opening` marks the read that would open a send (phase=dispatch): that one is refused outright. */
export function unreleased(capability: TransferCapability, opening: boolean): boolean {
  if (released(capability)) return false;
  if (opening) throw notReleased(capability);
  return true;
}

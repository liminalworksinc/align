import { createHmac } from "node:crypto";
import { secret } from "../secret";
import { serializeGoal, visibleGoals } from "./goals";
import { nowIso } from "./ids";
import { V2Error, notFound } from "./errors";
import type { PolicyPrincipal } from "./policy";
import { REGISTRY_CONTRACT, viewDigest, type ExternalGoalRef } from "./goal-registry-codec";

/** Off unless ALIGN_GOAL_REGISTRY=1. */
export const registryEnabled = () => process.env.ALIGN_GOAL_REGISTRY === "1";
export const MAX_REGISTRY_GOALS = 1000;
export const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;

/** This server's registry identity: a UUID (version 8, RFC 9562) derived from ALIGN_SECRET under its own label, so it
 *  needs no table and stays the same across restarts. It changes only when the secret is rotated. Never inferred from
 *  the host or the owner; the secret itself can't be recovered from it. */
export function registryInstanceId(): string {
  const h = createHmac("sha256", secret()).update("liminal.align_goal_registry_instance.v1").digest();
  h[6] = (h[6] & 0x0f) | 0x80;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export function goalRegistry(pp: PolicyPrincipal, observedAt = nowIso()) {
  if (!registryEnabled()) throw notFound();
  const instance = registryInstanceId();
  const rows = visibleGoals(pp);
  if (rows.length > MAX_REGISTRY_GOALS) throw new V2Error(413, "registry_too_large", "Registry exceeds snapshot limit");
  const goals = rows.map((row) => {
    const goal = serializeGoal(pp, row);
    goal.depends_on.sort();
    goal.contributes_to.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const external_ref: ExternalGoalRef = {
      registry_instance_id: instance, workspace_id: pp.wsId, goal_id: goal.id,
      goal_version: goal.version, owner_id: goal.owner.id,
      view_digest: viewDigest(instance, pp.wsId, goal), observed_at: observedAt,
    };
    return { ...goal, external_ref };
  });
  const snapshot = { contract: REGISTRY_CONTRACT, registry_instance_id: instance, workspace_id: pp.wsId, observed_at: observedAt, goals };
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_REGISTRY_BYTES) throw new V2Error(413, "registry_too_large", "Registry exceeds snapshot limit");
  return snapshot;
}

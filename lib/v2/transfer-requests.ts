import { currentDeviceWorkspace, findingGoal, resultsStart, tierBlocked } from "./data-sharing";
import { tx } from "./db";
import type { DevicePrincipal } from "./devices";
import { badRequest, forbidden, notFound } from "./errors";
import { excerptPolicy } from "./excerpts";
import type { PolicyPrincipal } from "./policy";
import { ownSession } from "./sessions";
import { authorDecisionRequired, needReleased } from "./transfer-gate";
import { DIGEST, GRANT_MS, issueGrant } from "./transfer-grants";
import { TRANSFER_CAPABILITIES } from "./transfer-release";
import { SESSION_KEY_RE, type Body } from "./validate";
import { need } from "./workspaces";

const FIELDS = ["capability", "session_key", "epoch_id", "recipient", "digest"];
const EPOCH = /^ep_[A-Za-z0-9_-]{22,64}$/;

/** POST /api/v2/workspaces/:ws/grants: permission for one transfer to Align of exactly the content `digest` names. A
 *  device asks; only what its person already turned on in the browser is granted. */
export async function requestGrant(pp: PolicyPrincipal, dev: DevicePrincipal, b: Body) {
  const capability = TRANSFER_CAPABILITIES.find((name) => name === b.capability);
  if (!capability || Object.keys(b).some((key) => !FIELDS.includes(key))) throw badRequest("Name one kind of sharing to ask permission for.");
  if (capability === "finding_delete") throw badRequest("Deleting findings needs no permission.");
  needReleased(capability);
  if (capability === "model_check" || capability === "suggestion") {
    throw authorDecisionRequired();
  }
  const { session_key, digest, epoch_id = null, recipient = "align" } = b;
  if (typeof session_key !== "string" || !SESSION_KEY_RE.test(session_key)) throw badRequest("session_key is invalid");
  if (typeof digest !== "string" || !DIGEST.test(digest)) throw badRequest("digest must be the SHA-256 of the canonical body, in lowercase hex");
  if (recipient !== "align") throw badRequest("Align is the only recipient of this kind of sharing.");
  if (capability === "excerpt" ? epoch_id !== null : typeof epoch_id !== "string" || !EPOCH.test(epoch_id)) throw badRequest("epoch_id is invalid");
  return tx(() => {
    const current = currentDeviceWorkspace(pp, dev);
    const session = ownSession(current, dev, session_key);
    need(current, "session.share");
    if (epoch_id !== null && !findingGoal(current, session_key, epoch_id as string)) throw notFound();
    const on = capability === "activity_names" ? session.state === "shared" && session.work_signals === 1 && !tierBlocked(pp.wsId, 1)
      : capability === "finding" ? resultsStart(current, dev, session) !== null
      : excerptPolicy(current, dev, session_key).enabled;
    if (!on) throw forbidden("consent_required", "This kind of sharing is off. Its person can turn it on in the browser, if the workspace allows it.");
    const grant = issueGrant(pp.wsId, dev, { capability, session: session_key, epoch: epoch_id as string | null, digest, recipient });
    return { grant_id: grant.id, expires_in_ms: GRANT_MS };
  });
}

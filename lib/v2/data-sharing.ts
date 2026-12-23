import { randomUUID } from "node:crypto";
import { config } from "../config";
import { all, audit, get, run, tx } from "./db";
import type { DevicePrincipal } from "./devices";
import { V2Error, badRequest, conflict, forbidden, notFound } from "./errors";
import { nowIso } from "./ids";
import { expireOptionalSessionData, scheduleOptionalSessionExpiry } from "./retention";
import { goalObj, goalRow } from "./goals";
import type { Principal } from "./http";
import { authorize, canReadGoal, type PolicyPrincipal } from "./policy";
import { ownSession, sessionRow, wasSessionDeleted } from "./sessions";
import { needReleased, unreleased } from "./transfer-gate";
import { consumeGrant, openDirectSends, redeemGrant, rememberResult } from "./transfer-grants";
import { released, type TransferCapability } from "./transfer-release";
import type { Body } from "./validate";
import { memberPrincipal, need } from "./workspaces";

type ModelCapability = "suggestion" | "model_check";
const TIERS = [1, 2, 3, 4] as const;
const EVIDENCE = ["wording", "example", "tool", "file", "git", "model"] as const;
const FINDING_FIELDS = ["id", "epoch_id", "goal_version", "limit_id", "evidence", "digest", "turn_started_at"] as const;
type Tier = typeof TIERS[number];
type Finding = {
  id: string;
  epoch_id: string;
  goal_version: number;
  limit_id: string;
  evidence: typeof EVIDENCE[number];
  digest: string;
  turn_started_at: string;
};

const since = () => new Date(Date.now() - 30 * 86_400_000).toISOString();
const columns = "id, epoch_id, goal_version, limit_id, evidence, digest, turn_started_at";
const deviceConsent = (dev: DevicePrincipal) =>
  get<{ enabled_at: string }>("SELECT enabled_at FROM v2_device_result_consent WHERE device_id = ?", dev.deviceId)?.enabled_at ?? null;
const findingGone = () => new V2Error(410, "finding_gone", "This finding was deleted or expired.");
const workspaceObject = { kind: "workspace" } as const;

export function tierBlocked(ws: string, tier: Tier) {
  return !!get("SELECT 1 FROM v2_data_restrictions WHERE ws_id = ? AND tier = ?", ws, tier);
}

function storedDecisionService(ws: string) {
  return get<{ url: string; revision: string }>("SELECT url, revision FROM v2_workspace_decision_services WHERE ws_id = ?", ws) ?? null;
}

function decisionService(ws: string) {
  const stored = storedDecisionService(ws);
  return stored && allowedDecisionUrl(stored.url) === stored.url ? stored : null;
}

export function dataRestrictions(pp: PolicyPrincipal) {
  const blocked = all<{ tier: Tier }>("SELECT tier FROM v2_data_restrictions WHERE ws_id = ? ORDER BY tier", pp.wsId).map((r) => r.tier);
  return { blocked, model_check_blocked: modelBlocked(pp.wsId, "model_check"), decision_service: decisionService(pp.wsId) };
}

function allowedDecisionUrl(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === "string" && value.length <= 2048) {
    try {
      const url = new URL(value);
      const loopback = !config().hosted && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
      if ((url.protocol === "https:" || loopback) && !url.username && !url.password && !url.href.includes("?") && !url.href.includes("#")) {
        return url.href;
      }
    } catch {
      // Use the field label for all invalid addresses.
    }
  }
  return null;
}

function modelBlocked(ws: string, capability: ModelCapability) {
  return capability === "suggestion" ? tierBlocked(ws, 3) : !!get("SELECT 1 FROM v2_model_check_blocks WHERE ws_id = ?", ws);
}

export async function setDataRestriction(pp: PolicyPrincipal, b: Body) {
  const { wsId: ws } = pp;
  return tx(() => {
    need(memberPrincipal(ws, pp.userId), "workspace.manage");
    const open = openDirectSends(ws);
    if (Object.hasOwn(b, "decision_service_url") && Object.keys(b).length === 1) {
      const url = allowedDecisionUrl(b.decision_service_url);
      if (url === null && b.decision_service_url !== null) {
        throw badRequest("Decision service address must be an HTTPS URL without credentials, a query or a fragment.");
      }
      if ((storedDecisionService(ws)?.url ?? null) !== url) {
        if (url === null) run("DELETE FROM v2_workspace_decision_services WHERE ws_id = ?", ws);
        else run(`INSERT INTO v2_workspace_decision_services (ws_id, url, revision) VALUES (?, ?, ?)
          ON CONFLICT(ws_id) DO UPDATE SET url = excluded.url, revision = excluded.revision`, ws, url, randomUUID());
        audit(ws, pp.userId, "data_sharing.decision_service_changed", null, nowIso());
      }
    } else if (typeof b.model_check_blocked === "boolean" && Object.keys(b).length === 1) {
      if (modelBlocked(ws, "model_check") !== b.model_check_blocked) {
        if (b.model_check_blocked) run("INSERT INTO v2_model_check_blocks (ws_id) VALUES (?)", ws);
        else run("DELETE FROM v2_model_check_blocks WHERE ws_id = ?", ws);
        audit(ws, pp.userId, b.model_check_blocked ? "data_sharing.model_check_blocked" : "data_sharing.model_check_unblocked", null, nowIso());
      }
    } else {
      const tier = b.tier as Tier;
      if (!TIERS.includes(tier) || typeof b.blocked !== "boolean" || Object.keys(b).length !== 2) {
        throw badRequest("Choose a sharing restriction and whether to block it.");
      }
      if (tierBlocked(ws, tier) !== b.blocked) {
        if (b.blocked) run("INSERT INTO v2_data_restrictions (ws_id, tier) VALUES (?, ?)", ws, tier);
        else run("DELETE FROM v2_data_restrictions WHERE ws_id = ? AND tier = ?", ws, tier);
        audit(ws, pp.userId, b.blocked ? `data_sharing.tier_${tier}_blocked` : `data_sharing.tier_${tier}_unblocked`, null, nowIso());
      }
    }
    // Requests a device may already have sent to a model. Their answers will be discarded.
    const left = new Set(openDirectSends(ws).map((g) => g.id));
    const voided = open.filter((g) => !left.has(g.id));
    const until = Math.max(0, ...voided.map((g) => g.expires_ms));
    return { ...dataRestrictions(pp), voided_sends: voided.length, voided_until: until ? new Date(until).toISOString() : null };
  });
}

const needsPerson = () => forbidden("consent_requires_person", "Only a person can turn this on, in the browser, while signed in to Align.");
type SharingChoice = "results" | "excerpts";
const CHOICES: Record<SharingChoice, TransferCapability> = { results: "finding", excerpts: "excerpt" };

const excerptConsent = (deviceId: string) =>
  get<{ enabled: number; revision: number }>("SELECT enabled, revision FROM v2_device_excerpt_consent WHERE device_id = ?", deviceId);

/** What this device's person has turned on for it, and what this server lets them turn on. */
export function deviceSharingChoices(deviceId: string) {
  const since = get<{ enabled_at: string }>("SELECT enabled_at FROM v2_device_result_consent WHERE device_id = ?", deviceId)?.enabled_at ?? null;
  const excerpts = excerptConsent(deviceId);
  return {
    results: { available: released("finding"), enabled: since !== null, enabled_since: since },
    excerpts: { available: released("excerpt"), enabled: !!excerpts?.enabled, revision: excerpts?.revision ?? 0 },
  };
}

/** Inside tx(). Saves a choice and audits it in the workspaces the device reaches, when it changed. */
function saveChoice(deviceId: string, actor: string | null, choice: SharingChoice, enabled: boolean, revision?: number) {
  const before = deviceSharingChoices(deviceId);
  const at = nowIso();
  if (choice === "excerpts") {
    run(`INSERT INTO v2_device_excerpt_consent (device_id, enabled, revision) VALUES (?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET enabled = excluded.enabled, revision = excluded.revision`,
    deviceId, Number(enabled), revision ?? before.excerpts.revision + 1);
  } else if (before.results.enabled !== enabled) {
    if (enabled) run("INSERT INTO v2_device_result_consent (device_id, enabled_at) VALUES (?, ?)", deviceId, at);
    else run("DELETE FROM v2_device_result_consent WHERE device_id = ?", deviceId);
  }
  if (before[choice].enabled !== enabled) {
    for (const { ws_id } of all<{ ws_id: string }>("SELECT ws_id FROM v2_device_grants WHERE device_id = ?", deviceId)) {
      audit(ws_id, actor, `data_sharing.${choice}_${enabled ? "on" : "off"}`, null, at);
    }
  }
}

/** Everything its person turned on for this device goes off, because they lost a workspace it had (lib/v2/lifecycle.ts).
 *  Inside tx(). Audited with no actor: nobody chose this here. */
export function turnOffDeviceChoices(deviceId: string) {
  const { results, excerpts } = deviceSharingChoices(deviceId);
  if (results.enabled) saveChoice(deviceId, null, "results", false);
  if (excerpts.enabled) saveChoice(deviceId, null, "excerpts", false);
}

/** A device token turning a kind of sharing off. It can never turn one on: an agent on the machine holds the same token
 *  (spec, "A person turns consent on"). */
export async function setDeviceSharingConsent(dev: DevicePrincipal, b: Body) {
  const { enabled, tier, revision } = b;
  const excerpts = tier === 4;
  if (typeof enabled !== "boolean" || (tier !== undefined && !excerpts)
    || Object.keys(b).some((key) => key !== "enabled" && key !== "tier" && !(excerpts && key === "revision"))) {
    throw badRequest("Choose whether to allow sharing.");
  }
  if (enabled) throw needsPerson();
  if (excerpts && (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)) {
    throw badRequest("Update the align CLI before changing excerpt sharing.");
  }
  return tx(() => {
    if (!get("SELECT 1 FROM v2_devices WHERE id = ? AND revoked_at IS NULL", dev.deviceId)) throw notFound();
    if (excerpts) {
      const prior = excerptConsent(dev.deviceId);
      // A CLI whose local store was reset starts low: it gets the current revision and sends the next one.
      if (prior && prior.revision >= (revision as number)) return { enabled: !!prior.enabled, revision: prior.revision };
    }
    saveChoice(dev.deviceId, dev.user.id, excerpts ? "excerpts" : "results", false, revision as number | undefined);
    return excerpts ? { enabled, revision } : { enabled };
  });
}

/** The device's own person, in the browser. The route checks who they are and, for turning on, how recent the sign-in is. */
export async function setSharingInBrowser(deviceId: string, userId: string, b: Body) {
  const { choice, enabled } = b;
  if ((choice !== "results" && choice !== "excerpts") || typeof enabled !== "boolean" || Object.keys(b).length !== 2) {
    throw badRequest("Choose what to share and whether to allow it.");
  }
  return tx(() => {
    if (!get("SELECT 1 FROM v2_devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL", deviceId, userId)) throw notFound();
    if (enabled) needReleased(CHOICES[choice]);
    if (deviceSharingChoices(deviceId)[choice].enabled !== enabled) saveChoice(deviceId, userId, choice, enabled);
    return deviceSharingChoices(deviceId);
  });
}

export function currentDeviceWorkspace(pp: PolicyPrincipal, dev: DevicePrincipal) {
  if (!get(`SELECT 1 FROM v2_device_grants g JOIN v2_devices d ON d.id = g.device_id
    WHERE g.ws_id = ? AND g.device_id = ? AND d.revoked_at IS NULL`, pp.wsId, dev.deviceId)) throw notFound();
  const current = memberPrincipal(pp.wsId, pp.userId);
  need(current, "workspace.read");
  return current;
}

/** Who a goal suggestion may name as its recipient: the services the `align` agent knows
 *  (packages/align-agent/src/decision-model.ts DECISION_PROVIDERS). Anything else is refused, never stored or repeated. */
const RECIPIENTS = ["typesafe", "openai", "google", "workspace"];

/** Direct sends to a model. No permission is opened for one (`phase=dispatch` is refused by `unreleased`) until its author
 *  can decide in the browser. `phase=answer` uses a permission up once, before the CLI may use the answer. */
export async function suggestionSendWindow(pp: PolicyPrincipal, dev: DevicePrincipal, phase: string | null,
  revision: string | null, recipient: string | null) {
  if (recipient !== null && !RECIPIENTS.includes(recipient)) throw badRequest(`recipient must be one of ${RECIPIENTS.join(", ")}`);
  return tx(() => {
    const current = currentDeviceWorkspace(pp, dev);
    need(current, "session.share");
    if (unreleased("suggestion", phase === "dispatch")) return { enabled: false };
    const decision_service = decisionService(pp.wsId);
    if (phase !== "answer" || !recipient || (recipient === "workspace" && !decision_service)) return { enabled: false };
    return { enabled: !modelBlocked(pp.wsId, "suggestion") && redeemGrant(pp.wsId, dev, "suggestion", null, null, recipient, revision), decision_service };
  });
}

export async function modelSendWindow(pp: PolicyPrincipal, dev: DevicePrincipal, key: string,
  phase: string | null, revision: string | null, epoch: string | null) {
  return tx(() => {
    const current = currentDeviceWorkspace(pp, dev);
    const session = ownSession(current, dev, key);
    need(current, "session.share");
    if (unreleased("model_check", phase === "dispatch")) return { enabled: false };
    const decision_service = decisionService(pp.wsId);
    if (session.state !== "shared" || !decision_service || !epoch) return { enabled: false };
    if (!findingGoal(current, key, epoch)) throw notFound();
    return {
      enabled: phase === "answer" && !modelBlocked(pp.wsId, "model_check") && redeemGrant(pp.wsId, dev, "model_check", key, epoch, "workspace", revision),
      decision_service,
    };
  });
}

/** Names (paths, labels, branch) for one session. Its person turns them on in the browser; the route checks how recent the
 *  sign-in is. The device that shares it may only turn them off. */
export async function setWorkSignals(pp: PolicyPrincipal, p: Principal, key: string, b: Body, opening = false) {
  return tx(() => {
    const current = p.kind === "device" ? currentDeviceWorkspace(pp, p) : memberPrincipal(pp.wsId, pp.userId);
    const session = ownSession(current, p, key);
    if (typeof b.enabled !== "boolean" || Object.keys(b).length !== 1) throw badRequest("Choose whether to share work signals.");
    if (session.user_id !== pp.userId) throw notFound();
    if (b.enabled) {
      need(current, "session.share");
      // An older CLI opens a send with this request. It gets the same refusal as a grant request.
      if (p.kind === "web" || opening) needReleased("activity_names");
      if (p.kind === "device") throw needsPerson();
      if (tierBlocked(pp.wsId, 1) || session.state !== "shared") return { enabled: false };
    }
    if ((session.work_signals ?? 0) !== Number(b.enabled)) {
      run("UPDATE v2_sessions SET work_signals = ? WHERE ws_id = ? AND session_key = ?", Number(b.enabled), pp.wsId, key);
      audit(pp.wsId, pp.userId, b.enabled ? "data_sharing.work_signals_on" : "data_sharing.work_signals_off", null, nowIso());
    }
    return { enabled: b.enabled };
  });
}

export function resultsStart(pp: PolicyPrincipal, dev: DevicePrincipal, session: ReturnType<typeof ownSession>) {
  if (config().hosted || !released("finding") || !authorize(pp, "session.share", workspaceObject).ok
    || session.state !== "shared" || tierBlocked(pp.wsId, 2)) return null;
  return deviceConsent(dev);
}

export function findingGoal(pp: PolicyPrincipal, key: string, epoch: string) {
  const binding = get<{ goal_id: string | null }>("SELECT goal_id FROM v2_epochs WHERE ws_id = ? AND session_key = ? AND epoch_id = ?", pp.wsId, key, epoch);
  const goal = binding?.goal_id ? goalRow(pp.wsId, binding.goal_id) : null;
  return !!goal && canReadGoal(pp, goalObj(goal));
}

export async function readFindings(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, statusOnly: boolean, epoch: string | null) {
  if (!statusOnly) await expireOptionalSessionData();
  const current = currentDeviceWorkspace(pp, dev);
  const session = ownSession(current, dev, key);
  if (epoch && !findingGoal(current, key, epoch)) throw notFound();
  const available = !config().hosted;
  const enabledSince = resultsStart(current, dev, session);
  const status = { available, enabled: !!enabledSince, enabled_since: enabledSince };
  if (statusOnly) return status;
  const cutoff = since();
  return {
    ...status,
    findings: available ? all<Finding>(`SELECT ${columns} FROM v2_analysis_findings
      WHERE ws_id = ? AND session_key = ? AND device_id = ? AND turn_started_at > ? AND received_at > ?
      ORDER BY received_at, id`, pp.wsId, key, dev.deviceId, cutoff, cutoff)
      .filter((finding) => findingGoal(current, key, finding.epoch_id)) : [],
  };
}

function findingIn(b: Body): Finding {
  const { id, epoch_id, goal_version, limit_id, evidence, digest, turn_started_at } = b;
  const started = typeof turn_started_at === "string" ? Date.parse(turn_started_at) : NaN;
  if (Object.keys(b).some((field) => !FINDING_FIELDS.some((key) => key === field))
    || typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)
    || typeof epoch_id !== "string" || !/^ep_[A-Za-z0-9_-]{22,64}$/.test(epoch_id)
    || typeof goal_version !== "number" || !Number.isSafeInteger(goal_version) || goal_version < 1
    || typeof limit_id !== "string" || !/^lim_[a-z2-7]{12}$/.test(limit_id)
    || !EVIDENCE.some((v) => v === evidence)
    || typeof digest !== "string" || !/^[0-9a-f]{32}$/.test(digest)
    || typeof turn_started_at !== "string" || !Number.isFinite(started) || new Date(started).toISOString() !== turn_started_at
    || started > Date.now()) throw badRequest("Send only the fields of one derived finding, with a valid turn start time.");
  return { id, epoch_id, goal_version, limit_id, evidence: evidence as Finding["evidence"], digest, turn_started_at };
}

export async function putFinding(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body, grant: string | null) {
  const accepted = await tx(() => {
    const current = currentDeviceWorkspace(pp, dev);
    const session = ownSession(current, dev, key);
    need(current, "session.share");
    needReleased("finding");
    const deleted = () => !!session.analysis_deleted_at && String(b.turn_started_at) <= session.analysis_deleted_at;
    // Before the settings are read again, so a change made after the grant answers grant_void.
    let granted: ReturnType<typeof consumeGrant> | null = null;
    try {
      if (grant !== null) granted = consumeGrant(pp.wsId, dev, "finding", key, grant, b);
    } catch (e) {
      throw deleted() ? findingGone() : e; // a used grant is deleted with its finding, so say what happened to it
    }
    if (granted?.replay) return findingIn(b); // the grant matched this exact body, so the first answer is the body itself
    const enabledSince = deviceConsent(dev);
    if (!enabledSince || session.state !== "shared") throw forbidden("results_off", "Sharing derived results is off.");
    const finding = findingIn(b);
    if (granted && finding.epoch_id !== granted.epoch) throw conflict("grant_mismatch", "The permission was given for a different goal period. Nothing was stored.");
    const done = () => {
      if (granted) rememberResult(grant!, { id: finding.id });
      return finding;
    };
    const cutoff = since();
    if (finding.turn_started_at <= cutoff) throw findingGone();
    if (finding.turn_started_at <= enabledSince) throw forbidden("results_before_consent", "This turn started before sharing was enabled.");
    if (deleted()) throw findingGone();
    const args = [pp.wsId, key, dev.deviceId, finding.id] as const;
    const old = get<Finding & { received_at: string }>(`SELECT ${columns}, received_at FROM v2_analysis_findings WHERE ws_id = ? AND session_key = ? AND device_id = ? AND id = ?`, ...args);
    if (old) {
      if (old.received_at <= cutoff || old.turn_started_at <= cutoff) throw findingGone();
      if (FINDING_FIELDS.some((name) => old[name] !== finding[name])) throw conflict("finding_conflict", "This finding was already recorded with different details.");
    }
    const version = get<{ goal_id: string }>(
      `SELECT e.goal_id FROM v2_epochs e
       JOIN v2_goal_versions v ON v.ws_id = e.ws_id AND v.goal_id = e.goal_id AND v.version = ?
       JOIN json_each(v.limits_json) l
       WHERE e.ws_id = ? AND e.session_key = ? AND e.epoch_id = ?
         AND v.version >= e.goal_version_at_start AND v.created_at <= ?
         AND ? >= e.starts_at AND (e.ends_at IS NULL OR ? <= e.ends_at)
         AND json_extract(l.value, '$.id') = ?`,
      finding.goal_version, pp.wsId, key, finding.epoch_id, finding.turn_started_at, finding.turn_started_at, finding.turn_started_at, finding.limit_id,
    );
    const goal = version ? goalRow(pp.wsId, version.goal_id) : null;
    if (!goal || !canReadGoal(current, goalObj(goal))) throw notFound();
    if (old) return done(); // already stored exactly as sent: acknowledged with or without a grant, and nothing is written
    if (tierBlocked(pp.wsId, 2)) throw forbidden("results_off", "Sharing derived results is off.");
    if (!granted) throw conflict("grant_missing", "Align has no permission on record for this send. Nothing was stored.");
    if (get("SELECT 1 FROM v2_analysis_findings WHERE ws_id = ? AND session_key = ? AND device_id = ? AND turn_started_at > ? AND received_at > ? LIMIT 1 OFFSET 499", pp.wsId, key, dev.deviceId, cutoff, cutoff)) {
      throw conflict("findings_full", "This session has reached its derived results limit.");
    }
    run(`INSERT INTO v2_analysis_findings (ws_id, session_key, device_id, id, epoch_id, goal_version, limit_id, evidence, digest, turn_started_at, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...args, finding.epoch_id, finding.goal_version, finding.limit_id, finding.evidence, finding.digest, finding.turn_started_at, nowIso());
    return done();
  }).finally(expireOptionalSessionData);
  scheduleOptionalSessionExpiry();
  return accepted;
}

export async function deleteFindings(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, before: string | null) {
  await tx(() => {
    const current = currentDeviceWorkspace(pp, dev);
    if (!sessionRow(pp.wsId, key) && wasSessionDeleted(current, key)) return;
    const session = ownSession(current, dev, key);
    const at = nowIso();
    const parsed = before === null ? null : Date.parse(before);
    if (parsed !== null && (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== before || parsed > Date.parse(at) + 5000)) {
      throw badRequest("Choose a valid deletion cutoff.");
    }
    const cutoff = before ?? session.analysis_deleted_at ?? at;
    if (session.analysis_deleted_at && session.analysis_deleted_at >= cutoff) return;
    run("UPDATE v2_sessions SET analysis_deleted_at = ? WHERE ws_id = ? AND session_key = ?", cutoff, pp.wsId, key);
    run("DELETE FROM v2_analysis_findings WHERE ws_id = ? AND session_key = ? AND device_id = ? AND turn_started_at <= ?",
      pp.wsId, key, dev.deviceId, cutoff);
    audit(pp.wsId, pp.userId, "data_sharing.results_deleted", null, at);
  });
}

import { secret } from "../secret";
import { hmac } from "./core.mts";
import { all, get, run, touchWs, tx } from "./db";
import type { DevicePrincipal } from "./devices";
import { V2Error, badRequest, notFound } from "./errors";
import { seesActivityDetail } from "./goal-activity";
import { goalObj, goalRow, type GoalRow } from "./goals";
import { nowIso } from "./ids";
import { canReadGoal, type PolicyPrincipal } from "./policy";
import { ownSession, sharingEndedAt, sharingStopped } from "./sessions";
import { ID_RE, iso, optStr, str, type Body } from "./validate";
import { memberPrincipal } from "./workspaces";

// Stamps (LIM-2510): which goal version a shared session had in context when it made a commit. Reported by the machine
// that shares the session; the server can't check that a session really made a commit, so every answer says so, and one
// session's stamp never replaces another's. docs/v2/WIRE.md.

/** The migration that adds v2_stamps. A hosted database can sit below it (ALIGN_SCHEMA_MAX). */
const STAMPS_SCHEMA = 41;
const MAX_STAMPS = 100;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** As for session starts and spending periods: a device clock may run this far ahead. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;
/** One session can't fill the table: far above what a person's agent commits. */
const MAX_PER_SESSION = 5_000;

const hasStamps = () => (get<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0) >= STAMPS_SCHEMA;

/** A patch id as it is stored and looked up: an HMAC under this workspace's own key, so the same change has a different
 *  value in every workspace and the database alone can't be matched against a repository. */
const patchKey = (ws: string, patchId: string) => hmac(hmac(secret(), `als.${ws}`), patchId);

interface StampIn {
  commit: string;
  patch_id: string | null;
  epoch_id: string;
  goal_id: string;
  goal_version: number | null;
  model: string | null;
  at: string;
}

const FIELDS = new Set(["commit", "patch_id", "epoch_id", "goal_id", "goal_version", "model", "at"]);

function stampIn(v: unknown): StampIn {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest("each stamp must be an object");
  const b = v as Body;
  // Nothing else is taken, so a client that sent a path or a subject hears it rather than having it ignored.
  if (Object.keys(b).some((k) => !FIELDS.has(k))) throw badRequest("a stamp has a field that is not accepted");
  const { commit, patch_id = null, goal_version = null } = b;
  if (typeof commit !== "string" || !OID.test(commit)) throw badRequest("commit must be a full commit SHA");
  if (patch_id !== null && (typeof patch_id !== "string" || !OID.test(patch_id))) throw badRequest("patch_id must be a git patch id or null");
  if (goal_version !== null && !(Number.isSafeInteger(goal_version) && (goal_version as number) > 0)) throw badRequest("goal_version must be a whole number above 0 or null");
  const goal_id = str(b, "goal_id", 80);
  if (!ID_RE.test(goal_id)) throw badRequest("goal_id is not an id");
  return { commit, patch_id: patch_id as string | null, epoch_id: str(b, "epoch_id", 80), goal_id, goal_version: goal_version as number | null, model: optStr(b, "model", 200), at: iso(b, "at") };
}

/** The newest version of `goalId` this session's device has acknowledged receiving. */
const receiptedVersion = (ws: string, key: string, goalId: string) =>
  get<{ v: number | null }>(
    `SELECT MAX(json_extract(d.goal_json, '$.version')) AS v FROM v2_receipts r JOIN v2_directives d ON d.id = r.directive_id
     WHERE r.ws_id = ? AND r.session_key = ? AND d.goal_id = ? AND d.goal_json IS NOT NULL AND r.state IN ('received','applied')`,
    ws,
    key,
    goalId,
  )?.v ?? null;

/**
 * Idempotent: one stamp per session and commit, and a repeat changes nothing. A stamp for a period that is not this
 * session's, for a goal that is not the period's, or made outside the time the session was shared, while its person was
 * a viewer or in the future is `refused` by its commit. A version the session can't have had is kept as unknown.
 */
export async function ingestStamps(pp: PolicyPrincipal, dev: DevicePrincipal, key: string, b: Body) {
  const s = ownSession(pp, dev, key);
  if (s.state === "stopped") throw sharingStopped(s);
  // Not a 5xx: the CLI reads those as the server being in trouble and reports the whole sync as failed.
  if (!hasStamps()) throw new V2Error(409, "stamps_unavailable", "This server does not keep stamps yet");
  if (!Array.isArray(b.stamps)) throw badRequest("stamps must be a list");
  if (b.stamps.length > MAX_STAMPS) throw new V2Error(413, "too_many_stamps", `At most ${MAX_STAMPS} stamps per batch`);
  const stamps = b.stamps.map(stampIn);
  const received = nowIso();
  return tx(() => {
    // Read again under the write lock: a stop, a deletion or a change to the person's membership that landed since wins.
    const by = memberPrincipal(pp.wsId, pp.userId);
    const now = ownSession(by, dev, key);
    if (now.state === "stopped") throw sharingStopped(now);
    const endedAt = sharingEndedAt(by);
    touchWs(pp.wsId);
    const epochs = all<{ epoch_id: string; goal_id: string | null; goal_version_at_start: number | null; starts_at: string; ends_at: string | null }>(
      "SELECT epoch_id, goal_id, goal_version_at_start, starts_at, ends_at FROM v2_epochs WHERE ws_id = ? AND session_key = ?",
      pp.wsId,
      key,
    );
    const open = (t: number) => epochs.some((e) => Date.parse(e.starts_at) <= t && (e.ends_at === null || t < Date.parse(e.ends_at)));
    let accepted = 0;
    let duplicates = 0;
    const refused: string[] = [];
    const held = get<{ n: number }>("SELECT COUNT(*) AS n FROM v2_stamps WHERE ws_id = ? AND session_key = ?", pp.wsId, key)?.n ?? 0;
    const latest = Date.parse(received) + FUTURE_SKEW_MS;
    for (const x of stamps) {
      const e = epochs.find((p) => p.epoch_id === x.epoch_id);
      const t = Date.parse(x.at);
      // The same time rules as usage: never from before the period, from a time the session was not shared, or from when
      // the person became a viewer. A commit late in a turn belongs to the period its turn started in, also when the goal
      // changed during that turn, so its time can be after that period's end while the session's next period is open.
      if (!e || held + accepted >= MAX_PER_SESSION || t > latest || (endedAt !== null && x.at >= endedAt) || e.goal_id !== x.goal_id || t < Date.parse(e.starts_at) || (e.ends_at !== null && t >= Date.parse(e.ends_at) && !open(t))) {
        refused.push(x.commit);
        continue;
      }
      const start = e.goal_version_at_start;
      const top = Math.max(start ?? 0, receiptedVersion(pp.wsId, key, x.goal_id) ?? 0);
      const version = x.goal_version !== null && start !== null && x.goal_version >= start && x.goal_version <= top ? x.goal_version : null;
      const n = run(
        `INSERT OR IGNORE INTO v2_stamps (ws_id, session_key, commit_sha, epoch_id, goal_id, goal_version, patch_key, model, at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pp.wsId,
        key,
        x.commit,
        x.epoch_id,
        x.goal_id,
        version,
        x.patch_id === null ? null : patchKey(pp.wsId, x.patch_id),
        x.model,
        x.at,
        received,
      );
      if (n) accepted++;
      else duplicates++;
    }
    return { accepted, duplicates, refused };
  });
}

/**
 * Every stamp of one commit (by its SHA, or by its patch id after a rebase) on a goal the caller can read, newest
 * first. Names no person, session or commit time. Nothing readable is the same 404 as nothing there.
 */
export function lookupStamps(pp: PolicyPrincipal, q: URLSearchParams) {
  const commit = q.get("commit");
  const patch = q.get("patch_id");
  if ((commit === null) === (patch === null)) throw badRequest("give one of commit or patch_id");
  const id = (commit ?? patch ?? "").toLowerCase();
  if (!OID.test(id)) throw badRequest(commit !== null ? "commit must be a full commit SHA" : "patch_id must be a git patch id");
  if (!hasStamps()) throw notFound();
  const rows = all<{ goal_id: string; goal_version: number | null; model: string | null; harness: string; current_at: string | null }>(
    `SELECT t.goal_id, t.goal_version, t.model, s.harness, v.created_at AS current_at
     FROM v2_stamps t JOIN v2_sessions s ON s.ws_id = t.ws_id AND s.session_key = t.session_key
     LEFT JOIN v2_goal_versions v ON v.ws_id = t.ws_id AND v.goal_id = t.goal_id AND v.version = t.goal_version
     WHERE t.ws_id = ? AND t.${commit !== null ? "commit_sha" : "patch_key"} = ? ORDER BY t.at DESC, t.rowid DESC`,
    pp.wsId,
    commit !== null ? id : patchKey(pp.wsId, id),
  );
  const goals = new Map<string, GoalRow | null>();
  const stamps = [];
  for (const r of rows) {
    if (!goals.has(r.goal_id)) {
      const g = goalRow(pp.wsId, r.goal_id);
      goals.set(r.goal_id, g && canReadGoal(pp, goalObj(g)) ? g : null);
    }
    const g = goals.get(r.goal_id);
    if (!g) continue;
    const detail = seesActivityDetail(pp, g);
    stamps.push({
      goal: { id: g.id, title: g.title },
      goal_version: r.goal_version,
      version_current_at: r.current_at,
      model: detail ? r.model : null,
      harness: detail ? r.harness : null,
      evidence_class: "agent_reported" as const,
    });
  }
  if (!stamps.length) throw notFound();
  return { stamps };
}

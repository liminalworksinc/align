import { all, get, run, touchWs, tx } from "./db";
import { badRequest, conflict } from "./errors";
import { nowIso } from "./ids";
import { goalObj, goalRow } from "./goals";
import { canReadGoal, type PolicyPrincipal } from "./policy";
import { sessionRow } from "./sessions";
import type { DevicePrincipal } from "./devices";
import { need } from "./workspaces";
import { currentDeviceWorkspace, tierBlocked } from "./data-sharing";
import { consumeGrant, rememberResult } from "./transfer-grants";
import { released } from "./transfer-release";
import { cleanProse, isBlankText } from "./text-core.mts";
import { personName } from "./retention";
import { SESSION_KEY_RE, type Body } from "./validate";

// In-flight work signals: what a shared session is editing, committing, working on or claiming, so agents toward
// related goals can avoid overlapping work. Deterministic metadata from the user's own hooks, kept 24 hours (claims
// 1 hour). Repo-relative paths and text arrive only when the user turned on "share work signals"; otherwise only keyed
// hashes, which still tell two sessions they touched the same file. docs/v2/WIRE.md "Activity".

const KINDS = ["edit", "commit", "task", "claim"] as const;
type Kind = (typeof KINDS)[number];
const HEX = /^[a-f0-9]{16,64}$/;
const HOUR = 3_600_000;
const MAX_ITEMS = 200;

interface ActivityRow {
  seq: number;
  session_key: string;
  user_id: string;
  goal_id: string | null;
  repo_id: string;
  kind: Kind;
  path_hash: string | null;
  path: string | null;
  text: string | null;
  at: string;
  expires_at: string;
  harness: string;
  name: string;
}

function relPath(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !v || v.length > 300 || /[\\\u0000-\u001f]/.test(v) || /^[a-z]:/i.test(v) || v.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw badRequest("path must be a repo-relative path");
  }
  return v;
}

function shortText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw badRequest("text must be a string");
  const t = cleanProse(v.replace(/[\u0000-\u001f\u007f]/g, " "));
  return isBlankText(t) ? null : t.slice(0, 120);
}

/** A batch of this device's activity for its own shared sessions. Items it doesn't take are listed in `refused` by
 *  index with why: `clock_skew` (more than 5 minutes ahead of this server's clock; `server_time` says what it reads),
 *  `too_old` (more than a day back) or `not_shared` (an unknown, foreign or no longer shared session), so a device
 *  never loses them silently (C3-4). */
export async function ingestActivity(pp: PolicyPrincipal, dev: DevicePrincipal, b: Body, grantId: string | null = null) {
  const items = b.items;
  if (!Array.isArray(items)) throw badRequest("items must be a list");
  if (items.length > MAX_ITEMS) throw badRequest(`items: at most ${MAX_ITEMS}`);
  const now = Date.now();
  let accepted = 0;
  const refused: { index: number; reason: "clock_skew" | "too_old" | "not_shared" | "work_signals_off" | "Update Align to keep sharing paths and labels" }[] = [];
  return tx(() => {
    const current = currentDeviceWorkspace(pp, dev);
    need(current, "session.share");
    // LIM-2529: a batch that names files or carries labels is stored only under the grant given for exactly this body,
    // so a late one is refused whole once anything changed (409), and the CLI sends it again as hashes only.
    const first = items.find((it) => it && typeof it === "object") as Body | undefined;
    const granted = grantId === null ? null
      : { ...consumeGrant(pp.wsId, dev, "activity_names", String(first?.session_key), grantId, b), session: String(first?.session_key) };
    if (granted?.replay) return granted.replay as { accepted: number; refused: typeof refused; server_time: string };
    touchWs(pp.wsId);
    const legacy = b.work_signals_version === undefined;
    // LIM-2529: with names not released, a named item is refused like an owner's block. The reason stays
    // `work_signals_off` because that is the one the CLI resends as hashes only, so metadata keeps arriving.
    const blocked = tierBlocked(pp.wsId, 1) || !released("activity_names");
    for (const [index, raw] of items.entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("each item must be an object");
      const it = raw as Body;
      const key = typeof it.session_key === "string" && SESSION_KEY_RE.test(it.session_key) ? it.session_key : null;
      if (!key) throw badRequest("session_key is invalid");
      const kind = it.kind as Kind;
      if (!KINDS.includes(kind)) throw badRequest("kind must be edit, commit, task or claim");
      const at = typeof it.at === "string" ? Date.parse(it.at) : NaN;
      if (!Number.isFinite(at)) throw badRequest("at must be an ISO time");
      if (typeof it.repo_id !== "string" || !HEX.test(it.repo_id)) throw badRequest("repo_id must be a hex hash");
      const pathHash = it.path_hash === undefined || it.path_hash === null ? null : typeof it.path_hash === "string" && HEX.test(it.path_hash) ? it.path_hash : null;
      if (it.path_hash != null && !pathHash) throw badRequest("path_hash must be a hex hash");
      const path = relPath(it.path);
      const text = shortText(it.text);
      if ((path !== null && kind !== "edit" && kind !== "claim") || (text !== null && kind === "edit")) {
        throw badRequest("A file change can carry a path. Commit, task and claim records can carry a label.");
      }
      if (at > now + 5 * 60_000 || at < now - 24 * HOUR) {
        refused.push({ index, reason: at > now ? "clock_skew" : "too_old" });
        continue;
      }
      const s = sessionRow(pp.wsId, key);
      if (!s || s.device_id !== dev.deviceId || s.state !== "shared") {
        refused.push({ index, reason: "not_shared" });
        continue;
      }
      const atIso = new Date(at).toISOString();
      const epoch = b.work_signals_version === 2 && typeof it.epoch_id !== "string" ? undefined : get<{ goal_id: string | null }>(`
        SELECT goal_id FROM v2_epochs WHERE ws_id = ? AND session_key = ? AND starts_at <= ?
          AND (ends_at IS NULL OR ends_at > ?) AND (? IS NULL OR epoch_id = ?)
        ORDER BY starts_at DESC LIMIT 1`, pp.wsId, key, atIso, atIso,
      b.work_signals_version === 2 ? String(it.epoch_id) : null, b.work_signals_version === 2 ? String(it.epoch_id) : null);
      const allowed = s.work_signals === 1;
      const named = path !== null || text !== null;
      if (named && allowed && !blocked && !legacy) {
        if (!granted) throw conflict("grant_missing", "Naming files or work needs permission for this batch. Nothing was stored.");
        if (granted.session !== key || granted.epoch !== it.epoch_id) throw conflict("grant_mismatch", "The permission was given for a different session or goal period. Nothing was stored.");
      }
      const goal = named && epoch?.goal_id ? goalRow(pp.wsId, epoch.goal_id) : null;
      if (named && (blocked || !allowed || legacy || !epoch || (epoch.goal_id && (!goal || !canReadGoal(current, goalObj(goal)))))) {
        const reason = legacy && !blocked ? "Update Align to keep sharing paths and labels" : "work_signals_off";
        refused.push({ index, reason });
        continue;
      }
      const life = kind === "claim" ? HOUR : 24 * HOUR;
      run(
        `INSERT INTO v2_activity (ws_id, session_key, user_id, goal_id, repo_id, kind, path_hash, path, text, at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pp.wsId,
        key,
        s.user_id,
        epoch?.goal_id ?? null,
        it.repo_id,
        kind,
        pathHash,
        path,
        text,
        new Date(at).toISOString(),
        new Date(at + life).toISOString(),
      );
      accepted++;
    }
    run("DELETE FROM v2_activity WHERE ws_id = ? AND expires_at < ?", pp.wsId, nowIso());
    const result = { accepted, refused, server_time: new Date(now).toISOString() };
    if (granted) rememberResult(grantId!, result);
    return result;
  });
}

/** Names stored while the server released them, or before it had the switch, are not served once it releases none.
 *  Unexpired activity after `after` (a seq cursor) on goals this caller may read; unbound sessions only their own. */
export function activityFor(pp: PolicyPrincipal, after: number) {
  need(pp, "workspace.read");
  const rows = all<ActivityRow>(
    `SELECT a.seq, a.session_key, a.user_id, a.goal_id, a.repo_id, a.kind, a.path_hash, a.path, a.text, a.at, a.expires_at, s.harness, u.name
     FROM v2_activity a JOIN v2_sessions s ON s.ws_id = a.ws_id AND s.session_key = a.session_key LEFT JOIN ba_user u ON u.id = a.user_id
     WHERE a.ws_id = ? AND a.seq > ? AND a.expires_at > ? ORDER BY a.seq LIMIT 500`,
    pp.wsId,
    after,
    nowIso(),
  );
  const readable = new Map<string, boolean>();
  const canSee = (goalId: string | null, userId: string) => {
    if (!goalId) return userId === pp.userId;
    if (!readable.has(goalId)) {
      const g = goalRow(pp.wsId, goalId);
      readable.set(goalId, !!g && canReadGoal(pp, goalObj(g)));
    }
    return readable.get(goalId)!;
  };
  const names = released("activity_names");
  const items = rows
    .filter((r) => canSee(r.goal_id, r.user_id))
    .map((r) => ({
      seq: r.seq,
      session_key: r.session_key,
      harness: r.harness,
      user: { id: r.user_id, name: personName(r.user_id, r.name) },
      mine: r.user_id === pp.userId,
      goal_id: r.goal_id,
      repo_id: r.repo_id,
      kind: r.kind,
      path_hash: r.path_hash,
      path: names ? r.path : null,
      text: names ? r.text : null,
      at: r.at,
      expires_at: r.expires_at,
    }));
  return { cursor: rows.length ? rows[rows.length - 1].seq : after, items };
}

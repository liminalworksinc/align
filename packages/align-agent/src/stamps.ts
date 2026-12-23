// Stamps (LIM-2510, docs/v2/WIRE.md): which goal version a shared session had in context when it made a
// commit. Hooks record the commit and its version without starting a process; the sync pass works out the rest here,
// runs git for the patch id, and sends metadata only. Never a subject, path, branch or title.
import { execFileSync } from "node:child_process";
import { api, clockOffset, NetworkError, serverIso, signedIn } from "./api.ts";
import type { Ctx } from "./context.ts";
import { kvGet, kvSet } from "./db.ts";
import { activityLids, attributedCommit, COMMIT, commitCandidates, verdictFor, verdictsOf, type Verdicts } from "./hooks/evidence.ts";
import { rawActs, repoIdentity, type Act } from "./hooks/siblings.ts";
import { epochFor } from "./ledger.ts";
import { commitsAccepted, commitsDeclined } from "./shared/commits-notice.ts";

export interface StampRow {
  local_id: string;
  commit_sha: string;
  workspace_id: string;
  patch_id: string | null;
  epoch_id: string;
  goal_id: string;
  goal_version: number | null;
  model: string | null;
  at: string;
  ambiguous: number;
  uploaded: number;
}

/** Commits whose patch id one pass computes: each starts two git processes. The rest wait for the next pass. */
const MAX_PER_PASS = 20;
const MAX_BATCH = 100;
const GIT_MS = 3_000;
/** A server that has no stamps yet (an older build, or a database below their schema), or that is in trouble, is asked
 *  again after this. */
const RETRY_MS = 60 * 60_000;
/** How far back a pass looks for sessions with commits, beyond the time since the last one that saw them all. */
const LOOK_BACK_MS = 6 * 60 * 60_000;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Git's stable patch id of one commit (null: a merge, an empty commit, or a diff too large or slow to read). The flags
 *  pin what a person's git configuration could change, so every machine gets the same id for the same change. */
export function patchId(top: string, sha: string): string | null {
  if (!OID.test(sha)) return null;
  try {
    const diff = execFileSync(
      "git",
      ["-C", top, "-c", "core.quotePath=true", "diff-tree", "-p", "--root", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--diff-algorithm=myers", "-U3", "--inter-hunk-context=0", "--indent-heuristic", "--src-prefix=a/", "--dst-prefix=b/", sha, "--"],
      { timeout: GIT_MS, maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "ignore"] },
    );
    const id = execFileSync("git", ["-C", top, "patch-id", "--stable"], { input: diff, encoding: "utf8", timeout: GIT_MS, stdio: ["pipe", "pipe", "ignore"] }).split(" ")[0].trim();
    return OID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The model of the session's last metered request before `at`. */
function modelBefore(ctx: Ctx, lid: string, at: string): string | null {
  const r = ctx.db.prepare("SELECT model FROM requests WHERE local_id=? AND COALESCE(ts, created_at)<=? ORDER BY COALESCE(ts, created_at) DESC LIMIT 1").get(lid, at) as { model: string } | undefined;
  return r?.model || null;
}

/**
 * Keep one local stamp per commit a shared, bound session made. A commit that another shared session's call could also
 * have made is kept as ambiguous and never sent. Both calls were recorded before the commit existed, so the first pass
 * that sees the commit already sees every session it could belong to. Only commits made after the person accepted the
 * notice about them count; for any other, nothing is kept and no diff is read.
 */
export function collectStamps(ctx: Ctx): number {
  // Said no since: what has not been sent goes, also when a new yes came before any pass saw the no. A yes covers only
  // commits made after it, so an older one that still waits was accepted by an answer that has since been taken back.
  for (const { ws } of ctx.db.prepare("SELECT DISTINCT workspace_id AS ws FROM stamps WHERE uploaded<>1").all() as { ws: string }[]) {
    const since = commitsAccepted(ctx.home, ws);
    if (commitsDeclined(ctx.home, ws)) ctx.db.prepare("DELETE FROM stamps WHERE workspace_id=? AND uploaded<>1").run(ws);
    else if (since !== null) ctx.db.prepare("DELETE FROM stamps WHERE workspace_id=? AND uploaded<>1 AND at<=?").run(ws, new Date(since).toISOString());
  }
  const sessions: { lid: string; acts: Act[]; verdicts: Verdicts }[] = [];
  // A computer that slept or had no sync for a day still finds the commits made before it.
  const started = Date.now();
  const last = Number(kvGet(ctx.db, "stamps_collected_at") || started);
  for (const lid of activityLids(ctx.home, LOOK_BACK_MS + Math.max(0, started - last))) {
    const acts = rawActs(ctx.home, lid);
    if (acts.some((a) => a.t === "commit")) sessions.push({ lid, acts, verdicts: verdictsOf(acts) });
  }
  const known = ctx.db.prepare("SELECT 1 FROM stamps WHERE local_id=? AND commit_sha=?");
  const insert = ctx.db.prepare(
    "INSERT OR IGNORE INTO stamps(local_id, commit_sha, workspace_id, patch_id, epoch_id, goal_id, goal_version, model, at, ambiguous) VALUES(?,?,?,?,?,?,?,?,?,?)",
  );
  let n = 0;
  for (const { lid, acts } of sessions) {
    const share = ctx.db.prepare("SELECT workspace_id FROM shares WHERE local_id=?").get(lid) as { workspace_id: string } | undefined;
    const accepted = share ? commitsAccepted(ctx.home, share.workspace_id) : null;
    if (!share || accepted === null) continue;
    const sent = verdictsOf(acts, true);
    const named = new Map(acts.filter((a) => a.t === "ran" && a.p === COMMIT && a.u && a.k).map((a) => [a.u as string, a.k as string]));
    for (const a of acts) {
      if (n >= MAX_PER_PASS) return n;
      if (a.t !== "commit" || !a.g || !a.d || Date.parse(a.at) <= accepted || verdictFor(a, sent) !== true) continue;
      // Requests up to this pass's start are in the ledger; a later commit waits, so its model is the right one.
      if (ctx.passStartedAt && Date.parse(a.at) >= ctx.passStartedAt) continue;
      const sha = named.get(a.u as string) ?? attributedCommit(a);
      if (!sha || !OID.test(sha) || known.get(lid, sha)) continue;
      const epoch = epochFor(ctx.db, lid, a.root ?? null, a.at);
      const repo = repoIdentity(share.workspace_id, a.d);
      // A period this machine has not recorded yet, or one for another goal, can't say what the commit counted toward.
      if (!epoch || epoch.goal_id !== a.g || epoch.workspace_id !== share.workspace_id || !repo) continue;
      const shared = sessions.some((o) => o.lid !== lid && o.acts.some((b) => b.t === "commit" && b.s === a.s && verdictFor(b, o.verdicts) !== false && commitCandidates(b).includes(sha)));
      insert.run(lid, sha, share.workspace_id, shared ? null : patchId(repo.toplevel, sha), epoch.epoch_id, a.g, a.vc ?? null, modelBefore(ctx, lid, a.at), a.at, shared ? 1 : 0);
      n++;
    }
  }
  kvSet(ctx.db, "stamps_collected_at", String(started));
  return n;
}

/**
 * Send waiting stamps of sessions shared now, for spending periods the server has and whose share has not ended. A
 * session with a share, period or receipt still on its way waits, since the server checks a stamp against all three. A
 * refusal never changes the share: the usage upload owns that.
 */
export async function uploadStamps(ctx: Ctx): Promise<number> {
  if (!signedIn(ctx.home)) return 0;
  const shares = ctx.db.prepare("SELECT local_id, workspace_id, session_key FROM shares WHERE state='shared' AND local_id IN (SELECT local_id FROM stamps WHERE uploaded=0 AND ambiguous=0)").all() as {
    local_id: string;
    workspace_id: string;
    session_key: string;
  }[];
  const offset = clockOffset(ctx.home);
  let sent = 0;
  for (const s of shares) {
    const waits = [`stamps_wait:${s.workspace_id}`, `stamps_wait:${s.workspace_id}:${s.local_id}`];
    if (waits.some((k) => Number(kvGet(ctx.db, k) || 0) > Date.now())) continue;
    if (ctx.db.prepare("SELECT 1 FROM outbox WHERE local_id=? AND kind IN ('put_session','post_epoch','receipt') LIMIT 1").get(s.local_id)) continue;
    let size = MAX_BATCH;
    for (;;) {
      // Read before every batch: a person turning it off during a pass stops the rest of that pass.
      const accepted = commitsAccepted(ctx.home, s.workspace_id);
      if (accepted === null) break;
      const rows = ctx.db
        .prepare(
          `SELECT t.*, e.wire_offset FROM stamps t JOIN epochs e ON e.epoch_id=t.epoch_id
           WHERE t.local_id=? AND t.workspace_id=? AND t.uploaded=0 AND t.ambiguous=0 AND t.at>? AND e.synced=1 AND e.ends_at IS NULL ORDER BY t.at LIMIT ?`,
        )
        .all(s.local_id, s.workspace_id, new Date(accepted).toISOString(), size) as unknown as (StampRow & { wire_offset: number | null })[];
      if (!rows.length) break;
      const stamps = rows.map((r) => ({
        commit: r.commit_sha,
        patch_id: r.patch_id,
        epoch_id: r.epoch_id,
        goal_id: r.goal_id,
        goal_version: r.goal_version,
        model: r.model,
        at: serverIso(r.at, r.wire_offset ?? offset),
      }));
      let r;
      try {
        r = await api(ctx, "POST", `/api/v2/workspaces/${encodeURIComponent(s.workspace_id)}/sessions/${encodeURIComponent(s.session_key)}/stamps`, { body: { stamps } });
      } catch (e) {
        if (e instanceof NetworkError) return sent;
        throw e;
      }
      const mark = ctx.db.prepare("UPDATE stamps SET uploaded=? WHERE local_id=? AND commit_sha=?");
      if (r.status === 400 || r.status === 413) {
        // One stamp the server can't take fails its whole batch: halve the batch until that one is alone, then set it
        // aside, so it never holds back the others.
        if (rows.length > 1) size = Math.ceil(rows.length / 2);
        else {
          ctx.log("stamps: the server can't take one; it stays on this machine");
          mark.run(2, s.local_id, rows[0].commit_sha);
          size = MAX_BATCH;
        }
        continue;
      }
      if (r.status !== 200) {
        ctx.log(`stamps: the server answered ${r.status}; ${rows.length} wait on this machine`);
        // About this session only (stopped, suspended, gone), or about the server: then the workspace's others wait too.
        const ownOnly = r.status === 404 || (r.status === 409 && r.json?.error !== "stamps_unavailable");
        kvSet(ctx.db, waits[ownOnly ? 1 : 0], String(Date.now() + RETRY_MS));
        break;
      }
      const refused = new Set(Array.isArray(r.json?.refused) ? (r.json.refused as unknown[]) : []);
      for (const row of rows) mark.run(refused.has(row.commit_sha) ? 2 : 1, s.local_id, row.commit_sha);
      sent += rows.length - refused.size;
    }
  }
  return sent;
}

/** Every local stamp of one commit. */
export const stampsOf = (ctx: Ctx, sha: string): StampRow[] => ctx.db.prepare("SELECT * FROM stamps WHERE commit_sha=? ORDER BY at DESC").all(sha) as unknown as StampRow[];

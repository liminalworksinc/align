import { resolveHotAdapter } from "./adapters/hot.ts";
import { matchRule, readRules } from "./shared/rules.ts";
import { recordSuggestionReply } from "./goal-suggestions.ts";
import { recordAnalysis, runAnalysis } from "./analysis.ts";
import { runQuestions, withdrawQuestion } from "./questions.ts";
import { takeLease } from "./lease.ts";
// Spool ingest, outbox flush, epoch assignment, usage upload and the one-pass sync that hooks start in the background.
// Only shared sessions ever reach the server.
import fs from "node:fs";
import { pruneContextCost } from "./context-cost-retention.ts";
import path from "node:path";
import type { Ctx } from "./context.ts";
import {
  api,
  bindDevice,
  clockMeasured,
  clockOffset,
  clockWords,
  CLOCK_TOLERANCE_MS,
  DeviceChanged,
  HttpError,
  loadCredentials,
  NetworkError,
  resetServerTrouble,
  revokePending,
  saveClockOffset,
  serverIso,
  serverTrouble,
  SignedOut,
  signedIn,
  stillBound,
  type Resp,
  type RevokeOutcome,
} from "./api.ts";
import { LEGACY_OUTBOX_SQL, bumpGap, nowIso, tx } from "./db.ts";
import { endEpochs, ensureSession, epochFor, getSession, recordRootTurn } from "./ledger.ts";
import {
  addNotice,
  addShareNotice,
  catchUpOtherBuilds,
  getShare,
  normalizeWorkspaceLaunchPolicy,
  readWorkspaceLaunchPolicy,
  renderDue,
  renderHot,
  snapshot,
  stopOutlivesShare,
  writeWorkspaceLaunchPolicies,
} from "./hot.ts";
import { clean, otherWorkspaceWords, outOfReachWords, requestShortId, whoCanShareOn } from "./shared/envelope.ts";
import { refreshSessionBudgets } from "./budgets.ts";
import { collectStamps, uploadStamps } from "./stamps.ts";
import { applyShare, bind, endedUnread, endShareRemoved, endShareSignedOutByServer, endShareStoppedByPerson, endSharesIfSignedOut, enqueue, forgetShare, markStopped, notePriorShare, planShare, SHARE_UNREAD_WORDS, sharedBefore, stopSharing, stoppedByPerson } from "./share.ts";
import { hasWorkspace, loadFeed, loadMe, refreshFeed, refreshMe, resolveGoal, resolveWorkspace } from "./goals.ts";
import { cancelledBinding, pauseNotice, pollDirectives } from "./directives.ts";
import { answerRequest } from "./requests.ts";
import { kvGet, kvSet } from "./db.ts";
import { tailAll, type TailResult } from "./tailer.ts";
import { detectGitEdits, fetchPod, settleActivity, uploadActivity } from "./activity.ts";
import { fetchAsks } from "./asks.ts";
import { computeUnsharedDigest, uploadSteering } from "./allocation.ts";
import { layout, listSpool, localId } from "./shared/layout.ts";
import { readJson, writeJsonAtomic } from "./shared/fsx.ts";
import { STOP_HOLDS_NO_SHARE, type ShareFacts } from "./shared/ended.ts";
import type { GoalSnapshot, InjectedState, MeFile, SpoolRecord, WorkspaceLaunchPolicy } from "./shared/types.ts";

// ---------- spool ----------
export function ingestSpool(ctx: Ctx): number {
  const unlock = lockSpool(ctx.home);
  // Another process (a CLI command, a hook's background sync) is ingesting it now, in order: it applies these records.
  if (!unlock) return 0;
  try {
    return ingestLocked(ctx);
  } finally {
    unlock();
  }
}

/** How long `lockSpool` waits for another ingester, and after how long a lock was left by a process that died. */
const SPOOL_LOCK_WAIT_MS = 3_000;
const SPOOL_LOCK_STALE_MS = 60_000;

/**
 * One process ingests the spool at a time, so a record is applied once and in order, and no two processes race to delete
 * the same file (E2E-AGENT cycle 10, section 5: a CLI command and a hook's background sync both applied a record and
 * logged `ENOENT ... unlink`). Waits a moment for another ingester; null when it still holds the lock. A spool folder
 * that does not exist yet has nothing to ingest: no lock needed.
 */
function lockSpool(home: string): (() => void) | null {
  const dir = path.join(layout.spool(home), ".ingest.lock");
  const until = Date.now() + SPOOL_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return () => fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return () => undefined;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(dir).mtimeMs;
      } catch {
        continue; // released meanwhile
      }
      if (age > SPOOL_LOCK_STALE_MS) {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > until) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

function ingestLocked(ctx: Ctx): number {
  const started = Date.now();
  const files = listSpool(ctx.home);
  let n = 0;
  for (const file of files) {
    const rec = readJson<SpoolRecord>(file);
    try {
      if (rec) {
        const lid = applySpool(ctx, rec);
        if (lid) renderHot(ctx, lid);
      } else bumpGap(ctx.db, "spool_unreadable");
      fs.unlinkSync(file);
      n++;
    } catch (e) {
      ctx.log(`spool ${path.basename(file)} failed: ${(e as Error).message}`);
      try {
        const bad = path.join(layout.spool(ctx.home), "bad");
        fs.mkdirSync(bad, { recursive: true, mode: 0o700 });
        fs.renameSync(file, path.join(bad, path.basename(file)));
      } catch {
        /* leave it */
      }
    }
  }
  dropStartingShares(ctx, started);
  return n;
}

/**
 * A folder rule's share made at a session start stands in for the share until a pass makes it (A2-local-7). The hook
 * writes it after its spool record, so one written before this ingest started is now applied (made, or refused): its
 * hot file says which, and it goes.
 */
function dropStartingShares(ctx: Ctx, before: number): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(layout.activityDir(ctx.home)).filter((n) => n.endsWith(".starting"));
  } catch {
    return;
  }
  for (const n of names) {
    const file = path.join(layout.activityDir(ctx.home), n);
    try {
      if (fs.statSync(file).mtimeMs < before) fs.unlinkSync(file);
    } catch {
      /* gone meanwhile */
    }
  }
}

function applySpool(ctx: Ctx, r: SpoolRecord): string | null {
  switch (r.type) {
    case "suggestion_reply":
      recordSuggestionReply(ctx, r);
      return null;
    case "analysis_turn":
    case "drift_feedback":
      recordAnalysis(ctx, r);
      return null;
    case "question_withdraw":
      withdrawQuestion(ctx, r.local_id);
      return null;
    case "session_start": {
      const lid = ensureSession(ctx.db, r.harness, r.native_id, { cwd: r.cwd, ts: r.ts });
      ctx.db
        .prepare("UPDATE sessions SET hooked=1, api_key_env=MAX(api_key_env, ?), cloud_env=MAX(cloud_env, ?), model=COALESCE(?, model), last_source=? WHERE local_id=?")
        .run(r.api_key_env ? 1 : 0, r.cloud_provider_env ? 1 : 0, r.model, r.source, lid);
      return lid;
    }
    case "root_turn":
      return recordRootTurn(ctx.db, r.harness, r.native_id, r.root_turn, r.ts, r.cwd, true);
    case "epoch_open": {
      const lid = r.local_id;
      recordRootTurn(ctx.db, r.harness, r.native_id, r.root_turn || `ts:${r.starts_at}`, r.starts_at, null, true);
      const live = () => {
        const s = getShare(ctx, lid);
        return s && s.state !== "stopped" && s.state !== "error" ? s : null;
      };
      const before = live();
      if (!before) return lid;
      // Opened with a binding the server cancelled meanwhile (LIM-2441): the server would refuse the epoch, so the session
      // pauses, as for any loss of its binding, rather than switching, until its person picks a goal. An unread notice that
      // it would keep its goal is no longer true.
      const cancelled = r.pending_id ? cancelledBinding(ctx, lid) : null;
      if (cancelled && cancelled.pending_id === r.pending_id) {
        ctx.db.prepare("UPDATE shares SET state='suspended', suspended_at=? WHERE local_id=? AND state IN ('shared','pending','suspended')").run(nowIso(), lid);
        ctx.db.prepare("DELETE FROM notices WHERE id=?").run(`${lid}/susp_${cancelled.directive_id}`);
        kvSet(ctx.db, `epoch_cancelled:${lid}`, r.epoch_id);
        addNotice(ctx, lid, `susp_cancelled_${r.pending_id}`, pauseNotice(ctx, before.workspace_id, r.goal_id, cancelled.cause));
        renderHot(ctx, lid);
        return lid;
      }
      tx(ctx.db, () => {
        const exists = ctx.db.prepare("SELECT 1 FROM epochs WHERE epoch_id=?").get(r.epoch_id);
        // Read here, under the write lock: a newer version of the goal that another process just stored must not be
        // written over with the one before it.
        const share = live();
        if (exists || !share) return;
        const pending = ctx.db.prepare("SELECT * FROM pending_bindings WHERE local_id=?").get(lid) as { id: string; goal_json: string | null } | undefined;
        ctx.db
          .prepare("INSERT INTO epochs(epoch_id, local_id, workspace_id, goal_id, starts_at, root_turn, cause, origin, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(r.epoch_id, lid, share.workspace_id, r.goal_id, r.starts_at, r.root_turn, r.cause, r.origin ?? null, nowIso());
        // The goal comes from the binding the hook applied; a binding the hook recorded itself (InjectedState.local_binding)
        // may reach this pass before its command did, so otherwise the share's own goal only when it is the same one.
        let goalJson = pending && pending.id === r.pending_id ? pending.goal_json : share.binding_goal === r.goal_id ? share.goal_json : null;
        if (!goalJson && r.goal_id) {
          const g = loadFeed(ctx.home, share.workspace_id)?.goals.find((x) => x.id === r.goal_id);
          goalJson = g ? JSON.stringify(snapshot(g)) : null;
        }
        ctx.db
          .prepare("UPDATE epochs SET limits=? WHERE epoch_id=?")
          .run(goalJson ? JSON.stringify((JSON.parse(goalJson) as GoalSnapshot).limits ?? []) : null, r.epoch_id);
        ctx.db
          .prepare("UPDATE shares SET binding_epoch=?, binding_goal=?, goal_id=?, goal_json=?, state=CASE WHEN state='suspended' THEN 'shared' ELSE state END WHERE local_id=?")
          .run(r.epoch_id, r.goal_id, r.goal_id, goalJson, lid);
        ctx.db.prepare("DELETE FROM pending_bindings WHERE local_id=? AND id=?").run(lid, r.pending_id);
        kvSet(ctx.db, `binding_consumed:${lid}`, r.pending_id);
        enqueue(ctx, lid, "post_epoch", {
          ws: share.workspace_id,
          session_key: share.session_key,
          body: { epoch_id: r.epoch_id, goal_id: r.goal_id, starts_at: r.starts_at, root_turn: r.root_turn, cause: r.cause, origin: r.origin ?? null },
        });
      });
      return lid;
    }
    case "applied": {
      for (const id of r.directive_ids) markApplied(ctx, r.local_id, id, r.ts);
      return r.local_id;
    }
    case "request_answer": {
      const res = answerRequest(ctx, r.local_id, r.request_id, r.answer, r.auto, r.ts, r.pending_id);
      // The agent's own auto-accept loses quietly to an earlier answer; the developer hears why theirs failed.
      if (!res.ok && !r.auto) addNotice(ctx, r.local_id, `ans_${r.request_id}_${Date.parse(r.ts) || 0}`, `Align: ${r.answer === "accepted" ? "accept" : "decline"} failed: ${res.why}.`);
      return r.local_id;
    }
    case "command":
      return applyCommand(ctx, r);
  }
}

export function markApplied(ctx: Ctx, lid: string, directiveId: string, at: string): void {
  const row = ctx.db.prepare("SELECT state FROM directive_sessions WHERE directive_id=? AND local_id=?").get(directiveId, lid) as { state: string } | undefined;
  if (!row || row.state !== "received") return;
  const share = getShare(ctx, lid);
  ctx.db.prepare("UPDATE directive_sessions SET state='applied' WHERE directive_id=? AND local_id=?").run(directiveId, lid);
  if (share) enqueue(ctx, lid, "receipt", { directive_id: directiveId, body: { session_key: share.session_key, state: "applied", at } });
}

function applyCommand(ctx: Ctx, r: Extract<SpoolRecord, { type: "command" }>): string {
  const lid = ensureSession(ctx.db, r.harness, r.native_id, { cwd: r.cwd, ts: r.ts });
  const say = (text: string) => addNotice(ctx, lid, `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, text);
  try {
    if (r.command === "unshare") {
      stopSharing(ctx, lid);
      say("Align: this session stopped sharing. Usage from now on stays on this machine.");
    } else if (r.command === "bind") {
      const share = getShare(ctx, lid);
      if (!share) throw new Error("this session is not shared");
      const goal = r.arg ? resolveGoal(loadFeed(ctx.home, share.workspace_id), r.arg) : null;
      if (goal && !goal.bindable) throw new Error(`you can't share sessions on "${goal.title}": ${whoCanShareOn(goal, loadMe(ctx.home), share.workspace_id)}`);
      // The hook already applied this binding at a prompt (same id): don't queue it a second time, and drop a pending
      // binding recorded before this command, which the developer replaced (N1).
      if (!r.pending_id || kvGet(ctx.db, `binding_consumed:${lid}`) !== r.pending_id) bind(ctx, lid, goal, r.origin ?? null, r.pending_id);
      else ctx.db.prepare("DELETE FROM pending_bindings WHERE local_id=? AND id<>? AND created_at<?").run(lid, r.pending_id, r.ts);
      // A hook that recorded the binding itself already told the user; an older record is confirmed here.
      if (!r.pending_id) say(`Align: from your next prompt this session counts toward ${goal ? `"${goal.title}"` : "no goal (unallocated)"}.`);
    } else if (r.command === "share") {
      const existing = getShare(ctx, lid);
      if (existing && existing.state !== "stopped" && existing.state !== "error") return lid;
      // Signed out: nothing could reach the server, so the share is refused rather than applied and ended at once (N4).
      // A folder rule's share at a session start stays quiet (the hook already said the session stays private).
      if (!signedIn(ctx.home)) {
        if (r.rule_dir) return lid;
        throw new Error("this machine is signed out of Align. Run `align login` in a terminal, then type `::align share` here");
      }
      // Its share ended at a sign-out or a lost workspace, and this sign-in has not read which shares their person
      // stopped on the web: not shared until that is known, whichever way it was asked for (a spooled `::align share`
      // or `::align share --dir`; E2E-AGENT cycle 12 C12-3). A folder rule's share stays quiet.
      if (endedUnread(ctx, lid)) {
        if (r.rule_dir) return lid;
        throw new Error(SHARE_UNREAD_WORDS);
      }
      // Shared before in a workspace: shared again only there, never into another one (the default, a folder rule's),
      // which would file that workspace's work under another (cycle 8).
      const own = existing?.state === "stopped" ? { id: existing.workspace_id, name: existing.workspace_name } : null;
      if (own && r.workspace && r.workspace !== own.id) {
        if (r.rule_dir) return lid;
        throw new Error(otherWorkspaceWords(own.name, resolveWorkspace(ctx.home, r.workspace)?.name ?? r.workspace));
      }
      const ws = resolveWorkspace(ctx.home, own?.id || r.workspace || ctx.config.default_workspace);
      if (!ws && own) {
        if (r.rule_dir) return lid;
        const stopped = !!ctx.db.prepare("SELECT 1 FROM latches WHERE local_id=? AND stopped=1").get(lid);
        throw new Error(outOfReachWords(own.name, lid, stopped || !!ctx.db.prepare("SELECT 1 FROM holds WHERE local_id=? AND held=1").get(lid), stopped));
      }
      if (!ws) throw new Error(r.workspace ? `${r.rule_dir ? "the folder rule's" : "that"} workspace is no longer available on this device` : "no default workspace; run `align share --latest --workspace <name>` in a terminal");
      const goal = r.arg ? resolveGoal(loadFeed(ctx.home, ws.id), r.arg) : null;
      if (goal && !goal.bindable) throw new Error(`you can't share sessions on "${goal.title}": ${whoCanShareOn(goal, loadMe(ctx.home), ws.id)}`);
      // A folder rule never shares again a session its person stopped sharing (or whose history was deleted): only an
      // explicit share does (C6-1).
      if (r.rule_dir && stoppedByPerson(ctx, lid)) {
        ctx.log(`folder rule: session ${lid.slice(0, 8)} was stopped by its person (or its history deleted), so it stays private`);
        return lid;
      }
      // Stopped from its workspace, and its sharing stopped or its history deleted since: the stop holds and it is not
      // shared again (LIM-2441).
      if (stopOutlivesShare(ctx, lid)) throw new Error(STOP_HOLDS_NO_SHARE);
      // Shared before (its history deleted since, too): this share counts from now (C6-1).
      const before = sharedBefore(ctx, lid);
      applyShare(ctx, planShare(ctx, lid, ws, goal, null, before ? "now" : "start", r.origin ?? null, r.epoch_id));
      const previousRule = r.rule_dir && r.signals === undefined
        ? matchRule(readRules(ctx.home), getSession(ctx.db, lid)?.cwd ?? null) : null;
      const named = r.signals ?? (previousRule?.workspace_id === ws.id && previousRule.dir === r.rule_dir && previousRule.created_at <= r.ts && previousRule.signals);
      kvSet(ctx.db, `signals:${lid}`, named ? "1" : "0");
      if (!r.rule_dir) {
        const text = `Align: sharing this session with ${ws.name}${goal ? ` for "${goal.title}"` : ""}, counting from ${before ? "now" : "session start"}.`;
        addShareNotice(ctx, lid, `share_started_${r.ts}`, { e: "started", ws: ws.name, goal: goal?.title ?? null, text });
      }
    }
  } catch (e) {
    say(`Align: ${r.command} failed: ${(e as Error).message}`);
  }
  return lid;
}

// ---------- outbox ----------
/** The server refused a call that must not be dropped (a history deletion, C4-1): it stays queued and is tried again
 *  after `retryMs`, or at once by the developer's next `align delete-history`. */
class KeepQueued extends Error {
  retryMs: number;
  constructor(message: string, retryMs: number) {
    super(message);
    this.retryMs = retryMs;
  }
}

/** How long a refused history deletion waits before it is tried again on its own (a new pairing may be allowed). */
const REFUSED_DELETE_RETRY_MS = 3_600_000;

interface OutboxRow {
  id: number;
  local_id: string;
  kind: string;
  payload: string;
  attempts: number;
  next_at: number;
}

const backoff = (ctx: Ctx, attempts: number) =>
  Math.min(Number(ctx.env.ALIGN_OUTBOX_MAX_BACKOFF_MS || 60_000), 1000 * 2 ** Math.min(attempts, 6)) * (0.75 + Math.random() * 0.5);
const enc = encodeURIComponent;

export async function flushOutbox(ctx: Ctx): Promise<{ sent: number; deferred: number }> {
  const res = { sent: 0, deferred: 0 };
  if (!signedIn(ctx.home)) return res;
  // A share waiting to be sent goes after the directives answer's `ended_sessions` are read: one its person stopped on
  // the web meanwhile is dropped there and told it stays stopped, never sent to be refused (E2E-AGENT cycle 13
  // follow-up). Only then, so a flush with no share to send makes no directives call; every caller (a pass, a command's
  // own flush) reads first.
  if (ctx.db.prepare("SELECT 1 FROM outbox WHERE kind='put_session' AND next_at<=? LIMIT 1").get(Date.now())) await pollDirectives(ctx, () => undefined).catch(() => 0);
  const handled = `kind IN (${LEGACY_OUTBOX_SQL})`;
  const sessions = ctx.db.prepare(`SELECT local_id, MIN(id) AS first FROM outbox WHERE ${handled} GROUP BY local_id ORDER BY first`).all() as { local_id: string }[];
  for (const { local_id } of sessions) {
    for (;;) {
      const item = ctx.db.prepare(`SELECT * FROM outbox WHERE local_id=? AND ${handled} ORDER BY id LIMIT 1`).get(local_id) as unknown as OutboxRow | undefined;
      if (!item) break;
      if (item.next_at > Date.now()) {
        res.deferred++;
        break;
      }
      try {
        await perform(ctx, item);
        ctx.db.prepare("DELETE FROM outbox WHERE id=?").run(item.id);
        res.sent++;
      } catch (e) {
        if (e instanceof SignedOut) return res;
        if (e instanceof KeepQueued) {
          ctx.db.prepare("UPDATE outbox SET attempts=attempts+1, next_at=?, last_error=? WHERE id=?").run(Date.now() + e.retryMs, e.message, item.id);
          res.deferred++;
          break;
        }
        if (e instanceof NetworkError || (e instanceof HttpError && (e.status >= 500 || e.status === 429))) {
          ctx.db.prepare("UPDATE outbox SET attempts=attempts+1, next_at=?, last_error=? WHERE id=?").run(Date.now() + backoff(ctx, item.attempts + 1), String((e as Error).message), item.id);
          res.deferred++;
          break; // keep this session's FIFO order
        }
        ctx.log(`outbox ${item.kind} dropped: ${(e as Error).message}`);
        ctx.db.prepare("DELETE FROM outbox WHERE id=?").run(item.id);
      }
    }
  }
  const signalChanges = ctx.db.prepare("SELECT * FROM sharing_outbox WHERE kind='work_signals_off' AND next_at<=? ORDER BY id").all(Date.now()) as unknown as OutboxRow[];
  for (const item of signalChanges) {
    try {
      await perform(ctx, item);
      ctx.db.prepare("DELETE FROM sharing_outbox WHERE id=?").run(item.id);
      res.sent++;
    } catch (e) {
      if (e instanceof SignedOut) return res;
      ctx.db.prepare("UPDATE sharing_outbox SET attempts=attempts+1, next_at=? WHERE id=?")
        .run(Date.now() + backoff(ctx, item.attempts + 1), item.id);
      res.deferred++;
    }
  }
  return res;
}

/**
 * The body a session or epoch call sends: its local times on the server's clock (never in the future), worked out once
 * and kept in the queued call, so a retry sends the same values (the server answers a repeated epoch with other values
 * 409 epoch_conflict).
 */
async function wireBody(ctx: Ctx, item: OutboxRow, p: any, field: "started_at" | "starts_at", fresh = false): Promise<any> {
  if (p.wire && !fresh) return p.wire;
  // The first time this process sends a time, it measures the server's clock first (one cheap read): a clock that
  // runs slow is never refused, so without this a session's first start would go up on a stale offset (C3-5).
  if (!clockMeasured()) await api(ctx, "GET", "/api/v2/me").catch(() => null);
  const offset = clockOffset(ctx.home);
  p.wire = { ...p.body, [field]: serverIso(p.body[field], offset, true) };
  p.wire_offset = offset;
  ctx.db.prepare("UPDATE outbox SET payload=? WHERE id=?").run(JSON.stringify(p), item.id);
  return p.wire;
}

/** The version of this goal that is in the session's context as its period is sent, by the hooks' own record: null when
 *  its agent was given none (shared from a terminal, or a past session). Without it the server would count the goal's
 *  newest version as told. */
function versionTold(ctx: Ctx, lid: string, goalId: string | null): { in_context?: number | null } {
  if (!goalId) return {};
  const inj = readJson<Partial<InjectedState>>(layout.injected(ctx.home, lid));
  return { in_context: inj?.goal_id === goalId ? (inj.goal_version ?? null) : null };
}

/**
 * The server refused a time as `clock_skew` (this computer's clock runs ahead and Align did not know yet when it put
 * the time on the server's clock): save the offset to its `server_time` (the answer's Date header may already have).
 * True when the call is worth sending again: the offset now differs from the one its times were put on.
 */
async function learnClock(ctx: Ctx, r: Resp, p: any): Promise<boolean> {
  if (r.status !== 400 || r.json?.error !== "clock_skew") return false;
  const offset = Date.parse(String(r.json?.server_time ?? "")) - Date.now();
  if (!Number.isNaN(offset) && Math.abs(offset) >= CLOCK_TOLERANCE_MS && Math.abs(offset - clockOffset(ctx.home)) >= CLOCK_TOLERANCE_MS) {
    await saveClockOffset(ctx, offset);
    ctx.log(`clock: the server refused a time as clock_skew; this computer's clock is ${clockWords(offset)} the server's`);
  }
  return Math.abs(clockOffset(ctx.home) - (Number(p.wire_offset) || 0)) >= CLOCK_TOLERANCE_MS;
}

/** A share the server refused takes back its "sharing this session" notice if the session has not seen it yet, so
 *  the next prompt does not say both. */
function dropShareStarted(ctx: Ctx, lid: string): void {
  ctx.db.prepare("DELETE FROM notices WHERE local_id=? AND id LIKE ?").run(lid, `${lid}/share_started_%`);
}

/** The facts of a notice about the share of `lid` (`e`), with its workspace and goal as the share row has them. */
function shareFacts(ctx: Ctx, lid: string, e: ShareFacts["e"]): ShareFacts {
  const s = getShare(ctx, lid);
  const g = s?.goal_json ? (JSON.parse(s.goal_json) as GoalSnapshot) : null;
  return { e, ws: clean(s?.workspace_name ?? "", 80), goal: g ? clean(g.title, 100) : null };
}

/** The notice of a share the server refused (`text`: why, and what to do): about the share's state, so only the newest
 *  such notice is told. */
function shareErr(ctx: Ctx, lid: string, id: string, text: string): void {
  const s = getShare(ctx, lid);
  addShareNotice(ctx, lid, id, { e: "share_err", ws: s?.workspace_name ?? "", goal: null, text });
}

/** The server refused to count a session toward a goal that is not this person's or their team's: why, and who can change it. */
function refusedGoal(ctx: Ctx, lid: string, goalId: string | null): string {
  const ws = getShare(ctx, lid)?.workspace_id;
  const goal = ws ? loadFeed(ctx.home, ws)?.goals.find((g) => g.id === goalId) : undefined;
  return goal ? `you can't share sessions on "${clean(goal.title, 100)}": ${whoCanShareOn(goal, loadMe(ctx.home), ws!)}` : "you can't share sessions on that goal: only its owner and its team can.";
}

/** Why the server refused a session's share, and what to do, for its notice (N5). */
function shareRefusal(ctx: Ctx, status: number, code: string | null): string {
  const server = loadCredentials(ctx.home)?.server_url || "the Align server";
  if (status === 403) return `Align: sharing failed (${code || status}): this machine may not share sessions in that workspace. This session stays private.`;
  return `Align: sharing failed (${code || status}): the server did not take this session from this machine. If it was shared before from this machine and that sign-in was never revoked, revoke the old device at ${server}/app/devices, then type \`::align share\` here again. This session stays private.`;
}

async function perform(ctx: Ctx, item: OutboxRow): Promise<void> {
  const p = JSON.parse(item.payload);
  const lid = item.local_id;
  const base = p.ws ? `/api/v2/workspaces/${enc(p.ws)}/sessions/${enc(p.session_key)}` : "";
  switch (item.kind) {
    case "work_signals_off": {
      if (kvGet(ctx.db, `signals:${lid}`) === "1") return;
      const r = await api(ctx, "PUT", `${base}/work-signals`, { body: { enabled: false } });
      if (r.status !== 200 && r.status !== 404) throw new HttpError(r.status, r.json?.error ?? null, r.json);
      return;
    }
    case "put_session": {
      if (p.body && typeof p.body === "object" && p.body.enforcement_tier === undefined) {
        const adapter = resolveHotAdapter(typeof p.body.harness === "string" ? p.body.harness : null);
        p.body = {
          ...p.body,
          enforcement_tier: adapter?.capabilities.enforcementTier ?? "hard_fail_closed",
          metering_fidelity: adapter?.capabilities.localMetering ?? "exact_tokens",
          bypasses_pre_tool: adapter ? [...adapter.capabilities.bypassesPreTool] : [],
        };
      }
      let r = await api(ctx, "PUT", base, { body: await wireBody(ctx, item, p, "started_at") });
      if (await learnClock(ctx, r, p)) r = await api(ctx, "PUT", base, { body: await wireBody(ctx, item, p, "started_at", true) });
      if (r.status === 200) {
        const state = r.json?.state === "suspended" ? "suspended" : "shared";
        ctx.db.prepare("UPDATE shares SET state=CASE WHEN state IN ('stopped','error') THEN state ELSE ? END, error=NULL WHERE local_id=?").run(state, lid);
        renderHot(ctx, lid);
        return;
      }
      if (r.status === 409 && r.json?.error === "sharing_stopped") {
        markStopped(ctx, lid);
        notePriorShare(ctx, lid, true);
        ctx.db.prepare("DELETE FROM outbox WHERE local_id=? AND kind IN ('post_epoch')").run(lid);
        // Its sharing was stopped (by the developer, or on the web): the server never shares a stopped session again,
        // whichever of the account's devices asks, so no "revoke the old device" here (C4-8).
        dropShareStarted(ctx, lid);
        // Stopped on the web after the pass read the ended sessions (it reads them before sending a share): the session
        // stays stopped, told as such, never "sharing failed" (E2E-AGENT cycle 13 follow-up).
        addShareNotice(ctx, lid, `share_stopped_${item.id}`, shareFacts(ctx, lid, "share_stopped"));
        renderHot(ctx, lid);
        return;
      }
      if (r.status === 400 && r.json?.error === "clock_skew") {
        ctx.db.prepare("UPDATE shares SET state='error', error=? WHERE local_id=?").run("clock_skew", lid);
        endEpochs(ctx.db, lid, nowIso());
        ctx.db.prepare("DELETE FROM outbox WHERE local_id=? AND kind IN ('post_epoch')").run(lid);
        dropShareStarted(ctx, lid);
        shareErr(ctx, lid, `share_err_${item.id}`, `Align: sharing failed because this computer's clock is off (${String(r.json?.message || "clock_skew").replace(/\.$/, "")}). Set the system clock to update automatically, then type \`::align share\` here again. This session stays private.`);
        renderHot(ctx, lid);
        return;
      }
      if (r.status === 404 || r.status === 403) {
        // Perhaps this machine lost access to the workspace (its person was removed): that ends the share with its own
        // notice. Otherwise say why the server refused it, and what to do.
        if (!(await hasWorkspace(ctx, p.ws))) return;
        ctx.db.prepare("UPDATE shares SET state='error', error=? WHERE local_id=?").run(r.json?.error || `http_${r.status}`, lid);
        endEpochs(ctx.db, lid, nowIso());
        ctx.db.prepare("DELETE FROM outbox WHERE local_id=? AND kind IN ('post_epoch')").run(lid);
        dropShareStarted(ctx, lid);
        shareErr(ctx, lid, `share_err_${item.id}`, shareRefusal(ctx, r.status, r.json?.error ?? null));
        renderHot(ctx, lid);
        return;
      }
      throw new HttpError(r.status, r.json?.error ?? null, r.json);
    }
    case "post_epoch": {
      const post = async (again: boolean) => api(ctx, "POST", `${base}/epochs`, { body: { ...(await wireBody(ctx, item, p, "starts_at", again)), ...versionTold(ctx, lid, p.body.goal_id) } });
      let r = await post(false);
      if (await learnClock(ctx, r, p)) r = await post(true);
      if (r.status === 200) {
        const origin = r.json?.origin ?? null;
        ctx.db.prepare("UPDATE epochs SET synced=1, goal_version_at_start=?, wire_offset=?, origin=? WHERE epoch_id=?")
          .run(r.json?.goal_version_at_start ?? null, Number(p.wire_offset) || 0, origin, p.body.epoch_id);
        if (origin !== (p.body.origin ?? null)) renderHot(ctx, lid);
        return;
      }
      if (r.status === 403 || r.status === 404 || r.status === 409 || r.status === 400) {
        ctx.db.prepare("UPDATE epochs SET synced=-1 WHERE epoch_id=?").run(p.body.epoch_id);
        addNotice(
          ctx,
          lid,
          `epoch_err_${p.body.epoch_id}`,
          r.json?.error === "alignment_required"
            ? `Align: ${refusedGoal(ctx, lid, p.body.goal_id)} Usage for this period stays private.`
            : r.json?.error === "read_only"
              ? "Align: you are a viewer in this workspace, so this session's usage stays private from this turn on. Once you are a member again, type `::align bind <goal>` here to count it again."
              : r.json?.error === "clock_skew"
              ? `Align: the server refused this binding because this computer's clock is off (${String(r.json?.message || "clock_skew").replace(/\.$/, "")}). Set the system clock to update automatically. Usage for this period stays private.`
              : `Align: the server refused this binding (${r.json?.error || r.status}). Usage for this period stays private.`,
        );
        renderHot(ctx, lid);
        return;
      }
      throw new HttpError(r.status, r.json?.error ?? null, r.json);
    }
    case "receipt": {
      const r = await api(ctx, "POST", `/api/v2/directives/${enc(p.directive_id)}/receipts`, { body: { ...p.body, at: serverIso(p.body.at, clockOffset(ctx.home)) } });
      if (r.status === 200) return;
      if (r.status === 404) {
        receiptRefused(ctx, lid, p.directive_id, String(p.body?.state ?? ""), r.json?.error || "not_found");
        return;
      }
      // An answer to a request of a session whose sharing was stopped: the server expired the request then (E2E-AGENT
      // cycle 13). Not sent again; the request reads expired here, and the session hears the answer was not taken.
      if (r.status === 409 && r.json?.error === "request_expired") {
        answerExpired(ctx, lid, p.directive_id, String(p.body?.state ?? ""), r.json?.ended_reason ?? null);
        return;
      }
      throw new HttpError(r.status, r.json?.error ?? null, r.json);
    }
    case "stop_sharing": {
      const r = await api(ctx, "POST", `${base}/stop-sharing`, { body: {} });
      if (r.status === 200 || r.status === 204 || r.status === 404) return;
      throw new HttpError(r.status, r.json?.error ?? null, r.json);
    }
    case "delete_session": {
      const r = await api(ctx, "DELETE", base);
      if (r.status === 204 || r.status === 200) {
        forgetShare(ctx, lid);
        return;
      }
      if (r.status === 410 && r.json?.error === "history_deleted") {
        // Its history is gone on the server already (deleted on the web, say): nothing is left to delete, so the
        // deletion is done here too, and said once (cycle 5).
        forgetShare(ctx, lid);
        kvSet(ctx.db, `history_gone:${lid}`, nowIso());
        ctx.log(`history deletion: the shared history of session ${lid.slice(0, 8)} was already deleted on the server; nothing is left there`);
        return;
      }
      if (r.status === 404 || r.status === 403) {
        // Not deleted: the share and the queued deletion stay, and `align delete-history` says so (C4-1). The server
        // lets any live device of the account that shared it delete its history, so this is a device of another
        // account, one without access to the workspace now, or history that is not there (deleted on the web, say).
        kvSet(ctx.db, `delete_refused:${lid}`, r.json?.error || `http_${r.status}`);
        throw new KeepQueued(`history deletion refused: ${r.status} ${r.json?.error || ""}`.trim(), REFUSED_DELETE_RETRY_MS);
      }
      throw new HttpError(r.status, r.json?.error ?? null, r.json);
    }
    default:
      return;
  }
}

/**
 * The server refused a receipt as not found (the session's share there is gone, or no longer this device's): not resent,
 * but never dropped without a word (E2E-AGENT cycle 12 C12-4). Logged; an answer to a request (`accepted`,
 * `declined`) also marks the request expired here, with why, so `align requests` and `align requests accept|decline`
 * say the server did not take it, and the session hears so at its next prompt.
 */
function receiptRefused(ctx: Ctx, lid: string, directiveId: string, state: string, code: string): void {
  ctx.log(`receipt ${state} for directive ${directiveId} (session ${lid.slice(0, 8)}) refused by the server: ${code}; not sent again`);
  if (state !== "accepted" && state !== "declined") return;
  const row = ctx.db.prepare("SELECT request_id, json FROM goal_requests WHERE directive_id=? AND local_id=?").get(directiveId, lid) as { request_id: string; json: string } | undefined;
  if (!row) return;
  const q = JSON.parse(row.json) as { sender?: { name?: string } } & Record<string, unknown>;
  ctx.db
    .prepare("UPDATE goal_requests SET state='expired', json=? WHERE request_id=? AND local_id=?")
    .run(JSON.stringify({ ...q, expired_reason: "receipt_refused", refused_answer: state, refused_error: code }), row.request_id, lid);
  const who = clean(q.sender?.name, 50) || "the sender";
  addNotice(
    ctx,
    lid,
    `ans_refused_${row.request_id}`,
    `Align: the Align server did not take your answer to ${who}'s request ${requestShortId(row.request_id)} (${code}): this session's share there has ended, so ${who} does not see it.`,
  );
  renderHot(ctx, lid);
}

/** The server refused an answer because the request expired when the session's sharing was stopped (or ended,
 *  `ended`): the request reads expired here with why, and the session is told its answer was not taken. */
function answerExpired(ctx: Ctx, lid: string, directiveId: string, state: string, ended: string | null): void {
  ctx.log(`receipt ${state} for directive ${directiveId} (session ${lid.slice(0, 8)}) refused by the server: request_expired; not sent again`);
  const row = ctx.db.prepare("SELECT request_id, json FROM goal_requests WHERE directive_id=? AND local_id=?").get(directiveId, lid) as { request_id: string; json: string } | undefined;
  if (!row) return;
  const q = JSON.parse(row.json) as { sender?: { name?: string } } & Record<string, unknown>;
  const reason = ended === "device_signed_out" || ended === "member_removed" ? ended : "sharing_stopped";
  ctx.db.prepare("UPDATE goal_requests SET state='expired', json=? WHERE request_id=? AND local_id=?").run(JSON.stringify({ ...q, expired_reason: reason }), row.request_id, lid);
  const who = clean(q.sender?.name, 50) || "the sender";
  const why = reason === "sharing_stopped" ? "this session's sharing was stopped" : "this session's share ended";
  addNotice(ctx, lid, `ans_expired_${row.request_id}`, `Align: ${who}'s request ${requestShortId(row.request_id)} had expired (${why}), so your answer was not taken and ${who} does not see it.`);
  renderHot(ctx, lid);
}

// ---------- settled unfinalized rows ----------
/**
 * Transcript rows that never got a stop_reason (common for subagent transcripts) are billed from the last row seen,
 * as liminal-desktop does, once they have been idle for the settle window.
 */
export function promoteSettled(ctx: Ctx): number {
  const ms = Number(ctx.env.ALIGN_UNFINALIZED_SETTLE_MS || 10 * 60_000);
  const before = new Date(Date.now() - ms).toISOString();
  const r = ctx.db.prepare("UPDATE requests SET finalized=1 WHERE finalized=0 AND updated_at<=?").run(before);
  return Number(r.changes);
}

// ---------- epochs + usage ----------
export function assignEpochs(ctx: Ctx, lid: string): number {
  const share = getShare(ctx, lid);
  const rows = ctx.db.prepare("SELECT request_key, root_turn, ts, created_at FROM requests WHERE local_id=? AND uploaded=0 AND finalized=1 AND epoch_id IS NULL").all(lid) as {
    request_key: string;
    root_turn: string | null;
    ts: string | null;
    created_at: string;
  }[];
  let n = 0;
  const set = ctx.db.prepare("UPDATE requests SET epoch_id=? WHERE request_key=?");
  const withhold = ctx.db.prepare("UPDATE requests SET uploaded=2 WHERE request_key=?");
  for (const r of rows) {
    const e = epochFor(ctx.db, lid, r.root_turn, r.ts || r.created_at);
    if (!e) continue;
    const at = r.ts || r.created_at;
    if (e.synced < 0 || (share?.suspended_at && at >= share.suspended_at && e.starts_at < share.suspended_at)) {
      withhold.run(r.request_key);
      continue;
    }
    set.run(e.epoch_id, r.request_key);
    n++;
  }
  return n;
}

interface UploadRow {
  request_key: string;
  ts: string | null;
  created_at: string;
  epoch_id: string;
  model: string;
  query_source: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_write_unsplit: number;
  basis: string;
  est_list_usd_micros: number | null;
  price_table_version: string;
  source: string;
  epoch_offset: number | null;
}

const MAX_ROWS = 500;
const MAX_BYTES = 256 * 1024;
const MAX_BAD_ROWS = 5;

export async function uploadUsage(ctx: Ctx): Promise<{ uploaded: number; batches: number }> {
  const res = { uploaded: 0, batches: 0 };
  if (!signedIn(ctx.home)) return res;
  const shares = ctx.db.prepare("SELECT local_id, workspace_id, workspace_name, session_key FROM shares WHERE state='shared'").all() as { local_id: string; workspace_id: string; workspace_name: string; session_key: string }[];
  promoteSettled(ctx);
  // Rows go up with their times on the server's clock, on the offset their epoch's start went up on: a clock corrected
  // between recording and sending (an offline machine whose clock ran ahead) keeps each row inside its epoch (C3-5).
  // Epochs sent before that offset was kept use the one known now.
  const offset = clockOffset(ctx.home);
  // Rows refused alone this pass. They are set aside (`uploaded` 2, staying on this machine) only once the same pass has
  // seen the server accept another row of the same session: a server that refuses everything, or everything of one
  // session (a bad deploy), is not evidence about any row.
  const refusedAlone: { lid: string; key: string; status: number }[] = [];
  const accepted = new Set<string>();
  for (const s of shares) {
    assignEpochs(ctx, s.local_id);
    const pendingOutbox = ctx.db.prepare("SELECT 1 FROM outbox WHERE local_id=? AND kind IN ('put_session','post_epoch') LIMIT 1").get(s.local_id);
    if (pendingOutbox) continue;
    // A refusal that names no share-level cause (400, 413, 422...) may be about the rows: the batch is halved until the
    // one row the server refuses goes alone, and that row is left out of the rest of this pass, so it never blocks them.
    let limit = MAX_ROWS;
    const skip: string[] = [];
    for (;;) {
      const rows = ctx.db
        .prepare(
          `SELECT r.*, e.wire_offset AS epoch_offset FROM requests r JOIN epochs e ON e.epoch_id=r.epoch_id
           WHERE r.local_id=? AND r.uploaded=0 AND r.finalized=1 AND e.synced=1${skip.length ? ` AND r.request_key NOT IN (${skip.map(() => "?").join(",")})` : ""}
           ORDER BY COALESCE(r.ts, r.created_at) LIMIT ?`,
        )
        .all(s.local_id, ...skip, limit) as unknown as UploadRow[];
      if (!rows.length) break;
      const wire = rows.map((r) => ({
        request_key: r.request_key,
        ts: serverIso(r.ts || r.created_at, r.epoch_offset ?? offset),
        epoch_id: r.epoch_id,
        model: r.model,
        query_source: r.query_source,
        input: r.input,
        output: r.output,
        cache_read: r.cache_read,
        cache_write_5m: r.cache_write_5m,
        cache_write_1h: r.cache_write_1h,
        cache_write_unsplit: r.cache_write_unsplit,
        basis: r.basis,
        est_list_usd_micros: r.est_list_usd_micros,
        price_table_version: r.price_table_version,
        source: r.source,
      }));
      while (wire.length > 1 && Buffer.byteLength(JSON.stringify({ rows: wire })) > MAX_BYTES) wire.splice(Math.ceil(wire.length / 2));
      let r;
      try {
        r = await api(ctx, "POST", `/api/v2/workspaces/${enc(s.workspace_id)}/sessions/${enc(s.session_key)}/usage`, { body: { rows: wire } });
      } catch (e) {
        if (e instanceof NetworkError) {
          settleRefused(ctx, refusedAlone, accepted);
          return res;
        }
        throw e;
      }
      if (r.status !== 200) {
        if (r.status === 403 || r.status === 404 || r.status === 409) {
          ctx.log(`usage upload refused for ${s.local_id}: ${r.status} ${r.json?.error || ""}`);
          // This machine may have lost access to the workspace: that ends its shares there, with their own notice.
          if ((r.status === 403 || r.status === 404) && !(await hasWorkspace(ctx, s.workspace_id))) break;
          const stopped = r.json?.error === "sharing_stopped";
          if (stopped && r.json?.ended_reason === "member_removed") {
            // Its person was removed (and is back: /me lists the workspace) while this device never saw it: not a stop
            // for good, so it ends as a lost workspace does and `::align share` shares it again (C6-3).
            endShareRemoved(ctx, s.local_id);
          } else if (stopped && r.json?.ended_reason === "device_signed_out") {
            // Ended at a sign-out this machine never saw end it: worded as a sign-out, not as leaving the workspace (C7-5).
            endShareSignedOutByServer(ctx, s.local_id);
          } else if (stopped || r.json?.error === "not_shared" || r.status === 404) {
            // A server that names why (`ended_reason`) says null when its person stopped it (on the web, or on another
            // of their devices): stopped for good, and a folder rule never shares it again (C6-1). An older server
            // doesn't say, so the words stay neutral.
            const byPerson = stopped && r.json && "ended_reason" in r.json && r.json.ended_reason === null;
            if (byPerson) {
              endShareStoppedByPerson(ctx, s.local_id, `upload_refused_${r.status}`);
              break;
            }
            markStopped(ctx, s.local_id);
            // Never silently: the session hears that its sharing ended and that usage now stays here.
            const text = stopped
              ? "Align: the server no longer accepts this session's usage (sharing_stopped), so it stopped sharing here; its usage stays on this machine from now on. If its sharing ended because you left its workspace or were removed and you are a member again, `::align share` here shares it again."
              : `Align: the server no longer accepts this session's usage (${r.json?.error || r.status}), so it stopped sharing; its usage stays on this machine from now on.`;
            addShareNotice(ctx, s.local_id, `upload_refused_${r.status}`, { e: "upload_refused", ws: s.workspace_name, goal: null, text });
            renderHot(ctx, s.local_id);
          }
          break;
        }
        // The server (or the way to it) is down or busy, not the rows: nothing is marked, and the next pass tries again.
        // Logged by status and count only, as every refusal here: never a prompt, reply, file or path.
        if (r.status >= 500 || r.status === 401 || r.status === 408 || r.status === 429) {
          ctx.log(`usage upload for ${s.local_id.slice(0, 8)} answered ${r.status}: ${wire.length} row(s) wait for the next pass`);
          settleRefused(ctx, refusedAlone, accepted);
          return res;
        }
        if (wire.length > 1) {
          limit = Math.ceil(wire.length / 2);
          continue;
        }
        skip.push(wire[0].request_key);
        refusedAlone.push({ lid: s.local_id, key: wire[0].request_key, status: r.status });
        limit = MAX_ROWS;
        // Each row refused alone costs a few calls: past a handful, the rest of this session waits for the next pass.
        if (skip.length >= MAX_BAD_ROWS) {
          ctx.log(`usage upload for ${s.local_id.slice(0, 8)}: ${skip.length} rows refused this pass; the rest wait for the next pass`);
          break;
        }
        continue;
      }
      const keys = wire.map((w) => w.request_key);
      // Rows the server did not store (made while the session was not shared, by its clock: the C5-1 backstop) stay on
      // this machine and count as not shared, as rows withheld here do (cycle 6).
      const refused = new Set(Array.isArray(r.json?.refused) ? (r.json.refused as unknown[]).filter((k): k is string => typeof k === "string") : []);
      if (keys.some((k) => !refused.has(k))) accepted.add(s.local_id);
      tx(ctx.db, () => {
        const mark = ctx.db.prepare("UPDATE requests SET uploaded=? WHERE request_key=?");
        for (const k of keys) mark.run(refused.has(k) ? 2 : 1, k);
        if (refused.size) ctx.log(`usage: the server did not store ${refused.size} row(s) of ${s.local_id.slice(0, 8)} (made while it was not shared); they stay on this machine`);
        ctx.db
          .prepare("UPDATE shares SET accepted=accepted+?, duplicates=duplicates+?, conflicts=conflicts+? WHERE local_id=?")
          .run(Number(r.json?.accepted || 0), Number(r.json?.duplicates || 0), Number(r.json?.conflicts || 0), s.local_id);
      });
      res.uploaded += keys.length;
      res.batches++;
      if (rows.length < limit && keys.length === rows.length) break;
    }
  }
  settleRefused(ctx, refusedAlone, accepted);
  return res;
}

/** Rows refused alone this pass: set aside when the server accepted another row of the same session in it, otherwise
 *  left to wait. Logged by session, status and count only, never a prompt, reply, file or path. */
function settleRefused(ctx: Ctx, rows: { lid: string; key: string; status: number }[], accepted: ReadonlySet<string>): void {
  const groups = new Map<string, { n: number; aside: boolean }>();
  for (const r of rows) {
    const g = `${r.lid.slice(0, 8)} (${r.status})`;
    groups.set(g, { n: (groups.get(g)?.n ?? 0) + 1, aside: accepted.has(r.lid) });
  }
  const aside = rows.filter((r) => accepted.has(r.lid));
  if (aside.length)
    tx(ctx.db, () => {
      const mark = ctx.db.prepare("UPDATE requests SET uploaded=2 WHERE request_key=? AND uploaded=0");
      for (const r of aside) mark.run(r.key);
    });
  for (const [g, { n, aside: set }] of groups)
    ctx.log(
      !set
        ? `usage: the server refused ${n} row(s) of ${g} and accepted none of its rows this pass, so none is set aside; they wait for the next pass`
        : n === 1
          ? `usage: the server refused 1 row of ${g}; it stays on this machine`
          : `usage: the server refused ${n} rows of ${g}; they stay on this machine`,
    );
}

export function outboxDepth(ctx: Ctx): number {
  return (ctx.db.prepare("SELECT (SELECT COUNT(*) FROM outbox) + (SELECT COUNT(*) FROM sharing_outbox) AS n").get() as { n: number }).n;
}

export { localId, getSession, readWorkspaceLaunchPolicy };

/** Persist synced workspace launch policies from cached workspace feeds into `<ALIGN_HOME>/hot/launch-policy.json` (0600). */
export function syncLaunchPolicies(ctx: Ctx, me: MeFile | null): void {
  const policies: Record<string, WorkspaceLaunchPolicy> = {};
  for (const w of me?.workspaces || []) {
    const feed = loadFeed(ctx.home, w.id);
    if (!feed || feed.launch_policy === undefined || feed.launch_policy === null) continue;
    const norm = normalizeWorkspaceLaunchPolicy(feed.launch_policy);
    if (norm) policies[w.id] = norm;
  }
  writeWorkspaceLaunchPolicies(ctx.home, policies, me?.default_workspace ?? null);
}

// ---------- one pass ----------
export interface SyncResult {
  skipped: boolean;
  spooled: number;
  tail: TailResult;
  sent: number;
  uploaded: number;
  directives: number;
  activity?: number;
  steering?: number;
  /** The first time this pass could not reach the server or got a 5xx (null when every call got through). */
  serverError?: string | null;
  /** Devices left to revoke (`align logout` offline, or one `align login` replaced): what this pass did with each. */
  revoked?: RevokeOutcome;
  /** The pass stopped because this machine's pairing changed under it (an `align login` or `align logout` committed):
   *  nothing more went to the server as the device it started as, nor as the new one (C4-2). */
  aborted?: boolean;
}

/** last-sync.json: when the last pass ran, and whether the server could be reached (B5). */
export interface LastSync {
  at: string;
  ms: number;
  pid: number;
  /** Why the server could not be reached in the last pass; absent when it could. */
  error?: string;
  /** Since when passes have failed to reach the server. */
  error_since?: string;
}

/**
 * One sync pass, then return: hook spool, transcript tail (bounded), outbox, directives by cursor, usage upload, goal
 * and asks feeds (conditional GETs), team activity. A lock file keeps concurrent passes (several sessions' hooks) from overlapping.
 */
export async function syncOnce(ctx: Ctx, opts: { tailBudgetMs: number; refreshFeeds?: boolean; waitForLockMs?: number }): Promise<SyncResult> {
  const res: SyncResult = { skipped: false, spooled: 0, tail: { files: 0, bytes: 0, rewrites: 0, events: 0 }, sent: 0, uploaded: 0, directives: 0 };
  const waitUntil = Date.now() + (opts.waitForLockMs ?? 0);
  let unlock = takeLease(ctx, "sync");
  while (!unlock) {
    if (Date.now() >= waitUntil) return { ...res, skipped: true };
    await new Promise((r) => setTimeout(r, 200));
    unlock = takeLease(ctx, "sync");
  }
  const t0 = Date.now();
  ctx.passStartedAt = t0;
  resetServerTrouble();
  // The whole pass is one device's (C4-2): if `align login` or `align logout` commits while it runs, its next call to
  // the server refuses to go on as the new pairing (or none), and the pass stops there.
  const unbind = bindDevice(ctx);
  let localViewsFinished = false;
  /** Stop the pass when the pairing changed under it: steps that swallow their own errors would otherwise go on. */
  const guard = () => {
    if (!stillBound(ctx)) throw new DeviceChanged("pairing changed during the pass");
  };
  try {
    // First what an earlier pass saved and did not get to write out: a stop in it has to hold from now.
    renderDue(ctx);
    // A device this machine signed out of while the server was unreachable is revoked before anything else.
    res.revoked = await revokePending(ctx).catch(() => ({ revoked: [], already: [], pending: [] }));
    pruneContextCost(ctx.home);
    res.spooled += ingestSpool(ctx);
    res.tail = tailAll(ctx, opts.tailBudgetMs);
    res.spooled += ingestSpool(ctx);
    if (!signedIn(ctx.home)) {
      endSharesIfSignedOut(ctx);
      return res;
    }
    guard();
    const refresh = new Set<string>();
    let reach: string[] | null = null;
    res.sent += (await flushOutbox(ctx)).sent;
    guard();
    res.directives = await pollDirectives(ctx, (ws) => refresh.add(ws), (ws) => (reach = ws)).catch(() => 0);
    guard();
    res.sent += (await flushOutbox(ctx)).sent;
    guard();
    res.uploaded = (await uploadUsage(ctx)).uploaded;
    guard();
    res.sent += (await flushOutbox(ctx)).sent;
    guard();
    // Workspaces and grants change rarely; goals can change any time, and a new session reads its envelope from the
    // cached feed, so every pass revalidates the feeds (a 304 when nothing changed).
    let me = loadMe(ctx.home);
    // The directives answer lists the workspaces this device reaches now: when that differs from the cached /me (a
    // workspace given back when an invite was accepted with this device ticked, or one lost), /me is read at once.
    const reached = reach as string[] | null;
    const moved = !!me && !!reached && [...new Set(reached)].sort().join() !== [...new Set(me.workspaces.map((w) => w.id))].sort().join();
    if (opts.refreshFeeds || !me || moved || Date.now() - Number(kvGet(ctx.db, "me_refreshed_at") || 0) >= ctx.config.goals_refresh_ms) {
      kvSet(ctx.db, "me_refreshed_at", String(Date.now()));
      me = await refreshMe(ctx).catch(() => me);
    }
    guard();
    for (const w of me?.workspaces || []) refresh.add(w.id);
    for (const ws of refresh) await refreshFeed(ctx, ws).catch(() => undefined);
    syncLaunchPolicies(ctx, me);
    // Asks between teams (a 304 when nothing changed): read by `align asks`, `align team` and the envelope.
    for (const ws of refresh) await fetchAsks(ctx, ws).catch(() => false);
    guard();
    // Team activity: this machine's in-flight work up, other machines' down (a few hundred bytes when quiet).
    try {
      settleActivity(ctx);
      detectGitEdits(ctx);
    } catch {
      /* best effort */
    }
    // Which goal version each commit was made under (LIM-2510). Receipts go first: the server checks versions by them.
    try {
      collectStamps(ctx);
    } catch (e) {
      ctx.log(`stamps: this pass recorded none: ${(e as Error).name}`);
    }
    res.sent += (await flushOutbox(ctx)).sent;
    guard();
    await uploadStamps(ctx).catch((e) => ctx.log(`stamps: not sent this pass: ${(e as Error).name}`));
    guard();
    res.activity = await uploadActivity(ctx).catch(() => 0);
    guard();
    for (const ws of refresh) await fetchPod(ctx, ws).catch(() => 0);
    res.steering = await uploadSteering(ctx).catch(() => 0);
    guard();
    try { catchUpOtherBuilds(ctx, true); }
    catch (e) { ctx.log(`sync: catching up with another build failed: ${(e as Error).message}`); }
    localViewsFinished = true;
    await refreshSessionBudgets(ctx).catch(() => undefined);
    return res;
  } catch (e) {
    if (!(e instanceof DeviceChanged)) throw e;
    res.aborted = true;
    ctx.log("sync: this machine's pairing changed during the pass (align login or logout); the pass stopped, and the next one goes on as the device signed in now");
    return res;
  } finally {
    unbind();
    // A refresh this pass made was refused (the device was revoked on the web, say): this machine is signed out now, so
    // its shares end in this same pass, as a sign-out the server reported, and the next prompt and deny already say so
    // (E2E-AGENT cycle 12 C12-2). Not when `align logout` or `align login` committed meanwhile: that ended them itself.
    if (!res.aborted) {
      try {
        endSharesIfSignedOut(ctx);
      } catch (e) {
        ctx.log(`sync: ending the shares of this signed-out machine failed: ${(e as Error).message}`);
      }
    }
    // Another build that wrote here since (an older `align` on PATH, the hooks' older copy): every session re-rendered
    // from the state now, an older build's notices read as "changed" (E2E-AGENT cycle 14).
    try {
      if (!localViewsFinished) catchUpOtherBuilds(ctx, true);
    } catch (e) {
      ctx.log(`sync: catching up with another build failed: ${(e as Error).message}`);
    }
    // A call the pairing change cut short (held past its timeout while `align login` or `align logout` committed, say)
    // says nothing about whether the server can be reached: no "could not reach", and last-sync keeps what it said
    // (cycle 7).
    res.serverError = res.aborted ? null : serverTrouble();
    try {
      const at = nowIso();
      const prev = readJson<LastSync>(layout.lastSync(ctx.home));
      const rec: LastSync = { at, ms: Date.now() - t0, pid: process.pid };
      if (res.serverError) {
        rec.error = res.serverError;
        rec.error_since = prev?.error ? prev.error_since || prev.at : at;
        ctx.log(`sync: ${res.serverError}; queued work stays on this machine until a pass gets through`);
      } else if (res.aborted && prev?.error) {
        rec.error = prev.error;
        rec.error_since = prev.error_since || prev.at;
      } else if (prev?.error) ctx.log("sync: the server is reachable again");
      writeJsonAtomic(layout.lastSync(ctx.home), rec);
    } catch {
      /* The analysis pass can still run. */
    } finally {
      unlock();
    }
    if (!res.aborted) {
      res.sent += await runAnalysis(ctx).catch(() => {
        ctx.log("Local analysis will retry at the next sync.");
        return 0;
      });
      // After the limit check, so a question goes out in the pass that found the conflict.
      res.sent += await runQuestions(ctx).catch(() => {
        ctx.log("Questions to goal owners will retry at the next sync.");
        return 0;
      });
      try {
        computeUnsharedDigest(ctx);
      } catch {
        /* The weekly note is best effort. */
      }
    }
  }
}

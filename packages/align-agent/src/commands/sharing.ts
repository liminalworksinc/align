// Session sharing, folder rules, unsharing, history deletion, and goal binding commands.
import fs from "node:fs";
import { shellQuote } from "../adapters/shared/hook-wire.ts";
import { loadCredentials, signedIn } from "../api.ts";
import type { Ctx } from "../context.ts";
import { kvGet, kvSet, nowIso } from "../db.ts";
import { pullEndedSessions } from "../directives.ts";
import { loadFeed, loadMe, refreshMe, resolveWorkspace } from "../goals.ts";
import { saveSuggestionReply, shownGoalSuggestion } from "../hooks/goal-suggestions.ts";
import { endedReason, getShare, stopOutlivesShare } from "../hot.ts";
import {
  applyShare,
  bind,
  deleteHistory,
  deleteRefused,
  endedUnread,
  PAST_MAX_DAYS,
  pastSessions,
  planShare,
  renderPreview,
  SHARE_UNREAD_WORDS,
  sharedBefore,
  stoppedByPerson,
  stopSharing,
} from "../share.ts";
import { RESULTS_PREVIEW, signalsPreview } from "../shared/analysis.ts";
import { gitInfo, manualShareOrigin } from "../shared/anchors.ts";
import { answerCommits, COMMITS_LIMITS, COMMITS_OFF, COMMITS_ON, commitsLine, commitsQuestion, commitsUnanswered } from "../shared/commits-notice.ts";
import { STOP_HOLDS_NO_SHARE } from "../shared/ended.ts";
import { clean, keptHoldsNote, otherWorkspaceWords, outOfReachWords, stoppedForGoodWords, whoCanShareOn } from "../shared/envelope.ts";
import { readJson, removeFile, writeJsonAtomic } from "../shared/fsx.ts";
import { layout } from "../shared/layout.ts";
import { FOLDER_SHARE_SCOPE, matchRule, readRules, realDir, removeRule, setRule } from "../shared/rules.ts";
import { shareCommand, whichWorkspace } from "./choices.ts";
import {
  confirm,
  err,
  goalFor,
  installState,
  needLogin,
  needPerson,
  out,
  pad,
  parseSessionArgs,
  personPresent,
  prepare,
  resolveSession,
  shortTime,
  tryFlush,
  unknownWorkspace,
  UsageError,
} from "./common.ts";

const HARNESS_NAME: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** Whether a person confirming this share is then asked about commits: never with --yes, and never an agent. */
const asksCommits = (yes: boolean): boolean => !yes && personPresent();

/** The notice about commits, asked on its own after a person's share went through, once per workspace on this
 *  computer. Confirming the share never answers it, and no answer leaves it open: nothing is recorded. */
async function askCommits(ctx: Ctx, ws: { id: string; name: string }, yes: boolean): Promise<void> {
  if (!asksCommits(yes) || !commitsUnanswered(ctx.home, ws.id)) return;
  out(COMMITS_LIMITS);
  const accepted = await confirm(commitsQuestion(ws.name), false);
  if (!answerCommits(ctx.home, ws.id, accepted)) return;
  out(accepted ? `${COMMITS_ON} ${ws.name}. \`align data-sharing commits off\` turns it off.` : `${COMMITS_OFF} ${ws.name}. \`align data-sharing commits on\` changes that.`);
}

async function shareDir(ctx: Ctx, folder: string, wsRef: string | undefined, goalRef: string | undefined, yes: boolean, signals = false, pastDays: number | null = null): Promise<void> {
  let ws = resolveWorkspace(ctx.home, wsRef);
  if (!ws) {
    await refreshMe(ctx).catch(() => undefined);
    ws = resolveWorkspace(ctx.home, wsRef);
  }
  if (!ws) throw wsRef ? unknownWorkspace(ctx, wsRef) : new UsageError(whichWorkspace(ctx, undefined, (w) => `align share --dir --workspace ${w} --goal ${goalRef ? shellQuote(goalRef) : '"<title>"'}`));
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new UsageError(`${folder} is not a folder`);
  const dir = gitInfo(realDir(folder))?.toplevel || realDir(folder);
  const goal = await goalFor(ctx, ws, goalRef, (g) => shareCommand(ctx, ws!, g));
  out(`Folder:    ${dir} (stays on this machine)`);
  out(`Workspace: ${ws.name}`);
  out(`Goal:      ${goal ? `${goal.title} (v${goal.version})` : "none (unallocated)"}`);
  out("Every new session started in this folder is shared from its start, in each coding app Align is connected to here except OpenCode.");
  out(`${FOLDER_SHARE_SCOPE} Forks stay private;`);
  out(`\`::align unshare\` in a session stops sharing it from then on. Sessions that are already running are not changed${pastDays === null ? "" : ", apart from the past sessions listed below"}.`);
  out("Sent for each session: the coding app, a hash of the repository, when it started, and which goal it counted toward and when.");
  out("For each model request: the model, its token counts, how it is billed and its estimated list cost.");
  out(`Never sent: prompts, responses, tool input or output${signals ? "" : ", paths, branch names"}.`);
  out(commitsLine(ctx.home, ws.id, ws.name, asksCommits(yes)));
  out(signalsPreview(signals));
  out(RESULTS_PREVIEW);
  const prev = matchRule(readRules(ctx.home), dir);
  if (prev && prev.dir === dir) out(`This replaces the current rule (${prev.workspace_name}${prev.goal_title ? `, "${prev.goal_title}"` : ""}).`);
  const past = pastDays === null ? null : (prepare(ctx), pastSessions(ctx, realDir(folder), pastDays));
  if (past) {
    const n = (h: string) => past.take.filter((s) => s.harness === h).length;
    out(`${past.take.length} session(s) in ${realDir(folder)} from the last ${pastDays} days: ${n("claude-code")} Claude Code, ${n("codex")} Codex`);
    for (const s of past.take) out(`  ${shortTime(s.started_at)}  ${pad(HARNESS_NAME[s.harness] || s.harness, 11)} ${s.local_id.slice(0, 8)}`);
    if (past.already) out(`Skipped ${past.already} that were shared before (an earlier share is never backdated).`);
    if (past.deleted) out(`Skipped ${past.deleted} whose shared history was deleted (on the web or with \`align delete-history\`); \`align share <session>\` shares one again, counting from now, if you want.`);
    if (past.take.length) out("Each is shared from its own start with the fields above; nothing it said is sent.");
  }
  const device = loadCredentials(ctx.home)?.device_id;
  if (!(await confirm(past?.take.length ? "Share this folder and these sessions?" : "Share this folder?", yes))) return out("Not changed. Run again with --yes to confirm.");
  if (!signedIn(ctx.home) || device !== loadCredentials(ctx.home)?.device_id) {
    throw new UsageError("The machine's pairing changed. Run align share again for a new preview.");
  }
  setRule(ctx.home, { dir, workspace_id: ws.id, workspace_name: ws.name, goal_id: goal ? goal.id : null, goal_title: goal ? goal.title : null, signals });
  out(`New sessions in ${dir} will be shared with ${ws.name}${goal ? ` for "${goal.title}"` : ""}${signals ? ", with work signals" : ""}.`);
  await askCommits(ctx, ws, yes);
  if (installState(ctx).hash === "not installed") out("No new session is shared until you run `align install`: it adds Align to the coding apps on this computer.");
  if (!past?.take.length) return;
  const epochs: string[] = [];
  for (const s of past.take) {
    const plan = planShare(ctx, s.local_id, ws, goal, null, "start", "past_import");
    applyShare(ctx, plan);
    kvSet(ctx.db, `signals:${s.local_id}`, signals ? "1" : "0");
    epochs.push(plan.epoch_body.epoch_id);
  }
  await tryFlush(ctx);
  const state = (id: string) => (ctx.db.prepare("SELECT synced FROM epochs WHERE epoch_id=?").get(id) as { synced: number } | undefined)?.synced ?? 0;
  const ok = epochs.filter((e) => state(e) === 1).length;
  const refused = epochs.filter((e) => state(e) < 0).length;
  const queued = epochs.length - ok - refused;
  out(`Shared ${ok} past session(s) from their start.`);
  if (refused) out(`${refused} refused by the server: it already holds that session's history from a later start, so it is not backdated. Skipped.`);
  if (queued) out(`${queued} queued (offline); the next sync retries.`);
}

export async function cmdShare(ctx: Ctx, argv: string[]): Promise<void> {
  const { values, positionals } = parseSessionArgs(ctx, "share", argv, {
    latest: { type: "boolean" },
    cwd: { type: "string" },
    dir: { type: "boolean" },
    workspace: { type: "string" },
    goal: { type: "string" },
    alias: { type: "string" },
    from: { type: "string" },
    signals: { type: "boolean" },
    past: { type: "string" },
    yes: { type: "boolean", short: "y" },
  });
  if (values.signals) needPerson("Work signals");
  await needLogin(ctx);
  let past: number | null = null;
  if (values.past !== undefined) {
    if (!values.dir) throw new UsageError("--past needs --dir <folder>");
    past = Number(values.past);
    if (!/^\d+$/.test(values.past) || past < 1 || past > PAST_MAX_DAYS) throw new UsageError(`--past takes a number of days from 1 to ${PAST_MAX_DAYS}`);
  }
  if (values.dir) return await shareDir(ctx, positionals[0] || process.cwd(), values.workspace, values.goal, !!values.yes, !!values.signals, past);
  prepare(ctx);
  const from = (values.from || "start") as "start" | "now";
  if (from !== "start" && from !== "now") throw new UsageError("--from must be start or now");
  let ws = resolveWorkspace(ctx.home, values.workspace);
  if (!ws) {
    await refreshMe(ctx).catch(() => undefined);
    ws = resolveWorkspace(ctx.home, values.workspace);
  }
  if (!ws && values.workspace) throw unknownWorkspace(ctx, values.workspace);
  const session = resolveSession(ctx, positionals[0], { latest: values.latest, cwd: values.cwd === undefined ? null : values.cwd || process.cwd() });
  if (endedUnread(ctx, session.local_id)) {
    await pullEndedSessions(ctx).catch(() => 0);
    if (endedUnread(ctx, session.local_id)) {
      err(`align: session ${session.local_id.slice(0, 8)} was not shared: ${SHARE_UNREAD_WORDS} with \`align share\`.`);
      process.exitCode = 1;
      return;
    }
  }
  const share = getShare(ctx, session.local_id);
  if (share && (share.state === "shared" || share.state === "pending" || share.state === "suspended")) throw new UsageError(`session is already ${share.state} with ${share.workspace_name}`);
  const own = share?.state === "stopped" ? share : null;
  if (own && !values.workspace) ws = resolveWorkspace(ctx.home, own.workspace_id);
  if (own && ws?.id !== own.workspace_id) {
    const stopped = !!ctx.db.prepare("SELECT 1 FROM latches WHERE local_id=? AND stopped=1").get(own.local_id);
    const latched = stopped || !!ctx.db.prepare("SELECT 1 FROM holds WHERE local_id=? AND held=1").get(own.local_id);
    const why = ws && resolveWorkspace(ctx.home, own.workspace_id) ? otherWorkspaceWords(own.workspace_name, ws.name) : outOfReachWords(own.workspace_name, own.local_id, latched, stopped);
    err(`align: session ${session.local_id.slice(0, 8)} was not shared: ${why}`);
    process.exitCode = 1;
    return;
  }
  if (!ws) throw values.workspace ? unknownWorkspace(ctx, values.workspace) : new UsageError(whichWorkspace(ctx, undefined));
  if (stopOutlivesShare(ctx, session.local_id)) {
    err(`align: session ${session.local_id.slice(0, 8)} was not shared: ${STOP_HOLDS_NO_SHARE}`);
    process.exitCode = 1;
    return;
  }
  if (share?.state === "stopped" && stoppedByPerson(ctx, session.local_id) && (endedReason(share) ?? "sharing_ended") === "sharing_ended" && ws.id === share.workspace_id) {
    err(`align: session ${session.local_id.slice(0, 8)} was not shared: ${stoppedForGoodWords(session.local_id, "run `align share` again")}`);
    process.exitCode = 1;
    return;
  }
  const goal = await goalFor(ctx, ws, values.goal);
  const effectiveFrom = from === "start" && sharedBefore(ctx, session.local_id) ? "now" : from;
  const offered = shownGoalSuggestion(ctx.home, session.local_id, "initial", loadFeed(ctx.home, ws.id), null);
  const suggested = offered?.goals.some((g) => g.id === goal?.id) ? offered.suggestion.origin : null;
  const origin = suggested ?? manualShareOrigin(ctx.home, session.local_id, ws.id, goal?.id);
  const plan = planShare(ctx, session.local_id, ws, goal, values.alias ?? null, effectiveFrom, origin);
  out(renderPreview(plan, commitsLine(ctx.home, ws.id, ws.name, asksCommits(!!values.yes))));
  out(signalsPreview(!!values.signals));
  out(RESULTS_PREVIEW);
  if (effectiveFrom !== from) out("This session was shared before, so this share counts from now.");
  const previewPath = layout.suggestionSharePreview(ctx.home, session.local_id) + ".cli";
  const device = loadCredentials(ctx.home)?.device_id;
  const scope = JSON.stringify([device, ws.id, ws.name, goal?.id, goal?.version, goal?.title, effectiveFrom,
    values.alias ?? null, !!values.signals, offered?.suggestion ?? null]);
  const pending = readJson<{ scope: string; expires: number }>(previewPath);
  const hookPreview = readJson<{ choice?: { suggestion?: unknown } } | true>(layout.suggestionSharePreview(ctx.home, session.local_id));
  const needsPreview = !!pending || !!readJson(layout.suggestionSeen(ctx.home, session.local_id, "initial"))
    || hookPreview === true || !!hookPreview?.choice?.suggestion;
  if (values.yes && needsPreview && (pending?.scope !== scope || pending.expires < Date.now())) {
    throw new UsageError("Review the current sharing preview before running again with --yes.");
  }
  if (!(await confirm("Share this session?", !!values.yes))) {
    if (needsPreview) writeJsonAtomic(previewPath, { scope, expires: Date.now() + 600_000 });
    out("Not shared. Run again with --yes to confirm.");
    return;
  }
  if (!signedIn(ctx.home) || device !== loadCredentials(ctx.home)?.device_id) {
    throw new UsageError("The machine's pairing changed. Run align share again for a new preview.");
  }
  if (offered) {
    const feed = loadFeed(ctx.home, ws.id);
    const current = shownGoalSuggestion(ctx.home, session.local_id, "initial", feed, null);
    const selected = goal ? feed?.goals.find((entry) => entry.id === goal.id && entry.bindable && entry.status === "active") : null;
    if (JSON.stringify(current?.suggestion) !== JSON.stringify(offered.suggestion) ||
      (goal && (selected?.version !== goal.version || selected.title !== goal.title))) {
      throw new UsageError("The goal suggestion changed. Run `align share` again for a new preview.");
    }
  }
  if (pending) removeFile(previewPath);
  applyShare(ctx, plan);
  if (offered) saveSuggestionReply(ctx.home, session.local_id, "initial", suggested ? "accepted" : "changed", goal?.id ?? null, nowIso());
  kvSet(ctx.db, `signals:${session.local_id}`, values.signals ? "1" : "0");
  await tryFlush(ctx);
  const after = getShare(ctx, session.local_id);
  if (after?.state === "error" || after?.state === "stopped") {
    const notice = ctx.db.prepare("SELECT text FROM notices WHERE local_id=? AND id LIKE ? ORDER BY created_at DESC LIMIT 1").get(session.local_id, `${session.local_id}/share_err_%`) as { text: string } | undefined;
    const why = notice ? notice.text.replace(/^Align: /, "") : `the server refused it (${after.error || after.state}). This session stays private.`;
    err(`align: session ${session.local_id.slice(0, 8)} was not shared: ${why}`);
    process.exitCode = 1;
    return;
  }
  out(`Session ${session.local_id.slice(0, 8)} is ${after?.state === "pending" ? "queued to share (offline; the next sync retries)" : after?.state}.`);
  await askCommits(ctx, ws, !!values.yes);
}

export async function cmdRules(ctx: Ctx): Promise<void> {
  const rules = readRules(ctx.home);
  if (!rules.length) return out("No folder rules. Every session is private until you share it.");
  for (const r of rules) {
    const feed = r.goal_id ? loadFeed(ctx.home, r.workspace_id) : null;
    const goal = r.goal_id ? feed?.goals.find((g) => g.id === r.goal_id) : undefined;
    const title = goal?.title || r.goal_title;
    out(`${r.dir}  ->  ${r.workspace_name}${title ? ` / ${title}` : " / no goal"}  (since ${r.created_at.slice(0, 10)}${r.signals ? ", work signals on" : ""}${r.worktrees ? "" : ", git worktrees elsewhere stay private"})`);
    if (goal && !goal.bindable) {
      out(
        `  warning: you can't share sessions on "${clean(goal.title, 100)}": ${whoCanShareOn(goal, loadMe(ctx.home), r.workspace_id)} New sessions in this folder stay private${goal.status === "active" ? " until then" : ""} (goals as of ${feed?.fetched_at ? shortTime(feed.fetched_at) : "the last refresh"}). \`align share --dir "${r.dir}" --workspace "${clean(r.workspace_name, 80)}" --goal <goal>\` points the rule at another goal.`,
      );
    }
  }
}

export async function cmdStopSharing(ctx: Ctx, argv: string[], cmdName = "stop-sharing"): Promise<void> {
  const { values: dv, positionals: dp } = parseSessionArgs(ctx, cmdName, argv, { dir: { type: "boolean" } });
  if (dv.dir) {
    const removed = removeRule(ctx.home, dp[0] || process.cwd());
    return out(removed ? `New sessions in ${removed.dir} are private again. Already shared sessions keep sharing until you stop them.` : "No folder rule covers that folder.");
  }
  const { positionals } = parseSessionArgs(ctx, cmdName, argv, {});
  prepare(ctx);
  const s = resolveSession(ctx, positionals[0]);
  const stop = !!ctx.db.prepare("SELECT 1 FROM latches WHERE local_id=? AND stopped=1").get(s.local_id);
  const held = (ctx.db.prepare("SELECT json FROM holds WHERE local_id=? AND held=1 ORDER BY seq").all(s.local_id) as { json: string }[]).map((h) => `"${clean((JSON.parse(h.json) as { goal_title: string }).goal_title, 80)}"`);
  stopSharing(ctx, s.local_id);
  await tryFlush(ctx);
  out("Stopped sharing. Future usage stays on this machine. Already shared history stays until you run `align delete-history`.");
  const lifted = held.length ? `the hold on ${held.length > 1 ? `${held.slice(0, -1).join(", ")} and ${held[held.length - 1]}` : held[0]}` : "";
  if (stop) {
    out(
      `Session ${s.local_id.slice(0, 8)} stays stopped: it was stopped from its Align workspace, and that stop holds after sharing stops. Its tools stay blocked; a new session is not stopped.${lifted ? ` ${lifted.charAt(0).toUpperCase()}${lifted.slice(1)} no longer ${held.length > 1 ? "apply" : "applies"}.` : ""}`,
    );
  } else if (lifted) out(`Its tools are unblocked now: ${lifted} no longer ${held.length > 1 ? "apply" : "applies"} to session ${s.local_id.slice(0, 8)}.`);
}

export async function cmdDeleteHistory(ctx: Ctx, argv: string[]): Promise<void> {
  const { values, positionals } = parseSessionArgs(ctx, "delete-history", argv, { yes: { type: "boolean", short: "y" } });
  prepare(ctx);
  const s = resolveSession(ctx, positionals[0]);
  out("This hard-deletes this session's shared usage and epochs on the server. Goal and workspace totals will change. Local metering is kept.");
  if (!(await confirm("Delete the shared history?", !!values.yes))) return out("Nothing deleted. Run again with --yes to confirm.");
  deleteHistory(ctx, s.local_id);
  await tryFlush(ctx);
  if (!getShare(ctx, s.local_id)) {
    const gone = kvGet(ctx.db, `history_gone:${s.local_id}`);
    if (gone) ctx.db.prepare("DELETE FROM kv WHERE key=?").run(`history_gone:${s.local_id}`);
    return out(gone ? "This session's shared history was already deleted on the server (on the web, say); nothing is left there. Nothing more is queued." : "Shared history deleted.");
  }
  const refused = deleteRefused(ctx, s.local_id);
  if (!refused) return out(signedIn(ctx.home) ? "Deletion queued; the next sync retries when online." : "Deletion queued; it is sent once you run `align login` (the next sync after that retries it).");
  const share = getShare(ctx, s.local_id)!;
  const server = loadCredentials(ctx.home)?.server_url || ctx.config.server_url;
  err(
    `align: the shared history of session ${s.local_id.slice(0, 8)} was not deleted: the server refused (${refused}). Only the account that shared it can delete it, from a device that still has access to ${clean(share.workspace_name, 80)}; if it was deleted on the web already, nothing is left there. The deletion stays queued here and is tried again; you can also delete it on the web at ${server}/app/w/${share.workspace_id}/sessions.`,
  );
  process.exitCode = 1;
}

export async function cmdBind(ctx: Ctx, argv: string[]): Promise<void> {
  const { values, positionals } = parseSessionArgs(ctx, "bind", argv, { goal: { type: "string" }, yes: { type: "boolean", short: "y" } });
  prepare(ctx);
  const s = resolveSession(ctx, positionals[0]);
  const share = getShare(ctx, s.local_id);
  if (!share) throw new UsageError("session is not shared; run `align share` first");
  const goal = await goalFor(ctx, { id: share.workspace_id, name: share.workspace_name }, values.goal);
  const offered = shownGoalSuggestion(ctx.home, s.local_id, "move", loadFeed(ctx.home, share.workspace_id), share.binding_goal);
  const suggested = offered?.goals.some((g) => g.id === goal?.id) ? offered.suggestion.origin : null;
  const hookPreview = layout.suggestionBindPreview(ctx.home, s.local_id);
  const file = hookPreview + ".cli";
  const pending = readJson<{ scope: string; at: number }>(file);
  if (values.yes || pending || readJson(hookPreview) || readJson(layout.suggestionSeen(ctx.home, s.local_id, "move"))) {
    const device = loadCredentials(ctx.home)?.device_id;
    if (!device || !signedIn(ctx.home)) throw new UsageError("Sign in on this machine before changing the goal.");
    const scope = JSON.stringify([device, share.workspace_id, share.session_key, share.binding_goal, goal?.id, goal?.version,
      goal?.title, offered?.suggestion ?? null]);
    const age = pending ? Date.now() - pending.at : -1;
    out(`Binding preview for this session in ${share.workspace_name}. It will count toward ${goal ? `"${goal.title}"` : "no goal"} from the next prompt.`);
    if (values.yes && (pending?.scope !== scope || !(age >= 0 && age < 600_000))) {
      throw new UsageError("Review the current binding preview before running again with --yes.");
    }
    if (!(await confirm("Change the session's goal?", !!values.yes))) {
      writeJsonAtomic(file, { scope, at: Date.now() });
      return out("Goal unchanged. Run again with --yes to confirm.");
    }
    const latest = getShare(ctx, s.local_id);
    const cached = loadFeed(ctx.home, share.workspace_id);
    const current = shownGoalSuggestion(ctx.home, s.local_id, "move", cached, latest?.binding_goal ?? null);
    const selected = goal ? cached?.goals.find((entry) => entry.id === goal.id && entry.bindable && entry.status === "active") : null;
    if (!signedIn(ctx.home) || loadCredentials(ctx.home)?.device_id !== device || !latest
      || latest.session_key !== share.session_key || latest.binding_goal !== share.binding_goal
      || JSON.stringify(current?.suggestion) !== JSON.stringify(offered?.suggestion)
      || (goal && (selected?.version !== goal.version || selected.title !== goal.title))) {
      throw new UsageError("The binding changed. Run align bind again for a new preview.");
    }
    if (pending) removeFile(file);
  }
  bind(ctx, s.local_id, goal, suggested ?? "hand");
  if (offered) saveSuggestionReply(ctx.home, s.local_id, "move", suggested ? "accepted" : "changed", goal?.id ?? null, nowIso());
  const kept = (ctx.db.prepare("SELECT goal_id, json FROM holds WHERE local_id=? AND held=1 ORDER BY seq").all(s.local_id) as { goal_id: string; json: string }[])
    .filter((h) => h.goal_id !== goal?.id)
    .map((h) => (JSON.parse(h.json) as { goal_title: string }).goal_title);
  out(`Binding to ${goal ? `"${goal.title}"` : "no goal"} takes effect at the session's next prompt.${keptHoldsNote(kept)}`);
}

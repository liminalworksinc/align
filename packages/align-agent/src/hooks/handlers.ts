import { HOT_ADAPTERS } from "../adapters/hot.ts";
import { shellWord } from "../adapters/shared/hook-wire.ts";
import { invalidatePastOffer, suggestionsQuiet } from "../shared/goal-suggestions.ts";
import { takeGoalSuggestion } from "./goal-suggestions.ts";
import type { AnalysisTurn } from "../shared/analysis.ts";
import { analysisNoticeCounts, analysisNoticeSeen, finishTurn, queueTurn, rememberNotice, rememberTurn, takeAnalysisNotice } from "./analysis.ts";
// Hook handlers for Claude Code and Codex. Hook-safe: imports only node:fs, node:path, node:crypto (via shared/*).
// They read local files only (hot/, injected/, latch/, feeds/, drift/, me.json, config.json), never the network or
// credentials. The one transcript read is the Stop hook's local drift check (D5), which keeps no reply text.
import fs from "node:fs";
import { countOutput } from "../shared/context-cost.ts";
import path from "node:path";
import { gitInfo, matchAnchors } from "../shared/anchors.ts";
import {
  clean,
  collisionsReason,
  crossNote,
  endSentence,
  goalNote,
  holdReason,
  LIMIT_WORDS,
  limitsSeen,
  measuresSeen,
  nameInCommand,
  renderAsksDelta,
  renderAsksGone,
  renderFollowedAsksEnded,
  renderCard,
  renderContextDelta,
  renderEnvelope,
  quoted,
  boundContextNote,
  siblingChangeNote,
  requestAnswerLine,
  requestContext,
  requestNotice,
  requestWithdrawnNotice,
  SAFE_REQUESTS,
  whoCanShareOn,
  type DeltaKind,
  type GoalSeen,
} from "../shared/envelope.ts";
import { readAsks, teamAsks } from "../shared/asks.ts";
import { crossingDigest, exampleCrossings, lastReply } from "../shared/drift.ts";
import { feedHold, feedHoldReason } from "../shared/feedhold.ts";
import { endedWhyWords, latchWayOut, noneTold, SHARE_CHANGED, shareNotice, shareRetell, toldSituation, type ReleaseReaches, type ShareAgain, type ShareFacts, type ShareTold } from "../shared/ended.ts";
import { contextGoals } from "../shared/goaltree.ts";
import { diskFull, randomId, readJson, readJsonStrict, removeFile, writeJsonAtomic } from "../shared/fsx.ts";
import { commitCounts, COMMITS_ASK, commitsUnanswered } from "../shared/commits-notice.ts";
import { layout, localId, spoolWrite } from "../shared/layout.ts";
import { isShareStateNotice, noticeKind, resumedButHeld } from "../shared/notices.ts";
import { byWorktree, matchRule, readRules, realDir, ruleWithoutWorktree } from "../shared/rules.ts";
import { queueSteering, steeringLine, unsharedNote, type UnsharedDigest } from "../shared/steering.ts";
import { budgetNotes, claimBudgetNotes } from "../shared/budget-notes.ts";
import type { DriftFile, FeedFile, GoalSnapshot, Harness, HoldLatch, HotRequest, HotState, InjectedState, Latch, MeFile, ShareState, TeamAsks } from "../shared/types.ts";
import { collisions, commitSubject, crossOverlap, display, editedPaths, liveGoalId, rawActs, readPaths, record, shellWrites, siblingChanges, siblingNews, activityHot, type Act, type StartingShare } from "./siblings.ts";
import { changedSince, changedSinceToolStart, COMMIT, commitMade, commitVerdict, expectations, explainer, reflogMark, settle, shows, type SettleBy } from "./evidence.ts";
import { markPrivate } from "./private.ts";
import { sendSoon, telling, whenSettled, whenTold } from "./delivery.ts";
import {
  commandUncounted,
  driftOn,
  feedFor,
  feedGoal,
  feeds,
  heldContext,
  heldNote,
  nextBinding,
  readHot,
  readInjected,
  requestState,
  writeInjected,
} from "./chat-commands.ts";

export { commandUncounted };

export interface HookInput {
  session_id?: string;
  prompt_id?: string;
  turn_id?: string;
  transcript_path?: string | null;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  /** The harness's id for one tool call, the same at PreToolUse and PostToolUse. */
  tool_use_id?: string;
  model?: string;
  /** Set when a tool event fires inside a Claude Code subagent. */
  agent_id?: string;
  /** Stop: the turn's final reply, when the harness passes it (else it is read from the local transcript). */
  last_assistant_message?: string;
}

export type HookOutput = Record<string, unknown> | null;

function markInjected(inj: InjectedState, goal: GoalSnapshot | null, shareState: InjectedState["share_state"]): void {
  inj.goal_id = goal ? goal.id : null;
  inj.goal_version = goal ? goal.version : null;
  inj.goal_status = goal ? goal.status : null;
  inj.share_state = shareState;
  inj.title_seen = goal?.title;
  inj.limits_seen = limitsSeen(goal);
  if (goal) inj.context_measures = { ...(inj.context_measures || {}), [goal.id]: measuresSeen(goal) };
}

/** The bound goal's title, limits and measures last put into this session's context: what a new version is told against. */
const goalSeen = (inj: InjectedState, goal: GoalSnapshot | null): GoalSeen => ({ title: inj.title_seen, limits: inj.limits_seen, measures: goal && inj.goal_id === goal.id ? inj.context_measures?.[goal.id] : undefined });

/** The accepted asks put into context with an envelope; a fresh envelope replaces whatever context held before. */
function markAsks(inj: InjectedState, ta: TeamAsks | null): void {
  inj.asks_seen = ta ? { team_id: ta.team.id, team_name: ta.team.name, ids: ta.asks.map((a) => a.id), member: ta.member !== false } : undefined;
}

/**
 * The session no longer follows the goal of a team the person is not in (its approved alignment ended, or the session
 * moved to another goal or stopped counting), while that team's accepted asks are in its context: told once that they no
 * longer apply to it, honestly (not closed, and never "you are no longer in this team"; E2E acycle1 A1-cross-3).
 */
function followedAsksEnded(home: string, ws: string, inj: InjectedState, goal: GoalSnapshot | null): string | null {
  const seen = inj.asks_seen;
  if (!seen || seen.member !== false || !seen.ids.length) return null;
  const team = goal ? readJson<FeedFile>(layout.feed(home, ws))?.goals?.find((g) => g.id === goal.id)?.team?.id : null;
  if (team === seen.team_id) return null;
  inj.asks_seen = undefined;
  return renderFollowedAsksEnded(seen.team_name || "");
}

/**
 * The accepted asks of the bound goal's team changed since they were last put into context (D3): one short note, once.
 * Nothing when the goal has no team or the asks feed has not been fetched yet.
 */
function asksNote(home: string, ws: string, goalId: string, inj: InjectedState): string | null {
  const ta = teamAsks(home, ws, goalId);
  if (!ta) return null;
  const seen = inj.asks_seen && inj.asks_seen.team_id === ta.team.id ? inj.asks_seen : null;
  const prev = seen ? seen.ids : [];
  const ids = ta.asks.map((a) => a.id);
  const added = ta.asks.filter((a) => !prev.includes(a.id));
  // Gone from the accepted ones, not merely pushed past the first five by newer ones.
  const gone = prev.filter((id) => !ids.includes(id) && !(ta.accepted_ids || ids).includes(id));
  const member = ta.member !== false;
  inj.asks_seen = { team_id: ta.team.id, team_name: ta.team.name, ids, member };
  // Closed (done, reopened, withdrawn): the feed still holds it in another state. An ask the feed no longer holds is
  // closed too, unless the person was in the team and no longer is: then the feed dropped the team's asks, which is not
  // the same as closing them (C3-10). A session that follows a goal of a team the person was never in (an approved
  // alignment) gets that team's accepted asks only while they are accepted, so for it a missing one closed (E2E acycle1
  // A1-cross-3).
  const feed = readAsks(home, ws);
  const inFeed = new Map((feed?.asks || []).map((a) => [a.id, a.state]));
  const left = !member && seen?.member !== false;
  const closed = gone.filter((id) => inFeed.has(id) || !left).length;
  if (gone.length && !closed && !added.length) return renderAsksGone(ta);
  return added.length || closed ? renderAsksDelta(ta, added, closed) : null;
}

/** A drift notice names at most this many limits; the rest wait for the next prompt (still pending, not latched). */
export const DRIFT_PER_PROMPT = 3;
/** A limit is named in at most this many drift notices per session, so a noisy limit can't nag. */
export const DRIFT_PER_LIMIT = 3;

/**
 * A drift notice the Stop hook left for this session: shown to the user, never to the model. It names every limit it
 * covers (up to `DRIFT_PER_PROMPT`; the rest stay pending for the next prompt), and latches only what it named: the
 * digests of the crossing sentences it was about, and one notice toward each limit's per-session cap. A false alarm
 * therefore never silences a later, different crossing of the same limit (E2E acycle2 A2-cross-1, A2-cross-4).
 */
function takeDrift(home: string, lid: string, hot: HotState | null, inj: InjectedState): string | null {
  const file = readJson<DriftFile>(layout.drift(home, lid));
  if (!file || readJson<MeFile>(layout.me(home))?.signed_out) return null;
  if (hot?.share?.state !== "shared" || !Array.isArray(file.items)) {
    removeFile(layout.drift(home, lid));
    return null;
  }
  delete inj.drift_shown;
  const count = inj.drift_count || {};
  const seen = new Set([...(inj.drift_seen || []), ...analysisNoticeSeen(home, lid)]);
  const analysisCounts = analysisNoticeCounts(home, lid);
  const items = file.items.map((item) => ({
    ...item,
    digests: (item.digests || []).filter((digest) => !!item.turns?.[digest]?.root),
  })).filter((i) => (count[i.limit_id] || 0) + (analysisCounts[i.limit_id] || 0) < DRIFT_PER_LIMIT && i.digests.some((d) => !seen.has(`${i.limit_id}:${d}`)));
  if (!items.length) {
    removeFile(layout.drift(home, lid));
    return null;
  }
  const named = items.slice(0, DRIFT_PER_PROMPT);
  const later = items.slice(DRIFT_PER_PROMPT);
  const notice = named.flatMap((i) => {
    count[i.limit_id] = (count[i.limit_id] || 0) + 1;
    return (i.digests || []).flatMap((digest) => {
      const key = `${i.limit_id}:${digest}`;
      const fresh = !seen.has(key);
      seen.add(key);
      const turn = i.turns?.[digest];
      if (!fresh || !turn) return [];
      const id = crossingDigest(i.limit_id, JSON.stringify([lid, turn.root, turn.version, digest]));
      return [{ id, ...turn, limit: i.limit_id, digest }];
    });
  });
  whenTold(() => {
    if (later.length) writeJsonAtomic(layout.drift(home, lid), { ...file, items: later });
    else removeFile(layout.drift(home, lid));
    rememberNotice(home, lid, notice);
  });
  inj.drift_count = count;
  inj.drift_seen = [...seen];
  delete inj.drift_shown;
  const quote = (i: DriftFile["items"][number]) => `${LIMIT_WORDS[i.type] ?? "Must"} ${quoted(i.text, 160)} (${i.limit_id})`;
  const what = named.length === 1 ? `a limit on goal ${quoted(file.goal_title, 80)}: ${quote(named[0])}` : `${named.length} limits on goal ${quoted(file.goal_title, 80)}: ${named.map(quote).join("; ")}`;
  const feedback = notice.length ? " Type `::align drift wrong` to mark this notice as a false alarm, or add a limit id to mark one." : "";
  return `${endSentence(`Align: the agent's last reply may conflict with ${what}`)} The reply check ran on this machine. The reply stays here.${feedback} \`align config drift off\` turns it off.`;
}

function sameAsInjected(inj: InjectedState, goal: GoalSnapshot | null, shareState: string): boolean {
  if (inj.share_state !== shareState) return false;
  if (!goal) return inj.goal_id === null;
  return inj.goal_id === goal.id && inj.goal_version === goal.version && inj.goal_status === goal.status;
}

/** The directives that being told the session's goal as it is now confirms. A move to another goal is not among them: it
 *  is made, and told, at the next prompt. */
const goalTold = (hot: HotState): string[] => hot.pending_directives.filter((id) => id !== hot.pending_binding?.directive_id);

/** Spool `applied` for directives whose effect is in context once this hook's output is out, once each. */
function reportApplied(home: string, lid: string, inj: InjectedState, ids: (string | null | undefined)[]): void {
  const fresh = [...new Set(ids.filter((x): x is string => !!x && !inj.applied.includes(x)))];
  if (!fresh.length) return;
  inj.applied.push(...fresh);
  whenTold(() => {
    spoolWrite(home, { type: "applied", local_id: lid, directive_ids: fresh, ts: new Date().toISOString() });
    // Whoever launched the version is watching it arrive.
    sendSoon();
  });
}

/** The notices a prompt (or a session start) would tell now, which notice ids that marks as seen, and what the session is
 *  then told about its share (`told`). Pure, so a test can ask what the session would be told without telling it. */
export interface NoticePlan {
  told: HotState["notices"];
  seen: string[];
  share_told: ShareTold | null;
  /** The notices about the share's state among `seen` (`InjectedState.share_seen`). */
  share_seen: string[];
}

/**
 * The notices still worth telling. About the share's state only the newest notice still holds (C5-3, C7-2): it is
 * worded now, from the share's state now (`share_now`, the values its latch files carry), through the same words the
 * deny uses (`shareNotice`), and told when the session has not seen it, or again when its advice changed since it was
 * told (signed in or out, the workspace back or lost again, a release that no longer reaches it); held back, unseen,
 * while the ended shares are not read since this sign-in (E2E-AGENT cycle 11 C11-1 to C11-4). Of the others: a
 * "resumed" one only while that resume still holds (a later stop withdrew it, C4-6), a release only while it holds (a
 * later hold on its goal withdrew it, C14-2), a workspace this device reaches for
 * the first time only while the session has no share of its own (C11-2), and each text once. All count as seen.
 */
export function planNotices(hot: HotState, inj: InjectedState): NoticePlan {
  const unseen = (n: { id: string }) => !inj.notices_shown.includes(n.id);
  const seen: string[] = [];
  const state = hot.notices.filter((n) => n.facts || isShareStateNotice(noticeKind(n.id)));
  const newest = state[state.length - 1];
  let told: HotState["notices"][number] | null = null;
  let shareTold: ShareTold | null = null;
  seen.push(...state.filter((n) => n !== newest && unseen(n)).map((n) => n.id));
  // Never a share-state notice's stored words: one with no facts (an older agent wrote it, whenever that was: a
  // downgrade, or hooks and terminal at different builds after the one-time migration ran) is worded as "its share's
  // state changed", from the state now like any other (E2E-AGENT cycle 13 C13-1); the newer build's hot file gives it
  // (and another build's notices) those facts, with how its share ended as every view reads it (cycle 14 C14-1).
  const facts = newest ? (newest.facts ?? changedFacts(hot)) : null;
  const prev = inj.share_told ?? null;
  if (newest && facts && hot.share_now) {
    const fresh = unseen(newest);
    const changed = facts.e === "changed";
    const toldFacts = prev ? (hot.notices.find((n) => n.id === prev.id)?.facts ?? null) : null;
    const w = shareNotice(hot.local_id, newest.id, facts, hot.share_now, prev, toldFacts);
    if (w !== "hold") {
      if (fresh) seen.push(newest.id);
      // Seen, but by an older hook, which showed its stored text (that only says the sharing changed): told once now,
      // worded as now (E2E-AGENT cycle 12 C12-1).
      const olderHook = !fresh && prev?.id !== newest.id && !(inj.share_seen ?? []).includes(newest.id);
      if (w && (shareRetell(newest.id, w, prev, fresh, changed) || olderHook)) {
        told = { id: newest.id, text: w.text };
        shareTold = { id: newest.id, key: w.key, tail: w.tail };
      } else if (w && changed && (fresh || prev?.id !== newest.id)) {
        // An older build's notice in the situation the session was last told: nothing new, and what it was told stands.
        shareTold = { id: newest.id, key: w.key, tail: prev?.tail ?? w.tail };
      } else if (!w && (fresh || olderHook)) {
        // Nothing to tell about it now (shared again since, say): kept as told with no words, with the situation it is
        // in, so a later change of situation is told.
        shareTold = noneTold(newest.id, hot.share_now);
      }
    }
  } else if (newest && unseen(newest)) {
    // A hot file an older agent wrote, with no state to word it from: only what is true whenever it is shown. What the
    // session was told of its situation before stands (the sentence names none), so the newer build's next hot file
    // tells it when its situation differs from that, or, told none, once from the state then (E2E-AGENT cycle 14 C14-3).
    seen.push(newest.id);
    told = { id: newest.id, text: SHARE_CHANGED };
    shareTold = prev && toldSituation(prev.key) ? { id: newest.id, key: prev.key, tail: prev.tail } : { id: newest.id, key: "changed:neutral", tail: "" };
  }
  const others = hot.notices.filter((n) => !state.includes(n) && unseen(n));
  seen.push(...others.map((n) => n.id));
  const kept = hot.notices.filter((n) => {
    if (n.id === told?.id) return true;
    if (!others.includes(n)) return false;
    const k = noticeKind(n.id);
    if (k.startsWith("resumed_")) return !!hot.resumed && k === `resumed_${hot.resumed}`;
    // A release only while it holds: a later hold on its goal withdrew it (E2E-AGENT cycle 14 C14-2).
    if (k.startsWith("release_") && hot.releases_now) return hot.releases_now.includes(k.slice("release_".length));
    if (k.startsWith("workspace_added_")) return !hot.share;
    return true;
  });
  const words = kept.map((n) => (n.id === told?.id ? told : n));
  return { told: words.filter((n, i) => !words.slice(i + 1).some((m) => m.text === n.text)), seen, share_told: shareTold, share_seen: seen.filter((id) => state.some((n) => n.id === id)) };
}

/** The facts of a notice about a share's state stored with none: only that its state changed, with its workspace and
 *  goal as the hot file has them (C13-1). */
function changedFacts(hot: HotState): ShareFacts {
  return { e: "changed", ws: clean(hot.share?.workspace_name ?? "its workspace", 80), goal: hot.goal ? clean(hot.goal.title, 100) : null };
}

/** `held`: the goal holds that block this session's tools now (`blockingHolds`), so a "resumed" notice told while one
 *  does says the hold still blocks them instead of that the tools work again (C10-3). */
function takeNotices(hot: HotState | null, inj: InjectedState, held: () => BlockingHolds | null = () => null, stopped: () => boolean = () => false): string | null {
  if (!hot) return null;
  const plan = planNotices(hot, inj);
  inj.notices_shown.push(...plan.seen);
  if (plan.share_told) inj.share_told = plan.share_told;
  if (plan.share_seen.length) inj.share_seen = [...(inj.share_seen ?? []), ...plan.share_seen].slice(-100);
  const told = plan.told;
  if (!told.length) return null;
  const blocking = told.some((n) => noticeKind(n.id).startsWith("resumed_")) ? held() : null;
  // A release lifts the hold only: a session also stopped from the web stays blocked, and its user hears so.
  const stop = told.some((n) => noticeKind(n.id).startsWith("release_")) && stopped();
  return told
    .map((n) => (blocking && noticeKind(n.id).startsWith("resumed_") ? resumedButHeld(blocking.titles, "user") : stop && noticeKind(n.id).startsWith("release_") ? `${n.text} ${STILL_STOPPED}` : n.text))
    .join("\n");
}

/** Nothing a pass reads can be saved then, and the session would look as if nobody had changed anything. */
const DISK_FULL = "Align: this computer's disk is full, so a stop, a hold or a new plan may not reach this session. Free some disk space.";
const fullNote = (home: string, share: ShareState | undefined): string[] => (share === "shared" && diskFull(home) ? [DISK_FULL] : []);

/** The same for a prompt or session start that failed because nothing at all could be written. */
export function fullDiskOutput(home: string, harness: Harness, sid: string): HookOutput {
  const [note] = fullNote(home, readHot(home, localId(harness, sid))?.share?.state);
  return note ? { systemMessage: note } : null;
}

const STILL_STOPPED = "This session is still stopped from its Align workspace, so its tools stay blocked until it is resumed there.";

/** The session's stop latch says it is stopped now (an unreadable one counts: it blocks tools too). */
function stoppedNow(home: string, lid: string): boolean {
  const l = readJsonStrict<Latch>(layout.latch(home, lid));
  return l.state === "ok" ? l.value?.stopped === true : l.state !== "absent";
}

/** Goal holds blocking a session's tools now: those its hold file names (an unreadable one blocks with no title known),
 *  or one the cached feed shows that has not reached it yet. */
interface BlockingHolds {
  ids: string[];
  titles: string[];
}

function blockingHolds(home: string, lid: string, cwd: string | null): BlockingHolds | null {
  const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
  if (h.state === "ok" && Array.isArray(h.value?.holds) && h.value.holds.length) {
    return { ids: h.value.holds.map((x) => x.goal_id), titles: h.value.holds.map((x) => clean(x.goal_title, 100)) };
  }
  if (h.state !== "absent" && !(h.state === "ok" && Array.isArray(h.value?.holds))) return { ids: [], titles: [] };
  const f = feedHold(home, lid, cwd);
  return f ? { ids: [f.goal_id], titles: [clean(f.goal_title, 100)] } : null;
}

function recentSharedSibling(home: string, cwd: string | null, selfLid: string): HotState | null {
  if (!cwd) return null;
  const dayAgo = Date.now() - 86_400_000;
  let recent: { file: string; at: number }[] = [];
  try {
    recent = fs.readdirSync(layout.hotDir(home)).flatMap((n) => {
      const file = path.join(layout.hotDir(home), n);
      const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      return at > dayAgo ? [{ file, at }] : [];
    });
  } catch {
    return null;
  }
  for (const { file } of recent.sort((a, b) => b.at - a.at).slice(0, 200)) {
    const h = readJson<HotState>(file);
    if (h && h.local_id !== selfLid && h.cwd === cwd && h.share?.state === "shared" && Date.parse(h.updated_at) > dayAgo) return h;
  }
  return null;
}

/** This machine signed out of Align (me.json says so; hooks never read credentials). */
function signedOut(home: string): boolean {
  const me = readJson<MeFile>(layout.me(home));
  return !me || me.signed_out === true;
}

/**
 * A folder rule covers this session: ask the next sync to share it from session start. Forks stay private. Returns the
 * share's first epoch, which this hook chooses, so the share the model is told about here is known by its id (cycle 7),
 * or null when it does not ask.
 */
function autoShare(home: string, harness: Harness, sid: string, cwd: string | null, inj: InjectedState, messages: string[]): string | null {
  const rule = matchRule(readRules(home), cwd);
  if (!rule) return null;
  if (signedOut(home)) {
    // Nothing could reach the server: the session stays private, and the developer hears why (N4).
    messages.push(`Align: this folder is shared with ${rule.workspace_name}, but this machine is signed out of Align, so this session stays private. Run \`align login\` in a terminal, then type \`::align share\` here.`);
    return null;
  }
  // The cached goals already say this person can't share sessions on the rule's goal (they left its team, say): the
  // sync would refuse the share, so the session stays private and is told so now, never "shared ... for <goal>" first
  // (cycle 9).
  const cached = rule.goal_id ? readJson<FeedFile>(layout.feed(home, rule.workspace_id))?.goals.find((x) => x.id === rule.goal_id) : undefined;
  if (cached && !cached.bindable) {
    inj.notices_shown.push("anchor");
    messages.push(
      `Align: this folder's rule shares sessions with ${rule.workspace_name} for ${quoted(cached.title, 100)} (folder rule for ${rule.dir}), but you can't share sessions on that goal: ${whoCanShareOn(cached, readJson<MeFile>(layout.me(home)), rule.workspace_id)} This session stays private. ${cached.status === "active" ? `Once you can, type \`::align share ${clean(cached.title, 100)}\` here; ` : ""}\`align rules\` shows the rule.`,
    );
    return null;
  }
  const epochId = randomId("ep_");
  spoolWrite(home, {
    type: "command",
    harness,
    native_id: sid,
    cwd,
    command: "share",
    arg: rule.goal_id,
    workspace: rule.workspace_id,
    rule_dir: rule.dir,
    signals: rule.signals === true,
    epoch_id: epochId,
    origin: "folder_rule",
    ts: new Date().toISOString(),
  });
  inj.notices_shown.push("anchor");
  const goal = rule.goal_id ? feedGoal(home, rule.workspace_id, rule.goal_id) : null;
  // Until a sync pass makes the share, this stands in for it, so the session's edits are recorded and held, and hold
  // others, from its first tool call (A2-local-7). Written after the spool record, so a pass that started before it
  // read that record.
  try {
    fs.mkdirSync(layout.activityDir(home), { recursive: true, mode: 0o700 });
    const start: StartingShare = { harness, native_session_id: sid, cwd, workspace_id: rule.workspace_id, workspace_name: rule.workspace_name, goal_id: rule.goal_id, at: new Date().toISOString() };
    writeJsonAtomic(layout.activityStarting(home, localId(harness, sid)), start);
  } catch {
    /* the share still comes with the next pass */
  }
  inj.rule_share = { workspace_id: rule.workspace_id, workspace_name: rule.workspace_name, goal_id: rule.goal_id, goal_title: goal?.title ?? rule.goal_title, at: new Date().toISOString() };
  // Asked for, whether or not this hook's output gets through.
  writeInjected(home, localId(harness, sid), inj);
  // A goal the cached feed says is held: its tools are blocked from the first call, so the start says so (cycle 11,
  // section 5), as `::align share` toward it does.
  messages.push(
    `Align: shared with ${rule.workspace_name}${goal ? ` for "${goal.title}"` : rule.goal_title ? ` for "${rule.goal_title}"` : ""} (folder rule for ${rule.dir}${byWorktree(rule, cwd) ? "; this is a git worktree of a repository there" : ""}).${cached ? heldNote(cached) : ""} Type \`::align unshare\` to stop sharing this session.`,
  );
  return epochId;
}

/**
 * The share the model knows this session counts in (`share_since`), which only a delivered envelope or delta records
 * (cycle 7): a later share (shared again after the one it knew ended) is a new share to tell it about, even toward the
 * goal already in its context. A context given before this was recorded (an older hook) is taken to know the share it
 * matches.
 */
function sharedAgain(inj: InjectedState, hot: HotState, goal: GoalSnapshot | null): boolean {
  const since = hot.share?.since;
  if (!since || hot.share?.state !== "shared" || !goal) return false;
  if (!inj.share_since) {
    if (sameAsInjected(inj, goal, "shared")) inj.share_since = since;
    return false;
  }
  return inj.share_since !== since;
}

// ---------- requests (REQ-002) ----------
/**
 * At a prompt (never mid-turn): each new request once, as a user notice plus Align-worded model context; then the
 * developer's answer once as one context line; a withdrawal as one user notice. A request answered or withdrawn before
 * it reached the session tells the model nothing it did not already have.
 */
function requestParts(hot: HotState, inj: InjectedState, boundGoalId: string | null): { context: string[]; notices: string[] } {
  const out = { context: [] as string[], notices: [] as string[] };
  if (!hot.share || hot.share.state === "stopped") return out;
  const seen = (inj.requests_seen = inj.requests_seen || {});
  // An accepted switch_goal is told only once the session has moved to its target goal, never ahead of the binding.
  const moved = (r: HotRequest) => r.type !== "switch_goal" || (!!r.target_goal && boundGoalId === r.target_goal.id);
  for (const r of hot.requests || []) {
    const s = seen[r.id] || {};
    const state = requestState(r, s);
    if (s.told && s.told === state) continue;
    if (state === "accepted" && !moved(r)) {
      seen[r.id] = { ...s, shown: true };
      continue;
    }
    if (state === "withdrawn") {
      if (s.shown) out.notices.push(requestWithdrawnNotice(r));
      seen[r.id] = { ...s, shown: true, told: "withdrawn" };
      continue;
    }
    if (!s.shown) {
      if (state === "pending") {
        out.notices.push(requestNotice(r));
        out.context.push(requestContext(r, boundGoalId));
        seen[r.id] = { ...s, shown: true };
      } else if (state === "accepted") {
        // Accepted from the terminal before the next prompt: the model still needs what a safe request asks for.
        if (r.type !== "switch_goal") out.context.push(requestContext(r, boundGoalId));
        out.context.push(requestAnswerLine(r, "accepted"));
        seen[r.id] = { ...s, shown: true, told: "accepted" };
      } else seen[r.id] = { ...s, shown: true, told: state };
      continue;
    }
    if (state === "accepted" || state === "declined") out.context.push(requestAnswerLine(r, state));
    if (state !== "pending") seen[r.id] = { ...s, told: state };
  }
  return out;
}

/** Context a compact or clear dropped: the model context of each request still waiting for the developer's answer. */
function pendingRequestContext(hot: HotState | null, inj: InjectedState, boundGoalId: string | null): string[] {
  if (!hot?.share || hot.share.state === "stopped") return [];
  return (hot.requests || []).filter((r) => inj.requests_seen?.[r.id]?.shown && requestState(r, inj.requests_seen[r.id]) === "pending").map((r) => requestContext(r, boundGoalId));
}

/** Stop: a checkpoint or replan draft the developer has not declined by the end of the turn it arrived in is reported
 *  as delivered to the agent and not declined (an `accepted` receipt with `auto_accepted`). That says nothing about
 *  what the agent did with it; Align has no agent-reported completion. */
function autoAccept(home: string, lid: string, hot: HotState | null): void {
  if (!hot?.share || !hot.requests?.length) return;
  const inj = readInjected(home, lid);
  let changed = false;
  for (const r of hot.requests) {
    const s = inj.requests_seen?.[r.id];
    if (!s?.shown || !SAFE_REQUESTS.has(r.type) || requestState(r, s) !== "pending") continue;
    spoolWrite(home, { type: "request_answer", local_id: lid, request_id: r.id, answer: "accepted", auto: true, ts: new Date().toISOString() });
    s.auto = true;
    changed = true;
  }
  if (changed) writeInjected(home, lid, inj);
}

function dueExpectationNote(home: string, ws: string, goalId: string): string | null {
  const feed = readJson<FeedFile>(layout.feed(home, ws));
  const goal = feed?.goals.find((g) => g.id === goalId && g.status === "active");
  const due = feed?.due_expectations?.filter((e) => e.goal_id === goalId && /^\d{4}-\d{2}-\d{2}$/.test(e.due_on));
  if (!goal || !due?.length) return null;
  const items = due.slice(0, 3).map((e) => {
    const label = e.measure_text ?? goal.measures.find((m) => m.id === e.measure_id)?.text;
    return `${label ? quoted(label, 40) : "Measure from an earlier version"}, due ${e.due_on}`;
  });
  if (due.length > 3) items.push(`${due.length - 3} more in Align`);
  return `[Align] Outcomes due for this goal. ${items.join(". ")}.`;
}

// ---------- SessionStart ----------
export function sessionStartUncounted(home: string, harness: Harness, input: HookInput, env: NodeJS.ProcessEnv): HookOutput {
  return telling(() => sessionStartOutput(home, harness, input, env));
}

/** The plan this session follows, for a read of it before the hook answers: null for a private session, `feed` (the
 *  workspace) for one that a folder rule shares at this start, whose goal comes from that workspace's cached goals. */
export function planFollowed(home: string, harness: Harness, input: HookInput, starting: boolean): { feed?: string } | null {
  if (typeof input.session_id !== "string" || !input.session_id) return null;
  const share = readHot(home, localId(harness, input.session_id))?.share;
  if (share) return share.state === "shared" || share.state === "suspended" ? {} : null;
  if (!starting || !["startup", "clear"].includes(input.source || "startup") || signedOut(home)) return null;
  const rule = matchRule(readRules(home), input.cwd || null);
  return rule?.goal_id ? { feed: rule.workspace_id } : null;
}

function sessionStartOutput(home: string, harness: Harness, input: HookInput, env: NodeJS.ProcessEnv): HookOutput {
  const sid = input.session_id;
  if (!sid) return null;
  const source = input.source || "startup";
  const cwd = input.cwd || null;
  const lid = localId(harness, sid);
  spoolWrite(home, {
    type: "session_start",
    harness,
    native_id: sid,
    source,
    cwd,
    transcript_path: typeof input.transcript_path === "string" ? input.transcript_path : null,
    model: typeof input.model === "string" ? input.model : null,
    api_key_env:
      harness === "claude-code"
        ? !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)
        : harness === "codex"
          ? !!env.OPENAI_API_KEY
          : harness === "gemini-cli" || harness === "antigravity"
            ? !!(env.GEMINI_API_KEY || env.GOOGLE_API_KEY)
            : false,
    cloud_provider_env: harness === "claude-code" && ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((k) => env[k] === "1"),
    ts: new Date().toISOString(),
  });
  const hot = readHot(home, lid);
  const inj = readInjected(home, lid);
  let context: string | null = null;
  const messages: string[] = [];
  let ruleEpoch: string | null = null;
  if (hot?.share?.state === "shared" && hot.goal) {
    const full = source === "startup" || source === "clear" || source === "compact";
    // A resumed session shared again since its context was given (cycles 6, 7) gets the envelope again, as a new goal
    // would.
    const again = sharedAgain(inj, hot, hot.goal);
    const need = full || ((source === "resume" || source === "fork") && (!sameAsInjected(inj, hot.goal, "shared") || again));
    if (need) {
      const ta = teamAsks(home, hot.share.workspace_id, hot.goal.id);
      context = renderEnvelope(hot.goal, hot.context_goals || [], ta);
      markInjected(inj, hot.goal, "shared");
      if (hot.share.since) inj.share_since = hot.share.since;
      markAsks(inj, ta);
      markContext(inj, hot.context_goals);
      inj.context_epoch++;
      reportApplied(home, lid, inj, goalTold(hot));
    }
    const due = dueExpectationNote(home, hot.share.workspace_id, hot.goal.id);
    if (due) context = context ? `${context}\n${due}` : due;
    const card = cardFor(home, lid, hot.goal.id, inj, cwd, hot.share.workspace_id);
    if (card) context = context ? `${context}\n${card}` : card;
    const steer = steerOnce(home, lid, source, hot.share.workspace_id, hot.goal.id, inj);
    if (steer) context = context ? `${context}\n${steer}` : steer;
  } else if (!hot?.share && (source === "startup" || source === "clear") && (ruleEpoch = autoShare(home, harness, sid, cwd, inj, messages))) {
    const rule = matchRule(readRules(home), cwd);
    const goal = rule?.goal_id ? feedGoal(home, rule.workspace_id, rule.goal_id) : null;
    if (goal) {
      const related = contextGoals(home, rule!.workspace_id, goal.id);
      const ta = teamAsks(home, rule!.workspace_id, goal.id);
      context = renderEnvelope(goal, related, ta);
      const due = dueExpectationNote(home, rule!.workspace_id, goal.id);
      if (due) context = `${context}\n${due}`;
      markInjected(inj, goal, "shared");
      // The share this envelope is about: the one the sync makes from this rule, with the epoch chosen here. It may
      // only take effect after this session's prompts (`claude -p`), so no later hook call can record it (cycle 7).
      inj.share_since = ruleEpoch;
      markAsks(inj, ta);
      markContext(inj, related);
      inj.context_epoch++;
      // Held (the cached feed says so): the model hears it with its goal, not first from a deny (cycle 11, section 5).
      const cached = readJson<FeedFile>(layout.feed(home, rule!.workspace_id))?.goals.find((x) => x.id === goal.id);
      if (cached?.allocation?.held) {
        context = `${context}\n${heldContext([goal.title])}`;
        // Told to wait for the hold's release: so the release (or the hold no longer applying) is told to it too
        // (E2E-AGENT cycle 13 C13-2).
        holdsTold(inj, [goal.id], [goal.title]);
      }
      const card = cardFor(home, lid, goal.id, inj, cwd, rule!.workspace_id);
      if (card) context = `${context}\n${card}`;
      const steer = steerOnce(home, lid, source, rule!.workspace_id, goal.id, inj);
      if (steer) context = `${context}\n${steer}`;
    }
  } else if (!hot?.share || hot.share.state === "stopped") {
    if (source === "fork" || source === "clear") {
      const sib = recentSharedSibling(home, cwd, lid);
      if (sib) messages.push(`Align: this ${source === "fork" ? "forked" : "new"} session is private. Type \`::align share\` to share it.`);
    }
    if (source === "startup" && cwd && !inj.notices_shown.includes("anchor") && !suggestionsQuiet(home, cwd)
      && !readJson<MeFile>(layout.me(home))?.signed_out) {
      const info = gitInfo(cwd);
      const left = info?.worktreeOf ? ruleWithoutWorktree(readRules(home), cwd) : null;
      if (left) {
        // A rule from before worktrees counted as their repository's folder: its person agreed to the folder only.
        const leftGoal = readJson<FeedFile>(layout.feed(home, left.workspace_id))?.goals.find((x) => x.id === left.goal_id && x.bindable);
        messages.push(`Align: this git worktree belongs to a repository you share with ${clean(left.workspace_name, 80)} (folder rule for ${left.dir}), but it lies outside that folder, so this session is private. Type \`::align share${leftGoal ? ` ${clean(leftGoal.title, 100)}` : ""}\` to share it${leftGoal ? " toward that folder's goal" : ""}. To include every worktree from now on, run \`align share --dir ${shellWord(left.dir)} --workspace ${nameInCommand({ id: left.workspace_id, name: left.workspace_name })} --goal ${left.goal_id ?? "none"}\` again.`);
        inj.notices_shown.push("anchor");
      } else if (info) {
        const hits = feeds(home).flatMap((f) => matchAnchors(f.goals, info).map((goal) => ({ goal, feed: f })));
        if (hits.length === 1) {
          const [{ goal, feed }] = hits;
          messages.push(`Align: this repo matches goal ${quoted(goal.title, 100)} in ${clean(feed.workspace_name, 80)}. Type \`::align share ${goal.title}\` to share this session toward it.`);
          inj.notices_shown.push("anchor");
          inj.anchor_hint = { workspace_id: feed.workspace_id, goal_id: goal.id };
        }
      }
    }
  }
  if (source === "compact" || source === "clear") {
    const again = pendingRequestContext(hot, inj, hot?.goal?.id ?? null);
    if (again.length) context = [context, ...again].filter(Boolean).join("\n");
  }
  const notices = takeNotices(hot, inj, () => blockingHolds(home, lid, cwd), () => stoppedNow(home, lid));
  const sharedWith = ruleEpoch ? matchRule(readRules(home), cwd)?.workspace_id : hot?.share?.state === "shared" ? hot.share.workspace_id : undefined;
  if (sharedWith && (source === "startup" || source === "clear") && commitsUnanswered(home, sharedWith)) messages.push(COMMITS_ASK);
  const spending = !inj.opened_epoch && (source === "startup" || source === "resume") ? tellBudget(home, lid, hot) : { context: [], messages: [] };
  if (spending.context.length) context = [context, ...spending.context].filter(Boolean).join("\n");
  messages.push(...spending.messages, ...fullNote(home, hot?.share?.state));
  if (notices) messages.push(notices);
  if (source === "startup") {
    const offer = readJson<UnsharedDigest>(layout.unsharedDigest(home))?.past_goal;
    if (cwd && offer && !offer.local_ids?.includes(lid)) {
      const relative = path.relative(realDir(offer.folder), realDir(cwd));
      if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) invalidatePastOffer(home);
    }
    const note = unsharedNote(home);
    if (note) messages.push(note);
  }
  if (!context && !messages.length) {
    if (hot) writeInjected(home, lid, inj);
    return null;
  }
  whenTold(() => writeInjected(home, lid, inj));
  const out: Record<string, unknown> = {};
  if (context) out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: context };
  if (messages.length) out.systemMessage = messages.join("\n");
  return out;
}

/** The spending notes due now, claimed (never told again) once they are told. */
function tellBudget(home: string, lid: string, hot: HotState | null): { context: string[]; messages: string[] } {
  const now = Date.now();
  const due = { context: budgetNotes(home, lid, hot, now, "context", false), messages: budgetNotes(home, lid, hot, now, "message", false) };
  if (due.context.length || due.messages.length) whenTold(() => claimBudgetNotes(home, lid, hot, now));
  return due;
}

/** The session's one steering line (fresh starts only; never while the session is stopped or held), queued for the
 *  next sync to report. */
function steerOnce(home: string, lid: string, source: string, ws: string, goalId: string, inj: InjectedState): string | null {
  if ((source !== "startup" && source !== "clear") || inj.steering_at) return null;
  if (fs.existsSync(layout.latch(home, lid)) || fs.existsSync(layout.hold(home, lid))) return null;
  const pick = steeringLine(goalId, readJson<FeedFile>(layout.feed(home, ws)));
  if (!pick) return null;
  const at = new Date().toISOString();
  inj.steering_at = at;
  whenTold(() => queueSteering(home, { local_id: lid, workspace_id: ws, goal_id: pick.goal_id, suggested_goal_id: pick.suggested_goal_id, share: pick.share, target: pick.target, at }));
  return pick.text;
}

/** Cards are rate-limited per session; work that overlaps this session's own files comes through at once. */
const CARD_EVERY_MS = 10 * 60_000;

/** The sibling card for this session, marking what it reports as seen. Null when nothing is new (or too soon). */
function cardFor(home: string, lid: string, goalId: string, inj: InjectedState, cwd: string | null, ws?: string): string | null {
  const news = siblingNews(home, lid, goalId, inj.siblings_seen || {}, cwd, Date.now(), ws);
  if (!news.summaries.length) return null;
  const overlap = news.summaries.some((s) => s.overlap?.length);
  if (!overlap && inj.card_at && Date.now() - Date.parse(inj.card_at) < CARD_EVERY_MS) return null;
  inj.siblings_seen = news.seen;
  inj.card_at = new Date().toISOString();
  return renderCard(news.summaries);
}

/** Notes for parents and dependencies whose version changed since this session last had them in context. */
function contextNotes(inj: InjectedState, ctx: HotState["context_goals"]): string[] {
  const seen = inj.context_seen || {};
  const before = inj.context_measures || {};
  const out: string[] = [];
  for (const c of ctx || []) {
    if (seen[c.goal.id] === undefined) {
      seen[c.goal.id] = c.goal.version; // first sight comes with the envelope or the bound note
      before[c.goal.id] = measuresSeen(c.goal);
      continue;
    }
    if (seen[c.goal.id] !== c.goal.version) {
      out.push(renderContextDelta(c, before[c.goal.id]));
      seen[c.goal.id] = c.goal.version;
      before[c.goal.id] = measuresSeen(c.goal);
    }
  }
  inj.context_seen = seen;
  inj.context_measures = before;
  return out;
}

function markContext(inj: InjectedState, ctx: HotState["context_goals"]): void {
  inj.context_seen = { ...(inj.context_seen || {}) };
  inj.context_measures = { ...(inj.context_measures || {}) };
  for (const c of ctx || []) {
    inj.context_seen[c.goal.id] = c.goal.version;
    inj.context_measures[c.goal.id] = measuresSeen(c.goal);
  }
}

// ---------- UserPromptSubmit ----------
/** One context line per hold released since the model saw it block a tool (it would otherwise go on thinking it
 *  paused); a release of a hold it never saw is not told to it, only to the user (cycle 8). */
function releaseLines(hot: HotState, inj: InjectedState): string[] {
  const told = inj.releases_told || [];
  const fresh = (hot.released_holds || []).filter((r) => !told.includes(r.directive_id));
  if (!fresh.length) return [];
  inj.releases_told = [...told, ...fresh.map((r) => r.directive_id)].slice(-50);
  const seen = inj.holds_told || [];
  // A hot file of an older agent names no goal: told when any hold was seen.
  const lines = fresh.filter((r) => (r.goal_id ? seen.includes(r.goal_id) : seen.length > 0));
  inj.holds_told = seen.filter((g) => !fresh.some((r) => r.goal_id === g));
  return lines.map((r) => `[Align] ${clean(r.by, 50) || "Someone"} released the hold on goal ${quoted(r.goal_title, 100)}, so it no longer blocks tools.`);
}

/** A stop lifted from the web since the model saw the stop block a tool: one context line, once (a stop it never saw
 *  is not told as lifted to it, only to the user, cycle 8). */
function resumeLine(hot: HotState, inj: InjectedState, held: BlockingHolds | null): string | null {
  if (!hot.resumed || inj.resume_told === hot.resumed) return null;
  inj.resume_told = hot.resumed;
  const saw = !!inj.stop_told;
  delete inj.stop_told;
  if (!saw) return null;
  if (!held) return "[Align] This session was resumed from its Align workspace, so its tools are no longer blocked. Continue the user's task.";
  // A goal hold still blocks them (a resume never lifts one): said so, never "continue", and the hold counts as told to
  // the model, so its release is told to it later (C10-3).
  holdsTold(inj, held.ids, held.titles);
  return resumedButHeld(held.titles, "model");
}

/** Holds on goals `ids` (titled `titles`) were named to the model as blocking its tools, in a context line (the envelope
 *  of a session a folder rule shares toward a held goal, a move that keeps a hold, a resume while held): recorded as a
 *  deny records them (`noteBlockTold`), so their release, or their no longer applying, is told to it, and only then
 *  (C10-3; E2E-AGENT cycle 13 C13-2: told by its envelope, it never heard the release). */
function holdsTold(inj: InjectedState, ids: string[], titles: string[]): void {
  inj.holds_told = [...new Set([...(inj.holds_told || []), ...ids])].slice(-50);
  inj.hold_titles = { ...(inj.hold_titles || {}), ...Object.fromEntries(ids.map((g, i) => [g, clean(titles[i] ?? "", 100)]).filter(([, t]) => t)) };
}

/**
 * Holds the model saw block a tool (`holds_told`) that block it no longer, which no release directive told it about: a
 * hold it saw only in the cached feed that was released before it reached the session (its share still pending, or the
 * machine offline), or one that stopped applying to it (its share stopped since). Without a word the model would go on
 * waiting for instructions while its tools work again: one context line each, once, and, when the cached feed says the
 * hold was released, a notice for the user too (E2E-AGENT cycle 9 C9-3). Run after `releaseLines`, which tells (and
 * forgets) the holds a release directive lifted. A hold file that can't be read still blocks every tool: nothing is told.
 */
function liftedHolds(home: string, lid: string, inj: InjectedState, cwd: string | null): { context: string[]; notices: string[] } {
  const out = { context: [] as string[], notices: [] as string[] };
  const seen = inj.holds_told || [];
  if (!seen.length) return out;
  const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
  if (h.state !== "absent" && !(h.state === "ok" && Array.isArray(h.value?.holds))) return out;
  const held = new Set(h.state === "ok" ? h.value.holds.map((x) => x.goal_id) : []);
  const fromFeed = feedHold(home, lid, cwd)?.goal_id ?? null;
  const gone = seen.filter((g) => !held.has(g) && g !== fromFeed);
  if (!gone.length) return out;
  const titles = { ...(inj.hold_titles || {}) };
  const cached = feeds(home).flatMap((f) => f.goals);
  for (const g of gone) {
    const title = titles[g];
    delete titles[g];
    // Seen by an older hook, which kept no title: forgotten without a line.
    if (!title) continue;
    const goal = cached.find((x) => x.id === g);
    if (goal && !goal.allocation?.held) {
      out.context.push(`[Align] The hold on goal ${quoted(title, 100)} was released, so it no longer blocks tools.`);
      out.notices.push(`Align: the hold on ${quoted(title, 100)} was released, so this session's tools work again.`);
    } else {
      out.context.push(`[Align] The hold on goal ${quoted(title, 100)} no longer applies to this session, so it no longer blocks tools.`);
    }
  }
  inj.holds_told = seen.filter((g) => !gone.includes(g));
  inj.hold_titles = titles;
  return out;
}

/**
 * What blocks this session's tools now and it was not told of yet, in the words its tools would be refused with: that it
 * was stopped, or who paused its goal and why. Told at the prompt, so neither the person nor the model learns of it from
 * a refused call. A share that ended has its own notice.
 */
function newBlocks(home: string, lid: string, inj: InjectedState, cwd: string | null): string | null {
  const latch = readJsonStrict<Latch>(layout.latch(home, lid));
  if (latch.state === "ok" && latch.value?.stopped === true) {
    if (latch.value.ended || inj.stop_told) return null;
    inj.stop_told = true;
    return STOPPED;
  }
  const told = inj.holds_told || [];
  const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
  if (h.state === "ok" && Array.isArray(h.value?.holds) && h.value.holds.length) {
    const fresh = h.value.holds.filter((x) => !told.includes(x.goal_id));
    if (h.value.ended || !fresh.length) return null;
    holdsTold(inj, fresh.map((x) => x.goal_id), fresh.map((x) => x.goal_title));
    return holdReason({ ...h.value, holds: fresh });
  }
  if (h.state !== "absent" && !(h.state === "ok" && Array.isArray(h.value?.holds))) return null;
  const f = feedHold(home, lid, cwd);
  if (!f || told.includes(f.goal_id)) return null;
  holdsTold(inj, [f.goal_id], [f.goal_title]);
  return feedHoldReason(f.goal_title, quoted);
}

/** The model is shown a deny of a tool by the stop latch (`stop`) or by holds on `goals` (`titles`: each one's goal
 *  title): recorded, so their lifting is told to it later, and only then. */
function noteBlockTold(home: string, lid: string, block: { stop?: boolean; goals?: string[]; titles?: Record<string, string> }): void {
  try {
    const inj = readInjected(home, lid);
    const goals = [...new Set([...(inj.holds_told || []), ...(block.goals || [])])];
    const untitled = (block.goals || []).some((g) => block.titles?.[g] && !inj.hold_titles?.[g]);
    if (!(block.stop && !inj.stop_told) && goals.length === (inj.holds_told || []).length && !untitled) return;
    if (block.stop) inj.stop_told = true;
    inj.holds_told = goals.slice(-50);
    const titles = { ...(inj.hold_titles || {}), ...(block.titles || {}) };
    inj.hold_titles = Object.fromEntries(Object.entries(titles).filter(([g]) => inj.holds_told!.includes(g)));
    writeInjected(home, lid, inj);
  } catch {
    /* best effort: a deny never fails on its bookkeeping */
  }
}

export function userPromptSubmitUncounted(home: string, harness: Harness, input: HookInput): HookOutput {
  return telling(() => promptOutput(home, harness, input));
}

/** The coding app puts a prompt hook's context in front of the model. Where it does not (Cursor), the prompt only opens
 *  the turn, nothing counts as told there, and `postToolContext` tells the model. */
const promptCarriesContext = (harness: Harness): boolean => HOT_ADAPTERS[harness]?.capabilities.promptContextInject !== false;

/** How long a prompt waits for a tool call's hook that is telling the session's changes just now. */
const PROMPT_TURN_MS = 100;

function promptOutput(home: string, harness: Harness, input: HookInput): HookOutput {
  const sid = input.session_id;
  if (!sid) return null;
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const lid = localId(harness, sid);
  if (/^\s*::align\b/i.test(prompt)) {
    return { decision: "block", reason: commandUncounted(home, harness, sid, input.cwd || null, prompt.trim()) };
  }
  const ts = new Date().toISOString();
  const rootTurn = (harness === "claude-code" ? input.prompt_id : input.turn_id) || input.prompt_id || input.turn_id || `ts:${ts}`;
  spoolWrite(home, { type: "root_turn", harness, native_id: sid, root_turn: rootTurn, cwd: input.cwd || null, ts });
  const hot = readHot(home, lid);
  if (!hot || !hot.share) {
    rememberTurn(home, lid, { root: rootTurn, at: ts, transcript: input.transcript_path || null, cwd: input.cwd || null, binding: null });
    if (!promptCarriesContext(harness)) return null;
    // A session whose share failed (or ended) still hears the sync's notices at its next prompt (N5); and one a folder
    // rule is sharing that saw the cached feed's hold, that the hold is gone (C9-3).
    const inj = readInjected(home, lid);
    const notices = takeNotices(hot, inj, undefined, () => stoppedNow(home, lid));
    const lifted = liftedHolds(home, lid, inj, input.cwd || hot?.cwd || null);
    const cwd = input.cwd || hot?.cwd || null;
    const suggestion = takeGoalSuggestion(home, lid, cwd, () => feedFor(home, hot, cwd), null, "initial");
    const system = [notices, ...lifted.notices, suggestion].filter(Boolean).join("\n") || null;
    if (!system && !lifted.context.length) return null;
    whenTold(() => writeInjected(home, lid, inj));
    const out: Record<string, unknown> = {};
    if (lifted.context.length) out.hookSpecificOutput = { hookEventName: "UserPromptSubmit", additionalContext: lifted.context.join("\n") };
    if (system) out.systemMessage = system;
    return out;
  }
  // A tool call of the running turn can have waited for the same news as this prompt: whoever is first tells it. A
  // prompt tells it anyway when the other takes longer than this, since a prompt never leaves without it.
  if (promptCarriesContext(harness)) deltaTurn(home, lid, PROMPT_TURN_MS);
  const inj = readInjected(home, lid);
  let opens = false;
  const now = goalNow(hot, inj, (pending) => {
    const epochId = randomId("ep_");
    if (pending.goal || !pending.goal_id) inj.opened_epoch = { epoch_id: epochId, goal: pending.goal, origin: pending.origin, at: ts, ...(hot.share!.state === "suspended" ? { resumed: true } : {}) };
    else delete inj.opened_epoch;
    spoolWrite(home, {
      type: "epoch_open",
      harness,
      native_id: sid,
      local_id: lid,
      epoch_id: epochId,
      goal_id: pending.goal_id,
      starts_at: ts,
      root_turn: rootTurn,
      cause: pending.cause,
      origin: pending.origin ?? null,
      pending_id: pending.id,
      directive_id: pending.directive_id,
      ts,
    });
    inj.consumed_binding = pending.id;
    if (inj.local_binding?.id === pending.id) delete inj.local_binding;
    opens = true;
  });
  // The turn runs toward this goal whether or not this hook's output gets through, so its epoch is never opened twice.
  if (opens) writeInjected(home, lid, inj);
  const { goal, shareState } = now;
  if (input.transcript_path || (shareState === "shared" && goal?.limits?.length)) {
    const epoch = inj.opened_epoch?.epoch_id ?? hot.binding?.epoch_id;
    const binding = shareState === "shared" && goal && epoch ? {
      workspace: hot.share.workspace_id,
      key: hot.share.session_key,
      epoch,
      origin: inj.opened_epoch ? inj.opened_epoch.origin ?? null : hot.binding?.origin ?? null,
      goal,
    } : null;
    rememberTurn(home, lid, { root: rootTurn, at: ts, transcript: input.transcript_path || null, cwd: input.cwd || hot.cwd, binding });
  }
  if (!promptCarriesContext(harness)) return null;
  const { context, notices } = turnContext(home, lid, hot, inj, now, input.cwd || hot.cwd, true);
  whenTold(() => writeInjected(home, lid, inj));
  const messages = notices.join("\n");
  if (!context && !messages) return null;
  const out: Record<string, unknown> = {};
  if (context) out.hookSpecificOutput = { hookEventName: "UserPromptSubmit", additionalContext: context };
  if (messages) out.systemMessage = messages;
  return out;
}

/** The goal the session counts toward in this turn. */
interface GoalNow {
  goal: GoalSnapshot | null;
  shareState: ShareState;
  /** Directives this goal carries out. */
  applied: (string | null)[];
  /** A binding waits (or was just opened): no move is suggested meanwhile. */
  pending: boolean;
}

/**
 * The goal the session counts toward: the hot file's, or the one of the binding its turn opened. `open` opens the epoch
 * of a binding that waits for a prompt; without it (inside a turn) such a binding goes on waiting.
 */
function goalNow(hot: HotState, inj: InjectedState, open: ((pending: NonNullable<HotState["pending_binding"]>) => void) | null): GoalNow {
  const share = hot.share!;
  let goal: GoalSnapshot | null = hot.goal;
  const applied: (string | null)[] = [];
  // The epoch this hook opened at an earlier prompt that the sync has not recorded yet: its goal, not the hot file's
  // older one, is the session's goal until then.
  // Dropped once the sync has it, once the share is no longer live (the sync drops the epoch then), or after 10 minutes.
  const opened = inj.opened_epoch;
  if (opened && ((hot.epochs_seen || []).includes(opened.epoch_id) || (share.state !== "shared" && share.state !== "suspended") || Date.now() - Date.parse(opened.at) > 10 * 60_000)) delete inj.opened_epoch;
  else if (opened && (share.state === "shared" || opened.resumed)) goal = opened.goal;
  // A suspended share takes a new binding too: `::align bind <goal>` is how its user resumes uploading (sync turns
  // the share back to shared when the epoch opens).
  const pending = share.state === "shared" || share.state === "suspended" ? nextBinding(hot, inj) : null;
  if (pending && open && inj.consumed_binding !== pending.id) open(pending);
  const moved = !!pending && inj.consumed_binding === pending.id && (!!pending.goal || !pending.goal_id);
  if (moved) {
    goal = pending.goal;
    applied.push(pending.directive_id);
  }
  // Paused, and this prompt (or one before it the sync has not recorded yet) applied the goal its person picked: the
  // session is on that goal from this turn, so the model hears it now and never reads as unbound meanwhile.
  const resuming = share.state === "suspended" && (moved || !!inj.opened_epoch?.resumed);
  return { goal, shareState: resuming ? "shared" : share.state, applied, pending: !!pending };
}

/**
 * What the model is told of what changed since its context was last given, recorded in `inj` (which the caller saves
 * once it is told). With `person`, also what the session's person is told: their notices, and requests, which the model
 * hears only together with the person.
 */
function turnContext(home: string, lid: string, hot: HotState, inj: InjectedState, now: GoalNow, cwd: string | null, person: boolean): { context: string | null; notices: string[] } {
  const share = hot.share!;
  const { shareState, applied } = now;
  let goal = now.goal;
  let kind: DeltaKind | null = null;
  if (shareState === "shared") {
    if (!goal) kind = inj.goal_id ? "unbound" : null;
    else if (inj.goal_id !== goal.id || inj.share_state !== "shared") kind = "bound";
    else if (inj.goal_version !== goal.version || inj.goal_status !== goal.status) kind = "updated";
  } else if (shareState === "suspended") {
    if (inj.goal_id || inj.share_state === "shared") kind = "unbound";
    goal = null;
  }
  // Shared again (a new share, after the one the model knew ended) toward the goal already in its context: it was
  // never told the session stopped counting, so it is told it counts again, with the goal in full (cycles 6, 7).
  if (kind !== "unbound" && sharedAgain(inj, hot, goal)) kind = "bound";
  // Whatever is told now is told about this share.
  if (kind && shareState === "shared" && share.since) inj.share_since = share.since;
  let context: string | null = null;
  if (kind) {
    context = goalNote(kind, goal, goalSeen(inj, goal));
    // Moved to another goal while a hold on the old one still blocks the tools: the model hears that too, as the user
    // did at `::align bind` (cycle 11, section 5).
    if (goal && kind === "bound") {
      const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
      const kept = h.state === "ok" && Array.isArray(h.value?.holds) ? h.value.holds.filter((x) => x.goal_id !== goal!.id) : [];
      if (kept.length) {
        context = `${context}\n${heldContext(kept.map((x) => x.goal_title), true)}`;
        holdsTold(inj, kept.map((x) => x.goal_id), kept.map((x) => x.goal_title));
      }
    }
    const ended = followedAsksEnded(home, share.workspace_id, inj, kind === "unbound" ? null : goal);
    if (ended) context = `${context}\n${ended}`;
    markInjected(inj, kind === "unbound" ? null : goal, shareState);
  }
  if (shareState === "shared" && goal) {
    // A newly bound goal's parents and dependencies arrive with the bound note (from the cached feed when the hot file
    // still has the goal before a move made in this session); later parent or dependency versions as short notes.
    let notes: string[] = [];
    if (kind === "bound") {
      const related = goal.id === hot.goal?.id ? hot.context_goals || [] : contextGoals(home, share.workspace_id, goal.id);
      markContext(inj, related);
      const line = boundContextNote(related);
      if (line) notes = [line];
    } else if (goal.id === hot.goal?.id) notes = contextNotes(inj, hot.context_goals);
    const asks = asksNote(home, share.workspace_id, goal.id, inj);
    // Which session changed a file this one read or edited: told now, whatever the card's throttle (A1-local-3).
    const changed = changeNotes(home, lid, goal.id, cwd);
    const card = cardFor(home, lid, goal.id, inj, cwd, share.workspace_id);
    const parts = [context, ...notes, asks, ...changed, card].filter((x): x is string => !!x);
    context = parts.length ? parts.join("\n") : null;
  }
  if (kind || sameAsInjected(inj, goal, shareState)) {
    reportApplied(home, lid, inj, [...goalTold(hot), ...applied]);
  }
  const req = person ? requestParts(hot, inj, shareState === "shared" && goal ? goal.id : null) : { context: [], notices: [] };
  if (req.context.length) context = [context, ...req.context].filter(Boolean).join("\n");
  const released = releaseLines(hot, inj);
  if (released.length) context = [context, ...released].filter(Boolean).join("\n");
  const lifted = liftedHolds(home, lid, inj, cwd);
  if (lifted.context.length) context = [context, ...lifted.context].filter(Boolean).join("\n");
  const held = blockingHolds(home, lid, cwd);
  const resumed = resumeLine(hot, inj, held);
  if (resumed) context = [context, resumed].filter(Boolean).join("\n");
  // Last, since the lines above settle which holds were already told; first in the text, since nothing runs until then.
  const paused = person ? newBlocks(home, lid, inj, cwd) : null;
  if (paused) context = [`[Align] ${paused.replace(/^Align: /, "")} ${TELL_USER}`, context].filter(Boolean).join("\n");
  // A just-opened spending period waits for the server's captured attribution before any threshold can be claimed.
  const spending = inj.opened_epoch ? { context: [], messages: [] } : tellBudget(home, lid, hot);
  if (spending.context.length) context = [context, ...spending.context].filter(Boolean).join("\n");
  if (!person) return { context, notices: [] };
  const suggestion = shareState === "shared" && goal && !now.pending
    ? takeGoalSuggestion(home, lid, cwd, () => feedFor(home, hot, cwd), goal.id, "move") : null;
  const notices = [paused, ...fullNote(home, shareState), suggestion, takeNotices(hot, inj, () => held, () => stoppedNow(home, lid)), ...req.notices, ...lifted.notices, takeAnalysisNotice(home, lid, inj, DRIFT_PER_PROMPT, DRIFT_PER_LIMIT) || takeDrift(home, lid, hot, inj), ...spending.messages];
  return { context, notices: notices.filter((x): x is string => !!x) };
}

// ---------- Stop ----------
/**
 * Auto-accepts the safe requests delivered this turn (spooled for the sync, which posts the receipt). Then the
 * local drift check (D5): for a shared session bound to a goal with limits, compare the turn's last reply with each
 * limit under its per-session cap and leave a notice for the next prompt for each crossing sentence not told before
 * (its digest, never its text). Prints nothing (a Stop hook's output would continue the turn), uploads nothing, keeps no
 * reply text.
 */
export function stop(home: string, harness: Harness, input: HookInput): void {
  const sid = input.session_id;
  if (!sid) return;
  const lid = localId(harness, sid);
  const hot = readHot(home, lid);
  autoAccept(home, lid, hot);
  const root = (harness === "claude-code" ? input.prompt_id : input.turn_id) || input.prompt_id || input.turn_id;
  const completion = queueTurn(home, lid, harness, sid, root, input.transcript_path || null);
  if (completion.queued) return;
  if (hot?.share?.state !== "shared" || !hot.goal) return;
  const inj = readInjected(home, lid);
  const goal = completion.turn?.binding?.goal
    ?? (inj.opened_epoch && !(hot.epochs_seen ?? []).includes(inj.opened_epoch.epoch_id) ? inj.opened_epoch.goal : hot.goal);
  if (!goal) return;
  const turn = { root: completion.turn?.root ?? root ?? `ts:${new Date().toISOString()}`, version: goal.version };
  if (!completion.turn?.binding) finishTurn(home, lid, turn.root, turn.version);
  const limits = Array.isArray(goal.limits) ? goal.limits : [];
  if (!limits.length || !driftOn(home)) return;
  const pending = readJson<DriftFile>(layout.drift(home, lid));
  const keep = pending && pending.goal_id === goal.id && Array.isArray(pending.items) ? pending.items : [];
  const count = inj.drift_count || {};
  const seen = new Set([...(inj.drift_seen || []), ...analysisNoticeSeen(home, lid)]);
  const open = limits.filter((l) => (count[l.id] || 0) < DRIFT_PER_LIMIT);
  if (!open.length) return;
  const reply = lastReply(input);
  if (!reply) return;
  const known = { titles: goalTitles(home, hot), texts: limits.map((l) => l.text) };
  const items = keep.map((i) => ({ ...i, digests: [...(i.digests || [])], turns: { ...i.turns } }));
  let added = false;
  for (const l of open) {
    // Each crossing sentence once per session: one already told (or waiting) is not told again.
    const fresh = exampleCrossings(l, reply, known)
      .map(({ sentence }) => crossingDigest(l.id, sentence))
      .filter((d) => !seen.has(`${l.id}:${d}`));
    if (!fresh.length) continue;
    let item = items.find((i) => i.limit_id === l.id);
    if (!item) items.push((item = { limit_id: l.id, type: l.type, text: l.text, digests: [], turns: {} }));
    for (const digest of fresh) {
      if (item.digests.includes(digest)) continue;
      item.digests.push(digest);
      item.turns[digest] = turn;
      added = true;
    }
  }
  if (!added) return;
  const file: DriftFile = { v: 1, goal_id: goal.id, goal_title: goal.title, items, at: new Date().toISOString() };
  writeJsonAtomic(layout.drift(home, lid), file);
}

/** Every goal title and measure this session could name (Align's own words, so a reply naming one is no crossing):
 *  its own, related goals', requests' goals and the cached feed's. */
function goalTitles(home: string, hot: HotState): string[] {
  const out = new Set<string>();
  const add = (t: unknown) => typeof t === "string" && t.trim() && out.add(t);
  const measures = (g: { measures?: unknown } | null | undefined) => {
    for (const m of Array.isArray(g?.measures) ? g.measures : []) add((m as { text?: unknown })?.text);
  };
  add(hot.goal?.title);
  measures(hot.goal);
  for (const c of hot.context_goals || []) (add(c.goal?.title), measures(c.goal));
  for (const r of hot.requests || []) {
    add(r.goal?.title);
    add(r.target_goal?.title);
  }
  if (hot.share) for (const g of readJson<FeedFile>(layout.feed(home, hot.share.workspace_id))?.goals || []) (add(g.title), measures(g));
  return [...out].slice(0, 500);
}

// ---------- PreToolUse ----------
function isReadOnlyTool(harness: Harness, toolName: string | undefined): boolean {
  return !!toolName && (HOT_ADAPTERS[harness]?.readOnlyTools.has(toolName) ?? false);
}

const STOPPED = "Align: this session was stopped from its Align workspace. Tools are blocked until it is resumed there.";
/** What every deny that blocks tools until people act ends with: the model tells the user instead of working around it. */
const TELL_USER = "Tell the user and wait for instructions.";
export const DENY_REASON = `${STOPPED} ${TELL_USER}`;
const RETRY = "Try the call again. If it is refused again, tell the user and wait for instructions.";
/** A tool call that reached the hook too late while a session on this computer is blocked: it is refused, and says that,
 *  not that its own session was stopped. */
export const UNKNOWN_SESSION_REASON =
  `Align: this tool call was refused. Align could not tell in time which session it belongs to, and a session on this computer is stopped or its goal is on hold. ${RETRY}`;

/** The same for one that came in time and names no session Align can read, which stays so however often it is tried. */
export const UNNAMED_SESSION_REASON =
  `Align: this tool call was refused. Align could not read which session it belongs to (it names none, or it is larger than 8 MB), and a session on this computer is stopped or its goal is on hold. The same call is refused until that is lifted; \`align latch status\` in a terminal shows it. ${TELL_USER}`;

/** The session is known, and its stop or hold could not be checked. */
export const UNCHECKED_SESSION_REASON =
  `Align: this tool call was refused. Align could not check whether this session is stopped or its goal is on hold. ${RETRY}`;

export function denyOutput(reason = DENY_REASON): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

type EndedWhy = NonNullable<Latch["ended"]>;

/**
 * The way out of a latch nothing can lift from the web any more (B6), or, when the session can be shared there again now
 * (`reshare`), the way back (C6-2), with `align sync` first while the ended shares are unread, and, signed out, both
 * ways in one sentence (`more`, cycle 12, section 6): worded by `latchWayOut`, which every notice about a share that ended
 * uses too, so the deny and the notices never give different advice (C9-2). Why it ended is `endedWhyWords`, as
 * `align latch status` says it (a share a replacing `align login` ended never reads as signed out, cycle 13).
 */
function endedNote(ended: EndedWhy, lid: string, reshare = false, release: ReleaseReaches | null = null, more: ShareAgain = {}, relogin = false, stop = false): string {
  if (reshare && ended !== "sharing_ended") return `Its sharing ended (${endedWhyWords(ended, true, relogin)}), so ${latchWayOut(lid, true, "model", null, more)}`;
  const why = endedWhyWords(ended, false, relogin);
  // A hold whose release still reaches it can still be lifted from the web; its stop, if any, can't (C10-4).
  if (release?.goals.length) return `Its sharing has since ended (${why}), so ${latchWayOut(lid, false, "model", release, { lost: ended === "access_lost" }, stop)}`;
  if (more.login) return `Its sharing has since ended (${why}), so ${latchWayOut(lid, false, "model", null, more, stop)}`;
  // A stop holds after its sharing ends (LIM-2441): nothing lifts it from here, and `align stop-sharing` frees only a hold.
  if (stop) return `Its sharing has since ended (${why}), so ${latchWayOut(lid, false, "model", null, { lost: ended === "access_lost" }, true)}`;
  return `Its sharing has since ended (${why}), so this can no longer be lifted from the web: ${latchWayOut(lid, false, "model")}`;
}

/** What a latch file says about sharing its session again besides now (`ShareAgain`). */
const againOf = (l: { unread?: true; login?: true } | null | undefined): ShareAgain => ({ unread: !!l?.unread, login: !!l?.login });


/** The stop deny: the plain wording, or, when the session's sharing ended, how the user gets out. */
export function stopReason(latch: Latch | null, lid: string): string {
  if (!latch?.ended) return DENY_REASON;
  return `Align: this session was stopped from its Align workspace. ${endedNote(latch.ended, lid, !!latch.reshare, latch.release ?? null, againOf(latch), !!latch.relogin, true)} ${TELL_USER}`;
}

function holdDenyReason(h: HoldLatch, lid: string): string {
  const base = holdReason(h);
  return `${h.ended ? `${base} ${endedNote(h.ended, lid, !!h.reshare, h.release ?? null, againOf(h), !!h.relogin)}` : base} ${TELL_USER}`;
}

/** The goal-hold latch: a hold file that names a hold, or one that can't be read, blocks every tool (read-only ones too). */
function holdDeny(home: string, lid: string, record = true): HookOutput {
  const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
  if (h.state === "absent") return null;
  if (h.state === "bad" || !Array.isArray(h.value?.holds)) return denyOutput(UNCHECKED_SESSION_REASON);
  if (!h.value.holds.length) return null;
  if (record) noteBlockTold(home, lid, { goals: h.value.holds.map((x) => x.goal_id), titles: Object.fromEntries(h.value.holds.map((x) => [x.goal_id, x.goal_title])) });
  return denyOutput(holdDenyReason(h.value, lid));
}

/** The deny a crashed PreToolUse emits: what its stop or hold file says, or that neither could be checked. */
export function failureDenyUncounted(home: string, harness: Harness, sessionId: string, opts: { record?: boolean } = {}): Record<string, unknown> {
  const lid = localId(harness, sessionId);
  if (opts.record !== false) noteFailureDenyTold(home, lid);
  const latch = readJsonStrict<Latch>(layout.latch(home, lid));
  if (latch.state === "ok" && latch.value?.stopped === true) return denyOutput(stopReason(latch.value, lid));
  const hold = readJsonStrict<HoldLatch>(layout.hold(home, lid));
  if (hold.state === "ok" && hold.value?.holds?.length) return denyOutput(holdDenyReason(hold.value, lid));
  return denyOutput(UNCHECKED_SESSION_REASON);
}

/** What a crashed or late PreToolUse tells the model, recorded as the normal deny would, so its lifting is told too. */
function noteFailureDenyTold(home: string, lid: string): void {
  try {
    const latch = readJsonStrict<Latch>(layout.latch(home, lid));
    if (latch.state === "ok" && latch.value?.stopped === true) return noteBlockTold(home, lid, { stop: true });
    if (latch.state !== "absent") return;
    const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
    if (h.state === "ok" && Array.isArray(h.value?.holds) && h.value.holds.length) {
      noteBlockTold(home, lid, { goals: h.value.holds.map((x) => x.goal_id), titles: Object.fromEntries(h.value.holds.map((x) => [x.goal_id, x.goal_title])) });
    }
  } catch {
    /* best effort: the deny never depends on its bookkeeping */
  }
}

/** How the hook was installed: `post`, a Claude Code plugin whose PreToolUse command says `--post-tool-use` installs
 *  PostToolUse too, so an edit counts only once that hook saw its own call run (E2E acycle2 A2-local-1). */
export interface ToolHookOpts {
  post?: boolean;
}

/**
 * Fail closed: a latch file that exists but cannot be read denies. The stop latch and the goal-hold latch are
 * independent; a tool runs only when neither blocks it. Otherwise, deliver a pending goal change.
 */
export function preToolUseUncounted(home: string, harness: Harness, input: HookInput, opts: ToolHookOpts = {}): HookOutput {
  return telling(() => preToolOutput(home, harness, input, opts));
}

function preToolOutput(home: string, harness: Harness, input: HookInput, opts: ToolHookOpts): HookOutput {
  const sid = input.session_id;
  if (!sid) return anyLatch(home) ? denyOutput(UNNAMED_SESSION_REASON) : null;
  const lid = localId(harness, sid);
  const blocked = latchDenyUncounted(home, harness, input);
  if (blocked) return blocked;
  // A coding app whose tool hook carries no context (Antigravity, Cursor, Gemini CLI) is told nothing here: its changes
  // wait for the next place that does, Cursor's PostToolUse or the next prompt.
  const canInjectMidTurn = HOT_ADAPTERS[harness]?.capabilities.midTurnContextInject !== false;
  const sib = siblingEdits(home, harness, lid, input, opts, canInjectMidTurn);
  if (sib.held) return sib.held;
  // Context from a subagent's tool call reaches only that subagent, so the delta waits for the main agent.
  const delta = input.agent_id || !canInjectMidTurn ? null : midTurnDelta(home, lid, harness);
  if (!sib.note) return delta;
  const prev = (delta?.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext;
  return { ...delta, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: prev ? `${prev}\n${sib.note}` : sib.note } };
}

/**
 * The stop latch and the goal hold, nothing else: a stopped session may still read (read-only tools), a held one may
 * not; a latch file that can't be read denies. Also what the hooks enforce on an unsupported Node, so a stopped
 * session behaves the same there.
 */
export function latchDenyUncounted(home: string, harness: Harness, input: HookInput, opts: { record?: boolean } = {}): HookOutput {
  const sid = input.session_id;
  if (!sid) return anyLatch(home) ? denyOutput(UNNAMED_SESSION_REASON) : null;
  const lid = localId(harness, sid);
  const latch = readJsonStrict<Latch | null>(layout.latch(home, lid));
  if (latch.state === "bad" || (latch.state === "ok" && !latch.value)) return denyOutput(UNCHECKED_SESSION_REASON);
  if (latch.state === "ok" && latch.value?.stopped === true && !isReadOnlyTool(harness, input.tool_name)) {
    if (opts.record !== false) noteBlockTold(home, lid, { stop: true });
    return denyOutput(stopReason(latch.value, lid));
  }
  return holdDeny(home, lid, opts.record) || feedHoldDeny(home, lid, input.cwd || null, opts.record);
}

/** A goal hold that has not reached this session yet, from the cached feed (`shared/feedhold.ts`): every tool is denied
 *  as a hold, fail closed (cycle 6). */
function feedHoldDeny(home: string, lid: string, cwd: string | null, record = true): HookOutput {
  const h = feedHold(home, lid, cwd);
  if (h && record) noteBlockTold(home, lid, { goals: [h.goal_id], titles: { [h.goal_id]: h.goal_title } });
  return h ? denyOutput(`${feedHoldReason(h.goal_title, quoted)} ${TELL_USER}`) : null;
}

/**
 * Record this shared session's edits, reads and commits for its siblings (with the goal it counts toward now, A1-local-5),
 * and hold an edit to a file another session toward the same goal changed in the last 20 minutes, once, naming every
 * such session (A2-local-4), so the agent re-reads it instead of overwriting that work. Any tool call of the main agent
 * also tells, once, which session changed a file it read or edited (A1-local-3); a subagent's never does, since its
 * context does not reach the main agent (A2-local-3). The goal is the one the session counts toward from its last
 * prompt (A1-local-6); a session a folder rule shared at its start counts from its first call, before any sync pass
 * makes its share (A2-local-7). Each edit and commit carries what will show that its own call made it (A2-local-1, 5).
 */
function siblingEdits(home: string, harness: Harness, lid: string, input: HookInput, opts: ToolHookOpts, tells: boolean): { held?: HookOutput; note?: string } {
  const hot = activityHot(home, lid, readHot(home, lid));
  if (hot?.share?.state !== "shared") {
    // Not shared: nothing is recorded, only a local mark that it works in this repo, so the git pass credits its
    // changes to no one (A3-local-2).
    markUnshared(home, harness, lid, input);
    return {};
  }
  const injected = readInjected(home, lid);
  const goalId = liveGoalId(hot, injected);
  if (!goalId) return {};
  const cwd = input.cwd || hot.cwd;
  const agent = typeof input.agent_id === "string" && input.agent_id ? input.agent_id.slice(0, 64) : null;
  // Calls this agent made before this one are over: those still undecided (no PostToolUse came, or none is installed)
  // are decided by their evidence now (A2-local-1, A3-local-4, 5).
  const post = (HOT_ADAPTERS[harness]?.capabilities.postToolVerdict ?? false) && (harness !== "claude-code" || !!opts.post);
  settleQuietly(home, lid, { by: "hook", agent });
  const files = editedPaths(harness, input.tool_name, input.tool_input, cwd);
  const subject = commitSubject(input.tool_name, input.tool_input);
  const at = new Date().toISOString();
  const g = goalId;
  const hits = collisions(home, lid, goalId, files);
  if (hits.length) {
    record(home, lid, hits.map((h): Act => ({ t: "warned", at, p: h.file, ref: `${h.sib.lid}@${h.at}`, g })));
    const reason = collisionsReason(hits.map((h) => ({ harness: h.sib.hot.harness, id: h.sib.hot.native_session_id, file: display(h.file, cwd), minutesAgo: Math.floor((Date.now() - Date.parse(h.at)) / 60_000) })));
    return { held: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } };
  }
  const changed = input.agent_id || !tells ? [] : changeNotes(home, lid, goalId, cwd);
  // Files written through the shell count as edits for the team (never held: one command can't be partly denied).
  const shell = shellWrites(input.tool_name, input.tool_input, cwd).filter((p) => !files.includes(p));
  // The tool call's id, so its PostToolUse hook can confirm it ran (A1-local-1). One without that hook, or without an id
  // from the app (Gemini CLI, Antigravity), is decided by its evidence.
  const own = typeof input.tool_use_id === "string" && input.tool_use_id ? input.tool_use_id : null;
  const id = own ?? (files.length || shell.length || subject ? randomId("call_") : null);
  const u = id ? { u: id } : {};
  const c = post && own ? { c: 1 as const } : {};
  const ag = agent ? { ag: 1 as const, ai: agent } : {};
  // What the files should show afterwards, recorded either way: with PostToolUse installed it decides a shell write by
  // its file's content (A3-local-1) and is the fallback when that hook never comes (A3-local-5); an edit of the same
  // lines by another session is known for what it is (`evidence.ts` `explained`).
  const expect = id ? expectations(harness, input.tool_name, input.tool_input, cwd, files, shell) : null;
  const turn = id ? readJson<AnalysisTurn>(layout.analysisTurn(home, lid)) : null;
  const captured = turn?.binding?.goal.id === g ? { root: turn?.root, epoch: turn?.binding?.epoch } : {};
  const proof = (p: string) => ({ ...c, ...(expect?.get(p) ? { v: expect.get(p)! } : {}) });
  const acts: Act[] = [...files.map((p): Act => ({ t: "edit", at, p, g, ...captured, ...u, ...proof(p), ...ag })), ...shell.map((p): Act => ({ t: "edit", at, p, g, sh: 1, ...captured, ...u, ...proof(p), ...ag }))];
  for (const p of readPaths(harness, input.tool_name, input.tool_input, cwd)) acts.push({ t: "read", at, p, g, ...ag });
  // A commit counts once HEAD's reflog has it among the lines logged after this call (A2-local-5, A3-local-6), whatever
  // the command's exit status; its PostToolUse (or PostToolUseFailure) checks, else its evidence.
  if (subject) {
    const mark = cwd ? reflogMark(cwd) : null;
    // The version this session was last given, read before this call delivers any change that is waiting. Kept only once
    // the person accepted the notice about commits.
    const vc = commitCounts(home, hot.share.workspace_id, at) && injected?.goal_id === g && Number.isSafeInteger(injected.goal_version) ? { vc: injected.goal_version as number } : {};
    acts.push({ t: "commit", at, s: subject, g, ...vc, ...captured, ...u, ...c, ...(cwd ? { d: cwd, ...(mark !== null ? { rl: mark } : {}) } : {}), ...ag });
  }
  // Another person (or a claim) on this file: one note, never a hold, since nothing local gets overwritten.
  const cross = tells ? crossOverlap(home, lid, hot.share.workspace_id, goalId, [...files, ...shell], cwd) : null;
  if (cross) whenTold(() => record(home, lid, [{ t: "noted", at, ref: cross.ref }]));
  record(home, lid, acts);
  const notes = [...changed, ...(cross ? [crossNote(cross.who, cross.file, cross.minutes, { goal: cross.goal, claimUntil: cross.claimUntil, task: cross.task, remote: cross.remote })] : [])];
  return notes.length ? { note: notes.join("\n") } : {};
}

/** A session that is not shared works in the repo of its folder and of the files this call writes: a local mark only
 *  (`hooks/private.ts`). */
function markUnshared(home: string, harness: Harness, lid: string, input: HookInput): void {
  try {
    const cwd = input.cwd || null;
    markPrivate(home, lid, cwd, [...editedPaths(harness, input.tool_name, input.tool_input, cwd), ...shellWrites(input.tool_name, input.tool_input, cwd)]);
  } catch {
    /* best effort */
  }
}

/** Decide this session's waiting edits and commits by their evidence (`hooks/evidence.ts`); never fails a hook. */
function settleQuietly(home: string, lid: string, when: SettleBy): void {
  try {
    settle(home, lid, when, (acts) => record(home, lid, acts));
  } catch {
    /* decided by a later hook or pass */
  }
}

/**
 * The turn is over (Stop), a new one starts (UserPromptSubmit) or the session starts again (SessionStart, as after a
 * resume): every tool call before it is done, so a shared session's edits and commits still undecided (no PostToolUse
 * came: refused, or the session was killed or interrupted mid-tool; or none is installed) are decided now by their
 * evidence, those whose evidence is missing as not made (A2-local-1, A3-local-5). An unshared session leaves its local
 * mark (A3-local-2). Prints nothing.
 */
export function settleTurn(home: string, harness: Harness, input: HookInput): void {
  const sid = input.session_id;
  if (!sid) return;
  const lid = localId(harness, sid);
  if (activityHot(home, lid, readHot(home, lid))?.share?.state !== "shared") markUnshared(home, harness, lid, { ...input, tool_name: undefined, tool_input: undefined });
  if (!fs.existsSync(layout.activity(home, lid))) return;
  settleQuietly(home, lid, { by: "final" });
}

/** The sibling-change notes for this session (at most three), each recorded as told so it is never repeated. */
function changeNotes(home: string, lid: string, goalId: string, cwd: string | null): string[] {
  const hits = siblingChanges(home, lid, goalId);
  if (!hits.length) return [];
  const at = new Date().toISOString();
  whenTold(() => record(home, lid, hits.map((h): Act => ({ t: "noted", at, p: h.file, ref: `chg:${h.sib.lid}@${h.at}` }))));
  return hits.slice(0, 3).map((h) => siblingChangeNote(h.sib.hot.harness, h.sib.hot.native_session_id, display(h.file, cwd), Math.floor((Date.now() - Date.parse(h.at)) / 60_000)));
}

// ---------- PostToolUse ----------
/**
 * Claude Code's PostToolUse (and, for a call that failed, PostToolUseFailure). For a shared session it records, once,
 * that its edits now count only when confirmed, and the verdict on a call that edits or commits: an edit tool's own
 * outcome (`ran`, or `failed` on PostToolUseFailure); for a shell command, whatever its exit status, per file `ran`
 * when the file's content or existence changed since PreToolUse and no other session explains it, and its commit `ran`
 * when HEAD's reflog has it (A3-local-1, 6). An edit refused at the permission prompt fires no hook at all; the
 * session's next hook decides it from its evidence (A1-local-1, A3-local-5). An unshared session leaves its local mark
 * (A3-local-2). Prints nothing.
 */
export function postToolUse(home: string, harness: Harness, input: HookInput, failed: boolean): void {
  const sid = input.session_id;
  if (!sid) return;
  const lid = localId(harness, sid);
  const hot = activityHot(home, lid, readHot(home, lid));
  if (hot?.share?.state !== "shared") {
    markUnshared(home, harness, lid, input);
    return;
  }
  const marker = layout.activityConfirmed(home, lid);
  if (!fs.existsSync(marker)) {
    fs.mkdirSync(layout.activityDir(home), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, "", { mode: 0o600 });
  }
  const u = input.tool_use_id;
  if (typeof u !== "string" || !u) return;
  const cwd = input.cwd || hot.cwd;
  const at = new Date().toISOString();
  const acts: Act[] = [];
  const files = editedPaths(harness, input.tool_name, input.tool_input, cwd);
  if (files.length) {
    const pending = new Map(rawActs(home, lid).filter((a) => a.t === "edit" && a.u === u).map((a) => [a.p, a]));
    for (const file of files) {
      const evidence = pending.get(file)?.v;
      const changed = evidence ? changedSinceToolStart(file, evidence) : true;
      acts.push({ t: !failed && changed ? "ran" : "failed", at, u, p: file, tool_verdict: 1 });
    }
  }
  // A shell command's exit status says nothing about which of its parts ran (A3-local-1, 6): each file it was to write
  // counts when its content (or existence) now differs from what it was at PreToolUse and nothing else explains that,
  // and its commit when HEAD's reflog has it after the call's mark.
  const subject = commitSubject(input.tool_name, input.tool_input);
  if (shellWrites(input.tool_name, input.tool_input, cwd).length || subject) {
    let explains: ((a: Act) => boolean) | null = null;
    for (const a of rawActs(home, lid)) {
      if (a.u !== u) continue;
      if (a.t === "edit" && a.sh && a.p) {
        const made = (a.v ? shows(a.p, a.v) : !failed && changedSince(a)) && !(explains ??= explainer(home, lid))(a);
        acts.push({ t: made ? "ran" : "failed", at, u, p: a.p });
      } else if (a.t === "commit") acts.push(commitMade(a, !failed) ? commitVerdict(home, lid, a, at) : { t: "failed", at, u, p: COMMIT });
    }
  }
  record(home, lid, acts);
}

/**
 * A goal edit or a suspension that arrived during a turn goes into context next to the tool call instead of waiting
 * for the next prompt. Same bytes as the prompt-time delta, and nothing when unchanged. Binding switches still wait
 * for the next prompt, so usage moves to another goal only at a root-turn boundary.
 */
function deltaKind(hot: HotState, inj: InjectedState): DeltaKind | null {
  const share = hot.share;
  if (share?.state === "shared" && hot.goal && inj.share_state === "shared" && inj.goal_id === hot.goal.id) {
    if (inj.goal_version !== hot.goal.version || inj.goal_status !== hot.goal.status) return "updated";
  } else if (share?.state === "suspended" && (inj.goal_id || inj.share_state === "shared")) return "unbound";
  return null;
}

/**
 * Parallel tool calls run their PreToolUse hooks at the same time, and each would see the same undelivered change.
 * Only the hook that creates this lock directory delivers it; a lock older than the hook deadline was left by a hook
 * that died and is taken over. `wait`: how many ms to wait for the one that has it.
 */
function claimDelta(home: string, lid: string, wait: number): (() => void) | null {
  const dir = `${layout.injected(home, lid)}.lock`;
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const until = performance.now() + wait;
  for (let attempt = 0; attempt < 2; ) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return () => fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(dir).mtimeMs;
      } catch {
        attempt++; // released meanwhile
        continue;
      }
      if (age >= 2_000) fs.rmSync(dir, { recursive: true, force: true });
      else if (performance.now() >= until) return null;
      else {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
    }
    attempt++;
  }
  return null;
}

/** This hook is the one that tells the session's changes: it holds the lock until its output is out (or was replaced,
 *  so the next hook tells them). */
function deltaTurn(home: string, lid: string, wait = 0): boolean {
  const release = claimDelta(home, lid, wait);
  if (release) whenSettled(release);
  return !!release;
}

function contextChanged(hot: HotState, inj: InjectedState): boolean {
  const seen = inj.context_seen || {};
  return (hot.context_goals || []).some((c) => seen[c.goal.id] !== undefined && seen[c.goal.id] !== c.goal.version);
}

function midTurnDelta(home: string, lid: string, harness: Harness): HookOutput {
  const hot = readHot(home, lid);
  if (!hot?.share) return null;
  const pre = readInjected(home, lid);
  const own = deltaKind(hot, pre);
  const userVisibleToolNotice = HOT_ADAPTERS[harness]?.capabilities.userVisibleToolNotice === true;
  const messageDue = userVisibleToolNotice && (!pre.opened_epoch || pre.opened_epoch.epoch_id === hot.binding?.epoch_id) && budgetNotes(home, lid, hot, Date.now(), "message", false).length > 0;
  // Told before the server's message about it was here: confirmed now, though there is nothing left to say.
  const unconfirmed = (inj: InjectedState) => sameAsInjected(inj, hot.goal, hot.share!.state) && goalTold(hot).some((id) => !inj.applied.includes(id));
  if (!own && !messageDue && !unconfirmed(pre) && !(hot.share.state === "shared" && contextChanged(hot, pre))) return null;
  if (!deltaTurn(home, lid)) return null;
  const inj = readInjected(home, lid); // re-read under the lock: another hook may have just delivered it
  const kind = deltaKind(hot, inj);
  const goal = kind === "unbound" ? null : hot.goal;
  const tell = (to: InjectedState): string[] => {
    const own = kind ? [goalNote(kind, goal, goalSeen(to, goal))] : [];
    if (kind) markInjected(to, goal, hot.share!.state);
    return hot.share!.state === "shared" ? [...own, ...contextNotes(to, hot.context_goals)] : own;
  };
  const parts = tell(inj);
  const spending = userVisibleToolNotice && (!inj.opened_epoch || inj.opened_epoch.epoch_id === hot.binding?.epoch_id) ? budgetNotes(home, lid, hot, Date.now(), "message", false) : [];
  const confirms = !!kind || unconfirmed(inj);
  if (parts.length || confirms) whenTold(() => {
    // Marked in the file as it is by now: a deny of a parallel tool call may have written it meanwhile.
    const latest = readInjected(home, lid);
    tell(latest);
    if (confirms) reportApplied(home, lid, latest, goalTold(hot));
    writeInjected(home, lid, latest);
  });
  if (!parts.length && !spending.length) return null;
  if (spending.length) whenTold(() => budgetNotes(home, lid, hot, Date.now(), "message"), "message");
  return { ...(parts.length ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: parts.join("\n") } } : {}),
    ...(spending.length ? { systemMessage: spending.join("\n") } : {}) };
}

/**
 * Cursor puts context in front of the model at session start and after a tool call, not at a prompt. So after each tool
 * call of the main agent, the model hears what its last prompt could not tell it, once. The person's notices and
 * requests have no place in Cursor and stay untold here (`align status` and the web show them).
 */
export function postToolContextUncounted(home: string, harness: Harness, input: HookInput): HookOutput {
  return telling(() => postToolOutput(home, harness, input));
}

function postToolOutput(home: string, harness: Harness, input: HookInput): HookOutput {
  const sid = input.session_id;
  if (!sid || input.agent_id || HOT_ADAPTERS[harness]?.capabilities.postToolContextInject !== true) return null;
  const lid = localId(harness, sid);
  const hot = readHot(home, lid);
  if (!deltaTurn(home, lid)) return null;
  const inj = readInjected(home, lid);
  const before = JSON.stringify(inj);
  const cwd = input.cwd || hot?.cwd || null;
  const context = hot?.share
    ? turnContext(home, lid, hot, inj, goalNow(hot, inj, null), cwd, false).context
    : liftedHolds(home, lid, inj, cwd).context.join("\n");
  if (JSON.stringify(inj) !== before) whenTold(() => writeInjected(home, lid, inj));
  return context ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } } : null;
}

/** After a crash or the deadline in PreToolUse: deny when this session's stop latch or goal hold exists or can't be
 *  ruled out. With no known session (unreadable input), any latch on the machine denies. Another session's latch
 *  never blocks this one. */
export function latchedOnFailure(home: string, harness: Harness, sessionId: string | null): boolean {
  if (!sessionId) return anyLatch(home);
  const lid = localId(harness, sessionId);
  return [layout.latch(home, lid), layout.hold(home, lid)].some((f) => {
    try {
      fs.accessSync(f);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ENOENT";
    }
  });
}

export function anyLatch(home: string): boolean {
  try {
    return fs.readdirSync(layout.latchDir(home)).some((f) => f.endsWith(".json"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

// Account only after the uncounted handler has decided its complete return. No shared hook state is read or saved here.
export function recordStandaloneOutput(home: string, harness: Harness, sid: string | null | undefined, out: HookOutput, event: "SessionStart" | "UserPromptSubmit" | "PreToolUse"): HookOutput {
  if (!sid || !out) return out;
  const count = () => countOutput(home, localId(harness, sid), out, event);
  const specific = out.hookSpecificOutput as { permissionDecision?: string } | undefined;
  // A deny or a block is never replaced; anything else counts once it is out.
  if (out.decision === "block" || specific?.permissionDecision === "deny") count();
  else whenTold(count, specific ? "context" : "message");
  return out;
}

export function sessionStart(home: string, harness: Harness, input: HookInput, env: NodeJS.ProcessEnv): HookOutput {
  return recordStandaloneOutput(home, harness, input.session_id, sessionStartUncounted(home, harness, input, env), "SessionStart");
}

export function userPromptSubmit(home: string, harness: Harness, input: HookInput): HookOutput {
  return recordStandaloneOutput(home, harness, input.session_id, userPromptSubmitUncounted(home, harness, input), "UserPromptSubmit");
}

export function preToolUse(home: string, harness: Harness, input: HookInput, opts: ToolHookOpts = {}): HookOutput {
  return recordStandaloneOutput(home, harness, input.session_id, preToolUseUncounted(home, harness, input, opts), "PreToolUse");
}

export function postToolContext(home: string, harness: Harness, input: HookInput): HookOutput {
  return recordStandaloneOutput(home, harness, input.session_id, postToolContextUncounted(home, harness, input), "PreToolUse");
}

export function latchDeny(home: string, harness: Harness, input: HookInput): HookOutput {
  return recordStandaloneOutput(home, harness, input.session_id, latchDenyUncounted(home, harness, input), "PreToolUse");
}

export function failureDeny(home: string, harness: Harness, sessionId: string): Record<string, unknown> {
  const out = failureDenyUncounted(home, harness, sessionId);
  recordStandaloneOutput(home, harness, sessionId, out, "PreToolUse");
  return out;
}

export function command(home: string, harness: Harness, sid: string, cwd: string | null, line: string): string {
  const reason = commandUncounted(home, harness, sid, cwd, line);
  recordStandaloneOutput(home, harness, sid, { decision: "block", reason }, "UserPromptSubmit");
  return reason;
}

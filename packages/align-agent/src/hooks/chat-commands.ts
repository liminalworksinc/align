// In-chat `::align` command handler (17 verbs) and shared hook-safe state/feed helpers.
// Hook-safe: imports only node:fs, node:path, node:crypto (via shared/*). Never touches network or credentials.
import fs from "node:fs";
import path from "node:path";
import { shellWord } from "../adapters/shared/hook-wire.ts";
import { RESULTS_PREVIEW, signalsPreview } from "../shared/analysis.ts";
import { gitInfo, manualShareOrigin } from "../shared/anchors.ts";
import { answerCommits, COMMITS_LIMITS, COMMITS_OFF, COMMITS_ON, COMMITS_PREVIEW, commitsAccepted, commitsJustShown, commitsKept, commitsLine, commitsQuestion, commitsUnanswered, noteCommitsShown, runByProgram } from "../shared/commits-notice.ts";
import { endedWhyWords, latchWayOut, shareAgainWords, STOP_HOLDS_NO_SHARE } from "../shared/ended.ts";
import {
  clean,
  endSentence,
  expiredWhy,
  goalMark,
  whoCanShareOn,
  HELD_MARK,
  keptHoldsNote,
  otherWorkspaceWords,
  outOfReachWords,
  requestShortId,
  requestWhat,
  stoppedForGoodWords,
  nameInCommand,
} from "../shared/envelope.ts";
import { epochOriginLabel } from "../shared/epoch-origin.ts";
import { feedHold } from "../shared/feedhold.ts";
import { randomId, readJson, readJsonStrict, writeJsonAtomic } from "../shared/fsx.ts";
import { invalidatePastOffer, type GoalSuggestion } from "../shared/goal-suggestions.ts";
import { snapshot } from "../shared/goaltree.ts";
import { layout, localId, spoolWrite } from "../shared/layout.ts";
import { FOLDER_SHARE_SCOPE, matchRule, readRules, realDir, removeRule, setRule } from "../shared/rules.ts";
import type {
  FeedFile,
  Goal,
  GoalSnapshot,
  Harness,
  HoldLatch,
  HotRequest,
  HotState,
  InjectedState,
  Latch,
  MeFile,
  RequestState,
} from "../shared/types.ts";
import { driftFeedback } from "./analysis.ts";
import { whenTold } from "./delivery.ts";
import { matchingSuggestionChoices, saveSuggestionReply, shownGoalSuggestion, suggestionCommand } from "./goal-suggestions.ts";
import { activityHot, CLAIM_MS, display, liveGoalId, podReport, record } from "./siblings.ts";

// ---- Shared hook state and feed helpers ------------------------------------------------------------------------

const blankInjected = (): InjectedState => ({
  v: 1,
  goal_id: null,
  goal_version: null,
  goal_status: null,
  share_state: null,
  context_epoch: 0,
  consumed_binding: null,
  applied: [],
  notices_shown: [],
  at: new Date(0).toISOString(),
});

/** Whether Align can tell that a person is typing in this session, as the terminal command checks for one. Turning on
 *  work signals and accepting the notice about commits both use it, so the two can't drift. Only a value known to mean
 *  a person at the keyboard counts: `claude -p` and the Agent SDK report `sdk-*` whatever was preset, and a background
 *  session sets CLAUDE_JOB_DIR. Any other value, and Codex, whose hook has nothing to tell by, use the terminal command.
 *  A check against accepting by accident, not a security boundary: it does not see a program typing into an
 *  interactive session through a terminal of its own. */
const personTypingHere = (harness: Harness, env: NodeJS.ProcessEnv = process.env): boolean =>
  harness === "claude-code" && env.CLAUDE_CODE_ENTRYPOINT === "cli" && !env.CLAUDE_JOB_DIR;

/** Work signals name files, so turning them on needs a person, in chat as in the terminal (ADR 0006). The command
 *  named is the same share, run in the person's own terminal. */
const signalsNeedTerminal = (args: string[]): string =>
  `Align: nothing changed. Work signals can only be turned on by a person, and Align can't tell here that a person is typing. Run \`align share ${args.map(shellWord).join(" ")} --signals\` in your own terminal, or share without --signals.`;

/** The terminal command that answers for one workspace, by its id. */
const inTerminal = (id: string, answer: "on" | "off" = "on"): string => `\`align data-sharing commits ${answer} --workspace ${shellWord(id)}\``;

/** The notice about commits as `::align commits` shows it, with the answers that count here. */
function commitsNotice(home: string, ws: { id: string; name: string }, harness: Harness): string {
  const name = clean(ws.name, 80);
  const here = personTypingHere(harness);
  const on = commitsAccepted(home, ws.id) !== null;
  const now = on ? "On: you accepted this." : commitsUnanswered(home, ws.id) ? "Not answered: nothing is recorded." : "Off: you said no, so nothing is recorded.";
  // Shown only once the coding app has the text, so a yes never accepts a notice that did not reach the person.
  if (here) whenTold(() => noteCommitsShown(home, ws.id), "message");
  return [
    `Align can record commits for what this computer shares with ${name}.`,
    `  ${COMMITS_PREVIEW}`,
    `  ${COMMITS_LIMITS}`,
    `  ${now}`,
    on
      ? "`::align commits no` turns it off. Records already sent stay."
      : `${here ? "Type `::align commits yes` to accept, or" : `To accept, run ${inTerminal(ws.id)} in your own terminal. Or type`} \`::align commits no\` to decline. Declining changes nothing else you share.`,
  ].join("\n");
}

/** After a share in chat, the notice about commits on its own, while nobody has answered it: confirming the share
 *  never answers it (founder decision of 2026-12-17). Not for a program-run session, where no person reads it. */
function askCommitsAfter(home: string, ws: { id: string; name: string }, harness: Harness): string {
  if (runByProgram() || !commitsUnanswered(home, ws.id)) return "";
  return `\n\n${commitsQuestion(clean(ws.name, 80))}\n${commitsNotice(home, ws, harness)}`;
}

export function readHot(home: string, lid: string): HotState | null {
  return readJson<HotState>(layout.hot(home, lid));
}

export function readInjected(home: string, lid: string): InjectedState {
  return { ...blankInjected(), ...(readJson<InjectedState>(layout.injected(home, lid)) || {}) };
}

export function writeInjected(home: string, lid: string, inj: InjectedState): void {
  inj.at = new Date().toISOString();
  inj.applied = inj.applied.slice(-200);
  inj.notices_shown = inj.notices_shown.slice(-200);
  if (inj.requests_seen) inj.requests_seen = Object.fromEntries(Object.entries(inj.requests_seen).slice(-100));
  writeJsonAtomic(layout.injected(home, lid), inj);
}

/** The drift check is on unless `align config drift off` turned it off. */
export function driftOn(home: string): boolean {
  return readJson<{ drift?: boolean }>(layout.config(home))?.drift !== false;
}

export function feeds(home: string): FeedFile[] {
  try {
    return fs
      .readdirSync(layout.feeds(home))
      .filter((f) => f.endsWith(".json"))
      .filter((f) => !f.startsWith("activity-") && !f.startsWith("asks-"))
      .map((f) => readJson<FeedFile>(path.join(layout.feeds(home), f)))
      .filter((f): f is FeedFile => !!f && Array.isArray(f.goals));
  } catch {
    return [];
  }
}

export function feedGoal(home: string, ws: string, goalId: string): GoalSnapshot | null {
  const g = readJson<FeedFile>(layout.feed(home, ws))?.goals.find((x) => x.id === goalId);
  if (!g || !g.bindable || g.status !== "active") return null;
  return snapshot(g);
}

/** A request's state as this session knows it: the developer's in-session answer counts before the sync records it. */
export function requestState(r: HotRequest, seen: NonNullable<InjectedState["requests_seen"]>[string] | undefined): RequestState {
  if (seen?.answer === "declined" && (r.state === "pending" || r.state === "auto_accepted")) return "declined";
  if (seen?.answer === "accepted" && (r.state === "pending" || (r.state === "auto_accepted" && r.type === "replan"))) return "accepted";
  if (seen?.auto && r.state === "pending") return "auto_accepted";
  return r.state;
}

/**
 * The binding the next prompt opens: one chosen in this session (`::align bind`, `::align accept` of a switch_goal)
 * applies before any sync has recorded it (the sync records the same id); otherwise the one the sync recorded (CLI,
 * directive), unless the developer replaced it in the session since (N1: the sync may not have caught up yet).
 */
export function nextBinding(hot: HotState | null, inj: InjectedState): InjectedState["local_binding"] | HotState["pending_binding"] {
  const local = inj.local_binding && inj.consumed_binding !== inj.local_binding.id ? inj.local_binding : null;
  if (local) return local;
  const synced = hot?.pending_binding;
  return synced && !(inj.superseded_bindings || []).includes(synced.id) ? synced : null;
}

/** Record a binding chosen in this session; whatever binding was waiting for the next prompt is replaced by it. */
export function chooseBinding(hot: HotState | null, inj: InjectedState, b: NonNullable<InjectedState["local_binding"]>): void {
  const replaced = [nextBinding(hot, inj)?.id, hot?.pending_binding?.id].filter((id): id is string => !!id && id !== inj.consumed_binding);
  inj.superseded_bindings = [...new Set([...(inj.superseded_bindings || []), ...replaced])].slice(-20);
  inj.local_binding = b;
}

/**
 * The cached goals of the session's workspace: the one it is (or was) shared with; else, in a folder a rule covers, the
 * rule's workspace while this device reaches it, which a machine with two workspaces and no default could not otherwise
 * tell (C10-2); else the default; else the only one in reach.
 */
export function feedFor(home: string, hot: HotState | null, cwd: string | null): FeedFile | null {
  const me = readJson<MeFile>(layout.me(home));
  const rule = hot?.share ? null : matchRule(readRules(home), cwd);
  const ruleWs = rule && (me?.workspaces || []).some((w) => w.id === rule.workspace_id) ? rule.workspace_id : null;
  const ws = hot?.share?.workspace_id || ruleWs || me?.default_workspace || (me?.workspaces?.length === 1 ? me.workspaces[0].id : null);
  return ws ? readJson<FeedFile>(layout.feed(home, ws)) : null;
}

/** The model's line for goal holds that block this session's tools (`titles`); `moved` after a move to another goal. */
export function heldContext(titles: string[], moved = false): string {
  const q = titles.map((t) => `"${clean(t, 100)}"`);
  const which = q.length > 1 ? `the holds on goals ${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}` : `the hold on goal ${q[0]}`;
  return moved
    ? `[Align] ${which.charAt(0).toUpperCase()}${which.slice(1)} still ${q.length > 1 ? "block" : "blocks"} this session's tools until ${q.length > 1 ? "they are" : "it is"} released: moving to another goal does not lift ${q.length > 1 ? "them" : "it"}. Tell the user and wait for instructions.`
    : `[Align] All agents on goal ${q.join(", ")} were paused from its Align workspace (a goal hold), so this session's tools are blocked until the hold is released. Tell the user and wait for instructions.`;
}

/** A goal the cached feed says is held: binding or sharing toward it works, but its tools stay blocked (cycle 7). */
export function heldNote(g: { allocation?: { held?: boolean } | null }): string {
  return g.allocation?.held ? " That goal is on hold (all agents on it were paused from its Align workspace), so this session's tools stay blocked until the hold is released." : "";
}

// ---- ::align command helpers -----------------------------------------------------------------------------------

const STATE_LABELS: Record<RequestState, string> = {
  pending: "waiting for your answer",
  accepted: "accepted by you",
  auto_accepted: "delivered, not declined",
  declined: "declined",
  withdrawn: "withdrawn",
  expired: "expired (this session's share ended)",
};
/** A request's state in the session's words; an expired one says why, as `align requests` does (cycle 14, section 5). */
const stateLabel = (s: RequestState, r?: HotRequest) => (s === "expired" && r ? `expired (${expiredWhy(r as Parameters<typeof expiredWhy>[0])})` : STATE_LABELS[s] || s);

/** One line about a request for people (never model context). */
function requestLine(r: HotRequest): string {
  const what =
    r.type === "switch_goal" ? `switch to "${clean(r.target_goal?.title, 60)}"` : r.type === "checkpoint" ? "checkpoint" : `replan toward "${clean(r.goal?.title, 60)}" v${Math.trunc(Number(r.goal?.version) || 0)}`;
  return `${what}, from ${clean(r.sender?.name, 50) || "someone"}${r.note ? ` (note: "${clean(r.note, 80)}")` : ""}`;
}

/** Requests still open for an answer: waiting, or delivered to the agent, not declined, and still declinable. */
function openRequests(hot: HotState | null, inj: InjectedState): HotRequest[] {
  return (hot?.requests || []).filter((r) => {
    const st = requestState(r, inj.requests_seen?.[r.id]);
    return st === "pending" || st === "auto_accepted";
  });
}

function holdLine(home: string, lid: string, cwd: string | null): string {
  const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
  if (h.state === "absent" || (h.state === "ok" && Array.isArray(h.value?.holds) && !h.value.holds.length)) {
    // A hold the cached feed shows that has not reached the session yet: denied as PreToolUse denies it (cycle 6).
    const f = feedHold(home, lid, cwd);
    return f ? `  Goal hold: on goal "${clean(f.goal_title, 80)}" (held in Align's cached goals; it reaches this session at the next sync) (all tools blocked)` : "  Goal hold: off";
  }
  if (h.state !== "ok" || !Array.isArray(h.value?.holds)) return "  Goal hold: unreadable (tools blocked)";
  const out = h.value.holds.map((x) => `  Goal hold: on goal "${clean(x.goal_title, 80)}" by ${clean(x.by, 50) || "someone"} (all tools blocked)`);
  if (h.value.ended && h.value.reshare) out.push(`  Sharing ended (${endedWhyWords(h.value.ended, true, !!h.value.relogin, true)}); ${shareAgainWords(!!h.value.unread, "here")}, after which the hold can be released from the web`);
  else if (h.value.ended && h.value.login) out.push(`  Sharing ended (this machine signed out): ${latchWayOut(lid, false, "user", null, { login: true })}`);
  else if (h.value.ended && h.value.release?.goals.length) out.push(`  Sharing ended: ${latchWayOut(lid, false, "user", h.value.release)}`);
  else if (h.value.ended) out.push(`  Sharing ended, so no release can reach it: run \`align stop-sharing ${lid.slice(0, 8)}\` in a terminal to unblock it`);
  return out.join("\n");
}

function lastSync(home: string): string {
  const d = readJson<{ at: string; error?: string; error_since?: string }>(layout.lastSync(home));
  if (!d) return "never";
  const ago = (at: string) => `${Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000))} s ago`;
  // A pass that could not reach the server still ran: say so, as `align status` does (cycle 11, section 5).
  return d.error ? `${ago(d.at)}; the Align server could not be reached (since ${ago(d.error_since || d.at)}: ${clean(d.error, 160)}), so queued work waits on this machine` : ago(d.at);
}

/** Shared, or about to be: a share is pending, or a folder rule covers this folder (the first sync shares it). */
function willShare(home: string, hot: HotState | null, cwd: string | null): boolean {
  if (hot?.share) return hot.share.state === "shared" || hot.share.state === "pending";
  return !!matchRule(readRules(home), cwd);
}

/** The goal a session counts toward now, recorded with its task labels and claims so they count toward that goal only
 *  (A3-cross-4); null when none is known yet. */
function goalNowOf(home: string, lid: string, hot: HotState | null): string | null {
  const h = activityHot(home, lid, hot);
  return h ? liveGoalId(h, readInjected(home, lid)) : null;
}

const MULTI_WORKSPACE = "Align: this machine reaches more than one workspace and none is the default, so `::align share` can't tell which. Run `align share --latest --workspace <name>` in a terminal.";

/** `::align share` in a session whose share ended, before this sign-in read which shares their person stopped (C11-1). */
const SHARE_UNREAD =
  "Align: this machine is signed in to Align again, but has not yet heard from the Align server whether this session's sharing was stopped on the web meanwhile (a session stopped there is not shared again), so nothing was asked for. Run `align sync` in a terminal, then type `::align share` here again.";

/** The same for this session in `::align share --dir` (E2E-AGENT cycle 12 C12-3): the rule is made, this session waits. */
const DIR_UNREAD =
  "This session is not shared yet: this machine has not yet heard from the Align server whether its sharing was stopped on the web meanwhile (a session stopped there is not shared again). Run `align sync` in a terminal, then type `::align share` here.";

/**
 * A session whose share a sign-out or a lost workspace ended, while this sign-in has not read which shares their person
 * stopped on the web: no share path asks for it until that is known (`::align share`, C11-1; `::align share --dir`,
 * C12-3), as its notices are held back.
 */
function endedUnread(hot: HotState | null): boolean {
  return hot?.share?.state === "stopped" && !!hot.share_now?.unread && (hot.share.ended === "device_signed_out" || hot.share.ended === "access_lost");
}

/** The same for `::align goals` (C11-6): every workspace's goals are cached, and the terminal lists them by workspace. */
const MULTI_WORKSPACE_GOALS =
  "Align: this machine reaches more than one workspace and none is the default, so `::align goals` can't tell which this session's is. Run `align goals` in a terminal to list each workspace's goals (`align goals --workspace <name>` for one); `align share --latest --workspace <name> --goal <goal>` shares this session in the one you pick.";

/** The cached workspace, other than `except`, with a goal `arg` names (by id or title prefix), and that goal. */
function goalElsewhere(home: string, except: string | null, arg: string): { feed: FeedFile; goal: Goal } | null {
  for (const f of feeds(home)) {
    if (f.workspace_id === except) continue;
    const goal = f.goals.find((g) => g.id === arg) || f.goals.find((g) => g.title.toLowerCase().startsWith(arg.toLowerCase()));
    if (goal) return { feed: f, goal };
  }
  return null;
}

/** The same for `::align share --dir`, which can't name a workspace either: the terminal command for this folder (C7-3). */
function multiWorkspaceDir(cwd: string | null): string {
  const arg = cwd ? shellWord(gitInfo(cwd)?.toplevel || cwd) : "<folder>";
  return `Align: this machine reaches more than one workspace and none is the default, so \`::align share --dir\` can't tell which. Run \`align share --dir ${arg} --workspace <name> --goal <goal|none>\` in a terminal.`;
}

/** No cached goal matches: say when the goals were fetched, and that a goal created moments ago arrives with the next
 *  sync (this command starts one), so trying again shortly works. */
function noCachedGoal(arg: string, feed: FeedFile | null): string {
  const when = feed?.fetched_at ? ` (goals fetched ${Math.max(0, Math.round((Date.now() - Date.parse(feed.fetched_at)) / 1000))} s ago)` : "";
  return `Align: no cached goal matches "${arg}"${when}. A goal created just now arrives with the next sync, which starts now: try again in a few seconds, or run \`align goals --refresh\` in a terminal. \`::align goals\` lists the cached ones.`;
}

/** The folder rule a new `--dir` rule for `dir` replaces, in words (as `align share --dir` says it). */
function replacedRule(home: string, dir: string): string | null {
  const prev = matchRule(readRules(home), dir);
  if (!prev || prev.dir !== realDir(dir)) return null;
  const title = (prev.goal_id && readJson<FeedFile>(layout.feed(home, prev.workspace_id))?.goals.find((g) => g.id === prev.goal_id)?.title) || prev.goal_title;
  return `${clean(prev.workspace_name, 80)}, ${title ? `"${clean(title, 100)}"` : "no goal"}`;
}

// ---- ::align dispatcher ----------------------------------------------------------------------------------------

export function commandUncounted(home: string, harness: Harness, sid: string, cwd: string | null, line: string): string {
  const lid = localId(harness, sid);
  const hot = readHot(home, lid);
  const parts = line.replace(/^\s*::align\s*/i, "").trim();
  const [verbRaw, ...rest] = parts.split(/\s+/);
  const verb = (verbRaw || "status").toLowerCase();
  let arg = rest.join(" ").trim();
  const ts = new Date().toISOString();
  const spool = (command: "share" | "unshare" | "bind", a: string | null) =>
    spoolWrite(home, { type: "command", harness, native_id: sid, cwd, command, arg: a, ts });
  switch (verb) {
    case "not":
    case "dismiss":
    case "quiet":
    case "suggestions":
      return suggestionCommand(home, lid, hot?.share?.state === "shared" ? "move" : "initial", cwd, verb, arg, ts);
    case "drift":
      return driftFeedback(home, lid, arg, ts);
    case "question":
    case "questions":
      if (arg.toLowerCase() !== "withdraw") return "Align: `::align question withdraw` takes back this session's waiting question to the goal's owner. `align questions` lists the ones this machine sent.";
      spoolWrite(home, { type: "question_withdraw", local_id: lid, ts });
      return "Align: taking back this session's question to the goal's owner, if one is waiting. The owner will see it as withdrawn.";
    case "status": {
      const inj = readInjected(home, lid);
      const latch = readJsonStrict<Latch>(layout.latch(home, lid));
      // A folder rule's share asked for at the start that the sync has not made yet (its first seconds): on its way, with
      // the goal the model already has, never "private" and "none" next to "In context: goal" (cycle 10, section 5).
      const coming = !hot?.share && inj.rule_share && Date.now() - Date.parse(inj.rule_share.at) < 10 * 60_000 ? inj.rule_share : null;
      const comingGoal = coming?.goal_id ? feedGoal(home, coming.workspace_id, coming.goal_id) : null;
      const opened = inj.opened_epoch;
      const current = hot?.share?.state === "shared" || hot?.share?.state === "pending";
      const opening = opened && (hot?.share?.state === "shared" || (hot?.share?.state === "suspended" && opened.resumed)) &&
        !hot?.epochs_seen?.includes(opened.epoch_id) && Date.now() - Date.parse(opened.at) <= 10 * 60_000 ? opened : null;
      const goal = opening ? opening.goal : hot?.goal;
      const lines = [
        `Align status (this message stays local; the model does not see it)`,
        `  Sharing:  ${hot?.share ? `${hot.share.state} with ${hot.share.workspace_name}` : coming ? `pending with ${coming.workspace_name} (folder rule; the next sync shares it)` : "private"}`,
        `  Goal:     ${
          hot?.share?.state === "suspended" && !opening
            ? "none (the alignment that set it no longer applies; `::align bind <goal>` picks one)"
            : goal
              ? `${goal.title} (v${goal.version}, ${goal.status})`
              : comingGoal
                ? `${comingGoal.title} (v${comingGoal.version}, ${comingGoal.status})`
                : coming?.goal_title
                  ? coming.goal_title
                  : "none"
        }`,
        opening || (current && hot?.binding) || coming
          ? `  Sharing source: ${epochOriginLabel(opening ? opening.origin : coming ? "folder_rule" : hot?.binding?.origin)}`
          : "",
        (() => {
          const next = nextBinding(hot, inj);
          return next && inj.consumed_binding !== next.id ? `  Next prompt switches to: ${next.goal ? next.goal.title : "no goal"}` : "";
        })(),
        `  In context: ${inj.goal_id ? `goal v${inj.goal_version}` : "nothing from Align"}`,
        `  Stop latch: ${
          latch.state === "absent"
            ? "off"
            : latch.state === "ok" && latch.value.stopped
              ? latch.value.ended && latch.value.reshare
                ? `on (tools blocked; sharing ended (${endedWhyWords(latch.value.ended, true, !!latch.value.relogin, true)}): ${shareAgainWords(!!latch.value.unread, "here")}, after which it can be resumed from the web)`
                : latch.value.ended && latch.value.login
                  ? `on (tools blocked; sharing ended, this machine signed out: ${latchWayOut(lid, false, "user", null, { login: true }, true)})`
                  : latch.value.ended
                    ? `on (tools blocked; sharing ended, so ${latchWayOut(lid, false, "user", latch.value.release?.goals.length ? latch.value.release : null, { lost: latch.value.ended === "access_lost" }, true)})`
                    : "on (tools blocked)"
              : "unreadable (tools blocked)"
        }`,
        holdLine(home, lid, cwd),
        ...openRequests(hot, inj).map((r) =>
          requestState(r, inj.requests_seen?.[r.id]) === "pending"
            ? `  Request:  ${requestLine(r)}; \`::align accept ${requestShortId(r.id)}\` or \`::align decline ${requestShortId(r.id)}\``
            : r.type === "replan"
              ? `  Request:  ${requestLine(r)}; delivered to the agent to draft a plan, not declined; \`::align accept ${requestShortId(r.id)}\` to agree to its plan or \`::align decline ${requestShortId(r.id)}\``
              : `  Request:  ${requestLine(r)}; delivered to the agent, not declined; \`::align decline ${requestShortId(r.id)}\` to decline it`,
        ),
        `  Last sync: ${lastSync(home)}`,
        hot?.goal?.limits?.length ? `  Limits:   ${hot.goal.limits.length} on this goal; drift notice ${driftOn(home) ? "on" : "off"} (\`align config drift on|off\`)` : "",
        (() => {
          const r = matchRule(readRules(home), cwd);
          if (!r) return "";
          const title = (r.goal_id && readJson<FeedFile>(layout.feed(home, r.workspace_id))?.goals.find((g) => g.id === r.goal_id)?.title) || r.goal_title;
          return `  Folder rule: ${r.dir} shares new sessions with ${r.workspace_name}${title ? ` for "${title}"` : ""}`;
        })(),
      ];
      return lines.filter(Boolean).join("\n");
    }
    case "requests": {
      const list = (hot?.requests || []).slice(-10);
      if (!list.length) return "Align: no requests for this session.";
      const inj = readInjected(home, lid);
      return [
        "Align requests for this session (sent by people who can approve its goal):",
        ...list.map((r) => `  ${requestShortId(r.id)} ${requestLine(r)} [${stateLabel(requestState(r, inj.requests_seen?.[r.id]), r)}]`),
        "Answer with `::align accept <id>` or `::align decline <id>`.",
      ].join("\n");
    }
    case "accept":
    case "decline": {
      const inj = readInjected(home, lid);
      const answer = verb === "accept" ? "accepted" : "declined";
      const open = (hot?.requests || []).filter((r) => {
        const st = requestState(r, inj.requests_seen?.[r.id]);
        return st === "pending" || (st === "auto_accepted" && (answer === "declined" || r.type === "replan"));
      });
      const ref = arg.toLowerCase().replace(/^rq_/, "");
      const hits = ref ? open.filter((r) => r.id.toLowerCase().replace(/^rq_/, "").startsWith(ref)) : open;
      if (!hits.length) {
        const known = ref ? (hot?.requests || []).filter((r) => r.id.toLowerCase().replace(/^rq_/, "").startsWith(ref)) : [];
        if (known.length === 1) return `Align: the request ${requestShortId(known[0].id)} is already ${stateLabel(requestState(known[0], inj.requests_seen?.[known[0].id]), known[0])}, so it can't be ${answer} now.`;
        return ref ? `Align: no open request matches "${arg}". Type \`::align requests\` to list them.` : "Align: no request is waiting for an answer.";
      }
      if (hits.length > 1) return `Align: ${hits.length} requests match; use one of the ids: ${hits.map((r) => requestShortId(r.id)).join(", ")}.`;
      const r = hits[0];
      const who = clean(r.sender?.name, 50) || "the sender";
      // Accepting a switch_goal moves the session at the very next prompt, like `::align bind`: the binding is recorded
      // here from the cached goal, and the sync records the same one with the request's directive as its cause.
      let pendingId: string | undefined;
      let later = false;
      if (answer === "accepted" && r.type === "switch_goal" && r.target_goal && hot?.share) {
        const cached = readJson<FeedFile>(layout.feed(home, hot.share.workspace_id))?.goals.find((g) => g.id === r.target_goal!.id);
        if (cached && (!cached.bindable || cached.status !== "active")) return `Align: goal "${clean(cached.title, 100)}" can no longer be bound; \`::align decline ${requestShortId(r.id)}\` instead.`;
        if (cached && r.directive_id) {
          pendingId = randomId("pb_");
          chooseBinding(hot, inj, { id: pendingId, goal_id: cached.id, goal: snapshot(cached), cause: `directive:${r.directive_id}`, directive_id: null, origin: "switch_request" });
        } else later = true;
      }
      spoolWrite(home, { type: "request_answer", local_id: lid, request_id: r.id, answer, auto: false, ...(pendingId ? { pending_id: pendingId } : {}), ts });
      const seen = (inj.requests_seen = inj.requests_seen || {});
      seen[r.id] = { ...(seen[r.id] || {}), answer };
      writeInjected(home, lid, inj);
      // Which request: the model's line names it, and so does this (E2E-AGENT cycle 12, section 6).
      if (answer === "declined") return `Align: you declined ${who}'s request to ${requestWhat(r)} (${requestShortId(r.id)}); ${who} will see that.${seen[r.id].shown ? " The agent hears it at your next prompt." : ""}`;
      // Named as a decline names it: which request, and its short id (E2E-AGENT cycle 13, section 5).
      const which = `${who}'s request to ${requestWhat(r)} (${requestShortId(r.id)})`;
      if (r.type === "switch_goal" && later) return `Align: you accepted ${which}. This session moves to "${clean(r.target_goal?.title, 100)}" at the first prompt after Align has fetched that goal (the next sync).`;
      if (r.type === "switch_goal") return `Align: you accepted ${which}. From your next prompt this session counts toward ${endSentence(`"${clean(r.target_goal?.title, 100)}"`)}`;
      return `Align: you accepted ${which}; ${who} will see that. The agent hears it at your next prompt.`;
    }
    case "goals": {
      const feed = feedFor(home, hot, cwd);
      // No workspace of its own and several in reach with no default: say that, and how to pick one, not that no goals
      // are cached (E2E-AGENT cycle 11 C11-6).
      if (!feed && (readJson<MeFile>(layout.me(home))?.workspaces?.length ?? 0) > 1) return MULTI_WORKSPACE_GOALS;
      if (!feed) return "Align: no cached goals. Run `align goals --refresh` in a terminal.";
      const shown = feed.goals.slice(0, 12);
      const list = shown.map((g) => `  ${goalMark(g)} ${g.title} (${g.id}, v${g.version}, ${g.status})`);
      const age = feed.fetched_at ? `, fetched ${Math.max(0, Math.round((Date.now() - Date.parse(feed.fetched_at)) / 1000))} s ago` : "";
      const held = shown.some((g) => g.bindable && g.allocation?.held) ? [HELD_MARK] : [];
      return [`Align goals in ${feed.workspace_name} (* = you can bind to it now${age}; each sync fetches them again):`, ...list, ...held].join("\n");
    }
    // Typed by the person, never seen by the model: one of the two ways to answer the notice about commits (LIM-2510).
    case "commits": {
      const me = readJson<MeFile>(layout.me(home));
      if (!me || me.signed_out) return "Align: not signed in on this machine. Run `align login` in a terminal first.";
      const feed = hot?.share ? null : feedFor(home, hot, cwd);
      const ws = hot?.share ? { id: hot.share.workspace_id, name: hot.share.workspace_name } : feed ? { id: feed.workspace_id, name: feed.workspace_name } : null;
      if (!ws) return "Align: which workspace? Run `align data-sharing commits --workspace <name>` in a terminal.";
      const name = clean(ws.name, 80);
      const choice = arg.toLowerCase();
      if (choice === "yes" && commitsAccepted(home, ws.id) !== null) return `Align: already on for what this computer shares with ${name}. \`::align commits no\` turns it off.`;
      const here = personTypingHere(harness);
      if (choice === "yes" && !here) return `Align: nothing changed. Only a person can accept this, and Align can't tell here that a person is typing. Run ${inTerminal(ws.id)} in your own terminal.`;
      if (choice === "yes" && commitsJustShown(home, ws.id)) {
        answerCommits(home, ws.id, true);
        return `Align: ${COMMITS_ON} ${name}. \`::align commits no\` turns it off.`;
      }
      if (choice === "no") {
        // Turning it off always works. A question nobody has answered becomes a lasting no only where a person is
        // known to be typing; elsewhere (a program, Codex) it stays open, and nothing is recorded meanwhile.
        if (!here && commitsUnanswered(home, ws.id))
          return `Align: ${COMMITS_OFF} ${name}, and what you share otherwise is unchanged. Align can't tell here that a person is typing, so it may ask again. To say no for good, run ${inTerminal(ws.id, "off")} in your own terminal.`;
        answerCommits(home, ws.id, false);
        return `Align: ${COMMITS_OFF} ${name}. What you share otherwise is unchanged.${commitsKept(home, ws.id)}`;
      }
      if (choice && choice !== "yes") return "Align: usage is `::align commits`, `::align commits yes` or `::align commits no`.";
      return [choice === "yes" ? "Align: read this first. Nothing has changed yet." : "", commitsNotice(home, ws, harness)].filter(Boolean).join("\n");
    }
    case "share": {
      const dirMode = /(^|\s)--dir(\s|$)/.test(arg);
      arg = arg.replace(/(^|\s)--dir(?=\s|$)/, " ").trim();
      const signals = /(^|\s)--signals(\s|$)/.test(arg);
      arg = arg.replace(/(^|\s)--signals(?=\s|$)/, " ").trim();
      const already = hot?.share && (hot.share.state === "shared" || hot.share.state === "pending");
      if (already && !dirMode) return `Align: this session is already shared with ${hot!.share!.workspace_name}.`;
      const confirm = /\s*(confirm|--yes|-y)$/i.test(arg);
      arg = arg.replace(/\s*(confirm|--yes|-y)$/i, "").trim();
      const me = readJson<MeFile>(layout.me(home));
      if (!me || me.signed_out) return "Align: not signed in on this machine. Run `align login` in a terminal first.";
      // Stopped by its person while it was shared there; not one whose share a sign-out or a lost workspace had ended
      // before `align stop-sharing` freed its tools, which the server shares again.
      // Stopped from its workspace, and its sharing stopped or its history deleted since: the stop holds and it is not
      // shared again (LIM-2441; `stopOutlivesShare`, from the hot file).
      if (
        hot?.share_now?.stopped &&
        (hot.share ? hot.share.state === "stopped" && (hot.share.ended ?? "sharing_ended") === "sharing_ended" : !!hot.prior_share)
      )
        return `Align: ${STOP_HOLDS_NO_SHARE}`;
      if (!dirMode && hot?.share?.state === "stopped" && hot.prior_share?.stopped && (hot.share.ended ?? "sharing_ended") === "sharing_ended") return `Align: ${stoppedForGoodWords(lid, "type `::align share` here")}`;
      // A share a sign-out or a lost workspace ended, while this sign-in has not read which shares their person stopped
      // on the web: one stopped there is never shared again, so nothing is asked for until that is known (C11-1).
      if (!dirMode && endedUnread(hot)) return SHARE_UNREAD;
      // Shared before in a workspace this machine can't reach now (its person was removed from it, say): shared again
      // only there, never into the default workspace, which would file that workspace's work under another (cycle 8).
      const own = hot?.share;
      if (!dirMode && own && !(me.workspaces || []).some((w) => w.id === own.workspace_id)) {
        return `Align: ${outOfReachWords(own.workspace_name, lid, fs.existsSync(layout.latch(home, lid)) || fs.existsSync(layout.hold(home, lid)), fs.existsSync(layout.latch(home, lid)))}`;
      }
      const feed = feedFor(home, hot, cwd);
      // With no workspace of its own, no default and more than one in reach, no goal can be looked up either: say why
      // first, whatever goal was named, rather than that the goal is not cached (C4-7); a folder rule can't tell which
      // either (C7-3).
      if (!feed && (me.workspaces?.length ?? 0) > 1) return dirMode ? multiWorkspaceDir(cwd) : MULTI_WORKSPACE;
      // Shared before (its share ended, say by a sign-out): with no goal named it shares toward the goal it had, while
      // that goal can still be bound (N8).
      const before = !arg && !dirMode && hot?.goal ? feed?.goals.find((g) => g.id === hot.goal!.id && g.bindable && g.status === "active") || null : null;
      // With no goal named, in a folder a rule covers in this workspace: the rule's goal, as a session started there gets
      // (`::align share` in a session that started before the rule), and `--dir` keeps the rule's goal rather than
      // replacing it with none, which `--dir none` asks for (E2E-AGENT cycle 12, section 6).
      const noGoal = dirMode && arg.toLowerCase() === "none";
      if (noGoal) arg = "";
      const rule = !arg && !noGoal && !before && feed ? matchRule(readRules(home), cwd) : null;
      const ruleGoal =
        rule && feed && rule.workspace_id === feed.workspace_id && rule.goal_id && (!dirMode || rule.dir === realDir(gitInfo(cwd || "")?.toplevel || cwd || ""))
          ? feed.goals.find((g) => g.id === rule.goal_id && g.bindable && g.status === "active") || null
          : null;
      const shown = shownGoalSuggestion(home, lid, "initial", feed, null);
      const offered = dirMode ? null : shown;
      type SharePreview = {
        workspace: string | null;
        workspaceName: string | null;
        goal: string | null;
        title: string | null;
        version: number | null;
        from: string;
        signals: boolean;
        suggestion: GoalSuggestion | null;
        scope: string | null;
        pairing: string | null;
      };
      const freshPreview = dirMode
        ? "Align: preview sharing first. Type `::align share --dir` with the goal and options you want for a new preview."
        : "Align: preview sharing first. Type `::align share` or `::align share <goal>` for a new preview.";
      const previewPath = layout.suggestionSharePreview(home, lid);
      const savedPreview = readJson<{ choice: SharePreview; at: number } | true>(previewPath);
      const pending = savedPreview === true ? null : savedPreview?.choice;
      if (confirm && pending && !arg && !noGoal && pending.goal) arg = pending.goal;
      const savePreview = (choice: SharePreview) => writeJsonAtomic(previewPath, { choice, at: Date.now() });
      const consumePreview = (choice: SharePreview) => {
        if (!pending || savedPreview === true || !savedPreview || !choice.workspace || !choice.pairing) return false;
        const age = Date.now() - savedPreview.at;
        if (!(age >= 0 && age < 600_000) || JSON.stringify(pending) !== JSON.stringify(choice)) return false;
        try {
          fs.unlinkSync(previewPath);
          return true;
        } catch {
          return false;
        }
      };
      const scopeChoice = (goal: Goal | null, from: string, scope: string | null): SharePreview => ({
        workspace: feed?.workspace_id ?? null, workspaceName: feed?.workspace_name ?? null,
        goal: goal?.id ?? null, title: goal?.title ?? null, version: goal?.version ?? null, from, signals,
        suggestion: shown?.suggestion ?? null, scope, pairing: me.device?.id ?? null,
      });
      if (!arg && offered && !before && !ruleGoal && !(confirm && pending)) {
        if (offered.goals.length > 1) return "Align: more than one goal may fit. Type `::align share <goal>` to pick one or `::align dismiss` to skip.";
        if (confirm) return "Align: preview this suggestion with `::align share`, then confirm the goal named in the preview.";
        arg = offered.goals[0].id;
      }
      const matches = offered && arg ? matchingSuggestionChoices(feed, arg) : null;
      if (matches && matches.length > 1) return "Align: more than one goal matches that name. Type `::align goals` to find the id of the one you want.";
      const goal = matches ? matches[0] ?? null : arg && feed ? feed.goals.find((g) => g.id === arg) || feed.goals.find((g) => g.title.toLowerCase().startsWith(arg.toLowerCase())) || null : before || ruleGoal;
      if (arg && !goal) {
        if (confirm && pending) return freshPreview;
        // Shared before in its own workspace, which is in reach, and the goal named is another workspace's: it is shared
        // again only there, as the out-of-reach answer says, never "no cached goal matches" (cycle 9).
        const elsewhere = !dirMode && own ? feeds(home).find((f) => f.workspace_id !== own.workspace_id && f.goals.some((g) => g.id === arg || g.title.toLowerCase().startsWith(arg.toLowerCase()))) : undefined;
        if (elsewhere && own) return `Align: ${otherWorkspaceWords(own.workspace_name, elsewhere.workspace_name)}`;
        // Not shared before, and the goal is another cached workspace's: `::align share` shares this session in its
        // folder rule's workspace (or the default), so say which, and the terminal command for the one named (C11-6).
        const other = feed ? goalElsewhere(home, feed.workspace_id, arg) : null;
        if (other && feed) {
          const r = matchRule(readRules(home), cwd);
          const why = dirMode ? "`::align share --dir` makes a rule for that workspace" : r && r.workspace_id === feed.workspace_id ? "this folder's rule shares sessions there" : "it is this machine's default workspace";
          const toward = `--workspace ${nameInCommand({ id: other.feed.workspace_id, name: other.feed.workspace_name })} --goal ${nameInCommand({ id: other.goal.id, name: other.goal.title })}`;
          const how = dirMode
            ? `\`align share --dir ${cwd ? shellWord(gitInfo(cwd)?.toplevel || cwd) : "<folder>"} ${toward}\``
            : `\`align share ${lid.slice(0, 8)} ${toward}\``;
          return `Align: "${clean(other.goal.title, 100)}" is a goal of ${clean(other.feed.workspace_name, 80)}, and \`::align share\` here shares this session with ${clean(feed.workspace_name, 80)} (${why}). To share it toward that goal, run ${how} in a terminal.`;
        }
        return noCachedGoal(arg, feed);
      }
      // A goal the cached feed says this person can't bind yet: said now, never "sharing requested" and a failure later.
      if (!dirMode && goal && !goal.bindable) {
        return confirm && pending ? freshPreview : `Align: you can't share sessions on "${goal.title}": ${whoCanShareOn(goal, me, feed!.workspace_id)}`;
      }
      if (dirMode) {
        if (!feed) return "Align: no cached workspace. Run `align goals --refresh` in a terminal.";
        if (!cwd) return "Align: this session has no working folder to share.";
        if (goal && !goal.bindable) return `Align: you can't share sessions on "${goal.title}": ${whoCanShareOn(goal, me, feed.workspace_id)}`;
        const dir = gitInfo(cwd)?.toplevel || cwd;
        const replaces = replacedRule(home, dir);
        const preview = scopeChoice(goal, "session start", JSON.stringify([dir, replaces, already ? "shared" : hot?.prior_share?.stopped ? "stopped" : endedUnread(hot) ? "unread" : "private"]));
        if (confirm && !consumePreview(preview)) return freshPreview;
        if (signals && !personTypingHere(harness)) return signalsNeedTerminal(["--dir", dir, "--workspace", feed.workspace_id, "--goal", goal?.id ?? "none"]);
        if (!confirm) {
          savePreview(preview);
          return [
            `Align folder share preview (nothing changes yet):`,
            `  Folder: ${dir} (stays on this machine)`,
            `  Every new session started in it is shared with ${feed.workspace_name}${goal ? ` for "${goal.title}"${goal === ruleGoal ? " (the goal its rule has now; `::align share --dir none` for no goal)" : ""}` : " with no goal"}, from its start.${goal ? heldNote(goal) : ""}`,
            replaces ? `  This replaces the current rule (${replaces}).` : "",
            `  ${FOLDER_SHARE_SCOPE}`,
            `  ${already ? "This session is already shared." : hot?.prior_share?.stopped ? "This session stays private: its sharing was stopped (or its history deleted)." : endedUnread(hot) ? DIR_UNREAD : "This session is shared too."} Forks stay private. \`::align unshare\` in a session stops sharing it from then on.`,
            `  Sent per session: the coding app, a hash of the repository, start time, an epoch, and per-request token counts with model, basis and estimated list cost.`,
            `  ${commitsLine(home, feed.workspace_id, clean(feed.workspace_name, 80), !runByProgram())}`,
            `  ${signalsPreview(signals)}`,
            `  ${RESULTS_PREVIEW}`,
            `  This share sends no prompts, replies, tool input, tool output or file contents.`,
            `Type \`::align share --dir ${signals ? "--signals " : ""}${noGoal ? "none " : arg ? `${arg} ` : ""}confirm\` to turn it on.`,
          ]
            .filter(Boolean)
            .join("\n");
        }
        setRule(home, { dir, workspace_id: feed.workspace_id, workspace_name: feed.workspace_name, goal_id: goal ? goal.id : null, goal_title: goal ? goal.title : null, signals });
        // A session its person stopped sharing (or whose history was deleted) stays private: only `::align share` or
        // `align share` shares it again (C6-1).
        const kept = !already && !!hot?.prior_share?.stopped;
        // Its share ended, and whether its person stopped it on the web is not read yet: not asked for (C12-3).
        const waits = !already && !kept && endedUnread(hot);
        if (!already && !kept && !waits) spoolWrite(home, { type: "command", harness, native_id: sid, cwd, command: "share", arg: goal ? goal.id : null, workspace: feed.workspace_id, rule_dir: dir, signals, origin: manualShareOrigin(home, lid, feed.workspace_id, goal?.id), ts });
        const self = already ? "" : kept ? " This session stays private: its sharing was stopped (or its history deleted)." : waits ? ` ${DIR_UNREAD}` : goal ? " This session too; your next prompt carries the goal." : " This session too, with no goal (its usage counts as unallocated).";
        return `Align: new sessions in ${dir} are now shared with ${feed.workspace_name}${goal ? ` for "${goal.title}"` : ""}.${replaces ? ` This replaces the current rule (${replaces}).` : ""}${self}${goal ? heldNote(goal) : ""} \`::align unshare --dir\` turns it off.${askCommitsAfter(home, { id: feed.workspace_id, name: feed.workspace_name }, harness)}`;
      }
      const from = hot?.share || hot?.prior_share ? "now" : "session start";
      if (!feed) return "Align: no cached workspace. Run `align goals --refresh` in a terminal.";
      const preview = scopeChoice(goal, from, cwd ? realDir(cwd) : null);
      if (confirm && !consumePreview(preview)) return freshPreview;
      if (signals && !personTypingHere(harness)) return signalsNeedTerminal([lid.slice(0, 8), "--workspace", feed.workspace_id, "--goal", goal?.id ?? "none", ...(from === "now" ? ["--from", "now"] : [])]);
      if (!confirm) {
        savePreview(preview);
        return [
          `Align share preview for this session (nothing uploaded yet):`,
          `  Workspace: ${feed?.workspace_name || "your default workspace"}`,
          `  Goal: ${goal ? `${goal.title}${before ? " (the goal it had before)" : goal === ruleGoal ? " (this folder's rule's goal)" : ""}` : "none (unallocated)"}; counts from ${from}.${goal ? heldNote(goal) : ""}`,
          `  Sent: the coding app, a hash of the repository, start time, an epoch, and per-request token counts with model, basis and estimated list cost.`,
          `  ${commitsLine(home, feed.workspace_id, clean(feed.workspace_name, 80), !runByProgram())}`,
          `  ${signalsPreview(signals)}`,
          `  ${RESULTS_PREVIEW}`,
          `  This share sends no prompts, replies, tool input, tool output or file contents.`,
          `Type \`::align share ${signals ? "--signals " : ""}${arg ? `${arg} ` : ""}confirm\` to share.`,
        ].join("\n");
      }
      invalidatePastOffer(home);
      // The workspace whose goals it read (the one the session had, or the default): a device with two workspaces and
      // no default would otherwise not know which (C3-6).
      const suggested = offered?.goals.some((g) => g.id === goal?.id) ? offered.suggestion.origin : null;
      spoolWrite(home, { type: "command", harness, native_id: sid, cwd, command: "share", arg: goal ? goal.id : null, workspace: feed?.workspace_id, signals, origin: suggested ?? manualShareOrigin(home, lid, feed?.workspace_id, goal?.id), ts });
      if (offered) saveSuggestionReply(home, lid, "initial", suggested ? "accepted" : "changed", goal?.id ?? null, ts);
      const asked = askCommitsAfter(home, { id: feed.workspace_id, name: feed.workspace_name }, harness);
      return goal
        ? `Align: sharing requested toward "${goal.title}". The next sync asks the Align server for it (within a few seconds); once it is shared, your next prompt carries the goal.${heldNote(goal)}${asked}`
        : `Align: sharing requested with no goal (its usage counts as unallocated; \`::align bind <goal>\` picks one). The next sync asks the Align server for it (within a few seconds).${asked}`;
    }
    case "unshare":
    case "stop":
      if (/(^|\s)--dir(\s|$)/.test(arg)) {
        const removed = removeRule(home, cwd || "");
        if (!removed) return "Align: no folder rule covers this folder.";
        return `Align: new sessions in ${removed.dir} are private again. Sessions already shared stay shared; \`::align unshare\` stops this one.`;
      }
      spool("unshare", null);
      {
        // A folder rule's share not made yet is not on its way any more.
        const inj = readInjected(home, lid);
        if (inj.rule_share) {
          delete inj.rule_share;
          writeInjected(home, lid, inj);
        }
      }
      return "Align: this session will stop sharing. Usage from now on stays on this machine. Shared history is kept until you run `align delete-history`.";
    case "bind": {
      const confirming = /(?:^|\s)(confirm|--yes|-y)$/i.test(arg);
      if (confirming) arg = arg.replace(/(?:^|\s)(confirm|--yes|-y)$/i, "").trim();
      if (!hot?.share) return "Align: this session is not shared. Type `::align share <goal>` first.";
      if (hot.share.state === "stopped") return "Align: this session is no longer shared. Type `::align share <goal>` to share it again.";
      if (!arg) return "Align: usage is `::align bind <goal>`.";
      const feed = feedFor(home, hot, cwd);
      const goal = feed ? feed.goals.find((g) => g.id === arg) || feed.goals.find((g) => g.title.toLowerCase().startsWith(arg.toLowerCase())) : null;
      // Another workspace's goal: a session counts only toward goals of the workspace it is shared with (C11-6).
      const other = goal ? null : goalElsewhere(home, hot.share.workspace_id, arg);
      if (other) return `Align: "${clean(other.goal.title, 100)}" is a goal of ${clean(other.feed.workspace_name, 80)}, and this session is shared with ${clean(hot.share.workspace_name, 80)}, so it counts only toward ${clean(hot.share.workspace_name, 80)}'s goals. \`::align goals\` lists them.`;
      if (!goal) return noCachedGoal(arg, feed);
      if (!goal.bindable) return `Align: you can't share sessions on "${goal.title}": ${whoCanShareOn(goal, readJson<MeFile>(layout.me(home)), feed!.workspace_id)}${goal.status === "active" ? " If an approved alignment lists this session, Align moves it there by itself." : ""}`;
      // Recorded here, so the very next prompt opens the epoch even before a sync runs (as `align bind` does).
      const inj = readInjected(home, lid);
      const id = randomId("pb_");
      const offered = shownGoalSuggestion(home, lid, "move", feed, hot.goal?.id ?? null);
      const suggested = offered?.goals.some((g) => g.id === goal.id) ? offered.suggestion.origin : null;
      const previewFile = layout.suggestionBindPreview(home, lid);
      const pendingPreview = readJson<{ scope: string; at: number } | true>(previewFile);
      if (confirming || pendingPreview || readJson(layout.suggestionSeen(home, lid, "move"))) {
        const me = readJson<MeFile>(layout.me(home));
        if (!me?.device || me.signed_out) return "Align: sign in on this machine before changing the goal.";
        const scope = JSON.stringify([me.device.id, hot.share.workspace_id, hot.share.session_key, hot.goal?.id ?? null,
          goal.id, goal.version, goal.title, offered?.suggestion ?? null]);
        const fresh = "Align: preview the binding first. Type `::align bind <goal>` for a new preview.";
        if (!confirming) {
          writeJsonAtomic(previewFile, { scope, at: Date.now() });
          return `Align binding preview for this session. It will count toward "${goal.title}" in ${hot.share.workspace_name} from the next prompt. Type \`::align bind ${goal.id} confirm\` to change the goal.${heldNote(goal)}`;
        }
        if (!pendingPreview || pendingPreview === true || pendingPreview.scope !== scope) return fresh;
        const age = Date.now() - pendingPreview.at;
        if (!(age >= 0 && age < 600_000)) return fresh;
        try {
          fs.unlinkSync(previewFile);
        } catch {
          return fresh;
        }
      }
      const origin = suggested ?? "hand";
      chooseBinding(hot, inj, { id, goal_id: goal.id, goal: snapshot(goal), cause: "manual", directive_id: null, origin });
      writeInjected(home, lid, inj);
      spoolWrite(home, { type: "command", harness, native_id: sid, cwd, command: "bind", arg: goal.id, pending_id: id, origin, ts });
      if (offered) saveSuggestionReply(home, lid, "move", suggested ? "accepted" : "changed", goal.id, ts);
      const h = readJsonStrict<HoldLatch>(layout.hold(home, lid));
      const kept = h.state === "ok" && Array.isArray(h.value?.holds) ? h.value.holds.filter((x) => x.goal_id !== goal.id).map((x) => x.goal_title) : [];
      return `${endSentence(`Align: from your next prompt this session counts toward "${goal.title}"`)}${heldNote(goal)}${keptHoldsNote(kept)}`;
    }
    case "task": {
      if (!willShare(home, hot, cwd)) return "Align: this session is not shared, so there is no one to tell.";
      if (!arg) return "Align: usage is `::align task <what this session is working on>`.";
      record(home, lid, [{ t: "task", at: ts, s: arg.slice(0, 120), g: goalNowOf(home, lid, hot) }]);
      return endSentence(`Align: sessions toward related goals will see this session is on "${arg.slice(0, 120)}"`);
    }
    case "claim": {
      if (!willShare(home, hot, cwd)) return "Align: this session is not shared, so there is no one to tell.";
      if (!arg) return "Align: usage is `::align claim <file> [what for]`.";
      const [file, ...why] = arg.split(/\s+/);
      const abs = path.resolve(cwd || "/", file);
      record(home, lid, [{ t: "claim", at: ts, p: abs, s: why.join(" ").slice(0, 120) || undefined, g: goalNowOf(home, lid, hot) }]);
      const until = new Date(Date.now() + CLAIM_MS).toTimeString().slice(0, 5);
      return `Align: ${display(abs, cwd)} is claimed by this session until ${until}. Sessions toward related goals get a note before editing it.`;
    }
    case "team":
    case "pod": {
      if (hot?.share?.state !== "shared" || !hot.goal) return "Align: this session is not bound to a goal, so there is no team work to show.";
      return podReport(home, lid, hot.share.workspace_id, hot.goal.id, cwd, 1500);
    }
    default:
      return "Align commands: `::align status`, `::align goals`, `::align share [--dir] [goal]`, `::align bind <goal>`, `::align unshare [--dir]`, `::align commits [yes|no]`, `::align task <label>`, `::align claim <file>`, `::align team`, `::align requests`, `::align accept|decline <id>`, `::align question withdraw`. They stay local and never reach the model.";
  }
}

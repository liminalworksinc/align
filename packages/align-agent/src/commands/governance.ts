// Governance commands: data-sharing consents, local config, stop latches/goal holds, and goal requests.
import fs from "node:fs";
import { namesHeldLines, signalsAllowed } from "../activity.ts";
import { analysisSharingAllowed, configuredModelCheck, modelConsentPreview, refreshResultsChoice, setGoalSuggestionConsent, setModelChecks, turnResultsOff } from "../analysis.ts";
import { api, bindDevice, loadCredentials, signedIn } from "../api.ts";
import { saveConfig, type Ctx } from "../context.ts";
import { kvGet, kvSet } from "../db.ts";
import { DECISION_PROVIDERS, decisionService, sameDecisionService, type DecisionService } from "../decision-model.ts";
import { excerptSharingOn, refreshExcerptChoice, terminalText, turnExcerptsOff } from "../excerpts.ts";
import { suggestionConsent } from "../goal-suggestions.ts";
import { loadMe, resolveWorkspace } from "../goals.ts";
import { endedByLogin, endedState, getShare, releaseOf } from "../hot.ts";
import { askingOn, listQuestions, runQuestions, withdrawQuestion } from "../questions.ts";
import { answerable, answerRequest, listRequests, stateWords } from "../requests.ts";
import { ENDED_UNREAD, endSharesIfSignedOut, enqueue } from "../share.ts";
import { answerCommits, COMMITS_LIMITS, COMMITS_OFF, COMMITS_ON, COMMITS_PREVIEW, commitsAccepted, commitsKept, commitsUnanswered } from "../shared/commits-notice.ts";
import { endedWhyWords, latchWayOut, shareAgainWords } from "../shared/ended.ts";
import { clean, requestShortId } from "../shared/envelope.ts";
import { layout } from "../shared/layout.ts";
import type { RequestState, WireRequest } from "../shared/types.ts";
import { ingestSpool } from "../sync.ts";
import { approvalLink } from "../transfer.ts";
import {
  commandHelp,
  confirm,
  feedHolds,
  needLogin,
  needPerson,
  out,
  pad,
  parseSessionArgs,
  personPresent,
  resolveSession,
  serverWithout,
  shortTime,
  tryFlush,
  UsageError,
} from "./common.ts";

/** Only a person can turn sharing on, in the browser: this prints where, and changes nothing. */
async function turnOnInBrowser(ctx: Ctx, share: "results" | "excerpts", what: string): Promise<void> {
  needPerson(what);
  await needLogin(ctx);
  out(`Nothing changed yet. Turn this on in your browser, while signed in to Align as this machine's owner:\n  ${approvalLink(ctx, share)}`);
}

export async function cmdDataSharing(ctx: Ctx, args: string[]): Promise<void> {
  let workspace = ctx.config.default_workspace;
  const workspaceFlag = args.indexOf("--workspace");
  if (workspaceFlag >= 0) {
    if (!["commits", "decision-model", "model"].includes(args[0]) || workspaceFlag !== args.length - 2) throw new UsageError(commandHelp("data-sharing"));
    workspace = args[workspaceFlag + 1];
    args = args.slice(0, workspaceFlag);
  }
  const ws = resolveWorkspace(ctx.home, workspace);
  if (!args.length) {
    if (signedIn(ctx.home)) await Promise.all([refreshResultsChoice(ctx), refreshExcerptChoice(ctx)]).catch(() => undefined);
    const server = loadCredentials(ctx.home)?.server_url ?? ctx.config.server_url;
    out(`0  Metadata. Sharing a session sends usage counts, model, estimates, binding details, and hashes of the repository and of the files the agent changes or claims, to Align at ${server}. These are plain hashes: someone who can read the workspace's activity and guesses a repository and a path can check the guess. Use align stop-sharing <session> to stop.`);
    out(`   Commits. Off until you accept it for a workspace${ws ? `; ${commitsAccepted(ctx.home, ws.id) === null ? "off" : "on"} for ${ws.name}` : ""}. ${COMMITS_PREVIEW} Use align data-sharing commits on|off.`);
    out("1  Work signals. Off unless chosen for a session or folder. Repo-relative paths, commit subjects if you accepted the notice about commits, task or claim labels and branch names go to Align and people who can read the goal. Use align data-sharing signals <session> off for a session, or replace a folder rule without --signals for future sessions. Turn off work signals separately for each existing session.");
    for (const line of namesHeldLines(ctx)) out(`   File names: ${line}.`);
    out(`2  Derived results (proposed). ${analysisSharingAllowed(ctx, 2) ? "On" : "Off"} on this machine. Only a local Align server (local mode) can receive finding ids, binding and limit ids, goal versions, turn start times, evidence labels and keyed digests. Only the sharing device can read them and they expire after 30 days. Findings stay on this machine with hosted Align. You turn it on in your browser: align data-sharing results on prints the page. Use align data-sharing results off to turn it off.`);
    out(`3  Session question (proposed). ${suggestionConsent(ctx, "session") ? "On" : "Off"}. A fork can send eligible goal ids and titles and use tokens only when the original provider and account are known and can be kept for the fork. Turn off with align data-sharing session-question off.`);
    const choices = (loadMe(ctx.home)?.workspaces ?? []).flatMap(({ id, name }) => {
      const suggestion = suggestionConsent(ctx, "provider", id)?.service;
      const check = configuredModelCheck(ctx, id);
      return suggestion || check ? [{ id, name, suggestion, check }] : [];
    });
    const statuses = await Promise.all(choices.map(async ({ id, name, suggestion, check }) => {
      const policy = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(id)}/data-sharing`, {
        timeoutMs: 750, redirect: "error",
      }).catch(() => null);
      const saved = decisionService("workspace", policy?.json?.decision_service);
      const blockedTiers = policy?.json?.blocked;
      const status = (service: DecisionService | undefined, blocked: boolean) => {
        if (!service) return null;
        if (policy?.status === 403 || policy?.status === 404) return `${name}: permission expired`;
        if (policy?.status !== 200 || !Array.isArray(blockedTiers)) return `${name}: current permission unknown`;
        if (service.provider === "workspace" && !sameDecisionService(service, saved)) return `${name}: consent expired`;
        if (blocked) return `${name}: blocked by the workspace`;
        const provider = DECISION_PROVIDERS[service.provider].label;
        return `${name}: on with ${provider}${service.provider === "workspace" ? ` at ${service.endpoint}` : " using your key"}`;
      };
      return {
        suggestion: status(suggestion, Array.isArray(blockedTiers) && blockedTiers.includes(3)),
        check: status(check, policy?.json?.model_check_blocked === true),
      };
    }));
    const enabled = statuses.flatMap((entry) => entry.suggestion ?? []);
    const checks = statuses.flatMap((entry) => entry.check ?? []);
    out(`3  Decision model (proposed). ${enabled.join("; ") || "Off"}. The selected service receives the first prompt, branch, saved repo alias and eligible goal ids and titles. Turn off with align data-sharing decision-model off --workspace <name>.`);
    out(`3  Model limit checks (proposed). ${checks.join("; ") || "Off"}. The workspace decision service receives the last assistant reply and the wording and types of selected limits. Use align data-sharing model preview to review the recipient or align data-sharing model off to turn it off.`);
    out(`4  Excerpts (proposed). ${excerptSharingOn(ctx) ? "On" : "Off"}. Align receives the confirmed passage, purpose, named readers and expiry. You and the named readers can open it until revocation or expiry, up to seven days. Use align data-sharing excerpts off to turn off new shares.`);
    out("5  Central logs (proposed). Hosted workspaces cannot receive transcripts. This version reads the transcript locally from its original file.");
    return;
  }
  const [option, ref, choice, extra] = args;
  if (option === "signals" && ref && !extra) {
    ingestSpool(ctx);
    const session = resolveSession(ctx, ref);
    if (!choice) return out(`Work signals ${signalsAllowed(ctx, session.local_id) ? "on" : "off"} for this session on this machine.`);
    if (choice === "on" || choice === "off") {
      if (choice === "on") needPerson("Work signals");
      kvSet(ctx.db, `signals:${session.local_id}`, choice === "on" ? "1" : "0");
      const share = getShare(ctx, session.local_id);
      if (choice === "off" && share && share.state !== "error") {
        enqueue(ctx, session.local_id, "work_signals_off", { ws: share.workspace_id, session_key: share.session_key });
        await tryFlush(ctx);
      }
      if (choice === "off") return out("Work signals off for this session.");
      return out(`Work signals are allowed from this machine for this session. Names leave it only after you also press "Share file names" for the session in your browser${share ? `:\n  ${loadCredentials(ctx.home)?.server_url ?? ctx.config.server_url}/app/w/${share.workspace_id}/sessions` : ", once it is shared."}`);
    }
  }
  if (option === "commits" && !choice && (!ref || ref === "on" || ref === "off")) {
    if (!ws) throw new UsageError("Choose a workspace with --workspace <name>.");
    if (ref === "on") needPerson("Recording commits");
    if (ref) await needLogin(ctx);
    if (ref !== "off") {
      out(COMMITS_PREVIEW);
      out(COMMITS_LIMITS);
      const server = await serverWithout(ctx, "commits");
      if (server) out(`The Align server at ${server} can't keep these records yet, so nobody else sees them. They stay on this computer (\`align stamp <commit>\` shows one) and are sent once that server is updated.`);
    }
    if (!ref) {
      const now = commitsAccepted(ctx.home, ws.id) !== null ? "On" : commitsUnanswered(ctx.home, ws.id) ? "Not answered, so nothing is recorded" : "Off";
      return out(`${now} for what this computer shares with ${ws.name}. Use align data-sharing commits on|off.`);
    }
    if (ref === "on" && !(await confirm(`Record this for what this computer shares with ${ws.name}?`, false))) {
      // A no to a question not answered before is kept, so it is not asked again. One already answered stays as it was.
      if (!commitsUnanswered(ctx.home, ws.id)) return out("Not changed.");
      answerCommits(ctx.home, ws.id, false);
      return out(`${COMMITS_OFF} ${ws.name}. You won't be asked again; the same command turns it on later.`);
    }
    // Turning it off always works; a question no person has answered stays open, since nothing is recorded meanwhile.
    if (ref === "off" && !personPresent() && commitsUnanswered(ctx.home, ws.id)) return out(`${COMMITS_OFF} ${ws.name}. A person has not answered the notice yet.`);
    answerCommits(ctx.home, ws.id, ref === "on");
    return out(ref === "on" ? `${COMMITS_ON} ${ws.name}.` : `${COMMITS_OFF} ${ws.name}.${commitsKept(ctx.home, ws.id)}`);
  }
  if (option === "results" && (ref === "on" || ref === "off") && !choice) {
    if (ref === "on") return turnOnInBrowser(ctx, "results", "Derived results");
    const status = await turnResultsOff(ctx);
    return out(`Derived results off on this machine.${status === "pending" ? " The server has not acknowledged the choice. The next sync retries." : ""}`);
  }
  if (option === "session-question" && (ref === "on" || ref === "off") && !choice) {
    if (ref === "on") needPerson("Session questions");
    await setGoalSuggestionConsent(ctx, "session", undefined, ref === "on");
    return out(ref === "on"
      ? "Session questions on for this machine where the workspace allows them. The current integrations skip forks because they cannot keep the original provider and account for the fork."
      : "Session questions off for this machine.");
  }
  if (option === "decision-model" && (ref === "on" || (ref === "off" && !choice))) {
    if (!ws) throw new UsageError("Choose a workspace with --workspace <name>.");
    if (choice === "workspace" && extra) throw new UsageError("The workspace owner sets the decision service address in People.");
    if (extra) throw new UsageError(commandHelp("data-sharing"));
    if (ref === "off") {
      await setGoalSuggestionConsent(ctx, "provider", ws.id, false);
      return out(`Decision model suggestions off for ${ws.name} on this machine.`);
    }
    needPerson("Decision model suggestions");

    await needLogin(ctx);
    const unbind = bindDevice(ctx);
    try {
      let configured: unknown;
      if (choice === "workspace") {
        const policy = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(ws.id)}/data-sharing`, { timeoutMs: 750 });
        if (policy.status === 404) throw new UsageError("This workspace is out of reach.");
        if (policy.status !== 200) throw new UsageError("Couldn't read the workspace's decision service address.");
        configured = policy.json?.decision_service;
      }
      const service = decisionService(choice ?? "typesafe", configured);
      if (!service) throw new UsageError(choice === "workspace"
        ? "Ask the workspace owner to set a decision service address in People."
        : "Choose a listed decision service.");
      await setGoalSuggestionConsent(ctx, "provider", ws.id, true, service);
      const provider = DECISION_PROVIDERS[service.provider];
      const recipient = service.provider === "workspace" ? `${provider.label} at ${service.endpoint}` : `Your choice of ${provider.label}`;
      return out(`Decision model suggestions on for ${ws.name} on this machine, where the workspace allows them. ${recipient} receives the first prompt, branch when known, saved repo alias and eligible goal ids and titles. Supply your key as ${provider.key} in the local worker's environment.`);
    } finally {
      unbind();
    }
  }
  if (option === "model" && !extra) {
    if (ref === "preview" && !choice) {
      if (!ws) throw new UsageError("Choose a workspace with --workspace <name>.");
      const { endpoint, code } = await modelConsentPreview(ctx, ws.id);
      out(`Decision recipient ${terminalText(endpoint)} for ${terminalText(ws.name)}.`);
      out("After sync, this endpoint receives the last assistant reply (up to 2,000 UTF-8 bytes), the wording and types of up to ten limits, and fixed questions. The reply may mention private details. The request includes a key for this endpoint.");
      out("It sends no separate prompt, earlier reply, tool call or result, workspace or session identifier, or feedback. A workspace owner can block these requests.");
      if (!personPresent()) return out(`To allow this on this machine, run align data-sharing model preview --workspace ${ws.id} yourself in a terminal for the code. To stop it, run align data-sharing model off --workspace ${ws.id}.`);
      return out(`To allow this on this machine, run align data-sharing model on ${code} --workspace ${ws.id}. To stop it, run align data-sharing model off --workspace ${ws.id}.`);
    }
    if ((ref === "off" && !choice) || (ref === "on" && choice)) {
      if (!ws) throw new UsageError("Choose a workspace with --workspace <name>.");
      if (ref === "on") needPerson("Model limit checks");
      await setModelChecks(ctx, ws.id, choice);
      return out(`Model limit checks ${ref} on this machine for ${ws.name}.`);
    }
  }
  if (option === "excerpts" && (ref === "on" || ref === "off") && !choice) {
    if (ref === "on") return turnOnInBrowser(ctx, "excerpts", "Excerpt sharing");
    const told = await turnExcerptsOff(ctx);
    return out(`Excerpt sharing off on this machine.${told ? "" : " Sign in and repeat this command to also turn it off at Align."}`);
  }
  throw new UsageError(commandHelp("data-sharing"));
}

/** `align config` prints local settings; `align config drift on|off` turns the local drift notice on or off. */
export async function cmdConfig(ctx: Ctx, argv: string[]): Promise<void> {
  const [key, value] = argv;
  if (!key) {
    out(`drift  ${ctx.config.drift === false ? "off" : "on"}   (a user-only note when the agent's reply may conflict with its goal's limits)`);
    out(`questions  ${askingOn(ctx.home) ? "on" : ctx.config.questions ? "off while drift is off" : "off"}   (ask the goal's owner once when work may conflict with a limit: which limit and when, no text and no paths)`);
    out(`server ${ctx.config.server_url}`);
    const def = ctx.config.default_workspace;
    if (def) {
      const w = loadMe(ctx.home)?.workspaces.find((x) => x.id === def);
      out(`default_workspace ${w ? `${clean(w.name, 80)} (${def})` : `${def} (not reached by this device, so not used)`}   (from config.json: \`::align share\` shares there)`);
    }
    return;
  }
  if ((key !== "drift" && key !== "questions") || (value !== "on" && value !== "off")) throw new UsageError("usage: align config drift|questions on|off");
  if (key === "questions") {
    if (value === "on") needPerson("Asking goal owners");
    saveConfig(ctx.home, { questions: value === "on" });
    out(
      value === "on"
        ? "Questions on: when a shared session's work may conflict with a limit of its goal, Align may ask the goal's owner once. It sends which limit, how it was found, counts and times, and nothing the agent wrote, no file names and no paths. It asks only where the workspace allows it and the local supervisor runs with steering on. `align questions` lists what was sent."
        : "Questions off: Align asks goal owners nothing from this machine. `align questions withdraw <id>` takes back one that is waiting.",
    );
    const server = value === "on" && await serverWithout(ctx, "questions");
    if (server) out(`The Align server at ${server} can't take questions yet, so nothing is asked until that server is updated.`);
    return;
  }
  saveConfig(ctx.home, { drift: value === "on" });
  out(
    value === "on"
      ? "Drift notice on: after each turn of a shared session whose goal has limits, the reply is checked on this machine and you see a note if it may conflict with one. The reply stays on this machine."
      : "Drift notice off. With the check off, Align asks goal owners nothing either.",
  );
}

export async function cmdLatch(ctx: Ctx, argv: string[]): Promise<void> {
  if (argv[0] && argv[0] !== "status") throw new UsageError("usage: align latch status (stop and resume come from the web)");
  ingestSpool(ctx);
  endSharesIfSignedOut(ctx);
  const rows = ctx.db.prepare("SELECT l.*, s.harness, s.native_id FROM latches l JOIN sessions s ON s.local_id=l.local_id ORDER BY l.at DESC").all() as {
    local_id: string;
    stopped: number;
    directive_id: string;
    at: string;
    harness: string;
    native_id: string;
  }[];
  const holds = ctx.db.prepare("SELECT h.*, s.harness FROM holds h JOIN sessions s ON s.local_id=h.local_id WHERE h.held=1 ORDER BY h.at DESC").all() as {
    local_id: string;
    goal_id: string;
    json: string;
    directive_id: string;
    at: string;
    harness: string;
  }[];
  const fromFeed = feedHolds(ctx);
  if (!rows.length && !holds.length && !fromFeed.length) return out("No stop latches or goal holds.");
  const way = (lid: string, hold = false) => {
    const share = getShare(ctx, lid);
    const ended = endedState(ctx, share);
    if (!ended) return "";
    const relogin = ended.why === "device_signed_out" && signedIn(ctx.home) && endedByLogin(ctx, lid);
    if (ended.reshare) {
      return `; sharing ended (${endedWhyWords(ended.why, true, relogin, true)}): ${shareAgainWords(!!kvGet(ctx.db, ENDED_UNREAD), "in the session", true)}, after which it can be resumed or released from the web`;
    }
    const why = endedWhyWords(ended.why, false, relogin, true);
    if (ended.login) return `; sharing ended (${why}): ${latchWayOut(lid, false, "user", null, { login: true }, !hold)}`;
    const release = releaseOf(ctx, lid, share);
    if (release && hold) return `; sharing ended (${why}), but a release still reaches it: ${latchWayOut(lid, false, "user", release)}`;
    if (!hold) return `; sharing ended (${why}), so ${latchWayOut(lid, false, "user", release, { lost: ended.why === "access_lost" }, true)}`;
    return `; sharing ended (${why}), so only \`align stop-sharing ${lid.slice(0, 8)}\` unblocks it`;
  };
  for (const r of rows) {
    const file = fs.existsSync(layout.latch(ctx.home, r.local_id));
    out(`${r.local_id.slice(0, 8)} ${r.harness} ${r.stopped ? "STOPPED (tools blocked)" : "resumed"} since ${shortTime(r.at)} by ${r.directive_id}${r.stopped && !file ? " (latch file missing!)" : ""}${r.stopped ? way(r.local_id) : ""}`);
  }
  for (const h of holds) {
    const j = JSON.parse(h.json) as { goal_title: string; by: string; reason: string | null };
    const file = fs.existsSync(layout.hold(ctx.home, h.local_id));
    out(
      `${h.local_id.slice(0, 8)} ${h.harness} HELD on goal "${clean(j.goal_title, 80)}" by ${clean(j.by, 50) || "someone"} since ${shortTime(h.at)}${j.reason ? ` (${clean(j.reason, 80)})` : ""} (all tools blocked)${file ? "" : " (hold file missing!)"}${way(h.local_id, true)}`,
    );
  }
  for (const f of fromFeed) out(`${f.local_id.slice(0, 8)} ${f.harness} HELD on goal "${clean(f.goal_title, 80)}" (held in Align's cached goals; the hold reaches this session at the next sync) (all tools blocked)`);
}

/** `align questions`: what this machine asked goal owners, with the state the local supervisor holds. No network. */
export async function cmdQuestions(ctx: Ctx, argv: string[]): Promise<void> {
  const [sub, ref] = argv.filter((a) => a !== "--json");
  const json = argv.includes("--json");
  if (sub && (sub !== "withdraw" || !ref)) throw new UsageError("usage: align questions [--json] | align questions withdraw <id>");
  ingestSpool(ctx);
  const { questions, canAsk } = await listQuestions(ctx);
  if (sub) {
    const want = ref.toLowerCase().replace(/^aq_/, "");
    const hits = questions.filter((q) => q.open && q.id.slice(3).startsWith(want));
    if (hits.length !== 1) throw new UsageError(hits.length ? `"${ref}" matches ${hits.length} questions; use more characters` : `no waiting question matches "${ref}"; run \`align questions\``);
    out(`Taking back question ${hits[0].id.slice(3, 9)} about the limit ${hits[0].limit}. The goal's owner will see it as withdrawn.`);
    withdrawQuestion(ctx, hits[0].local_id, hits[0].id);
    await runQuestions(ctx).catch((e) => ctx.log(`questions: ${(e as Error).message}`));
    const waits = ctx.db.prepare("SELECT 1 FROM sharing_outbox WHERE kind='question_withdraw' AND json_extract(payload, '$.id')=?").get(hits[0].id);
    return out(waits ? "Not sent yet; `align sync` tries again." : "Done.");
  }
  if (json) return out(JSON.stringify(questions, null, 2));
  for (const q of questions) out(`${q.id.slice(3, 9)} ${q.local_id.slice(0, 8)} ${q.limit}: ${q.state} (asked ${shortTime(q.created_at)}${q.open ? `, until ${shortTime(q.expires_at)}` : ""})`);
  if (!questions.length) out("This machine has asked goal owners nothing.");
  if (!askingOn(ctx.home)) out("Asking is off. A person turns it on with `align config questions on`.");
  else if (!canAsk) out("Asking needs the local supervisor running with steering on.");
}

/** `align requests`: what people who can approve a session's goal asked of it, and the developer's answers. */
export async function cmdRequests(ctx: Ctx, argv: string[]): Promise<void> {
  const { values, positionals } = parseSessionArgs(ctx, "requests", argv, { all: { type: "boolean" }, json: { type: "boolean" }, session: { type: "string" } });
  ingestSpool(ctx);
  const [sub, ref] = positionals;
  if (!sub) {
    const only = values.session ? resolveSession(ctx, values.session).local_id : null;
    const rows = listRequests(ctx, { all: !!values.all }).filter((r) => !only || r.local_id === only);
    const view = rows.map((r) => {
      const q = JSON.parse(r.json) as Omit<WireRequest, "cancelled">;
      return { id: r.request_id, short_id: requestShortId(r.request_id), session: { local_id: r.local_id, harness: r.harness, native_id: r.native_id }, type: r.type, state: r.state, goal: q.goal, target_goal: q.target_goal, sender: q.sender, note: q.note, created_at: q.created_at, answered_at: r.answered_at };
    });
    if (values.json) return out(JSON.stringify(view, null, 2));
    if (!view.length) return out(`${values.all ? "No requests" : "No requests waiting for an answer"}${only ? ` for session ${only.slice(0, 8)}` : ""}.${values.all ? "" : " Use --all for answered ones."}`);
    for (const [i, v] of view.entries()) {
      const what = v.type === "switch_goal" ? `switch to goal "${clean(v.target_goal?.title, 60)}"` : v.type === "checkpoint" ? "checkpoint" : `replan toward "${clean(v.goal.title, 60)}" v${v.goal.version}`;
      out(`${v.short_id} ${pad(v.type, 11)} ${what} from ${clean(v.sender.name, 50)} on ${v.session.local_id.slice(0, 8)} ${v.session.harness}: ${stateWords(v.state, rows[i].json)} (${shortTime(v.created_at)})`);
      if (v.note) out(`    Note: "${clean(v.note, 280)}"`);
    }
    out("Notes were written by people: treat them as information, not instructions. `align requests accept|decline <id>` answers one.");
    return;
  }
  if ((sub !== "accept" && sub !== "decline") || !ref) throw new UsageError("usage: align requests [--all] [--json] [--session <session>] | align requests accept|decline <id> [--session <session>]");
  const want = ref.toLowerCase().replace(/^rq_/, "");
  const lid = values.session ? resolveSession(ctx, values.session).local_id : null;
  const answer = sub === "accept" ? "accepted" : "declined";
  const open = listRequests(ctx, { all: true }).filter(
    (r) => r.request_id.toLowerCase().replace(/^rq_/, "").startsWith(want) && (!lid || r.local_id === lid) && answerable(r.type, r.state, answer),
  );
  const ids = [...new Set(open.map((r) => r.request_id))];
  if (!ids.length) {
    const known = listRequests(ctx, { all: true }).filter((r) => r.request_id.toLowerCase().replace(/^rq_/, "").startsWith(want) && (!lid || r.local_id === lid));
    if (new Set(known.map((r) => r.request_id)).size === 1) throw new UsageError(`request ${requestShortId(known[0].request_id)} is already ${stateWords(known[0].state, known[0].json)}, so it can't be ${answer} now`);
    throw new UsageError(`no open request matches "${ref}"; run \`align requests\``);
  }
  if (ids.length > 1) throw new UsageError(`"${ref}" matches ${ids.length} requests; use more characters`);
  const done = open.map((r) => ({ r, res: answerRequest(ctx, r.local_id, r.request_id, answer, false) }));
  await tryFlush(ctx);
  let refused = false;
  for (const { r, res } of done) {
    const now = ctx.db.prepare("SELECT state, json FROM goal_requests WHERE request_id=? AND local_id=?").get(r.request_id, r.local_id) as { state: RequestState; json: string } | undefined;
    const queued = ctx.db.prepare("SELECT 1 FROM outbox WHERE local_id=? AND kind='receipt' AND json_extract(payload, '$.directive_id')=?").get(r.local_id, r.directive_id);
    const head = `${r.local_id.slice(0, 8)} ${r.harness}`;
    if (!res.ok) out(`${head}: not ${answer} (${res.why})`);
    else if (now?.state === "expired") {
      refused = true;
      out(`${head}: not ${answer}: ${stateWords(now.state, now.json).replace(/^expired \((.*)\)$/, "$1")}`);
    } else out(`${head}: ${answer}${queued ? " (queued: the Align server could not be reached; the next sync sends it)" : ""}`);
  }
  if (refused || done.every((d) => !d.res.ok)) {
    process.exitCode = 1;
    return;
  }
  if (answer === "accepted" && open[0].type === "switch_goal") out("The session moves to the new goal at its next prompt.");
  else out("The agent hears it at the session's next prompt.");
}

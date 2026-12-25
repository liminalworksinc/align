import { canSeeAlignment } from "./alignments";
import { approvalSet } from "./approval";
import { canReadAsk } from "./asks";
import { canSeeBudgetRequest } from "./budgets";
import { all, get } from "./db";
import { goalObj, goalRow } from "./goals";
import { usd } from "./money.mts";
import { agentName } from "./plan-words.mts";
import { canReadGoal, type PolicyPrincipal } from "./policy";
import { memberName, need } from "./workspaces";
import { goalList, inline, iso } from "./text-core.mts";

// What was recorded, in words (v2_audit): each row is who, when, an action's code name and an object id. This turns a row
// into the sentence that follows the person's name ("put the agents on “Checkout finishes fast” on hold"), with a link to
// each thing it names, for one reader: a goal they can't read is "a goal you can't see". Two readers use it: the workspace
// record (owners, GET …/audit) and "Since you last looked" on Home (anyone, GET …/since), which leaves out what the reader
// may not know about. A row holds no more than that, so what a sentence adds is looked up: which version a goal got by the
// row's own time, which agent was stopped by the id of the stop its machine read, which is the row's object.

export type Part = string | { text: string; href: string };
export interface Told {
  say: Part[];
  /** The reader may know of it: they can read the thing it is about. */
  seen: boolean;
}

interface AuditRow {
  seq: number;
  at: string;
  actor_id: string | null;
  action: string;
  object_id: string | null;
}

const MONTH = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const month = (m: string) => MONTH.format(new Date(`${m}-01T00:00:00Z`));

/** What a launch did to its goal besides the new version. */
const LAUNCH_DID = { none: "", dropped: ", which drops the goal", achieved: ", which marks the goal achieved", active: ", which opens the goal again" };

/** One reader's view of the record: `tell(row)` is the row's sentence. Names and titles are looked up once. */
export function recordTeller(pp: PolicyPrincipal) {
  const base = `/app/w/${pp.wsId}`;
  const names = new Map<string, string>();
  const nameOf = (id: string | null) => {
    if (!id) return "someone";
    if (!names.has(id)) names.set(id, memberName(id));
    return names.get(id)!;
  };
  /** A person's name inside a sentence: one written right to left turns nothing around it. */
  const named = (id: string | null) => iso(nameOf(id));
  /** Whose thing it is, to this reader, in a sentence that opens with `actor`. */
  const whose = (id: string, actor: string | null) => (id === pp.userId ? "your" : id === actor ? "their" : `${named(id)}'s`);
  const goals = new Map<string, { part: Part; seen: boolean }>();
  const goal = (id: string | null) => {
    if (!id) return { part: "a goal" as Part, seen: false };
    if (!goals.has(id)) {
      const g = goalRow(pp.wsId, id);
      const seen = !!g && canReadGoal(pp, goalObj(g));
      goals.set(id, { seen, part: seen ? { text: g!.title, href: `${base}/goals/${id}` } : g ? "a goal you can't see" : "a goal that is gone" });
    }
    return goals.get(id)!;
  };
  const team = (id: string | null) => {
    const name = id && get<{ name: string }>("SELECT name FROM v2_pods WHERE ws_id = ? AND id = ?", pp.wsId, id)?.name;
    return name ? iso(name) : "a team that is gone";
  };
  /** One version of a goal, by its number or the time it was saved, and the status it moved the goal to, if it did. */
  function versionOf(goalId: string | null, by: "version" | "created_at", value: number | string) {
    const v = get<{ version: number; status: string; was: string | null }>(
      `SELECT v.version, v.status, (SELECT p.status FROM v2_goal_versions p WHERE p.goal_id = v.goal_id AND p.version = v.version - 1) AS was
       FROM v2_goal_versions v WHERE v.ws_id = ? AND v.goal_id = ? AND v.${by} = ? ORDER BY v.version DESC LIMIT 1`,
      pp.wsId,
      goalId,
      value,
    );
    return v && { version: v.version, became: v.was && v.was !== v.status ? (v.status as "active" | "achieved" | "dropped") : null };
  }
  const said = (seen: boolean, ...say: (Part | Part[])[]): Told => ({ seen, say: say.flat() });

  function proposal(row: AuditRow, verb: string): Told {
    const r = get<{ goal_id: string; requester_id: string; version: number | null }>("SELECT goal_id, requester_id, version FROM v2_change_requests WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
    if (!r) return said(false, `recorded a step on a proposal that is gone`);
    const g = goal(r.goal_id);
    const it: Part[] = [g.seen ? { text: `${whose(r.requester_id, row.actor_id)} proposal`, href: `${base}/record?cr=${row.object_id}` } : `${whose(r.requester_id, row.actor_id)} proposal`, " on ", g.part];
    switch (verb) {
      case "created":
        return said(g.seen, "proposed ", g.seen ? { text: "a change", href: `${base}/record?cr=${row.object_id}` } : "a change", " to ", g.part);
      case "approved":
        return said(g.seen, "approved ", it);
      case "approved_without_evidence":
        return said(g.seen, "approved without evidence: ", it);
      case "rejected":
        return said(g.seen, "declined ", it);
      case "countered":
        return said(g.seen, "suggested a change to ", it);
      case "counter_accepted":
        return said(g.seen, "accepted the suggested change to ", it);
      case "rebased":
        return said(g.seen, "updated ", it, " to the goal's current version");
      case "withdrawn":
        return said(g.seen, "withdrew ", it);
      case "launched":
        return said(g.seen, "launched ", it, r.version ? ` as version ${r.version}${LAUNCH_DID[versionOf(r.goal_id, "version", r.version)?.became ?? "none"]}` : "");
      case "not_yet":
        return said(g.seen, "decided not to launch ", it, " yet");
      case "superseded":
        return said(g.seen, "put ", it, " out of date");
      case "condition_acknowledged":
        return said(g.seen, "confirmed the condition on ", it);
      case "launched_with_condition_open":
        return said(g.seen, "launched with the condition still open: ", it);
      case "evidence_added":
        return said(g.seen, "added evidence to ", it);
      case "evidence_removed":
        return said(g.seen, "removed evidence from ", it);
      case "expectation_recorded":
        return said(g.seen, "wrote down the result they expect from ", it);
      case "outcome_reported":
        return said(g.seen, "reported what came of ", it);
      case "outcome_corrected":
        return said(g.seen, "corrected what came of ", it);
      default:
        return plain(row);
    }
  }

  function targets(row: AuditRow, verb: string): Told {
    const r = get<{ requester_id: string; targets_json: string }>(
      "SELECT r.requester_id, v.targets_json FROM v2_reallocations r JOIN v2_reallocation_revisions v ON v.reallocation_id = r.id AND v.revision = r.revision WHERE r.ws_id = ? AND r.id = ?",
      pp.wsId,
      row.object_id,
    );
    if (!r) return said(false, "recorded a step on a target change that is gone");
    const on = (JSON.parse(r.targets_json) as { goal_id: string }[]).map((t) => goal(t.goal_id));
    const seen = on.some((g) => g.seen);
    const link = (text: string): Part => (seen ? { text, href: `${base}/alignments#target-change-${row.object_id}` } : text);
    const which = goalList(on.filter((g) => g.seen).map((g) => g.part), on.filter((g) => !g.seen).length);
    const it: Part[] = [link(`${whose(r.requester_id, row.actor_id)} new targets`), " for ", ...which];
    switch (verb) {
      case "requested":
        return said(seen, "proposed ", link("new targets"), " for ", which);
      case "approval":
        return said(seen, "approved ", it);
      case "approved":
        return said(seen, "recorded every approval needed for ", it);
      case "launched":
        return said(seen, "launched ", it);
      case "not_yet":
        return said(seen, "decided not to launch ", it, " yet");
      case "countered":
        return said(seen, "suggested other targets instead of ", it);
      case "counter_accepted":
        return said(seen, "accepted the suggested change to ", it);
      case "rejected":
        return said(seen, "declined ", it);
      case "withdrawn":
        return said(seen, "withdrew ", it);
      case "superseded":
        return said(seen, "put ", it, " out of date");
      default:
        return plain(row);
    }
  }

  function alignment(row: AuditRow, verb: string): Told {
    const a = get<{ requester_id: string; target_goal_id: string; source_goal_id: string | null }>("SELECT requester_id, target_goal_id, source_goal_id FROM v2_alignments WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
    if (!a) return said(false, "recorded a step on an alignment that is gone");
    // An alignment is between the people in it (lib/v2/alignments.ts): anyone else is told that there was one, no more.
    const seen = canSeeAlignment(pp, row.object_id!);
    const target = seen ? goal(a.target_goal_id).part : "";
    const link = (text: string): Part => ({ text, href: `${base}/alignments` });
    const it: Part[] = seen ? [link(`${whose(a.requester_id, row.actor_id)} alignment`), " with ", target] : ["an alignment you are not part of"];
    switch (verb) {
      case "requested":
        return seen ? said(seen, link("asked to align"), " ", a.source_goal_id ? goal(a.source_goal_id).part : "their work", " with ", target) : said(seen, "asked for ", it);
      case "approved":
        return said(seen, "approved ", it);
      case "countered":
        return said(seen, "suggested a change to ", it);
      case "rejected":
        return said(seen, "declined ", it);
      case "withdrawn":
        return said(seen, "withdrew ", it);
      case "revoked":
        return said(seen, "ended ", it);
      case "goal_closed":
        return said(seen, "ended ", it, " by closing that goal");
      default:
        return plain(row);
    }
  }

  function ask(row: AuditRow, verb: string): Told {
    if (verb === "imported") return said(pp.wsRole === "owner", `imported ${row.object_id ?? "several"} `, { text: "asks", href: `${base}/asks` });
    const a = get<{ team_id: string; text: string; created_by: string }>("SELECT team_id, text, created_by FROM v2_asks WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
    if (!a) return said(false, "recorded a step on an ask that is gone");
    const seen = canReadAsk(pp, a);
    const what: Part = seen ? { text: `“${inline(a.text)}”`, href: `${base}/asks` } : "an ask you can't see";
    const it: Part[] = seen ? [`${whose(a.created_by, row.actor_id)} ask to ${team(a.team_id)}: `, what] : [what];
    switch (verb) {
      case "created":
        return said(seen, seen ? `asked ${team(a.team_id)}: ` : "recorded ", what);
      case "accepted":
        return said(seen, "accepted ", it);
      case "declined":
        return said(seen, "declined ", it);
      case "done":
        return said(seen, "marked as done ", it);
      case "reopened":
        return said(seen, "opened again ", it);
      case "withdrawn":
        return said(seen, "withdrew ", it);
      case "mentioned":
        return said(seen, "added where it was asked to ", it);
      default:
        return plain(row);
    }
  }

  function agentRequest(row: AuditRow, verb: string): Told {
    const r = get<{ goal_id: string; type: string; target_goal_id: string | null; sender_id: string }>("SELECT goal_id, type, target_goal_id, sender_id FROM v2_requests WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
    if (!r) return said(false, "recorded a step on a request to agents that is gone");
    const g = goal(r.goal_id);
    const link = (text: string): Part => (g.seen ? { text, href: `${base}/goals/${r.goal_id}#agents-on-goal` } : text);
    const to: Part[] = r.type === "replan" ? ["to plan again"] : r.type === "checkpoint" ? ["for a checkpoint"] : ["to switch to ", goal(r.target_goal_id).part];
    const it: Part[] = [link(`${whose(r.sender_id, row.actor_id)} request`), " to the agents on ", g.part];
    // An agent's answer is known to the person who asked, the goal's approvers and owners (lib/v2/requests.ts requestView).
    const answered = g.seen && (r.sender_id === pp.userId || pp.wsRole === "owner" || approvalSet(goalRow(pp.wsId, r.goal_id)!).includes(pp.userId));
    switch (verb) {
      case "sent":
        return said(g.seen, link("asked"), " the agents on ", g.part, " ", to);
      case "cancelled":
        return said(g.seen, "withdrew ", it);
      case "expired":
        return said(g.seen, "closed ", it, ": the goal was finished or dropped");
      case "accepted":
        return said(answered, "accepted ", it);
      case "declined":
        return said(answered, "declined ", it);
      case "not_declined":
        return said(answered, "did not decline ", it, " after their agent got it");
      default:
        return plain(row);
    }
  }

  function budget(row: AuditRow, family: string, verb: string): Told {
    if (family === "team_budget") {
      const h = get<{ pod_id: string; month: string; amount_usd_micros: number | null }>("SELECT pod_id, month, amount_usd_micros FROM v2_team_budget_history WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
      if (!h) return said(false, `${verb} a team budget`);
      const it: Part = { text: `${team(h.pod_id)}'s budget for ${month(h.month)}`, href: `${base}/spend?team=${encodeURIComponent(h.pod_id)}&month=${h.month}` };
      return said(pp.wsRole === "owner" || pp.pods.has(h.pod_id), `${verb} `, it, verb === "removed" || h.amount_usd_micros === null ? "" : ` to ${usd(h.amount_usd_micros)}`);
    }
    const r = get<{ pod_id: string; month: string; requester_id: string; amount_usd_micros: number; approved_usd_micros: number | null }>(
      "SELECT pod_id, month, requester_id, amount_usd_micros, approved_usd_micros FROM v2_budget_requests WHERE ws_id = ? AND id = ?",
      pp.wsId,
      row.object_id,
    );
    if (!r) return said(false, "recorded a step on a budget request that is gone");
    const href = `${base}/spend?team=${encodeURIComponent(r.pod_id)}&month=${r.month}&request=${encodeURIComponent(row.object_id!)}`;
    const seen = canSeeBudgetRequest(pp, row.object_id!);
    const more = `${usd(r.amount_usd_micros)} more for ${team(r.pod_id)}`;
    const it: Part = { text: `${whose(r.requester_id, row.actor_id)} request for ${more}`, href };
    switch (verb) {
      case "requested":
        return said(seen, "asked for ", { text: more, href });
      case "allowance_granted":
        return said(seen, `used ${team(r.pod_id)}'s allowance for `, { text: `${usd(r.amount_usd_micros)} more`, href });
      case "approved":
        return said(seen, "granted ", it, r.approved_usd_micros !== null && r.approved_usd_micros !== r.amount_usd_micros ? `, with ${usd(r.approved_usd_micros)}` : "");
      case "declined":
        return said(seen, "declined ", it);
      case "withdrawn":
        return said(seen, "withdrew ", it);
      case "second_look":
        return said(seen, "asked another workspace owner for a second look at ", it);
      default:
        return plain(row);
    }
  }

  function goalStep(row: AuditRow, verb: string): Told {
    const g = goal(row.object_id);
    switch (verb) {
      case "created":
        return said(g.seen, "created the goal ", g.part);
      case "team_given":
        return said(g.seen, "gave ", g.part, " to ", g.seen ? `the team ${team(goalRow(pp.wsId, row.object_id!)?.pod_id ?? null)}` : "a team");
      case "versioned": {
        const v = versionOf(row.object_id, "created_at", row.at);
        if (v?.became === "dropped") return said(g.seen, "dropped ", g.part);
        if (v?.became === "achieved") return said(g.seen, "marked ", g.part, " achieved");
        if (v?.became === "active") return said(g.seen, "opened ", g.part, " again");
        return said(g.seen, v ? `saved version ${v.version} of ` : "saved a new version of ", g.part);
      }
      case "held":
        return said(g.seen, "put the agents on ", g.part, " on hold");
      case "released":
        return said(g.seen, "released the agents on ", g.part);
      case "parent_reviewed":
        return said(g.seen, "checked ", g.part, " against the goals it contributes to");
      default:
        return plain(row);
    }
  }

  /** The agent a stop or resume was for, through the directive its machine read. That goes with the session's shared
   *  history, so once it is deleted nothing says which agent it was: then none, never another one. */
  function agentOf(row: AuditRow, kind: "stop" | "resume") {
    const read = (where: string, ...args: string[]) =>
      all<{ user_id: string; harness: string; repo_alias: string | null }>(
        `SELECT s.user_id, s.harness, s.repo_alias FROM v2_directives d JOIN v2_directive_targets t ON t.ws_id = d.ws_id AND t.directive_id = d.id
         JOIN v2_sessions s ON s.ws_id = t.ws_id AND s.session_key = t.session_key WHERE d.ws_id = ? AND ${where}`,
        pp.wsId,
        ...args,
      );
    if (row.object_id?.startsWith("dir_")) return read("d.id = ?", row.object_id)[0];
    // A row from before it kept that id: its transaction wrote the directive after it and before the next row.
    const next = get<{ at: string }>("SELECT at FROM v2_audit WHERE ws_id = ? AND seq > ? ORDER BY seq LIMIT 1", pp.wsId, row.seq)?.at ?? "~";
    return read("d.kind = ? AND d.created_at >= ? AND d.created_at < ?", kind, row.at, next)[0];
  }

  function session(row: AuditRow, verb: string): Told {
    if (verb === "agent_stopped" || verb === "agent_resumed" || verb === "stop_lifted") {
      // The object of stop_lifted is the person whose stop it was; the resume written just before it names the agent.
      const of = verb === "stop_lifted" ? get<AuditRow>("SELECT * FROM v2_audit WHERE ws_id = ? AND seq < ? AND at = ? AND action = 'session.agent_resumed' ORDER BY seq DESC LIMIT 1", pp.wsId, row.seq, row.at) : row;
      const s = of && agentOf(of, verb === "agent_stopped" ? "stop" : "resume");
      const mine = s?.user_id === pp.userId;
      const which: Part = s
        ? { text: agentName({ ...s, owner: { name: nameOf(s.user_id) }, mine }, !mine && s.user_id === row.actor_id ? "their own" : undefined), href: `${base}/sessions` }
        : "an agent";
      const seen = pp.wsRole === "owner" || mine;
      if (verb === "stop_lifted") return said(seen || row.object_id === pp.userId, `undid ${row.object_id ? whose(row.object_id, row.actor_id) : "a"} stop of `, which);
      return said(seen, verb === "agent_stopped" ? "stopped " : "resumed ", which);
    }
    const mine = row.actor_id === pp.userId || pp.wsRole === "owner";
    if (verb === "sharing_stopped") return said(mine, "stopped sharing a session");
    if (verb === "shared_again") return said(mine, "shared a session again");
    if (verb === "history_deleted") return said(mine, "deleted the shared history of a session");
    return plain(row);
  }

  function people(row: AuditRow, family: string, verb: string): Told {
    const owner = pp.wsRole === "owner";
    const person = () => (row.object_id === row.actor_id ? "their own" : row.object_id === pp.userId ? "your" : `${named(row.object_id)}'s`);
    const link = (text: string): Part => ({ text, href: `${base}/people` });
    if (family === "team") {
      const t = link(team(row.object_id));
      if (verb === "created") return said(true, "created the team ", t);
      if (verb === "member_set") return said(true, "added or changed someone on the team ", t);
      if (verb === "member_removed") return said(true, "took someone off the team ", t);
      if (verb === "renamed") return said(true, "renamed a team: it is now ", t);
      if (verb === "archived") return said(true, "archived the team ", t);
      if (verb === "restored") return said(true, "brought back the team ", t);
    }
    if (family === "member") {
      if (verb === "role_changed") return said(owner, `changed ${person()} role in this workspace`);
      if (verb === "left") return said(owner, "left the workspace");
      if (verb === "removed") return said(owner, `removed ${named(row.object_id)} from the workspace`);
      if (verb === "sessions_deleted") return said(owner, `deleted ${person()} shared sessions here`);
      if (verb === "account_deleted") return said(owner, "deleted their account");
    }
    if (family === "invite") {
      const i = get<{ email: string; role: string }>("SELECT email, role FROM v2_invites WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
      if (verb === "created") return said(owner, "invited ", i && owner ? link(i.email) : "someone", i ? ` as ${i.role === "owner" ? "an owner" : `a ${i.role}`}` : "");
      if (verb === "accepted") return said(owner, "accepted an invite and joined the workspace");
      if (verb === "withdrawn") return said(owner, "withdrew an invite");
    }
    if (family === "handoff_invite") {
      if (verb === "created") return said(owner, "invited someone to pick up a session");
      if (verb === "accepted") return said(owner, "accepted an invite to pick up a session");
      if (verb === "declined") return said(owner, "declined an invite to pick up a session");
      if (verb === "withdrawn") return said(owner, "withdrew an invite to pick up a session");
    }
    if (family === "device") {
      if (verb === "workspace_added") return said(owner, "connected one of their computers to this workspace");
      if (verb === "paired") return said(owner, "connected a computer");
      if (verb === "revoked") return said(owner, "signed out a computer");
      if (verb === "pairing_retried" || verb === "refresh_retried") return said(owner, "answered a computer's sign-in again");
    }
    if (family === "oauth") {
      const app = verb === "app_approved" && row.object_id ? row.object_id : null;
      if (verb === "app_approved") return said(owner, "connected ", { text: app ? `the app ${app}` : "an app", href: `${base}/apps` });
      if (verb === "app_revoked") return said(owner, "disconnected ", { text: "an app", href: `${base}/apps` });
    }
    if (family === "passkey") return said(owner, verb === "added" ? "added a passkey" : "deleted a passkey");
    if (family === "account") {
      if (verb === "signed_out_everywhere") return said(owner, "signed out everywhere");
      if (verb === "name_updated") return said(owner, "changed their name");
      if (verb === "google_linked") return said(owner, "linked a Google account");
      if (verb === "deleted") return said(owner, "deleted an account");
    }
    return plain(row);
  }

  const SETTINGS: Record<string, string> = {
    "workspace.created": "created the workspace",
    "workspace.renamed": "renamed the workspace",
    "workspace.deleted": "deleted the workspace",
    "workspace.restored": "restored the workspace",
    "workspace.steering_on": "turned reminders to agents on",
    "workspace.steering_off": "turned reminders to agents off",
    "workspace.agent_questions_on": "let agents ask goal owners questions",
    "workspace.agent_questions_off": "stopped agents from asking goal owners questions",
    "workspace.handoff_invites_enabled": "let members invite people to pick up a session",
    "workspace.handoff_invites_disabled": "stopped members from inviting people to pick up a session",
    "workspace.launch_policy_updated": "updated the workspace launch policy",
    "data_sharing.decision_service_changed": "changed the address of the decision service",
    "data_sharing.model_check_blocked": "turned model checks off for this workspace",
    "data_sharing.model_check_unblocked": "allowed model checks in this workspace again",
    "data_sharing.work_signals_on": "started sharing work signals",
    "data_sharing.work_signals_off": "stopped sharing work signals",
    "data_sharing.results_on": "started sharing results from a computer",
    "data_sharing.results_off": "stopped sharing results from a computer",
    "data_sharing.excerpts_on": "allowed shared text from a computer",
    "data_sharing.excerpts_off": "stopped shared text from a computer",
    "data_sharing.results_deleted": "deleted the shared results",
    "data_sharing.results_expired": "removed shared results that were past their time",
    "firebase_share.on": "started sharing their goals and sessions from this workspace through Firebase",
    "firebase_share.off": "stopped sharing their goals and sessions from this workspace through Firebase",
    "goal_list_review.reviewed": "reviewed the goal list",
    "goal_list_review.deferred": "put the goal list review off",
    "goal_list_review.snoozed": "put the goal list review off",
    "session_excerpt.shared": "shared text from a session",
    "session_excerpt.revoked": "withdrew shared text",
    "session_excerpt.expired": "removed shared text that was past its time",
  };
  const TIER_WORDS = ["work signals", "results", "goal suggestions from a model", "shared text"];

  function measure(row: AuditRow, verb: string): Told {
    if (verb === "reading_recorded") {
      const m = get<{ goal_id: string; measure_id: string; value_text: string }>("SELECT goal_id, measure_id, value_text FROM v2_measure_readings WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id);
      if (!m) return said(false, "recorded a value for a measure");
      const g = goal(m.goal_id);
      const row_ = g.seen ? goalRow(pp.wsId, m.goal_id) : undefined;
      const name = row_ ? (JSON.parse(row_.measures_json) as { id: string; text: string }[]).find((x) => x.id === m.measure_id)?.text : null;
      return said(g.seen, "recorded a value", name ? ` for “${inline(name)}”` : "", " on ", g.part, g.seen ? `: ${inline(m.value_text, 40)}` : "");
    }
    const label = get<{ label: string }>("SELECT label FROM v2_reading_credentials WHERE ws_id = ? AND id = ?", pp.wsId, row.object_id)?.label;
    const key = `a key that lets a build record values${label ? ` (${label})` : ""}`;
    if (verb === "ci_credential_created") return said(pp.wsRole === "owner", `created ${key}`);
    if (verb === "ci_credential_revoked") return said(pp.wsRole === "owner", `revoked ${key}`);
    return plain(row);
  }

  /** An action with no words yet: its code name, said to be one. scripts/test-v2.mjs holds every audited action against this. */
  function plain(row: AuditRow): Told {
    return said(pp.wsRole === "owner", `did something Align has no words for yet (${row.action})`);
  }

  return {
    nameOf,
    tell(row: AuditRow): Told {
      // Rows from before teams were called teams.
      const action = row.action.replace(/^pod\./, "team.");
      const [family, verb = ""] = action.split(/\.(.+)/);
      const setting = SETTINGS[action];
      if (setting) return said(pp.wsRole === "owner", setting);
      const tier = /^data_sharing\.tier_([1-4])_(un)?blocked$/.exec(action);
      if (tier) return said(pp.wsRole === "owner", `turned ${TIER_WORDS[Number(tier[1]) - 1]} ${tier[2] ? "back on" : "off"} for everyone here`);
      switch (family) {
        case "goal":
          return goalStep(row, verb);
        case "change_request":
          return proposal(row, verb);
        case "reallocation":
          return targets(row, verb);
        case "alignment":
          return alignment(row, verb);
        case "ask":
          return ask(row, verb);
        case "request":
          return agentRequest(row, verb);
        case "team_budget":
        case "budget_request":
          return budget(row, family, verb);
        case "session":
          return session(row, verb);
        case "measure":
          return measure(row, verb);
        default:
          return people(row, family, verb);
      }
    },
  };
}

/** What an audited action is about: the kinds History can be narrowed to (app/app/_ui/ds/record-events.ts words them). */
export const RECORD_KINDS = ["proposal", "counter", "evidence", "condition", "decision", "launch", "goal", "budget", "access", "session", "other"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];
function kindOf(action: string): RecordKind {
  const [family] = action.replace(/^pod\./, "team.").split(".");
  if (family === "team_budget" || family === "budget_request") return "budget";
  if (action === "change_request.created" || action === "alignment.requested" || action === "reallocation.requested") return "proposal";
  if (/\.(countered|rebased|counter_accepted)$/.test(action)) return "counter";
  if (/\.evidence_(added|removed)$/.test(action)) return "evidence";
  if (action.endsWith(".condition_acknowledged")) return "condition";
  if (/\.(launched|launched_with_condition_open|not_yet)$/.test(action)) return "launch";
  if (/^(change_request|alignment|reallocation|ask|request)$/.test(family)) return "decision";
  if (/^(goal|measure|goal_list_review)$/.test(family)) return "goal";
  if (/^(invite|handoff_invite|member|team|device|oauth|passkey|account|workspace|data_sharing|firebase_share)$/.test(family)) return "access";
  if (family === "session" || family === "session_excerpt") return "session";
  return "other";
}

const ROWS = "SELECT seq, at, actor_id, action, object_id FROM v2_audit WHERE ws_id = ?";
export const RECORD_PAGE = 200;

/** GET …/audit (owners): one page of the workspace's audit rows, newest first (or oldest first), each with its actor, its
 *  kind and its sentence; `actor` (a person's id, or "align" for rows with none) and `kind` narrow them. `next` is the
 *  cursor of the following page, null at the end. The first page also says who and which kinds the whole record holds. */
export function recordPage(pp: PolicyPrincipal, o: { oldest?: boolean; cursor?: number | null; limit?: number; actor?: string | null; kind?: RecordKind | null } = {}) {
  need(pp, "workspace.manage");
  const limit = o.limit ?? RECORD_PAGE;
  const first = !o.cursor;
  const held = first || o.kind ? all<{ actor_id: string | null; action: string }>("SELECT DISTINCT actor_id, action FROM v2_audit WHERE ws_id = ?", pp.wsId) : [];
  const where = [
    ...(o.actor ? [{ sql: "AND actor_id IS ?", value: o.actor === "align" ? null : o.actor }] : []),
    ...(o.kind ? [{ sql: "AND action IN (SELECT value FROM json_each(?))", value: JSON.stringify(held.filter((h) => kindOf(h.action) === o.kind).map((h) => h.action)) }] : []),
  ];
  const rows = all<AuditRow>(
    `${ROWS} ${where.map((w) => w.sql).join(" ")} AND seq ${o.oldest ? ">" : "<"} ? ORDER BY seq ${o.oldest ? "ASC" : "DESC"} LIMIT ?`,
    pp.wsId,
    ...where.map((w) => w.value),
    o.cursor ?? (o.oldest ? 0 : Number.MAX_SAFE_INTEGER),
    limit + 1,
  );
  const t = recordTeller(pp);
  const page = rows.slice(0, limit);
  const person = (id: string | null) => (id ? { id, name: t.nameOf(id) } : null);
  return {
    audit: page.map((r) => ({
      at: r.at,
      actor: person(r.actor_id),
      action: r.action.replace(/^pod\./, "team."),
      object_id: r.object_id,
      kind: kindOf(r.action),
      say: t.tell(r).say,
    })),
    next: rows.length > limit ? page[page.length - 1].seq : null,
    ...(first ? { holds: { actors: [...new Set(held.map((h) => h.actor_id))].map(person), kinds: [...new Set(held.map((h) => kindOf(h.action)))] } } : {}),
  };
}

const steps = (family: string, verbs: string) => verbs.split(" ").map((v) => `${family}.${v}`);
/** What Home tells about: what other people decided or did that changes a goal, a budget or an agent. Not who joined, which
 *  computer was connected or a setting, and not the second row of one step (a launch over an open condition, the last
 *  approval of a target change): the record has those. */
const SINCE = new Set([
  ...steps("goal", "created team_given versioned held released"),
  ...steps("change_request", "created approved rejected countered counter_accepted rebased withdrawn launched not_yet superseded condition_acknowledged evidence_added expectation_recorded outcome_reported outcome_corrected"),
  ...steps("reallocation", "requested approval launched not_yet countered counter_accepted rejected withdrawn superseded"),
  ...steps("alignment", "requested approved countered rejected withdrawn revoked goal_closed"),
  ...steps("ask", "imported created accepted declined done reopened withdrawn mentioned"),
  ...steps("request", "sent cancelled accepted declined not_declined"),
  ...steps("budget_request", "requested approved declined withdrawn second_look"),
  ...steps("team_budget", "set changed removed"),
  ...steps("session", "agent_stopped agent_resumed stop_lifted"),
]);
const SINCE_ROWS = 1000;
export const SINCE_EVENTS = 100;

export interface SinceEvent {
  id: string;
  at: string;
  actor: { id: string; name: string } | null;
  say: Part[];
  /** The proposal it is about, which opens in the review. */
  review: { goal: string; id: string } | null;
}

/** GET …/since?at=: what other people did here after `at` that this reader may know of, newest first. One action is one
 *  line: a launch also saves a version and puts other proposals out of date, all in one transaction, so those rows are
 *  told only when nothing else says them (or when the proposal put out of date was the reader's own). */
export function sinceVisit(pp: PolicyPrincipal, at: string) {
  need(pp, "workspace.read");
  const rows = all<AuditRow>(`${ROWS} AND at > ? ORDER BY seq DESC LIMIT ?`, pp.wsId, at, SINCE_ROWS + 1);
  const t = recordTeller(pp);
  const together = new Map<string, Set<string>>();
  for (const r of rows) {
    const k = `${r.at}|${r.actor_id}`;
    together.set(k, (together.get(k) ?? new Set()).add(r.action));
  }
  const events: SinceEvent[] = [];
  let more = rows.length > SINCE_ROWS;
  for (const r of rows.slice(0, SINCE_ROWS)) {
    if (!r.actor_id || r.actor_id === pp.userId || !SINCE.has(r.action)) continue;
    const same = together.get(`${r.at}|${r.actor_id}`)!;
    const launched = same.has("change_request.launched") || same.has("reallocation.launched");
    if (r.action === "goal.versioned" && launched) continue;
    if (r.action === "goal.released" && same.has("goal.versioned")) continue; // a goal that closed: said with its version, below
    if (r.action === "session.agent_resumed" && same.has("session.stop_lifted")) continue; // told as whose stop it undid
    if (r.action === "change_request.approved" && launched) continue;
    if (r.action === "reallocation.approval" && launched) continue;
    if (r.action.endsWith(".superseded") && !ownObject(pp, r)) continue;
    const told = t.tell(r);
    if (!told.seen) continue;
    if (events.length === SINCE_EVENTS) {
      more = true;
      break;
    }
    const both = r.action.endsWith(".launched") && (same.has("change_request.approved") || same.has("reallocation.approval"));
    const say = both ? told.say.map((p, i) => (i === 0 && typeof p === "string" ? p.replace(/^launched/, "approved and launched") : p)) : [...told.say];
    if (same.has("goal.released") && (r.action === "goal.versioned" || r.action === "change_request.launched")) say.push(", so its hold ended");
    const cr = r.action.startsWith("change_request.") ? get<{ goal_id: string }>("SELECT goal_id FROM v2_change_requests WHERE ws_id = ? AND id = ?", pp.wsId, r.object_id) : undefined;
    events.push({ id: String(r.seq), at: r.at, actor: { id: r.actor_id, name: t.nameOf(r.actor_id) }, say, review: cr ? { goal: cr.goal_id, id: r.object_id! } : null });
  }
  return { events, more, everyones_agents: pp.wsRole === "owner" };
}

const ownObject = (pp: PolicyPrincipal, r: AuditRow) =>
  !!get(`SELECT 1 AS x FROM ${r.action.startsWith("change_request.") ? "v2_change_requests" : "v2_reallocations"} WHERE ws_id = ? AND id = ? AND requester_id = ?`, pp.wsId, r.object_id, pp.userId);

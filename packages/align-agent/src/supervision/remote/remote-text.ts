// The words on a remote card (PLAN PR 5 task 9, spec 3.3). A card leaves the machine, so it shows less than the
// terminal does: the channel, a masked recipient, the subject after the egress scrub (secrets and email addresses
// removed, home paths masked, dashes replaced), and generic check labels. It never shows the body or the preview of a
// held send, and never source code. Whoever approves must have seen everything that is sent, so a card that leaves any
// of it out names what is missing and has no Approve: that send is approved on the computer.
//
// Everything here is pure text building: no database, no file, no network. The token a card carries is given by the
// caller (remote/tokens.ts mintToken) and is placed only in `approval_token`.
import { createHash } from "node:crypto";
import { type ActionRow, CHANNEL_LABELS, type CheckResult, sendScreenOf } from "../engine/actions.ts";
import type { RelaxAction } from "../engine/relax.ts";
import { stopWords, type FailoverRow } from "../engine/failover.ts";
import { harnessLabel } from "../engine/mailbox.ts";
import { MISSION_ID } from "../engine/missions.ts";
import type { CardSpec, NotificationRow } from "../engine/notify.ts";
import { validateRemoteControlUrl } from "../engine/remote-control.ts";
import { maskUser, scrubForRemote, stripUnsafeText } from "../engine/text-checks.ts";
import { clipText } from "../engine/watches.ts";
import { canonicalJson } from "../v3/canonical.ts";
import type { RemoteActionCard, RemoteButton } from "./transport.ts";

/** A card's title, at most (Slack shows 150 in a header; the notification queue stores 120). */
export const CARD_TITLE_MAX = 120;
/** One line of a card's summary, at most. */
export const CARD_LINE_MAX = 200;
/** An alert's body, at most. */
export const ALERT_BODY_MAX = 600;
const DOMAIN_MAX = 100;
const RECIPIENTS_MAX = 5;

// ---- What a person reads after pressing a button -------------------------------------------------------------------

export const INVALID_BUTTON_TEXT = "This button is no longer valid.";
export const TEST_RECEIVED_TEXT = "Received from your phone.";
export const EXPIRED_REFRESHED_TEXT = "This card expired. A fresh card was posted below; nothing was approved.";
export const EXPIRED_TEXT = "This card expired. Nothing was approved.";
/** An Approve press on a card that does not show all of the send (an older card, or a button made by a program). */
export const NOT_ON_CARD_TEXT = "This card does not show everything this would send or run, so it cannot be approved here. Nothing was approved. On your computer, align approve-action shows all of it.";
export const APPROVED_TEXT = "Approved. The agent was told to retry this send once.";
export const APPROVED_NO_STEER_TEXT = "Approved. The agent may retry this send once.";
export const DENIED_TEXT = "Denied. Nothing was sent.";
/** After Pause on a held send that still waits. The commands are the ones a person runs in their own terminal. */
export const PAUSED_TEXT =
  "Paused. Nothing was sent, and the send is still held. On your computer, align supervise control with action resume lets a session go on, and align approve-action or align deny-action decides the send.";
/** After a Pause that leaves nothing held: the send was decided meanwhile, or the card was not about a send. */
export const PAUSED_SESSIONS_TEXT = "Paused. On your computer, align supervise control with action resume lets a session go on.";
export const NOTHING_TO_PAUSE_TEXT = "No session to pause. Nothing changed.";
export const FAILOVER_HELD_TEXT = "Held. The mission stays where it is.";
export const FAILOVER_DECIDED_TEXT = "This was already decided. Nothing changed.";
export const NOT_WAITING_TEXT = "This is no longer waiting for approval. Nothing changed.";
export const CHANGED_TEXT = "What this card asked about changed after it was posted. Nothing was approved.";
export const CHANGED_REFRESHED_TEXT = "What this card asked about changed after it was posted. A fresh card was posted below; nothing was approved.";
export const PASS_GRANTED_TEXT = "Mission Pass granted.";
export const PASS_DENIED_TEXT = "Denied. No Mission Pass was granted.";
export const NOT_APPLIED_TEXT = "Align could not apply that. Nothing changed.";
export const REMOTE_ESCALATE_DISABLED_TEXT = "Remote Control escalation from Slack is off. Enable it locally with align remote allow-escalate on.";
export const REMOTE_ESCALATE_STARTED_TEXT = "Remote Control started for this mission. Outbound send approvals still stay on your computer.";
export const REMOTE_ESCALATE_DISMISSED_TEXT = "Dismissed. Remote Control was not started.";
export const REMOTE_ESCALATE_FAILED_TEXT = "Align could not start Remote Control for this mission. Nothing changed.";
/** The steer the holding session gets after a remote approval. */
export const approvedSteerText = (action_id: string): string => `The send you were holding (${action_id}) was approved. Retry the same call now; it is allowed once.`;
export const PAUSE_REASON = "Paused from Slack";
/** The desktop notice for a button press by someone who is not an approver. */
export const REFUSED_PRESS_TITLE = "A Slack button press was refused";
export const REFUSED_PRESS_BODY = "Someone who is not on your list of Slack approvers pressed a button on an Align card. Nothing changed. To see who may approve, run `align remote slack status`.";
/** The notice for a changed approver list, workspace or channel (desktop and the terminal badge). */
export const APPROVERS_CHANGED_TITLE = "Slack approvers changed";
export const APPROVERS_CHANGED_BODY = "The list of people who can approve from Slack changed. If you did not change it, run `align remote slack status` and `align remote slack setup`.";
/**
 * The notice for Slack that Align was using and no longer is: switched off (`align remote slack off`, which any
 * program may run, or an edit of the settings file) or settings Align refuses to read (desktop and the terminal badge).
 */
export const SLACK_WENT_OFF_TITLE = "Slack is off on this computer";
export const SLACK_WENT_OFF_BODY = "Align is no longer connected to Slack: it sends no alerts and no approval cards there, and nobody can approve from it. If you did not turn it off, a program on this computer did. Run `align remote slack status` to see why, and `align remote slack setup` to turn it back on.";
/** The notice for Slack settings that carry no setup approval that verifies for them (desktop and the terminal badge). */
export const SETUP_UNCONFIRMED_TITLE = "Slack is off: its settings are not the ones you confirmed";
export const SETUP_UNCONFIRMED_BODY = "The Slack settings on this computer changed without your approval key, or have no approval. Align is not connected to Slack and nobody can approve from it. If you did not change them, another program did. Run `align remote slack setup` to set Slack up again.";

// ---- Labels ---------------------------------------------------------------------------------------------------------

/** What a passed check is called on a card. */
export const CHECK_LABELS: Readonly<Record<string, string>> = Object.freeze({
  secrets: "No secrets found",
  terms: "No blocked terms found",
  em_dash: "No em dashes",
});

/** What a check that did not pass is called on a card. Generic: never the text that was found. */
export const CHECK_HELD_LABELS: Readonly<Record<string, string>> = Object.freeze({
  secrets: "Possible secret found",
  terms: "Blocked term found",
  em_dash: "Em dashes found",
  overflow: "Too large to check in full",
  scope_mode: "Outside the current mode",
});

/** The generic labels of a held send's checks, in the order they ran. Unknown checks are left out. */
export function checkLabels(checks: readonly CheckResult[] | null | undefined): string[] {
  const out: string[] = [];
  for (const c of Array.isArray(checks) ? checks : []) {
    if (!c || typeof c.check !== "string" || typeof c.result !== "string") continue;
    const label = c.result === "pass" ? (Object.hasOwn(CHECK_LABELS, c.check) ? CHECK_LABELS[c.check] : null) : (Object.hasOwn(CHECK_HELD_LABELS, c.check) ? CHECK_HELD_LABELS[c.check] : null);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** The checks stored on a held send (`checks_json`), or none when the text is not a list of { check, result }. */
export function checksOf(checks_json: string | null | undefined): CheckResult[] {
  if (typeof checks_json !== "string" || !checks_json) return [];
  try {
    const v: unknown = JSON.parse(checks_json);
    if (!Array.isArray(v)) return [];
    return v.filter((c): c is CheckResult => !!c && typeof c === "object" && typeof (c as CheckResult).check === "string" && typeof (c as CheckResult).result === "string");
  } catch {
    return [];
  }
}

const BUTTON_IDS: ReadonlySet<string> = new Set<RemoteButton>(["approve", "deny", "failover", "pause"]);
const CARD_KINDS: ReadonlySet<string> = new Set<CardSpec["action_kind"]>(["external_action", "failover", "watch", "relax", "test"]);

/** The card stored on a notification row (`card_json`), or null when there is none or it is not a CardSpec. */
export function cardSpecOf(row: Pick<NotificationRow, "card_json">): CardSpec | null {
  if (!row || typeof row.card_json !== "string" || !row.card_json) return null;
  try {
    const v = JSON.parse(row.card_json) as Partial<CardSpec> | null;
    if (!v || typeof v !== "object" || typeof v.action_kind !== "string" || !CARD_KINDS.has(v.action_kind)) return null;
    if (typeof v.action_id !== "string" || !v.action_id || typeof v.payload_sha256 !== "string") return null;
    const buttons = (Array.isArray(v.buttons) ? v.buttons : []).filter((b) => !!b && typeof b.id === "string" && BUTTON_IDS.has(b.id) && typeof b.label === "string");
    const checks = (Array.isArray(v.checks) ? v.checks : []).filter((c): c is string => typeof c === "string");
    return { action_kind: v.action_kind, action_id: v.action_id, payload_sha256: v.payload_sha256, buttons, checks };
  } catch {
    return null;
  }
}

// ---- Masking --------------------------------------------------------------------------------------------------------

const firstChars = (s: string, n: number): string => Array.from(s).slice(0, n).join("");

/** An address as a card shows it: its first character and its domain. */
function maskAddress(addr: string): string {
  const at = addr.lastIndexOf("@");
  const domain = addr.slice(at + 1).replace(/[^A-Za-z0-9.-]/g, "").replace(/^[.-]+|[.-]+$/g, "").slice(0, DOMAIN_MAX);
  const first = /[\p{L}\p{N}]/u.exec(addr.slice(0, at))?.[0] ?? "";
  return domain ? `${first}***@${domain}` : "";
}

/** A target that is not an address: a secret or a home path in it is removed first, then two characters are kept. */
function maskOther(raw: string): string {
  const shown = scrubForRemote(maskUser(raw), CARD_LINE_MAX).trim();
  return shown ? `${firstChars(shown, 2)}***` : "";
}

/** Addresses inside a recipient text: the part before @ and the host after it, without the punctuation around them. */
const ADDRESS = /[^\s<>,;:"'()[\]]+@[^\s<>,;:"'()[\]/]+/g;

/**
 * A recipient as a card may show it. An email address keeps its first character and its domain
 * ("p***@example.test"); when the text holds addresses, only they are shown, so a display name around one
 * ("Name <address>", "Last, First <address>") never leaves the machine. Any other target keeps its first two
 * characters ("oc***"); several (separated by commas or semicolons) are masked one by one. At most five are shown,
 * then "and N more".
 */
export function maskRecipient(addr: string): string {
  if (typeof addr !== "string") return "";
  const s = stripUnsafeText(addr, false).trim();
  if (!s) return "";
  const addresses = s.match(ADDRESS) ?? [];
  const parts = (addresses.length ? addresses.map(maskAddress) : s.split(/[,;]/).map((part) => maskOther(part.trim()))).filter(Boolean);
  if (!parts.length) return "";
  const shown = parts.slice(0, RECIPIENTS_MAX).join(", ");
  return parts.length > RECIPIENTS_MAX ? `${shown} and ${parts.length - RECIPIENTS_MAX} more` : shown;
}

const line = (label: string, value: string): string => `${label}: ${clipText(value.replace(/\s+/g, " ").trim(), CARD_LINE_MAX)}`;

// ---- Cards ----------------------------------------------------------------------------------------------------------

/** The operations that are not one readable send to someone else (actions.ts LOCAL_HOLDS): what the card calls them. */
const LOCAL_HOLDS: Readonly<Record<string, string>> = {
  destructive_command: "A command on your computer",
  git_commit: "A git commit on your computer",
  docs_edit: "A file edit on your computer",
  unchecked_call: "A tool call with more sends or commands than Align checks at once",
  unread_call: "A tool call that sends in a form Align could not read in full",
};

const folded = (s: string | null): string => (s ?? "").replace(/\s+/g, " ").trim();
const LEFT_OUT_MAX = 8;

/** The card's lines about a held send, and the names of the parts of it they do not show in full. */
function cardLines(row: ActionRow): { lines: string[]; leftOut: string[] } {
  const channel = Object.hasOwn(CHANNEL_LABELS, row.channel) ? CHANNEL_LABELS[row.channel] : CHANNEL_LABELS.other;
  const local = Object.hasOwn(LOCAL_HOLDS, row.operation) ? LOCAL_HOLDS[row.operation] : null;
  const lines: string[] = [];
  const leftOut = new Set<string>();
  if (local) lines.push(line("Held", local));
  else {
    lines.push(line("Channel", `${channel} (${operationOf(row)})`));
    const to = maskRecipient(row.recipient_or_target);
    if (to) lines.push(line("To", to));
    if (to !== folded(row.recipient_or_target)) leftOut.add("the full address");
  }
  const subject = folded(scrubForRemote(row.subject_or_summary ?? "", CARD_LINE_MAX));
  if (subject) lines.push(line(local ? "What" : "Subject", subject));
  // A stored text that ends in "..." was cut before it was stored.
  if (subject !== folded(row.subject_or_summary) || subject.endsWith("...") || (local && !subject)) leftOut.add(local ? "the whole text" : "the full subject");
  const screen = sendScreenOf(row);
  if (screen !== null) {
    for (const l of screen.split("\n")) {
      const option = /^Option: (--?[a-z-]+)$/.exec(l)?.[1];
      leftOut.add(option ? `option ${option}` : /^([A-Za-z][\w .-]{0,40}?)(?: "|:)/.exec(l)?.[1].toLowerCase() ?? "another part");
    }
  } else if (folded(row.preview) && folded(row.preview) !== subject) leftOut.add("the text");
  return { lines, leftOut: [...leftOut] };
}

const operationOf = (row: ActionRow): string => scrubForRemote(String(row.operation ?? "send").replace(/_/g, " "), 60).trim() || "send";

/** Words of an operation that say its channel again: "Git push" and "git push", "GitHub pull request" and "pr comment". */
const CHANNEL_SHORT: Readonly<Record<string, string>> = Object.freeze({ github_pr: "pr", cloud_vm: "vm" });

/** A send's channel and what it does there, each said once: "Git push", "GitHub pull request comment". */
export function sendLabel(row: ActionRow): string {
  const channel = Object.hasOwn(CHANNEL_LABELS, row.channel) ? CHANNEL_LABELS[row.channel] : CHANNEL_LABELS.other;
  const said = new Set([...channel.toLowerCase().split(" "), CHANNEL_SHORT[row.channel]]);
  return [channel, ...String(row.operation ?? "send").replace(/_/g, " ").split(" ").filter((w) => w && !said.has(w.toLowerCase()))].join(" ");
}

/** Whether a held send's card shows all of it, so the person may approve it from there. */
export const cardShowsAll = (row: ActionRow): boolean => cardLines(row).leftOut.length === 0;

/**
 * The card for a held send: the channel, the masked recipient, the scrubbed subject and the generic check labels, with
 * Deny and Pause. Never the preview or the body. Approve is offered only when nothing is left out; else the card names
 * what is, and where to approve it. Pure.
 */
export function approvalCard(row: ActionRow, token: string, checks: readonly CheckResult[]): RemoteActionCard {
  const local = Object.hasOwn(LOCAL_HOLDS, row.operation) ? LOCAL_HOLDS[row.operation] : null;
  const { lines, leftOut } = cardLines(row);
  const nothing = local ? "Nothing was run." : "Nothing was sent.";
  if (leftOut.length) {
    const more = leftOut.length - LEFT_OUT_MAX;
    lines.push(line("Not on this card", scrubForRemote(`${leftOut.slice(0, LEFT_OUT_MAX).join(", ")}${more > 0 ? ` and ${more} more` : ""}`, CARD_LINE_MAX)));
    lines.push(`${nothing} To see all of it and approve it, run align approve-action ${row.action_id} on your computer. You can deny it here.`);
  } else lines.push(`${nothing} Approve lets the agent ${local ? "run" : "send"} exactly this once.`);
  return {
    action_id: row.action_id,
    mission_id: row.mission_id,
    severity: "high",
    title: clipText(`Approval needed: ${local ?? scrubForRemote(sendLabel(row), CARD_TITLE_MAX)}`, CARD_TITLE_MAX),
    summary: lines.join("\n"),
    checks: checkLabels(checks),
    approval_token: token,
    buttons: [
      ...(leftOut.length ? [] : [{ id: "approve" as const, label: "Approve" }]),
      { id: "deny", label: "Deny" },
      { id: "pause", label: row.mission_id ? "Pause mission" : "Pause session" },
    ],
  };
}

/**
 * The card for a failover prompt: which harness stopped, the mission, and the harness that is available, with a Switch
 * button and Hold (the card's `deny`). `title` is the mission's title or null; `to` the harness the Switch goes to. Pure.
 */
export function failoverRemoteCard(row: FailoverRow, title: string | null, to: string, token: string): RemoteActionCard {
  const from = harnessLabel(row.from_harness);
  const target = harnessLabel(to);
  const mission = scrubForRemote(title ?? "", CARD_LINE_MAX).replace(/\s+/g, " ").trim();
  const lines: string[] = [];
  if (mission) lines.push(line("Mission", mission));
  lines.push(`${target} is available. Switch hands the mission's current task to ${target}. Hold leaves it where it is.`);
  return {
    action_id: row.failover_id,
    mission_id: row.mission_id,
    severity: "high",
    // The same sentence as the desktop notice of this row (engine/failover.ts failoverCard).
    title: clipText(`${from} ${stopWords(row.reason)}`, CARD_TITLE_MAX),
    summary: lines.join("\n"),
    checks: [],
    approval_token: token,
    buttons: [{ id: "failover", label: `Switch to ${target}` }, { id: "deny", label: "Hold" }],
  };
}

/** The action id every test card carries. */
export const TEST_ACTION_ID = "test";

/** The card `align remote test` posts: one button that changes nothing. Pure. */
export function testCard(token: string): RemoteActionCard {
  return {
    action_id: TEST_ACTION_ID,
    mission_id: null,
    severity: "low",
    title: "Align test card",
    summary: "This is a test from Align on your computer. Press the button to check that your phone can answer. It approves nothing.",
    checks: [],
    approval_token: token,
    buttons: [{ id: "approve", label: "Send test reply" }],
  };
}

const RELAX_PASS_ID = /^mission_pass:(ms_[a-f0-9]{16}):([1-9]\d{9,15})$/;

/** The action id of a Mission Pass card: it names the mission and the time the pass would end, so the token is bound to both. */
export function relaxActionId(a: Extract<RelaxAction, { kind: "mission_pass" }>): string {
  return `mission_pass:${a.mission_id}:${Math.floor(a.until)}`;
}

/** The Mission Pass a relax card's action id names, or null when it is not one. */
export function relaxActionOf(action_id: string): Extract<RelaxAction, { kind: "mission_pass" }> | null {
  const m = RELAX_PASS_ID.exec(String(action_id));
  if (!m) return null;
  const until = Number(m[2]);
  return Number.isSafeInteger(until) ? { kind: "mission_pass", mission_id: m[1], until } : null;
}

/**
 * The card that asks for a Mission Pass: the mission and until when, with Approve and Deny. The pass covers local,
 * reversible work only; sends to other people are still held one by one. Pure.
 */
export function missionPassCard(a: Extract<RelaxAction, { kind: "mission_pass" }>, title: string | null, token: string, now: number): RemoteActionCard {
  const mission = scrubForRemote(title ?? "", CARD_LINE_MAX).replace(/\s+/g, " ").trim();
  const hours = Math.max(1, Math.round((a.until - now) / 3_600_000));
  const lines: string[] = [];
  if (mission) lines.push(line("Mission", mission));
  lines.push(`Approve lets this mission's agents do local, reversible work without asking for about ${hours} ${hours === 1 ? "hour" : "hours"}.`);
  lines.push("Sends to other people are still held one by one.");
  return {
    action_id: relaxActionId(a),
    mission_id: a.mission_id,
    severity: "high",
    title: "Mission Pass requested",
    summary: lines.join("\n"),
    checks: [],
    approval_token: token,
    buttons: [{ id: "approve", label: "Grant pass" }, { id: "deny", label: "Deny" }],
  };
}

/** An alert's title and body as they may leave the machine: scrubbed again for egress and clipped. Pure. */
export function alertText(title: string, body: string): { title: string; body: string } {
  return {
    title: scrubForRemote(title ?? "", CARD_TITLE_MAX).replace(/\s+/g, " ").trim() || "Align",
    body: scrubForRemote(body ?? "", ALERT_BODY_MAX).trim(),
  };
}

// ---- Remote Control link & opt-in stuck escalation cards (PR 3) -----------------------------------------------------

const REMOTE_ESCALATE_ID = /^remote_escalate:(ms_[a-f0-9]{16})$/;

/** The action id of an opt-in Slack Remote Control escalation card for a mission. */
export function remoteEscalateActionId(mission_id: string): string {
  if (!MISSION_ID.test(mission_id)) throw new TypeError("remoteEscalateActionId requires a valid mission id.");
  return `remote_escalate:${mission_id}`;
}

/** Parse a Remote Control escalation action id, or null when it is not one. */
export function remoteEscalateActionOf(action_id: string): { kind: "remote_escalate"; mission_id: string } | null {
  const m = REMOTE_ESCALATE_ID.exec(String(action_id ?? ""));
  return m ? { kind: "remote_escalate", mission_id: m[1] } : null;
}

/** Payload hash bound into the single-use HMAC token of a Remote Control escalation button. */
export function remoteEscalatePayloadSha256(mission_id: string, harness: string | null = null): string {
  return createHash("sha256")
    .update(canonicalJson({ v: 1, kind: "remote_escalate", mission_id, harness: harness ?? null }))
    .digest("hex");
}

/**
 * Validate a candidate Remote Control URL for display on a Slack card. Returns the normalized URL only when it passes
 * strict origin validation (`https://claude.ai/...`, `https://chatgpt.com/...`, or an explicitly configured Codex
 * endpoint), else null.
 */
export function remoteControlLinkOf(url: string | null | undefined, allowedEndpoints?: readonly string[]): string | null {
  if (!url) return null;
  const res = validateRemoteControlUrl(url, { allowedEndpoints });
  return res.ok ? res.url : null;
}

/** A remote card that may also carry a strictly validated pre-armed Remote Control link for tap-to-open display. */
export interface RemoteStuckCard extends RemoteActionCard {
  remote_url?: string;
}

/**
 * Build a Slack card for a stuck or needs-input mission:
 * - When a live pre-armed Remote Control URL is present (and passes strict origin validation), attaches a safe
 *   tap-to-open link (`remote_url`). Untrusted URLs are silently dropped.
 * - When no pre-armed URL exists and opt-in `allow_remote_escalate` is enabled with a minted single-use token, offers
 *   "Start Remote Control", "Dismiss", and "Pause mission" (never offering outbound-send approval).
 * Pure.
 */
export function stuckRemoteCard(input: {
  mission_id: string;
  mission_title?: string | null;
  reason: string;
  token?: string | null;
  remote_url?: string | null;
  allow_remote_escalate?: boolean;
  allowed_endpoints?: readonly string[];
}): RemoteStuckCard {
  const mission = scrubForRemote(input.mission_title ?? "", CARD_LINE_MAX).replace(/\s+/g, " ").trim();
  const reason = scrubForRemote(input.reason ?? "", CARD_LINE_MAX).replace(/\s+/g, " ").trim() || "Session needs your input.";
  const validUrl = remoteControlLinkOf(input.remote_url, input.allowed_endpoints);
  const lines: string[] = [];
  if (mission) lines.push(line("Mission", mission));
  lines.push(line("Status", reason));

  const actionId = remoteEscalateActionId(input.mission_id);
  const buttons: { id: RemoteButton; label: string }[] = [];
  if (validUrl) {
    lines.push("Remote Control is pre-armed for this mission. Tap Open in Remote Control below. Outbound sends still require approval on your computer.");
    if (input.token) buttons.push({ id: "pause", label: "Pause mission" });
  } else if (input.allow_remote_escalate === true && input.token) {
    lines.push("Start Remote Control to steer this mission from your phone, or pause it. Outbound sends still require approval on your computer.");
    buttons.push(
      { id: "approve", label: "Start Remote Control" },
      { id: "deny", label: "Dismiss" },
      { id: "pause", label: "Pause mission" },
    );
  } else {
    lines.push("Check this mission on your computer (`align open` or `align attach`).");
    if (input.token) buttons.push({ id: "pause", label: "Pause mission" });
  }

  return {
    action_id: actionId,
    mission_id: input.mission_id,
    severity: "high",
    title: clipText("Mission needs your input", CARD_TITLE_MAX),
    summary: lines.join("\n"),
    checks: [],
    approval_token: input.token ?? "",
    buttons,
    ...(validUrl ? { remote_url: validUrl } : {}),
  };
}

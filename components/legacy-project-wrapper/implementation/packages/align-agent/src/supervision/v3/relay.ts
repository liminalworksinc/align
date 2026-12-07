// Requests between people. One person's agent sends a request, the other person's computer receives it, and each
// side agreed once: a person rule signed in the approval window, or a one-time approval for a single request.
//
// What this file guarantees:
//   - A request is drafted and redacted on this computer. Nothing about it reaches the server until its author's
//     standing rule or one-time approval exists. The only earlier server read is the workspace directory, which names
//     no recipient and carries nothing of the draft.
//   - A rule comes only from a decision signed in the approval window. The server gets that signed decision and
//     checks it against the statement it builds from its own records.
//   - The bytes leave under a single-use grant for exactly those bytes, and every transfer is recorded.
//   - While Align is paused nothing is proposed, uploaded, claimed or asked.
//
// relay-client.ts speaks the wire protocol. tools.ts and runtime.ts call the functions exported here.
import { randomBytes } from "node:crypto";
import { untrusted } from "../untrusted.ts";
import { consumeGrant, issueGrant, sha256Hex } from "./grants.ts";
import { readExactBlob, recordTransfer, storeExactBlob, updateTransferOutcome } from "./receipts.ts";
import { redactForEgress } from "./redact.ts";
import { ALL_ACTIONS, MAX_RELAY_BYTES, MAX_SUMMARY_CHARS, RELAY_ACTIONS, RelayClient } from "./relay-client.ts";
import type { RelayDirectory, RelayItem, RelayRefused, RelayWire } from "./relay-client.ts";
import { consumeOnceRule, currentEnrollment, listRules, requestRule, revokeRules, ruleStillValid } from "./rules.ts";
import type { V3Runtime } from "./runtime.ts";
import { itemHash, personRuleStatement, personSubject as subjectOf, relayItem } from "./statement.ts";
import { ensureRelayTables, policyRev, relayMeta, setRelayMeta, v3Tx } from "./store.ts";
import { V3Refusal } from "./types.ts";
import type {
  DecisionChoice, GrantClaim, PersonRuleBinding, RefusalCode, RelayAction, RelayDirection, RuleRecord, SignedDecision,
} from "./types.ts";

// ---- What callers see ------------------------------------------------------------------------------------------

/** The harness session a tool call came from. */
export interface SessionRef { readonly harness: string; readonly session: string }

export interface SendRequest extends SessionRef {
  /** Who to send to: their email address, their name, or their id. Not needed for a reply. */
  readonly to?: string;
  /** The workspace by id or name. Optional when this computer is paired for one workspace or has a default. */
  readonly workspace?: string;
  readonly action: RelayAction;
  readonly body: string;
  readonly summary?: string;
  /** The id of a received request this one answers. */
  readonly replyTo?: string;
}

export type OutState = "draft" | "cancelled" | "failed" | "pending_consent" | "accepted" | "deliverable" | "claimed" | "denied" |
  "withdrawn" | "expired";
export type InState = "waiting" | "accepted" | "ready" | "received" | "denied" | "withdrawn" | "expired" | "failed" | "elsewhere";

export interface SendResult {
  readonly request_id: string;
  readonly state: OutState;
  readonly to: string;
  readonly workspace: string;
  readonly action: RelayAction;
  readonly bytes: number;
  readonly secrets_removed: number;
  /** True when this send showed the approval window. */
  readonly first_use: boolean;
  readonly expires_at: number;
  /** One sentence on where the request stands. */
  readonly note: string;
}

export interface OutboxEntry {
  readonly request_id: string; readonly to: string; readonly workspace: string; readonly action: RelayAction;
  readonly summary: string; readonly bytes: number; readonly state: OutState; readonly held: boolean;
  readonly created_at: number; readonly expires_at: number; readonly reply_to: string | null; readonly note: string;
}

export interface InboxEntry {
  readonly request_id: string;
  readonly from: string;
  readonly from_id: string;
  readonly workspace: string;
  readonly workspace_id: string;
  readonly action: RelayAction;
  /** Written by the sender. Wrapped as untrusted text. */
  readonly summary: string;
  readonly bytes: number;
  readonly state: InState;
  readonly held: boolean;
  /** True until the request has been shown to a harness session. */
  readonly unread: boolean;
  readonly received_at: number;
  readonly expires_at: number;
  readonly reply_to: string | null;
  /** True when this person's rule lets a change request from the sender draft a branch. */
  readonly draft_branch: boolean;
  readonly note: string;
}

/** One request with its body, as given to a harness session. */
export interface RequestBody {
  readonly entry: InboxEntry;
  /** The exact text recorded as given to the harness. Null when the body is larger than the inline limit. */
  readonly text: string | null;
  /** `text` inside an untrusted-text envelope, ready for a tool result. */
  readonly untrusted: string | null;
  readonly secrets_removed: number;
}

export interface RelayHooks {
  /** A request arrived and is stored on this computer. */
  readonly onArrived?: (entry: InboxEntry) => void;
  /**
   * A change request arrived from a person whose rule allows a draft branch. The caller starts `align_change` with
   * `land: branch` under the repo rule, with the request as untrusted text. Called once per request.
   */
  readonly onDraftRequest?: (entry: InboxEntry) => void;
}

export interface RelayOptions extends RelayHooks {
  /** The Align server this computer is paired with, for the links a refusal points to. */
  readonly server: string;
  /** The workspaces this computer is paired for. */
  readonly workspaces: () => readonly { readonly id: string; readonly name: string }[];
  readonly defaultWorkspace?: () => string | null;
  /**
   * The workspace a folder on this computer is shared with, by the paired agent's folder rules, or null. What a
   * person wrote reaches a session by itself only in a folder shared with the request's workspace, and a draft branch
   * is made only in a repository in such a folder. Without this, no folder counts as shared.
   */
  readonly folderWorkspace?: (folder: string) => string | null;
  /**
   * The workspaces that sessions working in a folder are shared with one by one, without a folder rule. Null when
   * that cannot be read, and then such a session counts as shared with a workspace nobody can name.
   */
  readonly sessionWorkspaces?: (folder: string) => readonly string[] | null;
}

export interface Relay {
  readonly rt: V3Runtime;
  readonly client: RelayClient;
  readonly options: RelayOptions;
  /** In-memory only: what is being uploaded or claimed right now, and the one approval window at a time. */
  readonly live: { readonly busy: Set<string>; window: Promise<void>; polling: Promise<PollReport> | null };
}

export interface PollReport {
  readonly reachable: boolean;
  readonly paused: boolean;
  readonly changed: number;
  readonly uploaded: number;
  readonly claimed: number;
  readonly asked: number;
  /** Why the server refused the poll, when it did. */
  readonly code?: string;
}

/** How long a request waits for the other person before it expires. The server allows 72 hours. */
export const REQUEST_LIFETIME_MS = 71 * 3_600_000;
/** After a window about one sender was denied or timed out, no new window about them for this long. */
export const ASK_AGAIN_MS = 10 * 60_000;
/** Bodies up to this size ride along in the next tool result. Larger ones are read with the inbox tool. */
export const INLINE_BODY_BYTES = 16 * 1024;
const MAX_UPLOAD_ATTEMPTS = 5;
/** Marks a request the person accepted in a signed-in browser instead of the approval window. */
const BROWSER_RULE = "browser";

/** Open the relay for a runtime. Creates its local tables when missing. Makes no server call. */
export function openRelay(rt: V3Runtime, wire: RelayWire, options: RelayOptions): Relay {
  ensureRelayTables(rt.db);
  return { rt, client: new RelayClient(wire), options, live: { busy: new Set(), window: Promise.resolve(), polling: null } };
}

// ---- Refusals --------------------------------------------------------------------------------------------------

const REFUSALS: Partial<Record<RefusalCode, readonly [string, string]>> = {
  paused: ["Align is paused.", "Run `align v3 resume`, then ask again."],
  not_enrolled: ["This Mac has no approval key yet.", "Run `align v3 on` once, then ask again."],
  decision_cancelled: ["You did not approve it, so nothing was sent.", "Ask again when you want to send it."],
  decision_expired: ["The approval window timed out, so nothing was sent.", "Ask again and approve within two minutes."],
  decision_invalid: ["The approval could not be verified, so nothing was sent.", "Run `align v3 status`, then ask again."],
  decision_consumed: ["That approval was already used.", "Ask again."],
  grant_invalid: ["The request could not be authorized.", "Run `align v3 status`, then ask again."],
  authority_ended: ["Permission ended before the request could move, so it was stopped.", "Ask again."],
  record_failed: ["Align could not write its record of the transfer, so nothing was passed on.", "Check free disk space and `align v3 status`, then ask again."],
  relay_unavailable: ["The Align server could not be reached, so nothing was sent.", "Check the network and `align status`, then ask again."],
};
function refusal(code: RefusalCode, what?: string, next?: string): V3Refusal {
  const [w, n] = REFUSALS[code] ?? ["The request was refused.", "Run `align v3 status`."];
  return new V3Refusal(code, what ?? w, next ?? n);
}
const sentence = (text: string): string => /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

/** A server refusal as the person should read it. The server's own messages are full sentences. */
function fromServer(relay: Relay, r: RelayRefused, workspaceId?: string): V3Refusal {
  if (r.code === "paused") return refusal("paused");
  const base = `${relay.options.server.replace(/\/+$/, "")}/app/relay`;
  const page = workspaceId ? `${base}?workspace_id=${encodeURIComponent(workspaceId)}` : base;
  if (r.status === 0 || r.status >= 500 || r.code === "bad_answer") {
    if (r.code === "relay_schema_unavailable") {
      return refusal("relay_unavailable", "Requests between people are not available on this Align server yet.", "Ask whoever runs the server to turn them on.");
    }
    return refusal("relay_unavailable");
  }
  switch (r.code) {
    case "signed_out":
      return refusal("relay_refused", "This Mac is signed out of Align.", "Run `align login`, then ask again.");
    case "device_changed":
      return refusal("relay_refused", "This Mac's Align pairing changed.", "Run `align status`, then ask again.");
    case "not_found":
      return r.status === 404
        ? refusal("person_unknown", "That person, workspace or request was not found, or requests between people are off on this server.", "Check the name and the workspace, then ask again.")
        : refusal("relay_refused", sentence(r.message), "Ask again.");
    case "relay_off": return refusal("relay_refused", "Requests are turned off for you in this workspace.", `Turn them on at ${page}, then ask again.`);
    case "relay_unavailable": return refusal("relay_refused", sentence(r.message), "Ask them to turn requests on, then ask again.");
    case "relay_held": return refusal("relay_refused", sentence(r.message), `Resume requests with \`align v3 resume\` or at ${page}, then ask again.`);
    case "approval_key_required":
      return refusal("relay_refused", "This Mac's approval key is not registered with your Align account yet.", "Run `align v3 on` and confirm the key in the browser, then ask again.");
    case "slow_down": return refusal("relay_refused", sentence(r.message), "Wait, then ask again.");
    default: return refusal("relay_refused", sentence(r.message), "Ask again.");
  }
}

// ---- Rows ------------------------------------------------------------------------------------------------------

interface OutRow {
  id: string; workspace: string; recipient: string; action: RelayAction; summary: string; sha256: string; byte_length: number;
  reply_to: string | null; remote_id: string | null; state: OutState; created_at: number; updated_at: number;
  rule_id: string | null; harness: string; session: string; recipient_label: string; workspace_label: string; redactions: number;
  expires_at: number; grant_id: string | null; attempts: number; transfer_id: number | null; held: number; note: string | null;
}
interface InRow {
  id: string; workspace: string; sender: string; action: RelayAction; summary: string; sha256: string; byte_length: number;
  reply_to: string | null; received_at: number; surfaced_at: number | null; state: InState;
  rule_id: string | null; sender_label: string; workspace_label: string; draft_branch: number; expires_at: number;
  asked_at: number | null; drafted_at: number | null; held: number; note: string | null;
}
interface RuleLink {
  rule_id: string; workspace: string; person: string; direction: RelayDirection; person_label: string; workspace_label: string;
  remote_id: string | null; registered_at: number | null; revoke_pending: number;
}

const OUT_SQL = "SELECT o.*, r.rule_id, r.harness, r.session, r.recipient_label, r.workspace_label, r.redactions, r.expires_at, r.grant_id, " +
  "r.attempts, r.transfer_id, r.held, r.note FROM v3_outbox o JOIN v3_relay_out r ON r.id = o.id";
const IN_SQL = "SELECT i.*, r.rule_id, r.sender_label, r.workspace_label, r.draft_branch, r.expires_at, r.asked_at, r.drafted_at, r.held, " +
  "r.note FROM v3_inbox i JOIN v3_relay_in r ON r.id = i.id";
const outRow = (relay: Relay, id: string): OutRow | undefined =>
  relay.rt.db.prepare(`${OUT_SQL} WHERE o.id = ?`).get(id) as unknown as OutRow | undefined;
const inRow = (relay: Relay, id: string): InRow | undefined =>
  relay.rt.db.prepare(`${IN_SQL} WHERE i.id = ?`).get(id) as unknown as InRow | undefined;

/**
 * How a request is held, as the `held` column keeps it. Each person's pause is its own hold on the server, and a
 * request moves on only when every hold on it is released, each by the person whose pause made it.
 */
const NOT_HELD = 0, HELD_BY_ME = 1, HELD_BY_THEM = 2;
type Hold = typeof NOT_HELD | typeof HELD_BY_ME | typeof HELD_BY_THEM;
/** This person's own hold comes first: it is the one their decision can lift. */
const holdOf = (item: { held: boolean; held_by_you: boolean }): Hold => !item.held ? NOT_HELD : item.held_by_you ? HELD_BY_ME : HELD_BY_THEM;

function setOut(relay: Relay, id: string, state: OutState, more: { note?: string | null; remote?: string; grant?: string | null; held?: Hold } = {}): void {
  const { db, cfg } = relay.rt;
  db.prepare("UPDATE v3_outbox SET state = ?, remote_id = COALESCE(?, remote_id), updated_at = ? WHERE id = ?").run(state, more.remote ?? null, cfg.now(), id);
  if (more.note !== undefined) db.prepare("UPDATE v3_relay_out SET note = ? WHERE id = ?").run(more.note, id);
  if (more.grant !== undefined) db.prepare("UPDATE v3_relay_out SET grant_id = ? WHERE id = ?").run(more.grant, id);
  if (more.held !== undefined) db.prepare("UPDATE v3_relay_out SET held = ? WHERE id = ?").run(more.held, id);
}
function setIn(relay: Relay, id: string, state: InState, more: { note?: string | null; held?: Hold } = {}): void {
  const { db } = relay.rt;
  db.prepare("UPDATE v3_inbox SET state = ? WHERE id = ?").run(state, id);
  if (more.note !== undefined) db.prepare("UPDATE v3_relay_in SET note = ? WHERE id = ?").run(more.note, id);
  if (more.held !== undefined) db.prepare("UPDATE v3_relay_in SET held = ? WHERE id = ?").run(more.held, id);
}

const OUT_NOTES: Record<OutState, string> = {
  draft: "Drafted on this Mac. Not sent.",
  cancelled: "Not sent. You did not approve it.",
  failed: "Not delivered.",
  pending_consent: "Sent. Waiting for them to accept requests from you.",
  accepted: "Accepted. The request is being delivered.",
  deliverable: "Delivered to Align. Their computer picks it up when it is online.",
  claimed: "Delivered to their computer.",
  denied: "They declined the request.",
  withdrawn: "Withdrawn. It was not delivered.",
  expired: "Expired before it was delivered.",
};
const IN_NOTES: Record<InState, string> = {
  waiting: "Waiting for your approval.",
  accepted: "Accepted. Waiting for their computer to deliver it.",
  ready: "On its way. This Mac takes it as soon as Align is running and not paused.",
  received: "Received.",
  denied: "You declined it.",
  withdrawn: "They withdrew it.",
  expired: "Expired before it arrived.",
  failed: "It arrived damaged and was discarded.",
  elsewhere: "Received on another of your computers.",
};
const HELD_NOTE = "Held by a pause. It keeps its deadline.";
const HELD_BY_THEM_NOTE = "Held by the other person's pause until they release it. It keeps its deadline.";
const heldNote = (held: number): string => held === HELD_BY_THEM ? HELD_BY_THEM_NOTE : HELD_NOTE;

function outEntry(row: OutRow): OutboxEntry {
  return {
    request_id: row.id, to: row.recipient_label, workspace: row.workspace_label, action: row.action, summary: row.summary,
    bytes: row.byte_length, state: row.state, held: !!row.held, created_at: row.created_at, expires_at: row.expires_at,
    reply_to: row.reply_to, note: row.held ? heldNote(row.held) : row.note ?? OUT_NOTES[row.state],
  };
}
function inEntry(row: InRow): InboxEntry {
  return {
    request_id: row.id, from: row.sender_label, from_id: row.sender, workspace: row.workspace_label, workspace_id: row.workspace,
    action: row.action, summary: untrusted(`summary from ${row.sender_label}`, redactForEgress(row.summary).text), bytes: row.byte_length,
    state: row.state, held: !!row.held, unread: row.state === "received" && row.surfaced_at === null, received_at: row.received_at,
    expires_at: row.expires_at, reply_to: row.reply_to, draft_branch: !!row.draft_branch,
    note: row.held ? heldNote(row.held) : row.note ?? IN_NOTES[row.state],
  };
}

// ---- Person rules ----------------------------------------------------------------------------------------------


function readBinding(text: string): PersonRuleBinding | null {
  try {
    const b = JSON.parse(text) as PersonRuleBinding;
    return Array.isArray(b.actions) && b.actions.every(a => RELAY_ACTIONS.includes(a)) && typeof b.draftBranch === "boolean" ? b : null;
  } catch { return null; }
}

/** The live standing rule this person signed for one person in one workspace and one direction, or null. */
function standingRule(relay: Relay, workspace: string, person: string, direction: RelayDirection): { rule: RuleRecord; binding: PersonRuleBinding } | null {
  const subject = subjectOf(workspace, person, direction);
  for (const rule of listRules(relay.rt.db)) {
    if (rule.kind !== "person" || rule.scope !== "always" || rule.subject !== subject) continue;
    const binding = readBinding(rule.binding);
    if (binding) return { rule, binding };
  }
  return null;
}

function signedOf(relay: Relay, ruleId: string): SignedDecision | null {
  const row = relay.rt.db.prepare("SELECT decision_payload, decision_signature FROM v3_rules WHERE id = ?").get(ruleId) as
    { decision_payload: string; decision_signature: string } | undefined;
  return row ? { payload: row.decision_payload, signature: row.decision_signature } : null;
}
const linkOf = (relay: Relay, ruleId: string): RuleLink | undefined =>
  relay.rt.db.prepare("SELECT * FROM v3_relay_rules WHERE rule_id = ?").get(ruleId) as unknown as RuleLink | undefined;

/** One approval window at a time, in the order they were asked for. */
function oneWindow<T>(relay: Relay, work: () => Promise<T>): Promise<T> {
  const run = relay.live.window.then(work, work);
  relay.live.window = run.then(() => undefined, () => undefined);
  return run;
}

interface Named { readonly id: string; readonly label: string }

/**
 * Show the person-rule window and store what was signed. The statement names the person, the workspace, the direction
 * and the kinds of request, exactly as the server will rebuild it. `item` names the one request the window is about,
 * or is null when it is about none: what is signed is good for that request and no other, and the server checks it
 * against its own record of the request. Returns the rule, or why there is none.
 */
async function askPersonRule(relay: Relay, input: {
  workspace: Named; person: Named; direction: RelayDirection; draftBranch: boolean; choices: readonly DecisionChoice[]; item: string | null;
}): Promise<RuleRecord | RefusalCode> {
  const { rt } = relay;
  const { statement, binding } = personRuleStatement({
    person: input.person.label, workspace: input.workspace.label, direction: input.direction, actions: ALL_ACTIONS, draftBranch: input.draftBranch,
  });
  const made = await oneWindow(relay, async () => {
    if (rt.paused()) return "paused" as const;
    return requestRule(rt.db, rt.cfg, rt.helper, {
      kind: "person", subject: subjectOf(input.workspace.id, input.person.id, input.direction), binding, statement, choices: input.choices,
      item: input.item,
    });
  });
  // Only a standing rule is registered with the server. "Allow once" travels with the one request it answers.
  if (typeof made === "string" || made.scope !== "always") return made;
  // A new standing rule replaced the old one for this subject: the old one's server rule goes when this one registers.
  rt.db.prepare(`INSERT INTO v3_relay_rules(rule_id, workspace, person, direction, person_label, workspace_label) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(rule_id) DO NOTHING`).run(made.id, input.workspace.id, input.person.id, input.direction, input.person.label, input.workspace.label);
  return made;
}

/** Drop a local rule that the server will never accept or no longer has, so the person is asked again next time. */
function dropRule(relay: Relay, ruleId: string, reason: string): void {
  try { revokeRules(relay.rt.db, { id: ruleId }, reason, relay.rt.cfg.now()); } catch { /* It stays unregistered and is retried. */ }
  relay.rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(ruleId);
}

/**
 * Register a standing rule with the server by presenting the decision the person signed. Turns requests on for this
 * person in the workspace first: they just approved a rule there. Returns the requests the new rule accepted.
 */
async function registerRule(relay: Relay, ruleId: string): Promise<{ ok: true; accepted: string[] } | RelayRefused> {
  const { rt, client } = relay;
  const link = linkOf(relay, ruleId);
  const row = rt.db.prepare("SELECT binding, item FROM v3_rules WHERE id = ? AND revoked_at IS NULL").get(ruleId) as
    { binding: string; item: string | null } | undefined;
  const binding = row ? readBinding(row.binding) : null;
  const signed = signedOf(relay, ruleId);
  if (!link || !row || !binding || !signed) return { ok: false, status: 409, code: "rule_gone", message: "That rule no longer exists on this Mac." };
  if (link.remote_id) return { ok: true, accepted: [] };
  const on = await client.setAccount(link.workspace, { opted_in: true });
  if (!on.ok) return on;
  // The window that made the rule may have been about one request. Its hash goes along, so the server can check that
  // what was signed is what it is being shown.
  const about = itemHash(row.item);
  const made = await client.createRule({
    workspace_id: link.workspace, person_id: link.person, direction: link.direction, actions: [...binding.actions].sort(),
    draft_branch: binding.draftBranch, signed, ...(about === null ? {} : { item_sha256: about }),
  });
  if (made.ok) {
    rt.db.prepare("UPDATE v3_relay_rules SET remote_id = ?, registered_at = ? WHERE rule_id = ?").run(made.value.id, rt.cfg.now(), ruleId);
    return { ok: true, accepted: made.value.accepted };
  }
  if (made.code === "decision_used") {
    // The server already took this decision and the answer was lost on the way back. Find the rule it made.
    const listed = await client.rules(link.workspace);
    const mine = listed.ok ? listed.value.find(r => r.person_id === link.person && r.direction === link.direction && r.source === "device" &&
      r.draft_branch === binding.draftBranch && r.actions.length === binding.actions.length) : undefined;
    if (mine) {
      rt.db.prepare("UPDATE v3_relay_rules SET remote_id = ?, registered_at = ? WHERE rule_id = ?").run(mine.id, rt.cfg.now(), ruleId);
      return { ok: true, accepted: [] };
    }
  }
  // An approval the server cannot verify, has used for something else, or that is too old never becomes a rule.
  if (made.code === "decision_invalid" || made.code === "decision_used") dropRule(relay, ruleId, "not_registered");
  return made;
}

const isAuthStopped = (code: string): boolean => code === "signed_out" || code === "device_changed";

/** Tell the server about every local revocation it has not heard, and register rules that are waiting. */
async function settleRules(relay: Relay): Promise<void> {
  const { rt, client } = relay;
  const gone = rt.db.prepare("SELECT * FROM v3_relay_rules WHERE revoke_pending = 1").all() as unknown as RuleLink[];
  for (const link of gone) {
    const done = link.remote_id ? await client.revokeRule(link.workspace, link.remote_id) : { ok: true as const };
    if (done.ok || (done.status >= 400 && done.status < 500 && !isAuthStopped(done.code))) {
      rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(link.rule_id);
    }
  }
  const waiting = rt.db.prepare("SELECT rule_id FROM v3_relay_rules WHERE remote_id IS NULL AND revoke_pending = 0").all() as { rule_id: string }[];
  for (const { rule_id } of waiting) {
    if (ruleStillValid(rt.db, rule_id)) await registerRule(relay, rule_id);
    else rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(rule_id);
  }
}

/** Local rules the server no longer has (or narrowed away from draft_branch) were changed there, in the browser. They end here too. */
function reconcileRules(relay: Relay, workspace: string, remote: readonly { readonly id: string; readonly draft_branch?: boolean }[]): void {
  const byId = new Map(remote.map(r => [r.id, r]));
  const links = relay.rt.db.prepare("SELECT * FROM v3_relay_rules WHERE workspace = ? AND remote_id IS NOT NULL AND revoke_pending = 0")
    .all(workspace) as unknown as RuleLink[];
  for (const link of links) {
    const matched = byId.get(link.remote_id!);
    if (!matched) {
      dropRule(relay, link.rule_id, "revoked_on_server");
      continue;
    }
    if (matched.draft_branch === false) {
      const row = relay.rt.db.prepare("SELECT binding FROM v3_rules WHERE id = ? AND revoked_at IS NULL").get(link.rule_id) as { binding: string } | undefined;
      if (row && readBinding(row.binding)?.draftBranch === true) dropRule(relay, link.rule_id, "narrowed_on_server");
    }
  }
}

export interface PersonRuleView {
  readonly workspace: string; readonly workspace_id: string; readonly person: string; readonly person_id: string;
  readonly direction: RelayDirection; readonly actions: readonly RelayAction[]; readonly draft_branch: boolean;
  readonly registered: boolean; readonly created_at: number;
}

/** Every standing person rule on this computer. */
export function personRules(relay: Relay): PersonRuleView[] {
  const out: PersonRuleView[] = [];
  for (const rule of listRules(relay.rt.db)) {
    if (rule.kind !== "person" || rule.scope !== "always") continue;
    const binding = readBinding(rule.binding);
    const link = linkOf(relay, rule.id);
    if (!binding || !link || link.revoke_pending) continue;
    out.push({ workspace: link.workspace_label, workspace_id: link.workspace, person: link.person_label, person_id: link.person,
      direction: link.direction, actions: binding.actions, draft_branch: binding.draftBranch, registered: link.remote_id !== null,
      created_at: rule.createdAt });
  }
  return out;
}

/**
 * Forget a person: revoke this computer's rules for them, at once, and tell the server. The local revocation does not
 * wait for the server. Returns how many rules ended.
 */
export async function revokePerson(relay: Relay, input: { workspace: string; person: string; direction?: RelayDirection }): Promise<number> {
  const { rt } = relay;
  const directions: readonly RelayDirection[] = input.direction ? [input.direction] : ["send", "receive"];
  let count = 0;
  for (const direction of directions) {
    count += revokeRules(rt.db, { kind: "person", subject: subjectOf(input.workspace, input.person, direction) }, "revoked_by_person", rt.cfg.now());
    rt.db.prepare("UPDATE v3_relay_rules SET revoke_pending = 1 WHERE workspace = ? AND person = ? AND direction = ?")
      .run(input.workspace, input.person, direction);
  }
  // What had not been shown yet from that person is no longer shown.
  if (directions.includes("receive")) {
    rt.db.prepare(`UPDATE v3_inbox SET state = 'denied' WHERE workspace = ? AND sender = ? AND state IN ('waiting','accepted','ready')`).run(input.workspace, input.person);
  }
  await settleRules(relay);
  return count;
}

/**
 * Let, or stop letting, change requests from one person draft a branch. This is a new standing rule, so it shows the
 * approval window with the new sentence. Returns true when the rule now says what was asked.
 */
export async function setDraftBranch(relay: Relay, input: { workspace: string; person: string; on: boolean }): Promise<boolean> {
  const { rt } = relay;
  if (rt.paused()) throw refusal("paused");
  if (!currentEnrollment(rt.db)) throw refusal("not_enrolled");
  const dir = await directory(relay, input.workspace);
  const person = dir.people.find(p => p.id === input.person);
  if (!person) throw refusal("person_unknown", "That person is not in this workspace.", "Check the name and the workspace, then ask again.");
  const made = await askPersonRule(relay, {
    workspace: dir.workspace, person, direction: "receive", draftBranch: input.on, choices: ["always"], item: null,
  });
  if (typeof made === "string") throw refusal(made);
  const registered = await registerRule(relay, made.id);
  if (!registered.ok) throw fromServer(relay, registered, input.workspace);
  return true;
}

// ---- The approval key and the directory ------------------------------------------------------------------------

export type ApprovalKeyState = { readonly registered: true } |
  { readonly registered: false; readonly url: string; readonly code: string; readonly expires_at: number };

/**
 * Make sure the server knows this computer's approval key. A new key is registered only by its owner, in a browser
 * signed in recently: the answer then carries the page to open. `align v3 on` calls this once.
 */
export async function ensureApprovalKey(relay: Relay): Promise<ApprovalKeyState> {
  const enrolled = currentEnrollment(relay.rt.db);
  if (!enrolled) throw refusal("not_enrolled");
  const answer = await relay.client.requestApprovalKey(enrolled.publicKeyX963);
  if (!answer.ok) throw fromServer(relay, answer);
  if (answer.value.registered) return { registered: true };
  return { registered: false, url: `${relay.options.server.replace(/\/+$/, "")}${answer.value.verify_path}`, code: answer.value.code ?? "",
    expires_at: answer.value.expires_at ?? 0 };
}

const onKey = (relay: Relay, workspace: string): string => `relay_on:${relay.options.server}:${workspace}`;

/**
 * Turn requests on for this person in each workspace this computer is paired for, once per workspace. `align v3 on`
 * is the one switch, so a workspace is switched on the first time it is seen and never again: someone who later
 * turns requests off in the browser is not switched back on. After `turnOff` only `turnOn` switches a workspace on
 * again (`again`). Returns how many workspaces were switched on now.
 */
async function switchOn(relay: Relay, again = false): Promise<number> {
  let count = 0;
  for (const { id } of relay.options.workspaces()) {
    const seen = relayMeta(relay.rt.db, onKey(relay, id));
    if (seen === "1" || (seen !== null && !again)) continue;
    const answer = await relay.client.setAccount(id, { opted_in: true });
    if (answer.ok) { setRelayMeta(relay.rt.db, onKey(relay, id), "1"); count++; }
  }
  return count;
}

/**
 * What `align v3 on` does for requests between people: turn them on in this computer's workspaces and make sure the
 * server knows its approval key. When the key is new the answer carries the page its owner confirms it on.
 */
export async function turnOn(relay: Relay): Promise<ApprovalKeyState> {
  if (!currentEnrollment(relay.rt.db)) throw refusal("not_enrolled");
  const key = await ensureApprovalKey(relay);
  await switchOn(relay, true);
  return key;
}

/** What `align v3 off` does: stop taking and sending requests in this computer's workspaces. Rules stay until revoked. */
export async function turnOff(relay: Relay): Promise<void> {
  for (const { id } of relay.options.workspaces()) {
    const answer = await relay.client.setAccount(id, { opted_in: false });
    if (answer.ok) setRelayMeta(relay.rt.db, onKey(relay, id), "off");
  }
}

async function directory(relay: Relay, workspace: string): Promise<RelayDirectory> {
  const answer = await relay.client.directory(workspace);
  if (!answer.ok) throw fromServer(relay, answer, workspace);
  reconcileRules(relay, workspace, answer.value.rules);
  return answer.value;
}

function resolveWorkspace(relay: Relay, wanted: string | undefined): string {
  const all = relay.options.workspaces();
  const pick = wanted?.trim() || relay.options.defaultWorkspace?.() || (all.length === 1 ? all[0].id : "");
  if (!pick) {
    throw refusal("person_unknown", "This computer is paired for more than one workspace, so the request needs one named.", "Name the workspace, then ask again.");
  }
  const byId = all.find(w => w.id === pick);
  if (byId) return byId.id;
  const byName = all.filter(w => w.name.toLowerCase() === pick.toLowerCase());
  if (byName.length === 1) return byName[0].id;
  throw refusal("person_unknown", "This computer is not paired for a workspace with that name.", "Check the workspace name with `align status`, then ask again.");
}

function resolvePerson(dir: RelayDirectory, wanted: string): Named & { takes_requests: boolean } {
  const key = wanted.trim().toLowerCase();
  const matches = dir.people.filter(p => p.id === wanted.trim() || p.email.toLowerCase() === key);
  const found = matches.length > 0 ? matches : dir.people.filter(p => p.name.toLowerCase() === key);
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw refusal("person_unknown", "More than one person in this workspace has that name.", "Use their email address, then ask again.");
  }
  throw refusal("person_unknown", "Nobody in this workspace matches that name or address.", "Check the name and the workspace, then ask again.");
}

// ---- Grants and records ----------------------------------------------------------------------------------------

const conversationOf = (id: string): string => `relay:${id}`;

/**
 * One transfer: a single-use grant for exactly these bytes, consumed now, and a row in the record. Returns the row id.
 * Throws a refusal when Align is paused, the rule ended, or the record could not be written. Nothing moves then.
 */
function grantAndRecord(relay: Relay, input: {
  ruleId: string; conversation: string; step: number; kind: "relay" | "return"; audience: string;
  direction: "to_relay" | "from_relay" | "to_harness"; destination: string; redactions: number; outcome: "sent" | "unknown";
}, bytes: Buffer): number {
  const { rt } = relay;
  const { cfg, db } = rt;
  // Bytes the server already handed over are recorded even if a pause began meanwhile: they are here either way.
  if (input.direction !== "from_relay" && rt.paused()) throw refusal("paused");
  if (input.ruleId !== BROWSER_RULE && !ruleStillValid(db, input.ruleId)) throw refusal("authority_ended");
  const claim: GrantClaim = {
    kind: input.kind, audience: input.audience.slice(0, 300), ruleId: input.ruleId, conversationId: input.conversation, turn: 1, step: input.step,
    policyRev: policyRev(db), exact: { sha256: sha256Hex(bytes), byteLength: bytes.byteLength },
  };
  const grant = issueGrant(db, rt.keys, claim, cfg.limits.grantTtlMs, cfg.now());
  if (!grant || consumeGrant(db, rt.keys.publicKey, grant, claim, bytes, cfg.now()) !== "ok") throw refusal(rt.paused() ? "paused" : "grant_invalid");
  try {
    return recordTransfer(db, cfg.home, {
      grantId: grant.id, ruleId: input.ruleId, conversationId: input.conversation, turn: 1, step: input.step, direction: input.direction,
      destination: input.destination.slice(0, 300), account: relay.options.server.slice(0, 300), redactions: input.redactions, outcome: input.outcome,
    }, bytes, cfg.now());
  } catch {
    throw refusal("record_failed");
  }
}

// ---- Sending ---------------------------------------------------------------------------------------------------

function oneLine(text: string): string {
  return text.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
}
function summaryFor(given: string | undefined, body: string): string {
  const source = given !== undefined && given.trim().length > 0 ? given : body.trim().split("\n", 1)[0] ?? "";
  const line = oneLine(redactForEgress(source).text);
  return line.length <= MAX_SUMMARY_CHARS ? line : `${line.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`;
}

/**
 * Send a request to a person. Drafts and redacts it here, shows one window the first time for that person, and after
 * that sends with none. Throws V3Refusal with what happened and the one next step.
 */
export async function send(relay: Relay, request: SendRequest): Promise<SendResult> {
  const { rt, client } = relay;
  const { cfg, db } = rt;
  if (rt.paused()) throw refusal("paused");
  if (!currentEnrollment(db)) throw refusal("not_enrolled");
  if (!RELAY_ACTIONS.includes(request.action)) {
    throw refusal("relay_refused", "A request is a message, a review or a change.", "Choose one of those, then ask again.");
  }

  // The draft: redacted on this computer before anything else happens to it.
  const safe = redactForEgress(typeof request.body === "string" ? request.body : "");
  const bytes = Buffer.from(safe.text, "utf8");
  if (safe.text.trim().length === 0) throw refusal("nothing_to_send", "The request has no text.", "Write what you want to ask, then ask again.");
  if (bytes.byteLength > MAX_RELAY_BYTES) {
    throw refusal("relay_refused", "The request is larger than 256 KB.", "Shorten it or send it in parts, then ask again.");
  }
  const digest = sha256Hex(bytes);
  const summary = summaryFor(request.summary, safe.text);

  // Who it is for. A reply goes back to whoever sent the request it answers.
  let workspaceId: string, wanted: string, replyTo: string | null = null;
  if (request.replyTo !== undefined) {
    const parent = inRow(relay, request.replyTo);
    if (!parent || parent.state !== "received") {
      throw refusal("relay_refused", "There is no received request with that id to reply to.", "Check the id with the inbox, then ask again.");
    }
    workspaceId = parent.workspace; wanted = parent.sender; replyTo = parent.id;
  } else {
    if (typeof request.to !== "string" || request.to.trim().length === 0) {
      throw refusal("person_unknown", "The request does not say who it is for.", "Name the person, then ask again.");
    }
    workspaceId = resolveWorkspace(relay, request.workspace); wanted = request.to;
  }
  const dir = await directory(relay, workspaceId);
  const person = resolvePerson(dir, wanted);

  const id = `rq_${randomBytes(12).toString("hex")}`;
  const now = cfg.now();
  const expiresAt = now + REQUEST_LIFETIME_MS;
  const drafted = v3Tx(db, () => {
    db.prepare(`INSERT INTO v3_outbox(id, workspace, recipient, action, summary, sha256, byte_length, reply_to, remote_id, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'draft', ?, ?)`).run(id, workspaceId, person.id, request.action, summary, digest, bytes.byteLength, replyTo, now, now);
    db.prepare(`INSERT INTO v3_relay_out(id, rule_id, harness, session, recipient_label, workspace_label, redactions, expires_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`).run(id, request.harness, request.session, person.label, dir.workspace.label, safe.count, expiresAt);
    return true;
  }, false);
  if (!drafted) throw refusal("record_failed");
  const stop: (state: OutState, error: V3Refusal) => never = (state, error) => {
    setOut(relay, id, state, { note: error.message });
    throw error;
  };

  // The author's authority: this Mac's standing rule, a browser-created send rule from the server, or the window.
  const standing = standingRule(relay, workspaceId, person.id, "send");
  let rule: RuleRecord | null = standing && standing.binding.actions.includes(request.action) ? standing.rule : null;
  let firstUse = false;
  let once: SignedDecision | undefined;
  if (rule && !linkOf(relay, rule.id)?.remote_id) {
    const registered = await registerRule(relay, rule.id);
    if (!registered.ok) {
      if (registered.code !== "decision_invalid" && registered.code !== "decision_used") stop("failed", fromServer(relay, registered, workspaceId));
      rule = null;
    }
  }
  const browserSend = !rule && dir.rules.some(r =>
    r.source === "browser" && r.person_id === person.id && r.direction === "send" && r.actions.includes(request.action));
  let ruleId: string | null = rule ? rule.id : browserSend ? BROWSER_RULE : null;
  if (!ruleId) {
    if (!dir.approval_key.registered) {
      const key = await ensureApprovalKey(relay).catch((error: unknown) => stop("failed", error instanceof V3Refusal ? error : refusal("relay_unavailable")));
      if (!key.registered) {
        stop("failed", refusal("relay_refused", "This Mac's approval key is not registered with your Align account yet.",
          `Open ${key.url} in your browser and confirm, then ask again.`));
      }
    }
    firstUse = true;
    // What is signed names this request: its id, its kind and its exact bytes. "Allow once" is good for nothing else.
    const made = await askPersonRule(relay, {
      workspace: dir.workspace, person, direction: "send", draftBranch: false, choices: ["always", "once"],
      item: relayItem({ purpose: "send", id, action: request.action, digest, bytes: bytes.byteLength }),
    });
    if (typeof made === "string") return stop(made === "decision_cancelled" ? "cancelled" : "failed", refusal(made));
    rule = made;
    ruleId = made.id;
    if (made.scope === "always") {
      const registered = await registerRule(relay, made.id);
      if (!registered.ok) stop("failed", fromServer(relay, registered, workspaceId));
    } else {
      // "Allow once" is spent here, before anything is sent, and travels with this one proposal.
      const signed = signedOf(relay, made.id);
      if (!signed || !consumeOnceRule(db, made.id, cfg.now())) return stop("failed", refusal("decision_consumed"));
      once = signed;
      if (!dir.account.opted_in) {
        const on = await client.setAccount(workspaceId, { opted_in: true });
        if (!on.ok) stop("failed", fromServer(relay, on, workspaceId));
      }
    }
  }
  if (rt.paused()) stop("failed", refusal("paused"));
  if (!storeExactBlob(cfg.home, digest, bytes)) stop("failed", refusal("record_failed"));
  db.prepare("UPDATE v3_relay_out SET rule_id = ? WHERE id = ?").run(ruleId, id);

  // The proposal: who, to whom, what kind, a digest, a size, a summary and a deadline. No bytes.
  const proposal = {
    workspace_id: workspaceId, correlation_id: id, recipient_id: person.id, action: request.action, expires_at: expiresAt, digest,
    bytes: bytes.byteLength, summary, ...(replyTo ? { reply_to: replyTo } : {}), ...(once ? { signed: once } : {}),
  };
  let proposed = await client.propose(proposal);
  // The same id is safe to present again: the server answers with the request it already has.
  if (!proposed.ok && (proposed.status === 0 || proposed.status >= 500) && proposed.code !== "paused") {
    if (rt.paused()) return stop("failed", refusal("paused"));
    if (!once && ruleId !== BROWSER_RULE && !ruleStillValid(db, ruleId)) return stop("failed", refusal("authority_ended"));
    proposed = await client.propose(proposal);
  }
  if (!proposed.ok) return stop("failed", fromServer(relay, proposed, workspaceId));
  noteSent(relay, proposed.value);
  if (proposed.value.state === "accepted" && proposed.value.grant_id) await upload(relay, id);

  const row = outRow(relay, id)!;
  const entry = outEntry(row);
  return {
    request_id: id, state: row.state, to: person.label, workspace: dir.workspace.label, action: request.action, bytes: bytes.byteLength,
    secrets_removed: safe.count, first_use: firstUse, expires_at: expiresAt, note: entry.note,
  };
}

/** Record what the server says about a request this computer sent. Ignores anything that is not this computer's. */
function noteSent(relay: Relay, item: RelayItem): OutRow | null {
  if (item.role !== "sender" || !item.correlation_id) return null;
  const row = outRow(relay, item.correlation_id);
  if (!row || row.workspace !== item.workspace_id || (row.remote_id !== null && row.remote_id !== item.id)) return null;
  // The server must be describing the request that was approved here.
  if (item.digest !== row.sha256 || item.bytes !== row.byte_length || item.person.id !== row.recipient || item.action !== row.action) return null;
  const arrived = item.state === "deliverable" || item.state === "claimed";
  // A request this computer gave up on is left alone, unless the server has its bytes: then an upload did arrive and
  // only its answer was lost, and the record says so.
  if (row.state === "cancelled" || (row.state === "failed" && !arrived)) return null;
  const grant = item.state === "accepted" ? item.grant_id ?? null : null;
  setOut(relay, row.id, item.state, { remote: item.id, grant, held: holdOf(item), note: null });
  if (arrived) settleUpload(relay, row.id);
  return outRow(relay, row.id) ?? null;
}

/**
 * The server has the bytes of this request. When no try is recorded as sent, the newest try that got no answer is the
 * one that arrived. A try the server refused stays refused.
 */
function settleUpload(relay: Relay, id: string): void {
  const tries = relay.rt.db.prepare(`SELECT id, outcome FROM v3_transfers WHERE conversation_id = ? AND direction = 'to_relay'
    ORDER BY id DESC`).all(conversationOf(id)) as unknown as { id: number; outcome: string }[];
  if (tries.some(t => t.outcome === "sent")) return;
  const arrived = tries.find(t => t.outcome === "unknown");
  if (arrived) updateTransferOutcome(relay.rt.db, arrived.id, { outcome: "sent" });
}

/**
 * Upload one accepted request: a grant for its exact bytes, consumed here, a record of the transfer, then the bytes.
 * The server checks them against the digest and length the other person accepted.
 */
async function upload(relay: Relay, id: string): Promise<"sent" | "refused" | "unknown" | "skipped"> {
  const { rt, client } = relay;
  const { cfg, db } = rt;
  const lock = `out:${id}`;
  if (relay.live.busy.has(lock) || rt.paused()) return "skipped";
  relay.live.busy.add(lock);
  try {
    const row = outRow(relay, id);
    if (!row || row.state !== "accepted" || row.held || !row.grant_id || !row.remote_id) return "skipped";
    // The try before this one got no answer, so its bytes may be on the server already.
    const unanswered = row.transfer_id !== null && (db.prepare("SELECT outcome FROM v3_transfers WHERE id = ?")
      .get(row.transfer_id) as { outcome: string } | undefined)?.outcome === "unknown";
    const end = async (note: string): Promise<"refused"> => {
      await client.decide(row.workspace, row.remote_id!, "withdraw");
      setOut(relay, id, "withdrawn", { note, grant: null });
      return "refused";
    };
    if (!row.rule_id || (row.rule_id !== BROWSER_RULE && !ruleStillValid(db, row.rule_id))) {
      return await end("Your approval for this person ended before the request was delivered, so it was withdrawn.");
    }
    const bytes = readExactBlob(cfg.home, row.sha256);
    if (!bytes || bytes.byteLength !== row.byte_length) return await end("The draft is no longer on this Mac, so the request was withdrawn.");
    let transfer: number;
    try {
      transfer = grantAndRecord(relay, {
        ruleId: row.rule_id, conversation: conversationOf(id), step: row.attempts, kind: "relay", audience: `relay:${row.workspace}:${row.recipient}`,
        direction: "to_relay", destination: `${row.recipient_label} in ${row.workspace_label}`, redactions: row.redactions, outcome: "unknown",
      }, bytes);
    } catch (error) {
      if (error instanceof V3Refusal && error.code === "paused") return "skipped";
      return await end(error instanceof V3Refusal ? `${error.message} The request was withdrawn.` : "The request could not be authorized, so it was withdrawn.");
    }
    db.prepare("UPDATE v3_relay_out SET attempts = attempts + 1, transfer_id = ? WHERE id = ?").run(transfer, id);
    const answer = await client.upload({
      workspace_id: row.workspace, request_id: row.remote_id, grant_id: row.grant_id, digest: row.sha256, bytes: row.byte_length,
      payload: bytes.toString("utf8"),
    });
    if (answer.ok) {
      updateTransferOutcome(db, transfer, { outcome: "sent" });
      setOut(relay, id, answer.value.state, { grant: null, note: null });
      return "sent";
    }
    if (answer.code === "paused") return "skipped";
    if (isAuthStopped(answer.code)) return "skipped";
    if (answer.status === 0 || answer.status >= 500) {
      // The server may or may not have the bytes. The record says so until a later answer settles it.
      if (row.attempts + 1 >= MAX_UPLOAD_ATTEMPTS) setOut(relay, id, "failed", { grant: null, note: "The Align server could not be reached to deliver it." });
      return "unknown";
    }
    updateTransferOutcome(db, transfer, { outcome: "refused" });
    // Held on the server: by the other person's pause, unless this row already says it is this person's own. The next
    // answer from the server says which.
    if (answer.code === "relay_held") { setOut(relay, id, "accepted", { held: row.held === HELD_BY_ME ? HELD_BY_ME : HELD_BY_THEM }); return "refused"; }
    // The server refuses bytes it already has. After a try that got no answer that may be all this is, and withdrawing
    // would take back a request that arrived. What the server says next settles it: delivered, or still waiting, in
    // which case the next refusal withdraws.
    if (unanswered && answer.status === 409) return "refused";
    return await end(`${sentence(answer.message)} The request was withdrawn.`);
  } finally {
    relay.live.busy.delete(lock);
  }
}

/** Take back a request this computer sent, while it has not been delivered. */
export async function withdraw(relay: Relay, requestId: string): Promise<OutboxEntry> {
  const row = outRow(relay, requestId);
  if (!row) throw refusal("relay_refused", "There is no sent request with that id.", "Check the id, then ask again.");
  if (row.remote_id && (row.state === "pending_consent" || row.state === "accepted" || row.state === "deliverable")) {
    const answer = await relay.client.decide(row.workspace, row.remote_id, "withdraw");
    if (!answer.ok && answer.code !== "relay_conflict") throw fromServer(relay, answer, row.workspace);
    if (answer.ok) setOut(relay, row.id, answer.value.state, { grant: null, note: null });
  } else if (row.state === "draft") setOut(relay, row.id, "cancelled");
  return outEntry(outRow(relay, requestId)!);
}

/** Everything this computer sent, newest first. */
export function outbox(relay: Relay, limit = 50): OutboxEntry[] {
  const rows = relay.rt.db.prepare(`${OUT_SQL} ORDER BY o.created_at DESC, o.id LIMIT ?`).all(Math.max(1, Math.min(200, limit))) as unknown as OutRow[];
  return rows.map(outEntry);
}

// ---- Receiving -------------------------------------------------------------------------------------------------

function keepInbound(relay: Relay, item: RelayItem, state: InState, workspaceLabel: string): InRow {
  const { db, cfg } = relay.rt;
  v3Tx(db, () => {
    db.prepare(`INSERT INTO v3_inbox(id, workspace, sender, action, summary, sha256, byte_length, reply_to, received_at, surfaced_at, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(id) DO NOTHING`)
      .run(item.id, item.workspace_id, item.person.id, item.action, item.summary, item.digest, item.bytes, item.reply_to, cfg.now(), state);
    db.prepare(`INSERT INTO v3_relay_in(id, rule_id, sender_label, workspace_label, draft_branch, expires_at) VALUES (?, NULL, ?, ?, 0, ?)
      ON CONFLICT(id) DO NOTHING`).run(item.id, item.person.label, workspaceLabel, item.expires_at);
    return true;
  }, false);
  return inRow(relay, item.id)!;
}

function workspaceLabel(relay: Relay, id: string): string {
  const known = relay.rt.db.prepare("SELECT workspace_label FROM v3_relay_rules WHERE workspace = ? LIMIT 1").get(id) as { workspace_label: string } | undefined;
  if (known) return known.workspace_label;
  const named = relay.options.workspaces().find(w => w.id === id);
  return named ? `${named.name} [${named.id}]` : id;
}

/**
 * The window for a request waiting on this person: Always, Allow once, or Deny. `Always` becomes a standing rule on
 * the server, which accepts this request and later ones. `Allow once` accepts this request only.
 */
async function askToReceive(relay: Relay, row: InRow): Promise<"accepted" | "denied" | "left"> {
  const { rt, client } = relay;
  const { db, cfg } = rt;
  if (rt.paused() || !currentEnrollment(db)) return "left";
  db.prepare("UPDATE v3_relay_in SET asked_at = ? WHERE id = ?").run(cfg.now(), row.id);
  // The names in the window come from the server's own records, fetched now, never from the request.
  const dir = await client.directory(row.workspace);
  if (!dir.ok) return "left";
  const person = dir.value.people.find(p => p.id === row.sender);
  if (!person) return "left";
  if (!dir.value.approval_key.registered) {
    rt.notifyOnce("relay-approval-key", "Align", `A request from ${person.name} is waiting. Run \`align v3 on\` to register this Mac's approval key, then answer it.`);
    return "left";
  }
  const made = await askPersonRule(relay, {
    workspace: dir.value.workspace, person, direction: "receive", draftBranch: false, choices: ["always", "once"],
    item: relayItem({ purpose: "accept", id: row.id, action: row.action, digest: row.sha256, bytes: row.byte_length }),
  });
  if (made === "decision_cancelled") {
    const denied = await client.decide(row.workspace, row.id, "deny");
    if (denied.ok || denied.code === "relay_conflict") setIn(relay, row.id, "denied");
    return "denied";
  }
  if (typeof made === "string") return "left";
  if (made.scope === "always") {
    const registered = await registerRule(relay, made.id);
    if (!registered.ok) return "left";
    if (registered.accepted.includes(row.id)) {
      db.prepare("UPDATE v3_relay_in SET rule_id = ? WHERE id = ?").run(made.id, row.id);
      setIn(relay, row.id, "accepted");
    }
    return "accepted";
  }
  const signed = signedOf(relay, made.id);
  if (!signed || !consumeOnceRule(db, made.id, cfg.now())) return "left";
  if (!dir.value.account.opted_in && !(await client.setAccount(row.workspace, { opted_in: true })).ok) return "left";
  const answer = await client.decide(row.workspace, row.id, "accept", signed);
  if (!answer.ok) return "left";
  db.prepare("UPDATE v3_relay_in SET rule_id = ? WHERE id = ?").run(made.id, row.id);
  setIn(relay, row.id, "accepted");
  return "accepted";
}

/** True when a window about this sender was shown recently and went unanswered or was denied. */
function askedLately(relay: Relay, row: InRow): boolean {
  const last = relay.rt.db.prepare(`SELECT MAX(r.asked_at) AS at FROM v3_relay_in r JOIN v3_inbox i ON i.id = r.id
    WHERE i.workspace = ? AND i.sender = ? AND r.id <> ?`).get(row.workspace, row.sender, row.id) as { at: number | null };
  return last.at !== null && relay.rt.cfg.now() - last.at < ASK_AGAIN_MS;
}

/** Take the bytes of a deliverable request, check them, store them, record the transfer and tell whoever listens. */
async function claim(relay: Relay, row: InRow): Promise<boolean> {
  const { rt, client } = relay;
  const { cfg, db } = rt;
  const lock = `in:${row.id}`;
  if (relay.live.busy.has(lock) || rt.paused()) return false;
  relay.live.busy.add(lock);
  try {
    const standing = standingRule(relay, row.workspace, row.sender, "receive");
    const covering = standing && standing.binding.actions.includes(row.action) ? standing : null;
    const ruleId = covering?.rule.id ?? (row.rule_id && ruleStillValid(db, row.rule_id) ? row.rule_id : BROWSER_RULE);
    const answer = await client.claim(row.workspace, row.id);
    if (!answer.ok) {
      if (answer.status >= 400 && answer.status < 500 && answer.code !== "relay_held" && !isAuthStopped(answer.code)) {
        setIn(relay, row.id, "failed", { note: sentence(answer.message) });
      }
      return false;
    }
    const bytes = Buffer.from(answer.value.payload, "utf8");
    // The bytes must be the ones both people agreed to: the digest and length recorded before they arrived.
    if (bytes.byteLength !== row.byte_length || sha256Hex(bytes) !== row.sha256 || answer.value.digest !== row.sha256) {
      setIn(relay, row.id, "failed");
      return false;
    }
    if (!storeExactBlob(cfg.home, row.sha256, bytes)) { setIn(relay, row.id, "failed", { note: "It arrived but could not be stored on this Mac." }); return false; }
    try {
      grantAndRecord(relay, {
        ruleId, conversation: conversationOf(row.id), step: 0, kind: "relay", audience: `inbox:${row.workspace}:${row.sender}`,
        direction: "from_relay", destination: `${row.sender_label} in ${row.workspace_label}`, redactions: 0, outcome: "sent",
      }, bytes);
    } catch {
      setIn(relay, row.id, "failed", { note: "It arrived but Align could not write its record, so it was not kept." });
      return false;
    }
    // Auto-drafting runs code on this Mac, so both the server's current rule (which may have been narrowed to
    // draft_branch: false in the browser) AND this Mac's signed receive rule must allow it. A browser-only receive
    // rule delivers to the inbox without auto-drafting until approved locally via setDraftBranch.
    const draft = row.action === "change" && answer.value.draft_branch === true && covering?.binding.draftBranch === true;
    if (row.action === "change" && answer.value.draft_branch === false && covering?.binding.draftBranch === true) {
      const listed = await client.rules(row.workspace);
      if (listed.ok) reconcileRules(relay, row.workspace, listed.value);
    }
    db.prepare("UPDATE v3_relay_in SET rule_id = ?, draft_branch = ? WHERE id = ?").run(ruleId, +draft, row.id);
    db.prepare("UPDATE v3_inbox SET state = 'received', received_at = ? WHERE id = ?").run(cfg.now(), row.id);
    const entry = inEntry(inRow(relay, row.id)!);
    try { relay.options.onArrived?.(entry); } catch { /* A listener cannot undo a delivery. */ }
    if (draft) {
      db.prepare("UPDATE v3_relay_in SET drafted_at = ? WHERE id = ?").run(cfg.now(), row.id);
      try { relay.options.onDraftRequest?.(entry); } catch { /* The request is still in the inbox. */ }
    }
    return true;
  } finally {
    relay.live.busy.delete(lock);
  }
}

/** Requests addressed to this person, newest first. No bodies. */
export function inbox(relay: Relay, limit = 50): InboxEntry[] {
  const rows = relay.rt.db.prepare(`${IN_SQL} ORDER BY i.received_at DESC, i.id LIMIT ?`).all(Math.max(1, Math.min(200, limit))) as unknown as InRow[];
  return rows.map(inEntry);
}

/** Give one received body to a harness session: its own grant for those bytes and that session, and a record. */
function handOver(relay: Relay, who: SessionRef, row: InRow, inlineLimit: number): RequestBody {
  const { rt } = relay;
  const { cfg, db } = rt;
  const stored = readExactBlob(cfg.home, row.sha256);
  if (!stored) throw refusal("relay_refused", "That request is no longer stored on this Mac.", "Ask the sender to send it again.");
  if (stored.byteLength > inlineLimit) return { entry: inEntry(row), text: null, untrusted: null, secrets_removed: 0 };
  const safe = redactForEgress(stored.toString("utf8"));
  const bytes = Buffer.from(safe.text, "utf8");
  const shown = db.prepare("SELECT COUNT(*) AS n FROM v3_transfers WHERE conversation_id = ? AND direction = 'to_harness'").get(conversationOf(row.id)) as { n: number };
  grantAndRecord(relay, {
    ruleId: row.rule_id ?? BROWSER_RULE, conversation: conversationOf(row.id), step: shown.n + 1, kind: "return",
    audience: `harness:${who.harness}:${who.session}`, direction: "to_harness", destination: `harness:${who.harness}`, redactions: safe.count, outcome: "sent",
  }, bytes);
  db.prepare("UPDATE v3_inbox SET surfaced_at = COALESCE(surfaced_at, ?) WHERE id = ?").run(cfg.now(), row.id);
  return { entry: inEntry(inRow(relay, row.id)!), text: safe.text, untrusted: untrusted(`request from ${row.sender_label}`, safe.text), secrets_removed: safe.count };
}

/**
 * The stored text of one received request, redacted again here, without giving it to a harness session. For work
 * Align starts on its own under a rule that allows it, such as a draft branch. Null when it is not stored.
 */
export function receivedText(relay: Relay, requestId: string): string | null {
  const row = inRow(relay, requestId);
  if (!row || row.state !== "received") return null;
  const stored = readExactBlob(relay.rt.cfg.home, row.sha256);
  return stored ? redactForEgress(stored.toString("utf8")).text : null;
}

/** Record what Align did with a request on its own, shown with the request from then on. */
export function noteOnRequest(relay: Relay, requestId: string, note: string): void {
  try {
    relay.rt.db.prepare(`UPDATE v3_relay_in SET note = ? WHERE id = ?
      AND EXISTS (SELECT 1 FROM v3_inbox i WHERE i.id = v3_relay_in.id AND i.state = 'received')`).run(note.slice(0, 400), requestId);
  } catch { /* the request is still in the inbox */ }
}

/**
 * One received request with its body, for the inbox tool. Throws V3Refusal when it cannot be given. `sharedWith` is
 * every workspace that what the asking session reads may be shared with. A session that may be shared with another
 * workspace than the request's is not given the words, because they would go on to that workspace.
 */
export function readRequest(relay: Relay, who: SessionRef, requestId: string, options: { sharedWith?: readonly string[] } = {}): RequestBody {
  const row = inRow(relay, requestId);
  if (!row) throw refusal("relay_refused", "There is no request with that id.", "List the inbox, then ask again.");
  if (row.state !== "received") throw refusal("relay_refused", sentence(inEntry(row).note), "List the inbox to see where it stands.");
  if ((options.sharedWith ?? []).some(workspace => workspace !== row.workspace)) {
    throw refusal("relay_refused", `That request belongs to ${row.workspace_label}, and this session may be shared with another workspace.`,
      `Read it from a session in a folder shared with ${row.workspace_label} only.`);
  }
  return handOver(relay, who, row, MAX_RELAY_BYTES);
}

/** An unread request without any of its sender's words. */
export interface WaitingNotice {
  readonly request_id: string; readonly from: string; readonly workspace: string; readonly workspace_id: string;
  readonly action: RelayAction; readonly bytes: number;
}
/**
 * Requests that arrived and no harness session has read, without their words: who sent each one and in which
 * workspace. For a session that is not in a folder shared with a request's workspace. Reads only, and never throws.
 */
export function waitingNotices(relay: Relay, options: { except?: string | null } = {}): WaitingNotice[] {
  try {
    if (relay.rt.paused()) return [];
    const rows = relay.rt.db.prepare(`${IN_SQL} WHERE i.state = 'received' AND i.surfaced_at IS NULL ORDER BY i.received_at, i.id LIMIT 20`).all() as unknown as InRow[];
    return rows.filter(row => !options.except || row.workspace !== options.except).map(row => ({
      request_id: row.id, from: row.sender_label, workspace: row.workspace_label, workspace_id: row.workspace, action: row.action, bytes: row.byte_length,
    }));
  } catch { return []; }
}

/** How many requests from the sender of `entry` reached the draft step since `since`, this one included. */
export function draftsSince(relay: Relay, entry: InboxEntry, since: number): number {
  const row = relay.rt.db.prepare(`SELECT COUNT(*) AS n FROM v3_relay_in r JOIN v3_inbox i ON i.id = r.id
    WHERE r.drafted_at > ? AND i.sender = ? AND i.workspace = ?`).get(since, entry.from_id, entry.workspace_id) as { n: number };
  return row.n;
}

/**
 * Requests that arrived and no harness session has seen yet, for the next tool result of this session. Each is given
 * once. A body over the inline limit comes without text: the inbox tool reads it. Never throws: a request that cannot
 * be given now stays unread.
 */
export function pendingForSession(relay: Relay, who: SessionRef, options: { workspaces?: readonly string[]; inlineBytes?: number } = {}): RequestBody[] {
  const { rt } = relay;
  if (rt.paused()) return [];
  const rows = rt.db.prepare(`${IN_SQL} WHERE i.state = 'received' AND i.surfaced_at IS NULL ORDER BY i.received_at, i.id LIMIT 20`).all() as unknown as InRow[];
  const out: RequestBody[] = [];
  for (const row of rows) {
    if (options.workspaces && !options.workspaces.includes(row.workspace)) continue;
    try {
      const body = handOver(relay, who, row, options.inlineBytes ?? INLINE_BODY_BYTES);
      if (body.text === null) rt.db.prepare("UPDATE v3_inbox SET surfaced_at = ? WHERE id = ?").run(rt.cfg.now(), row.id);
      out.push(body);
    } catch { /* It stays unread and is offered again. */ }
  }
  return out;
}

/**
 * Show the window for one request that is waiting on this person, now. For a request held by a pause this is the
 * fresh decision that releases it. Returns where the request stands afterwards.
 */
export async function approve(relay: Relay, requestId: string): Promise<InboxEntry | OutboxEntry> {
  const { rt, client } = relay;
  if (rt.paused()) throw refusal("paused");
  if (!currentEnrollment(rt.db)) throw refusal("not_enrolled");
  const mine = outRow(relay, requestId);
  const theirs = mine ? undefined : inRow(relay, requestId);
  if (!mine && !theirs) throw refusal("relay_refused", "There is no request with that id.", "List the inbox, then ask again.");
  const held = mine ? mine.held : theirs!.held;
  if (theirs && !held) {
    if (theirs.state !== "waiting") throw refusal("relay_refused", sentence(inEntry(theirs).note), "List the inbox to see where it stands.");
    await askToReceive(relay, theirs);
    return inEntry(inRow(relay, requestId)!);
  }
  if (!held) throw refusal("relay_refused", "That request is not waiting for you.", "List the inbox to see where it stands.");
  // Only the person whose pause held a request can release that hold. No window is shown for someone else's.
  if (held === HELD_BY_THEM) {
    throw refusal("relay_refused", "That request is held by the other person's pause.", "It moves on when they release it. Nothing needs doing here.");
  }
  // Releasing a held request takes a fresh decision for that request, signed in the window.
  const workspace = mine ? mine.workspace : theirs!.workspace;
  const peer = mine ? mine.recipient : theirs!.sender;
  const remote = mine ? mine.remote_id : theirs!.id;
  const dir = await directory(relay, workspace);
  const person = dir.people.find(p => p.id === peer);
  if (!person || !remote) throw refusal("person_unknown", "That person is no longer in this workspace.", "Nothing needs doing.");
  const about = mine ?? theirs!;
  const made = await askPersonRule(relay, {
    workspace: dir.workspace, person, direction: mine ? "send" : "receive", draftBranch: false, choices: ["once"],
    item: relayItem({ purpose: "release", id: remote, action: about.action, digest: about.sha256, bytes: about.byte_length }),
  });
  if (typeof made === "string") throw refusal(made);
  const signed = signedOf(relay, made.id);
  if (!signed || !consumeOnceRule(rt.db, made.id, rt.cfg.now())) throw refusal("decision_consumed");
  const answer = await client.decide(workspace, remote, "release", signed);
  if (!answer.ok) throw fromServer(relay, answer, workspace);
  if (mine) {
    noteSent(relay, answer.value);
    if (answer.value.state === "accepted" && answer.value.grant_id) await upload(relay, mine.id);
    return outEntry(outRow(relay, requestId)!);
  }
  if (answer.value.state === "accepted" && !inRow(relay, requestId)!.rule_id) rt.db.prepare("UPDATE v3_relay_in SET rule_id = ? WHERE id = ?").run(made.id, requestId);
  await noteReceived(relay, answer.value, { ask: false });
  return inEntry(inRow(relay, requestId)!);
}

/** Decline one request that is waiting on this person. */
export async function decline(relay: Relay, requestId: string): Promise<InboxEntry> {
  const row = inRow(relay, requestId);
  if (!row) throw refusal("relay_refused", "There is no request with that id.", "List the inbox, then ask again.");
  if (row.state === "waiting" || row.state === "accepted" || row.state === "ready") {
    const answer = await relay.client.decide(row.workspace, row.id, "deny");
    if (!answer.ok && answer.code !== "relay_conflict") throw fromServer(relay, answer, row.workspace);
    setIn(relay, row.id, "denied");
  }
  return inEntry(inRow(relay, requestId)!);
}

// ---- The poller ------------------------------------------------------------------------------------------------

const IN_STATES: Record<RelayItem["state"], InState> = {
  pending_consent: "waiting", accepted: "accepted", deliverable: "ready", claimed: "elsewhere", denied: "denied", withdrawn: "withdrawn", expired: "expired",
};

/** Record what the server says about a request addressed to this person, and act on it. */
async function noteReceived(relay: Relay, item: RelayItem, options: { ask: boolean; background?: boolean }): Promise<{ claimed: boolean; asked: boolean }> {
  const { rt } = relay;
  const done = { claimed: false, asked: false };
  if (item.role !== "recipient") return done;
  let row = inRow(relay, item.id);
  if (!row) {
    if (item.state !== "pending_consent" && item.state !== "accepted" && item.state !== "deliverable") return done;
    row = keepInbound(relay, item, IN_STATES[item.state], workspaceLabel(relay, item.workspace_id));
  }
  // A request never changes who sent it, what kind it is, or which bytes it stands for.
  if (item.workspace_id !== row.workspace || item.person.id !== row.sender || item.digest !== row.sha256 || item.bytes !== row.byte_length ||
      item.action !== row.action) return done;
  if (row.state === "received" || row.state === "failed") return done;
  if (item.state === "claimed") { setIn(relay, row.id, "elsewhere", { held: NOT_HELD }); return done; }
  setIn(relay, row.id, IN_STATES[item.state], { held: holdOf(item) });
  if (rt.paused() || item.held) return done;
  if (item.state === "deliverable") {
    done.claimed = await claim(relay, inRow(relay, row.id)!);
  } else if (item.state === "pending_consent" && options.ask && row.asked_at === null && !askedLately(relay, row)) {
    // The first request from this person in this workspace: one window. The poller does not wait for the answer,
    // so a window left open never delays a delivery from someone else.
    const waiting = row;
    const ask = async (): Promise<void> => {
      done.asked = true;
      const asking = askToReceive(relay, waiting).then(() => undefined, () => undefined);
      if (!options.background) await asking;
    };
    const standing = standingRule(relay, row.workspace, row.sender, "receive");
    if (standing && !linkOf(relay, standing.rule.id)?.remote_id) await registerRule(relay, standing.rule.id);
    else if (standing) {
      // This computer has a rule the server did not apply: it was revoked there. Check, then ask.
      const listed = await relay.client.rules(row.workspace);
      if (listed.ok) reconcileRules(relay, row.workspace, listed.value);
      if (!standingRule(relay, row.workspace, row.sender, "receive")) await ask();
    } else await ask();
  }
  return done;
}

const cursorKey = (relay: Relay): string => `relay_cursor:${relay.options.server}`;
const holdKey = (relay: Relay, workspace: string): string => `relay_hold:${relay.options.server}:${workspace}`;

/**
 * Keep the server's pause in step with this computer's. Pausing here holds this person's requests on the server at
 * their original deadlines. Resuming lets new work through. What a pause held stays held until it is released.
 */
export async function syncPause(relay: Relay): Promise<void> {
  const { rt, client } = relay;
  const paused = rt.paused();
  for (const { id } of relay.options.workspaces()) {
    const marked = relayMeta(rt.db, holdKey(relay, id)) !== null;
    if (paused === marked) continue;
    const answer = await client.setAccount(id, { held: paused });
    // A workspace the server refuses for this computer has nothing to hold, so it is not asked about again.
    if (answer.ok || (answer.status >= 400 && answer.status < 500 && !isAuthStopped(answer.code))) {
      setRelayMeta(rt.db, holdKey(relay, id), paused ? "1" : null);
    }
  }
}

/**
 * One pass: ask the server what changed, upload what was accepted, claim what is deliverable, and show the window for
 * a first request from a new person. `waitSeconds` lets the server hold the answer until something changes. With
 * `windows: "background"` the pass does not wait for an approval window to be answered. While Align is paused the
 * pass only keeps the pause in step.
 */
export function pollOnce(relay: Relay, waitSeconds = 0, windows: "wait" | "background" = "wait"): Promise<PollReport> {
  if (relay.live.polling) return relay.live.polling;
  const pass = onePass(relay, waitSeconds, windows === "background").finally(() => { relay.live.polling = null; });
  relay.live.polling = pass;
  return pass;
}

async function onePass(relay: Relay, waitSeconds: number, background: boolean): Promise<PollReport> {
  const { rt, client } = relay;
  const { db } = rt;
  const report = { reachable: true, paused: rt.paused(), changed: 0, uploaded: 0, claimed: 0, asked: 0 };
  await syncPause(relay);
  if (report.paused || !currentEnrollment(db)) return report;
  await switchOn(relay);
  await settleRules(relay);

  // Uploads that were accepted earlier and have not gone through. They are made after the server has said what
  // changed, further down: an upload that arrived with its answer lost is known as delivered by then, and is not made
  // a second time.
  const owed = (): { id: string }[] => db.prepare(`SELECT o.id FROM v3_outbox o JOIN v3_relay_out r ON r.id = o.id
    WHERE o.state = 'accepted' AND r.grant_id IS NOT NULL AND r.held = 0 AND r.attempts < ?`).all(MAX_UPLOAD_ATTEMPTS) as { id: string }[];
  // With an upload owed, the first question does not wait for something to change.
  const hold = owed().length === 0 ? waitSeconds : 0;
  const tried = new Set<string>();
  // Deliveries that were seen earlier and not taken, for example because Align was paused.
  const ready = db.prepare(`${IN_SQL} WHERE i.state = 'ready' AND r.held = 0`).all() as unknown as InRow[];
  for (const row of ready) if (await claim(relay, row)) report.claimed++;

  for (let batch = 0; batch < 20; batch++) {
    const cursor = Number(relayMeta(db, cursorKey(relay)) ?? "0");
    const answer = await client.poll(Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0, batch === 0 ? hold : 0);
    if (!answer.ok) {
      if (answer.code === "paused") return { ...report, paused: true };
      return { ...report, reachable: answer.status !== 0 && answer.status < 500, code: answer.code };
    }
    for (const item of answer.value.requests) {
      report.changed++;
      if (rt.paused()) return { ...report, paused: true };
      if (item.role === "sender") {
        const row = noteSent(relay, item);
        if (row && row.state === "accepted" && row.grant_id && !row.held) {
          tried.add(row.id);
          if (await upload(relay, row.id) === "sent") report.uploaded++;
        }
      } else {
        const did = await noteReceived(relay, item, { ask: true, background });
        if (did.claimed) report.claimed++;
        if (did.asked) report.asked++;
      }
    }
    setRelayMeta(db, cursorKey(relay), String(answer.value.cursor));
    if (answer.value.requests.length < 50) {
      // Up to date with the server. One try a pass for each upload still owed.
      for (const { id } of owed()) if (!tried.has(id) && await upload(relay, id) === "sent") report.uploaded++;
      break;
    }
  }
  return report;
}

export interface Poller { stop(): void; readonly done: Promise<void> }

/**
 * Keep polling until stopped. Each pass holds a long poll, so a request is taken within a second or two of becoming
 * deliverable. An unreachable server is retried with a growing wait, up to a minute. `stop` takes effect when the
 * pass in flight returns: `done` resolves then.
 */
export function startPoller(relay: Relay, options: { waitSeconds?: number; idleMs?: number } = {}): Poller {
  let stopped = false;
  let wake: (() => void) | null = null;
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    timer.unref?.();
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });
  const done = (async () => {
    let backoff = 1_000;
    while (!stopped) {
      const started = Date.now();
      let report: PollReport;
      try { report = await pollOnce(relay, options.waitSeconds ?? 25, "background"); } catch { report = { reachable: false, paused: false, changed: 0, uploaded: 0, claimed: 0, asked: 0 }; }
      if (stopped) break;
      if (!report.reachable || report.code) {
        // Off on this server, or not there yet: look again in a while. Unreachable: sooner, then less often.
        await sleep(report.code === "not_found" || report.code === "relay_schema_unavailable" ? 5 * 60_000 : backoff);
        backoff = Math.min(backoff * 2, 60_000);
        continue;
      }
      backoff = 1_000;
      if (report.paused) await sleep(2_000);
      else if (report.changed === 0 && Date.now() - started < 500) await sleep(options.idleMs ?? 1_000);
    }
  })();
  return { stop: () => { stopped = true; wake?.(); }, done };
}

// ---- Status ----------------------------------------------------------------------------------------------------

export interface RelayStatus {
  readonly unread: number; readonly waiting_for_you: number; readonly in_flight: number; readonly held: number; readonly rules: number;
}

/** Counts for `align v3 status`. Local only. */
export function relayStatus(relay: Relay): RelayStatus {
  const { db } = relay.rt;
  const n = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  return {
    unread: n("SELECT COUNT(*) AS n FROM v3_inbox WHERE state = 'received' AND surfaced_at IS NULL"),
    waiting_for_you: n("SELECT COUNT(*) AS n FROM v3_inbox WHERE state = 'waiting'"),
    in_flight: n("SELECT COUNT(*) AS n FROM v3_outbox WHERE state IN ('pending_consent','accepted','deliverable')"),
    held: n("SELECT (SELECT COUNT(*) FROM v3_relay_out WHERE held <> 0) + (SELECT COUNT(*) FROM v3_relay_in WHERE held <> 0) AS n"),
    rules: personRules(relay).length,
  };
}

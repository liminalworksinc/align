// Shared relay types, local row accessors, refusal translation, and single-use grant recording.
import { randomBytes } from "node:crypto";
import { shellQuote } from "../../../adapters/shared/hook-wire.ts";
import { untrusted } from "../../untrusted.ts";
import { consumeGrant, issueGrant, sha256Hex } from "../grants.ts";
import { recordTransfer } from "../receipts.ts";
import { redactForEgress } from "../redact.ts";
import { RelayClient } from "../relay-client.ts";
import type { RelayRefused, RelayWire } from "../relay-client.ts";
import { ruleStillValid } from "../rules.ts";
import type { V3Runtime } from "../runtime.ts";
import { ensureRelayTables, policyRev, relayMeta, setRelayMeta } from "../store.ts";
import { V3Refusal } from "../types.ts";
import type { GrantClaim, RefusalCode, RelayAction, RelayDirection } from "../types.ts";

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
export type InState = "waiting" | "accepted" | "ready" | "received" | "denied" | "withdrawn" | "expired" | "failed" | "elsewhere" | "lost";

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
  /** What the server and the other person see before the request is accepted, and a sentence that says so. */
  readonly summary: string;
  readonly summary_note: string;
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
   * Make the draft branch for one change request, from a person whose rule allows it. True once the result is noted on
   * the request, false when the service stopped first, so the request keeps its place in line. One runs at a time.
   * Without this the process makes no drafts: a request stays in line for the one that does.
   */
  readonly makeDraft?: (entry: InboxEntry) => Promise<boolean>;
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
  /**
   * In-memory only: what this relay is uploading or claiming right now (a lease in the database covers other
   * processes, see takeLease), the one approval window at a time, and the one draft at a time. Closed, it starts no
   * other draft.
   */
  readonly live: { readonly busy: Set<string>; window: Promise<void>; polling: Promise<PollReport> | null; draft: Promise<void> | null; closed: boolean };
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

export interface PersonRuleView {
  readonly workspace: string; readonly workspace_id: string; readonly person: string; readonly person_id: string;
  readonly direction: RelayDirection; readonly actions: readonly RelayAction[]; readonly draft_branch: boolean;
  readonly registered: boolean; readonly created_at: number;
  /**
   * Where the permission is: approved on this computer, or on the Align server only. There it was given in the browser,
   * on another computer (or on this one before it was set up again), or it ended here and the server has yet to hear.
   */
  readonly given: "here" | "browser" | "elsewhere" | "ended_here";
}

export type ApprovalKeyState = { readonly registered: true } |
  { readonly registered: false; readonly url: string; readonly code: string; readonly expires_at: number };

/** An unread request without any of its sender's words. */
export interface WaitingNotice {
  readonly request_id: string; readonly from: string; readonly workspace: string; readonly workspace_id: string;
  readonly action: RelayAction; readonly bytes: number;
}

export interface Poller { stop(): void; readonly done: Promise<void> }

export interface RelayStatus {
  readonly unread: number; readonly waiting_for_you: number; readonly in_flight: number; readonly held: number; readonly rules: number;
}

export interface Named { readonly id: string; readonly label: string }

/** How long a request waits for the other person before it expires. The server allows 72 hours. */
export const REQUEST_LIFETIME_MS = 71 * 3_600_000;
/** After a window about one sender was denied or timed out, no new window about them for this long. */
export const ASK_AGAIN_MS = 10 * 60_000;
/** Bodies up to this size ride along in the next tool result. Larger ones are read with the inbox tool. */
export const INLINE_BODY_BYTES = 16 * 1024;
export const MAX_UPLOAD_ATTEMPTS = 5;
/** Marks a request the person accepted in a signed-in browser instead of the approval window. */
export const BROWSER_RULE = "browser";

/** Open the relay for a runtime. Creates its local tables when missing. Makes no server call. */
export function openRelay(rt: V3Runtime, wire: RelayWire, options: RelayOptions): Relay {
  ensureRelayTables(rt.db);
  return { rt, client: new RelayClient(wire), options, live: { busy: new Set(), window: Promise.resolve(), polling: null, draft: null, closed: false } };
}

// ---- Refusals --------------------------------------------------------------------------------------------------

const REFUSALS: Partial<Record<RefusalCode, readonly [string, string]>> = {
  paused: ["Align is paused.", "Run `align resume`, then ask again."],
  v3_off: ["Align is off, so nothing was sent.", "Run `align on`, then ask again."],
  no_terminal: ["This approval needs a person at a terminal, and there is none here, so nothing was sent.", "Run the command yourself in a terminal, outside a coding app."],
  not_enrolled: ["No approval key is set up on this computer yet.", "Run `align on`."],
  decision_cancelled: ["You did not approve it, so nothing was sent.", "Ask again when you want to send it."],
  decision_expired: ["The approval window timed out, so nothing was sent.", "Ask again and approve within two minutes."],
  decision_invalid: ["The approval could not be verified, so nothing was sent.", "Run `align on`, then ask again."],
  decision_consumed: ["That approval was already used.", "Ask again."],
  grant_invalid: ["The request could not be authorized.", "Run `align permissions`, then ask again."],
  authority_ended: ["Permission ended before the request could move, so it was stopped.", "Ask again."],
  record_failed: ["Align could not write its record of the transfer, so nothing was passed on.", "Check free disk space, then ask again."],
  relay_unavailable: ["The Align server could not be reached, so nothing was sent.", "Check the network and `align status`, then ask again."],
};

export function refusal(code: RefusalCode, what?: string, next?: string): V3Refusal {
  const [w, n] = REFUSALS[code] ?? ["The request was refused.", "Run `align inbox` or `align permissions`."];
  return new V3Refusal(code, what ?? w, next ?? n);
}

/** One word of a command that Align tells a person to run: as it is when it is plain, and quoted for a shell when not. */
export const shellWord = (word: string): string => /^[\w@.+/-]+$/.test(word) ? word : shellQuote(word);
/**
 * What a person's label calls them in a command: their email address when it has one. They chose the name themselves,
 * so nothing in it reaches a shell as code, or ends the backticks that the command is shown in.
 */
export const personArg = (label: string): string => shellWord((/\(([^()\s]+)\)$/.exec(label)?.[1] ?? label).replace(/[`\p{Cc}]/gu, ""));

export const sentence = (text: string): string => /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

export const isAuthStopped = (code: string): boolean => code === "signed_out" || code === "device_changed";

/** The inbox page on the Align server, where a person turns requests off and removes permissions in a browser. */
export function inboxPage(relay: Relay, workspaceId?: string): string {
  const base = `${relay.options.server.replace(/\/+$/, "")}/app/relay`;
  return workspaceId ? `${base}?workspace_id=${encodeURIComponent(workspaceId)}` : base;
}

/** A server refusal as the person should read it. The server's own messages are full sentences. */
export function fromServer(relay: Relay, r: RelayRefused, workspaceId?: string): V3Refusal {
  if (r.code === "paused") return refusal("paused");
  const page = inboxPage(relay, workspaceId);
  if (r.status === 0 || r.status >= 500 || r.code === "bad_answer") {
    if (r.code === "relay_schema_unavailable") {
      return refusal("relay_unavailable", "Requests between people are not available on this Align server yet.", "Ask whoever runs the server to turn them on.");
    }
    return refusal("relay_unavailable");
  }
  switch (r.code) {
    case "signed_out":
      return refusal("relay_refused", "This computer is signed out of Align.", "Run `align login`, then ask again.");
    case "device_changed":
      return refusal("relay_refused", "This computer's Align pairing changed.", "Run `align status`, then ask again.");
    case "not_found":
      return r.status === 404
        ? refusal("person_unknown", "That person, workspace or request was not found, or requests between people are off on this server.", "Check the name and the workspace, then ask again.")
        : refusal("relay_refused", sentence(r.message), "Ask again.");
    case "relay_off": return refusal("relay_refused", "Requests are turned off for you in this workspace.", `Turn them on at ${page}, then ask again.`);
    case "relay_unavailable": return refusal("relay_refused", sentence(r.message), "Ask them to turn requests on, then ask again.");
    case "relay_held": return refusal("relay_refused", sentence(r.message), `Resume requests with \`align resume\` or at ${page}, then ask again.`);
    case "approval_key_required":
      return refusal("relay_refused", "This computer's approval key is not registered with your Align account yet.", "Run `align on` and confirm the key in the browser, then ask again.");
    case "slow_down": return refusal("relay_refused", sentence(r.message), "Wait, then ask again.");
    default: return refusal("relay_refused", sentence(r.message), "Ask again.");
  }
}

// ---- Rows ------------------------------------------------------------------------------------------------------

export interface OutRow {
  id: string; workspace: string; recipient: string; action: RelayAction; summary: string; sha256: string; byte_length: number;
  reply_to: string | null; remote_id: string | null; state: OutState; created_at: number; updated_at: number;
  rule_id: string | null; harness: string; session: string; recipient_label: string; workspace_label: string; redactions: number;
  expires_at: number; grant_id: string | null; attempts: number; transfer_id: number | null; held: number; note: string | null;
}

export interface InRow {
  id: string; workspace: string; sender: string; action: RelayAction; summary: string; sha256: string; byte_length: number;
  reply_to: string | null; received_at: number; surfaced_at: number | null; state: InState;
  rule_id: string | null; sender_label: string; workspace_label: string; draft_branch: number; expires_at: number;
  asked_at: number | null; drafted_at: number | null; held: number; note: string | null;
}

export interface RuleLink {
  rule_id: string; workspace: string; person: string; direction: RelayDirection; person_label: string; workspace_label: string;
  remote_id: string | null; registered_at: number | null; revoke_pending: number;
}

export const OUT_SQL = "SELECT o.*, r.rule_id, r.harness, r.session, r.recipient_label, r.workspace_label, r.redactions, r.expires_at, r.grant_id, " +
  "r.attempts, r.transfer_id, r.held, r.note FROM v3_outbox o JOIN v3_relay_out r ON r.id = o.id";
export const IN_SQL = "SELECT i.*, r.rule_id, r.sender_label, r.workspace_label, r.draft_branch, r.expires_at, r.asked_at, r.drafted_at, r.held, " +
  "r.note FROM v3_inbox i JOIN v3_relay_in r ON r.id = i.id";

export const outRow = (relay: Relay, id: string): OutRow | undefined =>
  relay.rt.db.prepare(`${OUT_SQL} WHERE o.id = ?`).get(id) as unknown as OutRow | undefined;
export const inRow = (relay: Relay, id: string): InRow | undefined =>
  relay.rt.db.prepare(`${IN_SQL} WHERE i.id = ?`).get(id) as unknown as InRow | undefined;

/**
 * How a request is held, as the `held` column keeps it. Each person's pause is its own hold on the server, and a
 * request moves on only when every hold on it is released, each by the person whose pause made it.
 */
export const NOT_HELD = 0, HELD_BY_ME = 1, HELD_BY_THEM = 2;
export type Hold = typeof NOT_HELD | typeof HELD_BY_ME | typeof HELD_BY_THEM;
/** This person's own hold comes first: it is the one their decision can lift. */
export const holdOf = (item: { held: boolean; held_by_you: boolean }): Hold => !item.held ? NOT_HELD : item.held_by_you ? HELD_BY_ME : HELD_BY_THEM;

/**
 * How far along a request is. A poll answer is read first and acted on later, so an answer can be older than what
 * this computer already knows. One that would move a request back is ignored. Ended requests share the last place.
 */
export const OUT_RANK: Record<OutState, number> = {
  draft: 0, pending_consent: 1, accepted: 2, deliverable: 3, cancelled: 4, failed: 4, claimed: 4, denied: 4, withdrawn: 4, expired: 4,
};
export const IN_RANK: Record<InState, number> = {
  waiting: 1, accepted: 2, ready: 3, received: 4, denied: 4, withdrawn: 4, expired: 4, failed: 4, elsewhere: 4, lost: 4,
};
/** A link from `align ask` that nobody has answered. The server knows it by its own id, which is kept as the session. */
export const isLink = (row: OutRow): boolean => row.recipient.startsWith("invite:") && row.remote_id === null && row.state === "pending_consent";
export const OPEN_IN: readonly InState[] = ["waiting", "accepted", "ready"];
export const OPEN_OUT: readonly OutState[] = ["pending_consent", "accepted", "deliverable"];

export function setOut(relay: Relay, id: string, state: OutState, more: { note?: string | null; remote?: string; grant?: string | null; held?: Hold } = {}): void {
  const { db, cfg } = relay.rt;
  // A pause holds only what is still open. The server keeps its hold flags on ended requests, so they are dropped here.
  const held = OUT_RANK[state] === 4 ? NOT_HELD : more.held;
  db.prepare("UPDATE v3_outbox SET state = ?, remote_id = COALESCE(?, remote_id), updated_at = ? WHERE id = ?").run(state, more.remote ?? null, cfg.now(), id);
  if (more.note !== undefined) db.prepare("UPDATE v3_relay_out SET note = ? WHERE id = ?").run(more.note, id);
  if (more.grant !== undefined) db.prepare("UPDATE v3_relay_out SET grant_id = ? WHERE id = ?").run(more.grant, id);
  if (held !== undefined) db.prepare("UPDATE v3_relay_out SET held = ? WHERE id = ?").run(held, id);
}

export function setIn(relay: Relay, id: string, state: InState, more: { note?: string | null; held?: Hold } = {}): void {
  const { db } = relay.rt;
  const held = IN_RANK[state] === 4 ? NOT_HELD : more.held;
  db.prepare("UPDATE v3_inbox SET state = ? WHERE id = ?").run(state, id);
  if (more.note !== undefined) db.prepare("UPDATE v3_relay_in SET note = ? WHERE id = ?").run(more.note, id);
  if (held !== undefined) db.prepare("UPDATE v3_relay_in SET held = ? WHERE id = ?").run(held, id);
}

// ---- Work that must happen once across processes ---------------------------------------------------------------

/** How long one process may hold a request while it uploads or claims it: longer than the slowest of those calls. */
const LEASE_MS = 2 * 60_000;
const leaseKey = (lock: string): string => `relay_lease:${lock}`;

/**
 * Take the right to upload or claim one request. The CLI and the daemon each open their own relay on the same
 * database, so the claim is a row in that database that only one of them can win. It lapses on its own if the
 * process that took it dies. Returns the token to give back, or null when someone else holds it.
 */
export function takeLease(relay: Relay, lock: string): string | null {
  if (relay.live.busy.has(lock)) return null;
  const now = relay.rt.cfg.now();
  const token = `${now + LEASE_MS} ${randomBytes(8).toString("hex")}`;
  try {
    // The value starts with when it lapses, so a held lease is replaced only once that time has passed.
    const won = relay.rt.db.prepare(`INSERT INTO v3_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
      WHERE CAST(v3_meta.value AS INTEGER) <= ?`).run(leaseKey(lock), token, now);
    if (Number(won.changes) !== 1) return null;
  } catch { return null; }
  relay.live.busy.add(lock);
  return token;
}

export function giveBackLease(relay: Relay, lock: string, token: string): void {
  relay.live.busy.delete(lock);
  try { relay.rt.db.prepare("DELETE FROM v3_meta WHERE key = ? AND value = ?").run(leaseKey(lock), token); } catch { /* It lapses on its own. */ }
}

/** Notes this computer keeps about single requests, by kind, in v3_meta. */
export type Mark = "deny" | "claim" | "propose" | "ask" | "draft";
const markPrefix = (relay: Relay, kind: Mark): string => `relay_${kind}:${relay.options.server}:`;
export function mark(relay: Relay, kind: Mark, id: string, value: string | null): void {
  try { setRelayMeta(relay.rt.db, markPrefix(relay, kind) + id, value); } catch { /* Best effort: the next pass looks again. */ }
}
export const markOf = (relay: Relay, kind: Mark, id: string): string | null => relayMeta(relay.rt.db, markPrefix(relay, kind) + id);
export function allMarked(relay: Relay, kind: Mark): { id: string; value: string }[] {
  const prefix = markPrefix(relay, kind);
  const rows = relay.rt.db.prepare("SELECT key, value FROM v3_meta WHERE substr(key, 1, ?) = ?").all(prefix.length, prefix) as { key: string; value: string }[];
  return rows.map(r => ({ id: r.key.slice(prefix.length), value: r.value }));
}

const OUT_NOTES: Record<OutState, string> = {
  draft: "Drafted on this computer. Not sent.",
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
  waiting: "Waiting for your approval. `align approve` with its id shows the approval again, and `align decline` with its id declines it.",
  accepted: "Accepted. Waiting for their computer to deliver it.",
  ready: "On its way. This computer takes it as soon as Align is running and not paused.",
  received: "Received.",
  denied: "You declined it.",
  withdrawn: "They withdrew it.",
  expired: "Expired before it arrived.",
  failed: "It arrived damaged and was discarded.",
  elsewhere: "Received on another of your computers.",
  lost: "It may have been lost on the way. This computer asked for it, no answer came back, and the Align server no longer keeps a copy. " +
    "Ask the sender to send it again.",
};
const HELD_NOTE = "Held by a pause. It keeps its deadline.";
const HELD_BY_THEM_NOTE = "Held by the other person's pause until they release it. It keeps its deadline.";
const heldNote = (held: number): string => held === HELD_BY_THEM ? HELD_BY_THEM_NOTE : HELD_NOTE;

export function outEntry(row: OutRow): OutboxEntry {
  return {
    request_id: row.id, to: row.recipient_label, workspace: row.workspace_label, action: row.action, summary: row.summary,
    bytes: row.byte_length, state: row.state, held: !!row.held, created_at: row.created_at, expires_at: row.expires_at,
    reply_to: row.reply_to, note: row.held ? heldNote(row.held) : row.note ?? OUT_NOTES[row.state],
  };
}

export function inEntry(row: InRow): InboxEntry {
  return {
    request_id: row.id, from: row.sender_label, from_id: row.sender, workspace: row.workspace_label, workspace_id: row.workspace,
    action: row.action, summary: untrusted(`summary from ${row.sender_label}`, redactForEgress(row.summary).text), bytes: row.byte_length,
    state: row.state, held: !!row.held, unread: row.state === "received" && row.surfaced_at === null, received_at: row.received_at,
    expires_at: row.expires_at, reply_to: row.reply_to, draft_branch: !!row.draft_branch,
    note: row.held ? heldNote(row.held) : row.note ?? IN_NOTES[row.state],
  };
}

// ---- Grants and records ----------------------------------------------------------------------------------------

export const conversationOf = (id: string): string => `relay:${id}`;

/**
 * One transfer: a single-use grant for exactly these bytes, consumed now, and a row in the record. Returns the row id.
 * Throws a refusal when Align is paused or off, the rule ended, or the record could not be written. Nothing moves then.
 */
export function grantAndRecord(relay: Relay, input: {
  ruleId: string; conversation: string; step: number; kind: "relay" | "return"; audience: string;
  direction: "to_relay" | "from_relay" | "to_harness"; destination: string; redactions: number; outcome: "sent" | "unknown";
}, bytes: Buffer): number {
  const { rt } = relay;
  const { cfg, db } = rt;
  // Bytes the server already handed over are recorded even if a pause began meanwhile: they are here either way.
  const stopped = input.direction === "from_relay" ? null : rt.stopped();
  if (stopped) throw refusal(stopped);
  if (input.ruleId !== BROWSER_RULE && !ruleStillValid(db, input.ruleId)) throw refusal("authority_ended");
  const claim: GrantClaim = {
    kind: input.kind, audience: input.audience.slice(0, 300), ruleId: input.ruleId, conversationId: input.conversation, turn: 1, step: input.step,
    policyRev: policyRev(db), exact: { sha256: sha256Hex(bytes), byteLength: bytes.byteLength },
  };
  const grant = issueGrant(db, rt.keys, claim, cfg.limits.grantTtlMs, cfg.now());
  if (!grant || consumeGrant(db, rt.keys.publicKey, grant, claim, bytes, cfg.now()) !== "ok") throw refusal(rt.stopped() ?? "grant_invalid");
  try {
    return recordTransfer(db, cfg.home, {
      grantId: grant.id, ruleId: input.ruleId, conversationId: input.conversation, turn: 1, step: input.step, direction: input.direction,
      destination: input.destination.slice(0, 300), account: relay.options.server.slice(0, 300), redactions: input.redactions, outcome: input.outcome,
    }, bytes, cfg.now());
  } catch {
    throw refusal("record_failed");
  }
}

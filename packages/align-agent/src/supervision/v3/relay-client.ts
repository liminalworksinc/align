// Wire calls to the Align server's live relay (/api/v2/v3/relay). This file only speaks the protocol: it holds no
// authority, makes no decision, and never retries. relay.ts decides what to send and when.
//
// Every call answers { ok: true, value } or { ok: false, status, code, message }. A server that cannot be reached is
// status 0 with code "unreachable"; an answer that is not in the expected shape is code "bad_answer". Nothing throws.
import { api, DeviceChanged, SignedOut } from "../../api.ts";
import type { Ctx } from "../../context.ts";
import type { ApprovalAssurance, ApprovalKeyAlg, RelayAction, RelayDirection, SignedDecision } from "./types.ts";

export type RelayState = "pending_consent" | "accepted" | "deliverable" | "claimed" | "denied" | "withdrawn" | "expired";
export const RELAY_STATES: readonly RelayState[] = ["pending_consent", "accepted", "deliverable", "claimed", "denied", "withdrawn", "expired"];
export const RELAY_ACTIONS: readonly RelayAction[] = ["message", "review", "change"];
/** The kinds of request in the one order every statement uses. */
export const ALL_ACTIONS: readonly RelayAction[] = Object.freeze(["change", "message", "review"] as const);
export const MAX_RELAY_BYTES = 256 * 1024;
export const MAX_SUMMARY_CHARS = 200;
/** The longest the server holds one poll open, in seconds. */
export const MAX_POLL_WAIT_S = 25;

export interface RelayRefused { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }
export type RelayAnswer<T> = { readonly ok: true; readonly value: T } | RelayRefused;

export interface RelayPerson { readonly id: string; readonly name: string; readonly email: string; readonly label: string; readonly takes_requests: boolean }
export interface RelayRuleView {
  readonly id: string; readonly workspace_id: string; readonly person_id: string; readonly direction: RelayDirection;
  readonly actions: readonly RelayAction[]; readonly draft_branch: boolean; readonly source: "browser" | "device"; readonly created_at: number;
}
export interface RelayDirectory {
  readonly workspace: { readonly id: string; readonly name: string; readonly label: string };
  readonly me: { readonly id: string; readonly label: string };
  readonly account: { readonly opted_in: boolean; readonly held: boolean };
  readonly approval_key: { readonly registered: boolean; readonly key_id: string | null };
  readonly people: readonly RelayPerson[];
  readonly rules: readonly RelayRuleView[];
}
/** One request as the server shows it to one of its two people. No bytes. */
export interface RelayItem {
  readonly id: string; readonly workspace_id: string; readonly role: "sender" | "recipient"; readonly state: RelayState;
  readonly held: boolean; readonly held_by_you: boolean; readonly person: { readonly id: string; readonly label: string; readonly email?: string };
  readonly action: RelayAction; readonly summary: string; readonly digest: string; readonly bytes: number;
  readonly reply_to: string | null; readonly created_at: number; readonly expires_at: number; readonly seq: number;
  /** Sender only: the id this computer gave the request. */
  readonly correlation_id?: string;
  /** Recipient only: the recipient's standing rule lets this change request draft a branch. */
  readonly draft_branch?: boolean;
  /** Sender only, while accepted and not held: the delivery grant the upload must present. */
  readonly grant_id?: string;
}
export interface RelayProposal {
  readonly workspace_id: string; readonly correlation_id: string; readonly recipient_id: string; readonly action: RelayAction;
  readonly expires_at: number; readonly digest: string; readonly bytes: number; readonly summary: string;
  readonly reply_to?: string; readonly signed?: SignedDecision;
}
export interface ApprovalKeyAnswer {
  readonly registered: boolean; readonly key_id: string;
  readonly code?: string; readonly verify_path?: string; readonly expires_at?: number;
}

/** The one seam to the server. Production signs each call with this computer's device credentials. */
export interface RelayWire {
  call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, timeoutMs?: number): Promise<{ status: number; json: unknown }>;
}

/** What the server calls read of a paired computer (api.ts): where its credentials are, and where to log. */
export type PairedHome = Pick<Ctx, "home" | "log" | "boundDevice">;

export interface WireOptions {
  /** Expected server origin; api() refuses cross-origin targets and redirects. */
  readonly pairedOrigin?: string;
  /** Live pause check evaluated right before each send (including 401 refresh retries). */
  readonly paused?: () => boolean;
}

/** Thrown synchronously by the pre-send dispatch guard when Align is paused. */
export class RelayPausedError extends Error {
  constructor() {
    super("Align is paused.");
    this.name = "RelayPausedError";
  }
}

/** Stop/hold calls that remain allowed while Align is paused so the server learns of the pause or stop, and the two
 *  reads that show a person which permissions there are to end. */
function allowWhilePaused(method: "GET" | "POST" | "DELETE", path: string, body: unknown): boolean {
  if (method === "GET" && /^\/api\/v2\/v3\/relay\/(?:rules|directory)\?/.test(path)) return true;
  if (method === "POST" && path === "/api/v2/v3/relay/account" && rec(body)) {
    return body.held === true || body.opted_in === false;
  }
  if (method === "DELETE" && (path === "/api/v2/v3/relay/rules" || path === "/api/v2/v3/relay/handoff-invites")) return true;
  if (method === "POST" && /^\/api\/v2\/v3\/relay\/requests\/[^/]+$/.test(path) && rec(body)) {
    return body.decision === "deny" || body.decision === "withdraw";
  }
  return false;
}

/** The wire for a paired computer: its own server address and device token (api.ts). */
export function wireFor(paired: PairedHome, options: WireOptions = {}): RelayWire {
  const ctx = paired as Ctx; // api.ts reads only these three fields.
  return {
    async call(method, path, body, timeoutMs) {
      const pauseGuard = options.paused && !allowWhilePaused(method, path, body) ? options.paused : undefined;
      if (pauseGuard?.()) throw new RelayPausedError();
      const answer = await api(ctx, method, path, {
        ...(body === undefined ? {} : { body }),
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(options.pairedOrigin ? { pairedOrigin: options.pairedOrigin } : {}),
        redirect: "error",
        ...(pauseGuard ? {
          dispatch: (send) => {
            if (pauseGuard()) throw new RelayPausedError();
            return send();
          },
        } : {}),
      });
      return { status: answer.status, json: answer.json as unknown };
    },
  };
}

// ---- reading answers ----

type Rec = Record<string, unknown>;
const rec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 512): v is string => typeof v === "string" && v.length <= max;
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const actions = (v: unknown): v is RelayAction[] => Array.isArray(v) && v.length <= 3 && v.every(a => (RELAY_ACTIONS as readonly unknown[]).includes(a));

function readItem(v: unknown): RelayItem | null {
  if (!rec(v) || !rec(v.person)) return null;
  if (!id(v.id) || !id(v.workspace_id) || (v.role !== "sender" && v.role !== "recipient") || !(RELAY_STATES as readonly unknown[]).includes(v.state) ||
      !bool(v.held) || !bool(v.held_by_you) || !id(v.person.id) || !str(v.person.label) || !(RELAY_ACTIONS as readonly unknown[]).includes(v.action) ||
      !str(v.summary, MAX_SUMMARY_CHARS) || !sha(v.digest) || !int(v.bytes) || v.bytes < 1 || v.bytes > MAX_RELAY_BYTES ||
      !(v.reply_to === null || id(v.reply_to)) || !int(v.created_at) || !int(v.expires_at) || !int(v.seq)) return null;
  if (v.person.email !== undefined && !str(v.person.email, 320)) return null;
  if (v.correlation_id !== undefined && !id(v.correlation_id)) return null;
  if (v.draft_branch !== undefined && !bool(v.draft_branch)) return null;
  if (v.grant_id !== undefined && !id(v.grant_id)) return null;
  return {
    id: v.id, workspace_id: v.workspace_id, role: v.role, state: v.state as RelayState, held: v.held, held_by_you: v.held_by_you,
    person: { id: v.person.id, label: v.person.label, ...(v.person.email === undefined ? {} : { email: v.person.email }) }, action: v.action as RelayAction, summary: v.summary, digest: v.digest, bytes: v.bytes,
    reply_to: v.reply_to as string | null, created_at: v.created_at, expires_at: v.expires_at, seq: v.seq,
    ...(v.correlation_id === undefined ? {} : { correlation_id: v.correlation_id }),
    ...(v.draft_branch === undefined ? {} : { draft_branch: v.draft_branch }),
    ...(v.grant_id === undefined ? {} : { grant_id: v.grant_id }),
  };
}

function readRule(v: unknown): RelayRuleView | null {
  if (!rec(v) || !id(v.id) || !id(v.workspace_id) || !id(v.person_id) || (v.direction !== "send" && v.direction !== "receive") ||
      !actions(v.actions) || !bool(v.draft_branch) || (v.source !== "browser" && v.source !== "device") || !int(v.created_at)) return null;
  return { id: v.id, workspace_id: v.workspace_id, person_id: v.person_id, direction: v.direction, actions: [...v.actions],
    draft_branch: v.draft_branch, source: v.source, created_at: v.created_at };
}

function readDirectory(v: unknown): RelayDirectory | null {
  if (!rec(v) || !rec(v.workspace) || !rec(v.me) || !rec(v.account) || !rec(v.approval_key) || !Array.isArray(v.people) || !Array.isArray(v.rules)) return null;
  const { workspace: w, me, account, approval_key: key } = v;
  if (!id(w.id) || !str(w.name) || !str(w.label) || !id(me.id) || !str(me.label) || !bool(account.opted_in) || !bool(account.held) ||
      !bool(key.registered) || !(key.key_id === null || str(key.key_id, 64))) return null;
  const people: RelayPerson[] = [];
  for (const p of v.people) {
    if (!rec(p) || !id(p.id) || !str(p.name) || !str(p.email) || !str(p.label) || !bool(p.takes_requests)) return null;
    people.push({ id: p.id, name: p.name, email: p.email, label: p.label, takes_requests: p.takes_requests });
  }
  const rules: RelayRuleView[] = [];
  for (const r of v.rules) {
    const rule = readRule(r);
    if (!rule) return null;
    rules.push(rule);
  }
  return { workspace: { id: w.id, name: w.name, label: w.label }, me: { id: me.id, label: me.label },
    account: { opted_in: account.opted_in, held: account.held }, approval_key: { registered: key.registered, key_id: key.key_id as string | null },
    people, rules };
}

const UNREACHABLE: RelayRefused = Object.freeze({ ok: false, status: 0, code: "unreachable", message: "The Align server could not be reached." });

export class RelayClient {
  readonly #wire: RelayWire;
  constructor(wire: RelayWire) { this.#wire = wire; }

  async #call<T>(method: "GET" | "POST" | "DELETE", path: string, body: unknown, read: (json: unknown) => T | null, timeoutMs?: number): Promise<RelayAnswer<T>> {
    let answer: { status: number; json: unknown };
    try {
      answer = await this.#wire.call(method, `/api/v2/v3/relay${path}`, body, timeoutMs);
    } catch (error) {
      if (error instanceof RelayPausedError) {
        return { ok: false, status: 0, code: "paused", message: "Align is paused." };
      }
      if (error instanceof DeviceChanged) {
        return { ok: false, status: 401, code: "device_changed", message: "This computer's Align pairing changed." };
      }
      if (error instanceof SignedOut) {
        return { ok: false, status: 401, code: "signed_out", message: "This computer is signed out of Align." };
      }
      return UNREACHABLE;
    }
    if (answer.status >= 200 && answer.status < 300) {
      const value = read(answer.json);
      return value === null ? { ok: false, status: answer.status, code: "bad_answer", message: "The Align server sent an answer this version does not understand." }
        : { ok: true, value };
    }
    const json = rec(answer.json) ? answer.json : {};
    return { ok: false, status: answer.status, code: str(json.error, 64) ? json.error : "refused",
      message: str(json.message, 400) ? json.message : "The Align server refused the request." };
  }

  /** Who can be addressed in a workspace, and this computer's own state there. */
  directory(workspace: string): Promise<RelayAnswer<RelayDirectory>> {
    return this.#call("GET", `/directory?workspace_id=${encodeURIComponent(workspace)}`, undefined, readDirectory);
  }

  /** Turn requests on or off for this person in a workspace, or pause and resume them. */
  setAccount(workspace: string, change: { opted_in?: boolean; held?: boolean }): Promise<RelayAnswer<{ opted_in: boolean; held: boolean }>> {
    return this.#call("POST", "/account", { workspace_id: workspace, ...change },
      v => rec(v) && bool(v.opted_in) && bool(v.held) ? { opted_in: v.opted_in, held: v.held } : null);
  }

  /** Ask for this computer's approval key to be registered. Unregistered, the answer carries the page its owner confirms on. */
  requestApprovalKey(
    publicKeyX963: string,
    options?: { readonly keyAlg?: ApprovalKeyAlg; readonly assurance?: ApprovalAssurance },
  ): Promise<RelayAnswer<ApprovalKeyAnswer>> {
    const body: Record<string, unknown> = {
      public_key: publicKeyX963,
      ...(options?.keyAlg ? { key_alg: options.keyAlg } : {}),
      ...(options?.assurance ? { assurance: options.assurance } : {}),
    };
    return this.#call("POST", "/approval-key", body, (v): ApprovalKeyAnswer | null => {
      if (!rec(v) || !bool(v.registered) || !str(v.key_id, 64)) return null;
      if (v.registered) return { registered: true, key_id: v.key_id };
      if (!str(v.code, 16) || !str(v.verify_path, 128) || !/^\/app\/approval-key\?code=[A-Za-z-]{1,16}$/.test(v.verify_path) || !int(v.expires_at)) return null;
      return { registered: false, key_id: v.key_id, code: v.code, verify_path: v.verify_path, expires_at: v.expires_at };
    });
  }

  rules(workspace: string): Promise<RelayAnswer<RelayRuleView[]>> {
    return this.#call("GET", `/rules?workspace_id=${encodeURIComponent(workspace)}`, undefined, (v) => {
      if (!rec(v) || !Array.isArray(v.rules)) return null;
      const out: RelayRuleView[] = [];
      for (const r of v.rules) {
        const rule = readRule(r);
        if (!rule) return null;
        out.push(rule);
      }
      return out;
    });
  }

  /**
   * Register a standing rule the person signed on this computer. `item_sha256` is the hash of the one request the
   * approval window was about, when it was about one. `accepted` lists waiting requests the rule answered.
   */
  createRule(input: {
    workspace_id: string; person_id: string; direction: RelayDirection; actions: readonly RelayAction[]; draft_branch: boolean;
    signed: SignedDecision; item_sha256?: string;
  }): Promise<RelayAnswer<RelayRuleView & { accepted: string[] }>> {
    return this.#call("POST", "/rules", input, (v) => {
      const rule = readRule(v);
      if (!rule || !rec(v) || !Array.isArray(v.accepted) || !v.accepted.every(a => id(a))) return null;
      return { ...rule, accepted: v.accepted as string[] };
    });
  }

  revokeRule(workspace: string, ruleId: string): Promise<RelayAnswer<{ id: string }>> {
    return this.#call("DELETE", "/rules", { workspace_id: workspace, id: ruleId }, v => rec(v) && id(v.id) && v.revoked === true ? { id: v.id } : null);
  }

  /** The ids of the links this person made in a workspace that still wait for an answer. */
  openLinks(workspace: string): Promise<RelayAnswer<string[]>> {
    return this.#call("GET", `/handoff-invites?workspace_id=${encodeURIComponent(workspace)}`, undefined,
      v => rec(v) && Array.isArray(v.links) && v.links.every(l => rec(l) && id(l.id)) ? v.links.map(l => (l as { id: string }).id) : null);
  }

  /** Take a link back: it stops working, and a request it already became is withdrawn while it was not delivered. */
  withdrawLink(workspace: string, linkId: string): Promise<RelayAnswer<{ id: string }>> {
    return this.#call("DELETE", "/handoff-invites", { workspace_id: workspace, id: linkId },
      v => rec(v) && id(v.id) && v.state === "withdrawn" ? { id: v.id } : null);
  }

  /** Propose a request: metadata only, never the bytes. */
  propose(proposal: RelayProposal): Promise<RelayAnswer<RelayItem>> {
    return this.#call("POST", "/requests", proposal, readItem);
  }

  /** Accept, deny, withdraw or release one request. Accept and release need what the person signed. */
  decide(workspace: string, requestId: string, decision: "accept" | "deny" | "withdraw" | "release", signed?: SignedDecision): Promise<RelayAnswer<RelayItem>> {
    return this.#call("POST", `/requests/${encodeURIComponent(requestId)}`, { workspace_id: workspace, decision, ...(signed ? { signed } : {}) }, readItem);
  }

  /** Upload the exact bytes a delivery grant covers. */
  upload(input: { workspace_id: string; request_id: string; grant_id: string; digest: string; bytes: number; payload: string }): Promise<RelayAnswer<RelayItem>> {
    const { request_id, ...body } = input;
    return this.#call("POST", `/requests/${encodeURIComponent(request_id)}/upload`, body, readItem, 30_000);
  }

  /** Take the bytes of a request addressed to this person. The server hands them over once. */
  claim(workspace: string, requestId: string): Promise<RelayAnswer<RelayItem & { payload: string }>> {
    return this.#call("POST", `/requests/${encodeURIComponent(requestId)}/claim`, { workspace_id: workspace }, (v) => {
      const item = readItem(v);
      return item && rec(v) && typeof v.payload === "string" && v.payload.length <= MAX_RELAY_BYTES ? { ...item, payload: v.payload } : null;
    }, 30_000);
  }

  /** Requests that changed after `cursor`. With `waitSeconds` the server holds the answer until something changes. */
  poll(cursor: number, waitSeconds = 0): Promise<RelayAnswer<{ cursor: number; requests: RelayItem[] }>> {
    const wait = Math.max(0, Math.min(MAX_POLL_WAIT_S, Math.floor(waitSeconds)));
    return this.#call("GET", `/poll?cursor=${cursor}&wait=${wait}`, undefined, (v) => {
      if (!rec(v) || !int(v.cursor) || !Array.isArray(v.requests)) return null;
      const out: RelayItem[] = [];
      for (const r of v.requests) {
        const item = readItem(r);
        if (!item) return null;
        out.push(item);
      }
      return { cursor: v.cursor, requests: out };
    }, (wait + 10) * 1000);
  }
}

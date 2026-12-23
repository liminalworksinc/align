// TEST DOUBLE. An in-process stand-in for the Align server's live relay (/api/v2/v3/relay), for the agent's tests.
// It keeps everything in memory and never opens a socket. Every person, workspace and computer in it is synthetic.
//
// It follows the real server's rules (lib/v2/v3-live-relay.ts): who may do what, the request states, one delivery
// grant per request, pauses (one hold per person), and deadlines. What a person signed is checked with the server's
// own code (lib/v2/v3-approval.mts), against a statement, a rule and a request built here from this double's own
// records, so a test that passes here used a decision the real server would accept for that same request.
// scripts/test-v3-live-relay.mjs tests the real routes.
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  approvalKeyId, checkPersonDecision, inviteeLabel, inviteePerson, orderedActions, personLabel, personRuleStatement, personSubject, relayItem, sha256Hex, workspaceLabel,
} from "../../../../../lib/v2/v3-approval.mts";
import type { RelayWire } from "../../../src/supervision/v3/relay-client.ts";

type Action = "message" | "review" | "change";
type Direction = "send" | "receive";
type State = "pending_consent" | "accepted" | "deliverable" | "claimed" | "denied" | "withdrawn" | "expired";
interface User { id: string; name: string; email: string }
interface Account { opted_in: boolean; held: boolean; revision: number }
interface Rule {
  id: string; ws: string; owner: string; peer: string; direction: Direction; actions: Action[]; draft_branch: boolean;
  source: "browser" | "device"; key_id: string | null; created_at: number; revoked: boolean;
}
interface Handoff {
  id: string; ws: string; sender: string; recipient: string; sender_device: string; correlation: string; action: Action;
  summary: string; digest: string; bytes: number; reply_to: string | null; state: State;
  /** True while either person's pause holds it. Each person's hold is their own. */
  held: boolean; held_sender: boolean; held_recipient: boolean;
  sender_authority: "rule" | "once"; sender_rule: string | null; recipient_authority: "rule" | "browser" | "device" | null;
  recipient_rule: string | null; draft_branch: boolean; payload: string | null; seq: number; created_at: number; expires_at: number;
  grant: { id: string; sender_revision: number; recipient_revision: number; consumed: boolean; voided: boolean } | null;
}
interface Answer { status: number; json: unknown }
class Refuse extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
const notFound = (): Refuse => new Refuse(404, "not_found", "Not found");
const OPEN: readonly State[] = ["pending_consent", "accepted", "deliverable"];
/** A link from `align ask`. It is gone once it is withdrawn, declined or removed, and keeps its row once accepted. */
interface Link {
  id: string; ws: string; sender: string; sender_device: string; email: string; correlation: string; action: Action; summary: string;
  digest: string; bytes: number; created_at: number; expires_at: number; accepted: boolean;
}
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const HOUR = 3_600_000;

export interface RecordedCall { readonly user: string; readonly method: string; readonly path: string; readonly body: unknown; readonly status: number }

export class FakeRelayServer {
  readonly now: () => number;
  /** False: every route answers 404, as a server with the relay off does. */
  on = true;
  /** False: every route answers 503 relay_schema_unavailable, as a server below schema 38 does. */
  schemaReady = true;
  /** True: every call fails before it reaches the server. */
  unreachable = false;
  /** Returns true for a call: the server does the work and its answer is lost on the way back. */
  loseAnswer: ((method: string, path: string) => boolean) | null = null;
  /** Returns true for a call: the computer gives up waiting, and the request arrives when `arriveLate` is called. */
  holdBack: ((method: string, path: string) => boolean) | null = null;
  /** Runs when a call reaches the server, before it is answered. */
  beforeCall: ((method: string, path: string) => void) | null = null;
  #late: (() => void)[] = [];
  /** Set to change the bytes a claim returns, to act as a server that tampers with a delivery. */
  tamper: ((payload: string) => string) | null = null;
  readonly calls: RecordedCall[] = [];
  readonly users = new Map<string, User>();
  readonly workspaces = new Map<string, { id: string; name: string; members: Set<string> }>();
  readonly devices = new Map<string, { id: string; user: string; workspaces: Set<string> }>();
  readonly keys = new Map<string, { key_id: string; public_key: string }>();
  readonly keyRequests = new Map<string, { device: string; user: string; key_id: string; public_key: string; expires_at: number }>();
  readonly accounts = new Map<string, Account>();
  readonly rules: Rule[] = [];
  readonly handoffs: Handoff[] = [];
  readonly links: Link[] = [];
  /** False: this server is an older one, which makes links and has no way to list them or take one back. */
  linksEnd = true;
  readonly usedDecisions = new Set<string>();
  /** One-time decisions signed on a device, by request: who signed and with which key. A replaced key ends them. */
  readonly #onceBy = new Map<string, { user: string; key_id: string }[]>();
  #noteOnce(handoff: string, user: string, keyId: string): void {
    const list = this.#onceBy.get(handoff) ?? [];
    list.push({ user, key_id: keyId });
    this.#onceBy.set(handoff, list);
  }
  #seq = 0;

  constructor(now: () => number) { this.now = now; }

  // ---- setup ----
  addUser(id: string, name: string, email: string): void { this.users.set(id, { id, name, email }); }
  addWorkspace(id: string, name: string, members: string[]): void { this.workspaces.set(id, { id, name, members: new Set(members) }); }
  addDevice(id: string, user: string, workspaces: string[]): void { this.devices.set(id, { id, user, workspaces: new Set(workspaces) }); }
  removeMember(ws: string, user: string): void {
    this.workspaces.get(ws)?.members.delete(user);
    for (const h of this.handoffs) if (h.ws === ws && (h.sender === user || h.recipient === user)) this.#close(h, h.sender === user ? "withdrawn" : "denied");
  }

  /** The wire one paired computer uses. */
  wire(deviceId: string): RelayWire {
    return {
      call: async (method, path, body) => {
        const user = this.devices.get(deviceId)?.user ?? "";
        if (this.unreachable) {
          this.calls.push({ user, method, path, body, status: 0 });
          throw new Error("the test server is unreachable");
        }
        if (this.holdBack?.(method, path)) {
          this.calls.push({ user, method, path, body, status: 0 });
          this.#late.push(() => { this.#route(deviceId, method, path, body); });
          throw new Error("the test server did not answer in time");
        }
        this.beforeCall?.(method, path);
        const answer = this.#route(deviceId, method, path, body);
        if (this.loseAnswer?.(method, path)) {
          this.calls.push({ user, method, path, body, status: 0 });
          throw new Error("the answer was lost on the way back");
        }
        this.calls.push({ user, method, path, body, status: answer.status });
        return answer;
      },
    };
  }

  /** The requests that were held back reach the server now. Nobody is waiting for their answers. Returns how many. */
  arriveLate(): number {
    const late = this.#late.splice(0);
    for (const arrive of late) arrive();
    return late.length;
  }

  /** What a person does in a browser they signed in to recently. */
  browser(user: string) {
    return {
      confirmKey: (code: string): void => {
        const r = this.keyRequests.get(code);
        if (!r || r.user !== user || r.expires_at <= this.now()) throw notFound();
        const old = this.keys.get(r.device);
        if (old && old.key_id !== r.key_id) {
          for (const rule of this.rules) if (!rule.revoked && rule.key_id === old.key_id) this.#revokeRule(rule);
          // A request that stands on a one-time decision the old key signed ends too, as on the server.
          for (const h of this.handoffs) {
            if (!(this.#onceBy.get(h.id) ?? []).some(o => o.user === r.user && o.key_id === old.key_id)) continue;
            this.#close(h, h.sender === r.user ? "withdrawn" : "denied");
          }
        }
        this.keys.set(r.device, { key_id: r.key_id, public_key: r.public_key });
        this.keyRequests.delete(code);
      },
      createRule: (ws: string, peer: string, direction: Direction, actions: Action[], draftBranch = false) =>
        this.#createRule({ via: "browser", user }, ws, peer, direction, actions, draftBranch),
      revokeRule: (id: string): void => {
        const rule = this.rules.find(r => r.id === id && r.owner === user && !r.revoked);
        if (!rule) throw notFound();
        this.#revokeRule(rule);
      },
      accept: (ws: string, id: string) => this.#decide({ via: "browser", user }, ws, id, "accept"),
      /** The invited person answers a link on its page. */
      answerLink: (id: string, decision: "accept" | "decline"): void => { this.#answerLink(user, id, decision); },
      /** The sender takes a link back on the inbox page, or an owner removes it on the People page. */
      endLink: (id: string): void => { this.#dropLink(this.#link(l => l.id === id)); },
      setAccount: (ws: string, change: { opted_in?: boolean; held?: boolean }) => this.#setAccount(user, ws, change),
      /** How the server names a person and a workspace in a statement, from its own records. */
      label: (person: string): string => this.#labels(this.#anyWorkspace(user), person).person,
      workspaceLabel: (ws: string): string => workspaceLabel(this.workspaces.get(ws)!),
    };
  }

  handoff(id: string): Handoff | undefined { return this.handoffs.find(h => h.id === id || h.correlation === id); }
  #anyWorkspace(user: string): string {
    for (const w of this.workspaces.values()) if (w.members.has(user)) return w.id;
    throw notFound();
  }
  liveRules(owner: string): Rule[] { return this.rules.filter(r => r.owner === owner && !r.revoked); }
  /** Calls a computer made, without its polls and directory reads. */
  writes(user: string): RecordedCall[] {
    return this.calls.filter(c => c.user === user && !(c.method === "GET" && /\/(poll|directory|rules)\b/.test(c.path)));
  }

  // ---- routing ----
  #route(deviceId: string, method: string, path: string, body: unknown): Answer {
    try {
      if (!this.on) throw notFound();
      if (!this.schemaReady) throw new Refuse(503, "relay_schema_unavailable", "Requests between people are not available on this server yet.");
      const device = this.devices.get(deviceId);
      if (!device) throw new Refuse(401, "unauthorized", "Sign in again.");
      const url = new URL(path, "http://relay.test");
      const at = url.pathname.replace(/^\/api\/v2\/v3\/relay/, "");
      const b = (body ?? {}) as Record<string, unknown>;
      const by = { via: "device" as const, user: device.user, device: deviceId, signed: b.signed };
      const ws = (): string => {
        const id = String(method === "GET" ? url.searchParams.get("workspace_id") : b.workspace_id);
        if (!this.workspaces.get(id)?.members.has(device.user) || !device.workspaces.has(id)) throw notFound();
        return id;
      };
      const item = /^\/requests\/([A-Za-z0-9_-]+)(\/upload|\/claim)?$/.exec(at);
      if (method === "GET" && at === "/directory") return ok(this.#directory(device.user, deviceId, ws()));
      if (method === "POST" && at === "/account") return ok(this.#setAccount(device.user, ws(), b));
      if (method === "POST" && at === "/approval-key") return ok(this.#requestKey(device.user, deviceId, String(b.public_key)));
      if (method === "GET" && at === "/rules") { const w = ws(); return ok({ rules: this.liveRules(device.user).filter(r => r.ws === w).map(ruleView) }); }
      if (method === "POST" && at === "/rules") {
        if (b.item_sha256 !== undefined && (typeof b.item_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(b.item_sha256))) {
          throw new Refuse(400, "bad_request", "Those relay fields are not valid.");
        }
        return ok(this.#createRule(by, ws(), String(b.person_id), b.direction as Direction, b.actions as Action[], b.draft_branch === true,
          typeof b.item_sha256 === "string" ? b.item_sha256 : null));
      }
      if (method === "DELETE" && at === "/rules") {
        const w = ws();
        const rule = this.rules.find(r => r.id === b.id && r.ws === w && r.owner === device.user && !r.revoked);
        if (!rule) throw notFound();
        this.#revokeRule(rule);
        return ok({ id: rule.id, revoked: true });
      }
      if (method === "POST" && at === "/requests") return ok(this.#propose(device.user, deviceId, ws(), b));
      if (method === "POST" && item && !item[2]) return ok(this.#decide(by, ws(), item[1], b.decision as string));
      if (method === "POST" && item && item[2] === "/upload") return ok(this.#upload(device.user, deviceId, ws(), item[1], b));
      if (method === "POST" && item && item[2] === "/claim") return ok(this.#claim(device.user, ws(), item[1]));
      if (at === "/handoff-invites") {
        if (method === "POST") return { status: 201, json: this.#makeLink(device.user, deviceId, ws(), b) };
        if (!this.linksEnd) return { status: 405, json: null };
        const w = ws();
        const mine = (l: Link): boolean => l.ws === w && l.sender === device.user;
        if (method === "GET") {
          return ok({ links: this.links.filter(l => mine(l) && !l.accepted && l.expires_at > this.now()).map(l => ({ id: l.id, email: l.email })) });
        }
        if (method === "DELETE") {
          const link = this.#link(l => mine(l) && l.id === b.id);
          if (!link.accepted) this.#dropLink(link);
          else if (!this.#close(this.handoffs.find(h => h.ws === w && h.correlation === link.correlation)!, "withdrawn")) {
            throw new Refuse(409, "relay_conflict", "This request is no longer waiting for that.");
          }
          return ok({ id: link.id, state: "withdrawn" });
        }
      }
      if (method === "GET" && at === "/poll") return ok(this.#poll(device.user, deviceId, Number(url.searchParams.get("cursor") ?? "0")));
      throw notFound();
    } catch (error) {
      if (error instanceof Refuse) return { status: error.status, json: { error: error.code, message: error.message } };
      throw error;
    }
  }

  // ---- the model ----
  #next(): number { return ++this.#seq; }
  #account(ws: string, user: string): Account {
    const key = `${ws}|${user}`;
    let a = this.accounts.get(key);
    if (!a) { a = { opted_in: false, held: false, revision: 1 }; this.accounts.set(key, a); }
    return a;
  }
  #labels(ws: string, person: string): { person: string; workspace: string } {
    const w = this.workspaces.get(ws), u = this.users.get(person);
    if (!w || !u) throw notFound();
    return { person: personLabel(u), workspace: workspaceLabel(w) };
  }
  #liveRule(ws: string, owner: string, peer: string, direction: Direction): Rule | undefined {
    return this.rules.find(r => r.ws === ws && r.owner === owner && r.peer === peer && r.direction === direction && !r.revoked);
  }
  #expired(h: Handoff): boolean { return h.expires_at <= this.now() && OPEN.includes(h.state); }
  #close(h: Handoff, state: "denied" | "withdrawn"): boolean {
    if (!OPEN.includes(h.state)) return false;
    if (h.grant) h.grant.voided = true;
    h.state = state; h.payload = null; h.seq = this.#next();
    return true;
  }
  /** Ends one rule and the requests that leaned on it, and only those. The owner's revision stays: moving it would void
   *  the grants of every other request they have in flight (revokeRuleRow in lib/v2/v3-live-relay.ts). */
  #revokeRule(rule: Rule): void {
    rule.revoked = true;
    for (const h of this.handoffs) {
      if (h.ws === rule.ws && (rule.direction === "send" ? h.sender_rule : h.recipient_rule) === rule.id) this.#close(h, rule.direction === "send" ? "withdrawn" : "denied");
    }
  }
  /** `shown`: what the window may have said. `subject` and `itemSha256`: the rule and the one request it was about. */
  #consumeSigned(deviceId: string, signed: unknown, shown: { statement: string; binding: string }[], subject: string, itemSha256: string | null,
    choice: "always" | "once"): { key_id: string } {
    const key = this.keys.get(deviceId);
    if (!key) throw new Refuse(403, "approval_key_required", "Register this computer's approval key in the browser first.");
    let decision: ReturnType<typeof checkPersonDecision> = null;
    for (const { statement, binding } of shown) {
      decision = checkPersonDecision({ publicKey: key.public_key, keyId: key.key_id, decision: signed, statement, subject, binding, itemSha256,
        choice, now: this.now() });
      if (decision) break;
    }
    if (!decision) throw new Refuse(403, "decision_invalid", "That approval could not be verified.");
    const used = `${key.key_id}|${decision.challenge_id}`;
    if (this.usedDecisions.has(used)) throw new Refuse(409, "decision_used", "That approval was already used.");
    this.usedDecisions.add(used);
    return { key_id: key.key_id };
  }
  #onceStatements(ws: string, peer: string, direction: Direction, action: Action): { statement: string; binding: string }[] {
    const names = this.#labels(ws, peer);
    return [[action], ["change", "message", "review"]].map(actions => personRuleStatement({ ...names, direction, actions, draftBranch: false }));
  }
  /** The hash of one request as a one-time approval names it, from this double's own record of the request. */
  #itemOf(purpose: "send" | "accept" | "release", id: string, r: { action: string; digest: string; bytes: number }): string {
    return sha256Hex(relayItem({ purpose, id, action: r.action, digest: r.digest, bytes: r.bytes }));
  }
  #deliverable(h: Handoff): Refuse | null {
    const w = this.workspaces.get(h.ws)!;
    if (h.expires_at <= this.now()) return new Refuse(409, "grant_void", "This request can no longer be delivered.");
    if (!w.members.has(h.sender) || !w.members.has(h.recipient)) return notFound();
    const from = this.#account(h.ws, h.sender), to = this.#account(h.ws, h.recipient);
    if (!from.opted_in || !to.opted_in) return new Refuse(409, "relay_unavailable", "One of the two people has turned requests off in this workspace.");
    if (from.held || to.held || h.held) return new Refuse(409, "relay_held", "Requests are paused for one of the two people.");
    if (h.sender_authority === "rule" && !this.#liveRule(h.ws, h.sender, h.recipient, "send")?.actions.includes(h.action)) {
      return new Refuse(409, "grant_void", "This request can no longer be delivered.");
    }
    return null;
  }
  #issueGrant(h: Handoff, authority: "rule" | "browser" | "device", rule: Rule | null): void {
    h.grant = { id: `dgrant_${randomBytes(8).toString("hex")}`, sender_revision: this.#account(h.ws, h.sender).revision,
      recipient_revision: this.#account(h.ws, h.recipient).revision, consumed: false, voided: false };
    h.state = "accepted"; h.recipient_authority = authority; h.recipient_rule = rule?.id ?? null;
    h.draft_branch = !!rule?.draft_branch && h.action === "change"; h.seq = this.#next();
  }
  #acceptUnderRule(h: Handoff): boolean {
    const rule = this.#liveRule(h.ws, h.recipient, h.sender, "receive");
    if (h.state !== "pending_consent" || !rule?.actions.includes(h.action) || this.#deliverable(h)) return false;
    this.#issueGrant(h, "rule", rule);
    return true;
  }
  #view(h: Handoff, viewer: string) {
    const sender = h.sender === viewer;
    const peer = this.users.get(sender ? h.recipient : h.sender)!;
    const state: State = this.#expired(h) ? "expired" : h.state;
    const g = sender && state === "accepted" ? h.grant : null;
    return {
      id: h.id, workspace_id: h.ws, role: sender ? "sender" : "recipient", state, held: h.held,
      held_by_you: sender ? h.held_sender : h.held_recipient, held_by_other: sender ? h.held_recipient : h.held_sender,
      person: { id: peer.id, label: personLabel(peer), email: peer.email }, action: h.action, summary: h.summary, digest: h.digest, bytes: h.bytes,
      reply_to: h.reply_to, created_at: h.created_at, expires_at: h.expires_at, seq: h.seq,
      ...(sender ? { correlation_id: h.correlation } : { draft_branch: h.draft_branch }),
      ...(g && !g.consumed && !g.voided && !h.held ? { grant_id: g.id } : {}),
    };
  }
  #get(ws: string, id: string): Handoff {
    const h = this.handoffs.find(x => x.ws === ws && x.id === id);
    if (!h) throw notFound();
    return h;
  }

  #directory(user: string, deviceId: string, ws: string) {
    const w = this.workspaces.get(ws)!;
    const a = this.#account(ws, user);
    const key = this.keys.get(deviceId);
    return {
      workspace: { id: w.id, name: w.name, label: workspaceLabel(w) }, me: { id: user, label: personLabel(this.users.get(user)!) },
      account: { opted_in: a.opted_in, held: a.held }, approval_key: { registered: !!key, key_id: key?.key_id ?? null },
      people: [...w.members].filter(m => m !== user).map(m => this.users.get(m)!).sort((x, y) => x.email.localeCompare(y.email))
        .map(u => ({ id: u.id, name: u.name, email: u.email, label: personLabel(u), takes_requests: this.#account(ws, u.id).opted_in })),
      rules: this.liveRules(user).filter(r => r.ws === ws).map(ruleView),
    };
  }
  #setAccount(user: string, ws: string, change: { opted_in?: unknown; held?: unknown }) {
    const a = this.#account(ws, user);
    if (typeof change.opted_in === "boolean" && change.opted_in !== a.opted_in) {
      a.opted_in = change.opted_in;
      if (!change.opted_in) {
        a.revision++;
        for (const h of this.handoffs) if (h.ws === ws && (h.sender === user || h.recipient === user)) this.#close(h, h.sender === user ? "withdrawn" : "denied");
      }
    }
    if (typeof change.held === "boolean" && change.held !== a.held) {
      a.held = change.held;
      if (change.held) {
        // Each person's pause is its own hold, also on a request the other person already holds.
        for (const h of this.handoffs) {
          if (h.ws !== ws || (h.sender !== user && h.recipient !== user) || !OPEN.includes(h.state) || this.#expired(h)) continue;
          if (h.sender === user ? h.held_sender : h.held_recipient) continue;
          if (h.sender === user) h.held_sender = true; else h.held_recipient = true;
          h.held = true; h.seq = this.#next();
        }
      }
    }
    return { workspace_id: ws, opted_in: a.opted_in, held: a.held };
  }
  #requestKey(user: string, deviceId: string, publicKey: string) {
    const keyId = approvalKeyId(publicKey);
    if (!keyId) throw new Refuse(400, "bad_request", "The approval key must be the base64 of an uncompressed P-256 public key (65 bytes).");
    const current = this.keys.get(deviceId);
    if (current?.key_id === keyId && current.public_key === publicKey) return { registered: true, key_id: keyId };
    for (const [code, r] of this.keyRequests) if (r.device === deviceId) this.keyRequests.delete(code);
    const letters = "BCDFGHJKLMNPQRSTVWXZ";
    const pick = Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join("");
    const code = `${pick.slice(0, 4)}-${pick.slice(4)}`;
    this.keyRequests.set(code, { device: deviceId, user, key_id: keyId, public_key: publicKey, expires_at: this.now() + 600_000 });
    return { registered: false, key_id: keyId, code, verify_path: `/app/approval-key?code=${code}`, expires_at: this.now() + 600_000 };
  }
  #createRule(by: { via: "browser"; user: string } | { via: "device"; user: string; device: string; signed: unknown }, ws: string, peer: string,
    direction: Direction, wanted: Action[], draftBranch: boolean, itemSha256: string | null = null) {
    const actions = orderedActions(wanted) as Action[] | null;
    if (!actions) throw new Refuse(400, "bad_request", "Name each kind of request once: message, review or change.");
    if (direction !== "send" && direction !== "receive") throw new Refuse(400, "bad_request", "Those relay fields are not valid.");
    if (direction === "send" && draftBranch) throw new Refuse(400, "bad_request", "Only a rule for requests you receive can allow a draft branch.");
    const owner = by.user;
    if (owner === peer || !this.workspaces.get(ws)?.members.has(peer) || !this.workspaces.get(ws)?.members.has(owner)) throw notFound();
    let keyId: string | null = null;
    if (by.via === "device") {
      if (by.signed === undefined) throw new Refuse(403, "relay_needs_person", "Only the person can do this: in a browser signed in recently, or in the approval window on their computer.");
      keyId = this.#consumeSigned(by.device, by.signed, [personRuleStatement({ ...this.#labels(ws, peer), direction, actions, draftBranch })],
        personSubject(ws, peer, direction), itemSha256, "always").key_id;
    }
    const old = this.#liveRule(ws, owner, peer, direction);
    if (old) old.revoked = true;
    const rule: Rule = { id: `prule_${randomBytes(8).toString("hex")}`, ws, owner, peer, direction, actions, draft_branch: draftBranch, source: by.via,
      key_id: keyId, created_at: this.now(), revoked: false };
    this.rules.push(rule);
    const [sender, recipient] = direction === "send" ? [owner, peer] : [peer, owner];
    if (old) {
      for (const h of this.handoffs) {
        if (h.ws !== ws || h.sender !== sender || h.recipient !== recipient || !OPEN.includes(h.state)) continue;
        if (direction === "send" && h.sender_rule === old.id) { if (actions.includes(h.action)) h.sender_rule = rule.id; else this.#close(h, "withdrawn"); }
        // A kept request keeps a draft branch only if the new rule still allows one.
        if (direction === "receive" && h.recipient_rule === old.id) {
          if (actions.includes(h.action)) { h.recipient_rule = rule.id; h.draft_branch = h.draft_branch && draftBranch; } else this.#close(h, "denied");
        }
      }
    }
    const accepted: string[] = [];
    if (direction === "receive") {
      for (const h of this.handoffs) {
        if (h.ws === ws && h.sender === sender && h.recipient === recipient && h.state === "pending_consent" && !h.held && !this.#expired(h) &&
            this.#acceptUnderRule(h)) accepted.push(h.id);
      }
    }
    return { ...ruleView(rule), accepted };
  }
  #propose(sender: string, deviceId: string, ws: string, b: Record<string, unknown>) {
    const allowed = ["workspace_id", "correlation_id", "recipient_id", "action", "expires_at", "digest", "bytes", "summary", "reply_to", "signed"];
    // Exactly the fields a proposal carries. There is no field for the bytes.
    // The summary is checked as the route checks it (app/api/v2/v3/relay/requests/route.ts): whole characters only, no controls.
    if (Object.keys(b).some(k => !allowed.includes(k)) || typeof b.summary !== "string" || b.summary.length > 200 || !b.summary.isWellFormed() ||
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(b.summary) ||
        typeof b.digest !== "string" || !/^[a-f0-9]{64}$/.test(b.digest) || typeof b.bytes !== "number" || b.bytes < 1 || b.bytes > 256 * 1024 ||
        typeof b.expires_at !== "number" || typeof b.correlation_id !== "string" || !["message", "review", "change"].includes(String(b.action))) {
      throw new Refuse(400, "bad_request", "Those relay fields are not valid.");
    }
    const recipient = String(b.recipient_id), action = b.action as Action, now = this.now();
    if (recipient === sender || !this.workspaces.get(ws)!.members.has(recipient)) throw notFound();
    const existing = this.handoffs.find(h => h.ws === ws && h.sender === sender && h.correlation === b.correlation_id);
    if (existing) {
      if (existing.recipient !== recipient || existing.digest !== b.digest || existing.bytes !== b.bytes || existing.summary !== b.summary) {
        throw new Refuse(409, "relay_conflict", "That request id was already used for a different request.");
      }
      return this.#view(existing, sender);
    }
    if (b.expires_at < now + 60_000 || b.expires_at > now + 72 * HOUR) throw new Refuse(400, "bad_request", "The deadline must be between one minute and 72 hours from now.");
    const mine = this.#account(ws, sender), theirs = this.#account(ws, recipient);
    if (!mine.opted_in) throw new Refuse(403, "relay_off", "Turn requests on for this workspace first.");
    if (mine.held) throw new Refuse(409, "relay_held", "Requests are paused for one of the two people.");
    if (!theirs.opted_in) throw new Refuse(409, "relay_unavailable", "That person has not turned requests on in this workspace.");
    if (b.reply_to !== undefined) {
      const parent = this.handoffs.find(h => h.ws === ws && h.id === b.reply_to);
      if (!parent || parent.state !== "claimed" || parent.recipient !== sender || parent.sender !== recipient) throw notFound();
    }
    const rule = this.#liveRule(ws, sender, recipient, "send");
    let authority: "rule" | "once";
    let onceKey: string | null = null;
    if (rule?.actions.includes(action)) authority = "rule";
    else if (b.signed !== undefined) {
      // A one-time approval is for this request: this id, this kind and these bytes.
      onceKey = this.#consumeSigned(deviceId, b.signed, this.#onceStatements(ws, recipient, "send", action), personSubject(ws, recipient, "send"),
        this.#itemOf("send", b.correlation_id, { action, digest: b.digest, bytes: b.bytes }), "once").key_id;
      authority = "once";
    }
    else throw new Refuse(403, "relay_send_not_approved", "Approve sending to this person on your computer or in the browser first.");
    const h: Handoff = {
      id: `ho_${randomBytes(8).toString("hex")}`, ws, sender, recipient, sender_device: deviceId, correlation: b.correlation_id, action,
      summary: b.summary, digest: b.digest, bytes: b.bytes, reply_to: typeof b.reply_to === "string" ? b.reply_to : null, state: "pending_consent",
      held: false, held_sender: false, held_recipient: false, sender_authority: authority, sender_rule: authority === "rule" ? rule!.id : null,
      recipient_authority: null,
      recipient_rule: null, draft_branch: false, payload: null, seq: this.#next(), created_at: now, expires_at: b.expires_at, grant: null,
    };
    this.handoffs.push(h);
    if (onceKey !== null) this.#noteOnce(h.id, sender, onceKey);
    if (theirs.held) { h.held = true; h.held_recipient = true; } else this.#acceptUnderRule(h);
    return this.#view(h, sender);
  }
  #link(wanted: (l: Link) => boolean): Link {
    const link = this.links.find(wanted);
    if (!link) throw notFound();
    return link;
  }
  #dropLink(link: Link): void { this.links.splice(this.links.indexOf(link), 1); }
  #makeLink(sender: string, deviceId: string, ws: string, b: Record<string, unknown>) {
    const action = b.action as Action, email = String(b.recipient_email), correlation = String(b.correlation_id);
    const shown = personRuleStatement({ person: inviteeLabel(email), workspace: workspaceLabel(this.workspaces.get(ws)!), direction: "send",
      actions: [action], draftBranch: false });
    this.#consumeSigned(deviceId, b.signed, [shown], personSubject(ws, inviteePerson(email), "send"),
      this.#itemOf("send", correlation, { action, digest: String(b.payload_digest), bytes: Number(b.payload_bytes) }), "once");
    const link: Link = { id: `hi_${randomBytes(8).toString("hex")}`, ws, sender, sender_device: deviceId, email, correlation, action,
      summary: String(b.summary), digest: String(b.payload_digest), bytes: Number(b.payload_bytes), created_at: this.now(),
      expires_at: Number(b.expires_at), accepted: false };
    this.links.push(link);
    const token = randomBytes(32).toString("base64url");
    return { id: link.id, invite_id: `inv_${link.id}`, workspace_id: ws, correlation_id: correlation, action, summary: link.summary,
      payload_digest: link.digest, payload_bytes: link.bytes, expires_at: link.expires_at, created_at: link.created_at, token, path: `/app/h/${token}` };
  }
  /** An answer turns the link into a request: accepted, or already denied, which is how the sender hears of a decline. */
  #answerLink(user: string, id: string, decision: "accept" | "decline"): void {
    const link = this.#link(l => l.id === id);
    if (link.accepted) throw new Refuse(409, "invite_used", "This handoff invite has already been used.");
    if (link.expires_at <= this.now()) throw new Refuse(409, "invite_expired", "This handoff invite has expired.");
    if (this.users.get(user)!.email !== link.email) throw new Refuse(403, "email_mismatch", "This handoff invite is for a different email address.");
    const h: Handoff = {
      id: `ho_${randomBytes(8).toString("hex")}`, ws: link.ws, sender: link.sender, recipient: user, sender_device: link.sender_device,
      correlation: link.correlation, action: link.action, summary: decision === "decline" ? "" : link.summary, digest: link.digest, bytes: link.bytes, reply_to: null,
      state: "pending_consent", held: false, held_sender: false, held_recipient: false, sender_authority: "once", sender_rule: null,
      recipient_authority: null, recipient_rule: null, draft_branch: false, payload: null, seq: this.#next(), created_at: this.now(),
      expires_at: link.expires_at, grant: null,
    };
    this.handoffs.push(h);
    if (decision === "decline") { this.#dropLink(link); this.#close(h, "denied"); return; }
    link.accepted = true;
    this.workspaces.get(link.ws)!.members.add(user);
    this.#account(link.ws, user).opted_in = true;
    this.#issueGrant(h, "browser", null);
  }
  #decide(by: { via: "browser"; user: string } | { via: "device"; user: string; device: string; signed: unknown }, ws: string, id: string, decision: string) {
    if (by.via === "browser" && !this.workspaces.get(ws)?.members.has(by.user)) throw notFound();
    const h = this.#get(ws, id), user = by.user;
    const sender = h.sender === user, recipient = h.recipient === user;
    const wrong = (): Refuse => new Refuse(409, "relay_conflict", "This request is no longer waiting for that.");
    if (!sender && !recipient) throw notFound();
    if (!OPEN.includes(h.state) || this.#expired(h)) throw wrong();
    if (decision === "withdraw" || decision === "deny") {
      if (decision === "withdraw" ? !sender : !recipient) throw notFound();
      this.#close(h, decision === "withdraw" ? "withdrawn" : "denied");
      return this.#view(h, user);
    }
    const peer = sender ? h.recipient : h.sender, direction: Direction = sender ? "send" : "receive";
    const person = (purpose: "accept" | "release"): void => {
      if (by.via === "browser") return;
      if (by.signed === undefined) throw new Refuse(403, "relay_needs_person", "Only the person can do this: in a browser signed in recently, or in the approval window on their computer.");
      const { key_id: keyId } = this.#consumeSigned(by.device, by.signed, this.#onceStatements(ws, peer, direction, h.action), personSubject(ws, peer, direction),
        this.#itemOf(purpose, h.id, h), "once");
      this.#noteOnce(h.id, user, keyId);
    };
    if (decision === "release") {
      // Releasing lifts only this person's hold. The request stays held while the other person's hold stands.
      if (!h.held || !(sender ? h.held_sender : h.held_recipient)) throw wrong();
      person("release");
      if (sender) h.held_sender = false; else h.held_recipient = false;
      h.held = h.held_sender || h.held_recipient; h.seq = this.#next();
      if (!h.held && h.state === "pending_consent" && !this.#deliverable(h)) {
        if (recipient) this.#issueGrant(h, by.via, null); else this.#acceptUnderRule(h);
      }
      return this.#view(h, user);
    }
    if (decision !== "accept") throw new Refuse(400, "bad_request", "Those relay fields are not valid.");
    if (!recipient) throw notFound();
    if (h.state !== "pending_consent") throw wrong();
    const blocked = this.#deliverable(h);
    if (blocked) throw blocked;
    person("accept");
    this.#issueGrant(h, by.via, null);
    return this.#view(h, user);
  }
  #recipientAgrees(h: Handoff): boolean {
    if (h.recipient_authority === "rule") return !!this.#liveRule(h.ws, h.recipient, h.sender, "receive")?.actions.includes(h.action);
    return h.recipient_authority !== null;
  }
  #upload(user: string, deviceId: string, ws: string, id: string, b: Record<string, unknown>) {
    const h = this.#get(ws, id);
    const gone = (): Refuse => new Refuse(409, "grant_void", "This request can no longer be delivered.");
    if (h.sender !== user || h.sender_device !== deviceId) throw notFound();
    if (h.state !== "accepted" || this.#expired(h)) throw gone();
    const blocked = this.#deliverable(h);
    if (blocked) throw blocked;
    if (!this.#recipientAgrees(h)) throw gone();
    const payload = String(b.payload);
    if (b.digest !== h.digest || b.bytes !== h.bytes || Buffer.byteLength(payload, "utf8") !== h.bytes || sha256(payload) !== h.digest) {
      throw new Refuse(400, "bad_request", "The bytes do not match the digest and length this request was approved for.");
    }
    const g = h.grant;
    if (!g || g.id !== b.grant_id || g.consumed || g.voided || g.sender_revision !== this.#account(ws, h.sender).revision ||
        g.recipient_revision !== this.#account(ws, h.recipient).revision) throw gone();
    g.consumed = true; h.state = "deliverable"; h.payload = payload; h.seq = this.#next();
    return this.#view(h, user);
  }
  #claim(user: string, ws: string, id: string) {
    const h = this.#get(ws, id);
    if (h.recipient !== user) throw notFound();
    if (h.state !== "deliverable" || this.#expired(h)) throw new Refuse(409, "relay_conflict", "This request is no longer waiting for that.");
    const blocked = this.#deliverable(h);
    if (blocked) throw blocked;
    if (!this.#recipientAgrees(h) || !h.grant?.consumed || h.grant.voided || h.payload === null) throw new Refuse(409, "grant_void", "This request can no longer be delivered.");
    const body = h.payload;
    h.state = "claimed"; h.payload = null; h.seq = this.#next();
    return { ...this.#view(h, user), payload: this.tamper ? this.tamper(body) : body };
  }
  #poll(user: string, deviceId: string, cursor: number) {
    for (const h of this.handoffs) {
      if ((h.sender === user || h.recipient === user) && this.#expired(h)) { if (h.grant) h.grant.voided = true; h.state = "expired"; h.payload = null; h.seq = this.#next(); }
    }
    const mine = this.devices.get(deviceId)!.workspaces;
    const rows = this.handoffs.filter(h => mine.has(h.ws) && this.workspaces.get(h.ws)!.members.has(user) && (h.sender === user || h.recipient === user) && h.seq > cursor)
      .sort((a, b) => a.seq - b.seq).slice(0, 50);
    return { cursor: rows.length ? rows[rows.length - 1].seq : cursor, requests: rows.map(h => this.#view(h, user)) };
  }
}

const ok = (json: unknown): Answer => ({ status: 200, json: JSON.parse(JSON.stringify(json)) as unknown });
const ruleView = (r: Rule) => ({ id: r.id, workspace_id: r.ws, person_id: r.peer, direction: r.direction, actions: r.actions,
  draft_branch: r.draft_branch, source: r.source, created_at: r.created_at });

// Sending, uploading, claiming, inbox/outbox management, harness handoff, and local relay status.
import { randomBytes } from "node:crypto";
import { untrusted } from "../../untrusted.ts";
import { sha256Hex } from "../grants.ts";
import { readExactBlob, storeExactBlob, updateTransferOutcome } from "../receipts.ts";
import { redactForEgress } from "../redact.ts";
import { MAX_RELAY_BYTES, MAX_SUMMARY_CHARS, RELAY_ACTIONS } from "../relay-client.ts";
import type { RelayItem } from "../relay-client.ts";
import { consumeOnceRule, currentEnrollment, ruleStillValid } from "../rules.ts";
import { relayItem } from "../statement.ts";
import { v3Tx } from "../store.ts";
import { V3Refusal } from "../types.ts";
import type { RuleRecord, SignedDecision } from "../types.ts";
import {
  askPersonRule, directory, ensureApprovalKey, linkOf, personRules, reconcileRules, registerRule, resolvePerson,
  resolveWorkspace, signedOf, standingRule, workspaceLabel,
} from "./rules.ts";
import {
  ASK_AGAIN_MS, BROWSER_RULE, HELD_BY_ME, HELD_BY_THEM, INLINE_BODY_BYTES, IN_SQL, MAX_UPLOAD_ATTEMPTS, NOT_HELD,
  OUT_SQL, REQUEST_LIFETIME_MS, conversationOf, fromServer, grantAndRecord, holdOf, inEntry, inRow, isAuthStopped,
  outEntry, outRow, refusal, sentence, setIn, setOut,
  type InRow, type InState, type InboxEntry, type OutRow, type OutState, type OutboxEntry, type Relay,
  type RelayStatus, type RequestBody, type SendRequest, type SendResult, type SessionRef, type WaitingNotice,
} from "./wire.ts";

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
export function noteSent(relay: Relay, item: RelayItem): OutRow | null {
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
export async function upload(relay: Relay, id: string): Promise<"sent" | "refused" | "unknown" | "skipped"> {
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

function keepInbound(relay: Relay, item: RelayItem, state: InState, label: string): InRow {
  const { db, cfg } = relay.rt;
  v3Tx(db, () => {
    db.prepare(`INSERT INTO v3_inbox(id, workspace, sender, action, summary, sha256, byte_length, reply_to, received_at, surfaced_at, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(id) DO NOTHING`)
      .run(item.id, item.workspace_id, item.person.id, item.action, item.summary, item.digest, item.bytes, item.reply_to, cfg.now(), state);
    db.prepare(`INSERT INTO v3_relay_in(id, rule_id, sender_label, workspace_label, draft_branch, expires_at) VALUES (?, NULL, ?, ?, 0, ?)
      ON CONFLICT(id) DO NOTHING`).run(item.id, item.person.label, label, item.expires_at);
    return true;
  }, false);
  return inRow(relay, item.id)!;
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
    rt.notifyOnce("relay-approval-key", "Align", `A request from ${person.name} is waiting. Run \`align on\` to register this Mac's approval key, then answer it.`);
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
export async function claim(relay: Relay, row: InRow): Promise<boolean> {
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

const IN_STATES: Record<RelayItem["state"], InState> = {
  pending_consent: "waiting", accepted: "accepted", deliverable: "ready", claimed: "elsewhere", denied: "denied", withdrawn: "withdrawn", expired: "expired",
};

/** Record what the server says about a request addressed to this person, and act on it. */
export async function noteReceived(relay: Relay, item: RelayItem, options: { ask: boolean; background?: boolean }): Promise<{ claimed: boolean; asked: boolean }> {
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

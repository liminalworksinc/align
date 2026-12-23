// Sending, uploading, claiming, inbox/outbox management, harness handoff, and local relay status.
import { randomBytes } from "node:crypto";
import { untrusted } from "../../untrusted.ts";
import { sha256Hex } from "../grants.ts";
import { readExactBlob, storeExactBlob, updateTransferOutcome } from "../receipts.ts";
import { redactForEgress } from "../redact.ts";
import { MAX_RELAY_BYTES, MAX_SUMMARY_CHARS, RELAY_ACTIONS } from "../relay-client.ts";
import type { RelayItem, RelayRefused } from "../relay-client.ts";
import { consumeOnceRule, currentEnrollment, ruleStillValid } from "../rules.ts";
import { relayMeta, v3Tx } from "../store.ts";
import { V3Refusal } from "../types.ts";
import type { RelayAction, RuleRecord, SignedDecision } from "../types.ts";
import {
  askPersonRule, authorityFor, directory, linkOf, personRules, reconcileRules, registerRule, resolvePerson,
  resolveWorkspace, signedOf, standingRule, workspaceLabel,
} from "./rules.ts";
import {
  ASK_AGAIN_MS, BROWSER_RULE, HELD_BY_ME, HELD_BY_THEM, INLINE_BODY_BYTES, IN_RANK, IN_SQL, MAX_UPLOAD_ATTEMPTS,
  OPEN_IN, OPEN_OUT, OUT_RANK, OUT_SQL, REQUEST_LIFETIME_MS, allMarked, conversationOf, fromServer, giveBackLease, grantAndRecord,
  holdOf, inEntry, inRow, isAuthStopped, isLink, mark, markOf, outEntry, outRow, personArg, refusal, sentence, setIn, setOut, takeLease,
  type InRow, type InState, type InboxEntry, type OutRow, type OutState, type OutboxEntry, type Relay,
  type RelayStatus, type RequestBody, type SendRequest, type SendResult, type SessionRef, type WaitingNotice,
} from "./wire.ts";

// ---- Sending ---------------------------------------------------------------------------------------------------

const SUMMARY_SEEN = "The other person and the Align server see this summary before the request is accepted.";
const SUMMARY_MISSING = "Next time pass a summary: one line that says what the request is about and gives away nothing private.";

function oneLine(text: string): string {
  return text.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
}

const SUMMARY_KINDS: Record<RelayAction, string> = { message: "A message", review: "A review request", change: "A change request" };

/** The summary for a request whose author gave none: its kind and its size, and no word of its text. */
function neutralSummary(action: RelayAction, bytes: number): string {
  return `${SUMMARY_KINDS[action]}, ${bytes < 1024 ? `${bytes} bytes` : `${Math.ceil(bytes / 1024)} KB`}. No summary was given.`;
}

/**
 * The summary that goes with a proposal. The server and the other person see it before anyone accepts, so it is never
 * taken from the text: a request without a summary, or whose summary is its whole text, gets a neutral one.
 */
function summaryFor(given: string | undefined, body: string, action: RelayAction, bytes: number): { readonly text: string; readonly given: boolean } {
  const line = oneLine(redactForEgress(given ?? "").text);
  if (line.length === 0 || line === oneLine(body)) return { text: neutralSummary(action, bytes), given: false };
  return { text: shortened(line), given: true };
}

function shortened(line: string): string {
  if (line.length <= MAX_SUMMARY_CHARS) return line;
  // The cut counts UTF-16 units and may fall inside a character, which the server refuses. Such a half is dropped.
  let cut = line.slice(0, MAX_SUMMARY_CHARS - 3);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}...`;
}

/**
 * Send a request to a person. Drafts and redacts it here, shows one window the first time for that person, and after
 * that sends with none. Throws V3Refusal with what happened and the one next step.
 */
export async function send(relay: Relay, request: SendRequest): Promise<SendResult> {
  const { rt, client } = relay;
  const { cfg, db } = rt;
  const before = rt.stopped();
  if (before) throw refusal(before);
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
  const summarized = summaryFor(request.summary, safe.text, request.action, bytes.byteLength);
  const summary = summarized.text;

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
    const registered = await registerRule(relay, rule.id, true);
    if (!registered.ok) {
      if (registered.code !== "decision_invalid" && registered.code !== "decision_used") stop("failed", fromServer(relay, registered, workspaceId));
      // A lookup that failed after decision_used keeps the rule: it may be on the server. Ask the server again later.
      if (ruleStillValid(db, rule.id)) stop("failed", fromServer(relay, { ...registered, status: 0 }, workspaceId));
      rule = null;
    }
  }
  const browserSend = !rule && dir.rules.some(r =>
    r.source === "browser" && r.person_id === person.id && r.direction === "send" && r.actions.includes(request.action));
  let ruleId: string | null = rule ? rule.id : browserSend ? BROWSER_RULE : null;
  if (!ruleId) {
    if (!dir.approval_key.registered) {
      // A new code is asked for only by `align on`. Asking here on every send would void the code the person is
      // confirming in the browser right now, and use up the server's hourly allowance.
      stop("failed", refusal("relay_refused", "This computer's approval key is not registered with your Align account yet.",
        "Run `align on` and confirm the key in the browser, then ask again."));
    }
    firstUse = true;
    // What is signed names this request: its id, its kind and its exact bytes. "Allow once" is good for nothing else.
    const made = await askPersonRule(relay, {
      workspace: dir.workspace, person, direction: "send", draftBranch: false, choices: ["always", "once"],
      about: { purpose: "send", id, action: request.action, digest, bytes: bytes.byteLength, summary, text: safe.text },
    });
    if (typeof made === "string") return stop(made === "decision_cancelled" ? "cancelled" : "failed", refusal(made));
    rule = made;
    ruleId = made.id;
    if (made.scope === "always") {
      const registered = await registerRule(relay, made.id, true);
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
  const stopped = rt.stopped();
  if (stopped) stop("failed", refusal(stopped));
  if (!storeExactBlob(cfg.home, digest, bytes)) stop("failed", refusal("record_failed"));
  db.prepare("UPDATE v3_relay_out SET rule_id = ? WHERE id = ?").run(ruleId, id);

  // The proposal: who, to whom, what kind, a digest, a size, a summary and a deadline. No bytes.
  const proposal = {
    workspace_id: workspaceId, correlation_id: id, recipient_id: person.id, action: request.action, expires_at: expiresAt, digest,
    bytes: bytes.byteLength, summary, ...(replyTo ? { reply_to: replyTo } : {}), ...(once ? { signed: once } : {}),
  };
  const unanswered = (r: RelayRefused): boolean =>
    r.status === 0 || r.code === "bad_answer" || (r.status >= 500 && r.code !== "relay_schema_unavailable");
  let proposed = await client.propose(proposal);
  // A try with no answer may have made the request on the server all the same.
  const lostOnce = !proposed.ok && unanswered(proposed);
  // The same id is safe to present again: the server answers with the request it already has.
  if (!proposed.ok && (proposed.status === 0 || proposed.status >= 500) && proposed.code !== "paused") {
    const stoppedNow = rt.stopped();
    if (stoppedNow) {
      if (lostOnce && !outRow(relay, id)?.remote_id) mark(relay, "propose", id, workspaceId);
      return stop("failed", refusal(stoppedNow));
    }
    if (!once && ruleId !== BROWSER_RULE && !ruleStillValid(db, ruleId)) {
      if (lostOnce && !outRow(relay, id)?.remote_id) mark(relay, "propose", id, workspaceId);
      return stop("failed", refusal("authority_ended"));
    }
    proposed = await client.propose(proposal);
  }
  if (!proposed.ok && (lostOnce || unanswered(proposed))) {
    // The daemon's poll may have found the request meanwhile, by this computer's id for it, and moved it on. Then it
    // was sent, and that is what the person is told.
    const known = outRow(relay, id);
    if (!known?.remote_id) {
      // Otherwise the server may have it anyway. If it does, the next pass finds it by this computer's id for it and
      // withdraws it: the person was told it was not sent.
      mark(relay, "propose", id, workspaceId);
      return stop("failed", refusal("relay_unavailable", "The Align server did not answer, so the request may not have been sent.",
        "Align withdraws it if it did reach the server. Check the network and `align status`, then ask again."));
    }
  } else if (!proposed.ok) return stop("failed", fromServer(relay, proposed, workspaceId));
  else {
    noteSent(relay, proposed.value);
    if (proposed.value.state === "accepted" && proposed.value.grant_id) await upload(relay, id);
  }

  const row = outRow(relay, id)!;
  const entry = outEntry(row);
  return {
    request_id: id, state: row.state, to: person.label, workspace: dir.workspace.label, action: request.action, bytes: bytes.byteLength,
    secrets_removed: safe.count, first_use: firstUse, expires_at: expiresAt, note: entry.note,
    summary, summary_note: summarized.given ? SUMMARY_SEEN : `${SUMMARY_SEEN} ${SUMMARY_MISSING}`,
  };
}

/** Record what the server says about a request this computer sent. Ignores anything that is not this computer's. */
export function noteSent(relay: Relay, item: RelayItem): OutRow | null {
  if (item.role !== "sender" || !item.correlation_id) return null;
  const row = outRow(relay, item.correlation_id);
  if (!row || row.workspace !== item.workspace_id || (row.remote_id !== null && row.remote_id !== item.id)) return null;
  // The server must be describing the request that was approved here.
  if (item.digest !== row.sha256 || item.bytes !== row.byte_length || item.action !== row.action) return null;
  if (row.recipient.startsWith("invite:")) {
    const invitedEmail = row.recipient.slice("invite:".length).trim().toLowerCase();
    const peerEmail = item.person.email?.trim().toLowerCase();
    // Require exact match on the server's verified account email column (never parse display labels).
    if (!peerEmail || peerEmail !== invitedEmail) return null;
    relay.rt.db.prepare("UPDATE v3_outbox SET recipient = ? WHERE id = ?").run(item.person.id, row.id);
    relay.rt.db.prepare("UPDATE v3_relay_out SET recipient_label = ? WHERE id = ?").run(item.person.label, row.id);
  } else if (item.person.id !== row.recipient) {
    return null;
  }
  const arrived = item.state === "deliverable" || item.state === "claimed";
  // A proposal whose answers were lost did reach the server. Its id there is kept so the next step can withdraw it.
  // Once its bytes are on the server it was sent after all, and is recorded as below.
  if (row.state === "failed" && row.remote_id === null && markOf(relay, "propose", row.id) !== null) {
    if (item.state === "pending_consent" || item.state === "accepted") {
      relay.rt.db.prepare("UPDATE v3_outbox SET remote_id = ? WHERE id = ?").run(item.id, row.id);
      return null;
    }
    mark(relay, "propose", row.id, null);
  }
  // A request this computer gave up on is left alone, unless the server has its bytes: then an upload did arrive and
  // only its answer was lost, and the record says so.
  if (row.state === "cancelled" || (row.state === "failed" && !arrived)) return null;
  // An answer read before something this computer already did (an upload, a withdrawal, the other process's work)
  // never moves the request back. Acting on it would upload again and then withdraw a request that had arrived.
  if (row.state !== "failed" && OUT_RANK[item.state] < OUT_RANK[row.state]) return null;
  const grant = item.state === "accepted" ? item.grant_id ?? null : null;
  // Hearing again that it ended does not take away what is known here about why.
  setOut(relay, row.id, item.state, { remote: item.id, grant, held: holdOf(item), ...(OUT_RANK[row.state] === 4 && item.state === row.state ? {} : { note: null }) });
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
  if (rt.stopped()) return "skipped";
  // The lease spans processes: the CLI and the daemon may both be about to upload this request.
  const token = takeLease(relay, lock);
  if (!token) return "skipped";
  try {
    // Read under the lease, so it reflects whatever another process finished before.
    const row = outRow(relay, id);
    if (!row || row.state !== "accepted" || row.held || !row.grant_id || !row.remote_id) return "skipped";
    // The try before this one got no answer, so its bytes may be on the server already.
    const unanswered = row.transfer_id !== null && (db.prepare("SELECT outcome FROM v3_transfers WHERE id = ?")
      .get(row.transfer_id) as { outcome: string } | undefined)?.outcome === "unknown";
    // A try already arrived: the server has the bytes, whatever this row says.
    const delivered = (db.prepare(`SELECT COUNT(*) AS n FROM v3_transfers WHERE conversation_id = ? AND direction = 'to_relay' AND outcome = 'sent'`)
      .get(conversationOf(id)) as { n: number }).n > 0;
    const end = async (note: string): Promise<"refused"> => {
      await client.decide(row.workspace, row.remote_id!, "withdraw");
      setOut(relay, id, "withdrawn", { note, grant: null });
      return "refused";
    };
    // An invite by email address is approved on this computer, never in a browser. Only `align ask` records "cli".
    const unasked = row.rule_id === BROWSER_RULE && row.harness === "cli";
    const ruleId = !row.rule_id || unasked ? null
      : row.rule_id === BROWSER_RULE ? BROWSER_RULE
      : authorityFor(relay, row.rule_id, row.workspace, row.recipient, "send", row.action);
    if (!ruleId) {
      return await end("Your approval for this person ended before the request was delivered, so it was withdrawn.");
    }
    const bytes = readExactBlob(cfg.home, row.sha256);
    if (!bytes || bytes.byteLength !== row.byte_length) return await end("The draft is no longer on this computer, so the request was withdrawn.");
    let transfer: number;
    try {
      transfer = grantAndRecord(relay, {
        ruleId, conversation: conversationOf(id), step: row.attempts, kind: "relay", audience: `relay:${row.workspace}:${row.recipient}`,
        direction: "to_relay", destination: `${row.recipient_label} in ${row.workspace_label}`, redactions: row.redactions, outcome: "unknown",
      }, bytes);
    } catch (error) {
      if (error instanceof V3Refusal && (error.code === "paused" || error.code === "v3_off")) return "skipped";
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
    if ((unanswered || delivered) && answer.status === 409) return "refused";
    return await end(`${sentence(answer.message)} The request was withdrawn.`);
  } finally {
    giveBackLease(relay, lock, token);
  }
}

/** The server's own list says a link is gone: it was answered, withdrawn or removed, or it ran out. */
async function linkGone(relay: Relay, row: OutRow): Promise<boolean> {
  const listed = await relay.client.openLinks(row.workspace);
  return listed.ok && !listed.value.includes(row.session);
}

async function withdrawLink(relay: Relay, row: OutRow): Promise<void> {
  const answer = await relay.client.withdrawLink(row.workspace, row.session);
  if (answer.ok) return setOut(relay, row.id, "withdrawn", { note: "Withdrawn. The link no longer works." });
  if (answer.status === 404 && await linkGone(relay, row)) {
    return setOut(relay, row.id, "withdrawn", { note: "The link had already ended. It no longer works." });
  }
  if (answer.code === "relay_conflict") {
    throw refusal("relay_refused", "The link was already accepted, and its request has arrived or ended, so it cannot be taken back.",
      "`align inbox` says where it stands.");
  }
  if (answer.status === 405) {
    throw refusal("relay_refused", `This Align server cannot take a link back yet. The link works until ${new Date(row.expires_at).toISOString().slice(0, 16)}Z.`,
      `A workspace owner can end it sooner: ${relay.options.server.replace(/\/+$/, "")}/app/w/${row.workspace}/people lists it as an invite for ${row.recipient_label}.`);
  }
  if (answer.status === 0 || answer.status >= 500 || answer.code === "bad_answer") {
    throw refusal("relay_unavailable", "The Align server did not confirm it, so the link may still work.",
      `Check the network and \`align status\`, then run \`align withdraw ${row.id}\` again.`);
  }
  throw fromServer(relay, answer, row.workspace);
}

/** Links made here that the server no longer lists. Asked before a poll is read: see endLinks. */
export async function missingLinks(relay: Relay): Promise<ReadonlySet<string>> {
  const waiting = waitingLinks(relay), gone = new Set<string>();
  for (const workspace of new Set(waiting.map(row => row.workspace))) {
    const listed = await relay.client.openLinks(workspace);
    if (!listed.ok) continue; // An older server has no such list. Its links still end here when their time is up.
    for (const row of waiting) if (row.workspace === workspace && !listed.value.includes(row.session)) gone.add(row.id);
  }
  return gone;
}

/**
 * After everything the server had to say was read. A link that was accepted or declined is a request by now. One that
 * is still unanswered and was missing before that has been withdrawn in the browser or removed by an owner.
 */
export function endLinks(relay: Relay, missing: ReadonlySet<string>): void {
  const CLOCKS_DIFFER_MS = 5 * 60_000;
  for (const row of waitingLinks(relay)) {
    const left = row.expires_at - relay.rt.cfg.now();
    if (left <= 0 || (missing.has(row.id) && left < CLOCKS_DIFFER_MS)) {
      setOut(relay, row.id, "expired", { note: "Nobody accepted the link in time. It no longer works." });
    } else if (missing.has(row.id)) {
      setOut(relay, row.id, "withdrawn", { note: "The link was ended in the browser. It no longer works." });
    }
  }
}

const waitingLinks = (relay: Relay): OutRow[] =>
  (relay.rt.db.prepare(`${OUT_SQL} WHERE o.state = 'pending_consent' AND o.remote_id IS NULL`).all() as unknown as OutRow[]).filter(isLink);

/** Take back a request this computer sent, while it has not been delivered. */
export async function withdraw(relay: Relay, requestId: string): Promise<OutboxEntry> {
  const row = outRow(relay, requestId);
  if (!row) throw refusal("relay_refused", "There is no sent request with that id.", "Check the id, then ask again.");
  if (isLink(row)) await withdrawLink(relay, row);
  else if (row.state === "draft") setOut(relay, row.id, "cancelled");
  else if (row.remote_id && OPEN_OUT.includes(row.state)) {
    const answer = await relay.client.decide(row.workspace, row.remote_id, "withdraw");
    if (answer.ok) setOut(relay, row.id, answer.value.state, { grant: null, note: null });
    else if (answer.code !== "relay_conflict") throw fromServer(relay, answer, row.workspace);
    else await readStanding(relay); // It is over. How it ended is in the server's own list.
  }
  const entry = outEntry(outRow(relay, requestId)!);
  if (entry.state === "claimed") throw refusal("relay_refused", "The request already arrived on their computer, so it cannot be taken back.", "Ask them not to use it.");
  if (OPEN_OUT.includes(entry.state)) throw refusal("relay_refused", "The request has arrived or ended, so it cannot be taken back.", "`align inbox` says where it stands.");
  return entry;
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
 * The window for a request waiting on this person: Always or Allow once. `Always` becomes a standing rule on the
 * server, which accepts this request and later ones. `Allow once` accepts this request only. A window that was closed
 * or cancelled, by the person or by the system, and a failed Touch ID all look the same from here, so none of them
 * answers the request: it stays waiting, and no window comes back by itself. Only `align decline` declines it.
 * Anything else that kept the request from being answered comes back as a refusal, for whoever asked at a terminal.
 */
async function askToReceive(relay: Relay, row: InRow): Promise<"accepted" | "left" | V3Refusal> {
  const { rt, client } = relay;
  const { db, cfg } = rt;
  if (rt.stopped() || !currentEnrollment(db)) return "left";
  // Set before the first wait. Another first request from the same sender in the same poll batch is looked at while
  // the directory is read, and this is what tells it a window about that sender is already on its way.
  db.prepare("UPDATE v3_relay_in SET asked_at = ? WHERE id = ?").run(cfg.now(), row.id);
  // A window that could not be shown was never asked, and is still owed: a later pass shows it (askOwed).
  const owed = (why: V3Refusal): V3Refusal => {
    db.prepare("UPDATE v3_relay_in SET asked_at = NULL WHERE id = ?").run(row.id);
    mark(relay, "ask", row.id, "1");
    return why;
  };
  // The names in the window come from the server's own records, fetched now, never from the request.
  const dir = await client.directory(row.workspace);
  if (!dir.ok) return owed(fromServer(relay, dir, row.workspace));
  const person = dir.value.people.find(p => p.id === row.sender);
  if (!person) return refusal("person_unknown", "The person who sent it is no longer in this workspace.", "Nothing needs doing.");
  if (!dir.value.approval_key.registered) {
    rt.notifyOnce("relay-approval-key", "Align", `A request from ${person.name} is waiting. Run \`align on\` to register this computer's approval key, then answer it.`);
    return owed(refusal("relay_refused", "This computer's approval key is not registered with your Align account yet.",
      `Run \`align on\` and confirm the key in the browser, then run \`align approve ${row.id}\`.`));
  }
  mark(relay, "ask", row.id, null);
  const made = await askPersonRule(relay, {
    workspace: dir.value.workspace, person, direction: "receive", draftBranch: false, choices: ["always", "once"],
    about: { purpose: "accept", id: row.id, action: row.action, digest: row.sha256, bytes: row.byte_length },
  });
  if (made === "decision_cancelled") {
    await readStanding(relay);
    if (inRow(relay, row.id)?.state === "waiting") {
      rt.notifyOnce(`relay-still-waiting:${row.id}`, "Align", `The request from ${person.name} is still waiting. ` +
        `Run \`align approve ${row.id}\` to answer it, or \`align decline ${row.id}\` to decline it.`);
    }
    return "left";
  }
  if (typeof made === "string") return notTaken(relay, row.id, refusal(made));
  // The person said yes, and it did not take. They are told why.
  const unanswered = async (why: V3Refusal): Promise<V3Refusal> => {
    const told = await notTaken(relay, row.id, why);
    rt.notifyOnce(`relay-not-accepted:${row.id}`, "Align", `Your approval of the request from ${person.name} did not take. ${told.message} ${told.next}`);
    return told;
  };
  if (made.scope === "always") {
    const registered = await registerRule(relay, made.id, true);
    if (!registered.ok) {
      const why = fromServer(relay, registered, row.workspace);
      if (!linkOf(relay, made.id)) return unanswered(why);
      // A rule still waiting to register is sent by the next pass, and it answers this request then.
      return new V3Refusal(why.code, why.message, "Your permission is saved on this computer, and Align sends it to the server again while it runs.");
    }
    if (registered.accepted.includes(row.id)) {
      db.prepare("UPDATE v3_relay_in SET rule_id = ? WHERE id = ?").run(made.id, row.id);
      setIn(relay, row.id, "accepted");
      return "accepted";
    }
    // Held, answered on another computer, or over by now: the server says which.
    await readStanding(relay);
    const now = inEntry(inRow(relay, row.id)!);
    return IN_RANK[now.state] < 4 || now.state === "received" ? "accepted"
      : refusal("relay_refused", NOT_WAITING, `${now.note} Your permission is saved for later requests.`);
  }
  const signed = signedOf(relay, made.id);
  if (!signed || !consumeOnceRule(db, made.id, cfg.now())) return unanswered(refusal("decision_consumed"));
  if (!dir.value.account.opted_in) {
    const on = await client.setAccount(row.workspace, { opted_in: true });
    if (!on.ok) return unanswered(fromServer(relay, on, row.workspace));
  }
  const answer = await client.decide(row.workspace, row.id, "accept", signed);
  if (!answer.ok) return unanswered(fromServer(relay, answer, row.workspace));
  db.prepare("UPDATE v3_relay_in SET rule_id = ? WHERE id = ?").run(made.id, row.id);
  setIn(relay, row.id, "accepted");
  return "accepted";
}

const NOT_WAITING = "The request no longer waits for an answer.";

/**
 * What to say when an answer to a request did not take. It may be over by now, or answered elsewhere, so the server is
 * asked, and `align approve` is named as the next step only while there may be something left to answer.
 */
async function notTaken(relay: Relay, id: string, why: V3Refusal): Promise<V3Refusal> {
  const stopped = relay.rt.stopped(), asked = !stopped && await readStanding(relay);
  const { state, note } = inEntry(inRow(relay, id)!);
  if (state !== "waiting") return refusal("relay_refused", NOT_WAITING, note);
  return new V3Refusal(why.code, why.message, asked ? `The request is still waiting: run \`align approve ${id}\` to answer it.`
    : stopped ? `Run \`align ${stopped === "paused" ? "resume" : "on"}\`, then \`align approve ${id}\` if the request is still waiting.`
      : `Align could not check whether the request is still waiting. Run \`align approve ${id}\` again later.`);
}

/** True when a window about this sender was shown recently and went unanswered. */
export function askedLately(relay: Relay, row: InRow): boolean {
  const last = relay.rt.db.prepare(`SELECT MAX(r.asked_at) AS at FROM v3_relay_in r JOIN v3_inbox i ON i.id = r.id
    WHERE i.workspace = ? AND i.sender = ? AND r.id <> ?`).get(row.workspace, row.sender, row.id) as { at: number | null };
  return last.at !== null && relay.rt.cfg.now() - last.at < ASK_AGAIN_MS;
}

/** Take the bytes of a deliverable request, check them, store them, record the transfer and tell whoever listens. */
export async function claim(relay: Relay, given: InRow): Promise<boolean> {
  const { rt, client } = relay;
  const { cfg, db } = rt;
  const lock = `in:${given.id}`;
  if (rt.stopped()) return false;
  // The lease spans processes: the CLI and the daemon may both be about to claim this request.
  const token = takeLease(relay, lock);
  if (!token) return false;
  try {
    // Read under the lease: another process may have taken it already.
    const row = inRow(relay, given.id);
    if (!row || row.state !== "ready" || row.held) return false;
    const standing = standingRule(relay, row.workspace, row.sender, "receive");
    const covering = standing && standing.binding.actions.includes(row.action) ? standing : null;
    const ruleId = covering?.rule.id ?? (row.rule_id && ruleStillValid(db, row.rule_id) ? row.rule_id : BROWSER_RULE);
    const answer = await client.claim(row.workspace, row.id);
    if (!answer.ok) {
      if (isAuthStopped(answer.code)) return false;
      // No answer: the server hands the bytes over once and keeps no copy, so they may now be nowhere. That is
      // remembered, and the next answer about this request settles it.
      if (answer.status === 0 || answer.status >= 500 || answer.code === "bad_answer") { mark(relay, "claim", row.id, "1"); return false; }
      // No longer deliverable (taken, by this computer with the answer lost or by another of this person's, or ended
      // some other way), or the relay is off for now. A refusal does not say which. The server's next answer does
      // (noteReceived), so the row is left as it is.
      if (answer.code === "relay_held" || answer.code === "relay_conflict" || answer.status === 404) return false;
      setIn(relay, row.id, "failed", { note: sentence(answer.message) });
      return false;
    }
    mark(relay, "claim", row.id, null);
    const bytes = Buffer.from(answer.value.payload, "utf8");
    // The bytes must be the ones both people agreed to: the digest and length recorded before they arrived.
    if (bytes.byteLength !== row.byte_length || sha256Hex(bytes) !== row.sha256 || answer.value.digest !== row.sha256) {
      setIn(relay, row.id, "failed");
      return false;
    }
    if (!storeExactBlob(cfg.home, row.sha256, bytes)) { setIn(relay, row.id, "failed", { note: "It arrived but could not be stored on this computer." }); return false; }
    try {
      grantAndRecord(relay, {
        ruleId, conversation: conversationOf(row.id), step: 0, kind: "relay", audience: `inbox:${row.workspace}:${row.sender}`,
        direction: "from_relay", destination: `${row.sender_label} in ${row.workspace_label}`, redactions: 0, outcome: "sent",
      }, bytes);
    } catch {
      setIn(relay, row.id, "failed", { note: "It arrived but Align could not write its record, so it was not kept." });
      return false;
    }
    // Auto-drafting runs code on this computer, so both the server's current rule (which may have been narrowed to
    // draft_branch: false in the browser) AND this computer's signed receive rule must allow it. What was allowed in
    // the browser alone is delivered undrafted, with a note that says which command asks for the approval here.
    const wanted = row.action === "change" && answer.value.draft_branch === true;
    const draft = wanted && covering?.binding.draftBranch === true;
    if (row.action === "change" && answer.value.draft_branch === false && covering?.binding.draftBranch === true) {
      const listed = await client.rules(row.workspace);
      if (listed.ok) reconcileRules(relay, row.workspace, listed.value);
    }
    db.prepare("UPDATE v3_relay_in SET rule_id = ?, draft_branch = ? WHERE id = ?").run(ruleId, +draft, row.id);
    db.prepare("UPDATE v3_inbox SET state = 'received', received_at = ? WHERE id = ?").run(cfg.now(), row.id);
    if (wanted && !draft) {
      leaveUndrafted(relay, row.id, `Not drafted yet. Drafts for this person need your approval on this computer: run \`align drafts ${personArg(row.sender_label)} on\`.`);
    }
    try { relay.options.onArrived?.(inEntry(inRow(relay, row.id)!)); } catch { /* A listener cannot undo a delivery. */ }
    if (draft) { lineUp(relay, row.id); startDrafts(relay); }
    return true;
  } finally {
    giveBackLease(relay, lock, token);
  }
}

/**
 * A "draft" mark says where a received change request stands on its way to a draft branch, until the result is on the
 * request: the time it was put aside, until `align drafts <person> on`; IN_LINE until its turn; or TRY and the number
 * of the try that was started. So neither a long line nor a service that stops loses one.
 */
const IN_LINE = "in line", TRY = "try ";
/** How many times in all a draft is started, when the service stops in the middle of it. */
const MAX_DRAFT_TRIES = 2;
/** The most change requests from one person that reach the draft step in any 24 hours. The rest are put aside. */
export const MAX_DRAFTS_PER_DAY = 12;

function lineUp(relay: Relay, id: string): void {
  mark(relay, "draft", id, IN_LINE);
  relay.rt.db.prepare("UPDATE v3_relay_in SET draft_branch = 1 WHERE id = ?").run(id);
  noteOnRequest(relay, id, "Waiting for its draft. Align makes drafts one at a time while its service runs.");
}

/** Leave a received change request undrafted until this person does what `note` says, and then `align drafts <person> on`. */
export function leaveUndrafted(relay: Relay, id: string, note: string): void {
  mark(relay, "draft", id, String(relay.rt.cfg.now()));
  noteOnRequest(relay, id, note);
}

/**
 * Put the requests from one person that were put aside in line for a draft again, or say on each of them why none can
 * be made yet. Returns how many there were.
 */
export function draftAgain(relay: Relay, workspace: string, person: string, notYet?: string): number {
  let count = 0;
  for (const { id, value } of allMarked(relay, "draft")) {
    const row = inRow(relay, id);
    if (row?.state !== "received") { mark(relay, "draft", id, null); continue; }
    if (row.workspace !== workspace || row.sender !== person || value === IN_LINE || value.startsWith(TRY)) continue;
    if (relay.rt.cfg.now() - Number(value) > REQUEST_LIFETIME_MS) {
      mark(relay, "draft", id, null);
      noteOnRequest(relay, id, "Not drafted. It arrived too long ago to be drafted by itself.");
      continue;
    }
    if (notYet) noteOnRequest(relay, id, notYet); else lineUp(relay, id);
    count++;
  }
  return count;
}

/**
 * Start the draft that is next in line, unless one is being made: each starts the one after it. Only the service makes
 * drafts, and only under a rule that still allows it when the request's turn comes. Never throws: the next pass looks
 * again.
 */
export function startDrafts(relay: Relay): void {
  const { live, options, rt } = relay;
  if (!options.makeDraft || live.draft || live.closed) return;
  try {
    if (rt.stopped()) return;
    const line = allMarked(relay, "draft").filter(m => m.value === IN_LINE || m.value.startsWith(TRY))
      .map(m => ({ ...m, row: inRow(relay, m.id) })).sort((a, b) => (a.row?.received_at ?? 0) - (b.row?.received_at ?? 0));
    for (const { id, value, row } of line) {
      if (row?.state !== "received") { mark(relay, "draft", id, null); continue; }
      const allowed = standingRule(relay, row.workspace, row.sender, "receive")?.binding;
      // No draft is being made now, so one that was started was cut off when the service stopped.
      const tries = value === IN_LINE ? 0 : Number(value.slice(TRY.length));
      const command = `Run \`align drafts ${personArg(row.sender_label)} on\``;
      const aside = !allowed?.draftBranch || !allowed.actions.includes(row.action) ? `drafts for this person are not allowed on this computer any more. ${command} to allow them.`
        : tries >= MAX_DRAFT_TRIES ? `Align stopped while it was being made, more than once. ${command} to try again.`
          : draftsSince(relay, row, rt.cfg.now() - 24 * 3_600_000) >= MAX_DRAFTS_PER_DAY
            ? `this person already sent ${MAX_DRAFTS_PER_DAY} change requests in the last day. ${command} later to have it drafted.` : null;
      if (aside !== null) { leaveUndrafted(relay, id, `No draft was made: ${aside}`); continue; }
      const started = `${TRY}${tries + 1}`;
      mark(relay, "draft", id, started);
      rt.db.prepare("UPDATE v3_relay_in SET drafted_at = ? WHERE id = ?").run(rt.cfg.now(), id);
      live.draft = Promise.resolve().then(() => options.makeDraft!(inEntry(row))).catch(() => {
        noteOnRequest(relay, id, "No draft was made: the change could not be finished.");
        return true;
      }).then(over => {
        live.draft = null;
        // One that was put aside, for a reason this person can change, has its own mark by now.
        if (over && markOf(relay, "draft", id) === started) mark(relay, "draft", id, null);
        startDrafts(relay);
      }).catch(() => { live.draft = null; });
      return;
    }
  } catch { /* The store could not be read or written. */ }
}

/**
 * A claim got no answer and the server no longer has the request: its bytes may have been handed over on the way and
 * lost. The person is told so, and that the sender can send it again. It is not a damaged delivery.
 */
function lostOnTheWay(relay: Relay, id: string): void {
  mark(relay, "claim", id, null);
  const row = inRow(relay, id);
  if (!row || row.state === "received") return;
  setIn(relay, id, "lost", { note: null });
  relay.rt.notifyOnce(`relay-lost:${id}`, "Align", `A request from ${row.sender_label} may have been lost on the way to this computer. Ask them to send it again.`);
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
  if (!stored) throw refusal("relay_refused", "That request is no longer stored on this computer.", "Ask the sender to send it again.");
  if (stored.byteLength > inlineLimit) return { entry: inEntry(row), text: null, untrusted: null, secrets_removed: 0 };
  const safe = redactForEgress(stored.toString("utf8"));
  const bytes = Buffer.from(safe.text, "utf8");
  const shown = db.prepare("SELECT COUNT(*) AS n FROM v3_transfers WHERE conversation_id = ? AND direction = 'to_harness'").get(conversationOf(row.id)) as { n: number };
  const ruleId = row.rule_id === null || row.rule_id === BROWSER_RULE ? BROWSER_RULE
    : authorityFor(relay, row.rule_id, row.workspace, row.sender, "receive", row.action) ?? row.rule_id;
  grantAndRecord(relay, {
    ruleId, conversation: conversationOf(row.id), step: shown.n + 1, kind: "return",
    audience: `harness:${who.harness}:${who.session}`, direction: "to_harness", destination: `harness:${who.harness}`, redactions: safe.count, outcome: "sent",
  }, bytes);
  db.prepare("UPDATE v3_inbox SET surfaced_at = COALESCE(surfaced_at, ?) WHERE id = ?").run(cfg.now(), row.id);
  return { entry: inEntry(inRow(relay, row.id)!), text: safe.text, untrusted: untrusted(`request from ${row.sender_label}`, safe.text), secrets_removed: safe.count };
}

/**
 * The stored text of one received request, redacted again here, without giving it to a harness session, and one line
 * that says what it is about. For work Align starts on its own under a rule that allows it, such as a draft branch.
 * Null when it is not stored.
 */
export function receivedText(relay: Relay, requestId: string): { readonly text: string; readonly title: string } | null {
  const row = inRow(relay, requestId);
  if (!row || row.state !== "received") return null;
  const stored = readExactBlob(relay.rt.cfg.home, row.sha256);
  if (!stored) return null;
  const { text } = redactForEgress(stored.toString("utf8"));
  const summary = oneLine(redactForEgress(row.summary).text);
  const first = text.split("\n").map(oneLine).find(line => line.length > 0) ?? "";
  return { text, title: summary === neutralSummary(row.action, row.byte_length) ? first : summary };
}

/**
 * One request in either direction as it is kept on this computer, for the person's own terminal: what the summary says
 * and, once it is here, the text. These are another person's words, so they are never printed where an agent reads.
 */
export function requestHere(relay: Relay, id: string): {
  readonly entry: InboxEntry | OutboxEntry; readonly title: string; readonly summary: string; readonly text: string | null;
} | null {
  const taken = inRow(relay, id), sent = taken ? null : outRow(relay, id), row = taken ?? sent;
  if (!row) return null;
  const stored = !taken || taken.state === "received" ? readExactBlob(relay.rt.cfg.home, row.sha256) : null;
  const other = taken ? `from ${taken.sender_label}` : `to ${sent!.recipient_label}`;
  return {
    entry: taken ? inEntry(taken) : outEntry(sent!), title: `${SUMMARY_KINDS[row.action]} ${other} in ${row.workspace_label}`,
    summary: oneLine(row.summary), text: stored?.toString("utf8") ?? null,
  };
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
    if (relay.rt.stopped()) return [];
    const rows = relay.rt.db.prepare(`${IN_SQL} WHERE i.state = 'received' AND i.surfaced_at IS NULL ORDER BY i.received_at, i.id LIMIT 20`).all() as unknown as InRow[];
    return rows.filter(row => !options.except || row.workspace !== options.except).map(row => ({
      request_id: row.id, from: row.sender_label, workspace: row.workspace_label, workspace_id: row.workspace, action: row.action, bytes: row.byte_length,
    }));
  } catch { return []; }
}

/** How many other requests from the sender of `row` reached the draft step since `since`. */
function draftsSince(relay: Relay, row: InRow, since: number): number {
  return (relay.rt.db.prepare(`SELECT COUNT(*) AS n FROM v3_relay_in r JOIN v3_inbox i ON i.id = r.id
    WHERE r.drafted_at > ? AND i.sender = ? AND i.workspace = ? AND r.id <> ?`).get(since, row.sender, row.workspace, row.id) as { n: number }).n;
}

/**
 * Requests that arrived and no harness session has seen yet, for the next tool result of this session. Each is given
 * once. A body over the inline limit comes without text: the inbox tool reads it. Never throws: a request that cannot
 * be given now stays unread.
 */
export function pendingForSession(relay: Relay, who: SessionRef, options: { workspaces?: readonly string[]; inlineBytes?: number } = {}): RequestBody[] {
  const { rt } = relay;
  if (rt.stopped()) return [];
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
  if (row.state === "received" || row.state === "failed" || row.state === "lost") return done;
  const ended = IN_RANK[IN_STATES[item.state]] === 4;
  // Taken from the server after a claim here got no answer: perhaps by another of this person's computers, perhaps
  // by this one with the answer lost.
  if (item.state === "claimed" && markOf(relay, "claim", row.id) !== null) { lostOnTheWay(relay, row.id); return done; }
  if (ended) {
    mark(relay, "claim", row.id, null);
    // The server's word on how it ended stands. A decline it had not heard yet is no longer owed.
    mark(relay, "deny", row.id, null);
    mark(relay, "ask", row.id, null);
    setIn(relay, row.id, IN_STATES[item.state]);
    return done;
  }
  // Declined here, or ended, while the server still has it open: it stays that way here and is never claimed. The
  // decline is still owed to the server and goes with the next pass. An answer older than what is known here is
  // ignored too.
  if (IN_RANK[IN_STATES[item.state]] < IN_RANK[row.state]) return done;
  setIn(relay, row.id, IN_STATES[item.state], { held: holdOf(item) });
  if (rt.stopped() || item.held) return done;
  if (item.state === "deliverable") {
    done.claimed = await claim(relay, inRow(relay, row.id)!);
  } else if (item.state === "pending_consent" && options.ask && row.asked_at === null && !askedLately(relay, row)) {
    await firstWindow(relay, inRow(relay, row.id)!, done, options.background === true);
  }
  return done;
}

/** How far this computer has read the server's list of changed requests. */
export const cursorKey = (relay: Relay): string => `relay_cursor:${relay.options.server}`;
export function cursorOf(relay: Relay): number {
  const cursor = Number(relayMeta(relay.rt.db, cursorKey(relay)) ?? "0");
  return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
}

/**
 * Learn how the requests known here stand on the server now. It shows no window, and it does not move this computer's
 * place in the server's list, so the next pass still acts on everything in it. False when the server could not be read.
 */
export async function readStanding(relay: Relay): Promise<boolean> {
  for (let cursor = cursorOf(relay), batch = 0; batch < 20; batch++) {
    const answer = await relay.client.poll(cursor, 0);
    if (!answer.ok) return false;
    for (const item of answer.value.requests) {
      if (item.role === "sender") noteSent(relay, item);
      else if (inRow(relay, item.id)) await noteReceived(relay, item, { ask: false });
    }
    if (answer.value.requests.length < 50) return true;
    cursor = answer.value.cursor;
  }
  return false;
}

/**
 * The first request from this person in this workspace: one window. The poller does not wait for the answer, so a
 * window left open never delays a delivery from someone else.
 */
export async function firstWindow(relay: Relay, row: InRow, done: { asked: boolean }, background: boolean): Promise<void> {
  const ask = async (): Promise<void> => {
    done.asked = true;
    const asking = askToReceive(relay, row).then(() => undefined, () => undefined);
    if (!background) await asking;
  };
  const standing = standingRule(relay, row.workspace, row.sender, "receive");
  if (standing && !linkOf(relay, standing.rule.id)?.remote_id) {
    await registerRule(relay, standing.rule.id, false);
    // A rule the server will never take was dropped: nothing answers this request now, so the person is asked.
    if (!standingRule(relay, row.workspace, row.sender, "receive")) await ask();
  } else if (standing) {
    // This computer has a rule the server did not apply: it was revoked there. Check, then ask.
    const listed = await relay.client.rules(row.workspace);
    if (listed.ok) reconcileRules(relay, row.workspace, listed.value);
    if (!standingRule(relay, row.workspace, row.sender, "receive")) await ask();
  } else await ask();
}

/**
 * Show the window for one request that is waiting on this person, now. For a request held by a pause this is the
 * fresh decision that releases it. Returns where the request stands afterwards.
 */
export async function approve(relay: Relay, requestId: string): Promise<InboxEntry | OutboxEntry> {
  const { rt, client } = relay;
  const stopped = rt.stopped();
  if (stopped) throw refusal(stopped);
  if (!currentEnrollment(rt.db)) throw refusal("not_enrolled");
  const mine = outRow(relay, requestId);
  const theirs = mine ? undefined : inRow(relay, requestId);
  if (!mine && !theirs) throw refusal("relay_refused", "There is no request with that id.", "List the inbox, then ask again.");
  // The server keeps a pause's hold flags on a request after it ended. An ended request has nothing left to release.
  if (mine ? !OPEN_OUT.includes(mine.state) : !OPEN_IN.includes(theirs!.state)) {
    throw refusal("relay_refused", sentence(mine ? outEntry(mine).note : inEntry(theirs!).note), "List the inbox to see where it stands.");
  }
  const held = mine ? mine.held : theirs!.held;
  if (theirs && !held) {
    if (theirs.state !== "waiting") throw refusal("relay_refused", sentence(inEntry(theirs).note), "List the inbox to see where it stands.");
    const answered = await askToReceive(relay, theirs);
    if (answered instanceof V3Refusal) throw answered;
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
  const mineText = mine ? readExactBlob(rt.cfg.home, mine.sha256)?.toString("utf8") : undefined;
  const made = await askPersonRule(relay, {
    workspace: dir.workspace, person, direction: mine ? "send" : "receive", draftBranch: false, choices: ["once"],
    about: { purpose: "release", id: remote, action: about.action, digest: about.sha256, bytes: about.byte_length, shownId: about.id, text: mineText },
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
  if (OPEN_IN.includes(row.state)) {
    const answer = await relay.client.decide(row.workspace, row.id, "deny");
    if (answer.ok) setIn(relay, row.id, "denied");
    else if (answer.code !== "relay_conflict") throw fromServer(relay, answer, row.workspace);
    else await readStanding(relay);
  }
  const entry = inEntry(inRow(relay, requestId)!);
  if (entry.state === "received" || entry.state === "elsewhere") {
    throw refusal("relay_refused", "The request already arrived, so it cannot be declined.", `\`align permissions remove ${personArg(row.sender_label)}\` ends what they may send you.`);
  }
  if (OPEN_IN.includes(entry.state)) throw refusal("relay_refused", "The request was answered or ended before this, so there is nothing to decline.", "`align inbox` says where it stands.");
  return entry;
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

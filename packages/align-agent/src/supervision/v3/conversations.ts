// Conversations for the live v3 path: the bounded session a rule opens for one harness session and repository. The
// person never sees one. It caps turns and lifetime, and closing it voids whatever grants it still has outstanding.
import { randomBytes } from "node:crypto";
import { isV3Id, safeInt, sha256Hex, v3Atomic, voidAllGrants, voidGrantsForConversation, voidGrantsForRule } from "./grants.ts";
import { readExactBlob, storeExactBlob } from "./receipts.ts";
import type { V3Db } from "./store.ts";
import type { RefusalCode, V3Config } from "./types.ts";

export interface ConversationKey {
  readonly ruleId: string; readonly repoId: string; readonly harness: string; readonly session: string;
  readonly kind: "review" | "change";
}
/** `turn` counts from 1. `fresh` is true when this call opened the conversation. */
export interface TurnTicket { readonly conversationId: string; readonly turn: number; readonly fresh: boolean }
export interface HistoryEntry { readonly role: "user" | "assistant"; readonly text: string }

const maxLabelChars = 256;
/** `harness:${harness}:${session}` is the audience of a return grant, which holds at most 300 characters. */
const maxReturnLabelChars = 300 - "harness::".length;
const maxReasonChars = 200;
const isLabel = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= maxLabelChars;
const isRole = (v: unknown): v is HistoryEntry["role"] => v === "user" || v === "assistant";
const cleanReason = (v: unknown): string => typeof v === "string" && v ? v.slice(0, maxReasonChars) : "closed";

function readKey(key: ConversationKey): ConversationKey | null {
  if (typeof key !== "object" || key === null) return null;
  const { ruleId, repoId, harness, session, kind } = key;
  // Refused here, before anything is sent, when the result could never be granted back to this session.
  return isV3Id(ruleId) && isLabel(repoId) && isLabel(harness) && isLabel(session) &&
    harness.length + session.length <= maxReturnLabelChars && (kind === "review" || kind === "change")
    ? { ruleId, repoId, harness, session, kind } : null;
}

/** Runs inside the caller's transaction. Throws when the grants could not be voided, so the close rolls back with it. */
function closeRow(db: V3Db, id: string, reason: string): boolean {
  const done = db.prepare("UPDATE v3_conversations SET state = 'closed', close_reason = ? WHERE id = ? AND state = 'open'")
    .run(reason, id);
  if (Number(done.changes) !== 1) return false;
  if (voidGrantsForConversation(db, id) < 0) throw new Error("grants were not voided");
  return true;
}

interface OpenRow { id: string; rule_id: string; expires_at: number; turns: number; max_turns: number }

/**
 * Continue the open conversation for this key, or open one. A review and a change from the same session in the same
 * repository share one conversation, so a change can follow up on a review; `kind` records what opened it. Closes an
 * expired one first. Increments the turn count
 * in the same transaction. Refuses with "turn_cap_reached" at the cap (the caller may then open a fresh one by
 * calling again with `forceNew: true`). Any other failure refuses with "conversation_closed".
 */
export function beginTurn(db: V3Db, cfg: V3Config, key: ConversationKey,
  options?: { forceNew?: boolean }): TurnTicket | RefusalCode {
  const denied: RefusalCode = "conversation_closed";
  try {
    const k = readKey(key);
    const now = cfg.now();
    const { conversationMs, turnsPerConversation } = cfg.limits;
    if (!k || !safeInt(now) || !safeInt(conversationMs, 1) || !safeInt(turnsPerConversation, 1) ||
        !safeInt(now + conversationMs)) return denied;
    const forceNew = options?.forceNew === true;
    return v3Atomic<TurnTicket | RefusalCode>(db, () => {
      const open = db.prepare(`SELECT id, rule_id, expires_at, turns, max_turns FROM v3_conversations
        WHERE harness = ? AND session = ? AND repo_id = ? AND state = 'open'
        ORDER BY opened_at DESC, id DESC`).all(k.harness, k.session, k.repoId) as unknown as OpenRow[];
      let current: OpenRow | null = null;
      for (const row of open) {
        // At most one conversation stays open per key. An older duplicate is closed, never continued.
        const reason = !safeInt(row.expires_at) || now >= row.expires_at ? "expired"
          : row.rule_id !== k.ruleId ? "rule_changed" : forceNew ? "replaced" : current ? "superseded" : null;
        if (reason === null) current = row;
        else closeRow(db, row.id, reason);
      }
      if (current) {
        if (!safeInt(current.turns) || !safeInt(current.max_turns) || current.turns >= current.max_turns) {
          return "turn_cap_reached";
        }
        const done = db.prepare(`UPDATE v3_conversations SET turns = turns + 1, last_at = ?
          WHERE id = ? AND state = 'open' AND turns < max_turns`).run(now, current.id);
        if (Number(done.changes) !== 1) throw new Error("turn was not counted");
        return Object.freeze({ conversationId: current.id, turn: current.turns + 1, fresh: false });
      }
      const id = `c_${randomBytes(16).toString("hex")}`;
      db.prepare(`INSERT INTO v3_conversations(id, rule_id, repo_id, harness, session, kind, opened_at, expires_at, last_at,
        turns, max_turns, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'open')`)
        .run(id, k.ruleId, k.repoId, k.harness, k.session, k.kind, now, now + conversationMs, now, turnsPerConversation);
      return Object.freeze({ conversationId: id, turn: 1, fresh: true });
    }, denied);
  } catch { return denied; }
}

/** True while the conversation is open and `now` is before its fixed expiry. */
export function isOpen(db: V3Db, conversationId: string, now: number): boolean {
  try {
    if (typeof conversationId !== "string" || !safeInt(now)) return false;
    const row = db.prepare("SELECT state, expires_at FROM v3_conversations WHERE id = ?").get(conversationId) as
      { state: string; expires_at: number } | undefined;
    return row !== undefined && row.state === "open" && safeInt(row.expires_at) && now < row.expires_at;
  } catch { return false; }
}

/**
 * Reasons beginTurn closes a conversation for: to keep one open conversation per session and repository when a new turn
 * starts. None of them takes anything away that the person allowed.
 */
const closedForNewTurn = new Set(["expired", "rule_changed", "replaced", "superseded"]);

/**
 * True while a turn that started at `startedAt` may finish: the conversation had not expired when the turn started,
 * and it is still open or was closed only because a later turn started. A conversation that was ended on purpose
 * (an "Allow once" spent, a restart) ends the turn.
 */
export function turnMayFinish(db: V3Db, conversationId: string, startedAt: number): boolean {
  try {
    if (typeof conversationId !== "string" || !safeInt(startedAt)) return false;
    const row = db.prepare("SELECT state, close_reason, expires_at FROM v3_conversations WHERE id = ?").get(conversationId) as
      { state: string; close_reason: string | null; expires_at: number } | undefined;
    if (row === undefined || !safeInt(row.expires_at) || startedAt >= row.expires_at) return false;
    return row.state === "open" || (row.state === "closed" && closedForNewTurn.has(row.close_reason ?? ""));
  } catch { return false; }
}

/** Close one conversation and void its outstanding grants. True only when this call closed it. */
export function closeConversation(db: V3Db, conversationId: string, reason: string): boolean {
  if (typeof conversationId !== "string") return false;
  return v3Atomic(db, () => closeRow(db, conversationId, cleanReason(reason)), false);
}

/**
 * Close every open conversation of a rule and void every outstanding grant issued under it. Returns the number of
 * conversations closed, or -1 when the database refused the write.
 */
export function closeForRule(db: V3Db, ruleId: string, reason: string): number {
  if (typeof ruleId !== "string") return -1;
  const why = cleanReason(reason);
  return v3Atomic(db, () => {
    const open = db.prepare("SELECT id FROM v3_conversations WHERE rule_id = ? AND state = 'open'").all(ruleId) as { id: string }[];
    let closed = 0;
    for (const { id } of open) if (closeRow(db, id, why)) closed++;
    if (voidGrantsForRule(db, ruleId) < 0) throw new Error("grants were not voided");
    return closed;
  }, -1);
}

/**
 * Called at daemon start: nothing open survives a restart. Closes every open conversation and voids every
 * outstanding grant. Returns the number of conversations closed, or -1 when the database refused the write.
 */
export function closeAllOpen(db: V3Db, reason: string): number {
  const why = cleanReason(reason);
  return v3Atomic(db, () => {
    const done = db.prepare("UPDATE v3_conversations SET state = 'closed', close_reason = ? WHERE state = 'open'").run(why);
    if (voidAllGrants(db) < 0) throw new Error("grants were not voided");
    return Number(done.changes);
  }, -1);
}

/** Append the exact redacted text that was sent or received. Stored as a blob reference, not inline. */
export function appendHistory(db: V3Db, home: string, conversationId: string, entry: HistoryEntry): boolean {
  try {
    if (typeof home !== "string" || !home || typeof conversationId !== "string" || typeof entry !== "object" || entry === null) {
      return false;
    }
    const { role, text } = entry;
    if (!isRole(role) || typeof text !== "string") return false;
    const bytes = Buffer.from(text, "utf8");
    const sha256 = sha256Hex(bytes);
    return v3Atomic(db, () => {
      const row = db.prepare("SELECT history FROM v3_conversations WHERE id = ? AND state = 'open'").get(conversationId) as
        { history: string } | undefined;
      if (!row) return false;
      const refs: unknown = JSON.parse(row.history);
      // The blob is written under the write lock, so a concurrent prune cannot remove it before the reference exists.
      if (!Array.isArray(refs) || !storeExactBlob(home, sha256, bytes)) return false;
      refs.push({ role, sha256 });
      const done = db.prepare("UPDATE v3_conversations SET history = ? WHERE id = ? AND state = 'open'")
        .run(JSON.stringify(refs), conversationId);
      if (Number(done.changes) !== 1) throw new Error("history was not appended");
      return true;
    }, false);
  } catch { return false; }
}

/** The stored entries in order. An entry whose blob is missing or altered is dropped. */
export function readHistory(db: V3Db, home: string, conversationId: string): HistoryEntry[] {
  try {
    if (typeof home !== "string" || !home || typeof conversationId !== "string") return [];
    const row = db.prepare("SELECT history FROM v3_conversations WHERE id = ?").get(conversationId) as
      { history: string } | undefined;
    const refs: unknown = row ? JSON.parse(row.history) : null;
    if (!Array.isArray(refs)) return [];
    const entries: HistoryEntry[] = [];
    for (const ref of refs) {
      if (typeof ref !== "object" || ref === null) continue;
      const { role, sha256 } = ref as { role?: unknown; sha256?: unknown };
      const bytes = isRole(role) && typeof sha256 === "string" ? readExactBlob(home, sha256) : null;
      if (isRole(role) && bytes) entries.push({ role, text: bytes.toString("utf8") });
    }
    return entries;
  } catch { return []; }
}

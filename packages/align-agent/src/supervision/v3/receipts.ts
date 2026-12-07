// Transfer receipts for the live v3 path: one row per attempt to move bytes, plus the exact bytes as a content blob,
// so "what was sent" is answered with the bytes themselves.
import fs from "node:fs";
import path from "node:path";
import { isSha256, isV3Id, safeInt, sha256Hex, v3Atomic } from "./grants.ts";
import { getBlob, putBlob } from "./store.ts";
import type { V3Db } from "./store.ts";

export interface TransferInput {
  readonly grantId: string; readonly ruleId: string; readonly conversationId: string; readonly turn: number; readonly step: number;
  readonly direction: "to_provider" | "to_harness" | "to_relay" | "from_relay";
  readonly destination: string; readonly account?: string; readonly model?: string;
  readonly redactions: number; readonly outcome: "sent" | "unknown" | "refused" | "discarded";
  readonly inputTokens?: number; readonly outputTokens?: number; readonly costMicros?: number;
}
type Direction = TransferInput["direction"];
type Outcome = TransferInput["outcome"];

export interface TransferRow {
  readonly id: number; readonly ts: number; readonly grantId: string; readonly ruleId: string; readonly conversationId: string;
  readonly turn: number; readonly step: number; readonly direction: Direction; readonly destination: string;
  readonly account: string | null; readonly model: string | null; readonly bytes: number; readonly sha256: string;
  readonly redactions: number; readonly outcome: Outcome; readonly inputTokens: number | null;
  readonly outputTokens: number | null; readonly costMicros: number | null;
}
export interface TransferSummary {
  readonly transfers: number; readonly bytes: number; readonly redactions: number; readonly costMicros: number;
  readonly byOutcome: Readonly<Record<string, number>>;
}

const directions: readonly Direction[] = ["to_provider", "to_harness", "to_relay", "from_relay"];
const outcomes: readonly Outcome[] = ["sent", "unknown", "refused", "discarded"];
const maxTextChars = 300;
const defaultListLimit = 100;
const maxListLimit = 1_000;
const optionalInt = (v: unknown): v is number | undefined => v === undefined || safeInt(v);
const optionalText = (v: unknown): v is string | undefined =>
  v === undefined || (typeof v === "string" && v.length <= maxTextChars);
const blobPath = (home: string, sha256: string) => path.join(home, "blobs", sha256);

// ---- Exact blobs -----------------------------------------------------------------------------------------------

/**
 * putBlob, then proof that the stored file holds exactly these bytes. A partial file left by a crash is replaced. The
 * file's time is set to now even when it already existed, because pruning removes bytes no record names by that time.
 */
export function storeExactBlob(home: string, sha256: string, bytes: Buffer): boolean {
  if (!isSha256(sha256)) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { putBlob(home, sha256, bytes); } catch { /* Another writer may have created it first. The read below decides. */ }
    try {
      if (getBlob(home, sha256)?.equals(bytes)) {
        try { const at = new Date(); fs.utimesSync(blobPath(home, sha256), at, at); } catch { /* It is stored all the same. */ }
        return true;
      }
      fs.rmSync(blobPath(home, sha256), { force: true });
    } catch { return false; }
  }
  return false;
}

/** The blob, only when its content still hashes to its name. */
export function readExactBlob(home: string, sha256: string): Buffer | null {
  try {
    const bytes = getBlob(home, sha256);
    return bytes && sha256Hex(bytes) === sha256 ? bytes : null;
  } catch { return null; }
}

// ---- Recording -------------------------------------------------------------------------------------------------

/**
 * Stores the row and the exact bytes (as a blob keyed by SHA-256). Returns the row id. A refused transfer with an
 * empty buffer stores no blob. Throws when the row or the bytes could not be stored: there is no id to return, and a
 * caller that carried on would move bytes off the record.
 */
export function recordTransfer(db: V3Db, home: string, input: TransferInput, bytes: Buffer, now: number): number {
  const id = tryRecordTransfer(db, home, input, bytes, now);
  if (id < 1) throw new Error("The transfer could not be recorded");
  return id;
}

function tryRecordTransfer(db: V3Db, home: string, input: TransferInput, bytes: Buffer, now: number): number {
  try {
    if (typeof home !== "string" || !home || typeof input !== "object" || input === null || !Buffer.isBuffer(bytes) ||
        !safeInt(now)) return 0;
    const { grantId, ruleId, conversationId, turn, step, direction, destination, account, model, redactions, outcome,
      inputTokens, outputTokens, costMicros } = input;
    if (!isV3Id(grantId) || !isV3Id(ruleId) || !isV3Id(conversationId) || !safeInt(turn) || !safeInt(step) ||
        !directions.includes(direction) || typeof destination !== "string" || !destination || destination.length > maxTextChars ||
        !optionalText(account) || !optionalText(model) || !safeInt(redactions) || !outcomes.includes(outcome) ||
        !optionalInt(inputTokens) || !optionalInt(outputTokens) || !optionalInt(costMicros)) return 0;
    const sha256 = sha256Hex(bytes);
    return v3Atomic(db, () => {
      // Written under the write lock, so a concurrent prune cannot remove the blob before the row exists.
      if ((bytes.length > 0 || outcome !== "refused") && !storeExactBlob(home, sha256, bytes)) return 0;
      const done = db.prepare(`INSERT INTO v3_transfers(ts, grant_id, rule_id, conversation_id, turn, step, direction,
        destination, account, model, bytes, sha256, redactions, outcome, input_tokens, output_tokens, cost_micros)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(now, grantId, ruleId, conversationId, turn, step, direction, destination, account ?? null, model ?? null,
          bytes.length, sha256, redactions, outcome, inputTokens ?? null, outputTokens ?? null, costMicros ?? null);
      const id = Number(done.lastInsertRowid);
      if (!safeInt(id, 1)) throw new Error("transfer was not recorded");
      return id;
    }, 0);
  } catch { return 0; }
}

/** Set the outcome once it is known. Token and cost fields left out of the patch keep their stored values. */
export function updateTransferOutcome(db: V3Db, id: number,
  patch: { outcome: TransferInput["outcome"]; inputTokens?: number; outputTokens?: number; costMicros?: number }): boolean {
  try {
    if (!safeInt(id, 1) || typeof patch !== "object" || patch === null) return false;
    const { outcome, inputTokens, outputTokens, costMicros } = patch;
    if (!outcomes.includes(outcome) || !optionalInt(inputTokens) || !optionalInt(outputTokens) ||
        !optionalInt(costMicros)) return false;
    return v3Atomic(db, () => Number(db.prepare(`UPDATE v3_transfers SET outcome = ?, input_tokens = COALESCE(?, input_tokens),
      output_tokens = COALESCE(?, output_tokens), cost_micros = COALESCE(?, cost_micros) WHERE id = ?`)
      .run(outcome, inputTokens ?? null, outputTokens ?? null, costMicros ?? null, id).changes) === 1, false);
  } catch { return false; }
}

// ---- Reading ---------------------------------------------------------------------------------------------------
// These reads throw on a database error or a malformed filter. An empty answer would claim that nothing was sent.

interface RawTransfer {
  id: number; ts: number; grant_id: string; rule_id: string; conversation_id: string; turn: number; step: number;
  direction: Direction; destination: string; account: string | null; model: string | null; bytes: number; sha256: string;
  redactions: number; outcome: Outcome; input_tokens: number | null; output_tokens: number | null; cost_micros: number | null;
}

function whereClause(filter: { conversationId?: string; sinceTs?: number; direction?: Direction } | undefined) {
  const parts: string[] = [];
  const args: (string | number)[] = [];
  if (filter?.conversationId !== undefined) {
    if (typeof filter.conversationId !== "string") throw new TypeError("conversationId must be a string");
    parts.push("conversation_id = ?");
    args.push(filter.conversationId);
  }
  if (filter?.sinceTs !== undefined) {
    if (typeof filter.sinceTs !== "number" || !Number.isFinite(filter.sinceTs)) {
      throw new TypeError("sinceTs must be a finite number");
    }
    parts.push("ts >= ?");
    args.push(filter.sinceTs);
  }
  if (filter?.direction !== undefined) {
    if (!directions.includes(filter.direction)) throw new TypeError("direction is not a transfer direction");
    parts.push("direction = ?");
    args.push(filter.direction);
  }
  return { sql: parts.length ? ` WHERE ${parts.join(" AND ")}` : "", args };
}

/** Newest first. Default limit 100, maximum 1000. */
export function listTransfers(db: V3Db,
  filter?: { conversationId?: string; sinceTs?: number; direction?: TransferInput["direction"]; limit?: number }): TransferRow[] {
  const { sql, args } = whereClause(filter);
  if (filter?.limit !== undefined && !safeInt(filter.limit)) throw new TypeError("limit must be a non-negative integer");
  const limit = Math.min(filter?.limit ?? defaultListLimit, maxListLimit);
  const rows = db.prepare(`SELECT id, ts, grant_id, rule_id, conversation_id, turn, step, direction, destination, account,
    model, bytes, sha256, redactions, outcome, input_tokens, output_tokens, cost_micros FROM v3_transfers${sql}
    ORDER BY id DESC LIMIT ?`).all(...args, limit) as unknown as RawTransfer[];
  return rows.map(r => ({ id: r.id, ts: r.ts, grantId: r.grant_id, ruleId: r.rule_id, conversationId: r.conversation_id,
    turn: r.turn, step: r.step, direction: r.direction, destination: r.destination, account: r.account, model: r.model,
    bytes: r.bytes, sha256: r.sha256, redactions: r.redactions, outcome: r.outcome, inputTokens: r.input_tokens,
    outputTokens: r.output_tokens, costMicros: r.cost_micros }));
}

/** The exact bytes of a transfer, or null when the blob is gone or no longer matches its hash. */
export function transferBytes(home: string, sha256: string): Buffer | null {
  return readExactBlob(home, sha256);
}

/** Totals over every matching row, whatever its outcome. `byOutcome` counts rows per outcome. */
export function summarizeTransfers(db: V3Db, filter?: { conversationId?: string; sinceTs?: number }): TransferSummary {
  const { sql, args } = whereClause({ conversationId: filter?.conversationId, sinceTs: filter?.sinceTs });
  const rows = db.prepare(`SELECT outcome, COUNT(*) AS n, SUM(bytes) AS bytes, SUM(redactions) AS redactions,
    SUM(COALESCE(cost_micros, 0)) AS cost FROM v3_transfers${sql} GROUP BY outcome`).all(...args) as unknown as
    { outcome: string; n: number; bytes: number; redactions: number; cost: number }[];
  const byOutcome: Record<string, number> = {};
  let transfers = 0, bytes = 0, redactions = 0, costMicros = 0;
  for (const row of rows) {
    byOutcome[row.outcome] = row.n;
    transfers += row.n;
    bytes += row.bytes;
    redactions += row.redactions;
    costMicros += row.cost;
  }
  return { transfers, bytes, redactions, costMicros, byOutcome };
}

// ---- Retention -------------------------------------------------------------------------------------------------

/** How long the exact bytes of a transfer, or of a request between people, stay on this machine. */
export const TRANSFER_KEEP_MS = 30 * 24 * 60 * 60_000;

/**
 * Delete stored bytes last used more than `olderThanMs` ago: by a transfer, by a request between people, sent or not,
 * or by the history of a conversation that has closed. Bytes no record names, left by a write that failed or a crash
 * between storing them and writing their row, go once the file itself is that old. Rows are kept, so the record still
 * says what moved and when. Returns blobs removed.
 */
export function pruneTransferBlobs(db: V3Db, home: string, olderThanMs: number, now: number): number {
  try {
    if (typeof home !== "string" || !home || !safeInt(olderThanMs) || !safeInt(now)) return 0;
    const cutoff = now - olderThanMs;
    let removed = 0;
    // Held under the write lock, so nothing can start referencing a blob while it is being removed.
    v3Atomic(db, () => {
      // The blob store is shared by hash. Content an open conversation or an applied change still needs stays.
      const keep = new Set<string>();
      const open = db.prepare("SELECT history FROM v3_conversations WHERE state = 'open'").all() as { history: string }[];
      for (const { history } of open) {
        let parsed: unknown;
        try { parsed = JSON.parse(history); } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        for (const ref of parsed as { sha256?: unknown }[]) {
          if (typeof ref?.sha256 === "string") keep.add(ref.sha256);
        }
      }
      const applied = db.prepare("SELECT reverse_blob FROM v3_undo WHERE state = 'applied'").all() as { reverse_blob: string }[];
      for (const { reverse_blob } of applied) keep.add(reverse_blob);
      // A request that was drafted and never sent, or that arrived, has stored bytes too, with or without a transfer.
      const uses = `SELECT sha256, ts AS at FROM v3_transfers UNION ALL SELECT sha256, updated_at AS at FROM v3_outbox
        UNION ALL SELECT sha256, received_at AS at FROM v3_inbox`;
      const recent = db.prepare(`SELECT DISTINCT sha256 FROM (${uses}) WHERE at >= ?`).all(cutoff) as { sha256: string }[];
      for (const { sha256 } of recent) keep.add(sha256);
      const old = new Set((db.prepare(`SELECT DISTINCT sha256 FROM (${uses}) WHERE at < ?`).all(cutoff) as { sha256: string }[])
        .map(row => row.sha256));
      // What a closed conversation remembered was last used at its last turn. Its question is in no transfer.
      const closed = db.prepare("SELECT history, last_at FROM v3_conversations WHERE state = 'closed'").all() as
        { history: string; last_at: number }[];
      for (const { history, last_at } of closed) {
        let refs: unknown;
        try { refs = JSON.parse(history); } catch { continue; }
        if (!Array.isArray(refs)) continue;
        for (const ref of refs as { sha256?: unknown }[]) {
          if (typeof ref?.sha256 !== "string") continue;
          if (safeInt(last_at) && last_at < cutoff) old.add(ref.sha256);
          else keep.add(ref.sha256);
        }
      }
      // Bytes stored again since the cutoff may be about to get a new row, written outside this lock, so they stay
      // until a later sweep. Non-regular files (such as symlinks) are left untouched.
      const keepOnDisk = (sha256: string): boolean => {
        const stat = fs.lstatSync(blobPath(home, sha256));
        return !stat.isFile() || stat.mtimeMs >= cutoff;
      };
      for (const sha256 of old) {
        if (!isSha256(sha256) || keep.has(sha256)) continue;
        try {
          if (keepOnDisk(sha256)) continue;
          fs.unlinkSync(blobPath(home, sha256));
          removed++;
        } catch { /* Already removed. */ }
      }
      // Also sweep crash-orphaned blobs on disk older than the cutoff.
      const blobsDir = path.join(home, "blobs");
      let entries: string[] = [];
      try { entries = fs.readdirSync(blobsDir); } catch { /* No blobs directory yet. */ }
      for (const name of entries) {
        if (!isSha256(name) || keep.has(name) || old.has(name)) continue;
        try {
          if (keepOnDisk(name)) continue;
          fs.unlinkSync(blobPath(home, name));
          removed++;
        } catch { /* Already removed. */ }
      }
      return true;
    }, false);
    return removed;
  } catch { return 0; }
}

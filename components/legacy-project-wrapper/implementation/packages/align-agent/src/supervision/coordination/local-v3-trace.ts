import type { Db } from "../db/open.ts";
import { LOCAL_V3_LIMITS } from "./local-v3.ts";
import { fixtureInteger, requireLocalV3Owner, withLocalV3EvidenceSnapshot, type LocalV3EvidenceScope } from "./local-v3-evidence.ts";

export interface LocalV3TraceScope extends LocalV3EvidenceScope {
  readonly session_id: string;
  readonly epoch: number;
}

const EVENT_KINDS = ["file_edit", "file_read", "shell", "mcp", "git", "search", "subagent_spawn", "model_step", "steer_delivered", "control"] as const;
const EVENT_STATUSES = ["started", "ok", "error", "denied", "unconfirmed"] as const;
const SPAN_KINDS = ["exploration", "editing", "edit_test_loop", "shell_task", "mcp_task", "spin_loop"] as const;
const SPAN_STATUSES = ["active", "done", "failing", "stalled"] as const;

function known<const T extends readonly string[]>(choices: T, value: unknown): T[number] {
  if (typeof value !== "string" || !choices.includes(value)) throw new TypeError("Invalid fixture trace enum");
  return value;
}

/** Look up a bounded metadata page from the existing ledger. No targets, args, outputs, paths, or hashes. */
export function readLocalV3Trace(db: Db, scope: LocalV3TraceScope, now: number, afterEventId = 0, limit = 32) {
  return withLocalV3EvidenceSnapshot(db, () => {
    const workstream = requireLocalV3Owner(db, scope);
    fixtureInteger(now, workstream.created_at);
    fixtureInteger(scope.epoch, 1, LOCAL_V3_LIMITS.maxEpoch);
    fixtureInteger(afterEventId);
    fixtureInteger(limit, 1, LOCAL_V3_LIMITS.maxFileReceipts);
    const page = db.prepare(`SELECT e.event_id,e.ts,e.kind,e.status,p.started_at,p.ended_at,p.kind AS span_kind,p.status AS span_status
      FROM local_v3_session_bindings b JOIN sessions s ON s.session_id=b.ledger_session_id
      LEFT JOIN exec_events e ON e.session_id=s.session_id AND e.ts BETWEEN max(?,s.started_at) AND ? AND e.event_id>?
      LEFT JOIN exec_spans p ON p.span_id=e.span_id AND p.session_id=s.session_id
        AND p.started_at BETWEEN max(?,s.started_at) AND e.ts AND p.ended_at BETWEEN e.ts AND ?
      WHERE b.workstream_id=? AND b.session_id=? AND b.epoch=? ORDER BY e.event_id LIMIT ?`).all(
      workstream.created_at, now, afterEventId, workstream.created_at, now, scope.workstream_id, scope.session_id, scope.epoch, limit + 1);
    if (page.length === 0) return { status: "missing_binding" as const, events: [], next_after_event_id: null };
    const events = page.slice(0, limit).flatMap(row => {
      if (row.event_id === null) return [];
      fixtureInteger(row.event_id, 1);
      fixtureInteger(row.ts, workstream.created_at, now);
      let span = null;
      if (row.started_at !== null) {
        fixtureInteger(row.started_at, workstream.created_at, row.ts);
        fixtureInteger(row.ended_at, row.ts, now);
        span = { started_at: row.started_at, ended_at: row.ended_at, kind: known(SPAN_KINDS, row.span_kind), status: known(SPAN_STATUSES, row.span_status) };
      }
      return [{ event_id: row.event_id, ts: row.ts, kind: known(EVENT_KINDS, row.kind), status: known(EVENT_STATUSES, row.status), span }];
    });
    return { status: "available" as const, events, next_after_event_id: page.length > limit ? events.at(-1)?.event_id ?? null : null };
  });
}

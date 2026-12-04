import { LOCAL_V3_ALERT_MILESTONES, LOCAL_V3_LIMITS, LOCAL_V3_REQUEST_KINDS, LOCAL_V3_REQUEST_STATES } from "../coordination/local-v3.ts";
import { withImmediateTransaction } from "./immediate.ts";
import type { Db } from "./open.ts";

const SUPERVISION_BASE_SCHEMA = 13;
export const LOCAL_V3_SCHEMA_VERSION = 1;
export const LOCAL_V3_SCHEMA_KEY = "local_coordination_v3_schema";
const { maxMicros, maxTimestamp, maxEpoch, maxRound } = LOCAL_V3_LIMITS;
const sqlEnum = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(",");

// Deliberately absent: content and authorization tables, a second trace/spend ledger, hosted migrations.
// Migration is transactional. No IF NOT EXISTS: do not adopt an unrelated or partial table by name.
const ddl = `
CREATE TABLE local_v3_workstreams (
  workstream_id TEXT PRIMARY KEY NOT NULL CHECK (length(workstream_id) BETWEEN 4 AND 96 AND substr(workstream_id,1,3)='ws_'),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 96),
  repo_id TEXT NOT NULL CHECK (length(repo_id) BETWEEN 1 AND 96),
  base_sha TEXT NOT NULL CHECK (length(base_sha) IN (40,64) AND base_sha NOT GLOB '*[^a-f0-9]*'),
  fixture_kind TEXT NOT NULL CHECK (fixture_kind IN ('docs_typo','config_compat')),
  policy_version INTEGER NOT NULL CHECK (policy_version BETWEEN 1 AND ${maxEpoch}),
  budget_epoch INTEGER NOT NULL CHECK (budget_epoch BETWEEN 1 AND ${maxEpoch}),
  soft_budget_micros INTEGER NOT NULL CHECK (soft_budget_micros BETWEEN 0 AND hard_budget_micros),
  hard_budget_micros INTEGER NOT NULL CHECK (hard_budget_micros BETWEEN 1 AND ${maxMicros}),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND ${maxTimestamp}),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN created_at AND ${maxTimestamp})
) STRICT;

-- An explicit one-to-one mapping, not a new capture/identity ledger. A NULL legacy link is fixture-only.
CREATE TABLE local_v3_session_bindings (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (length(session_id) BETWEEN 6 AND 96 AND substr(session_id,1,5)='sess_'),
  workstream_id TEXT NOT NULL REFERENCES local_v3_workstreams(workstream_id),
  ledger_session_id TEXT UNIQUE REFERENCES sessions(session_id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('orchestrator','executor','general')),
  epoch INTEGER NOT NULL CHECK (epoch BETWEEN 1 AND ${maxEpoch}),
  phase TEXT NOT NULL CHECK (phase IN ('idle','planning','executing','reviewing','stopped')),
  hook_health TEXT NOT NULL CHECK (hook_health IN ('unknown','verified','unverified','bypassed','unsupported')),
  last_heartbeat_at INTEGER NOT NULL CHECK (last_heartbeat_at BETWEEN 0 AND ${maxTimestamp}),
  UNIQUE (workstream_id, session_id)
) STRICT;

CREATE TABLE local_v3_requests (
  request_id TEXT PRIMARY KEY NOT NULL CHECK (length(request_id) BETWEEN 5 AND 96 AND substr(request_id,1,4)='req_'),
  workstream_id TEXT NOT NULL,
  sender_id TEXT NOT NULL CHECK (length(sender_id) BETWEEN 1 AND 96),
  target_session_id TEXT NOT NULL,
  target_epoch INTEGER NOT NULL CHECK (target_epoch BETWEEN 1 AND ${maxEpoch}),
  kind TEXT NOT NULL CHECK (kind IN (${sqlEnum(LOCAL_V3_REQUEST_KINDS)})),
  state TEXT NOT NULL CHECK (state IN (${sqlEnum(LOCAL_V3_REQUEST_STATES)})),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  intent_digest TEXT NOT NULL CHECK (length(intent_digest)=64 AND intent_digest NOT GLOB '*[^a-f0-9]*'),
  task_id TEXT CHECK (length(task_id) BETWEEN 6 AND 96 AND substr(task_id,1,5)='task_'),
  round INTEGER CHECK (round BETWEEN 1 AND ${maxRound}),
  parent_request_id TEXT CHECK (parent_request_id <> request_id),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND ${maxTimestamp}),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN created_at AND ${maxTimestamp}),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at <= ${maxTimestamp}),
  handback_status TEXT CHECK (handback_status IN ('completed','plan_review','blocked','budget_exceeded')),
  verification TEXT CHECK (verification IN ('not_run','passed','failed')),
  decision_needed TEXT CHECK (decision_needed IN ('ambiguous_requirement','compatibility_conflict','verification_failed')),
  UNIQUE (workstream_id, sender_id, kind, idempotency_key),
  UNIQUE (workstream_id, request_id),
  UNIQUE (workstream_id, task_id, round, kind),
  FOREIGN KEY (workstream_id, target_session_id) REFERENCES local_v3_session_bindings(workstream_id, session_id),
  FOREIGN KEY (workstream_id, parent_request_id) REFERENCES local_v3_requests(workstream_id, request_id),
  CHECK ((kind IN ('dispatch_plan','handback')) = (task_id IS NOT NULL) AND (task_id IS NULL) = (round IS NULL)),
  CHECK ((kind='handback' OR COALESCE(round > 1,0)) = (parent_request_id IS NOT NULL)),
  CHECK ((kind='handback') = (handback_status IS NOT NULL) AND (handback_status IS NULL) = (verification IS NULL)),
  CHECK (COALESCE(handback_status='plan_review',0) = (decision_needed IS NOT NULL)),
  CHECK (handback_status <> 'completed' OR verification='passed'),
  CHECK (CASE WHEN state='expired' THEN updated_at >= expires_at ELSE updated_at < expires_at END)
) STRICT;
CREATE INDEX local_v3_requests_target ON local_v3_requests(target_session_id, state, expires_at);

CREATE TABLE local_v3_alert_episodes (
  episode_id TEXT PRIMARY KEY NOT NULL CHECK (length(episode_id) BETWEEN 4 AND 96 AND substr(episode_id,1,3)='ep_'),
  workstream_id TEXT NOT NULL REFERENCES local_v3_workstreams(workstream_id),
  kind TEXT NOT NULL CHECK (kind IN (${sqlEnum(LOCAL_V3_ALERT_MILESTONES)})),
  budget_epoch INTEGER NOT NULL CHECK (budget_epoch BETWEEN 1 AND ${maxEpoch}),
  state TEXT NOT NULL CHECK (state IN ('open','acknowledged','resolved')),
  occurrence_count INTEGER NOT NULL CHECK (occurrence_count BETWEEN 1 AND ${maxEpoch}),
  first_seen_at INTEGER NOT NULL CHECK (first_seen_at BETWEEN 0 AND ${maxTimestamp}),
  last_seen_at INTEGER NOT NULL CHECK (last_seen_at BETWEEN first_seen_at AND ${maxTimestamp}),
  acknowledged_at INTEGER CHECK (acknowledged_at BETWEEN first_seen_at AND ${maxTimestamp}),
  resolved_at INTEGER CHECK (resolved_at BETWEEN max(last_seen_at,coalesce(acknowledged_at,0)) AND ${maxTimestamp}),
  UNIQUE (workstream_id, budget_epoch, kind),
  CHECK (state <> 'open' OR acknowledged_at IS NULL),
  CHECK (state <> 'acknowledged' OR acknowledged_at IS NOT NULL),
  CHECK ((state='resolved') = (resolved_at IS NOT NULL))
) STRICT;

-- Owner budget top-ups only. This is not a transfer authorization/grant table.
CREATE TABLE local_v3_budget_topups (
  workstream_id TEXT NOT NULL REFERENCES local_v3_workstreams(workstream_id),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 96),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  from_epoch INTEGER NOT NULL CHECK (from_epoch BETWEEN 1 AND ${maxEpoch - 1}),
  amount_micros INTEGER NOT NULL CHECK (amount_micros BETWEEN 1 AND ${maxMicros}),
  previous_hard_micros INTEGER NOT NULL CHECK (previous_hard_micros BETWEEN 1 AND ${maxMicros}),
  new_hard_micros INTEGER NOT NULL CHECK (new_hard_micros = previous_hard_micros + amount_micros AND new_hard_micros <= ${maxMicros}),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND ${maxTimestamp}),
  PRIMARY KEY (workstream_id, owner_id, idempotency_key),
  UNIQUE (workstream_id, from_epoch)
) STRICT;
`;

/** Explicit opt-in, on a dedicated connection returned by openDb. No default open or hook calls this. */
export function migrateLocalV3(db: Db): void {
  if (db.isTransaction) throw new Error("Local v3 migration requires its own transaction");
  db.exec("PRAGMA foreign_keys=ON");
  withImmediateTransaction(db, () => {
    const meta = db.prepare("SELECT value FROM meta WHERE key=?");
    const version = meta.get("schema_version")?.value;
    if (version !== String(SUPERVISION_BASE_SCHEMA)) throw new Error(`Local v3 requires supervision schema ${SUPERVISION_BASE_SCHEMA}`);
    const marker = meta.get(LOCAL_V3_SCHEMA_KEY)?.value;
    if (marker === String(LOCAL_V3_SCHEMA_VERSION)) return;
    if (marker !== undefined) throw new Error("Unsupported local v3 schema version");
    db.exec(ddl);
    db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(LOCAL_V3_SCHEMA_KEY, String(LOCAL_V3_SCHEMA_VERSION));
  });
}

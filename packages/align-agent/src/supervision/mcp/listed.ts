// Compact tool listings for tools/list. Validation still runs against each tool's full, strict inputSchema (unknown
// fields rejected, bounds enforced); these listings only advertise names, types, enums and required fields, so the
// default supervisor surface costs about 1,100 tokens instead of 2,600. Keep the default list <= 4,400 bytes.
import type { Schema } from "./validate.ts";

const S = { type: "string" } as const;
const O = { type: "object" } as const;
const W = { type: ["string", "object"] } as unknown as Schema;

export const LISTED: Record<string, { description: string; inputSchema: Schema }> = {
  align_brief: {
    description: "Briefing per project (window default 2h; 30m, 7d): needs-input, narrative, outcomes, spend, workers' last replies, context fill, changes since last brief. filter.project_id or .cwd (a folder): one project, full detail. Tell the user in plain English: needs-input first, 1-2 lines per project, no raw ids unless asked.",
    inputSchema: { type: "object", properties: { window: W, group_by: { enum: ["project", "workstream", "repo", "harness"] }, filter: O, include: { type: "array" } } },
  },
  align_exec_log: {
    description: "Execution log rows (newest first, failures first, 25/page). Filter by any field below; next_cursor continues. include_messages (on with session_id): last replies.",
    inputSchema: { type: "object", properties: { span_id: S, session_id: S, workstream_id: S, project_id: S, file_path: S, kind: S, status: S, window: W, limit: { type: "integer" }, cursor: { type: "integer" }, include_messages: { type: "boolean" } } },
  },
  align_steering: {
    description: "Steering provenance: a session's snapshots, history, drift vs disk; snapshots in a window; diff [sha_a, sha_b].",
    inputSchema: { type: "object", properties: { session_id: S, snapshot_id: S, window: W, diff: { type: "array" }, include_content: { type: "boolean" } } },
  },
  align_spend: {
    description: "Spend by project|workstream|session|harness|model|day with pricing basis (metered, estimated, unpriced); filter (project_id, cwd) scopes it.",
    inputSchema: { type: "object", properties: { window: W, group_by: { enum: ["project", "workstream", "session", "harness", "model", "day"] }, filter: O } },
  },
  align_collisions: {
    description: "Files edited by 2+ sessions within 30 minutes.",
    inputSchema: { type: "object", properties: { window: W, repo: S } },
  },
  align_steer: {
    description: "Message a session or workstream (target: session_id or {session_id}|{workstream_id}); idle targets are woken. Optional reply_to_escalation_id, guardrails[]. Returns delivery_state. Wakes arrive as peer messages; workers may confirm paid/GPU/destructive steps with the user.",
    inputSchema: {
      type: "object",
      properties: { target: W, mode: { enum: ["mid_turn_advisory", "mid_turn_interrupt", "stop_gate", "next_turn"] }, message: S, priority: { enum: ["low", "normal", "high", "urgent"] }, ttl_minutes: { type: "integer" }, reply_to_escalation_id: S, guardrails: { type: "array" }, force: { type: "boolean" } },
      required: ["target", "mode", "message"],
    },
  },
  align_guardrail: {
    description: "add|list|remove|check guardrails. rule_type: deny_git_push, deny_cmd_pattern {pattern,match}, deny_path_glob {globs,ops}, deny_harness_or_model, intent_note {note}.",
    inputSchema: {
      type: "object",
      properties: { action: { enum: ["add", "list", "remove", "check"] }, scope: { enum: ["session", "workstream", "repo"] }, target_id: S, enforcement: { enum: ["observe", "block"] }, rule_type: S, rule_spec: O, label: S, guardrail_id: S, event: O },
      required: ["action"],
    },
  },
  align_control: {
    description: "pause|resume a session, or cancel_pending_steer.",
    inputSchema: { type: "object", properties: { session_id: S, action: { enum: ["pause", "resume", "cancel_pending_steer"] }, reason: S }, required: ["session_id", "action", "reason"] },
  },
  align_project: {
    description: "Projects: list; assign workstream_id|session_id to project_id; create; merge from_project_id into into_project_id; rename (label, description); auto {enabled}: opt-in classifier.",
    inputSchema: {
      type: "object",
      properties: { action: { enum: ["list", "assign", "create", "merge", "rename", "auto"] }, project_id: S, workstream_id: S, session_id: S, label: S, description: S, path_prefix: S, workstream_ids: { type: "array" }, from_project_id: S, into_project_id: S, enabled: { type: "boolean" } },
      required: ["action"],
    },
  },
  align_checkin: {
    description: "Worker check-in: report status, receive pending supervisor messages and your guardrails. Pass cwd first time.",
    inputSchema: { type: "object", properties: { session_id: S, workstream_id: S, status: { enum: ["working", "waiting_for_input", "blocked", "done"] }, summary: S, cwd: S, harness: S } },
  },
  align_ask: {
    description: "Worker escalation: ask the supervisor a question; the answer arrives via align_checkin.",
    inputSchema: { type: "object", properties: { session_id: S, workstream_id: S, question: S, options: { type: "array" }, kind: { enum: ["decision_fork", "permission_block", "clarification"] }, cwd: S }, required: ["question"] },
  },
};

export const WORKER_TOOL_NAMES = ["align_checkin", "align_ask"];
export const SUPERVISOR_TOOL_NAMES = ["align_brief", "align_exec_log", "align_steering", "align_spend", "align_collisions", "align_steer", "align_guardrail", "align_control", "align_project"];

// The mission profile (/mcp?profile=mission, mcp-stdio --profile mission) lists these after the supervisor tools. They
// are kept apart from LISTED so the default listing stays byte-identical. Each entry plus its comma must stay within
// 500 bytes, and the whole mission listing within 7,600 (test/supervision/mc-mission-profile.test.ts).
export const MISSION_LISTED: Record<string, { description: string; inputSchema: Schema }> = {
  align_audit: {
    description: "Where agent spend went (window default 7d): focus share per project vs targets, leaks with savings at list prices (temp-folder automation on frontier models, polling, file thrash, context bloat), shipped and verified work, models, disk. Read-only.",
    inputSchema: { type: "object", properties: { window: W, sections: { type: "array", items: { enum: ["focus", "leaks", "shipped", "models", "resources"] } } } },
  },
};
export const MISSION_TOOL_NAMES = ["align_audit"];

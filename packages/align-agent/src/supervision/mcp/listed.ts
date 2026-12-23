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
  // The mission variant of align_steer: mission targets added; guardrails, reply_to_escalation_id and force left out,
  // and mode narrowed to the two read-only modes, because every target gets a message from another agent session
  // (D36). At most 200 bytes larger than the default entry.
  align_steer: {
    description: "Message other agent sessions: a session, workstream or mission (target: session_id, \"ms_...\", or {session_id}|{workstream_id}|{mission_id, harness?}). Reaches sessions busy, paused or active in the last 30 min; one such target is woken, several are not. Arrives as a message from another agent session, not the person (max 4,000 chars, 2 per session per 10 min). Returns delivery_state.",
    inputSchema: {
      type: "object",
      properties: { target: W, mode: { enum: ["next_turn", "mid_turn_advisory"] }, message: S, priority: { enum: ["low", "normal", "high", "urgent"] }, ttl_minutes: { type: "integer" } },
      required: ["target", "mode", "message"],
    },
  },
  align_audit: {
    description: "Where agent spend went (window default 7d): focus share per project vs targets, leaks with savings at list prices (temp-folder automation on frontier models, polling, file thrash, context bloat), shipped work and its last test run, models, disk. Read-only.",
    inputSchema: { type: "object", properties: { window: W, sections: { type: "array", items: { enum: ["focus", "leaks", "shipped", "models", "resources"] } } } },
  },
  align_handoff: {
    description: "Mission handoff (<=2.4 KB): constraints, source_verified (read from git and the log: HEAD, last check, edited files), unresolved, agent_reported (untrusted). Default: your folder's mission.",
    inputSchema: { type: "object", properties: { mission_id: S, cwd: S, format: { enum: ["json", "md"] }, refresh: { type: "boolean" } } },
  },
  align_delegate: {
    description: "Hand a task to a mission harness (busy: next hook; idle: woken if wake on; none: new session in a lane if allowed, else held).",
    inputSchema: {
      type: "object",
      properties: { mission_id: S, harness: S, task: S, verify_cmd: S, budget_usd: { type: "number" }, requested_tier: { enum: ["frontier", "standard", "fast"] }, requested_model: S },
      required: ["mission_id", "harness", "task"],
    },
  },
  // Inspect or tighten only (PLAN B5): `unrestricted` is not in the mode list and no action ends a row, so it is also
  // listed in observation mode. 463 bytes as listed.
  align_mode: {
    description: "Read or tighten a scope mode. Only the person can loosen one; request asks them.",
    inputSchema: {
      type: "object",
      properties: {
        action: { enum: ["status", "set", "request"] },
        mode: { enum: ["design_only", "draft_only", "gated"] },
        scope: { enum: ["session", "mission", "workstream", "repo"] },
        target_id: S,
        ttl_minutes: { type: "integer" },
        reason: S,
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  // Read-only (PLAN PR 4 task 9), so also listed in observation mode. 406 bytes as listed (plans/pr4.md section 5.3).
  align_sent_log: {
    description: "External actions (email, chat, PR, push, Drive, VM) with status and receipt. Check before sending so nothing goes out twice. Default: this mission, last 7d.",
    inputSchema: {
      type: "object",
      properties: { mission_id: S, window: { enum: ["24h", "7d", "30d"] }, status: { enum: ["pending", "sent", "drafted", "failed", "blocked"] }, limit: { type: "integer" } },
    },
  },
  // An agent's watch is confined by engine/watches.ts (no shell command, its own session and mission, paths it may
  // read) and an agent cannot cancel a watch a person set, so the tool loosens nothing (PLAN PR 5 task 11) and is also
  // listed in observation mode. 496 bytes as listed with its joining comma (plans/pr5.md section 5.2), under the
  // 500-byte share.
  align_watch: {
    description: "Zero-token watch: add|list|cancel. kind: pid, file_mtime, file_regex, github_pr, github_ci, session_done, session_idle; target {pid|path,contains|pr,repo|run_id|session_id}. auto_heal wakes a session on CI failure. No shell commands.",
    inputSchema: { type: "object", properties: { action: { enum: ["add", "list", "cancel"] }, kind: S, target: O, auto_heal: { type: "boolean" }, watch_id: S }, required: ["action"] },
  },
};
export const MISSION_TOOL_NAMES = ["align_audit", "align_handoff", "align_delegate", "align_mode", "align_sent_log", "align_watch"];

// D50 applies to every MCP profile. The default endpoint accepts legacy inputs but advertises
// only the controls a peer can use. Keep the original LISTED catalog for compatibility checks.
export const SUPERVISOR_LISTED: typeof LISTED = {
  ...LISTED,
  align_steer: {
    description: "Send a message from another agent session to a session or workstream (target: session_id or {session_id}|{workstream_id}). Use mid_turn_advisory for the next tool call or next_turn for the next prompt. Interrupts become advisories and stop gates become next-turn messages. Only a person can set guardrails, force delivery or answer escalations. Returns delivery_state. Review it before assuming it arrived.",
    inputSchema: MISSION_LISTED.align_steer.inputSchema,
  },
};

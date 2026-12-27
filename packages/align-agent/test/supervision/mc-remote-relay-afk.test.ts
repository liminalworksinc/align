// Remote Control Bridge, Cross-Harness Baton Relay (`align relay`), AFK Autopilot (`align afk` / `align back`),
// and opt-in Slack Remote Control escalation (`align remote allow-escalate`).
// Every repo, mission, session, lane, URL, user, channel, token, and payload in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/supervision/db/open.ts";
import {
  AfkError,
  enterAfk,
  exitAfk,
  formatAfkDelta,
  parseAfkDuration,
} from "../../src/supervision/engine/afk.ts";
import { anyVerifier, bindConfirmation, recordConfirmation } from "../../src/supervision/engine/confirm.ts";
import {
  decideFailover,
  openFailover,
  relayFailover,
  setFailoverTarget,
} from "../../src/supervision/engine/failover.ts";
import { afkHoldsAlerts, callHoldsAlerts, callOff, callOn, readAfk, readFleet } from "../../src/supervision/engine/fleet.ts";
import { PACKET_JSON_MAX_BYTES, readPacket } from "../../src/supervision/engine/handoff.ts";
import { getLaunch, listLaunches, recordLaunch } from "../../src/supervision/engine/launch.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { planDelivery } from "../../src/supervision/engine/notify.ts";
import { createFailoverBatonDispatch, RelayError, relayMissionBaton } from "../../src/supervision/engine/relay.ts";
import {
  assertHumanRemoteControl,
  extractRemoteControlUrl,
  formatRemoteControlSummary,
  preflightRemoteControl,
  RemoteControlError,
  RemoteUrlRegistry,
  validateRemoteControlUrl,
} from "../../src/supervision/engine/remote-control.ts";
import {
  afkCommand,
  backCommand,
  relayCommand,
  remoteEscalateCommand,
} from "../../src/supervision/relay-afk-cli.ts";
import {
  isRemoteEscalateEnabled,
  readSlackConfig,
  remoteEscalateBinding,
  remoteEscalateConfirmed,
  remoteEscalateRequest,
  remoteEscalateSha256,
  writeSlackConfig,
} from "../../src/supervision/remote/config.ts";
import { handleDecision, type DecisionDeps } from "../../src/supervision/remote/decisions.ts";
import {
  REMOTE_ESCALATE_DISABLED_TEXT,
  REMOTE_ESCALATE_DISMISSED_TEXT,
  REMOTE_ESCALATE_STARTED_TEXT,
  remoteEscalateActionId,
  remoteEscalatePayloadSha256,
  stuckRemoteCard,
} from "../../src/supervision/remote/remote-text.ts";
import { cardBlocks } from "../../src/supervision/remote/slack.ts";
import { bindMessage, mintToken, newTokenKey, remoteVerifier } from "../../src/supervision/remote/tokens.ts";
import type { RemoteDecisionEvent } from "../../src/supervision/remote/transport.ts";
import { remoteSetupConfirmed } from "../../src/supervision/workers/watchdog.ts";
import {
  APPROVER,
  CHANNEL,
  FIRST_TS,
  STRANGER,
  TEAM,
  confirmSlackSetup,
  slackConfig,
  slackSummary,
  textTypes,
} from "./mc-support/fake-slack.ts";
import {
  FAKE_DEVICE_ID,
  MC_T0,
  fakeApprovalPort,
  fakeSignature,
  fakeVerifier,
  seedMission,
  seedPendingSend,
  seedSession,
} from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const T = MC_T0;
const SEC = 1_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const REF = `${CHANNEL}:${FIRST_TS}`;
const UUID_1 = "11111111-2222-4333-8444-555555555555";
const UUID_2 = "22222222-3333-4444-8555-666666666666";

function counterBytes(seed = 1): (n: number) => Buffer {
  let calls = 0;
  return (n) => {
    calls += 1;
    return Buffer.from(createHash("sha256").update(`synthetic-pr3:${seed}:${calls}`).digest().subarray(0, n));
  };
}

function seedLane(
  db: ReturnType<typeof tmpDb>["db"],
  o: {
    lane_id: string;
    mission_id: string;
    repo_root?: string;
    worktree_path?: string;
    git_branch?: string;
    base_branch?: string;
    port_start?: number;
    port_end?: number;
    leases?: string[];
    owner_session_id?: string | null;
    owner_harness?: string | null;
    status?: "active" | "verified" | "landed" | "abandoned";
    updated_at?: number;
  },
): void {
  const repo = o.repo_root ?? "/synthetic/relay-repo";
  const wt = o.worktree_path ?? `/synthetic/relay-repo.worktrees/${o.lane_id.replace(/^ln_/, "")}`;
  db.prepare(
    `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, leased_globs_json, owner_session_id, owner_harness, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    o.lane_id,
    o.mission_id,
    repo,
    wt,
    o.git_branch ?? `lane/${o.lane_id.replace(/^ln_/, "")}`,
    o.base_branch ?? "main",
    o.port_start ?? 24100,
    o.port_end ?? 24109,
    JSON.stringify(o.leases ?? ["src/relay/**"]),
    o.owner_session_id ?? null,
    o.owner_harness ?? null,
    o.status ?? "active",
    T - HOUR,
    o.updated_at ?? T,
  );
}

// ====================================================================================================================
// 1. Remote Control Bridge (`engine/remote-control.ts`)
// ====================================================================================================================

test("validateRemoteControlUrl and extractRemoteControlUrl enforce strict origin validation and reject untrusted URLs", () => {
  // Trusted vendor origins
  const claudeOk = validateRemoteControlUrl("https://claude.ai/code/session_synth_01");
  assert.equal(claudeOk.ok, true);
  if (claudeOk.ok) {
    assert.equal(claudeOk.harness, "claude-code");
    assert.equal(claudeOk.origin, "https://claude.ai");
  }

  const codexOk = validateRemoteControlUrl("https://chatgpt.com/codex/session_synth_02", { harness: "codex" });
  assert.equal(codexOk.ok, true);
  if (codexOk.ok) {
    assert.equal(codexOk.harness, "codex");
    assert.equal(codexOk.origin, "https://chatgpt.com");
  }

  // Configured Codex HTTPS and WSS endpoints
  const cfgHttps = validateRemoteControlUrl("https://codex.example.test/remote/s1", {
    harness: "codex",
    allowedEndpoints: ["https://codex.example.test/remote"],
  });
  assert.equal(cfgHttps.ok, true);
  const cfgWss = validateRemoteControlUrl("wss://codex.example.test:8443/ws/s1", {
    harness: "codex",
    allowedEndpoints: ["wss://codex.example.test:8443/ws"],
  });
  assert.equal(cfgWss.ok, true);

  // Harness mismatch rejected
  assert.equal(validateRemoteControlUrl("https://claude.ai/code/s1", { harness: "codex" }).ok, false);
  assert.equal(validateRemoteControlUrl("https://chatgpt.com/codex/s1", { harness: "claude-code" }).ok, false);

  // Untrusted schemes, hosts, lookalikes, userinfo, non-default ports, root-only paths, control chars
  const badUrls = [
    "javascript:alert(1)",
    "javascript://claude.ai/%0aalert(1)",
    "file:///Users/synthetic/secret.txt",
    "data:text/html,<script>alert(1)</script>",
    "http://claude.ai/code/session_1",
    "ws://codex.example.test/ws/s1",
    "https://evil.example.test/code/session_1",
    "https://claude.ai.evil.example.test/code/session_1",
    "https://notclaude.ai/code/session_1",
    "https://claude.ai@evil.example.test/code/session_1",
    "https://user:pass@claude.ai/code/session_1",
    "https://claude.ai:8443/code/session_1",
    "https://claude.ai/",
    "https://chatgpt.com/",
    "https://claude.ai/code/session_1\nhttps://evil.example.test/",
    "https://codex.example.test/other/s1",
  ];
  for (const bad of badUrls) {
    assert.equal(
      validateRemoteControlUrl(bad, { allowedEndpoints: ["https://codex.example.test/remote"] }).ok,
      false,
      `must reject ${bad}`,
    );
  }

  // Extraction from ANSI-decorated stdout ignores untrusted URLs and never smuggles nested URLs
  const evilOutput = "Visit https://evil.example.test/?next=https://claude.ai/code/smuggled or javascript:alert(1)";
  assert.equal(extractRemoteControlUrl(evilOutput), null);

  const realLikeOutput = [
    "Starting Claude Code Remote Control...",
    "\u001b[36mOpen on phone: https://claude.ai/code/session_synth_99.\u001b[0m",
    "Scan QR code above.",
  ].join("\n");
  const extracted = extractRemoteControlUrl(realLikeOutput, { harness: "claude-code" });
  assert.ok(extracted);
  assert.equal(extracted.url, "https://claude.ai/code/session_synth_99");

  // OSC 8 hyperlink extraction
  const osc8 = "\u001b]8;;https://chatgpt.com/codex/session_osc8\u0007Open Codex\u001b]8;;\u0007";
  const extractedOsc = extractRemoteControlUrl(osc8, { harness: "codex" });
  assert.ok(extractedOsc);
  assert.equal(extractedOsc.url, "https://chatgpt.com/codex/session_osc8");
});

test("RemoteUrlRegistry keeps URLs in memory only with TTL and persists only launches.remote_url_expires_at in SQLite", () => {
  const { db } = tmpDb();
  const mission = seedMission(db, { title: "remote-bridge" });
  const launch = recordLaunch(
    db,
    {
      mission_id: mission.mission_id,
      harness: "claude-code",
      recipe: "remote",
      exec_mode: "remote",
      launched_by: "human_cli",
    },
    T,
  );

  const registry = new RemoteUrlRegistry();
  const url = "https://claude.ai/code/session_in_memory_only_synth";
  const entry = registry.register(
    {
      launch_id: launch.launch_id,
      mission_id: mission.mission_id,
      harness: "claude-code",
      url,
      ttl_ms: 2 * HOUR,
      db,
    },
    T,
  );
  assert.equal(entry.url, url);
  assert.equal(entry.expires_at, T + 2 * HOUR);
  assert.equal(registry.getByLaunch(launch.launch_id, T + MIN)?.url, url);
  assert.equal(registry.getByMission(mission.mission_id, T + MIN)?.url, url);
  assert.match(formatRemoteControlSummary(entry), /stored in memory only/);
  assert.doesNotMatch(formatRemoteControlSummary(entry), /[\u2013\u2014]/);

  // SQLite holds ONLY the expiry timestamp, NEVER the URL itself!
  const stored = getLaunch(db, launch.launch_id)!;
  assert.equal(stored.remote_url_expires_at, T + 2 * HOUR);
  const allRowsJson = JSON.stringify(db.prepare("SELECT * FROM launches").all());
  assert.equal(allRowsJson.includes("session_in_memory_only_synth"), false);
  assert.equal(allRowsJson.includes("claude.ai"), false);

  // Expires cleanly at TTL
  assert.equal(registry.getByLaunch(launch.launch_id, T + 2 * HOUR), null);
  assert.equal(registry.getByMission(mission.mission_id, T + 2 * HOUR), null);

  // Untrusted URL throws RemoteControlError
  assert.throws(
    () =>
      registry.register({
        launch_id: launch.launch_id,
        url: "https://evil.example.test/code/bad",
      }),
    (err: unknown) => err instanceof RemoteControlError && err.code === "untrusted_url",
  );

  // Agent actors are strictly rejected by assertHumanRemoteControl
  for (const agent of ["agent_cli", "agent_mcp", "auto_policy", "human_remote"]) {
    assert.throws(
      () => assertHumanRemoteControl(agent),
      (err: unknown) => err instanceof RemoteControlError && err.code === "human_only",
    );
  }
  assert.doesNotThrow(() => assertHumanRemoteControl("human_cli"));
  assert.doesNotThrow(() => assertHumanRemoteControl("human_ui"));
});

test("preflightRemoteControl warns on ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL and notes claude doctor", () => {
  const clean = preflightRemoteControl("claude", {}, { platform: "darwin" });
  assert.equal(clean.ok, true);
  assert.equal(clean.warnings.length, 0);
  assert.match(clean.eligibility_hint, /claude doctor/);

  const withKey = preflightRemoteControl("claude-code", { ANTHROPIC_API_KEY: "sk-ant-synthetic" }, { platform: "darwin" });
  assert.equal(withKey.ok, true);
  assert.ok(withKey.warnings.some((w) => w.includes("ANTHROPIC_API_KEY") && w.includes("claude doctor")));

  const withBase = preflightRemoteControl("claude", { ANTHROPIC_BASE_URL: "https://proxy.example.test" }, { platform: "darwin" });
  assert.ok(withBase.warnings.some((w) => w.includes("ANTHROPIC_BASE_URL")));

  const withBoth = preflightRemoteControl(
    "claude",
    { ANTHROPIC_API_KEY: "sk-ant-synthetic", ANTHROPIC_BASE_URL: "https://proxy.example.test" },
    { platform: "linux" },
  );
  assert.ok(withBoth.warnings.some((w) => w.includes("ANTHROPIC_API_KEY") && w.includes("ANTHROPIC_BASE_URL")));

  const unsupported = preflightRemoteControl("cursor", {});
  assert.equal(unsupported.ok, false);
  assert.ok(unsupported.blockers.length > 0);
});

// ====================================================================================================================
// 2. Slack Cards, Opt-In `allow_remote_escalate`, and Decision Gate
// ====================================================================================================================

test("stuckRemoteCard and cardBlocks show a safe tap-to-open Remote Control link and silently drop untrusted URLs", () => {
  const missionId = "ms_0123456789abcdef";
  const preArmed = stuckRemoteCard({
    mission_id: missionId,
    mission_title: "Checkout refactor",
    reason: "Waiting for confirmation on schema design",
    remote_url: "https://claude.ai/code/session_prearmed_synth",
  });
  assert.equal(preArmed.remote_url, "https://claude.ai/code/session_prearmed_synth");
  const built = cardBlocks(preArmed);
  assert.ok(textTypes(built).every((t) => t === "plain_text"), "all Slack text objects remain plain_text");
  const blocks = built.blocks as { type: string; block_id?: string; elements?: { type: string; url?: string; text: { text: string } }[] }[];
  const linkBlock = blocks.find((b) => b.block_id === "remote_control_link");
  assert.ok(linkBlock);
  assert.equal(linkBlock.elements?.[0]?.url, "https://claude.ai/code/session_prearmed_synth");
  assert.equal(linkBlock.elements?.[0]?.text.text, "Open in Remote Control");

  // Untrusted URLs (javascript:, file:, evil host) are NEVER rendered into Slack blocks
  for (const evil of ["javascript:alert(1)", "file:///etc/passwd", "https://evil.example.test/code/1"]) {
    const evilCard = stuckRemoteCard({
      mission_id: missionId,
      reason: "Stuck",
      remote_url: evil,
    });
    assert.equal(evilCard.remote_url, undefined);
    const evilBuilt = cardBlocks({ ...evilCard, remote_url: evil });
    const hasLink = (evilBuilt.blocks as { block_id?: string }[]).some((b) => b.block_id === "remote_control_link");
    assert.equal(hasLink, false, `must drop untrusted URL ${evil}`);
  }
});

test("remote_escalate decision is OFF by default, requires confirmed allow_remote_escalate + allowlist + single-use HMAC, and never approves outbound sends", async () => {
  const { db, home } = tmpDb();
  const mission = seedMission(db, { title: "escalate-mission" });
  const key = newTokenKey(counterBytes(11));
  const pinned = fakeVerifier();
  const verifier = anyVerifier(pinned, remoteVerifier(key));
  const cfg = confirmSlackSetup(db, slackConfig(), T);
  writeSlackConfig(home, cfg);

  const actionId = remoteEscalateActionId(mission.mission_id);
  const payloadHash = remoteEscalatePayloadSha256(mission.mission_id, null);

  let escalateCalls = 0;
  const resolved: string[] = [];
  const makeDeps = (over: Partial<DecisionDeps> = {}): DecisionDeps => ({
    db,
    home,
    key,
    verifier,
    allowlist: () => ({ team_id: TEAM, users: new Set([APPROVER]) }),
    dispatch: null,
    wake: null,
    resolve: async (_ref, text) => void resolved.push(text),
    refresh: async () => false,
    escalateRemote: async () => {
      escalateCalls += 1;
      return { ok: true, url: "https://claude.ai/code/session_escalated_synth", harness: "claude-code" };
    },
    ...over,
  });

  const mintEscalate = (seed: number, msgRef = REF) => {
    const token = mintToken(
      db,
      key,
      { transport: "slack", action_kind: "watch", action_id: actionId, payload_sha256: payloadHash, allowed: ["approve", "deny", "pause"] },
      T,
      counterBytes(seed),
    );
    bindMessage(db, token, msgRef);
    return token;
  };

  const makeEv = (token: string, over: Partial<RemoteDecisionEvent> = {}): RemoteDecisionEvent => ({
    transport: "slack",
    actor_id: APPROVER,
    action_id: actionId,
    approval_token: token,
    decision: "approve",
    received_at: T + SEC,
    team_id: TEAM,
    message_ref: REF,
    ...over,
  });

  // 1. Default OFF: allow_remote_escalate is absent/false -> refused
  assert.equal(isRemoteEscalateEnabled(cfg), false);
  assert.equal(remoteEscalateConfirmed(db, verifier, cfg), false);
  const tokOff = mintEscalate(1);
  const resOff = await handleDecision(makeEv(tokOff), makeDeps(), T + 2 * SEC);
  assert.equal(resOff.applied, false);
  assert.equal(resOff.result, REMOTE_ESCALATE_DISABLED_TEXT);
  assert.equal(escalateCalls, 0);

  // 2. Tampering slack.json to set allow_remote_escalate: true WITHOUT signed confirmation -> STILL refused!
  writeSlackConfig(home, { ...cfg, allow_remote_escalate: true, remote_escalate_proof_id: null });
  assert.equal(remoteEscalateConfirmed(db, verifier, readSlackConfig(home).state === "ok" ? (readSlackConfig(home) as { cfg: typeof cfg }).cfg : null), false);
  const tokTamper = mintEscalate(2, `${CHANNEL}:1700000000.000102`);
  const resTamper = await handleDecision(makeEv(tokTamper, { message_ref: `${CHANNEL}:1700000000.000102` }), makeDeps(), T + 3 * SEC);
  assert.equal(resTamper.applied, false);
  assert.equal(resTamper.result, REMOTE_ESCALATE_DISABLED_TEXT);
  assert.equal(escalateCalls, 0);

  // 3. Sign local human confirmation for allow_remote_escalate (and verify remote_setup proof stays valid!)
  const req = remoteEscalateRequest(cfg);
  const payload = JSON.stringify({ v: 1, kind: req.kind, what: req.what, device_id: FAKE_DEVICE_ID, decided_at: T + 4 * SEC });
  const proofId = recordConfirmation(
    db,
    req,
    { method: "touch_id", payload, signature: fakeSignature(FAKE_DEVICE_ID, payload), decided_at: T + 4 * SEC },
    "human_cli",
    null,
    pinned,
    T + 4 * SEC,
  );
  assert.equal(bindConfirmation(db, proofId, remoteEscalateBinding(cfg.channel_id), T + 4 * SEC), true);
  const confirmedCfg = { ...cfg, allow_remote_escalate: true, remote_escalate_proof_id: proofId };
  writeSlackConfig(home, confirmedCfg);
  assert.equal(remoteEscalateConfirmed(db, verifier, confirmedCfg), true);
  // Existing remote_setup proof MUST NOT be disrupted by remote_escalate binding!
  assert.equal(remoteSetupConfirmed({ db, verifier: { current: pinned } }, slackSummary(confirmedCfg)), true);

  // 4. Stranger (not allowlisted) is still rejected
  const tokOk = mintEscalate(3, `${CHANNEL}:1700000000.000103`);
  const resStranger = await handleDecision(
    makeEv(tokOk, { actor_id: STRANGER, message_ref: `${CHANNEL}:1700000000.000103` }),
    makeDeps(),
    T + 5 * SEC,
  );
  assert.equal(resStranger.applied, false);
  assert.equal(escalateCalls, 0);

  // 5. Allowlisted user with single-use HMAC token succeeds once and cannot replay!
  const resOk = await handleDecision(makeEv(tokOk, { message_ref: `${CHANNEL}:1700000000.000103` }), makeDeps(), T + 6 * SEC);
  assert.equal(resOk.applied, true);
  assert.ok(resOk.result.startsWith(REMOTE_ESCALATE_STARTED_TEXT));
  assert.ok(resOk.result.includes("https://claude.ai/code/session_escalated_synth"));
  assert.equal(escalateCalls, 1);

  // Replay refused
  const resReplay = await handleDecision(makeEv(tokOk, { message_ref: `${CHANNEL}:1700000000.000103` }), makeDeps(), T + 7 * SEC);
  assert.equal(resReplay.applied, false);
  assert.equal(escalateCalls, 1);

  // 6. Dismiss button works without starting Remote Control
  const tokDeny = mintEscalate(4, `${CHANNEL}:1700000000.000104`);
  const resDeny = await handleDecision(makeEv(tokDeny, { decision: "deny", message_ref: `${CHANNEL}:1700000000.000104` }), makeDeps(), T + 8 * SEC);
  assert.equal(resDeny.applied, true);
  assert.equal(resDeny.result, REMOTE_ESCALATE_DISMISSED_TEXT);
  assert.equal(escalateCalls, 1);

  // 7. Outbound email send CANNOT be approved from Slack even with allow_remote_escalate enabled
  const sendSession = seedSession(db, { session_id: "ses_send_hold", harness: "claude-code", mission_id: mission.mission_id });
  const sendHash = createHash("sha256").update("synthetic-outbound-email").digest("hex");
  seedPendingSend(db, {
    action_id: "ea_112233445566",
    session_id: sendSession.session_id,
    mission_id: mission.mission_id,
    harness: "claude-code",
    channel: "email",
    operation: "send",
    recipient_or_target: "person@example.test",
    subject_or_summary: "Launch announcement",
    preview: "Full synthetic email body",
    payload_sha256: sendHash,
    ts: T + 8 * SEC,
  });
  const sendToken = mintToken(
    db,
    key,
    { transport: "slack", action_kind: "external_action", action_id: "ea_112233445566", payload_sha256: sendHash, allowed: ["approve", "deny", "pause"] },
    T + 8 * SEC,
    counterBytes(5),
  );
  bindMessage(db, sendToken, `${CHANNEL}:1700000000.000105`);
  const sendRes = await handleDecision(
    {
      transport: "slack",
      actor_id: APPROVER,
      action_id: "ea_112233445566",
      approval_token: sendToken,
      decision: "approve",
      received_at: T + 9 * SEC,
      team_id: TEAM,
      message_ref: `${CHANNEL}:1700000000.000105`,
    },
    makeDeps(),
    T + 9 * SEC,
  );
  assert.equal(sendRes.applied, false);
  const actionStatus = (db.prepare("SELECT status FROM external_actions WHERE action_id = 'ea_112233445566'").get() as { status: string }).status;
  assert.equal(actionStatus, "pending_approval", "outbound email remains pending local approval");
});

// ====================================================================================================================
// 3. Cross-Harness Baton Relay (`engine/relay.ts`) + Failover Wiring (`engine/failover.ts`)
// ====================================================================================================================

test("relayMissionBaton atomically refreshes <=2.4KB handoff, pauses outgoing session, transfers lane & leases, and records launch", () => {
  const { db, home } = tmpDb();
  const mission = seedMission(db, { title: "baton-mission", repo_root: "/synthetic/relay-repo", git_branch: "feat/baton" });
  const wt = "/synthetic/relay-repo.worktrees/baton-a";
  const outgoing = seedSession(db, {
    session_id: "ses_claude_out",
    harness: "claude-code",
    mission_id: mission.mission_id,
    repo_root: "/synthetic/relay-repo",
    cwd: wt,
    status: "active",
    last_active_at: T - MIN,
  });
  seedLane(db, {
    lane_id: "ln_baton-a",
    mission_id: mission.mission_id,
    repo_root: "/synthetic/relay-repo",
    worktree_path: wt,
    leases: ["src/relay/**", "test/relay/**"],
    owner_session_id: outgoing.session_id,
    owner_harness: "claude-code",
  });
  const oldLaunch = recordLaunch(
    db,
    {
      mission_id: mission.mission_id,
      lane_id: "ln_baton-a",
      session_id: outgoing.session_id,
      harness: "claude-code",
      exec_mode: "bg",
      launched_by: "human_cli",
    },
    T - 10 * MIN,
  );

  // Dry-run mutates nothing!
  const dry = relayMissionBaton(
    db,
    { mission_id: mission.mission_id, to: "codex", actor: "human_cli", dry_run: true },
    { home, now: () => T },
  );
  assert.equal(dry.dry_run, true);
  assert.equal(dry.launch_id, null);
  assert.deepEqual(dry.outgoing_paused, [outgoing.session_id]);
  assert.equal(dry.lane_id, "ln_baton-a");
  assert.ok(dry.handoff.bytes <= PACKET_JSON_MAX_BYTES);
  assert.equal((db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(outgoing.session_id) as { status: string }).status, "active");
  assert.equal(readPacket(db, mission.mission_id), null);
  assert.equal(listLaunches(db, { mission_id: mission.mission_id }).length, 1);

  // Real baton relay: Claude Code -> Codex
  const res = relayMissionBaton(
    db,
    { mission_id: mission.mission_id, to: "codex", actor: "human_cli", mode: "draft_only", exec_mode: "bg" },
    { home, now: () => T + SEC, localTerminal: true },
  );
  assert.equal(res.ok, true);
  assert.equal(res.dry_run, false);
  assert.equal(res.from_harness, "claude-code");
  assert.equal(res.to_harness, "codex");
  assert.equal(res.lane_id, "ln_baton-a");
  assert.equal(res.worktree_path, wt);
  assert.deepEqual(res.leased_globs, ["src/relay/**", "test/relay/**"]);
  assert.deepEqual(res.outgoing_paused, [outgoing.session_id]);
  assert.ok(res.handoff.bytes <= PACKET_JSON_MAX_BYTES);
  assert.ok(res.launch_id);

  // Handoff packet stored and verified
  const pkt = readPacket(db, mission.mission_id)!;
  assert.ok(pkt);
  assert.equal(pkt.packet_sha256, res.handoff.sha256);

  // Outgoing Claude session is paused and marked handed off; old launch ended
  const outRow = db.prepare("SELECT status, handoff_sha, handoff_at FROM sessions WHERE session_id = ?").get(outgoing.session_id) as {
    status: string;
    handoff_sha: string | null;
    handoff_at: number | null;
  };
  assert.deepEqual({ ...outRow }, { status: "paused", handoff_sha: res.handoff.sha256, handoff_at: T + SEC });
  assert.equal(getLaunch(db, oldLaunch.launch_id)?.ended_at, T + SEC);

  // Lane ownership transferred cleanly to Codex while keeping exact worktree & leases
  const laneRow = db.prepare("SELECT owner_session_id, owner_harness, worktree_path, leased_globs_json FROM lanes WHERE lane_id = 'ln_baton-a'").get() as {
    owner_session_id: string | null;
    owner_harness: string | null;
    worktree_path: string;
    leased_globs_json: string;
  };
  assert.deepEqual({ ...laneRow }, {
    owner_session_id: null,
    owner_harness: "codex",
    worktree_path: wt,
    leased_globs_json: JSON.stringify(["src/relay/**", "test/relay/**"]),
  });

  // LaunchSpec built for Codex in the lane worktree with Turn-0 handoff prompt
  assert.equal(res.spec.bin, "codex");
  assert.ok(res.spec.args.includes("-C") && res.spec.args.includes(wt));
  assert.ok(res.spec.args.includes("-s") && res.spec.args.includes("workspace-write"));
  const promptArg = res.spec.args[res.spec.args.length - 1];
  assert.ok(promptArg.includes("[Align handoff]"));

  // New launch recorded via launch.ts recordLaunch
  const newLaunch = getLaunch(db, res.launch_id!)!;
  assert.equal(newLaunch.harness, "codex");
  assert.equal(newLaunch.lane_id, "ln_baton-a");
  assert.equal(newLaunch.recipe, "relay");

  // Relay back Codex -> Claude Code binds pre-assigned UUID immediately
  const back = relayMissionBaton(
    db,
    { mission_id: mission.mission_id, to: "claude", actor: "human_cli", exec_mode: "bg" },
    { home, now: () => T + 5 * MIN, newSessionId: () => UUID_1 },
  );
  assert.equal(back.to_harness, "claude-code");
  assert.equal(back.session_id, UUID_1);
  const backLane = db.prepare("SELECT owner_session_id, owner_harness FROM lanes WHERE lane_id = 'ln_baton-a'").get() as {
    owner_session_id: string | null;
    owner_harness: string | null;
  };
  assert.deepEqual({ ...backLane }, { owner_session_id: UUID_1, owner_harness: "claude-code" });
});

test("relayMissionBaton preserves stricter human locks, rejects agents, and integrates cleanly with engine/failover.ts", async () => {
  const { db, home } = tmpDb();
  const mission = seedMission(db, { title: "locked-failover-mission", repo_root: "/synthetic/locked-repo" });
  const ses = seedSession(db, { session_id: "ses_limited_cc", harness: "claude-code", mission_id: mission.mission_id, status: "active" });
  seedLane(db, {
    lane_id: "ln_locked-a",
    mission_id: mission.mission_id,
    repo_root: "/synthetic/locked-repo",
    owner_session_id: ses.session_id,
    owner_harness: "claude-code",
  });

  // Human sets design_only lock on mission -> relay requesting draft_only MUST clamp to design_only!
  setMode(
    db,
    { scope: "mission", target_id: mission.mission_id, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "human review lock", set_by: "human_cli" },
    T,
    "darwin",
  );

  // Agents cannot call relay directly
  assert.throws(
    () => relayMissionBaton(db, { mission_id: mission.mission_id, to: "codex", actor: "agent_cli" }, { home, now: () => T + SEC }),
    (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
  );
  // Approved failover cannot launch Remote Control
  assert.throws(
    () => relayMissionBaton(db, { mission_id: mission.mission_id, to: "codex", actor: "failover_approved", exec_mode: "remote" }, { home, now: () => T + SEC }),
    (err: unknown) => err instanceof RelayError && err.code === "human_only",
  );

  // Usage-limit failover invokes Baton relay cleanly via createFailoverBatonDispatch
  const fo = openFailover(
    db,
    { session_id: ses.session_id, mission_id: mission.mission_id, from_harness: "claude-code", reason: "usage_limit", detail: "" },
    T + 2 * SEC,
  )!;
  setFailoverTarget(db, fo.failover_id, "codex", T + 2 * SEC);

  let spawnedMode: string | null = null;
  const batonDispatch = createFailoverBatonDispatch({
    home,
    mode: "draft_only",
    spawn: async (r) => {
      spawnedMode = r.spec.effective.mode;
      return { ok: true };
    },
  });
  const decided = await decideFailover(db, fo.failover_id, { decision: "failover", by: "human_cli", via: null }, batonDispatch, T + 3 * SEC);
  assert.equal(decided.status, "dispatched");
  assert.equal(decided.to_harness, "codex");
  assert.match(decided.note ?? "", /Passed baton to Codex in lane ln_locked-a/);
  // Human design_only lock was preserved!
  assert.equal(spawnedMode, "design_only");

  // Also test relayFailover convenience wrapper directly
  const ses2 = seedSession(db, { session_id: "ses_limited_cx", harness: "codex", mission_id: mission.mission_id, status: "active" });
  const fo2 = openFailover(
    db,
    { session_id: ses2.session_id, mission_id: mission.mission_id, from_harness: "codex", reason: "overload", detail: "" },
    T + 40 * MIN,
  )!;
  const decided2 = await relayFailover(
    db,
    fo2.failover_id,
    { decision: "failover", by: "human_remote", via: "slack", to: "claude-code" },
    async (innerDb, input, now) => {
      const r = relayMissionBaton(
        innerDb,
        { mission_id: input.mission_id, to: input.harness, actor: "failover_approved", failover_id: fo2.failover_id, from_session_id: input.from_session_id },
        { home, now: () => now, newSessionId: () => UUID_2 },
      );
      return { ok: true, note: `Passed baton to Claude Code (${r.launch_id}).`, session_id: r.session_id, launch_id: r.launch_id };
    },
    T + 41 * MIN,
  );
  assert.equal(decided2.status, "dispatched");
  assert.equal(decided2.to_harness, "claude-code");
});

// ====================================================================================================================
// 4. AFK Autopilot (`engine/afk.ts` + `engine/fleet.ts`)
// ====================================================================================================================

test("enterAfk tightens unlocked missions, holds alerts only for humans, coexists with on_a_call, and exitAfk computes full 10s executive delta", () => {
  const { db, home } = tmpDb();
  const mOpen = seedMission(db, { title: "open-feature" });
  const mDesign = seedMission(db, { title: "locked-design" });
  setMode(
    db,
    { scope: "mission", target_id: mDesign.mission_id, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: "human design lock", set_by: "human_cli" },
    T - HOUR,
    "darwin",
  );

  // Parse duration helper checks
  assert.equal(parseAfkDuration("30m"), 30 * MIN);
  assert.equal(parseAfkDuration("2h"), 2 * HOUR);
  assert.equal(parseAfkDuration("1h30m"), 90 * MIN);
  assert.equal(parseAfkDuration("0m"), null);
  assert.equal(parseAfkDuration("invalid"), null);

  // Agents CANNOT self-arm Remote Control
  assert.throws(
    () => enterAfk(db, { actor: "agent_cli", arm_remote_mission_id: mOpen.mission_id, now: T, platform: "darwin" }),
    (err: unknown) => err instanceof AfkError && err.code === "human_only",
  );
  // Windows refuses --arm-remote
  assert.throws(
    () => enterAfk(db, { actor: "human_cli", arm_remote_mission_id: mOpen.mission_id, now: T, platform: "win32" }),
    (err: unknown) => err instanceof AfkError && err.code === "unsupported_platform",
  );

  // An agent calling enterAfk without arm_remote does NOT hold alerts (matches callHoldsAlerts invariant!)
  const agentAfk = enterAfk(db, { actor: "agent_cli", now: T, platform: "darwin" });
  assert.equal(agentAfk.holds_alerts, false);
  assert.equal(afkHoldsAlerts(db, T), false);
  assert.equal(callHoldsAlerts(db), false);
  assert.deepEqual(planDelivery(db, { channel: "desktop", severity: "low" }, {}, T), { kind: "deliver" });
  // Clear agent AFK before human AFK test
  exitAfk(db, { now: T + SEC });

  // Turn on On a Call separately to prove AFK never breaks on_a_call pause/resume semantics
  callOn(db, home, T + 2 * SEC, "human_cli", "darwin");
  assert.equal(readFleet(db).on_a_call, true);

  // Human enters AFK with --arm-remote and --until 3h
  const afkStart = T + 10 * SEC;
  const entered = enterAfk(db, {
    actor: "human_cli",
    home,
    arm_remote_mission_id: mOpen.mission_id,
    duration_ms: 3 * HOUR,
    now: afkStart,
    platform: "darwin",
  });
  assert.equal(entered.holds_alerts, true);
  assert.equal(entered.low_priority_suppressed, true);
  assert.equal(entered.armed_remote_mission_id, mOpen.mission_id);
  assert.equal(entered.until, afkStart + 3 * HOUR);
  assert.ok(entered.already_locked_missions.includes(mDesign.mission_id), "design_only mission was not weakened or duplicated");
  assert.equal(readAfk(db, afkStart).remote_mission_id, mOpen.mission_id);

  // End the call while AFK is still on: AFK STILL holds low-priority desktop/terminal alerts while Slack delivers!
  callOff(db, home, afkStart + MIN);
  assert.equal(readFleet(db).on_a_call, false);
  assert.equal(readAfk(db, afkStart + 2 * MIN).active, true);
  assert.equal(callHoldsAlerts(db), true);
  assert.equal(afkHoldsAlerts(db, afkStart + 2 * MIN), true);
  assert.equal(afkHoldsAlerts(db, afkStart + 4 * HOUR), false, "AFK alert hold expires after --until");
  assert.deepEqual(planDelivery(db, { channel: "desktop", severity: "low" }, {}, afkStart + 2 * MIN), { kind: "suppress", reason: "on_a_call" });
  assert.deepEqual(planDelivery(db, { channel: "terminal", severity: "medium" }, {}, afkStart + 2 * MIN), { kind: "suppress", reason: "on_a_call" });
  assert.deepEqual(planDelivery(db, { channel: "slack", severity: "high" }, { remoteConfigured: true }, afkStart + 2 * MIN), { kind: "deliver" });

  // Seed activity that happened while AFK:
  // 1) Verified lane ready to land
  seedLane(db, {
    lane_id: "ln_ready-1",
    mission_id: mOpen.mission_id,
    status: "verified",
    updated_at: afkStart + 10 * MIN,
  });
  // 2) Fresh UI evidence screenshot + one stale screenshot that must be excluded
  db.prepare(
    `INSERT INTO lane_ui_evidence (lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale)
     VALUES ('ln_ready-1', ?, '/checkout', 0, 0, '/synthetic/evidence/ln_ready-1/shot.png', ?, 0)`,
  ).run(mOpen.mission_id, afkStart + 12 * MIN);
  db.prepare(
    `INSERT INTO lane_ui_evidence (lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale)
     VALUES ('ln_stale', ?, '/old', 1, 0, '/synthetic/evidence/ln_stale/shot.png', ?, 1)`,
  ).run(mOpen.mission_id, afkStart + 13 * MIN);
  // 3) Pending held outbound action
  const s1 = seedSession(db, { session_id: "ses_afk_wait", harness: "claude-code", mission_id: mOpen.mission_id, status: "waiting_for_input", last_active_at: afkStart + 15 * MIN });
  seedPendingSend(db, {
    action_id: "ea_abcdef012345",
    session_id: s1.session_id,
    mission_id: mOpen.mission_id,
    harness: "claude-code",
    channel: "github_push",
    operation: "git_push",
    recipient_or_target: "origin/main",
    subject_or_summary: "Push release branch",
    ts: afkStart + 14 * MIN,
  });
  // 4) Waiting escalation + blocked rate-limit session
  db.prepare(
    `INSERT INTO escalations (escalation_id, session_id, harness, workstream_id, kind, question_text, status, created_at)
     VALUES ('esc_afk_1', ?, 'claude-code', 'ws_afk', 'decision_fork', 'Use sqlite or postgres for local cache?', 'open', ?)`,
  ).run(s1.session_id, afkStart + 15 * MIN);
  const s2 = seedSession(db, { session_id: "ses_afk_limit", harness: "codex", mission_id: mOpen.mission_id, status: "active", last_active_at: afkStart + 16 * MIN });
  db.prepare(
    `INSERT INTO agent_blocked (session_id, harness, workstream_id, ask, ask_kind, first_seen_at, seen_at)
     VALUES (?, 'codex', 'ws_afk', 'Usage limit reached', 'limit', ?, ?)`,
  ).run(s2.session_id, afkStart + 16 * MIN, afkStart + 16 * MIN);
  // 5) Spend: one pre-AFK row (excluded) + two in-AFK rows (one priced, one unpriced)
  const insSpend = db.prepare(
    `INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, cost_micros, pricing_basis, unpriced_reason)
     VALUES (?, ?, ?, ?, 'anthropic', 'sonnet', 'main', ?, ?, ?)`,
  );
  insSpend.run("req_before", afkStart - 5 * MIN, s1.session_id, "claude-code", 9_000_000, "metered", null);
  insSpend.run("req_during_1", afkStart + 20 * MIN, s1.session_id, "claude-code", 1_500_000, "metered", null);
  insSpend.run("req_during_2", afkStart + 25 * MIN, s2.session_id, "codex", null, "unpriced", "unknown_model");

  // Exit AFK (`align back`)
  const backAt = afkStart + 45 * MIN;
  const exited = exitAfk(db, { now: backAt, home, platform: "darwin" });
  assert.equal(exited.was_afk, true);
  assert.equal(exited.cleared, true);
  assert.equal(exited.afk_since_ts, afkStart);
  assert.equal(exited.duration_ms, 45 * MIN);
  assert.equal(readAfk(db, backAt).active, false);
  assert.equal(callHoldsAlerts(db), false);

  assert.equal(exited.delta.verified_lanes.length, 1);
  assert.equal(exited.delta.verified_lanes[0].land_command, "align lane land ready-1");
  assert.equal(exited.delta.ui_evidence_lanes.length, 1);
  assert.equal(exited.delta.ui_evidence_lanes[0].route, "/checkout");
  assert.equal(exited.delta.held_outbound_actions.length, 1);
  assert.equal(exited.delta.held_outbound_actions[0].action_id, "ea_abcdef012345");
  assert.ok(exited.delta.attention_sessions.some((s) => s.session_id === s1.session_id && s.kind === "waiting_for_input"));
  assert.ok(exited.delta.attention_sessions.some((s) => s.session_id === s2.session_id && s.kind === "rate_limit"));
  assert.equal(exited.delta.spend.total_micros, 1_500_000);
  assert.equal(exited.delta.spend.request_count, 2);
  assert.equal(exited.delta.spend.unpriced_count, 1);

  const rendered = formatAfkDelta(exited);
  assert.match(rendered, /align lane land ready-1/);
  assert.match(rendered, /\/checkout/);
  assert.match(rendered, /ea_abcdef012345/);
  assert.match(rendered, /\$1\.50/);
  assert.doesNotMatch(rendered, /[\u2013\u2014]/, "zero em/en dashes in executive delta");
});

test("exitAfk gracefully handles older databases without the lane_ui_evidence table", () => {
  const { db } = tmpDb();
  enterAfk(db, { actor: "human_cli", now: T, platform: "darwin" });
  db.exec("DROP TABLE lane_ui_evidence");
  const res = exitAfk(db, { now: T + 10 * MIN });
  assert.equal(res.was_afk, true);
  assert.equal(res.cleared, true);
  assert.deepEqual(res.delta.ui_evidence_lanes, []);
});

// ====================================================================================================================
// 5. CLI Commands (`relay-afk-cli.ts`) + Source Code Invariants
// ====================================================================================================================

test("CLI commands relayCommand, afkCommand, backCommand, and remoteEscalateCommand support --dry-run, --json, human checks, and Windows refusal", async () => {
  const root = fs.realpathSync(tmpDir("align-pr3-cli-"));
  const sup = path.join(root, ".align-local");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = { HOME: root, ALIGN_HOME: sup };

  const db = openDb(path.join(sup, "align.db"));
  const mission = seedMission(db, { title: "cli-baton-mission", repo_root: "/synthetic/cli-repo" });
  seedSession(db, { session_id: "ses_cli_cc", harness: "claude-code", mission_id: mission.mission_id, status: "active" });
  seedLane(db, {
    lane_id: "ln_cli-a",
    mission_id: mission.mission_id,
    repo_root: "/synthetic/cli-repo",
    owner_session_id: "ses_cli_cc",
    owner_harness: "claude-code",
  });
  const cfg = confirmSlackSetup(db, slackConfig(), T);
  writeSlackConfig(sup, cfg);
  db.close();

  const capture = () => {
    let out = "";
    let err = "";
    return {
      io: { out: (t: string) => void (out += t), err: (t: string) => void (err += t) },
      get out() { return out; },
      get err() { return err; },
    };
  };

  // 1. `align relay --dry-run --json`
  const rDry = capture();
  const cRelayDry = await relayCommand([mission.mission_id, "--to", "codex", "--dry-run", "--json"], env, {
    io: rDry.io,
    now: () => T + MIN,
    personPresent: true,
    platform: "darwin",
  });
  assert.equal(cRelayDry, 0, rDry.err);
  const relayDryJson = JSON.parse(rDry.out);
  assert.equal(relayDryJson.dry_run, true);
  assert.equal(relayDryJson.to_harness, "codex");
  assert.equal(relayDryJson.lane_id, "ln_cli-a");

  // Agent rejected for `align relay`
  const rAgent = capture();
  assert.equal(
    await relayCommand([mission.mission_id, "--to", "codex"], env, { io: rAgent.io, now: () => T + MIN, personPresent: false }),
    1,
  );
  assert.match(rAgent.err, /can only be run by a person/);

  // Real `align relay` with mocked background runner
  const rLive = capture();
  let bgCalled = false;
  const cRelayLive = await relayCommand([mission.mission_id, "--to", "codex", "--exec-mode", "bg"], env, {
    io: rLive.io,
    now: () => T + 2 * MIN,
    personPresent: true,
    platform: "darwin",
    runBackground: async () => {
      bgCalled = true;
      return { ok: true, pid: 42420, handle: "pid:42420", note: "started" };
    },
  });
  assert.equal(cRelayLive, 0, rLive.err);
  assert.equal(bgCalled, true);
  assert.match(rLive.out, /Relayed mission/);
  assert.doesNotMatch(rLive.out, /[\u2013\u2014]/);

  // 2. `align afk` + `align back --dry-run` + `align back --json`
  const aDry = capture();
  assert.equal(
    await afkCommand(["--arm-remote", mission.mission_id, "--until", "2h", "--dry-run", "--json"], { ...env, ANTHROPIC_API_KEY: "sk-ant-synthetic" }, {
      io: aDry.io,
      now: () => T + 3 * MIN,
      personPresent: true,
      platform: "darwin",
    }),
    0,
    aDry.err,
  );
  const afkDryJson = JSON.parse(aDry.out);
  assert.equal(afkDryJson.dry_run, true);
  assert.ok(afkDryJson.warnings.some((w: string) => w.includes("ANTHROPIC_API_KEY")));

  const aLive = capture();
  assert.equal(
    await afkCommand(["--until", "2h"], env, { io: aLive.io, now: () => T + 4 * MIN, personPresent: true, platform: "darwin" }),
    0,
    aLive.err,
  );
  assert.match(aLive.out, /AFK autopilot active/);
  assert.doesNotMatch(aLive.out, /[\u2013\u2014]/);

  const bDry = capture();
  assert.equal(
    await backCommand(["--dry-run", "--json"], env, { io: bDry.io, now: () => T + 10 * MIN, personPresent: true, platform: "darwin" }),
    0,
    bDry.err,
  );
  assert.equal(JSON.parse(bDry.out).cleared, false);

  const bLive = capture();
  assert.equal(
    await backCommand(["--json"], env, { io: bLive.io, now: () => T + 12 * MIN, personPresent: true, platform: "darwin" }),
    0,
    bLive.err,
  );
  assert.equal(JSON.parse(bLive.out).cleared, true);

  // 3. `align remote allow-escalate status | on | off`
  const eStatus0 = capture();
  assert.equal(
    await remoteEscalateCommand(["status", "--json"], env, { io: eStatus0.io, now: () => T + 15 * MIN, platform: "darwin" }),
    0,
  );
  assert.equal(JSON.parse(eStatus0.out).allow_remote_escalate, false);

  // Refused on Windows
  const eWin = capture();
  assert.equal(
    await remoteEscalateCommand(["on"], env, { io: eWin.io, now: () => T + 15 * MIN, personPresent: true, platform: "win32" }),
    1,
  );
  assert.match(eWin.err, /Windows/);

  // Refused for agent
  const eAgent = capture();
  assert.equal(
    await remoteEscalateCommand(["on"], env, { io: eAgent.io, now: () => T + 15 * MIN, personPresent: false, platform: "darwin" }),
    1,
  );
  assert.match(eAgent.err, /can only be run by a person/);

  // Enabled with signed human confirmation (as terminal)
  const beforeTty = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    const eOn = capture();
    const codeOn = await remoteEscalateCommand(["on", "--json"], env, {
      io: eOn.io,
      now: () => T + 16 * MIN,
      clock: () => T + 16 * MIN,
      personPresent: true,
      platform: "darwin",
      approvalPort: fakeApprovalPort({ now: () => T + 16 * MIN }),
      verifier: fakeVerifier(),
    });
    assert.equal(codeOn, 0, eOn.err);
    const onJson = JSON.parse(eOn.out);
    assert.equal(onJson.allow_remote_escalate, true);
    assert.equal(onJson.confirmed, true);

    const eStatus1 = capture();
    assert.equal(
      await remoteEscalateCommand(["status", "--json"], env, {
        io: eStatus1.io,
        now: () => T + 17 * MIN,
        platform: "darwin",
        verifier: fakeVerifier(),
      }),
      0,
    );
    assert.deepEqual(
      { flag: JSON.parse(eStatus1.out).allow_remote_escalate, confirmed: JSON.parse(eStatus1.out).confirmed },
      { flag: true, confirmed: true },
    );
  } finally {
    process.stdout.isTTY = beforeTty.out;
    process.stdin.isTTY = beforeTty.in;
  }

  // Turned off (tightening: no approval window needed)
  const eOff = capture();
  assert.equal(
    await remoteEscalateCommand(["off", "--json"], env, { io: eOff.io, now: () => T + 18 * MIN, platform: "darwin" }),
    0,
    eOff.err,
  );
  assert.equal(JSON.parse(eOff.out).allow_remote_escalate, false);
  const afterCfg = readSlackConfig(sup, "darwin");
  assert.equal(afterCfg.state, "ok");
  if (afterCfg.state === "ok") assert.equal(isRemoteEscalateEnabled(afterCfg.cfg), false);
});

test("P2 #10: relayMissionBaton strictly requires an approved dispatched failover_id for failover actors", async () => {
  const { db, home } = tmpDb();
  const mission = seedMission(db, { title: "failover-auth-mission", repo_root: "/synthetic/fo-auth" });
  const otherMission = seedMission(db, { title: "other-mission", repo_root: "/synthetic/other" });
  const ses = seedSession(db, { session_id: "ses_fo_auth", harness: "claude-code", mission_id: mission.mission_id, status: "active" });

  // Missing or empty failover_id rejected for both failover_approved and human_remote.
  for (const actor of ["failover_approved", "human_remote"] as const) {
    assert.throws(
      () => relayMissionBaton(db, { mission_id: mission.mission_id, to: "codex", actor }, { home, now: () => T }),
      (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
    );
    assert.throws(
      () => relayMissionBaton(db, { mission_id: mission.mission_id, to: "codex", actor, failover_id: "   " }, { home, now: () => T }),
      (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
    );
  }

  // Prompted (unapproved) failover rejected.
  const prompted = openFailover(
    db,
    { session_id: ses.session_id, mission_id: mission.mission_id, from_harness: "claude-code", reason: "usage_limit", detail: "" },
    T,
  )!;
  setFailoverTarget(db, prompted.failover_id, "codex", T);
  assert.throws(
    () =>
      relayMissionBaton(
        db,
        { mission_id: mission.mission_id, to: "codex", actor: "failover_approved", failover_id: prompted.failover_id },
        { home, now: () => T + SEC },
      ),
    (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
  );

  // Held failover rejected.
  await decideFailover(db, prompted.failover_id, { decision: "hold", by: "human_cli", via: null }, null, T + 2 * SEC);
  assert.throws(
    () =>
      relayMissionBaton(
        db,
        { mission_id: mission.mission_id, to: "codex", actor: "failover_approved", failover_id: prompted.failover_id },
        { home, now: () => T + 3 * SEC },
      ),
    (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
  );

  // Dispatched failover for another mission or another target harness rejected; exact match succeeds!
  const foOk = openFailover(
    db,
    { session_id: ses.session_id, mission_id: mission.mission_id, from_harness: "claude-code", reason: "overload", detail: "" },
    T + 40 * MIN,
  )!;
  setFailoverTarget(db, foOk.failover_id, "codex", T + 40 * MIN);
  await decideFailover(
    db,
    foOk.failover_id,
    { decision: "failover", by: "human_cli", via: null, to: "codex" },
    async () => ({ ok: true, note: "approved", session_id: null }),
    T + 41 * MIN,
  );
  assert.throws(
    () =>
      relayMissionBaton(
        db,
        { mission_id: otherMission.mission_id, to: "codex", actor: "failover_approved", failover_id: foOk.failover_id },
        { home, now: () => T + 41 * MIN + SEC },
      ),
    (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
  );
  assert.throws(
    () =>
      relayMissionBaton(
        db,
        { mission_id: mission.mission_id, to: "claude", actor: "failover_approved", failover_id: foOk.failover_id },
        { home, now: () => T + 41 * MIN + SEC },
      ),
    (err: unknown) => err instanceof RelayError && err.code === "unauthorized_actor",
  );
  const okRes = relayMissionBaton(
    db,
    { mission_id: mission.mission_id, to: "codex", actor: "failover_approved", failover_id: foOk.failover_id, dry_run: true },
    { home, now: () => T + 41 * MIN + SEC },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.to_harness, "codex");
});

test("P1 #5: remoteEscalateSha256 binds active Slack setup proof_id so fresh slack setup invalidates earlier escalation proof", () => {
  const { db } = tmpDb();
  const pinned = fakeVerifier();
  const cfg1 = confirmSlackSetup(db, slackConfig(), T);
  const req1 = remoteEscalateRequest(cfg1);
  const payload = JSON.stringify({ v: 1, kind: req1.kind, what: req1.what, device_id: FAKE_DEVICE_ID, decided_at: T + SEC });
  const escId = recordConfirmation(
    db,
    req1,
    { method: "touch_id", payload, signature: fakeSignature(FAKE_DEVICE_ID, payload), decided_at: T + SEC },
    "human_cli",
    null,
    pinned,
    T + SEC,
  );
  assert.equal(bindConfirmation(db, escId, remoteEscalateBinding(cfg1.channel_id), T + SEC), true);
  assert.equal(remoteEscalateConfirmed(db, pinned, { ...cfg1, allow_remote_escalate: true, remote_escalate_proof_id: escId }), true);

  // Fresh Slack setup with identical team/channel/approvers generates a new proof_id -> sha256 changes -> old escalation proof rejected!
  const cfg2 = confirmSlackSetup(db, slackConfig(), T + MIN);
  assert.notEqual(cfg1.proof_id, cfg2.proof_id);
  assert.notEqual(remoteEscalateSha256(cfg1), remoteEscalateSha256(cfg2));
  assert.equal(remoteEscalateConfirmed(db, pinned, { ...cfg2, allow_remote_escalate: true, remote_escalate_proof_id: escId }), false);
  // Config without proof_id is also rejected.
  assert.equal(remoteEscalateConfirmed(db, pinned, { ...cfg1, proof_id: null, allow_remote_escalate: true, remote_escalate_proof_id: escId }), false);
});

test("Gaps #9 & #12: align relay --exec-mode remote and align afk --arm-remote capture/register validated URLs and update launches.remote_url_expires_at", async () => {
  const root = fs.realpathSync(tmpDir("align-pr3-remote-wire-"));
  const sup = path.join(root, ".align-local");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = { HOME: root, ALIGN_HOME: sup };

  const db = openDb(path.join(sup, "align.db"));
  const mission = seedMission(db, { title: "remote-wire-mission", repo_root: root });
  seedSession(db, { session_id: "ses_rw_1", harness: "codex", mission_id: mission.mission_id, status: "active" });
  db.close();

  const posted: { route: string; payload: Record<string, unknown> }[] = [];
  const postDaemon = async (_socket: string, route: string, payload: Record<string, unknown>) => {
    posted.push({ route, payload });
    return { status: 200, body: { ok: true } };
  };

  // 1. align relay --exec-mode remote refuses win32 honestly.
  let winErr = "";
  assert.equal(
    await relayCommand([mission.mission_id, "--to", "claude", "--exec-mode", "remote"], env, {
      io: { out: () => {}, err: (s) => void (winErr += s) },
      now: () => T,
      personPresent: true,
      platform: "win32",
    }),
    1,
  );
  assert.match(winErr, /Windows/);

  // 2. align relay --exec-mode remote captures URL, registers with align-d, and sets launches.remote_url_expires_at (no URL in SQLite!).
  let relayOut = "";
  let relayErr = "";
  const relayUrl = "https://claude.ai/code/session_relay_remote_synth";
  const relayCode = await relayCommand([mission.mission_id, "--to", "claude", "--exec-mode", "remote", "--json"], env, {
    io: { out: (s) => void (relayOut += s), err: (s) => void (relayErr += s) },
    now: () => T + MIN,
    personPresent: true,
    platform: "darwin",
    postDaemon,
    runRemote: async (_bin, _args, o) => {
      await o.onUrl?.({
        ok: true,
        url: relayUrl,
        origin: "https://claude.ai",
        protocol: "https:",
        host: "claude.ai",
        harness: "claude-code",
      });
      return { ok: true, url: relayUrl, harness: "claude-code", pid: 40100, handle: "pid:40100", code: 0, ended: false, note: "started" };
    },
  });
  assert.equal(relayCode, 0, relayErr);
  const relayJson = JSON.parse(relayOut);
  assert.equal(relayJson.remote_control.url, relayUrl);
  assert.equal(relayJson.remote_control.registered, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].route, "/remote-control/register");
  assert.equal(posted[0].payload.url, relayUrl);
  assert.equal(posted[0].payload.launch_id, relayJson.launch_id);

  // 3. align afk --arm-remote refuses unsupported harness & win32, and on macOS/Linux registers URL & enqueues Slack alert.
  let badHarnessErr = "";
  assert.equal(
    await afkCommand(["--arm-remote", mission.mission_id, "--harness", "cursor"], env, {
      io: { out: () => {}, err: (s) => void (badHarnessErr += s) },
      now: () => T + 2 * MIN,
      personPresent: true,
      platform: "darwin",
    }),
    1,
  );
  assert.match(badHarnessErr, /does not support Remote Control/);

  let afkOut = "";
  let afkErr = "";
  const afkUrl = "https://claude.ai/code/session_afk_cli_synth";
  const afkCode = await afkCommand(["--arm-remote", mission.mission_id, "--until", "2h", "--json"], env, {
    io: { out: (s) => void (afkOut += s), err: (s) => void (afkErr += s) },
    now: () => T + 3 * MIN,
    personPresent: true,
    platform: "darwin",
    postDaemon,
    runRemote: async (_bin, _args, o) => ({
      ok: true,
      url: afkUrl,
      harness: o.harness,
      pid: 40200,
      handle: "pid:40200",
      code: null,
      ended: false,
      note: "started",
    }),
  });
  assert.equal(afkCode, 0, afkErr);
  const afkJson = JSON.parse(afkOut);
  assert.equal(afkJson.remote_control.url, afkUrl);
  assert.equal(afkJson.remote_control.registered, true);
  assert.equal(afkJson.remote_control.slack_queued, true);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].route, "/remote-control/register");
  assert.equal(posted[1].payload.url, afkUrl);
  assert.equal(posted[1].payload.mission_id, mission.mission_id);

  const checkDb = openDb(path.join(sup, "align.db"));
  try {
    const relayLaunch = getLaunch(checkDb, relayJson.launch_id)!;
    assert.ok(relayLaunch.remote_url_expires_at && relayLaunch.remote_url_expires_at > T + MIN);
    const afkLaunch = getLaunch(checkDb, afkJson.remote_control.launch_id)!;
    assert.ok(afkLaunch.remote_url_expires_at && afkLaunch.remote_url_expires_at > T + 3 * MIN);
    const slackNotifs = checkDb
      .prepare("SELECT channel, severity, mission_id, title, body FROM notifications WHERE dedupe_key LIKE 'afk:remote:%'")
      .all() as { channel: string; severity: string; mission_id: string; title: string; body: string }[];
    assert.equal(slackNotifs.length, 1);
    assert.equal(slackNotifs[0].channel, "slack");
    assert.equal(slackNotifs[0].severity, "high");
    assert.equal(slackNotifs[0].mission_id, mission.mission_id);
    // Strict invariant: NEVER store Remote Control URLs in SQLite!
    const dump = JSON.stringify({
      launches: checkDb.prepare("SELECT * FROM launches").all(),
      notifications: checkDb.prepare("SELECT * FROM notifications").all(),
    });
    assert.equal(dump.includes("session_relay_remote_synth"), false);
    assert.equal(dump.includes("session_afk_cli_synth"), false);
  } finally {
    checkDb.close();
  }
});

test("PR 3 source modules contain zero em dashes, zero en dashes, and respect module boundaries", () => {
  const root = fileURLToPath(new URL("../../src/supervision/", import.meta.url));
  const files = [
    "engine/remote-control.ts",
    "engine/relay.ts",
    "engine/afk.ts",
    "engine/fleet.ts",
    "engine/failover.ts",
    "relay-afk-cli.ts",
    "remote/config.ts",
    "remote/decisions.ts",
    "remote/remote-text.ts",
    "remote/slack.ts",
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.ok(!/[\u2014]/.test(src), `${rel}: must not contain em dashes`);
    assert.ok(!/[\u2013]/.test(src), `${rel}: must not contain en dashes`);
  }
  assertNoShimRun();
});

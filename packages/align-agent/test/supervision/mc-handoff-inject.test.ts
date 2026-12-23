// Handoff injection through align-d (PR 2 task 7): the /hook offer slot (a pending handoff first, then a mailbox
// message), mission mode as the switch in observe mode, the /steering/ack route trying both offers, and the background
// loops (Codex discovery, packet refresh, dispatch tick, mission backfill). Private-socket daemons under /tmp/align-mc-*,
// --steering off. Every repo, mission, session, file, prompt and message in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { peerDeliveryOn, startDaemon, type Daemon } from "../../src/supervision/daemon.ts";
import { openDbReadOnly, type Db } from "../../src/supervision/db/open.ts";
import { delegate } from "../../src/supervision/engine/dispatch.ts";
import { HANDOFF_DIRECTIVE, HANDOFF_HEADER, PACKET_MD_MAX_CHARS, hasSubstance, readPacket, refreshPackets } from "../../src/supervision/engine/handoff.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import { clearMissionCaches } from "../../src/supervision/engine/missions.ts";
import { HANDOFF_OFFER_TTL_MS, type HandoffSkip } from "../../src/supervision/hooks/handoff-delivery.ts";
import { parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { clearMissionModeCache, setMissionMode } from "../../src/supervision/mission-mode.ts";
import { enableMissionAsPerson } from "./mc-support/mission-on.ts";
import { clearCommonDirCache, clearRepoCache } from "../../src/supervision/workstream.ts";
import { fakeWorktreeRepo, localDateOf, writeRollout } from "./mc-support/fixtures.ts";

const posixOnly = { skip: process.platform === "win32" ? "private Unix sockets under /tmp are POSIX only (no Windows runner)" : false };

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
  clearMissionModeCache();
});

interface Reply {
  status: number;
  body: any;
}

function post(socketPath: string, route: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      socketPath, path: route, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, body: json });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

interface Harness {
  d: Daemon;
  db: Db;
  home: string;
  base: string;
  socket: string;
  /** A hook call the way the hook client makes it: x-align-steering: 1 unless steering is false. */
  hook(harness: string, event: string, body: Record<string, unknown>, steering?: boolean): Promise<any>;
  ack(token: string): Promise<number>;
  /** Mission mode on (a person's signed enable, as align-d verifies it) or off. */
  mission(on: boolean): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
}

async function harness(t: test.TestContext, over: Parameters<typeof startDaemon>[0] = {}): Promise<Harness> {
  // Under /tmp so the socket path fits the macOS sun_path limit.
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const d = await startDaemon({ home: path.join(base, "sup"), workers: false, privateSocket: true, wake: null, ...over });
  let closed = false;
  const h: Harness = {
    d, db: d.ctx.db, home: d.ctx.layout.home, base, socket: d.socketPath!,
    async hook(harnessName, event, body, steering = true) {
      const r = await post(h.socket, `/hook/${harnessName}/${event}`, body, steering ? { "x-align-steering": "1" } : {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    },
    async ack(token) {
      return (await post(h.socket, `/steering/ack/${token}`, {})).status;
    },
    async mission(on) {
      if (on) await enableMissionAsPerson(h.home);
      else setMissionMode(h.home, false, Date.now());
    },
    async stop() {
      if (closed) return;
      closed = true;
      await d.close();
    },
    async close() {
      await h.stop();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
  t.after(() => h.close());
  return h;
}

let repoN = 0;
function repoIn(h: Harness, branch = "main") {
  return fakeWorktreeRepo(`relay-refactor-${++repoN}`, branch, path.join(h.base, "code"));
}

let toolN = 0;
/** A Claude session that edits files and runs a passing check, through the hook route. */
async function claudeWork(h: Harness, session_id: string, cwd: string, files: string[]): Promise<void> {
  await h.hook("claude", "SessionStart", { session_id, cwd, source: "startup" });
  for (const f of files) {
    const file_path = path.join(cwd, f);
    await h.hook("claude", "PostToolUse", {
      session_id, cwd, tool_name: "Edit", tool_use_id: `synthetic-tool-${++toolN}`,
      tool_input: { file_path, old_string: "retries = 3", new_string: "retries = 4" }, tool_response: { filePath: file_path, success: true },
    });
  }
  await h.hook("claude", "PostToolUse", {
    session_id, cwd, tool_name: "Bash", tool_use_id: `synthetic-tool-${++toolN}`,
    tool_input: { command: "npm test" }, tool_response: { stdout: "12 passing (synthetic)", stderr: "", exit_code: 0 },
  });
}

/** What align-d's refresh loop does every 2 s (these daemons run without workers, so the test calls it). */
function refresh(h: Harness): void {
  refreshPackets(h.db, Date.now(), { max: 50, budgetMs: 5_000 });
}

function missionOf(h: Harness, session_id: string): string {
  const r = h.db.prepare("SELECT mission_id FROM sessions WHERE session_id = ?").get(session_id) as { mission_id: string | null } | undefined;
  assert.ok(r?.mission_id, `session ${session_id} has a mission`);
  return r.mission_id;
}

function handoffSha(h: Pick<Harness, "db">, session_id: string): string | null {
  return (h.db.prepare("SELECT handoff_sha FROM sessions WHERE session_id = ?").get(session_id) as { handoff_sha: string | null }).handoff_sha;
}

function handoffEvents(h: Pick<Harness, "db">, session_id: string): number {
  return (h.db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE session_id = ? AND kind = 'control' AND tool_name = 'handoff'").get(session_id) as { n: number }).n;
}

/** Why align-d's handoff gate passes over this hook (null when it would offer). */
function skip(h: Harness, harnessName: string, event: string, body: Record<string, unknown>): HandoffSkip | null {
  const input = parseHookInput(harnessName, event, body, new Map());
  assert.ok(input);
  return h.d.ctx.handoff.skipReason(h.db, input, Date.now());
}

function assertHandoffText(text: string): void {
  assert.ok(text.startsWith(HANDOFF_HEADER), text.slice(0, 80));
  assert.ok(text.length <= PACKET_MD_MAX_CHARS, `${text.length} chars`);
  assert.ok(text.endsWith(HANDOFF_DIRECTIVE));
}

const codexStart = (session_id: string, cwd: string, source = "startup") => ({ session_id, cwd, source, model: "gpt-5.5-codex" });

test("a Codex session after Claude activity gets the handoff once, and the acknowledgement records it", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-a", repo.main, ["src/relay.ts", "src/retry.ts"]);
  refresh(h);
  const mission = missionOf(h, "claude-a");
  const packet = readPacket(h.db, mission);
  assert.ok(packet, "the refresh built the mission's packet");

  const reply = await h.hook("codex", "SessionStart", codexStart("codex-a", repo.main));
  assert.equal(reply.stdout, "", "observe mode never writes to the hook's stdout");
  assert.equal(reply.offer?.mode, "next_turn");
  assert.match(reply.offer.token, /^[a-f0-9-]{36}$/);
  assertHandoffText(reply.offer.text);
  assert.equal(reply.offer.text, packet.packet_md);
  assert.equal(missionOf(h, "codex-a"), mission, "the same repo and branch is the same mission");
  assert.equal(handoffSha(h, "codex-a"), null, "nothing is recorded before the client acknowledges");

  assert.equal(await h.ack(reply.offer.token), 200);
  assert.equal(handoffSha(h, "codex-a"), packet.packet_sha256);
  assert.equal(handoffEvents(h, "codex-a"), 1);
  assert.equal(await h.ack(reply.offer.token), 404, "a token acknowledges once");

  const again = await h.hook("codex", "SessionStart", codexStart("codex-a", repo.main));
  assert.equal(again.offer, undefined, "the same packet is never offered twice");
  assert.equal(handoffEvents(h, "codex-a"), 1);
});

test("a failed acknowledgement rolls back the handoff and leaves the offer retryable", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "author", repo.main, ["src/relay.ts"]);
  refresh(h);
  const { offer } = await h.hook("codex", "SessionStart", codexStart("reader", repo.main));
  assert.ok(offer);
  const packet = readPacket(h.db, missionOf(h, "reader"));
  assert.ok(packet);
  const db = openDbReadOnly(h.d.ctx.layout.db);
  assert.ok(db);
  t.after(() => db.close());
  const history = db.prepare("SELECT COUNT(*) AS n FROM session_steering_history WHERE session_id = 'reader'");
  const before = Number(history.get()?.n);
  // Fail after the session and steering writes, before the transaction can commit.
  h.db.exec(`CREATE TEMP TRIGGER reject_handoff BEFORE INSERT ON exec_events WHEN NEW.tool_name = 'handoff'
    BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END`);
  assert.throws(() => h.d.ctx.handoff.acknowledge(h.db, offer.token, Date.now()), /synthetic rollback/);
  assert.equal(h.db.isTransaction, false);
  assert.equal(handoffSha({ db }, "reader"), null);
  assert.equal(handoffEvents({ db }, "reader"), 0);
  assert.equal(history.get()?.n, before);
  h.db.exec("DROP TRIGGER reject_handoff");
  assert.equal(await h.ack(offer.token), 200);
  assert.equal(await h.ack(offer.token), 404);
  assert.equal(handoffSha({ db }, "reader"), packet.packet_sha256);
  assert.equal(handoffEvents({ db }, "reader"), 1);
  assert.equal(history.get()?.n, before + 1);
});

test("an unacknowledged handoff reservation expires: the ack is refused and nothing is recorded", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-b", repo.main, ["src/relay.ts"]);
  refresh(h);
  const lost = await h.hook("codex", "SessionStart", codexStart("codex-b", repo.main));
  assertHandoffText(lost.offer.text);
  // While it is reserved, another hook of the same session gets no second offer.
  assert.equal((await h.hook("codex", "SessionStart", codexStart("codex-b", repo.main))).offer, undefined);
  await delay(HANDOFF_OFFER_TTL_MS + 50);
  assert.equal(await h.ack(lost.offer.token), 404);
  assert.equal(handoffSha(h, "codex-b"), null);
  assert.equal(handoffEvents(h, "codex-b"), 0);
  // The session was never handed the packet, so its next SessionStart is offered it again.
  const retry = await h.hook("codex", "SessionStart", codexStart("codex-b", repo.main));
  assertHandoffText(retry.offer.text);
  assert.notEqual(retry.offer.token, lost.offer.token);
});

test("no handoff when only the same harness worked on the mission", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-c1", repo.main, ["src/relay.ts"]);
  refresh(h);
  const start = { session_id: "claude-c2", cwd: repo.main, source: "startup" };
  assert.equal((await h.hook("claude", "SessionStart", start)).offer, undefined);
  assert.equal(skip(h, "claude", "SessionStart", start), "no_trigger", "the packet exists; only the trigger is missing");
  assert.equal(h.d.ctx.handoff.pending(Date.now()), 0);
});

test("a compacted session gets the newer packet again, and compaction_count counts it", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-d", repo.main, ["src/relay.ts"]);
  refresh(h);
  const first = await h.hook("codex", "SessionStart", codexStart("codex-d", repo.main));
  const retryKey = "67caad0e-49ae-4132-b490-4bf882ffff91";
  const recordedAt = Date.now();
  const firstAck = (at: number) => h.d.ctx.handoff.acknowledge(h.db, first.offer.token, at, retryKey);
  assert.equal(firstAck(recordedAt), true);
  const firstSha = handoffSha(h, "codex-d");

  await claudeWork(h, "claude-d", repo.main, ["src/backoff.ts"]);
  refresh(h);
  const newer = readPacket(h.db, missionOf(h, "codex-d"))!;
  assert.notEqual(newer.packet_sha256, firstSha, "new edits changed the packet");
  // A plain restart of a session that already got a packet gets no newer one.
  assert.equal((await h.hook("codex", "SessionStart", codexStart("codex-d", repo.main, "startup"))).offer, undefined);
  const compacted = await h.hook("codex", "SessionStart", codexStart("codex-d", repo.main, "compact"));
  assertHandoffText(compacted.offer.text);
  assert.equal(compacted.offer.text, newer.packet_md);
  assert.equal((h.db.prepare("SELECT compaction_count FROM sessions WHERE session_id = ?").get("codex-d") as { compaction_count: number }).compaction_count, 1);
  assert.equal(firstAck(Date.now()), true, "the earlier receipt remains valid until the new commit");
  assert.equal(await h.ack(compacted.offer.token), 200);
  assert.equal(firstAck(Date.now()), false, "an unkeyed commit supersedes the earlier receipt");
  assert.equal(handoffSha(h, "codex-d"), newer.packet_sha256);
  assert.equal(handoffEvents(h, "codex-d"), 2);
});

test("a StopFailure on another session of the mission is a trigger", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-e1", repo.main, ["src/relay.ts"]);
  refresh(h);
  // Same harness, nothing ended or failed yet: no trigger.
  assert.equal((await h.hook("claude", "SessionStart", { session_id: "claude-e2", cwd: repo.main, source: "startup" })).offer, undefined);
  await h.hook("claude", "StopFailure", { session_id: "claude-e1", cwd: repo.main, error: "rate_limit (synthetic)" });
  refresh(h);
  const reply = await h.hook("claude", "SessionStart", { session_id: "claude-e2", cwd: repo.main, source: "resume" });
  assertHandoffText(reply.offer.text);
});

test("Antigravity gets it on its first PreInvocation only, never on SessionStart", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-f", repo.main, ["src/relay.ts"]);
  refresh(h);
  const id = { conversationId: "ag-f", cwd: repo.main };
  assert.equal((await h.hook("antigravity", "SessionStart", id)).offer, undefined);
  const first = await h.hook("antigravity", "PreInvocation", { ...id, prompt: "Continue the relay work (synthetic)." });
  assertHandoffText(first.offer.text);
  assert.equal(await h.ack(first.offer.token), 200);
  assert.equal((await h.hook("antigravity", "PreInvocation", { ...id, prompt: "Next step (synthetic)." })).offer, undefined);
  assert.equal(handoffEvents(h, "ag-f"), 1);
});

test("OpenCode gets it on its first SystemTransform only", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-g", repo.main, ["src/relay.ts"]);
  refresh(h);
  const id = { session_id: "oc-g", cwd: repo.main, system: ["synthetic system"] };
  const first = await h.hook("opencode", "SystemTransform", id);
  assert.equal(first.stdout, "{}");
  assertHandoffText(first.offer.text);
  assert.equal(await h.ack(first.offer.token), 200);
  assert.equal((await h.hook("opencode", "SystemTransform", id)).offer, undefined);
  assert.equal(handoffEvents(h, "oc-g"), 1);
});

test("subagents and continuations never get a handoff", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-h", repo.main, ["src/relay.ts"]);
  refresh(h);
  const sub = { ...codexStart("codex-h", repo.main), agent_id: "synthetic-subagent" };
  assert.equal((await h.hook("codex", "SessionStart", sub)).offer, undefined);
  assert.equal(skip(h, "codex", "SessionStart", sub), "subagent");
  for (const cont of [{ stop_hook_active: true }, { loop_count: 2 }]) {
    const body = { ...codexStart("codex-h", repo.main), ...cont };
    assert.equal((await h.hook("codex", "SessionStart", body)).offer, undefined);
    assert.equal(skip(h, "codex", "SessionStart", body), "continuation");
  }
  assert.equal(h.d.ctx.handoff.pending(Date.now()), 0);
  // A client that did not ask for offers gets none either.
  assert.equal((await h.hook("codex", "SessionStart", codexStart("codex-h", repo.main), false)).offer, undefined);
  // The plain hook of the same session does.
  assertHandoffText((await h.hook("codex", "SessionStart", codexStart("codex-h", repo.main))).offer.text);
});

test("with mission mode off there are no handoffs and, without --steering, no mailbox offers; turning it on enables handoffs and messages between agent sessions", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(false);
  const repo = repoIn(h);
  await claudeWork(h, "claude-i", repo.main, ["src/relay.ts"]);
  refresh(h);
  assert.equal((await h.hook("codex", "SessionStart", codexStart("codex-i", repo.main))).offer, undefined);
  assert.equal(skip(h, "codex", "SessionStart", codexStart("codex-i", repo.main)), "mission_mode_off");
  const [message] = steer(h.db, { target: { session_id: "codex-i" }, mode: "next_turn", message: "Synthetic note for the next turn.", force: true, origin: "agent_peer", from_session_id: "claude-i" }, Date.now()).messages;
  assert.equal((await h.hook("codex", "UserPromptSubmit", { session_id: "codex-i", cwd: repo.main, prompt: "go" })).offer, undefined);
  assert.equal(await h.ack("00000000-0000-4000-8000-000000000000"), 404, "an unknown token is refused");

  await h.mission(true);
  const handoff = await h.hook("codex", "SessionStart", codexStart("codex-i", repo.main, "resume"));
  assertHandoffText(handoff.offer.text);
  assert.equal(await h.ack(handoff.offer.token), 200);
  const mailbox = await h.hook("codex", "UserPromptSubmit", { session_id: "codex-i", cwd: repo.main, prompt: "go" });
  assert.match(mailbox.offer.text, /Synthetic note for the next turn/);
  assert.equal(await h.ack(mailbox.offer.token), 200, "the mailbox offer is acknowledged through the same route");
  assert.equal((h.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(message.message_id) as { status: string }).status, "delivered");
});

test("mission mode alone never opens the supervisor's channel: its messages still need --steering", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await h.hook("codex", "SessionStart", codexStart("codex-s", repo.main), false);
  // A supervisor message (origin NULL, as `align supervise steer` writes) and, later, a message from another session.
  const [sup] = steer(h.db, { target: { session_id: "codex-s" }, mode: "next_turn", message: "Synthetic supervisor note.", force: true }, Date.now()).messages;
  for (let i = 0; i < 2; i++) {
    const r = await h.hook("codex", "UserPromptSubmit", { session_id: "codex-s", cwd: repo.main, prompt: "go" });
    assert.equal(r.offer, undefined, "no supervisor message is offered without --steering");
  }
  const [peer] = steer(h.db, { target: { session_id: "codex-s" }, mode: "next_turn", message: "Synthetic note from a peer.", force: true, origin: "agent_peer" }, Date.now() + 1).messages;
  const offered = await h.hook("codex", "UserPromptSubmit", { session_id: "codex-s", cwd: repo.main, prompt: "go" });
  assert.match(offered.offer.text, /Synthetic note from a peer/);
  assert.doesNotMatch(offered.offer.text, /supervisor note/);
  assert.equal(await h.ack(offered.offer.token), 200);
  const status = (id: string) => (h.db.prepare("SELECT status FROM mailbox_messages WHERE message_id = ?").get(id) as { status: string }).status;
  assert.deepEqual([status(sup.message_id), status(peer.message_id)], ["pending", "delivered"]);

  // With --steering the supervisor's message is offered as before.
  const hs = await harness(t, { steering: true });
  await hs.hook("codex", "SessionStart", codexStart("codex-s2", repo.main), false);
  steer(hs.db, { target: { session_id: "codex-s2" }, mode: "next_turn", message: "Synthetic supervisor note two.", force: true }, Date.now());
  assert.match((await hs.hook("codex", "UserPromptSubmit", { session_id: "codex-s2", cwd: repo.main, prompt: "go" })).offer.text, /supervisor note two/);
});

test("the handoff takes the offer slot at SessionStart; a pending next_turn message waits for the prompt", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "claude-j", repo.main, ["src/relay.ts"]);
  refresh(h);
  // The Codex session exists (its hooks were observed without asking for offers) and has a message waiting.
  await h.hook("codex", "SessionStart", codexStart("codex-j", repo.main), false);
  steer(h.db, { target: { session_id: "codex-j" }, mode: "next_turn", message: "Synthetic message that waits for the prompt.", force: true, origin: "agent_peer" }, Date.now());
  const start = await h.hook("codex", "SessionStart", codexStart("codex-j", repo.main, "resume"));
  assertHandoffText(start.offer.text);
  assert.doesNotMatch(start.offer.text, /waits for the prompt/);
  assert.equal(await h.ack(start.offer.token), 200);
  const prompt = await h.hook("codex", "UserPromptSubmit", { session_id: "codex-j", cwd: repo.main, prompt: "go" });
  assert.match(prompt.offer.text, /Synthetic message that waits for the prompt/);
  assert.equal(await h.ack(prompt.offer.token), 200);
});

test("KV-cache invariant with mission mode on: normal hook calls emit nothing and get no offer", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const empty = (o: any, hn: string, e: string) => {
    assert.ok(o.exit_code === 0 && (o.stdout === "" || o.stdout === "{}"), `${hn}/${e} emitted ${JSON.stringify(o.stdout)}`);
    assert.equal(o.offer, undefined, `${hn}/${e} got an offer`);
  };
  const base = { cwd: "/synthetic/repo" };
  for (const [hn, sid] of [["claude", "session_id"], ["codex", "session_id"]] as const) {
    const id = { [sid]: `kv-${hn}`, ...base };
    empty(await h.hook(hn, "SessionStart", id), hn, "SessionStart");
    empty(await h.hook(hn, "UserPromptSubmit", { ...id, prompt: "go" }), hn, "UserPromptSubmit");
    empty(await h.hook(hn, "PreToolUse", { ...id, tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/synthetic/repo/a" } }), hn, "PreToolUse");
    empty(await h.hook(hn, "PostToolUse", { ...id, tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/synthetic/repo/a" }, tool_response: { content: "x" } }), hn, "PostToolUse");
    empty(await h.hook(hn, "Stop", { ...id, stop_hook_active: false }), hn, "Stop");
  }
  for (const e of ["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "Stop"]) empty(await h.hook("antigravity", e, { conversationId: "kv-ag", toolName: "view_file", toolInput: {} }), "antigravity", e);
  empty(await h.hook("opencode", "SystemTransform", { session_id: "kv-oc", system: ["synthetic system"] }), "opencode", "SystemTransform");
  // The refresh loop builds the packet of the mission these sessions share. It holds no edit, check, commit or open
  // item, so a later session there still gets nothing: the gate passes over it for no_substance, not for a missing packet.
  refresh(h);
  const mission = missionOf(h, "kv-claude");
  assert.equal(missionOf(h, "kv-codex"), mission, "both sessions work in the same folder, so the same mission");
  const packet = readPacket(h.db, mission);
  assert.ok(packet, "the refresh built the shared mission's packet");
  assert.equal(hasSubstance(JSON.parse(packet.packet_json)), false);
  for (const [hn, id] of [["codex", "kv-codex"], ["claude", "kv-claude"]] as const) {
    const again = { session_id: id, ...base, source: "resume" };
    assert.equal(skip(h, hn, "SessionStart", again), "no_substance", `${hn}: passed over for having nothing to hand off`);
    empty(await h.hook(hn, "SessionStart", again), hn, "SessionStart after the refresh");
    empty(await h.hook(hn, "UserPromptSubmit", { session_id: id, ...base, prompt: "go on" }), hn, "UserPromptSubmit after the refresh");
  }
});

async function until<T>(what: string, fn: () => T | null | undefined, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await delay(50);
  }
}

test("align-d's loops: a new Codex rollout gets its row, a deferred task reaches it once mission mode is on, its packet is rebuilt only then, and old sessions get missions", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const roots = { claudeDir: path.join(base, "claude"), codexHome: path.join(base, "codex"), geminiDir: path.join(base, "gemini") };
  for (const dir of Object.values(roots)) fs.mkdirSync(dir, { recursive: true });
  const repo = fakeWorktreeRepo("relay-loops", "main", path.join(base, "code"));
  const d = await startDaemon({
    home: path.join(base, "sup"), privateSocket: true, wake: null, workers: true, roots,
    tailMs: 60_000, codexDiscoverMs: 50, missionMs: 50, backfillMs: 50,
  });
  t.after(() => d.close());
  const db = d.ctx.db;
  const now = Date.now();
  // A session recorded before missions existed (no mission_id), active an hour ago: the backfill gives it one.
  db.prepare(`INSERT INTO sessions (session_id, harness, capture_tier, repo_root, git_branch, workstream_id, cwd, status, started_at, last_active_at)
              VALUES ('old-session', 'claude-code', 'native', ?, 'main', 'relay-loops@main', ?, 'idle', ?, ?)`).run(repo.main, repo.main, now - 3_600_000, now - 3_600_000);
  const backfilled = await until("the backfill", () => (db.prepare("SELECT mission_id FROM sessions WHERE session_id = 'old-session'").get() as { mission_id: string | null }).mission_id);

  // A task for Codex on that mission while no Codex session is live: deferred, nothing launched.
  const receipt = await delegate(db, { mission_id: backfilled, harness: "codex", task: "Run the relay retry tests and report (synthetic)." }, { wake: null, home: base }, Date.now());
  assert.equal(receipt.delivery_state, "spawn_deferred");

  const uuid = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001";
  writeRollout(roots.codexHome, localDateOf(Date.now()), uuid, { cwd: repo.main, model: "gpt-5.5-codex", ts: new Date(Date.now()).toISOString() });
  const row = await until("the Codex session row", () => db.prepare("SELECT session_id, mission_id, harness FROM sessions WHERE session_id = ?").get(uuid) as { session_id: string; mission_id: string | null; harness: string } | undefined);
  assert.equal(row.harness, "codex");
  assert.equal(row.mission_id, backfilled, "the rollout's folder is the same mission");
  // align-d runs in observation mode here, and mission mode is off: no peer text is handed over, so the held task
  // stays held while the loops run. A positive signal that a dispatch tick did run with mission mode off: a queued
  // task (to the old session) whose message was handed over is synced to delivered, and the same tick hands held
  // tasks over before it yields. Turning mission mode on lets the next pass deliver the held one.
  const probe = await delegate(db, { mission_id: backfilled, harness: "claude-code", task: "Note the relay retry count (synthetic)." }, { wake: null, home: base }, Date.now());
  assert.equal(probe.target_session_id, "old-session");
  db.prepare("UPDATE mailbox_messages SET status = 'delivered' WHERE message_id = ?").run(probe.message_id);
  await until("a dispatch tick with mission mode off", () =>
    (db.prepare("SELECT state FROM dispatches WHERE dispatch_id = ?").get(probe.dispatch_id) as { state: string }).state === "delivered");
  assert.equal((db.prepare("SELECT state FROM dispatches WHERE dispatch_id = ?").get(receipt.dispatch_id) as { state: string }).state, "spawn_deferred",
    "mission mode off: the task is not delivered");
  // That tick marked the mission's packet stale (the delivery changes its open dispatches). With mission mode off the
  // refresh loop builds nothing, so it stays stale through many loop periods (50 ms each here).
  const marked = readPacket(db, backfilled);
  assert.ok(marked, "delegate built the packet for its work packet");
  assert.equal(Number(marked.dirty), 1, "the tick marked the packet stale");
  await delay(600);
  const idle = readPacket(db, backfilled)!;
  assert.deepEqual([Number(idle.dirty), idle.updated_at], [1, marked.updated_at], "mission mode off: the refresh loop did not rebuild it");
  await enableMissionAsPerson(d.ctx.layout.home);
  await until("the refresh loop's rebuild once mission mode is on", () => {
    const p = readPacket(db, backfilled);
    return p && Number(p.dirty) === 0 ? p : null;
  });
  const dispatch = await until("the deferred task's delivery", () => {
    const r = db.prepare("SELECT state, target_session_id, message_id FROM dispatches WHERE dispatch_id = ?").get(receipt.dispatch_id) as { state: string; target_session_id: string | null; message_id: string | null };
    return r.state !== "spawn_deferred" ? r : null;
  });
  assert.equal(dispatch.state, "queued");
  assert.equal(dispatch.target_session_id, uuid);
  assert.ok(dispatch.message_id);
});

test("peerDeliveryOn: peer text goes out outside observation mode, and in it only with --steering or mission mode on", () => {
  // [observeOnly, steering, missionOn, delivers]
  const table: [boolean, boolean, boolean, boolean][] = [
    [false, false, false, true],
    [false, false, true, true],
    [false, true, false, true],
    [false, true, true, true],
    [true, false, false, false],
    [true, false, true, true],
    [true, true, false, true],
    [true, true, true, true],
  ];
  for (const [observeOnly, steering, missionOn, delivers] of table) {
    assert.equal(peerDeliveryOn(observeOnly, steering, missionOn), delivers, JSON.stringify({ observeOnly, steering, missionOn }));
  }
});

test("a lost handoff reply can be recovered only by the same request after a restart", posixOnly, async (t) => {
  const h = await harness(t);
  await h.mission(true);
  const repo = repoIn(h);
  await claudeWork(h, "writer", repo.main, ["src/relay.ts"]);
  refresh(h);
  const { offer } = await h.hook("codex", "SessionStart", codexStart("reader", repo.main));
  assert.ok(offer);
  const route = "/steering/ack/" + offer.token;
  const headers = { "x-align-retry-key": "03cde80b-0b6f-408e-aa6b-82308220bffb" };
  const count = (db: Db) => Number(db.prepare("SELECT COUNT(*) AS n FROM session_steering_history WHERE session_id = 'reader'").get()?.n);
  const before = count(h.db);
  assert.equal((await post(h.socket, route, {}, headers)).status, 200);
  // Discard that reply. No in-memory reservation survives a daemon restart.
  const home = h.home;
  await h.stop();
  const restarted = await startDaemon({ home, workers: false, privateSocket: true, wake: null });
  try {
    const socket = restarted.socketPath!;
    assert.equal((await post(socket, route, {})).status, 404);
    assert.equal((await post(socket, route, {}, { "x-align-retry-key": "c03046bc-9992-43a8-9054-d900b677ff5e" })).status, 404);
    assert.equal((await post(socket, route, {}, headers)).status, 200);
    const db = restarted.ctx.db;
    assert.equal(count(db), before + 1);
    assert.equal(handoffEvents({ db }, "reader"), 1);
    const row = db.prepare("SELECT handoff_at FROM sessions WHERE session_id = 'reader'").get();
    const at = Number(row?.handoff_at);
    const retryAt = (offset: number) =>
      restarted.ctx.handoff.acknowledge(db, offer.token, at + offset, headers["x-align-retry-key"]);
    assert.equal(retryAt(-1), false);
    assert.equal(retryAt(0), true);
    assert.equal(retryAt(59_999), true);
    assert.equal(retryAt(60_000), false);
    assert.equal(count(db), before + 1);
    assert.equal(handoffEvents({ db }, "reader"), 1);
    db.exec("UPDATE sessions SET handoff_at = 0 WHERE session_id = 'reader'");
    assert.equal((await post(socket, route, {}, headers)).status, 404);
  } finally {
    await restarted.close();
  }
});

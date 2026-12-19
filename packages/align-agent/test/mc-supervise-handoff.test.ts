// The built hook client and align-d together (PR 2): with mission mode on and --steering off, a Codex SessionStart
// after Claude worked on the same repository prints the handoff as additionalContext once, and the acknowledgement
// it sends back records it. Runs dist/hook.js (npm run build first). Every repo, session, file and command in this
// file is SYNTHETIC.
import "./supervision/mc-support/no-network.ts";
import { assertNoShimRun, clearShimRuns, mcChildEnv } from "./supervision/mc-support/no-network.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDaemon } from "../src/supervision/daemon.ts";
import { HANDOFF_DIRECTIVE, HANDOFF_HEADER, PACKET_JSON_MAX_BYTES, readPacket, refreshPackets } from "../src/supervision/engine/handoff.ts";
import { HANDOFF_OFFER_TTL_MS } from "../src/supervision/hooks/handoff-delivery.ts";
import { parseHookInput } from "../src/supervision/hooks/handler.ts";
import { clearMissionModeCache } from "../src/supervision/mission-mode.ts";
import { fakeWorktreeRepo } from "./supervision/mc-support/fixtures.ts";
import { enableMissionAsPerson } from "./supervision/mc-support/mission-on.ts";

const posixOnly = { skip: process.platform === "win32" ? "private Unix sockets under /tmp are POSIX only (no Windows runner)" : false };

function runWithInput(args: string[], input: unknown, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { env, timeout: 60_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin!.end(JSON.stringify(input) + "\n");
  });
}

test("dist/hook.js: a Codex SessionStart after Claude's edits and check prints the handoff once", posixOnly, async (t) => {
  clearShimRuns();
  clearMissionModeCache();
  // Under /tmp so the socket path fits the macOS sun_path limit.
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, ".align");
  const local = path.join(base, ".align-local");
  const env = mcChildEnv({ ...process.env, HOME: base, ALIGN_HOME: workspace, ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1", ALIGN_V3: "0",
    // The hook's own 300 ms deadline (src/hook.ts) can end it before it reaches align-d on a loaded machine.
    ALIGN_HOOK_DEADLINE_MS: "20000" });
  const d = await startDaemon({ home: local, env, workers: false, privateSocket: true });
  t.after(() => d.close());
  // A person's signed enable (align-d reads a switch without a proof that verifies as off, PR 3).
  await enableMissionAsPerson(d.ctx.layout.home);

  const repo = fakeWorktreeRepo("relay-cli", "main", path.join(base, "code"));
  // The client gives align-d 75 ms per request and carries on without it after that. Its acknowledgement of the
  // handoff is such a request too, and one dropped on a loaded machine would leave the handoff unrecorded, so the
  // hooks run with test/fixtures/hook-observe-window.mjs, which widens that window to 2 s in the child only.
  const wide = ["--import", path.join(import.meta.dirname, "fixtures", "hook-observe-window.mjs")];
  const claude = (event: string, input: object) => runWithInput([...wide, "dist/hook.js", "claude", event, "--post-tool-use"], input, env);
  const codex = (event: string, input: object) => runWithInput([...wide, "dist/hook.js", "codex", event], input, env);
  const db = d.ctx.db;
  // An observation that still misses align-d (a slower machine than the window allows) is repeated until align-d has it.
  async function observed(label: string, run: () => Promise<string>, done: () => unknown): Promise<void> {
    for (let attempt = 1; attempt <= 6; attempt++) {
      assert.equal(await run(), "", `${label} prints nothing`);
      if (done()) return;
      t.diagnostic(`${label}: observation ${attempt} did not reach align-d in time; repeating`);
    }
    assert.fail(`${label} never reached align-d`);
  }
  const okCall = (call_id: string) => db.prepare("SELECT 1 FROM exec_events WHERE session_id = 'claude-cli' AND call_id = ? AND status = 'ok'").get(call_id);
  const inClaude = { session_id: "claude-cli", cwd: repo.main };
  await observed("Claude SessionStart", () => claude("SessionStart", { ...inClaude, source: "startup" }),
    () => db.prepare("SELECT 1 FROM sessions WHERE session_id = 'claude-cli'").get());
  for (const [i, f] of ["src/relay.ts", "src/retry.ts"].entries()) {
    const file_path = path.join(repo.main, f);
    const edit = { ...inClaude, tool_name: "Edit", tool_use_id: `cli-edit-${i}`, tool_input: { file_path, old_string: "retries = 3", new_string: "retries = 4" } };
    assert.equal(await claude("PreToolUse", edit), "");
    await observed(`Claude edit ${i}`, () => claude("PostToolUse", { ...edit, tool_response: { filePath: file_path, success: true } }), () => okCall(edit.tool_use_id));
  }
  const check = { ...inClaude, tool_name: "Bash", tool_use_id: "cli-check", tool_input: { command: "npm test" } };
  assert.equal(await claude("PreToolUse", check), "");
  await observed("Claude check", () => claude("PostToolUse", { ...check, tool_response: { stdout: "12 passing (synthetic)", stderr: "", exit_code: 0 } }), () => okCall(check.tool_use_id));

  const mission = (db.prepare("SELECT mission_id FROM sessions WHERE session_id = ?").get("claude-cli") as { mission_id: string | null } | undefined)?.mission_id;
  assert.ok(mission, "the Claude hooks reached align-d and the session has a mission");
  // align-d's refresh loop does this every 2 s; this daemon runs without workers.
  refreshPackets(db, Date.now(), { max: 10, budgetMs: 5_000 });
  const packet = readPacket(db, mission);
  assert.ok(packet);

  const start = { session_id: "codex-cli", cwd: repo.main, source: "startup", hook_event_name: "SessionStart", model: "gpt-5.5-codex" };
  // The hook client waits a bounded time for align-d (2 s here, 75 ms in use). If it still gives up before the reply,
  // it leaves a 2 s reservation behind, so a retry waits that out; the assertion is on what is printed, not on how fast. Only a
  // slow reply is worth a retry: the offer still reserved, the gate open now (the client gave up first), or the session
  // not yet seen by align-d. Any other gate reason (no_trigger, no_packet, no_substance, mission_mode_off, same_packet,
  // ...) does not change by waiting, so the loop stops at once and the test fails naming it.
  const RETRYABLE = new Set<string | null>([null, "reserved", "no_mission"]);
  let printed = "";
  let why: string | null = "not tried";
  for (let attempt = 1; attempt <= 8; attempt++) {
    printed = await codex("SessionStart", start);
    if (printed.includes(HANDOFF_HEADER)) break;
    const seen = parseHookInput("codex", "SessionStart", start, new Map());
    why = seen ? d.ctx.handoff.skipReason(db, seen, Date.now()) : "unparsed";
    const row = db.prepare("SELECT mission_id, started_at, last_active_at FROM sessions WHERE session_id = 'codex-cli'").get();
    t.diagnostic(`attempt ${attempt}: no handoff printed (${JSON.stringify(printed.slice(0, 80))}, gate: ${why}, row: ${JSON.stringify(row ?? null)})`);
    if (!RETRYABLE.has(why)) break;
    await delay(HANDOFF_OFFER_TTL_MS + 100);
  }
  assert.ok(printed.includes(HANDOFF_HEADER), `no handoff printed; last gate reason: ${why}; printed: ${JSON.stringify(printed.slice(0, 200))}`);
  const out = JSON.parse(printed);
  const context: string = out.hookSpecificOutput.additionalContext;
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok(context.startsWith(HANDOFF_HEADER), context.slice(0, 80));
  assert.ok(context.endsWith(HANDOFF_DIRECTIVE));
  assert.ok(Buffer.byteLength(context) <= PACKET_JSON_MAX_BYTES, `${Buffer.byteLength(context)} bytes`);
  assert.equal(context, packet.packet_md);

  // The client acknowledged after printing: the session holds the packet's sha and one handoff control event. The
  // acknowledgement is its own request, which align-d may finish just after the client exits, so this waits for it
  // (at most 1.5 s) instead of reading once.
  const sha = () => (db.prepare("SELECT handoff_sha FROM sessions WHERE session_id = ?").get("codex-cli") as { handoff_sha: string | null }).handoff_sha;
  for (const end = Date.now() + 1_500; sha() !== packet.packet_sha256 && Date.now() < end;) await delay(25);
  assert.equal(sha(), packet.packet_sha256);
  const events = () => (db.prepare("SELECT COUNT(*) AS n FROM exec_events WHERE session_id = 'codex-cli' AND kind = 'control' AND tool_name = 'handoff'").get() as { n: number }).n;
  assert.equal(events(), 1);

  // Once: align-d's gate now passes the session over (the client's timeout cannot make this check pass by itself).
  const again = parseHookInput("codex", "SessionStart", start, new Map());
  assert.ok(again);
  assert.equal(d.ctx.handoff.skipReason(db, again, Date.now()), "same_packet");
  assert.equal(await codex("SessionStart", start), "", "the second SessionStart prints nothing");
  assert.equal(events(), 1);
  assertNoShimRun();
});

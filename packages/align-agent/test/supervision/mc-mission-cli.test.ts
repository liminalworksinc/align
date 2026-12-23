// align mission list | show | archive, align handoff and align audit --mission (PR 2 task 11) against a SYNTHETIC
// ledger in a temporary supervision home. Every repository, branch, mission, session, model, dollar amount and
// clipboard in this file is synthetic: repositories are fake git folders (no git binary), the clipboard is a fake,
// and the two runs of the real CLI get the network and outside-program guard through mcChildEnv.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp } from "../../src/commands/common.ts";
import { auditCommand } from "../../src/supervision/audit-cli.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { confirmationCovers, KEY_WITHOUT_PASSPHRASE_TEXT, keyAccepted, relaxWhat, v3ApprovalPort, v3ProofVerifier } from "../../src/supervision/engine/confirm.ts";
import { missionModeCheck } from "../../src/supervision/engine/lock-watch.ts";
import { HANDOFF_HEADER, PACKET_JSON_MAX_BYTES, readPacket } from "../../src/supervision/engine/handoff.ts";
import { steer } from "../../src/supervision/engine/mailbox.ts";
import { clearMissionCaches, ensureMission, getMission } from "../../src/supervision/engine/missions.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { handoffCommand, missionCommand, UNKNOWN_MISSION, type MissionDeps } from "../../src/supervision/mission-cli.ts";
import { SPAWN_NEEDS_PUSH_TEXT, SPAWN_PUSH_STEPS_TEXT } from "../../src/supervision/engine/dispatch.ts";
import { McStop } from "../../src/supervision/mc-person.ts";
import {
  clearMissionModeCache, MISSION_ENABLE_COMMAND, missionEnabled, missionEnableSha256, missionEnableTarget, missionModeFile, readMissionMode, setMissionModeCheck, spawnAllowed,
} from "../../src/supervision/mission-mode.ts";
import { clipboardHint, type ClipboardAdapter } from "../../src/supervision/platform/clipboard.ts";
import { rebuildRollups } from "../../src/supervision/engine/rollup.ts";
import { priceSpend } from "../../src/supervision/spend/record.ts";
import { clearCommonDirCache, clearRepoCache } from "../../src/supervision/workstream.ts";
import { fakeApprovalPort, fakeVerifier, fakeWorktreeRepo, MC_T0, seedEvent, seedSession } from "./mc-support/fixtures.ts";
import { terminalKeyHelper } from "./mc-support/approval-key.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = MC_T0;
const FLOW = "feature/sample-flow";

test.beforeEach(() => {
  clearMissionCaches();
  clearRepoCache();
  clearCommonDirCache();
});

function io() {
  const o = { out: "", err: "" };
  return { o, io: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

interface World {
  root: string;
  home: string;
  sup: string;
  db: Db;
  /** The main checkout of sample-app (branch main) and its linked worktree on feature/sample-flow. */
  main: string;
  flowDir: string;
  /** Missions: sample-app on main, on feature/sample-flow, and old-tool (last active 10 days ago). */
  m: { main: string; flow: string; old: string };
  env: NodeJS.ProcessEnv;
  deps: (over?: Partial<MissionDeps>) => MissionDeps & { o: { out: string; err: string } };
}

let spendSeq = 0;
function spend(db: Db, session: string, model: string, ts: number, input: number, output: number): void {
  const priced = priceSpend({
    request_key: "x", ts, harness: "claude-code", provider: "anthropic", model, input_tokens: input, output_tokens: output,
    cache_read_tokens: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0, metered_cost_micros: null, force_unpriced: null,
  });
  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, repo_root, provider, model, query_source, input_tokens, output_tokens,
                cache_read_tokens, cache_write_5m, cache_write_1h, cache_write_unsplit, cost_micros, pricing_basis, unpriced_reason)
              VALUES (?, ?, ?, 'claude-code', NULL, 'anthropic', ?, 'main', ?, ?, 0, 0, 0, 0, ?, ?, ?)`)
    .run(`synthetic:mcli-${++spendSeq}`, ts, session, model, input, output, priced.cost_micros, priced.pricing_basis, priced.unpriced_reason);
}

/** A supervision home with three missions (two branches of one repository and an old one), sessions, a check and a dispatch. */
function world(t: { after: (fn: () => void) => void }): World {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mcli-")));
  const home = path.join(root, "home");
  const sup = path.join(home, ".align-local");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const db = openDb(path.join(sup, "align.db"));
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repo = fakeWorktreeRepo("sample-app", "main", path.join(home, "code"));
  const flowDir = repo.linked(FLOW);
  const main = ensureMission(db, { repo_root: repo.main, git_branch: "main" }, NOW - 3 * HOUR)!;
  const flow = ensureMission(db, { repo_root: flowDir, git_branch: FLOW }, NOW - 3 * HOUR)!;
  const oldRepo = fakeWorktreeRepo("old-tool", "main", path.join(home, "code"));
  const old = ensureMission(db, { repo_root: oldRepo.main, git_branch: "main" }, NOW - 12 * DAY)!;
  assert.ok(main && flow && old && new Set([main, flow, old]).size === 3);
  const session = (session_id: string, harness: string, mission_id: string, dir: string, branch: string, last: number) =>
    seedSession(db, { session_id, harness, mission_id, repo_root: dir, git_branch: branch, cwd: dir, workstream_id: `sample-app@${branch}`, started_at: last - HOUR, last_active_at: last });
  session("ses_mcli_main_cc", "claude-code", main, repo.main, "main", NOW - 10 * MIN);
  session("ses_mcli_main_cx", "codex", main, repo.main, "main", NOW - 2 * DAY);
  session("ses_mcli_flow_cx", "codex", flow, flowDir, FLOW, NOW - 5 * MIN);
  seedSession(db, { session_id: "ses_mcli_old", harness: "gemini-cli", mission_id: old, repo_root: oldRepo.main, git_branch: "main", cwd: oldRepo.main, workstream_id: "old-tool@main", started_at: NOW - 11 * DAY, last_active_at: NOW - 10 * DAY });
  // A passing check and an edit on main, an edit on the feature branch.
  seedEvent(db, { ts: NOW - 20 * MIN, session_id: "ses_mcli_main_cc", workstream_id: "sample-app@main", repo_root: repo.main, target: "npm test", cmd_prefix: "npm test", status: "ok", exit_code: 0 });
  seedEvent(db, { ts: NOW - 30 * MIN, session_id: "ses_mcli_main_cc", workstream_id: "sample-app@main", repo_root: repo.main, kind: "file_edit", target: path.join(repo.main, "src/relay.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  seedEvent(db, { ts: NOW - 6 * MIN, session_id: "ses_mcli_flow_cx", harness: "codex", workstream_id: `sample-app@${FLOW}`, repo_root: flowDir, git_branch: FLOW, kind: "file_edit", target: path.join(flowDir, "src/flow-only.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  // A task delegated from the main mission to Codex that ran a different model than asked.
  db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, requested_model, rung, state, observed_model, mismatch, created_at, updated_at)
              VALUES ('dp_0000000000000001', ?, 'codex', ?, ?, 'gpt-6-synthetic', 'mailbox', 'linked', 'gpt-6-mini-synthetic', 1, ?, ?)`)
    .run(main, "a".repeat(64), "Write the retry tests for the synthetic relay\u001b[2J", NOW - 40 * MIN, NOW - 35 * MIN);
  const env: NodeJS.ProcessEnv = { HOME: home, ALIGN_HOME: sup, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex") };
  const deps = (over: Partial<MissionDeps> = {}) => {
    const r = io();
    return { o: r.o, io: r.io, now: () => NOW, cwd: () => repo.main, isTTY: false, ...over };
  };
  return { root, home, sup, db, main: repo.main, flowDir, m: { main, flow, old }, env, deps };
}

test("mission list: plain words (title, sessions per coding app, last activity), newest first; --json has the same missions", async (t) => {
  const w = world(t);
  const d = w.deps();
  assert.equal(await missionCommand(["list"], w.env, d), 0, d.o.err);
  const out = d.o.out;
  assert.match(out, /^Missions with activity in the last 7 days, newest first:\n/);
  const flowAt = out.indexOf(w.m.flow);
  const mainAt = out.indexOf(w.m.main);
  assert.ok(flowAt > 0 && mainAt > flowAt, "the feature branch (5 minutes ago) comes before main (10 minutes ago)");
  assert.ok(!out.includes(w.m.old), "a mission last active 10 days ago is not listed without --all");
  assert.match(out, new RegExp(`\\n  sample-app \\(main\\)  ${w.m.main}\\n    Claude Code: 1 session, 1 live; Codex: 1 session\\n    last activity 2026-11-20 09:50 UTC \\(10 minutes ago\\); now: working\\n`));
  assert.match(out, new RegExp(`\\n  sample-app \\(feature/sample-flow\\)  ${w.m.flow}\\n    Codex: 1 session, 1 live\\n`));
  assert.match(out, /align mission show <mission id> shows one; align handoff <mission id> prints its handoff\.\n$/);
  assert.doesNotMatch(out, /[\u2013\u2014]/);

  const j = w.deps();
  assert.equal(await missionCommand(["list", "--json"], w.env, j), 0, j.o.err);
  const parsed = JSON.parse(j.o.out) as { since: string; missions: { mission_id: string; title: string; status: string; git_branch: string; last_active_at: string; sessions: { harness: string; label: string; live: number; total: number }[] }[] };
  assert.equal(parsed.since, new Date(NOW - 7 * DAY).toISOString());
  assert.deepEqual(parsed.missions.map((m) => m.mission_id), [w.m.flow, w.m.main]);
  const main = parsed.missions[1];
  assert.equal(main.title, "sample-app (main)");
  assert.equal(main.status, "active");
  assert.equal(main.git_branch, "main");
  assert.equal(main.last_active_at, new Date(NOW - 10 * MIN).toISOString());
  assert.deepEqual(main.sessions, [
    { harness: "claude-code", label: "Claude Code", live: 1, total: 1 },
    { harness: "codex", label: "Codex", live: 0, total: 1 },
  ]);
});

test("mission list --all adds older and archived missions; show and archive round trip", async (t) => {
  const w = world(t);
  const all = w.deps();
  assert.equal(await missionCommand(["list", "--all"], w.env, all), 0);
  assert.match(all.o.out, /^Every mission, archived ones too, newest activity first:/);
  assert.ok(all.o.out.includes(w.m.old), "--all includes the old mission");
  assert.match(all.o.out, /Gemini CLI: 1 session\n    last activity 2026-11-10 10:00 UTC \(10 days ago\)/);

  // show, before the archive.
  const show = w.deps();
  assert.equal(await missionCommand(["show", w.m.main], w.env, show), 0, show.o.err);
  const s = show.o.out;
  assert.match(s, new RegExp(`^sample-app \\(main\\)  ${w.m.main}\\n  repository: ~/code/sample-app, branch main\\n`));
  assert.match(s, /\nSessions:\n  Claude Code: 1 session, 1 live; last active 2026-11-20 09:50 UTC\n  Codex: 1 session; last active 2026-11-18 10:00 UTC\n/);
  assert.match(s, /\nLast check \(last 24 hours\):\n  npm test passed \(exit code 0\) at 2026-11-20 09:40 UTC\n/);
  assert.match(s, /\nDelegated tasks \(newest 10\):\n  dp_0000000000000001 to Codex, linked to its session \(2026-11-20 09:25 UTC\): Write the retry tests for the synthetic relay\[2J\n/);
  assert.match(s, /\nModel mismatches:\n  dp_0000000000000001: asked Codex for gpt-6-synthetic; it ran gpt-6-mini-synthetic\n/);
  assert.doesNotMatch(s, /[\p{Cc}\p{Cf}](?<!\n)/u, "no control characters from the task text reach the terminal");
  assert.doesNotMatch(s, /[\u2013\u2014]/);

  const sj = w.deps();
  assert.equal(await missionCommand(["show", w.m.main, "--json"], w.env, sj), 0);
  const shown = JSON.parse(sj.o.out);
  assert.equal(shown.mission.mission_id, w.m.main);
  assert.deepEqual(shown.sessions.map((x: { harness: string; total: number }) => [x.harness, x.total]), [["claude-code", 1], ["codex", 1]]);
  assert.equal(shown.last_check.command, "npm test");
  assert.equal(shown.last_check.status, "ok");
  assert.equal(shown.dispatches.length, 1);
  assert.equal(shown.model_mismatches[0].observed_model, "gpt-6-mini-synthetic");
  assert.equal(shown.handoff.source, "built", "no packet was stored, so show built one in memory");
  assert.equal(readPacket(w.db, w.m.main), null, "show stores nothing");

  // archive: hidden from list, still in --all and show, a second archive says so, nothing else changes.
  const before = getMission(w.db, w.m.main)!;
  const ar = w.deps();
  assert.equal(await missionCommand(["archive", w.m.main], w.env, ar), 0, ar.o.err);
  assert.equal(ar.o.out, `Archived sample-app (main) (${w.m.main}). align mission list no longer shows it; align mission list --all still does. A new session on the same work brings it back.\n`);
  assert.equal(getMission(w.db, w.m.main)!.status, "archived");
  assert.equal(getMission(w.db, w.m.main)!.title, before.title);
  const list = w.deps();
  await missionCommand(["list"], w.env, list);
  assert.ok(!list.o.out.includes(w.m.main) && list.o.out.includes(w.m.flow));
  const again = w.deps();
  await missionCommand(["list", "--all"], w.env, again);
  assert.ok(again.o.out.includes(`sample-app (main) [archived]  ${w.m.main}`));
  const show2 = w.deps();
  assert.equal(await missionCommand(["show", w.m.main], w.env, show2), 0);
  assert.match(show2.o.out, /^sample-app \(main\) \[archived\]  ms_/);
  const twice = w.deps();
  assert.equal(await missionCommand(["archive", w.m.main], w.env, twice), 0);
  assert.equal(twice.o.out, `sample-app (main) (${w.m.main}) was already archived.\n`);

  for (const argv of [["show", "ms_00000000000000ff"], ["archive", "ms_00000000000000ff"]]) {
    const r = w.deps();
    assert.equal(await missionCommand(argv, w.env, r), 2, argv.join(" "));
    assert.equal(r.o.err, `${UNKNOWN_MISSION}\n`);
    assert.equal(r.o.out, "");
  }
});

test("handoff with the current folder in a fake repository prints the Markdown packet and exits 0; a worktree finds its branch", async (t) => {
  const w = world(t);
  const d = w.deps();
  assert.equal(await handoffCommand([], w.env, d), 0, d.o.err);
  assert.ok(d.o.out.startsWith(`${HANDOFF_HEADER} Mission ${w.m.main}, as of `), d.o.out.slice(0, 200));
  assert.ok(d.o.out.includes(`\nMission: sample-app (main) in ~/code/sample-app\n`), d.o.out);
  assert.ok(d.o.out.includes("src/relay.ts") && !d.o.out.includes("flow-only"), "only the main branch's work");
  assert.ok(d.o.out.endsWith("\n"));
  assert.equal(readPacket(w.db, w.m.main), null, "a plain read builds in memory and stores nothing");

  const wt = w.deps({ cwd: () => w.flowDir });
  assert.equal(await handoffCommand([], w.env, wt), 0, wt.o.err);
  assert.ok(wt.o.out.startsWith(`${HANDOFF_HEADER} Mission ${w.m.flow},`) && wt.o.out.includes("flow-only.ts"), wt.o.out.slice(0, 300));

  // A folder given as an argument, relative to the current folder, and the mission id itself.
  const rel = w.deps({ cwd: () => path.dirname(w.flowDir) });
  assert.equal(await handoffCommand([path.basename(w.flowDir)], w.env, rel), 0, rel.o.err);
  assert.ok(rel.o.out.startsWith(`${HANDOFF_HEADER} Mission ${w.m.flow},`), rel.o.out.slice(0, 300));
  const byId = w.deps({ cwd: () => w.root });
  assert.equal(await handoffCommand([w.m.flow], w.env, byId), 0, byId.o.err);
  assert.equal(byId.o.out, wt.o.out);
});

test("handoff --branch picks the other branch's mission of the same repository", async (t) => {
  const w = world(t);
  const d = w.deps();
  assert.equal(await handoffCommand(["--branch", FLOW], w.env, d), 0, d.o.err);
  assert.ok(d.o.out.startsWith(`${HANDOFF_HEADER} Mission ${w.m.flow},`), d.o.out.slice(0, 300));
  const eq = w.deps({ cwd: () => w.flowDir });
  assert.equal(await handoffCommand(["--branch=main"], w.env, eq), 0, eq.o.err);
  assert.ok(eq.o.out.startsWith(`${HANDOFF_HEADER} Mission ${w.m.main},`), eq.o.out.slice(0, 300));
  // A branch with no mission yet, a mission id with --branch, and a folder that is not a repository.
  const none = w.deps();
  assert.equal(await handoffCommand(["--branch", "feature/never-started"], w.env, none), 1);
  assert.match(none.o.err, /^No mission is known for ~\/code\/sample-app on branch feature\/never-started yet\. /);
  const both = w.deps();
  assert.equal(await handoffCommand([w.m.main, "--branch", FLOW], w.env, both), 2);
  assert.match(both.o.err, /^align handoff: --branch picks a branch of a folder's repository/);
  const plainDir = fs.mkdtempSync(path.join(w.root, "not-a-repo-"));
  const nr = w.deps({ cwd: () => plainDir });
  assert.equal(await handoffCommand(["--branch", FLOW], w.env, nr), 2);
  assert.match(nr.o.err, /^align handoff: --branch needs a folder inside a git repository/);
  const nm = w.deps({ cwd: () => plainDir });
  assert.equal(await handoffCommand([], w.env, nm), 1);
  assert.match(nm.o.err, /^No mission is known for .*not-a-repo-.* yet\. Align starts one when a coding session works there; align mission list shows the missions it knows\.\n$/);
});

test("handoff --format json parses, stays within 2,400 bytes and matches the Markdown's mission", async (t) => {
  const w = world(t);
  const d = w.deps();
  assert.equal(await handoffCommand(["--format", "json"], w.env, d), 0, d.o.err);
  assert.ok(Buffer.byteLength(d.o.out) <= PACKET_JSON_MAX_BYTES, `${Buffer.byteLength(d.o.out)} bytes`);
  assert.ok(!d.o.out.endsWith("\n"), "for a pipe the JSON is the packet's bytes only");
  const p = JSON.parse(d.o.out);
  assert.equal(p.v, 1);
  assert.equal(p.mission.id, w.m.main);
  assert.equal(p.source_verified.last_check.command, "npm test");
  const tty = w.deps({ isTTY: true });
  assert.equal(await handoffCommand(["--format=json"], w.env, tty), 0);
  assert.equal(tty.o.out, `${d.o.out}\n`, "a terminal gets a closing newline");
});

test("handoff --refresh rebuilds and stores the packet; a plain read then uses the stored one until the mission moves", async (t) => {
  const w = world(t);
  const first = w.deps();
  assert.equal(await handoffCommand(["--refresh"], w.env, first), 0, first.o.err);
  const stored = readPacket(w.db, w.m.main);
  assert.ok(stored, "--refresh stores the packet");
  assert.equal(stored.dirty, 0);
  assert.equal(first.o.out, `${stored.packet_md}\n`);
  // An edit lands without the session's activity time moving: the stored packet is still current to a plain read.
  seedEvent(w.db, { ts: NOW + MIN, session_id: "ses_mcli_main_cc", workstream_id: "sample-app@main", repo_root: w.main, kind: "file_edit", target: path.join(w.main, "src/added-later.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  const later = () => NOW + 2 * MIN;
  const cached = w.deps({ now: later });
  assert.equal(await handoffCommand([], w.env, cached), 0);
  assert.equal(cached.o.out, first.o.out, "the stored packet");
  const refreshed = w.deps({ now: later });
  assert.equal(await handoffCommand(["--refresh"], w.env, refreshed), 0);
  assert.ok(refreshed.o.out.includes("src/added-later.ts"), "--refresh rebuilt it");
  const again = readPacket(w.db, w.m.main)!;
  assert.equal(again.updated_at, NOW + 2 * MIN);
  assert.notEqual(again.packet_sha256, stored.packet_sha256);
  // The session moves after the packet was built: a plain read builds a fresh one in memory and stores nothing.
  w.db.prepare("UPDATE sessions SET last_active_at = ? WHERE session_id = 'ses_mcli_main_cc'").run(NOW + 3 * MIN);
  seedEvent(w.db, { ts: NOW + 3 * MIN, session_id: "ses_mcli_main_cc", workstream_id: "sample-app@main", repo_root: w.main, kind: "file_edit", target: path.join(w.main, "src/newest.ts"), status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  const stale = w.deps({ now: () => NOW + 4 * MIN });
  assert.equal(await handoffCommand([], w.env, stale), 0);
  assert.ok(stale.o.out.includes("src/newest.ts"));
  assert.equal(readPacket(w.db, w.m.main)!.packet_sha256, again.packet_sha256, "the stored row is unchanged");
});

test("handoff: an unknown id exits 2 with the exact text; usage errors exit 2 with the handoff lines; --help prints only them", async (t) => {
  const w = world(t);
  for (const id of ["ms_00000000000000ff", "ms_not-hex"]) {
    const d = w.deps({ cwd: () => w.root });
    assert.equal(await handoffCommand([id], w.env, d), 2, id);
    assert.equal(d.o.err, "No mission with that id. Run align mission list.\n");
    assert.equal(d.o.out, "");
  }
  for (const argv of [["--format", "xml"], ["--format"], ["a", "b"], ["--bogus"], ["--copy", "--copy"], ["--branch"], ["/no/such/synthetic/folder"]]) {
    const d = w.deps();
    assert.equal(await handoffCommand(argv, w.env, d), 2, argv.join(" "));
    assert.match(d.o.err, /^align handoff: /);
    assert.ok(d.o.err.endsWith(`${commandHelp("handoff")}\n`), argv.join(" "));
  }
  const h = w.deps();
  assert.equal(await handoffCommand(["--help"], w.env, h), 0);
  assert.equal(h.o.out, `${commandHelp("handoff")}\n`);
  assert.match(h.o.out, /^  align handoff \[<mission id>\|<folder>\] \[--branch <name>\] \[--format md\|json\] \[--refresh\] \[--copy\]\n {31}print/);
  assert.equal(h.o.out.split("\n").filter(Boolean).length, 2, "only the handoff lines");
  // No ledger: an id is unknown, a folder has no mission, and nothing is created.
  const empty = path.join(w.root, "empty-sup");
  const e1 = w.deps();
  assert.equal(await handoffCommand([w.m.main], { ...w.env, ALIGN_HOME: empty }, e1), 2);
  assert.equal(e1.o.err, `${UNKNOWN_MISSION}\n`);
  const e2 = w.deps();
  assert.equal(await handoffCommand([], { ...w.env, ALIGN_HOME: empty }, e2), 1);
  assert.equal(fs.existsSync(empty), false);
});

test("handoff --copy: a fake clipboard gets the Markdown and the command prints only the confirmation; no clipboard exits 1 with the hint", async (t) => {
  const w = world(t);
  const copied: string[] = [];
  const fake: ClipboardAdapter = { name: "synthetic-clip", copy: async (text) => (copied.push(text), { ok: true, note: "" }) };
  const d = w.deps({ clipboard: fake });
  assert.equal(await handoffCommand(["--copy"], w.env, d), 0, d.o.err);
  assert.equal(d.o.out, "Copied the handoff to the clipboard.\n");
  assert.equal(d.o.err, "");
  assert.equal(copied.length, 1);
  assert.ok(copied[0].startsWith(HANDOFF_HEADER) && !copied[0].endsWith("\n"));
  const j = w.deps({ clipboard: fake });
  assert.equal(await handoffCommand(["--copy", "--format", "json"], w.env, j), 0);
  assert.equal(JSON.parse(copied[1]).mission.id, w.m.main);

  const none = w.deps({ clipboard: null });
  assert.equal(await handoffCommand(["--copy"], w.env, none), 1);
  assert.equal(none.o.err, `align handoff: ${clipboardHint(process.platform)}\n`);
  assert.equal(none.o.out, "");
  const failing: ClipboardAdapter = { name: "synthetic-clip", copy: async () => ({ ok: false, note: "synthetic-clip exited with code 1" }) };
  const f = w.deps({ clipboard: failing });
  assert.equal(await handoffCommand(["--copy"], w.env, f), 1);
  assert.equal(f.o.err, "align handoff: Could not copy the handoff: synthetic-clip exited with code 1. Leave out --copy to print it.\n");
});

test("audit --mission counts only that mission's sessions; the report names the mission and its commands keep it", async (t) => {
  const w = world(t);
  for (let d = 1; d <= 3; d++) {
    spend(w.db, "ses_mcli_main_cc", "claude-sonnet-5-5", NOW - d * DAY + HOUR, 20_000, 1_000);
    spend(w.db, "ses_mcli_flow_cx", "claude-sonnet-5-5", NOW - d * DAY + 2 * HOUR, 10_000, 500);
    spend(w.db, "ses_mcli_old", "claude-sonnet-5-5", NOW - d * DAY + 3 * HOUR, 5_000, 200);
  }
  // The whole-ledger audit reads full days from the daily rollups (the background service keeps them); a mission
  // audit reads raw rows, so the two must agree.
  rebuildRollups(w.db);
  const auditEnv = w.env;
  const run = async (...argv: string[]) => {
    const r = io();
    const code = await auditCommand(argv, auditEnv, { io: r.io, now: () => NOW });
    return { code, ...r.o };
  };
  const all = await run("--json");
  assert.equal(all.code, 0, all.err);
  const everyone = JSON.parse(all.out);
  assert.equal(everyone.mission, undefined);
  assert.equal(everyone.totals.sessions, 3);

  const main = await run("--json", "--mission", w.m.main);
  assert.equal(main.code, 0, main.err);
  const r = JSON.parse(main.out);
  assert.deepEqual(r.mission, { id: w.m.main, title: "sample-app (main)", sessions: 2 });
  assert.equal(r.totals.sessions, 1, "only ses_mcli_main_cc has spend");
  const flow = JSON.parse((await run("--json", `--mission=${w.m.flow}`)).out);
  assert.equal(flow.totals.sessions, 1);
  const old = JSON.parse((await run("--json", "--mission", w.m.old)).out);
  assert.ok(r.totals.priced_usd > 0 && flow.totals.priced_usd > 0 && old.totals.priced_usd > 0);
  assert.ok(Math.abs(r.totals.priced_usd + flow.totals.priced_usd + old.totals.priced_usd - everyone.totals.priced_usd) < 0.02, `the three missions add up to the whole: ${r.totals.priced_usd} + ${flow.totals.priced_usd} + ${old.totals.priced_usd} vs ${everyone.totals.priced_usd}`);
  assert.ok(r.totals.priced_usd > flow.totals.priced_usd, "main spent twice what the feature branch did");
  assert.deepEqual(r.focus.filter((f: { target_pct: unknown }) => f.target_pct != null), [], "no focus targets compared");
  for (const a of r.actions as { command: string }[]) {
    if (/^align audit(?! --cold)/.test(a.command)) assert.match(a.command, new RegExp(`--mission ${w.m.main}`), a.command);
  }

  const text = await run("--mission", w.m.main);
  assert.equal(text.code, 0, text.err);
  const lines = text.out.split("\n");
  assert.equal(lines[0], "align audit: read-only local scan. Nothing leaves this machine.");
  assert.match(lines[1], /^Window: 7d /);
  assert.equal(lines[2], `Mission: sample-app (main) (${w.m.main}), 2 sessions on record. Spend, waste and shipped work count only this mission's sessions; disk space and temp folder burn cover the whole machine.`);
  assert.doesNotMatch(text.out, /[\u2013\u2014]/);

  const unknown = await run("--mission", "ms_00000000000000ff");
  assert.equal(unknown.code, 2);
  assert.equal(unknown.err, `${UNKNOWN_MISSION}\n`);
});

test("audit --mission on a ledger from before missions: the id is unknown and nothing is read from columns it lacks", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mcli-v13-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  fs.mkdirSync(sup, { mode: 0o700 });
  // A synthetic v13-shaped ledger: sessions without mission_id and no missions table.
  const db = openDb(path.join(sup, "align.db"));
  db.exec("DROP TABLE IF EXISTS missions");
  db.exec("DROP INDEX IF EXISTS sessions_by_mission");
  db.exec("ALTER TABLE sessions DROP COLUMN mission_id");
  db.close();
  const r = io();
  const env = { HOME: root, ALIGN_HOME: sup, CLAUDE_CONFIG_DIR: path.join(root, "c"), CODEX_HOME: path.join(root, "x") };
  assert.equal(await auditCommand(["--mission", "ms_0000000000000001"], env, { io: r.io, now: () => NOW }), 2);
  assert.equal(r.o.err, `${UNKNOWN_MISSION}\n`);
  const l = io();
  assert.equal(await missionCommand(["list", "--all"], env, { io: l.io, now: () => NOW }), 0, l.o.err);
  assert.equal(l.o.out, "No missions yet. Align starts one when a coding session works in a git repository or a project folder, or, anywhere else, from the session's first request.\n");
  const s = io();
  assert.equal(await missionCommand(["show", "ms_0000000000000001"], env, { io: s.io, now: () => NOW }), 2);
  assert.equal(s.o.err, `${UNKNOWN_MISSION}\n`);
});

test("mission show: a held task older than 24 hours reads as expired, in words and in --json; a newer one is still held", async (t) => {
  const w = world(t);
  const insert = w.db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, mismatch, created_at, updated_at)
                               VALUES (?, ?, ?, ?, ?, 'deferred', 'spawn_deferred', 0, ?, ?)`);
  insert.run("dp_00000000000000e1", w.m.main, "antigravity", "b".repeat(64), "Review the relay design (synthetic)", NOW - 25 * HOUR, NOW - 25 * HOUR);
  insert.run("dp_00000000000000e2", w.m.main, "gemini-cli", "c".repeat(64), "Draft the relay notes (synthetic)", NOW - 2 * HOUR, NOW - 2 * HOUR);
  const d = w.deps();
  assert.equal(await missionCommand(["show", w.m.main], w.env, d), 0, d.o.err);
  assert.match(d.o.out, /\n {2}dp_00000000000000e1 to Antigravity, expired: no session started within 24 hours \(2026-11-19 09:00 UTC\): Review the relay design \(synthetic\)\n/);
  assert.match(d.o.out, /\n {2}dp_00000000000000e2 to Gemini CLI, held until a session starts \(2026-11-20 08:00 UTC\): Draft the relay notes \(synthetic\)\n/);
  const j = w.deps();
  assert.equal(await missionCommand(["show", w.m.main, "--json"], w.env, j), 0, j.o.err);
  const byId = new Map((JSON.parse(j.o.out).dispatches as { dispatch_id: string; state: string; expired: boolean }[]).map((x) => [x.dispatch_id, x]));
  assert.deepEqual([byId.get("dp_00000000000000e1")!.state, byId.get("dp_00000000000000e1")!.expired], ["spawn_deferred", true]);
  assert.deepEqual([byId.get("dp_00000000000000e2")!.state, byId.get("dp_00000000000000e2")!.expired], ["spawn_deferred", false]);
  assert.equal(byId.get("dp_0000000000000001")!.expired, false, "a linked task never expires");
});

test("mission show: a model mismatch is listed after ten newer tasks on the mission, in words and in --json", async (t) => {
  const w = world(t);
  // The mismatch is two days old, so the 24-hour handoff no longer lists it under open items either.
  w.db.prepare("UPDATE dispatches SET created_at = ?, updated_at = ? WHERE dispatch_id = 'dp_0000000000000001'").run(NOW - 2 * DAY, NOW - 2 * DAY);
  const insert = w.db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, mismatch, created_at, updated_at)
                               VALUES (?, ?, 'codex', ?, ?, 'mailbox', 'delivered', 0, ?, ?)`);
  for (let i = 0; i < 10; i++) {
    const at = NOW - (30 - i) * MIN;
    insert.run(`dp_00000000000000b${i}`, w.m.main, "d".repeat(64), `Newer task ${i} (synthetic)`, at, at);
  }
  const d = w.deps();
  assert.equal(await missionCommand(["show", w.m.main], w.env, d), 0, d.o.err);
  const tasks = d.o.out.slice(d.o.out.indexOf("Delegated tasks (newest 10):"), d.o.out.indexOf("Model mismatches:"));
  assert.ok(!tasks.includes("dp_0000000000000001"), "the mismatching task is older than the newest 10");
  assert.match(d.o.out, /\nModel mismatches:\n {2}dp_0000000000000001: asked Codex for gpt-6-synthetic; it ran gpt-6-mini-synthetic\n/);
  const j = w.deps();
  assert.equal(await missionCommand(["show", w.m.main, "--json"], w.env, j), 0, j.o.err);
  const out = JSON.parse(j.o.out) as { dispatches: { dispatch_id: string }[]; model_mismatches: { dispatch_id: string; observed_model: string }[] };
  assert.equal(out.dispatches.length, 10);
  assert.ok(!out.dispatches.some((x) => x.dispatch_id === "dp_0000000000000001"));
  assert.deepEqual(out.model_mismatches.map((x) => [x.dispatch_id, x.observed_model]), [["dp_0000000000000001", "gpt-6-mini-synthetic"]]);
});

test("mission show: a queued task whose message expired, was cancelled or is gone reads as expired, and the handoff no longer lists it as open", async (t) => {
  const w = world(t);
  const insert = w.db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, rung, state, target_session_id, message_id, mismatch, created_at, updated_at)
                               VALUES (?, ?, 'codex', ?, ?, 'mailbox', 'queued', 'ses_mcli_main_cx', ?, 0, ?, ?)`);
  const message = (at: number) => steer(w.db, { target: { session_id: "ses_mcli_main_cx" }, mode: "next_turn", message: "Synthetic task text.", force: true, ttl_minutes: 24 * 60 }, at).messages[0].message_id;
  const waiting = message(NOW - 30 * MIN);
  insert.run("dp_00000000000000a1", w.m.main, "a".repeat(64), "Still waiting (synthetic)", waiting, NOW - 30 * MIN, NOW - 30 * MIN);
  const cases: [string, (id: string) => void][] = [
    ["dp_00000000000000a2", (id) => void w.db.prepare("UPDATE mailbox_messages SET status = 'expired' WHERE message_id = ?").run(id)],
    ["dp_00000000000000a3", (id) => void w.db.prepare("UPDATE mailbox_messages SET expires_at = ? WHERE message_id = ?").run(NOW - 1, id)],
    ["dp_00000000000000a4", (id) => void w.db.prepare("UPDATE mailbox_messages SET status = 'cancelled' WHERE message_id = ?").run(id)],
    ["dp_00000000000000a5", (id) => void w.db.prepare("DELETE FROM mailbox_messages WHERE message_id = ?").run(id)],
  ];
  cases.forEach(([dispatch_id, spoil], i) => {
    const at = NOW - (5 - i) * MIN;
    const id = message(at);
    insert.run(dispatch_id, w.m.main, "b".repeat(64), `Never taken ${i} (synthetic)`, id, at, at);
    spoil(id);
  });
  const d = w.deps();
  assert.equal(await missionCommand(["show", w.m.main], w.env, d), 0, d.o.err);
  assert.match(d.o.out, /\n {2}dp_00000000000000a1 to Codex, waiting to be delivered \(/);
  for (const [dispatch_id] of cases) assert.match(d.o.out, new RegExp(`\\n {2}${dispatch_id} to Codex, expired: the session never took it \\(`), dispatch_id);
  const j = w.deps();
  assert.equal(await missionCommand(["show", w.m.main, "--json"], w.env, j), 0, j.o.err);
  const out = JSON.parse(j.o.out) as { dispatches: { dispatch_id: string; state: string; expired: boolean }[]; open: { dispatches: string[] } };
  const byId = new Map(out.dispatches.map((x) => [x.dispatch_id, x]));
  assert.deepEqual([byId.get("dp_00000000000000a1")!.state, byId.get("dp_00000000000000a1")!.expired], ["queued", false]);
  for (const [dispatch_id] of cases) assert.deepEqual([byId.get(dispatch_id)!.state, byId.get(dispatch_id)!.expired], ["queued", true], dispatch_id);
  // The newest two open dispatch lines: the task still waiting and the model mismatch, never the four that will not arrive.
  assert.deepEqual(out.open.dispatches.filter((x) => /is queued/.test(x)), ["a task for Codex is queued"], JSON.stringify(out.open.dispatches));
});

test("routed: mcCommand handoff reaches handoffCommand, and node src/cli.ts handoff with a temp HOME never creates ~/.align", async (t) => {
  const w = world(t);
  const r = io();
  assert.equal(await mcCommand("handoff", [w.m.main], w.env, r.io), 0, r.o.err);
  assert.ok(r.o.out.startsWith(HANDOFF_HEADER));
  // The real CLI, from inside the fake repository, with the guard's environment.
  w.db.close();
  const env = mcChildEnv({
    ...process.env, HOME: w.home, ALIGN_HOME: path.join(w.home, ".align"), ALIGN_SUPERVISION_HOME: w.sup,
    CLAUDE_CONFIG_DIR: path.join(w.home, ".claude"), CODEX_HOME: path.join(w.home, ".codex"), ALIGN_ALLOW_UNSUPPORTED_NODE: "1",
  });
  const runCli = (args: string[], cwd: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  const [md, help] = await Promise.all([runCli(["handoff"], w.main), runCli(["handoff", "--help"], w.main)]);
  assert.equal(md.code, 0, md.stderr);
  assert.ok(md.stdout.startsWith(`${HANDOFF_HEADER} Mission ${w.m.main}, as of `), md.stdout.slice(0, 200));
  assert.ok(md.stdout.includes("\nMission: sample-app (main) in ~/code/sample-app\n"), md.stdout.slice(0, 600));
  assert.ok(md.stdout.includes(w.m.main));
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stdout, `${commandHelp("handoff")}\n`);
  assert.equal(fs.existsSync(path.join(w.home, ".align")), false, "the workspace home is never created");
  assertNoShimRun();
});

test("mission status repeats the no-passphrase line while the approval key has none, and creates nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-key-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statusOf = async (sup: string) => {
    const s = io();
    assert.equal(await missionCommand(["status"], { HOME: path.join(root, "home"), ALIGN_HOME: sup }, { io: s.io }), 0);
    return s.o.out;
  };
  // No key: no line, and status does not create the approvals folder (or the supervision home).
  const none = path.join(root, "none");
  assert.doesNotMatch(await statusOf(none), /passphrase/);
  assert.equal(fs.existsSync(none), false);
  // A Linux software key set up without a passphrase (the real terminal key helper, a scripted terminal).
  const clock = { now: () => NOW };
  const plainHome = path.join(root, "plain");
  const setUp = async (sup: string, passphrase: string | null) => {
    const port = v3ApprovalPort({ HOME: path.join(root, "home"), ALIGN_HOME: sup }, {
      helper: terminalKeyHelper(sup, { passphrase, now: clock.now }), now: clock.now, platform: "linux", allowSoftwareKey: true, io: { err: () => {} },
    });
    const answer = await port.confirm({ kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: "ms_0000aaaa0000aaaa", until: NOW + DAY }), statement: "Let agents work on sample-app without asking for 24 hours?" });
    assert.ok(!("refused" in answer), JSON.stringify(answer));
  };
  await setUp(plainHome, null);
  const before = fs.readdirSync(plainHome).sort();
  const out = await statusOf(plainHome);
  assert.ok(out.endsWith(`${KEY_WITHOUT_PASSPHRASE_TEXT}\n`), out);
  assert.equal(out.split(KEY_WITHOUT_PASSPHRASE_TEXT).length, 2, "once");
  assert.deepEqual(fs.readdirSync(plainHome).sort(), before, "status writes nothing");
  assert.equal(fs.existsSync(path.join(plainHome, "v3")), false);
  // A key with a passphrase: no line.
  const lockedHome = path.join(root, "locked");
  await setUp(lockedHome, "synthetic-passphrase-2");
  assert.doesNotMatch(await statusOf(lockedHome), /passphrase/);
});

/** Run `fn` as if stdout and stdin were the person's terminal (confirmCli asks requirePersonFor with no override). */
async function asTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
}

test("mission enable on Linux: no key and no --allow-software-key is refused with the set-up hint; with it the key is set up and the switch names a proof that verifies", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-enable-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const env: NodeJS.ProcessEnv = { HOME: path.join(root, "home"), ALIGN_HOME: sup };
  const now = () => NOW;
  // The real terminal key helper with a scripted terminal. The test builds the port (to inject the helper) with the
  // allowSoftwareKey setting the flag gives the default port in mission-cli.ts.
  const helper = terminalKeyHelper(sup, { passphrase: "synthetic-passphrase-4", now });
  const portFor = (allowSoftwareKey: boolean) => v3ApprovalPort(env, { helper, now, platform: "linux", allowSoftwareKey, io: { err: () => {} } });
  const refused = io();
  await assert.rejects(asTerminal(() => missionCommand(["enable"], env, { personPresent: true, approvalPort: portFor(false), now, io: refused.io })), (err: unknown) => {
    assert.ok(err instanceof McStop);
    assert.equal(err.message, "align mission enable needs your approval key. Run it yourself in a terminal; you will be asked to confirm with Touch ID or your approval key.");
    assert.equal(err.hint, "No approval key is set up on this computer. Run the command again with --allow-software-key (or set ALIGN_ALLOW_SOFTWARE_KEY=1) to set one up.");
    return true;
  });
  assert.equal(readMissionMode(sup), null);
  // The flag is accepted once, by enable only.
  for (const argv of [["enable", "--allow-software-key", "--allow-software-key"], ["disable", "--allow-software-key"], ["status", "--allow-software-key"]]) {
    const u = io();
    assert.equal(await missionCommand(argv, env, { personPresent: true, io: u.io }), 2, argv.join(" "));
  }
  const ok = io();
  // The verifier of Linux too: on a Mac a software key counts as no key (keyAccepted).
  const v = v3ProofVerifier(sup, { now, accepts: (key) => keyAccepted(key, "linux") });
  assert.equal(await asTerminal(() => missionCommand(["enable", "--allow-software-key"], env, { personPresent: true, approvalPort: portFor(true), verifier: v, now, io: ok.io })), 0, ok.o.err);
  assert.match(ok.o.out, /^Mission mode is on\./);
  const mode = readMissionMode(sup)!;
  assert.match(mode.proof_id ?? "", /^hc_[0-9a-f]{16}$/);
  // The proof verifies against the key in <supervision home>/approvals, for exactly this enable.
  const db = openDb(path.join(sup, "align.db"));
  try {
    const target = missionEnableTarget(sup);
    const covers = (sha: string) => confirmationCovers(db, v, mode.proof_id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === MISSION_ENABLE_COMMAND && o.target === target && o.sha256 === sha;
    });
    assert.equal(covers(missionEnableSha256(false)), true);
    assert.equal(covers(missionEnableSha256(true)), false, "it does not cover turning on spawning");
    assert.equal((db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(mode.proof_id) as { bound_to: string }).bound_to, `mission_enable:${target}`);
  } finally {
    v.close();
    db.close();
    clearMissionModeCache();
  }
  assert.equal(fs.existsSync(path.join(sup, "v3")), false, "the key lives in approvals/, never v3/");
  assertNoShimRun();
});

/** The spawn note when Align cannot tell whether align-d runs with --wake: the same steps as SPAWN_NEEDS_PUSH_TEXT. */
const NOT_KNOWN_PUSH = ` It does so only while Align's background service runs with --wake, and Align cannot tell whether it does. ${SPAWN_PUSH_STEPS_TEXT} With no service at all: run align supervise up --wake, or align supervise install --wake.`;

test("mission enable --allow-spawn: one window for the spawning switch; allow_spawn and the proof are written; status says so; align-d reads a hand-set allow_spawn as off", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-mission-spawn-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sup = path.join(root, "sup");
  const env: NodeJS.ProcessEnv = { HOME: path.join(root, "home"), ALIGN_HOME: sup };
  const now = () => NOW;
  const verifier = fakeVerifier();
  const target = missionEnableTarget(sup);
  // Each enable at its own time: align-d takes the newest decision as the switch's proof.
  const enable = async (argv: string[], at = NOW) => {
    const port = fakeApprovalPort({ now: () => at });
    const r = io();
    const code = await asTerminal(() => missionCommand(argv, env, { personPresent: true, approvalPort: port, verifier, now: () => at, clock: () => at, io: r.io }));
    return { code, port, ...r.o };
  };
  // Not from an agent: refused before any window, nothing written.
  const agent = io();
  await assert.rejects(missionCommand(["enable", "--allow-spawn"], env, { personPresent: false, approvalPort: fakeApprovalPort({ now }), verifier, now, io: agent.io }), McStop);
  assert.equal(readMissionMode(sup), null);
  // As the person: one window, for the spawning switch of this home.
  const on = await enable(["enable", "--allow-spawn"]);
  assert.equal(on.code, 0, on.err);
  assert.ok(on.out.startsWith(`Mission mode is on, and Align may start worker sessions in new lanes.${NOT_KNOWN_PUSH}\n`), on.out);
  assert.equal(on.port.requests.length, 1);
  assert.equal(on.port.requests[0].what, relaxWhat("cli_override", { command: MISSION_ENABLE_COMMAND, target, sha256: missionEnableSha256(true) }));
  assert.match(on.port.requests[0].statement, /start worker sessions/);
  const mode = readMissionMode(sup)!;
  assert.deepEqual([mode.enabled, mode.allow_spawn], [true, true]);
  assert.match(mode.proof_id ?? "", /^hc_[0-9a-f]{16}$/);
  // Status: spawning allowed, with the other condition said: align-d must run with active push on. No install here,
  // so whether it does is not known.
  const status = io();
  assert.equal(await missionCommand(["status"], env, { verifier, now, io: status.io }), 0);
  assert.ok(status.o.out.includes(`\nStarting worker sessions: allowed. Align may start a worker in a new lane when no open session can take a task.${NOT_KNOWN_PUSH}\n`), status.o.out);
  // An install record whose service file is gone reads as not known too (installedServiceWake null), and there
  // align supervise install --wake alone is refused ("already installed"): the note names uninstall before it.
  fs.mkdirSync(sup, { recursive: true });
  fs.writeFileSync(path.join(sup, "supervise-install.json"), JSON.stringify({
    schema: 1, home: sup, node: process.execPath, cli: path.join(sup, "unified-runtime", "cli.js"), claude: false, codex: false,
    service: { file: path.join(root, "gone", "synthetic.plist") },
  }), { mode: 0o600 });
  const recorded = io();
  assert.equal(await missionCommand(["status"], env, { verifier, now, io: recorded.io }), 0);
  assert.ok(recorded.o.out.includes(NOT_KNOWN_PUSH), recorded.o.out);
  const uninstallAt = recorded.o.out.indexOf("run align supervise uninstall");
  assert.ok(uninstallAt > 0 && uninstallAt < recorded.o.out.indexOf("align supervise install --wake"), recorded.o.out);
  fs.rmSync(path.join(sup, "supervise-install.json"));
  // An align-d installed with active push: nothing more to say. One installed without it: Align starts none, and how to turn it on.
  const pushOn = io();
  assert.equal(await missionCommand(["status"], env, { verifier, now, io: pushOn.io, serviceWake: () => true }), 0);
  assert.match(pushOn.o.out, /\nStarting worker sessions: allowed\. Align may start a worker in a new lane when no open session can take a task\.\n/);
  const pushOff = io();
  assert.equal(await missionCommand(["status"], env, { verifier, now, io: pushOff.io, serviceWake: () => false }), 0);
  assert.match(pushOff.o.out, new RegExp(`\\nStarting worker sessions: allowed\\. Align may start a worker in a new lane when no open session can take a task\\.\\n${SPAWN_NEEDS_PUSH_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
  // align-d's check verifies the switch against the allow_spawn it holds.
  const db = openDb(path.join(sup, "align.db"));
  const lines: string[] = [];
  try {
    const check = missionModeCheck(db, sup, verifier, (l) => void lines.push(l));
    assert.equal(check(mode, NOW), true);
    setMissionModeCheck(sup, check);
    clearMissionModeCache();
    assert.equal(spawnAllowed(sup, NOW), true);
    // Asked again without the flag: a new window for a switch without spawning, and allow_spawn false.
    const plain = await enable(["enable"], NOW + MIN);
    assert.equal(plain.code, 0, plain.err);
    assert.equal(plain.port.requests.length, 1, "a switch with spawning is not taken for one without");
    assert.equal(plain.port.requests[0].what, relaxWhat("cli_override", { command: MISSION_ENABLE_COMMAND, target, sha256: missionEnableSha256(false) }));
    const off = readMissionMode(sup)!;
    assert.deepEqual([off.enabled, off.allow_spawn], [true, false]);
    assert.equal(check(off, NOW + MIN), true);
    assert.equal(check(mode, NOW + MIN), false, "the earlier switch with spawning was superseded");
    clearMissionModeCache();
    assert.deepEqual([missionEnabled(sup, NOW + MIN), spawnAllowed(sup, NOW + MIN)], [true, false]);
    const notNow = io();
    assert.equal(await missionCommand(["status"], env, { verifier, now, io: notNow.io }), 0);
    assert.match(notNow.o.out, /\nStarting worker sessions: not allowed\. align mission enable --allow-spawn allows it\.\n/);
    // allow_spawn set by hand: the proof covers a switch without spawning, so align-d reads the whole switch as off.
    const forged = { ...off, allow_spawn: true, changed_at: off.changed_at + 1 };
    fs.writeFileSync(missionModeFile(sup), JSON.stringify(forged), { mode: 0o600 });
    clearMissionModeCache();
    assert.equal(readMissionMode(sup)?.allow_spawn, true, "the file says spawning is on");
    assert.equal(check(forged, NOW + 2 * MIN), false);
    assert.deepEqual([missionEnabled(sup, NOW + 2 * MIN), spawnAllowed(sup, NOW + 2 * MIN)], [false, false]);
    assert.equal(lines.length, 2, "one line per switch state that does not verify (the superseded one, then the forged one)");
    for (const l of lines) assert.match(l, /^Align: mission mode is switched on, but the switch has no approval that verifies, so Align treats it as off\./);
  } finally {
    setMissionModeCheck(sup, null);
    db.close();
    clearMissionModeCache();
  }
  assertNoShimRun();
});

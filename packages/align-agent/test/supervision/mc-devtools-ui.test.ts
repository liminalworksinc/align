// PR 4: DevTools Lane Wiring (`--with chrome-devtools`), Passive UI Evidence Verification (`lane_ui_evidence`),
// Visual Proof Cards & Launch/Attach/Baton UI (`align open` / `align top`), and PR Receipt UI Check Line.
// Every mission, lane, path, screenshot, host, and token in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { detectClaudeDevtools, isSafeLaneId, writeLaneDevtoolsMcpConfig } from "../../src/supervision/engine/devtools.ts";
import { finalCheck, humanVoice } from "../../src/supervision/engine/human-voice.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { recordLaunch } from "../../src/supervision/engine/launch.ts";
import {
  captureDevtoolsPostToolUse,
  copyLaneScreenshot,
  formatPrUiCheckLine,
  formatUiEvidenceSummary,
  getLaneUiEvidence,
  MAX_SCREENSHOT_BYTES,
  parseConsoleMessagesPayload,
  parseNetworkRequestsPayload,
  parseScreenshotPayload,
  readLaneEvidenceImage,
  sniffImageMagic,
} from "../../src/supervision/engine/ui-evidence.ts";
import { gatherUpdateFacts, missionRefFor, renderJira, renderPrReceipt } from "../../src/supervision/engine/updates.ts";
import { evaluateUiEvidence } from "../../src/supervision/engine/verify-gate.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { DAY, MIN } from "../../src/supervision/time.ts";
import { buildUiState, localDayStart, readOnlyState, type UiStateV1 } from "../../src/supervision/ui/state.ts";
import { detailsText, parseKeys, renderFrame, renderSnapshot, runTop, TOP_HELP_LINES } from "../../src/supervision/ui/tui.ts";
import { POPOVER_CSP, POPOVER_HTML, POPOVER_SCRIPT } from "../../src/supervision/ui/web-popover.ts";
import { tmpDb, tmpDir } from "./helpers.ts";
import { fakeVerifier, MC_T0, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { fakeConfirm, uiInput } from "./mc-support/ui-fixtures.ts";
import { EventEmitter } from "node:events";

const posixOnly = { skip: process.platform === "win32" ? "POSIX permissions and Unix sockets" : false };

// Minimal valid raster image byte fixtures (PNG, JPEG, WebP).
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const WEBP_BYTES = Buffer.from("524946461000000057454250565038200400000000000000", "hex");

const NOW = Date.UTC(2026, 11, 20, 14, 32, 0);

function seedLane(db: ReturnType<typeof openDb>, opts: { lane_id?: string; mission_id: string; repo_root: string; worktree_path: string; owner_session_id?: string | null }) {
  const lane_id = opts.lane_id ?? "ln_ui-check";
  const name = lane_id.replace(/^ln_/, "");
  db.prepare(
    `INSERT INTO lanes (lane_id, mission_id, repo_root, worktree_path, git_branch, base_branch, port_start, port_end, owner_session_id, owner_harness, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'main', 24100, 24109, ?, 'claude-code', 'active', ?, ?)`,
  ).run(lane_id, opts.mission_id, opts.repo_root, opts.worktree_path, `lane/${name}`, opts.owner_session_id ?? null, NOW - 10 * MIN, NOW - 10 * MIN);
  return lane_id;
}

// ---- 1. Scoped DevTools Lane Wiring & claude-devtools Detection -----------------------------------------------------

test("writeLaneDevtoolsMcpConfig writes 0600 isolated per-lane MCP config with align-supervise + chrome-devtools-mcp and ALIGN_LANE_PORT", () => {
  const base = tmpDir("align-dt-cfg-");
  const home = path.join(base, "sup");
  const res = writeLaneDevtoolsMcpConfig(home, "ln_ui-1", { port: 24100, harness: "claude-code" });

  assert.equal(path.basename(res.mcpConfigPath), "mcp.json");
  assert.ok(res.mcpConfigPath.includes(path.join("runtime", "ln_ui-1", "mcp.json")));
  assert.ok(res.profileDir.endsWith(path.join("runtime", "ln_ui-1", "chrome-profile")));
  assert.deepEqual(res.env, { ALIGN_LANE_PORT: "24100" });

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(res.mcpConfigPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(res.profileDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.dirname(res.mcpConfigPath)).mode & 0o777, 0o700);
  }

  const parsed = JSON.parse(fs.readFileSync(res.mcpConfigPath, "utf8")) as {
    mcpServers: Record<string, { type: string; command: string; args: string[] }>;
  };
  assert.ok(parsed.mcpServers["align-supervise"], "registers align-supervise");
  assert.ok(parsed.mcpServers["chrome-devtools"], "registers chrome-devtools");
  const dtArgs = parsed.mcpServers["chrome-devtools"].args;
  assert.ok(dtArgs.includes(`--user-data-dir=${res.profileDir}`), "isolated chrome-profile dir");
  assert.ok(!JSON.stringify(parsed).includes("Application Support/Google/Chrome"), "never touches personal Chrome profile");
  assert.ok(!JSON.stringify(parsed).includes(".config/google-chrome"), "never touches personal Linux Chrome profile");
});

test("writeLaneDevtoolsMcpConfig rejects path traversal, invalid ports, and symlinks", posixOnly, () => {
  const base = tmpDir("align-dt-sec-");
  const home = path.join(base, "sup");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });

  for (const badId of ["", "..", "../escape", "ln_a/b", "ln_a\\b", ".hidden", "ln_a..b", "con", "ln_a%2fb", "-flag"]) {
    assert.equal(isSafeLaneId(badId), false, badId);
    assert.throws(() => writeLaneDevtoolsMcpConfig(home, badId, { port: 24100 }), /Invalid lane_id/, badId);
  }
  for (const badPort of [80, 1023, 3100, 65536, 24100.5]) {
    assert.throws(() => writeLaneDevtoolsMcpConfig(home, "ln_ok", { port: badPort }), /Lane port/, String(badPort));
  }

  // Symlinked runtime directory is refused.
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside, { mode: 0o755 });
  fs.symlinkSync(outside, path.join(home, "runtime"));
  assert.throws(() => writeLaneDevtoolsMcpConfig(home, "ln_ok", { port: 24100 }), /symlink|private directory/i);
  fs.unlinkSync(path.join(home, "runtime"));

  // Symlinked mcp.json inside lane dir is refused.
  const laneDir = path.join(home, "runtime", "ln_sym");
  fs.mkdirSync(laneDir, { recursive: true, mode: 0o700 });
  const target = path.join(outside, "target.json");
  fs.writeFileSync(target, "original");
  fs.symlinkSync(target, path.join(laneDir, "mcp.json"));
  assert.throws(() => writeLaneDevtoolsMcpConfig(home, "ln_sym", { port: 24100 }), /symlink/i);
  assert.equal(fs.readFileSync(target, "utf8"), "original");
});

test("detectClaudeDevtools checks PATH and standard install locations read-only across platforms", () => {
  const makeStat = (files: Record<string, { dir?: boolean; mode?: number }>) => (p: string) => {
    const hit = files[p];
    if (!hit) return null;
    return {
      isFile: () => !hit.dir,
      isDirectory: () => !!hit.dir,
      mode: hit.mode ?? 0o755,
    };
  };

  // macOS PATH hit
  const onPath = detectClaudeDevtools(
    { PATH: "/opt/synthetic/bin:/usr/bin", HOME: "/Users/sampleuser" },
    "darwin",
    { statSync: makeStat({ "/opt/synthetic/bin/claude-devtools": { mode: 0o755 } }) },
  );
  assert.deepEqual(onPath, { installed: true, path: "/opt/synthetic/bin/claude-devtools", source: "path" });

  // Non-executable file on POSIX PATH is ignored
  const nonExec = detectClaudeDevtools(
    { PATH: "/opt/synthetic/bin", HOME: "/Users/sampleuser" },
    "linux",
    { statSync: makeStat({ "/opt/synthetic/bin/claude-devtools": { mode: 0o644 } }) },
  );
  assert.deepEqual(nonExec, { installed: false, path: null, source: null });

  // macOS Applications bundle
  const macApp = detectClaudeDevtools(
    { PATH: "/usr/bin", HOME: "/Users/sampleuser" },
    "darwin",
    { statSync: makeStat({ "/Applications/Claude DevTools.app": { dir: true } }) },
  );
  assert.deepEqual(macApp, { installed: true, path: "/Applications/Claude DevTools.app", source: "app" });

  // Windows LocalAppData install
  const winApp = detectClaudeDevtools(
    { PATH: "C:\\Windows\\System32", LOCALAPPDATA: "C:\\Users\\sampleuser\\AppData\\Local" },
    "win32",
    { statSync: makeStat({ "C:\\Users\\sampleuser\\AppData\\Local\\Programs\\claude-devtools\\claude-devtools.exe": { mode: 0o644 } }) },
  );
  assert.deepEqual(winApp, {
    installed: true,
    path: "C:\\Users\\sampleuser\\AppData\\Local\\Programs\\claude-devtools\\claude-devtools.exe",
    source: "app",
  });

  // Absent
  const absent = detectClaudeDevtools({ PATH: "/nowhere", HOME: "/Users/sampleuser" }, "linux", { statSync: makeStat({}) });
  assert.deepEqual(absent, { installed: false, path: null, source: null });
});

test("D2 invariant: devtools.ts and ui-evidence.ts never import child_process", () => {
  for (const rel of ["../../src/supervision/engine/devtools.ts", "../../src/supervision/engine/ui-evidence.ts"]) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /child_process/, rel);
    assert.doesNotMatch(src, /\u2014/, `zero em dashes in ${rel}`);
  }
});

// ---- 2. Passive UI Evidence Parsing, Magic-Byte Screenshot Copy, Staleness, and Verify Gate -------------------------

test("passive parsers handle structured and text chrome-devtools payloads accurately", () => {
  // Console structured array + route query stripping
  assert.deepEqual(
    parseConsoleMessagesPayload(
      { url: "http://127.0.0.1:24100/app/inbox?token=secret123#top" },
      { messages: [{ level: "log", text: "ok" }, { level: "error", text: "TypeError" }, { level: "exception", text: "boom" }] },
    ),
    { console_errors: 2, route: "/app/inbox" },
  );
  // Console MCP content text format
  assert.deepEqual(
    parseConsoleMessagesPayload(
      {},
      { content: [{ type: "text", text: "Page URL: http://localhost:24100/app\nmsgid=1 [info] ready\nmsgid=2 [error] Uncaught ReferenceError\n" }] },
    ),
    { console_errors: 1, route: "/app" },
  );
  assert.deepEqual(parseConsoleMessagesPayload({}, "No console messages found."), { console_errors: 0, route: null });

  // Network structured & text (ignores 200/404 and port :5000 / 500ms)
  assert.deepEqual(
    parseNetworkRequestsPayload(
      { route: "/dashboard" },
      { requests: [{ status: 200 }, { status: 404 }, { status: 500 }, { status: 503 }] },
    ),
    { network_5xx: 2, route: "/dashboard" },
  );
  assert.deepEqual(
    parseNetworkRequestsPayload(
      {},
      "reqid=1 GET http://127.0.0.1:5000/app [200] 500ms\nreqid=2 POST http://127.0.0.1:5000/api/save [502]\n",
    ),
    { network_5xx: 1, route: "/app" },
  );

  // Screenshot path extraction
  assert.equal(
    parseScreenshotPayload({ filePath: "/tmp/shot.png", url: "http://127.0.0.1:24100/settings" }, { ok: true }).file_path,
    "/tmp/shot.png",
  );
  assert.equal(
    parseScreenshotPayload({}, "Saved screenshot to /tmp/captured.webp").file_path,
    "/tmp/captured.webp",
  );
});

test("copyLaneScreenshot enforces magic bytes (PNG/JPEG/WebP), 5 MiB cap, symlink refusal, and mode 0600", posixOnly, () => {
  const base = tmpDir("align-dt-img-");
  const home = path.join(base, "sup");
  const srcDir = path.join(base, "src");
  fs.mkdirSync(srcDir, { recursive: true });

  // Valid PNG, then replaced by JPEG (cleans up old .png), then WebP
  const pngFile = path.join(srcDir, "a.png");
  const jpgFile = path.join(srcDir, "b.jpg");
  const webpFile = path.join(srcDir, "c.webp");
  fs.writeFileSync(pngFile, PNG_BYTES);
  fs.writeFileSync(jpgFile, JPEG_BYTES);
  fs.writeFileSync(webpFile, WEBP_BYTES);

  const c1 = copyLaneScreenshot(home, "ln_ui-img", pngFile);
  assert.ok(c1 && c1.mime === "image/png" && c1.ext === "png");
  assert.equal(fs.statSync(c1.path).mode & 0o777, 0o600);

  const c2 = copyLaneScreenshot(home, "ln_ui-img", jpgFile);
  assert.ok(c2 && c2.mime === "image/jpeg" && c2.ext === "jpg");
  assert.equal(fs.existsSync(c1.path), false, "old .png removed when replaced by .jpg");

  const c3 = copyLaneScreenshot(home, "ln_ui-img", webpFile);
  assert.ok(c3 && c3.mime === "image/webp" && c3.ext === "webp");
  assert.deepEqual(readLaneEvidenceImage(home, "ln_ui-img")?.bytes, WEBP_BYTES);

  // Reject SVG / HTML disguised as .png
  const svgFake = path.join(srcDir, "evil.png");
  fs.writeFileSync(svgFake, "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"></svg>");
  assert.equal(sniffImageMagic(fs.readFileSync(svgFake)), null);
  assert.equal(copyLaneScreenshot(home, "ln_ui-bad", svgFake), null);

  // Reject oversized file (> 5 MiB)
  const bigFile = path.join(srcDir, "big.png");
  const bigBuf = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_SCREENSHOT_BYTES + 64, 0)]);
  fs.writeFileSync(bigFile, bigBuf);
  assert.equal(copyLaneScreenshot(home, "ln_ui-big", bigFile), null);

  // Reject symlinked source file
  const linkSrc = path.join(srcDir, "link.png");
  fs.symlinkSync(pngFile, linkSrc);
  assert.equal(copyLaneScreenshot(home, "ln_ui-sym", linkSrc), null);
});

test("copyLaneScreenshot confines sourcePath to allowedRoots (worktree, repo, tmpdir, runtime/<lane_id>) and blocks symlink escapes", posixOnly, () => {
  const base = tmpDir("align-dt-roots-");
  const home = path.join(base, "sup");
  const wt = path.join(base, "wt");
  const repo = path.join(base, "repo");
  const outside = path.join(base, "outside");
  const runtimeLane = path.join(home, "runtime", "ln_conf");
  for (const d of [wt, repo, outside, runtimeLane]) fs.mkdirSync(d, { recursive: true });

  const inWt = path.join(wt, "shot.png");
  const inRepo = path.join(repo, "shot.png");
  const inRuntime = path.join(runtimeLane, "shot.png");
  const inOutside = path.join(outside, "secret.png");
  for (const f of [inWt, inRepo, inRuntime, inOutside]) fs.writeFileSync(f, PNG_BYTES);

  // Explicit allowedRoots accepts inside wt/repo/runtime and refuses outside (even though outside is inside os.tmpdir()).
  assert.ok(copyLaneScreenshot(home, "ln_conf", inWt, { allowedRoots: [wt] }));
  assert.equal(copyLaneScreenshot(home, "ln_conf", inOutside, { allowedRoots: [wt] }), null);
  assert.equal(copyLaneScreenshot(home, "ln_conf", inRepo, { allowedRoots: [wt] }), null);
  assert.ok(copyLaneScreenshot(home, "ln_conf", inRepo, { allowedRoots: [wt, repo] }));
  assert.ok(copyLaneScreenshot(home, "ln_conf", inRuntime, { allowedRoots: [runtimeLane] }));

  // Empty allowedRoots fails closed.
  assert.equal(copyLaneScreenshot(home, "ln_conf", inWt, { allowedRoots: [] }), null);

  // Intermediate directory symlink inside allowed root pointing outside is refused (realpath escape).
  const dirLink = path.join(wt, "escaped-dir");
  fs.symlinkSync(outside, dirLink);
  assert.equal(copyLaneScreenshot(home, "ln_conf", path.join(dirLink, "secret.png"), { allowedRoots: [wt] }), null);

  // Relative traversal out of allowed root is refused.
  assert.equal(copyLaneScreenshot(home, "ln_conf", path.join("..", "outside", "secret.png"), { cwd: wt, allowedRoots: [wt] }), null);
});

test("passive PostToolUse wiring records UI evidence, flips stale on code file_edit, and resets cleanly on post-edit recheck", () => {
  const { db, home } = tmpDb();
  const repo = path.join(path.dirname(home), "repo");
  const wt = path.join(path.dirname(home), "repo.worktrees", "ui-1");
  fs.mkdirSync(wt, { recursive: true });
  const shot1 = path.join(wt, "shot1.png");
  const shot2 = path.join(wt, "shot2.png");
  fs.writeFileSync(shot1, PNG_BYTES);
  fs.writeFileSync(shot2, JPEG_BYTES);

  const m = seedMission(db, { title: "ui-proof-mission", repo_root: repo, git_branch: "main" });
  const missionId = String(m.mission_id);
  const sid = "ses_devtools_1";
  seedSession(db, { session_id: sid, mission_id: missionId, repo_root: wt, cwd: wt, workstream_id: "ui-1@lane/ui-1", last_active_at: NOW });
  const laneId = seedLane(db, { lane_id: "ln_ui-1", mission_id: missionId, repo_root: repo, worktree_path: wt, owner_session_id: sid });

  const post = (tool_name: string, tool_input: unknown, tool_response: unknown, at: number, call_id: string) => {
    const inp = parseHookInput("claude", "PostToolUse", {
      session_id: sid,
      cwd: wt,
      tool_name,
      tool_input,
      tool_response,
      tool_use_id: call_id,
    }, new Map())!;
    handleHook(db, home, inp, at, true);
  };

  post("mcp__chrome-devtools__list_console_messages", { url: "http://127.0.0.1:24100/app" }, { messages: [{ level: "log", text: "booted" }] }, NOW, "call_1");
  post("mcp__chrome-devtools__list_network_requests", {}, { requests: [{ status: 200, url: "http://127.0.0.1:24100/app" }] }, NOW + 1000, "call_2");
  post("mcp__chrome-devtools__take_screenshot", { filePath: shot1 }, { ok: true }, NOW + 2000, "call_3");

  const row1 = getLaneUiEvidence(db, laneId);
  assert.ok(row1);
  assert.equal(row1.route, "/app");
  assert.equal(row1.console_errors, 0);
  assert.equal(row1.network_5xx, 0);
  assert.equal(row1.stale, 0);
  assert.ok(row1.screenshot_path && row1.screenshot_path.endsWith(`${laneId}.png`));

  const verdict1 = evaluateUiEvidence(db, { lane_id: laneId }, { utc: true });
  assert.ok(verdict1);
  assert.equal(verdict1.status, "clean_observed");
  assert.equal(verdict1.summary, "0 console errors, 0 5xx responses observed on /app at 14:32 after last edit");
  assert.doesNotMatch(verdict1.summary, /bug-free|verified bug-free/i);

  // Non-code edit (README.md) does NOT flip stale.
  ingestEvent(db, { ts: NOW + 3000, session_id: sid, harness: "claude-code", cwd: wt, repo_root: wt, kind: "file_edit", target: path.join(wt, "README.md"), status: "ok" }, NOW + 3000);
  assert.equal(getLaneUiEvidence(db, laneId)!.stale, 0);

  // Code file_edit flips stale = 1 automatically.
  ingestEvent(db, { ts: NOW + 4000, session_id: sid, harness: "claude-code", cwd: wt, repo_root: wt, kind: "file_edit", target: path.join(wt, "src", "App.tsx"), status: "ok" }, NOW + 4000);
  const staleRow = getLaneUiEvidence(db, laneId)!;
  assert.equal(staleRow.stale, 1);
  const verdictStale = evaluateUiEvidence(db, { mission_id: missionId }, { utc: true })!;
  assert.equal(verdictStale.stale, true);
  assert.equal(verdictStale.status, "stale");
  assert.match(verdictStale.summary, /^stale: files edited since last UI check /);

  // Fresh post-edit check resets stale = 0 and clears old pre-edit screenshot until a new screenshot arrives.
  post("mcp__chrome-devtools__list_console_messages", { url: "http://127.0.0.1:24100/app/v2" }, { messages: [{ level: "error", text: "Boom" }] }, NOW + 5000, "call_4");
  const afterEdit1 = getLaneUiEvidence(db, laneId)!;
  assert.equal(afterEdit1.stale, 0);
  assert.equal(afterEdit1.console_errors, 1);
  assert.equal(afterEdit1.screenshot_path, null, "old pre-edit screenshot cleared when starting fresh post-edit check");

  // New screenshot in the fresh cycle merges cleanly without losing console_errors.
  post("mcp__chrome-devtools__take_screenshot", { filePath: shot2 }, { ok: true }, NOW + 6000, "call_5");
  const afterEdit2 = getLaneUiEvidence(db, laneId)!;
  assert.equal(afterEdit2.console_errors, 1);
  assert.ok(afterEdit2.screenshot_path?.endsWith(`${laneId}.jpg`));
  const verdictIssues = evaluateUiEvidence(db, { lane_id: laneId }, { utc: true })!;
  assert.equal(verdictIssues.status, "issues_observed");
  assert.equal(verdictIssues.summary, "1 console error, 0 5xx responses observed on /app/v2 at 14:32 after last edit");

  // Hot-path latency sanity: 25 non-devtools PostToolUse calls stay well below 25ms per call.
  const t0 = performance.now();
  for (let i = 0; i < 25; i++) {
    const inp = parseHookInput("claude", "PostToolUse", {
      session_id: sid,
      cwd: wt,
      tool_name: "Read",
      tool_input: { file_path: path.join(wt, "src", "App.tsx") },
      tool_response: { content: "ok" },
      tool_use_id: `read_${i}`,
    }, new Map())!;
    handleHook(db, home, inp, NOW + 7000 + i, true);
  }
  const avgMs = (performance.now() - t0) / 25;
  assert.ok(avgMs < 25, `expected non-devtools PostToolUse < 25ms avg, got ${avgMs.toFixed(2)}ms`);

  db.close();
});

// ---- 3. UI State (v15 + v14 --offline fallback) & Authenticated GET /ui/evidence/<lane_id> --------------------------

test("buildUiState surfaces launches, lane_ui_evidence (without local paths), fleet AFK state, claude_devtools_installed, and stays v14-safe offline", () => {
  const { db, home } = tmpDb();
  const repo = "/synthetic/ui-app";
  const wt = "/synthetic/ui-app.worktrees/ui-1";
  const m = seedMission(db, { title: "ui-surface-mission", repo_root: repo, git_branch: "main", updated_at: NOW });
  const missionId = String(m.mission_id);
  const sid = "ses_ui_state_1";
  seedSession(db, { session_id: sid, mission_id: missionId, repo_root: wt, cwd: wt, workstream_id: "ui-1@lane/ui-1", last_active_at: NOW - MIN });
  const laneId = seedLane(db, { lane_id: "ln_ui-1", mission_id: missionId, repo_root: repo, worktree_path: wt, owner_session_id: sid });

  // Seed launch, UI evidence, and AFK fleet state.
  const launch = recordLaunch(db, {
    mission_id: missionId,
    lane_id: laneId,
    session_id: sid,
    harness: "claude-code",
    recipe: "ui",
    exec_mode: "bg",
    bg_handle: "pid:4242",
    launched_by: "human_cli",
    policy_digest: "0123456789abcdef",
  }, NOW - 5 * MIN);
  db.prepare(
    `INSERT INTO lane_ui_evidence (lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale)
     VALUES (?, ?, '/app', 0, 0, '/Users/sampleuser/.align-local/evidence/ln_ui-1.png', ?, 0)`,
  ).run(laneId, missionId, NOW - 2 * MIN);
  db.prepare("UPDATE fleet_state SET afk_since_ts = ?, afk_remote_mission_id = ? WHERE id = 1").run(NOW - 10 * MIN, missionId);

  const state = buildUiState(db, uiInput({
    now: NOW,
    dayStart: localDayStart(NOW),
    verifier: fakeVerifier(),
    claudeDevtoolsInstalled: true,
  }));

  assert.equal(state.claude_devtools_installed, true);
  assert.equal(state.fleet.afk_since_ts, NOW - 10 * MIN);
  assert.equal(state.fleet.afk_remote_mission_id, missionId);

  const mission = state.missions.find((x) => x.id === missionId)!;
  assert.ok(mission);
  assert.equal(mission.launches?.length, 1);
  assert.deepEqual(mission.launches![0], {
    launch_id: launch.launch_id,
    lane_id: laneId,
    harness: "claude-code",
    label: "Claude Code",
    recipe: "ui",
    exec_mode: "bg",
    bg_handle: "pid:4242",
    active: true,
    created_at: NOW - 5 * MIN,
    attach_command: `align attach ${launch.launch_id}`,
  });

  assert.equal(mission.ui_evidence?.length, 1);
  assert.equal(mission.ui_evidence![0].lane_id, laneId);
  assert.equal(mission.ui_evidence![0].route, "/app");
  assert.equal(mission.ui_evidence![0].screenshot_url, `/ui/evidence/${laneId}`);
  assert.equal(mission.ui_evidence![0].stale, false);
  // Local filesystem screenshot_path must NEVER leak into UiStateV1 JSON.
  assert.equal(JSON.stringify(state).includes(".align-local/evidence"), false);
  assert.equal(JSON.stringify(state).includes("/Users/sampleuser"), false);
  db.close();

  // Downgrade DB file to v14 (no launches, no lane_ui_evidence, no afk_since_ts) and read offline via readOnlyState.
  const dbFile = path.join(home, "align.db");
  const raw = new DatabaseSync(dbFile);
  raw.exec("DROP TABLE launches; DROP TABLE lane_ui_evidence; ALTER TABLE fleet_state DROP COLUMN afk_since_ts; ALTER TABLE fleet_state DROP COLUMN afk_remote_mission_id; UPDATE meta SET value = '14' WHERE key = 'schema_version';");
  raw.close();

  const offline = readOnlyState(dbFile, uiInput({ now: NOW, dayStart: localDayStart(NOW), verifier: fakeVerifier() }));
  assert.ok(offline);
  assert.equal(offline.offline, true);
  assert.equal(offline.fleet.afk_since_ts, undefined);
  assert.equal(offline.missions[0].launches, undefined);
  assert.equal(offline.missions[0].ui_evidence, undefined);
});

interface RawReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function sendRaw(o: http.RequestOptions, body?: string): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const req = http.request(o, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("GET /ui/evidence/<lane_id> serves authenticated raster images with nosniff + no-store and blocks traversal/symlinks/fake images", posixOnly, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const sup = path.join(base, "sup");
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const d = await startDaemon({
    home: sup,
    workers: false,
    privateSocket: true,
    wake: null,
    env: { HOME: base, PATH: process.env.PATH },
    ui: { confirm: fakeConfirm({ mode: "terminal" }) },
  });
  t.after(async () => {
    await d.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  // Open loopback UI listener and exchange launch code for session token.
  const openRes = await sendRaw({
    socketPath: d.socketPath!,
    method: "POST",
    path: "/ui/open",
    headers: { "content-type": "application/json", "content-length": 2 },
  }, "{}");
  assert.equal(openRes.status, 200);
  const { port, url } = JSON.parse(openRes.body.toString("utf8")) as { port: number; url: string };
  const code = /#c=([a-f0-9]{32})$/.exec(url)![1];
  const codeBody = JSON.stringify({ code });
  const sessRes = await sendRaw({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/ui/session",
    headers: {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "content-length": Buffer.byteLength(codeBody),
    },
  }, codeBody);
  assert.equal(sessRes.status, 200);
  const token = (JSON.parse(sessRes.body.toString("utf8")) as { token: string }).token;

  const webGet = (p: string, tok: string | null = token, method = "GET") =>
    sendRaw({
      host: "127.0.0.1",
      port,
      method,
      path: p,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        "sec-fetch-site": "same-origin",
        ...(tok ? { "x-align-ui-token": tok } : {}),
        ...(method === "POST" ? { "content-type": "application/json", "content-length": 2 } : {}),
      },
      agent: false,
    }, method === "POST" ? "{}" : undefined);

  // Copy valid PNG and WebP screenshots into <sup/evidence>.
  const srcPng = path.join(base, "ok.png");
  const srcWebp = path.join(base, "ok.webp");
  fs.writeFileSync(srcPng, PNG_BYTES);
  fs.writeFileSync(srcWebp, WEBP_BYTES);
  assert.ok(copyLaneScreenshot(sup, "ln_ui-png", srcPng));
  assert.ok(copyLaneScreenshot(sup, "ln_ui-webp", srcWebp));

  // Unauthenticated request is rejected with 401.
  assert.equal((await webGet("/ui/evidence/ln_ui-png", null)).status, 401);

  // Authenticated request serves exact bytes with magic-derived Content-Type + nosniff + no-store.
  const pngReply = await webGet("/ui/evidence/ln_ui-png");
  assert.equal(pngReply.status, 200);
  assert.equal(pngReply.headers["content-type"], "image/png");
  assert.equal(pngReply.headers["x-content-type-options"], "nosniff");
  assert.equal(pngReply.headers["cache-control"], "no-store");
  assert.equal(pngReply.headers["cross-origin-resource-policy"], "same-origin");
  assert.deepEqual(pngReply.body, PNG_BYTES);

  const webpReply = await webGet("/ui/evidence/ln_ui-webp");
  assert.equal(webpReply.status, 200);
  assert.equal(webpReply.headers["content-type"], "image/webp");
  assert.deepEqual(webpReply.body, WEBP_BYTES);

  // Wrong HTTP method -> 405.
  assert.equal((await webGet("/ui/evidence/ln_ui-png", token, "POST")).status, 405);

  // Path traversal attempts -> 400 (or 404).
  for (const bad of [
    "/ui/evidence/",
    "/ui/evidence/..",
    "/ui/evidence/../state",
    "/ui/evidence/%2e%2e",
    "/ui/evidence/ln_ui-png%2f..%2falign.db",
    "/ui/evidence/a/b",
    "/ui/evidence/.hidden",
    "/ui/evidence/ln_a..b",
  ]) {
    const r = await webGet(bad);
    assert.ok(r.status === 400 || r.status === 404, `${bad} -> ${r.status}`);
  }

  // Symlink planted inside <sup/evidence> pointing to a real PNG outside evidence/ -> 404 (never followed!).
  const outsidePng = path.join(base, "secret.png");
  fs.writeFileSync(outsidePng, PNG_BYTES);
  fs.symlinkSync(outsidePng, path.join(sup, "evidence", "ln_escaped.png"));
  assert.equal((await webGet("/ui/evidence/ln_escaped")).status, 404);

  // Non-image content (HTML/SVG) planted at <sup/evidence/ln_fake.png> -> 404 (magic-byte check rejects!).
  fs.writeFileSync(path.join(sup, "evidence", "ln_fake.png"), "<html><script>alert(1)</script></html>");
  assert.equal((await webGet("/ui/evidence/ln_fake")).status, 404);

  // Missing valid lane_id -> 404.
  assert.equal((await webGet("/ui/evidence/ln_missing")).status, 404);
});

// ---- 4. Web Popover Visual Proof Cards, AFK Banner, Attach Pill, claude-devtools Hint & Recipes ---------------------

test("web popover renders Visual Proof Cards with authenticated data-URL thumbnail, AFK banner, attach pill, claude-devtools hint, and align go recipes under strict CSP", async () => {
  // Strict CSP invariants
  assert.match(POPOVER_CSP, /img-src 'self' data:/);
  assert.doesNotMatch(POPOVER_CSP, /https?:\/\//);
  assert.doesNotMatch(POPOVER_HTML, /[\u2013\u2014]/);

  // Minimal fake DOM (mirrors mc-ui-page.test.ts)
  class FakeNode {
    tagName: string;
    className = "";
    type = "";
    src = "";
    alt = "";
    tabIndex = 0;
    parent: FakeNode | null = null;
    children: FakeNode[] = [];
    private own = "";
    attrs = new Map<string, string>();
    listeners = new Map<string, ((e: unknown) => unknown)[]>();
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    get parentNode() { return this.parent; }
    get childNodes() { return this.children; }
    get textContent(): string { return this.children.length ? this.children.map((c) => c.textContent).join("") : this.own; }
    set textContent(v: string) { this.children = []; this.own = String(v); }
    appendChild(c: FakeNode) { c.parent = this; this.children.push(c); return c; }
    replaceChildren(...cs: FakeNode[]) { this.children = []; this.own = ""; for (const c of cs) this.appendChild(c); }
    setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    addEventListener(t: string, fn: (e: unknown) => unknown) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]); }
    contains(n: FakeNode | null) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
    focus() {}
    all(): FakeNode[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  }

  const body = new FakeNode("body");
  const app = new FakeNode("main");
  const live = new FakeNode("p");
  body.appendChild(app);
  body.appendChild(live);

  const state: UiStateV1 = {
    v: 1,
    generated_at: NOW,
    offline: false,
    host: { platform: "darwin", confirm: "terminal", version: "0.5.1-dev", service: { guardrails: true, steering: true, wake: true } },
    warnings: [],
    badge: { needs_call: 0, high: 0 },
    fleet: {
      on_a_call: false,
      since: null,
      paused_by_call: 0,
      afk_since_ts: NOW - 15 * MIN,
      afk_remote_mission_id: "ms_00000000000000a1",
      afk_delta: {
        verified_lanes: 1,
        ui_screenshots: 1,
        held_actions: 0,
        attention_sessions: 0,
        spend_usd: 1.2,
        unpriced_requests: 0,
        summary: "Since AFK: 1 ready to land, 1 UI screenshot, 0 held sends, 0 needing attention, USD 1.20 spend.",
      },
    },
    claude_devtools_installed: true,
    needs_call: [],
    more_needs_call: 0,
    missions: [{
      id: "ms_00000000000000a1",
      title: "ui-polish",
      task: null,
      goals: [],
      repo: "~/synthetic/ui",
      branch: "feat/ui",
      status: "active",
      now: { word: "working", at: NOW - MIN },
      harnesses: [{ harness: "claude-code", label: "Claude Code", model: "sonnet", live: true }],
      verification: { state: "check_passed", check: "npm test", at: NOW - MIN, passed: true, tally: null },
      pr: null,
      spend_today_usd: 1.2,
      unpriced_today: false,
      mode: null,
      pass_until: null,
      live_sessions: 1,
      paused_sessions: 0,
      paused: [],
      log_only: null,
      latest_session_id: "ses_devtools_ui_1",
      remote_url: "https://claude.ai/code/session_syn_ui_1",
      launches: [{
        launch_id: "lnch_0123456789abcdef",
        lane_id: "ln_ui-1",
        harness: "claude-code",
        label: "Claude Code",
        recipe: "ui",
        exec_mode: "bg",
        bg_handle: "pid:9001",
        active: true,
        created_at: NOW - 5 * MIN,
        attach_command: "align attach lnch_0123456789abcdef",
        remote_url: "https://claude.ai/code/session_syn_ui_1",
      }],
      ui_evidence: [
        {
          lane_id: "ln_ui-1",
          lane_name: "ui-1",
          route: "/app",
          console_errors: 0,
          network_5xx: 0,
          observed_at: NOW - 30_000,
          stale: false,
          screenshot_url: "/ui/evidence/ln_ui-1",
          summary: "0 console errors, 0 5xx responses observed on /app at 14:31 after last edit",
          diff_stat: "2 files changed (3 edits) on lane/ui-1 vs main",
        },
        {
          lane_id: "ln_ui-2",
          lane_name: "ui-2",
          route: "/settings",
          console_errors: 2,
          network_5xx: 1,
          observed_at: NOW - 120_000,
          stale: true,
          screenshot_url: null,
          summary: "stale: files edited since last UI check (last: 2 console errors, 1 5xx response on /settings at 14:30)",
        },
      ],
      attention: [],
      actions: [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }],
    }, {
      id: "ms_00000000000000b2",
      title: "plain-active-mission",
      task: null,
      goals: [],
      repo: "~/synthetic/backend",
      branch: "main",
      status: "active",
      now: { word: "working", at: NOW - MIN },
      harnesses: [{ harness: "claude-code", label: "Claude Code", model: "sonnet", live: true }],
      verification: { state: "idle", check: null, at: null, tally: null },
      pr: null,
      spend_today_usd: 0.5,
      unpriced_today: false,
      mode: null,
      pass_until: null,
      live_sessions: 1,
      paused_sessions: 0,
      paused: [],
      log_only: null,
      attention: [],
      actions: [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }],
    }],
    more_missions: 0,
    receipts: [],
    resources: null,
    first_steps: [],
    plan_url: null,
  };

  const fetched: { path: string; token: string | null }[] = [];
  const fetch = async (p: string, init: { headers: Record<string, string> }) => {
    fetched.push({ path: p, token: init.headers["x-align-ui-token"] ?? null });
    if (p === "/ui/session") return { status: 200, json: async () => ({ token: "tok_synthetic" }) };
    if (p === "/ui/state") return { status: 200, json: async () => structuredClone(state) };
    if (p === "/ui/evidence/ln_ui-1") {
      return {
        status: 200,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "image/png" : null) },
        arrayBuffer: async () => PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength),
      };
    }
    return { status: 404, json: async () => ({}) };
  };

  const ctx = vm.createContext({
    document: { body, activeElement: body, createElement: (t: string) => new FakeNode(t), getElementById: (id: string) => (id === "app" ? app : id === "live" ? live : null) },
    location: { hash: "#c=0123456789abcdef0123456789abcdef" },
    history: { replaceState: () => {} },
    navigator: { clipboard: { writeText: async () => {} } },
    window: { addEventListener: () => {} },
    fetch,
    btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
    Uint8Array,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  vm.runInContext(POPOVER_SCRIPT, ctx);
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));

  const text = app.textContent;
  // AFK banner, executive delta summary & Copy button for align back
  assert.match(text, /AFK autopilot since /);
  assert.match(text, /Since AFK: 1 ready to land, 1 UI screenshot, 0 held sends, 0 needing attention, USD 1\.20 spend\./);
  assert.match(text, /align back/);
  assert.ok(app.all().some((n) => n.tagName === "BUTTON" && n.getAttribute("data-key") === "copy:afk:back"));
  // Launch pill, attach command, clickable Open in Remote Control link, and Baton relay command
  assert.match(text, /Background: Claude Code \(ui\)/);
  assert.match(text, /Handle: pid:9001/);
  assert.match(text, /align attach lnch_0123456789abcdef/);
  assert.match(text, /align relay ms_00000000000000a1 --to codex/);
  // Plain active mission without align launch ALSO gets align relay action with copy button
  assert.match(text, /align relay ms_00000000000000b2 --to codex/);
  assert.ok(app.all().some((n) => n.tagName === "BUTTON" && n.getAttribute("data-key") === "copy:relay:ms_00000000000000b2"));
  // Clickable Open in Remote Control anchor with target=_blank + rel=noopener noreferrer
  const remoteAnchors = app.all().filter((n) => n.tagName === "A" && n.textContent === "Open in Remote Control") as (FakeNode & { href?: string; target?: string; rel?: string })[];
  assert.equal(remoteAnchors.length, 1);
  assert.equal(remoteAnchors[0].href, "https://claude.ai/code/session_syn_ui_1");
  assert.equal(remoteAnchors[0].target, "_blank");
  assert.equal(remoteAnchors[0].rel, "noopener noreferrer");
  // Visual Proof Cards (fresh + stale + diff_stat + Copy buttons)
  assert.match(text, /0 console errors, 0 5xx responses observed on \/app at 14:31 after last edit/);
  assert.match(text, /Diff: 2 files changed \(3 edits\) on lane\/ui-1 vs main/);
  assert.match(text, /align lane land ui-1/);
  assert.match(text, /Stale: files edited since last UI check/);
  for (const key of [
    "copy:proof:land:ms_00000000000000a1:ln_ui-1",
    "copy:proof:relay:ms_00000000000000a1:ln_ui-1",
    "copy:proof:back:ms_00000000000000a1:ln_ui-1",
    "copy:devtools:proof:ms_00000000000000a1:ln_ui-1",
  ]) {
    assert.ok(app.all().some((n) => n.tagName === "BUTTON" && n.getAttribute("data-key") === key), `missing copy button ${key}`);
  }
  // Authenticated screenshot fetch -> inline data URL img (zero external URLs)
  assert.ok(fetched.some((f) => f.path === "/ui/evidence/ln_ui-1" && f.token === "tok_synthetic"));
  const imgs = app.all().filter((n) => n.tagName === "IMG");
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].src, `data:image/png;base64,${PNG_BYTES.toString("base64")}`);
  // Optional claude-devtools hint includes project and session target hint
  assert.match(text, /Inspect in claude-devtools \(project ~\/synthetic\/ui, session ses_devtools_ui_1\)/);
  // Quick align go recipes
  for (const recipe of ["align go fix", "align go ui", "align go review <pr>", "align go remote"]) {
    assert.ok(text.includes(recipe), recipe);
  }
});

// ---- 5. TUI (`align top`): `t` attach hint, `b` Baton relay hint, UI check summary in detail view ------------------

test("align top supports t (attach hint), b (Baton relay hint), AFK banner, and UI check summary in mission details", async () => {
  assert.deepEqual(parseKeys("tb"), ["t", "b"]);
  assert.ok(TOP_HELP_LINES.some((l) => l.includes("attach command")));
  assert.ok(TOP_HELP_LINES.some((l) => l.includes("Baton relay")));

  const state: UiStateV1 = {
    v: 1,
    generated_at: NOW,
    offline: false,
    host: { platform: "darwin", confirm: "terminal", version: "0.5.1-dev", service: { guardrails: true, steering: false, wake: false } },
    warnings: [],
    badge: { needs_call: 0, high: 0 },
    fleet: { on_a_call: false, since: null, paused_by_call: 0, afk_since_ts: NOW - 10 * MIN },
    needs_call: [],
    more_needs_call: 0,
    missions: [{
      id: "ms_00000000000000a1",
      title: "ui-polish",
      task: null,
      goals: [],
      repo: "~/synthetic/ui",
      branch: "feat/ui",
      status: "active",
      now: { word: "working", at: NOW - MIN },
      harnesses: [{ harness: "claude-code", label: "Claude Code", model: "sonnet", live: true }],
      verification: { state: "check_passed", check: "npm test", at: NOW - MIN, passed: true, tally: null },
      pr: null,
      spend_today_usd: 1.0,
      unpriced_today: false,
      mode: null,
      pass_until: null,
      live_sessions: 1,
      paused_sessions: 0,
      paused: [],
      log_only: null,
      launches: [{
        launch_id: "lnch_0123456789abcdef",
        lane_id: "ln_ui-1",
        harness: "claude-code",
        label: "Claude Code",
        recipe: "ui",
        exec_mode: "bg",
        bg_handle: "pid:5555",
        active: true,
        created_at: NOW - 5 * MIN,
        attach_command: "align attach lnch_0123456789abcdef",
      }],
      ui_evidence: [{
        lane_id: "ln_ui-1",
        route: "/app",
        console_errors: 0,
        network_5xx: 0,
        observed_at: NOW - 30_000,
        stale: false,
        screenshot_url: "/ui/evidence/ln_ui-1",
        summary: "0 console errors, 0 5xx responses observed on /app at 14:31 after last edit",
      }],
      attention: [],
      actions: [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }],
    }],
    more_missions: 0,
    receipts: [],
    resources: null,
    first_steps: [],
    plan_url: null,
  };

  // Detail view shows UI check summary line and launch info.
  const detail = detailsText({ kind: "mission", item: state.missions[0] }, NOW, true);
  assert.match(detail, /UI check \(ln_ui-1\): 0 console errors, 0 5xx responses observed on \/app at 14:31 after last edit \[screenshot saved\]/);
  assert.match(detail, /Launch \(bg, running\): Claude Code \[ui\] - align attach lnch_0123456789abcdef/);

  // Main frame shows AFK banner, compact UI check status, and `t attach` on selected mission.
  const frame = renderFrame(state, { cols: 120, rows: 30, charset: "ascii", color: false, now: NOW, selected: 0, view: { kind: "main" }, banner: null, utc: true }).join("\n");
  assert.match(frame, /AFK autopilot active\. Run align back when you return\./);
  assert.match(frame, /UI: 0 err, 0 5xx/);
  assert.match(frame, /t attach/);
  assert.ok(!/[\u2013\u2014]/.test(frame));

  const snap = renderSnapshot(state, { cols: 120, charset: "ascii", now: NOW, utc: true });
  assert.match(snap, /UI: 0 err, 0 5xx/);

  // Interactive keybindings `t` and `b`
  class FakeIn extends EventEmitter {
    isTTY = true;
    setRawMode() { return this; }
    resume() { return this; }
    pause() { return this; }
    key(s: string) { this.emit("data", Buffer.from(s)); }
  }
  const writes: string[] = [];
  const inp = new FakeIn();
  const out = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 24,
    write(s: string) { writes.push(s); return true; },
  });
  const done = runTop([], {
    client: {
      get: async () => ({ status: 200, json: structuredClone(state) }),
      post: async () => ({ status: 404, json: {} }),
    },
    stdin: inp,
    stdout: out,
    env: { LANG: "C", NO_COLOR: "1" },
    platform: "darwin",
    now: () => NOW,
    runCli: async () => 0,
    openUi: async () => "",
    setInterval: (() => 1 as unknown as ReturnType<typeof setInterval>) as typeof setInterval,
    clearInterval: () => {},
  });
  const flush = async () => { for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r)); };
  await flush();

  // Press `t`: shows attach notice
  inp.key("t");
  await flush();
  assert.match(writes.at(-1) ?? "", /Attach to background launch/);
  assert.match(writes.at(-1) ?? "", /align attach lnch_0123456789abcdef/);

  // Esc back, then press `b`: shows Baton relay notice
  inp.key("\x1b");
  await flush();
  inp.key("b");
  await flush();
  assert.match(writes.at(-1) ?? "", /Pass Baton relay to another harness/);
  assert.match(writes.at(-1) ?? "", /align relay ms_00000000000000a1 --to codex/);

  inp.key("q");
  assert.equal(await done, 0);
});

// ---- 6. PR Receipt UI Check Line (`engine/updates.ts`) --------------------------------------------------------------

test("align update --pr appends one concise honest UI check line when fresh, omits when stale, and never leaks screenshot paths", () => {
  const { db, home } = tmpDb();
  const repo = "/synthetic/relay-ui";
  const wt = "/synthetic/relay-ui.worktrees/ui-pr";
  const mRow = seedMission(db, { title: "relay-ui", repo_root: repo, git_branch: "main", verify_cmd: "npm test" });
  const missionId = String(mRow.mission_id);
  const sid = "ses_pr_ui_1";
  seedSession(db, { session_id: sid, mission_id: missionId, repo_root: wt, cwd: wt, workstream_id: "ui-pr@lane/ui-pr", last_active_at: NOW - 5 * MIN });
  const laneId = seedLane(db, { lane_id: "ln_ui-pr", mission_id: missionId, repo_root: repo, worktree_path: wt, owner_session_id: sid });
  seedEvent(db, { session_id: sid, workstream_id: "ui-pr@lane/ui-pr", repo_root: wt, ts: NOW - 10 * MIN, kind: "file_edit", target: `${wt}/src/page.tsx`, status: "ok", exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0 });
  seedEvent(db, { session_id: sid, workstream_id: "ui-pr@lane/ui-pr", repo_root: wt, ts: NOW - 5 * MIN, target: "npm test" });

  // Fresh UI evidence with a local screenshot path stored in SQLite
  db.prepare(
    `INSERT INTO lane_ui_evidence (lane_id, mission_id, route, console_errors, network_5xx, screenshot_path, observed_at, stale)
     VALUES (?, ?, '/app', 0, 0, '/Users/sampleuser/.align-local/evidence/ln_ui-pr.png', ?, 0)`,
  ).run(laneId, missionId, NOW - 2 * MIN);

  const m = missionRefFor(db, missionId)!;
  const win = { label: "7d", from: NOW - 7 * DAY, to: NOW + 1 };
  const f = gatherUpdateFacts(db, m, { now: NOW, window: win, home: "/Users/sampleuser", platform: "darwin", audience: "pr" });
  assert.equal(f.ui_check, "UI check: 0 console errors, 0 5xx responses observed on /app after last edit");

  const pr = renderPrReceipt(f, NOW);
  assert.ok(pr.includes("UI check: 0 console errors, 0 5xx responses observed on /app after last edit"), pr);
  assert.equal(pr.includes("ln_ui-pr.png"), false, "never includes screenshot filename or path");
  assert.equal(pr.includes("/Users/sampleuser"), false, "never leaks home path");
  assert.equal(pr.includes(["file", "://"].join("")), false, "never leaks file URL");
  assert.doesNotMatch(pr, /[\u2013\u2014]/, "zero em/en dashes");

  const hygiene = { audience: "pr" as const, home: "/Users/sampleuser", platform: "darwin" as const, stripTerms: [], blocked: null, redactBlocked: false };
  const voiced = humanVoice(pr, hygiene);
  assert.deepEqual(finalCheck(voiced.text, hygiene), []);

  const jira = renderJira(f, NOW);
  assert.ok(jira.json.source_verified.some((s) => s.kind === "ui_check" && s.text.includes("UI check: 0 console errors, 0 5xx responses observed on /app after last edit")));

  // Flip stale = 1 -> omitted from PR receipt
  db.prepare("UPDATE lane_ui_evidence SET stale = 1 WHERE lane_id = ?").run(laneId);
  assert.equal(formatPrUiCheckLine({ route: "/app", console_errors: 0, network_5xx: 0, stale: 1 }), null);
  const fStale = gatherUpdateFacts(db, m, { now: NOW, window: win, home: "/Users/sampleuser", platform: "darwin", audience: "pr" });
  assert.equal(fStale.ui_check, undefined);
  assert.equal(renderPrReceipt(fStale, NOW).includes("UI check:"), false);

  db.close();
});

test("formatUiEvidenceSummary singular/plural and route-less wording stays strictly honest", () => {
  assert.equal(
    formatUiEvidenceSummary({ route: null, console_errors: 0, network_5xx: 0, observed_at: NOW, stale: 0 }, { utc: true }),
    "0 console errors, 0 5xx responses observed at 14:32 after last edit",
  );
  assert.equal(
    formatUiEvidenceSummary({ route: "/login", console_errors: 1, network_5xx: 1, observed_at: NOW, stale: 0 }, { utc: true }),
    "1 console error, 1 5xx response observed on /login at 14:32 after last edit",
  );
  assert.equal(
    formatUiEvidenceSummary({ route: "/login", console_errors: 0, network_5xx: 2, observed_at: NOW, stale: 1 }, { utc: true }),
    "stale: files edited since last UI check (last: 0 console errors, 2 5xx responses on /login at 14:32)",
  );
  assert.equal(
    formatPrUiCheckLine({ route: null, console_errors: 0, network_5xx: 0, stale: 0 }),
    "UI check: 0 console errors, 0 5xx responses observed after last edit",
  );
  // Sanity: captureDevtoolsPostToolUse returns null cleanly for non-devtools tools.
  const { db, home } = tmpDb();
  assert.equal(
    captureDevtoolsPostToolUse(db, home, { session_id: "ses_x", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "ok" }, MC_T0),
    null,
  );

  // Antigravity call_mcp_tool form + inline base64 PNG image block
  const repo = "/synthetic/ag-repo";
  const wt = "/synthetic/ag-repo.worktrees/ui-ag";
  const m = seedMission(db, { title: "ag-ui", repo_root: repo, git_branch: "main" });
  const mid = String(m.mission_id);
  seedSession(db, { session_id: "ses_ag", mission_id: mid, harness: "antigravity", repo_root: wt, cwd: wt, workstream_id: "ui-ag@lane/ui-ag", last_active_at: NOW });
  seedLane(db, { lane_id: "ln_ui-ag", mission_id: mid, repo_root: repo, worktree_path: wt, owner_session_id: "ses_ag" });

  const agHook = parseHookInput("antigravity", "PostToolUse", {
    session_id: "ses_ag",
    cwd: wt,
    tool_name: "call_mcp_tool",
    tool_input: { ServerName: "chrome-devtools", ToolName: "take_screenshot", Arguments: JSON.stringify({ url: "http://127.0.0.1:24100/@team/board" }) },
    tool_response: { content: [{ type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" }] },
    call_id: "ag_call_1",
  }, new Map())!;
  handleHook(db, home, agHook, NOW, true);
  const agRow = getLaneUiEvidence(db, "ln_ui-ag");
  assert.ok(agRow);
  assert.equal(agRow.route, "/@team/board");
  assert.ok(agRow.screenshot_path?.endsWith("ln_ui-ag.png"));
  assert.deepEqual(readLaneEvidenceImage(home, "ln_ui-ag")?.bytes, PNG_BYTES);

  // PR receipt neutralizes @org/team mention in route so GitHub cannot ping anyone
  const prFacts = gatherUpdateFacts(db, missionRefFor(db, mid)!, { now: NOW + 1000, window: { label: "7d", from: NOW - DAY, to: NOW + 2000 }, home, platform: "darwin", audience: "pr" });
  const prOut = renderPrReceipt(prFacts, NOW + 1000);
  assert.ok(prOut.includes("/`@team/board`"), prOut);

  db.close();
});

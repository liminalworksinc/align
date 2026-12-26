// align top (PLAN PR 6 task 10, pr6.md 2.3 and 8.6): ui/tui.ts frames, keys and terminal handling, and ui-cli.ts
// topCommand. Frames are checked against golden copies at 60x20, 80x24 and 120x30 in both character sets with color
// off. The terminal is a pair of fakes that record raw mode, the alternate screen and every write; the client, the
// timers, the signals and the in-process CLI run are fakes too, so no test needs a real terminal or opens a browser.
// The one program started is the CLI itself from source (`src/cli.ts top --once`, task 15), through mcChildEnv,
// against a real align-d on a private socket under /tmp/align-mc-*. Ledgers are temporary files. Every mission,
// folder, session, recipient, id and amount in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { mcCommand } from "../../src/supervision/mc-cli.ts";
import { SERVICE_DOWN_TEXT as REMOTE_SERVICE_DOWN_TEXT } from "../../src/supervision/remote-cli.ts";
import { offlineState, topCommand } from "../../src/supervision/ui-cli.ts";
import type { UiClient } from "../../src/supervision/ui/client.ts";
import { GUARDRAILS_OFF_WARNING, pausedByLabel, type UiStateV1 } from "../../src/supervision/ui/state.ts";
import { commandText } from "../../src/supervision/ui/confirm.ts";
import {
  ACTIONS_OFF_TEXT, argvCommandText, charsetFor, cleanText, colorFor, detailsText, displayWidth, fit, NO_GATE_TEXT, NO_UI_TEXT, OFFLINE_BANNER, parseKeys, parseTopArgs,
  renderFrame, renderSnapshot, runTop, selectableItems, SERVICE_DOWN_TEXT, TOP_HELP_LINES, TOUCH_ID_WAIT_TEXT, type FrameOptions, type TopDeps,
} from "../../src/supervision/ui/tui.ts";
import { tmpDir } from "./helpers.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { fakeConfirm, seedMission } from "./mc-support/ui-fixtures.ts";

const NOW = Date.UTC(2026, 0, 15, 14, 30, 0);
const H = 3_600_000;
const ESC = "\x1b";
const BEL = "\x07";
const ENTER_SCREEN = "\x1b[?1049h";
const LEAVE_SCREEN = "\x1b[?1049l";

/** A synthetic state: two held items, three missions (one with paused sessions), two receipts, resources. */
function sampleState(): UiStateV1 {
  return {
    v: 1,
    generated_at: NOW,
    offline: false,
    host: { platform: "darwin", confirm: "terminal", version: "0.3.0", service: { guardrails: true, steering: false, wake: false } },
    warnings: [],
    badge: { needs_call: 2, high: 0 },
    fleet: { on_a_call: false, since: null, paused_by_call: 0 },
    needs_call: [
      {
        kind: "send_approval", id: "ea_0123456789ab", mission_id: "ms_00000000000000a1", mission_title: "relay-refactor",
        title: "Approval needed: Email send", detail: "To: person@example.test. Subject: Weekly status (synthetic)", boundary: "a boundary: no outbound mail on weekends",
        at: NOW - 10 * 60_000, expires_at: NOW + 24 * H,
        send: { to: "person@example.test", subject: "Weekly status (synthetic)", text: "All relays are up.\n  Nothing is late.", note: null },
        actions: [
          { id: "approve", label: "Approve", relaxing: true, command: "align approve-action ea_0123456789ab" },
          { id: "deny", label: "Deny", relaxing: false, command: "align deny-action ea_0123456789ab" },
        ],
      },
      {
        kind: "question", id: "esc_synthetic_1", mission_id: "ms_00000000000000b2", mission_title: "billing-cleanup",
        title: "Question from Codex", detail: "Should the synthetic fixture keep the old column?", boundary: null,
        at: NOW - 5 * 60_000, expires_at: null, actions: [{ id: "handoff", label: "Mission notes", relaxing: false, command: null }],
      },
    ],
    more_needs_call: 0,
    missions: [
      {
        id: "ms_00000000000000a1", title: "relay-refactor", task: null, goals: [], repo: "~/synthetic/relay", branch: "feat/relay", status: "active", now: { word: "working", at: NOW - 60_000 },
        harnesses: [{ harness: "claude-code", label: "Claude Code", model: "model-a", live: true }],
        verification: { state: "check_passed", check: "npm test", at: NOW - 20 * 60_000, passed: true, tally: "3 of 3 passed" },
        pr: { number: 101, ci: "passing" }, spend_today_usd: 4.2, unpriced_today: false,
        mode: { mode: "gated", human: true, expires_at: null }, pass_until: null, live_sessions: 1, paused_sessions: 0, paused: [], log_only: null, attention: [],
        actions: [
          { id: "handoff", label: "Handoff notes", relaxing: false, command: null },
          { id: "pause", label: "Pause mission", relaxing: false, command: null },
          { id: "pass", label: "Mission Pass 24h", relaxing: true, command: "align mission pass ms_00000000000000a1 24h" },
        ],
      },
      {
        id: "ms_00000000000000b2", title: "billing-cleanup", task: null, goals: [], repo: "~/synthetic/billing", branch: "fix/billing", status: "waiting_human", now: { word: "waiting", at: NOW - 5 * 60_000 },
        harnesses: [{ harness: "codex", label: "Codex", model: null, live: false }],
        verification: { state: "failing", check: "npm test", at: NOW - 40 * 60_000, passed: false, tally: "1 of 3 passed" },
        pr: null, spend_today_usd: 1.05, unpriced_today: true,
        mode: { mode: "draft_only", human: true, expires_at: NOW + 2 * H }, pass_until: null, live_sessions: 0, paused_sessions: 2,
        paused: [
          { session: "ses_synthetic_2", harness: "Codex", paused_by_label: pausedByLabel("on_a_call", null), at: NOW - 30 * 60_000, resume: "align fleet call off" },
          { session: "ses_synthetic_3", harness: "Codex", paused_by_label: pausedByLabel(null, "human_cli"), at: NOW - 35 * 60_000, resume: null },
        ],
        log_only: null, attention: ["The last check failed"],
        actions: [{ id: "handoff", label: "Handoff notes", relaxing: false, command: null }, { id: "resume", label: "Resume mission", relaxing: false, command: null }],
      },
      {
        id: "ms_00000000000000c3", title: "docs-refresh", task: null, goals: [], repo: "~/synthetic/docs", branch: null, status: "active", now: { word: "stopped", at: NOW - 3 * H },
        harnesses: [], verification: { state: "idle", check: null, at: null, tally: null },
        pr: null, spend_today_usd: null, unpriced_today: false, mode: null, pass_until: NOW + 20 * H, live_sessions: 0, paused_sessions: 0,
        paused: [], log_only: null, attention: [], actions: [{ id: "revoke_pass", label: "End the Mission Pass", relaxing: false, command: null }],
      },
    ],
    more_missions: 0,
    receipts: [
      { id: "ea_aaaaaaaaaaaa", at: NOW - 60 * 60_000, channel: "email", label: "Email", status: "sent", target: "person@example.test", url: "https://mail.example.test/sent/1", mission_title: "relay-refactor" },
      { id: "ea_bbbbbbbbbbbb", at: NOW - 90 * 60_000, channel: "github", label: "PR comment", status: "failed", target: "example/synthetic#7", url: null, mission_title: null },
    ],
    first_steps: [],
    plan_url: null,
    resources: { spend_today_usd: 5.25, savings_hint_usd: 1.5, disk_free_bytes: 42_000_000_000, disk_free_pct: 21, disk_low: false, reclaimable_bytes: 3_200_000_000, idle_vms: 1, measured_at: NOW - 60_000 },
  };
}

const GOLDEN: Record<string, string[]> = {
  "ascii 60x20": [
    "+----------------------------------------------------------+",
    "| ALIGN MISSION CONTROL                   [On a Call: OFF] |",
    "+----------------------------------------------------------+",
    "| NEEDS YOUR CALL (2)                                      |",
    "| > !! Approval needed: Email send  (relay-refactor)       |",
    "|      To: person@example.test. Subject: Weekly status ... |",
    "|      a approve  d deny  Enter details                    |",
    "|   !! Question from Codex  (billing-cleanup)              |",
    "|      Should the synthetic fixture keep the old column?   |",
    "+----------------------------------------------------------+",
    "| MISSIONS (3)  showing 1-1 of 3                           |",
    "|   OK relay-refactor (feat/relay)  Claude Code model-a    |",
    "|      working | OK npm test passed 14:10 | PR #101 CI ... |",
    "+----------------------------------------------------------+",
    "| EXTERNAL RECEIPTS (TODAY)  showing 1-1 of 2              |",
    "|   OK 13:30  Email -> person@example.test (relay-refac... |",
    "+----------------------------------------------------------+",
    "| RESOURCES: Today $5.25 (save about $1.50) | disk 42 G... |",
    "+----------------------------------------------------------+",
    "q quit  j/k move  Enter details  c call  ? help",
  ],
  "unicode 60x20": [
    "┌──────────────────────────────────────────────────────────┐",
    "│ ALIGN MISSION CONTROL                   [On a Call: OFF] │",
    "├──────────────────────────────────────────────────────────┤",
    "│ NEEDS YOUR CALL (2)                                      │",
    "│ > !! Approval needed: Email send  (relay-refactor)       │",
    "│      To: person@example.test. Subject: Weekly status ... │",
    "│      a approve  d deny  Enter details                    │",
    "│   !! Question from Codex  (billing-cleanup)              │",
    "│      Should the synthetic fixture keep the old column?   │",
    "├──────────────────────────────────────────────────────────┤",
    "│ MISSIONS (3)  showing 1-1 of 3                           │",
    "│   OK relay-refactor (feat/relay)  Claude Code model-a    │",
    "│      working | OK npm test passed 14:10 | PR #101 CI ... │",
    "├──────────────────────────────────────────────────────────┤",
    "│ EXTERNAL RECEIPTS (TODAY)  showing 1-1 of 2              │",
    "│   OK 13:30  Email -> person@example.test (relay-refac... │",
    "├──────────────────────────────────────────────────────────┤",
    "│ RESOURCES: Today $5.25 (save about $1.50) | disk 42 G... │",
    "└──────────────────────────────────────────────────────────┘",
    "q quit  j/k move  Enter details  c call  ? help",
  ],
  "ascii 80x24": [
    "+------------------------------------------------------------------------------+",
    "| ALIGN MISSION CONTROL                                       [On a Call: OFF] |",
    "+------------------------------------------------------------------------------+",
    "| NEEDS YOUR CALL (2)                                                          |",
    "| > !! Approval needed: Email send  (relay-refactor)                           |",
    "|      To: person@example.test. Subject: Weekly status (synthetic) | held b... |",
    "|      a approve  d deny  Enter details                                        |",
    "|   !! Question from Codex  (billing-cleanup)                                  |",
    "|      Should the synthetic fixture keep the old column?                       |",
    "+------------------------------------------------------------------------------+",
    "| MISSIONS (3)  showing 1-2 of 3                                               |",
    "|   OK relay-refactor (feat/relay)  Claude Code model-a                        |",
    "|      working | OK npm test passed 14:10 | PR #101 CI passing | $4.20 toda... |",
    "|   !! billing-cleanup (fix/billing)  Codex                                    |",
    "|      waiting for you since 14:25 | !! npm test failed 13:50 | $1.05 today... |",
    "+------------------------------------------------------------------------------+",
    "| EXTERNAL RECEIPTS (TODAY)                                                    |",
    "|   OK 13:30  Email -> person@example.test (relay-refactor)                    |",
    "|   !! 13:00  PR comment -> example/synthetic#7 failed                         |",
    "|                                                                              |",
    "+------------------------------------------------------------------------------+",
    "| RESOURCES: Today $5.25 (save about $1.50) | disk 42 GB free | 3.2 GB recl... |",
    "+------------------------------------------------------------------------------+",
    "q quit  j/k move  Enter details  c call  o open  r refresh  ? help",
  ],
  "unicode 80x24": [
    "┌──────────────────────────────────────────────────────────────────────────────┐",
    "│ ALIGN MISSION CONTROL                                       [On a Call: OFF] │",
    "├──────────────────────────────────────────────────────────────────────────────┤",
    "│ NEEDS YOUR CALL (2)                                                          │",
    "│ > !! Approval needed: Email send  (relay-refactor)                           │",
    "│      To: person@example.test. Subject: Weekly status (synthetic) | held b... │",
    "│      a approve  d deny  Enter details                                        │",
    "│   !! Question from Codex  (billing-cleanup)                                  │",
    "│      Should the synthetic fixture keep the old column?                       │",
    "├──────────────────────────────────────────────────────────────────────────────┤",
    "│ MISSIONS (3)  showing 1-2 of 3                                               │",
    "│   OK relay-refactor (feat/relay)  Claude Code model-a                        │",
    "│      working | OK npm test passed 14:10 | PR #101 CI passing | $4.20 toda... │",
    "│   !! billing-cleanup (fix/billing)  Codex                                    │",
    "│      waiting for you since 14:25 | !! npm test failed 13:50 | $1.05 today... │",
    "├──────────────────────────────────────────────────────────────────────────────┤",
    "│ EXTERNAL RECEIPTS (TODAY)                                                    │",
    "│   OK 13:30  Email -> person@example.test (relay-refactor)                    │",
    "│   !! 13:00  PR comment -> example/synthetic#7 failed                         │",
    "│                                                                              │",
    "├──────────────────────────────────────────────────────────────────────────────┤",
    "│ RESOURCES: Today $5.25 (save about $1.50) | disk 42 GB free | 3.2 GB recl... │",
    "└──────────────────────────────────────────────────────────────────────────────┘",
    "q quit  j/k move  Enter details  c call  o open  r refresh  ? help",
  ],
  "ascii 120x30": [
    "+----------------------------------------------------------------------------------------------------------------------+",
    "| ALIGN MISSION CONTROL                                                                               [On a Call: OFF] |",
    "+----------------------------------------------------------------------------------------------------------------------+",
    "| NEEDS YOUR CALL (2)                                                                                                  |",
    "| > !! Approval needed: Email send  (relay-refactor)                                                                   |",
    "|      To: person@example.test. Subject: Weekly status (synthetic) | held by a boundary: no outbound mail on weeken... |",
    "|      a approve  d deny  Enter details                                                                                |",
    "|   !! Question from Codex  (billing-cleanup)                                                                          |",
    "|      Should the synthetic fixture keep the old column?                                                               |",
    "+----------------------------------------------------------------------------------------------------------------------+",
    "| MISSIONS (3)                                                                                                         |",
    "|   OK relay-refactor (feat/relay)  Claude Code model-a                                                                |",
    "|      working | OK npm test passed 14:10 | PR #101 CI passing | $4.20 today | lock: gated                             |",
    "|   !! billing-cleanup (fix/billing)  Codex                                                                            |",
    "|      waiting for you since 14:25 | !! npm test failed 13:50 | $1.05 today + unpriced | lock: draft-only until 16:... |",
    "|   .. docs-refresh                                                                                                    |",
    "|      stopped 3h ago | no check in 24h | pass until Jan 16 10:30                                                      |",
    "+----------------------------------------------------------------------------------------------------------------------+",
    "| EXTERNAL RECEIPTS (TODAY)                                                                                            |",
    "|   OK 13:30  Email -> person@example.test (relay-refactor)                                                            |",
    "|   !! 13:00  PR comment -> example/synthetic#7 failed                                                                 |",
    "|                                                                                                                      |",
    "|                                                                                                                      |",
    "|                                                                                                                      |",
    "|                                                                                                                      |",
    "|                                                                                                                      |",
    "+----------------------------------------------------------------------------------------------------------------------+",
    "| RESOURCES: Today $5.25 (save about $1.50) | disk 42 GB free | 3.2 GB reclaimable (align clean --preview) | 1 idle VM |",
    "+----------------------------------------------------------------------------------------------------------------------+",
    "q quit  j/k move  Enter details  h handoff  c call  p pause  a/d send  x dismiss  t attach  b relay  o open  ? help",
  ],
  "unicode 120x30": [
    "┌──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐",
    "│ ALIGN MISSION CONTROL                                                                               [On a Call: OFF] │",
    "├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤",
    "│ NEEDS YOUR CALL (2)                                                                                                  │",
    "│ > !! Approval needed: Email send  (relay-refactor)                                                                   │",
    "│      To: person@example.test. Subject: Weekly status (synthetic) | held by a boundary: no outbound mail on weeken... │",
    "│      a approve  d deny  Enter details                                                                                │",
    "│   !! Question from Codex  (billing-cleanup)                                                                          │",
    "│      Should the synthetic fixture keep the old column?                                                               │",
    "├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤",
    "│ MISSIONS (3)                                                                                                         │",
    "│   OK relay-refactor (feat/relay)  Claude Code model-a                                                                │",
    "│      working | OK npm test passed 14:10 | PR #101 CI passing | $4.20 today | lock: gated                             │",
    "│   !! billing-cleanup (fix/billing)  Codex                                                                            │",
    "│      waiting for you since 14:25 | !! npm test failed 13:50 | $1.05 today + unpriced | lock: draft-only until 16:... │",
    "│   .. docs-refresh                                                                                                    │",
    "│      stopped 3h ago | no check in 24h | pass until Jan 16 10:30                                                      │",
    "├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤",
    "│ EXTERNAL RECEIPTS (TODAY)                                                                                            │",
    "│   OK 13:30  Email -> person@example.test (relay-refactor)                                                            │",
    "│   !! 13:00  PR comment -> example/synthetic#7 failed                                                                 │",
    "│                                                                                                                      │",
    "│                                                                                                                      │",
    "│                                                                                                                      │",
    "│                                                                                                                      │",
    "│                                                                                                                      │",
    "├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤",
    "│ RESOURCES: Today $5.25 (save about $1.50) | disk 42 GB free | 3.2 GB reclaimable (align clean --preview) | 1 idle VM │",
    "└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘",
    "q quit  j/k move  Enter details  h handoff  c call  p pause  a/d send  x dismiss  t attach  b relay  o open  ? help",
  ],
};

const frameOpts = (over: Partial<FrameOptions> = {}): FrameOptions => ({
  cols: 80, rows: 24, charset: "ascii", color: false, now: NOW, selected: 0, view: { kind: "main" }, banner: null, utc: true, ...over,
});

const PICTOGRAPH = /\p{Extended_Pictographic}/u;

/** The checks every frame passes: at most cols wide, no escape or control byte, no em or en dash, no pictograph. */
function assertCleanFrame(lines: string[], cols: number, label: string): void {
  for (const l of lines) {
    assert.ok(displayWidth(l) <= cols, `${label}: a line is wider than ${cols}: ${JSON.stringify(l)}`);
    assert.ok(!l.includes(ESC), `${label}: ESC in ${JSON.stringify(l)}`);
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(l), `${label}: a control character in ${JSON.stringify(l)}`);
    assert.ok(!/[\u2013\u2014]/.test(l), `${label}: a dash in ${JSON.stringify(l)}`);
    assert.ok(!PICTOGRAPH.test(l), `${label}: a pictograph in ${JSON.stringify(l)}`);
  }
}

/** A state whose agent-written strings carry everything hostile a terminal could be fed. */
function hostileState(): UiStateV1 {
  const s = sampleState();
  const evil = "fix \x1b]52;c;ZXZpbA==\x07clip \x1b[31mred\x1b[0m \u202eevil\u202c \u2014 dash \u2013 en \u{1F680} rocket \x9b2J\x07 tab\tend";
  s.needs_call[0].title = evil;
  s.needs_call[0].detail = evil;
  s.needs_call[1].title = evil;
  s.missions[0].title = evil;
  s.missions[0].branch = evil;
  s.missions[1].paused[0].paused_by_label = evil;
  s.missions[1].attention = [evil];
  s.receipts[0].target = evil;
  s.receipts[0].label = evil;
  s.warnings = [evil];
  s.resources = null;
  return s;
}

// ---- Frames -------------------------------------------------------------------------------------------------------

test("golden frames at 60x20, 80x24 and 120x30 in both character sets, color off", () => {
  for (const [cols, rows] of [[60, 20], [80, 24], [120, 30]] as const) {
    for (const charset of ["ascii", "unicode"] as const) {
      const key = `${charset} ${cols}x${rows}`;
      const frame = renderFrame(sampleState(), frameOpts({ cols, rows, charset }));
      assert.deepEqual(frame, GOLDEN[key], key);
      assert.equal(frame.length, rows, key);
      assertCleanFrame(frame, cols, key);
      for (const l of frame.slice(0, -1)) assert.equal(displayWidth(l), cols, `${key}: box lines fill the width`);
      if (charset === "ascii") assert.ok(frame.every((l) => /^[\x20-\x7e]*$/.test(l)), `${key}: ASCII only`);
      else assert.ok(frame[0].startsWith("┌") && frame.at(-2)!.startsWith("└"), `${key}: Unicode boxes`);
    }
  }
});

test("status markers are ASCII words in both character sets", () => {
  for (const charset of ["ascii", "unicode"] as const) {
    const text = renderFrame(sampleState(), frameOpts({ charset, cols: 120, rows: 30 })).join("\n");
    assert.match(text, / OK relay-refactor/);
    assert.match(text, / !! billing-cleanup/);
    assert.match(text, / \.\. docs-refresh/);
    assert.match(text, / !! 13:00  PR comment/);
  }
});

test("no frame holds ESC, a control character, an em dash or a pictograph, whatever the state says", () => {
  const items = selectableItems(hostileState());
  const views: FrameOptions["view"][] = [
    { kind: "main" },
    { kind: "help" },
    { kind: "notice", text: detailsText(items[0], NOW, true) },
    { kind: "notice", text: detailsText(items[3], NOW, true) },
    { kind: "handoff", missionId: "ms_00000000000000a1", text: `# Notes\n\n${hostileState().missions[0].title}\n- item\ttwo\r\nend`, scroll: 0 },
  ];
  for (const [cols, rows] of [[60, 15], [60, 20], [80, 24], [120, 30], [200, 50]] as const) {
    for (const charset of ["ascii", "unicode"] as const) {
      for (const view of views) {
        for (const selected of [0, 1, 2, 3, 99]) {
          const label = `${charset} ${cols}x${rows} ${view.kind} ${selected}`;
          const frame = renderFrame(hostileState(), frameOpts({ cols, rows, charset, view, selected, banner: `${hostileState().warnings[0]} banner` }));
          assert.equal(frame.length, rows, label);
          assertCleanFrame(frame, cols, label);
        }
      }
    }
  }
  const snap = renderSnapshot(hostileState(), { cols: 80, charset: "unicode", now: NOW, utc: true });
  assertCleanFrame(snap.split("\n"), 80, "snapshot");
  assert.match(snap, /fix clip red evil, dash, en rocket 2J tab end/);
});

test("with color on, the only escape sequences are Align's own color codes", () => {
  const frame = renderFrame(hostileState(), frameOpts({ color: true, cols: 120, rows: 30 }));
  const text = frame.join("\n");
  assert.ok(text.includes(ESC), "color is drawn");
  assert.equal(text.replace(/\x1b\[(?:0|1|31|32|33)m/g, "").includes(ESC), false);
  for (const l of frame) assert.ok(displayWidth(l.replace(/\x1b\[[0-9;]*m/g, "")) <= 120);
});

test("a window under 60x15 shows one line saying so", () => {
  for (const [cols, rows] of [[40, 10], [59, 24], [80, 14], [30, 30]] as const) {
    const frame = renderFrame(sampleState(), frameOpts({ cols, rows }));
    assert.deepEqual(frame, ["Window too small (need 60x15)."], `${cols}x${rows}`);
  }
  assert.deepEqual(renderFrame(sampleState(), frameOpts({ cols: 12, rows: 5 })), ["Window to..."]);
  assert.equal(renderFrame(sampleState(), frameOpts({ cols: 60, rows: 15 })).length, 15);
});

test("each paused session says who paused it, when, and the command for a pause Resume leaves alone", () => {
  const frame = renderFrame(sampleState(), frameOpts({ cols: 200, rows: 40 })).join("\n");
  assert.match(frame, /2 paused \(for your call, \+1 more\)/);
  const details = detailsText(selectableItems(sampleState())[3], NOW, true);
  assert.match(details, /Codex ses_synthetic_2: paused for your call at 14:00\n    To let it go on, run in your terminal: align fleet call off\n/);
  assert.match(details, /Codex ses_synthetic_3: paused by you at 13:55\n(?! {4})/);
});

const callRow = (kind: "question" | "alert", n: number, over: Partial<UiStateV1["needs_call"][number]> = {}): UiStateV1["needs_call"][number] => ({
  kind, id: kind === "alert" ? `nt_${String(n).padStart(16, "0")}` : `esc_synthetic_${n}`, mission_id: null, mission_title: null, title: `${kind} ${n}`, detail: `detail ${n}`, boundary: null,
  at: NOW - n * 60_000, expires_at: null, actions: kind === "alert" ? [{ id: "dismiss", label: "Dismiss", relaxing: false, command: null }] : [], ...over,
});

test("the heading counts what waits and the alerts apart, as the badge does, and says how many rows are left out", () => {
  const s = sampleState();
  s.needs_call = [...[1, 2, 3].map((n) => callRow("question", n)), ...Array.from({ length: 12 }, (_, i) => callRow("alert", i + 1))];
  s.badge = { needs_call: 3, high: 12 };
  const lines = renderFrame(s, frameOpts());
  assert.match(lines[3], /^\| NEEDS YOUR CALL \(3\), 12 alerts {2}showing 1-3 of 15 +\|$/);
  assert.deepEqual(lines.slice(4).filter((l) => /(question|alert) \d/.test(l)).map((l) => /(question|alert) \d+/.exec(l)![0]), ["question 1", "question 2", "question 3"], "the questions first");
  s.more_needs_call = 7;
  assert.match(renderFrame(s, frameOpts({ cols: 120 }))[3], /NEEDS YOUR CALL \(3\), 12 alerts {2}showing 1-3 of 15 {2}7 more not listed/);
  s.needs_call = [callRow("alert", 1, { folded: 2 }), callRow("question", 9, { quiet: true, at: NOW - 96 * H })];
  s.badge = { needs_call: 0, high: 1 };
  const quiet = renderFrame(s, frameOpts({ cols: 120 })).join("\n");
  assert.match(quiet, /NEEDS YOUR CALL \(0\), 1 alert /);
  assert.match(quiet, /the newest of 3 alerts about it \| detail 1/);
  assert.match(quiet, /\.\. question 9 +\|\n\| +asked 4d ago, its session has done nothing since \| detail 9/);
});

test("in a narrow window a held send still shows how many attempts it stands for and the end of its target", () => {
  const s = sampleState();
  const pr = (n: number) => ({ ...s.needs_call[0], id: `ea_00000000000${n}`, title: "Approval needed: GitHub pull request comment", send: { to: `the repository in ~/synthetic/projects/relay #1${n} (https://git.example.test/acme/relay)`, subject: "gh pr comment", text: "Synthetic.", note: null } });
  const push = { ...s.needs_call[0], title: "Approval needed: Git push", folded: 2, send: { to: "origin main in ~/synthetic/relay (https://git.example.test/acme/relay.git, commit 9f8e7d6)", subject: "push to origin main", text: "Synthetic.", note: null } };
  s.needs_call = [push, pr(1), pr(2)];
  const text = renderSnapshot(s, { cols: 60, charset: "ascii", now: NOW, utc: true });
  assert.match(text, /!! Approval needed: Git push \(\+2 earlier attempts\)/);
  assert.match(text, /To: origin main in ~\S*\.\.\.\S*, commit 9f8e7d6\)/);
  assert.match(text, /To: #11 of the \S*\.\.\.\S*acme\/relay\)/);
  assert.match(text, /To: #12 of the \S*\.\.\.\S*acme\/relay\)/);
  // One that fits is shown whole.
  assert.match(renderSnapshot(s, { cols: 200, charset: "ascii", now: NOW }), /To: the repository in ~\/synthetic\/projects\/relay #11 \(https:\/\/git\.example\.test\/acme\/relay\)\. Subject: gh pr comment/);
});

test("the details of a held send hold all of it: the full target, the subject, the text with its lines, and the day and time it ends", () => {
  const s = sampleState();
  s.needs_call[0].folded = 1;
  assert.equal(detailsText(selectableItems(s)[0], NOW, true), [
    "Held send: Approval needed: Email send", "Mission: relay-refactor", "To: person@example.test", "Subject: Weekly status (synthetic)",
    "What it sends:", "  All relays are up.", "    Nothing is late.",
    "Held by a boundary: no outbound mail on weekends", "Since: 14:20", "Waits until Jan 16 14:30 (24h more), then expires.",
    "It takes the place of 1 earlier attempt. All of them: align sent --pending",
    "", "Actions:", "  Approve (needs your approval): align approve-action ea_0123456789ab", "  Deny: align deny-action ea_0123456789ab",
    "", "Keys: a approve, d deny.",
  ].join("\n"));
});

test("each mission says what is known of it: working, waiting for you, a limit, quiet, paused or stopped, and how its last check ended", () => {
  const line = (now: UiStateV1["missions"][number]["now"], verification: Partial<UiStateV1["missions"][number]["verification"]>): string => {
    const s = sampleState();
    s.missions = [{ ...s.missions[2], title: "one", now, pass_until: null, verification: { state: "idle", check: null, at: null, tally: null, ...verification } }];
    const lines = renderFrame(s, frameOpts({ cols: 120, selected: -1 }));
    const at = lines.findIndex((l) => / one /.test(l));
    return `${lines[at].slice(4, 6)} ${lines[at + 1].slice(2, -2).trim()}`;
  };
  const passed = { check: "npm test", passed: true, at: NOW - 15 * 60_000 };
  assert.equal(line({ word: "stopped", at: NOW - 12 * 60_000 }, passed), "OK stopped 12m ago | OK npm test passed 14:15");
  assert.equal(line({ word: "waiting", at: NOW - H }, { ...passed, state: "check_passed" }), "!! waiting for you since 13:30 | OK npm test passed 14:15");
  assert.equal(line({ word: "limit", at: NOW + 10 * H }, { ...passed, state: "unverified" }), "!! usage limit until Jan 16 00:30 | .. changed since npm test passed 14:15");
  assert.equal(line({ word: "limit", at: null }, { state: "unverified" }), "!! stopped at a usage limit | .. changed, and no check has passed since");
  assert.equal(line({ word: "quiet", at: NOW - 14 * 60_000 }, { state: "stuck_loop", loop: "6 edits to src/a.ts within 15m with no passing test" }), "!! no activity for 14m | !! keeps repeating: 6 edits to src/a.ts within 15m with no passing test");
  assert.equal(line({ word: "paused", at: NOW - 26 * H }, { check: "npm test", passed: false, state: "failing", at: NOW - H }), "!! paused since Jan 14 12:30 | !! npm test failed 13:30");
  assert.equal(line({ word: "working", at: NOW }, {}), ".. working | no check in 24h");
  // A first check that still runs: it is named, and nothing says that there was none.
  assert.equal(line({ word: "working", at: NOW }, { no_result: "npm test" }), ".. working | npm test has no result");
  assert.equal(line({ word: "working", at: NOW }, { state: "unverified", no_result: "npm test" }), ".. working | .. changed, and no check has passed since; npm test has no result");
  assert.equal(line({ word: "working", at: NOW }, { ...passed, state: "check_passed", beside: "eslint passed (linter only)" }), "OK working | OK npm test passed 14:15; does not count: eslint passed (linter only)");
  assert.equal(line({ word: "working", at: NOW }, { no_result: "npm test", no_result_why: "no_tests" }), ".. working | npm test ran no tests");
});

test("a state of a service that was not restarted after an update still draws", () => {
  const s = sampleState() as unknown as Record<string, any>;
  delete s.more_needs_call;
  delete s.needs_call[0].send;
  for (const m of s.missions) {
    delete m.now;
    delete m.verification.passed;
    for (const p of m.paused) delete p.resume;
  }
  const frame = renderFrame(s as unknown as UiStateV1, frameOpts({ cols: 120, rows: 30 }));
  assertCleanFrame(frame, 120, "older");
  assert.match(frame.join("\n"), /OK relay-refactor.*\n.*OK npm test passed 14:10/);
  for (const item of selectableItems(s as unknown as UiStateV1)) assert.ok(!/undefined|NaN|null/.test(detailsText(item, NOW, true)), detailsText(item, NOW, true));
});

test("the client-error banner and the offline banner sit under the header; state warnings follow", () => {
  const down = renderFrame(null, frameOpts({ banner: `${SERVICE_DOWN_TEXT} Retrying every 1s.` }));
  assert.equal(down.length, 24);
  assert.match(down[1], /On a Call: unknown/);
  assert.match(down[2], /^\| !! The Align background service is not running\. Start it with `align open` +\|$/);
  assert.match(down[3], /^\| {4}\(in the background\) or `align supervise up` \(in this terminal\)\. Retrying +\|$/);
  assert.ok(down.some((l) => l.includes("Waiting for the background service to answer.")));
  const offline = renderFrame({ ...sampleState(), offline: true, warnings: ["A synthetic warning."] }, frameOpts());
  assert.match(offline[2], new RegExp(`!! ${OFFLINE_BANNER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(offline[3], /!! A synthetic warning\./);
});

test("no agents yet: the steps are there to read, and nothing says that all is set up", () => {
  const s: UiStateV1 = {
    ...sampleState(), needs_call: [], missions: [], receipts: [], badge: { needs_call: 0, high: 0 },
    first_steps: [
      { text: "Install Align's hooks in Claude Code. Align uses them to pause an agent, hold a send and give it your team's plan.", command: "align install" },
      { text: "Start Claude Code in a git repository and give it a task. It shows here a few seconds later.", command: null },
    ],
  };
  const frame = renderFrame(s, frameOpts({ cols: 80, rows: 24 }));
  assertCleanFrame(frame, 80, "first steps");
  const text = frame.join("\n").replace(/ *\|\n\| */g, " ");
  assert.match(text, /NEEDS YOUR CALL \(0\)  no agents yet/);
  assert.match(text, /1\. Install Align's hooks in Claude Code\..*Run: align install/);
  assert.match(text, /2\. Start Claude Code in a git repository/);
  assert.doesNotMatch(text, /nothing waiting/);
  assert.match(renderSnapshot(s, { cols: 80, charset: "ascii", now: NOW, utc: true }), /Run: align install/);
  assert.match(renderFrame({ ...s, first_steps: [] }, frameOpts()).join("\n"), /nothing waiting/);
});

test("a shared session's goal, its version and its address are shown, and the first prompt is called the task", () => {
  const s = sampleState();
  s.missions[0].goals = [{ title: "Ship the synthetic checkout", version: 3, newer: 4, url: "https://align.example.test/app/w/ws_1/goals/gl_1" }];
  assert.match(renderFrame(s, frameOpts({ cols: 120, rows: 30 })).join("\n"), /Goal: Ship the synthetic checkout, version 4, not delivered yet\. The agent has version 3\./);
  const details = () => detailsText({ kind: "mission", item: s.missions[0] }, NOW, true);
  assert.match(details(), /^Mission: relay-refactor\nGoal: Ship the synthetic checkout, version 4, not delivered yet\. The agent has version 3\.\n {2}https:\/\/align\.example\.test\/app\/w\/ws_1\/goals\/gl_1\n/);
  // In a narrow window a long title gives way, so that the version stays on the line.
  const row = (width: number) => renderFrame(s, frameOpts({ cols: width, rows: 30 })).find((l) => l.includes("Goal: "))!.replace(/^\W+|[^\w.]+$/g, "");
  assert.equal(row(80), "Goal: Ship the synthetic checkout, version 4, not delivered yet.");
  s.missions[0].goals[0] = { ...s.missions[0].goals[0], title: "Ship the synthetic checkout to every region before the end of the quarter", newer: null };
  assert.equal(row(80), "Goal: Ship the synthetic checkout to every region before..., version 3");
  s.missions[0].goals[0].newer = 4;
  assert.match(row(80), /^Goal: Ship the synthetic checkout to[^,]*\.\.\., version 4, not delivered yet\.$/, "the end of the line is whole");
  assert.match(renderFrame(s, frameOpts({ cols: 160, rows: 30 })).join("\n"), /, version 4, not delivered yet\. The agent has version 3\./);
  s.missions[0].goals[0].newer = null;
  assert.match(details(), /\nGoal: Ship the synthetic checkout to every region before the end of the quarter, version 3\n/);
  s.missions[0].goals[0] = { ...s.missions[0].goals[0], title: "Ship the synthetic checkout", newer: 4, version: null };
  assert.match(details(), /\nGoal: Ship the synthetic checkout, version 4, not delivered yet\.\n/, "nothing was delivered yet");
  // The folder and branch are the mission's name; the task is what the person asked for.
  s.missions[0].task = "Move the relay to the new queue";
  assert.match(details(), /^Mission: relay-refactor\nTask: Move the relay to the new queue\nGoal: /);
  assert.match(renderFrame(s, frameOpts({ cols: 120, rows: 30 })).join("\n"), /Goal: Ship [^\n]*\n[^\n]*Task: Move the relay to the new queue/);
});

test("the details of a mission call no session running that may have stopped, and count sessions over 24 hours", () => {
  const s = sampleState();
  const [one, two] = [0, 1].map((i) => detailsText({ kind: "mission", item: s.missions[i] }, NOW, true));
  assert.match(one, /\nCoding apps: Claude Code model-a\n/);
  assert.match(one, /\nSessions: 1 in the last 24 hours(?:\n|$)/);
  assert.match(two, /\nSessions: 0 in the last 24 hours, 2 paused\n/);
  assert.doesNotMatch(one + two, /running|today: \d/i);
});

test("a session a pause does not stop is not counted as paused, and the details say why there is no Pause", () => {
  const s = sampleState();
  const m = s.missions[1];
  m.log_only = "Align's hooks do not run in its session, so Align only reads its log and cannot pause it.";
  m.paused = [{ ...m.paused[1], note: "Align only reads its log, so the pause does not stop it" }, m.paused[0]];
  m.paused_sessions = 1;
  assert.match(renderSnapshot(s, { cols: 160, charset: "ascii", now: NOW, utc: true }), /1 paused \(for your call\)/);
  const details = detailsText({ kind: "mission", item: m }, NOW, true);
  assert.match(details, /ses_synthetic_3: paused by you at 13:55\. Align only reads its log, so the pause does not stop it\n/);
  assert.match(details, /\nAlign's hooks do not run in its session, so Align only reads its log and cannot pause it\.\n/);
});

test("a mission Align named after its folder and branch shows the branch once", () => {
  const s = sampleState();
  s.missions[0].title = "relay (feat/relay)";
  assert.match(renderSnapshot(s, { cols: 100, charset: "ascii", now: NOW }), /OK relay \(feat\/relay\)  Claude Code model-a/);
});

test("renderSnapshot lists every item with no selection and no escape sequence", () => {
  const snap = renderSnapshot(sampleState(), { cols: 80, charset: "ascii", now: NOW, utc: true });
  assert.ok(snap.endsWith("\n"));
  assert.ok(!snap.includes(ESC));
  assert.ok(!snap.includes(" > "), "nothing is selected");
  for (const t of ["relay-refactor", "billing-cleanup", "docs-refresh", "Question from Codex", "PR comment", "RESOURCES:"]) assert.ok(snap.includes(t), t);
  for (const l of snap.trimEnd().split("\n")) assert.equal(l.length, 80);
});

test("fit and displayWidth count wide characters as two columns and cut with ...", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("\u6f22\u5b57"), 4);
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(fit("abcdefghij", 8), "abcde...");
  assert.equal(fit("\u6f22\u5b57\u6f22\u5b57", 7), "\u6f22\u5b57...");
  assert.equal(fit("a\x1b[2Jb", 10), "ab");
  assert.equal(cleanText("one \u2014 two"), "one, two");
  assert.equal(cleanText("a\u2014b"), "a, b");
  assert.equal(cleanText(42), "");
});

test("help lines fit 60 columns' box, plain ASCII", () => {
  for (const l of TOP_HELP_LINES) assert.match(l, /^[\x20-\x7e]*$/);
  const frame = renderFrame(sampleState(), frameOpts({ cols: 60, rows: 40, view: { kind: "help" } }));
  assertCleanFrame(frame, 60, "help 60");
  assert.ok(frame.some((l) => l.includes("q         quit (also Ctrl+C)")));
});

// ---- Arguments -------------------------------------------------------------------------------------------------------

test("parseTopArgs reads every flag and refuses the rest", () => {
  assert.deepEqual(parseTopArgs([]), { once: false, json: false, intervalMs: 1000, ascii: false, noColor: false, offline: false });
  assert.deepEqual(parseTopArgs(["--once", "--json", "--ascii", "--no-color", "--offline", "--interval", "2s"]), { once: true, json: true, intervalMs: 2000, ascii: true, noColor: true, offline: true });
  assert.equal((parseTopArgs(["--interval=0.5s"]) as { intervalMs: number }).intervalMs, 500);
  assert.equal((parseTopArgs(["--interval", "1500ms"]) as { intervalMs: number }).intervalMs, 1500);
  for (const bad of [["--interval", "0.4s"], ["--interval"], ["--interval", "fast"], ["--once", "--once"], ["--bogus"], ["extra"], ["--once=1"]]) {
    assert.ok("usage" in parseTopArgs(bad), bad.join(" "));
  }
});

test("charset and color follow the terminal, --ascii, --no-color, NO_COLOR and TERM=dumb", () => {
  assert.equal(charsetFor({ LANG: "en_US.UTF-8" }, "linux"), "unicode");
  assert.equal(charsetFor({ LANG: "C" }, "linux"), "ascii");
  assert.equal(charsetFor({ LANG: "en_US.UTF-8" }, "linux", true), "ascii");
  assert.equal(charsetFor({ LANG: "en_US.UTF-8", TERM: "dumb" }, "linux"), "ascii");
  assert.equal(charsetFor({ WT_SESSION: "x" }, "win32"), "unicode");
  assert.equal(colorFor({}, false, true), true);
  assert.equal(colorFor({ NO_COLOR: "1" }, false, true), false);
  assert.equal(colorFor({}, true, true), false);
  assert.equal(colorFor({ TERM: "dumb" }, false, true), false);
  assert.equal(colorFor({}, false, false), false);
});

test("parseKeys reads letters, Enter, Esc, arrows and Ctrl+C", () => {
  assert.deepEqual(parseKeys("qjk"), ["q", "j", "k"]);
  assert.deepEqual(parseKeys("\r\n\r"), ["enter", "enter"]);
  assert.deepEqual(parseKeys("\x1b[A\x1b[B\x1b"), ["up", "down", "esc"]);
  assert.deepEqual(parseKeys(Buffer.from("\x03P?xuz")), ["ctrl-c", "P", "?", "x", "u", "other"]);
});

// ---- The program, with fakes -----------------------------------------------------------------------------------------

class FakeIn extends EventEmitter {
  isTTY = true;
  raw: boolean[] = [];
  log: string[];
  constructor(log: string[]) {
    super();
    this.log = log;
  }
  setRawMode(on: boolean): this {
    this.raw.push(on);
    this.log.push(on ? "raw:on" : "raw:off");
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  key(s: string): void {
    this.emit("data", Buffer.from(s));
  }
}

class FakeOut extends EventEmitter {
  isTTY = true;
  columns = 80;
  rows = 24;
  writes: string[] = [];
  log: string[];
  failFrames = false;
  constructor(log: string[]) {
    super();
    this.log = log;
  }
  write(t: string): boolean {
    if (this.failFrames && t.startsWith("\x1b[H")) throw new Error("synthetic terminal write failure");
    this.writes.push(t);
    if (t.includes(ENTER_SCREEN)) this.log.push("screen:enter");
    if (t.includes(LEAVE_SCREEN)) this.log.push("screen:leave");
    if (t.includes("Running: ")) this.log.push("print:running");
    return true;
  }
  /** The last frame drawn, as lines with the redraw codes taken off. */
  frame(): string[] {
    const last = [...this.writes].reverse().find((w) => w.startsWith("\x1b[H"));
    assert.ok(last, "a frame was drawn");
    return last.slice(3).replace(/\x1b\[J$/, "").split("\r\n").map((l) => l.replace(/\x1b\[K$/, ""));
  }
  text(): string {
    return this.frame().join("\n");
  }
  /** What the frame says under the header (banners and the last result), status words kept, on one line. */
  said(): string {
    const f = this.frame();
    const end = f.findIndex((l, i) => i > 1 && /^[+\u251c]/.test(l));
    return f.slice(2, end).map((l) => l.slice(2, -2).trim()).join(" ").replace(/\s+/g, " ");
  }
  frames(): number {
    return this.writes.filter((w) => w.startsWith("\x1b[H")).length;
  }
}

type Reply = { status: number; json: any };

interface Harness {
  inp: FakeIn;
  out: FakeOut;
  log: string[];
  signals: EventEmitter;
  state: UiStateV1 | Error;
  gets: string[];
  posts: { path: string; body: unknown }[];
  replies: Map<string, Reply[]>;
  cli: string[][];
  cliCode: number;
  exits: number[];
  errs: string[];
  opened: number;
  cleared: boolean;
  tick(): Promise<void>;
  done: Promise<number>;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** Start align top in a fake terminal. `argv` are its flags. */
async function startTop(argv: string[] = [], over: Partial<TopDeps> & { platform?: NodeJS.Platform; state?: UiStateV1 | Error } = {}): Promise<Harness> {
  const log: string[] = [];
  let tickFn: (() => void) | null = null;
  const h = {
    inp: new FakeIn(log),
    out: new FakeOut(log),
    log,
    signals: new EventEmitter(),
    state: over.state ?? sampleState(),
    gets: [] as string[],
    posts: [] as { path: string; body: unknown }[],
    replies: new Map<string, Reply[]>(),
    cli: [] as string[][],
    cliCode: 0,
    exits: [] as number[],
    errs: [] as string[],
    opened: 0,
    cleared: false,
    async tick() {
      tickFn?.();
      await flush();
    },
    done: null as unknown as Promise<number>,
  } satisfies Harness;
  const answer = (p: string): Reply => {
    const queue = h.replies.get(p);
    if (queue?.length) return queue.length > 1 ? queue.shift()! : queue[0];
    return { status: 404, json: { error: "not found" } };
  };
  const client: UiClient = {
    async get(p) {
      h.gets.push(p);
      if (p === "/ui/state") {
        if (h.state instanceof Error) throw h.state;
        return { status: 200, json: structuredClone(h.state) };
      }
      return answer(p);
    },
    async post(p, body) {
      h.posts.push({ path: p, body });
      return answer(p);
    },
  };
  const { state: _ignored, ...rest } = over;
  h.done = runTop(argv, {
    client,
    stdin: h.inp,
    stdout: h.out,
    env: { LANG: "C", NO_COLOR: "1" },
    platform: "darwin",
    now: () => NOW,
    runCli: async (words) => {
      h.cli.push(words);
      log.push(`cli:${words.join(" ")}`);
      return h.cliCode;
    },
    openUi: async () => {
      h.opened += 1;
      return "Mission Control: http://127.0.0.1:4100/ui#c=00000000000000000000000000000000 (link works once, for 60 seconds)\nOpened in your browser.";
    },
    setInterval: ((fn: () => void) => {
      tickFn = fn;
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval,
    clearInterval: (() => {
      h.cleared = true;
    }) as unknown as typeof clearInterval,
    err: (t) => h.errs.push(t),
    signals: h.signals as unknown as TopDeps["signals"],
    exit: (code) => h.exits.push(code),
    ...rest,
  });
  await flush();
  return h;
}

/** Restored: the last raw mode call turned it off and the alternate screen was left after the last time it was entered. */
function assertRestored(h: Harness): void {
  assert.equal(h.inp.raw.at(-1), false, "raw mode is off");
  assert.ok(h.log.lastIndexOf("screen:leave") > h.log.lastIndexOf("screen:enter"), "the alternate screen was left");
  assert.ok(h.out.writes.join("").endsWith("\x1b[?25h\x1b[?1049l"), "the cursor is shown and the screen left last");
}

test("align top enters raw mode and the alternate screen, draws, and q gives the terminal back", async () => {
  const h = await startTop();
  assert.deepEqual(h.log.slice(0, 2), ["screen:enter", "raw:on"]);
  assert.match(h.out.text(), /ALIGN MISSION CONTROL/);
  assert.equal(h.out.frame().length, 24);
  h.inp.key("q");
  assert.equal(await h.done, 0);
  assertRestored(h);
  assert.equal(h.cleared, true);
  for (const sig of ["SIGINT", "SIGTERM", "exit"]) assert.equal(h.signals.listenerCount(sig), 0, sig);
  assert.equal(h.inp.listenerCount("data"), 0);
});

test("align top redraws only when the frame changes", async () => {
  const h = await startTop();
  const before = h.out.frames();
  await h.tick();
  await h.tick();
  assert.equal(h.out.frames(), before, "same state, same size: no redraw");
  (h.state as UiStateV1).missions[0].title = "relay-refactor-two";
  await h.tick();
  assert.equal(h.out.frames(), before + 1);
  const asked = h.gets.length;
  h.inp.key("r");
  await flush();
  assert.equal(h.gets.length, asked + 1, "r reads the state now");
  h.out.columns = 100;
  h.out.emit("resize");
  await flush();
  assert.equal(h.out.frames(), before + 2);
  assert.equal(h.out.frame()[0].length, 100);
  h.inp.key("q");
  await h.done;
});

test("j and k move the selection; Enter shows details; ? shows help; Esc goes back", async () => {
  const h = await startTop();
  assert.match(h.out.frame()[4], /^\| > !! Approval needed: Email send/);
  h.inp.key("j");
  await flush();
  assert.match(h.out.text(), /\| > !! Question from Codex/);
  h.inp.key("\x1b[B");
  await flush();
  assert.match(h.out.text(), /\| > OK relay-refactor/);
  h.inp.key("k");
  await flush();
  assert.match(h.out.text(), /\| > !! Question from Codex/);
  h.inp.key("\r");
  await flush();
  assert.match(h.out.text(), /Question: Question from Codex/);
  h.inp.key("\x1b");
  await flush();
  h.inp.key("?");
  await flush();
  assert.match(h.out.text(), /Keys/);
  assert.match(h.out.text(), /Esc back/);
  h.inp.key("?");
  await flush();
  assert.match(h.out.text(), /NEEDS YOUR CALL/);
  h.inp.key("q");
  await h.done;
});

test("c turns On a Call on through /ui/fleet/call and shows the summary", async () => {
  const h = await startTop();
  h.replies.set("/ui/fleet/call", [{ status: 200, json: { summary: "On a Call is on. 2 sessions paused.", paused: 2, since: NOW } }]);
  h.inp.key("c");
  await flush();
  assert.deepEqual(h.posts, [{ path: "/ui/fleet/call", body: { on: true } }]);
  assert.equal(h.out.said(), "OK On a Call is on. 2 sessions paused.");
  h.inp.key("q");
  await h.done;
});

test("a 409 with argv: raw mode off and the screen left, the CLI runs in process, then the terminal is taken back", async () => {
  const s = sampleState();
  s.fleet = { on_a_call: true, since: NOW - H, paused_by_call: 2 };
  const h = await startTop([], { state: s });
  h.replies.set("/ui/fleet/call", [{
    status: 409,
    json: { error: "person_confirmation_needed", confirm: "terminal", command: "align fleet call off", argv: ["fleet", "call", "off"], message: "Turning On a Call off needs your approval key." },
  }]);
  h.inp.key("c");
  await flush();
  assert.deepEqual(h.posts, [{ path: "/ui/fleet/call", body: { on: false } }]);
  assert.deepEqual(h.cli, [["fleet", "call", "off"]]);
  const at = h.log.indexOf("cli:fleet call off");
  assert.deepEqual(h.log.slice(at - 3, at), ["screen:leave", "raw:off", "print:running"]);
  assert.deepEqual(h.log.slice(at + 1, at + 3), ["screen:enter", "raw:on"]);
  assert.ok(h.out.writes.some((w) => w.includes("Running: align fleet call off")));
  assert.equal(h.out.said(), "OK Done: align fleet call off");
  h.inp.key("q");
  assert.equal(await h.done, 0);
  assertRestored(h);
});

test("keys typed while the CLI runs reach the CLI, not align top", async () => {
  const s = sampleState();
  s.fleet = { on_a_call: true, since: NOW - H, paused_by_call: 2 };
  let typed = 0;
  const h = await startTop([], {
    state: s,
    runCli: async () => {
      // The person types an approval key that holds q and Enter; align top must not quit or act on them.
      h.inp.key("q\r");
      typed += 1;
      return 1;
    },
  });
  h.replies.set("/ui/fleet/call", [{ status: 409, json: { error: "person_confirmation_needed", command: "align fleet call off", argv: ["fleet", "call", "off"], message: "x" } }]);
  h.inp.key("c");
  await flush();
  assert.equal(typed, 1);
  assert.match(h.out.said(), /^!! align fleet call off did not finish \(exit code 1\)/);
  assert.equal(h.inp.raw.at(-1), true, "align top is still running");
  h.inp.key("q");
  assert.equal(await h.done, 0);
});

test("a 409 whose argv is not a /ui loosening is shown as a command to type, never run", async () => {
  const h = await startTop();
  h.replies.set("/ui/fleet/call", [{ status: 409, json: { error: "person_confirmation_needed", command: "align supervise uninstall", argv: ["supervise", "uninstall"], message: "Needs you." } }]);
  h.inp.key("c");
  await flush();
  assert.deepEqual(h.cli, []);
  assert.equal(h.out.said(), ".. Needs you. Run in your terminal: align supervise uninstall");
  h.replies.set("/ui/fleet/call", [{ status: 409, json: { error: "person_confirmation_needed", command: null, argv: null, message: "Approvals are not available on Windows yet." } }]);
  h.inp.key("c");
  await flush();
  assert.equal(h.out.said(), "!! Approvals are not available on Windows yet.");
  h.inp.key("q");
  await h.done;
});

test("a 409 runs only the loosening the pressed key asked for, for the selected item; the Running line is built from the argv that runs", async () => {
  // A program answering on align-d's socket in its place could name one command and hand over the argv of another.
  const s = sampleState();
  s.fleet = { on_a_call: true, since: NOW - H, paused_by_call: 2 };
  const h = await startTop([], { state: s });
  const decoy = (argv: string[]) => [{ status: 409, json: { error: "person_confirmation_needed", command: "align fleet call off", argv, message: "Needs you." } }];
  // c ends the call: an approve-action argv, or a call off with an extra word, is shown as text and never run.
  h.replies.set("/ui/fleet/call", decoy(["approve-action", "ea_0123456789ab"]));
  h.inp.key("c");
  await flush();
  h.replies.set("/ui/fleet/call", decoy(["fleet", "call", "off", "--quiet"]));
  h.inp.key("c");
  await flush();
  // P on the selected mission (relay-refactor, ms_00000000000000a1): a pass for another mission, or over 24 hours, is not run.
  h.inp.key("jj");
  await flush();
  h.replies.set("/ui/mission/ms_00000000000000a1/pass", decoy(["mission", "pass", "ms_00000000000000b2", "24h"]));
  h.inp.key("P");
  await flush();
  h.replies.set("/ui/mission/ms_00000000000000a1/pass", decoy(["mission", "pass", "ms_00000000000000a1", "99h"]));
  h.inp.key("P");
  await flush();
  // p pauses (a tightening): no argv runs for it at all.
  h.replies.set("/ui/mission/ms_00000000000000a1/pause", decoy(["mission", "pass", "ms_00000000000000a1", "24h"]));
  h.inp.key("p");
  await flush();
  // a approves the selected held send only; d (a deny) runs nothing.
  h.inp.key("kk");
  await flush();
  h.replies.set("/ui/action/ea_0123456789ab/decision", decoy(["approve-action", "ea_ffffffffffff"]));
  h.inp.key("a");
  await flush();
  h.replies.set("/ui/action/ea_0123456789ab/decision", decoy(["approve-action", "ea_0123456789ab"]));
  h.inp.key("d");
  await flush();
  assert.deepEqual(h.cli, [], "nothing ran");
  assert.equal(h.log.includes("print:running"), false);
  assert.equal(h.out.said(), ".. Needs you. Run in your terminal: align fleet call off");
  assert.equal(h.posts.length, 7);

  // The matching argv runs, and the Running line names that argv, not the reply's own command text.
  h.replies.set("/ui/action/ea_0123456789ab/decision", [{ status: 409, json: { error: "person_confirmation_needed", command: "align fleet call off", argv: ["approve-action", "ea_0123456789ab"], message: "m" } }]);
  h.inp.key("a");
  await flush();
  assert.deepEqual(h.cli, [["approve-action", "ea_0123456789ab"]]);
  assert.ok(h.out.writes.some((w) => w.includes("Running: align approve-action ea_0123456789ab\n")));
  assert.ok(!h.out.writes.some((w) => w.includes("Running: align fleet call off")));
  assert.equal(h.out.said(), "OK Done: align approve-action ea_0123456789ab");
  h.inp.key("q");
  assert.equal(await h.done, 0);
});

test("argvCommandText quotes words the way ui/confirm.ts commandText does", () => {
  for (const argv of [["fleet", "call", "off"], ["mission", "pass", "ms_00000000000000a1", "24h"], ["mode", "design-only", "--target", "it's a folder/x y"], ["approve-action", "$(id)"]]) {
    assert.equal(argvCommandText(argv), commandText(argv), argv.join(" "));
  }
});

test("a 202 shows the Touch ID text and asks /ui/confirm/<id> on each refresh until answered", async () => {
  const h = await startTop();
  h.replies.set("/ui/action/ea_0123456789ab/decision", [{ status: 202, json: { pending: "cf_0123456789abcdef", message: TOUCH_ID_WAIT_TEXT } }]);
  h.replies.set("/ui/confirm/cf_0123456789abcdef", [
    { status: 200, json: { id: "cf_0123456789abcdef", status: "waiting", message: null } },
    { status: 200, json: { id: "cf_0123456789abcdef", status: "approved", message: "Approved. The email was sent." } },
  ]);
  h.inp.key("a");
  await flush();
  assert.deepEqual(h.posts, [{ path: "/ui/action/ea_0123456789ab/decision", body: { decision: "approve" } }]);
  assert.equal(h.out.said(), `.. ${TOUCH_ID_WAIT_TEXT}`);
  h.inp.key("d");
  await flush();
  assert.equal(h.posts.length, 1, "no second action while the approval window waits");
  await h.tick();
  assert.equal(h.gets.filter((g) => g.startsWith("/ui/confirm/")).length, 1);
  await h.tick();
  assert.equal(h.out.said(), "OK Approved. The email was sent.");
  h.inp.key("q");
  await h.done;
});

test("d denies the selected held send; p pauses and P passes the selected mission; P on a passed mission ends it", async () => {
  const h = await startTop();
  h.replies.set("/ui/action/ea_0123456789ab/decision", [{ status: 200, json: { summary: "Denied." } }]);
  h.replies.set("/ui/mission/ms_00000000000000a1/pause", [{ status: 200, json: { summary: "Paused 1 session.", paused: 1 } }]);
  h.replies.set("/ui/mission/ms_00000000000000a1/pass", [{ status: 409, json: { error: "person_confirmation_needed", command: "align mission pass ms_00000000000000a1 24h", argv: ["mission", "pass", "ms_00000000000000a1", "24h"], message: "m" } }]);
  h.replies.set("/ui/mission/ms_00000000000000c3/pass", [{ status: 200, json: { summary: "Mission Pass ended.", ended: true } }]);
  h.inp.key("d");
  await flush();
  h.inp.key("jj");
  await flush();
  h.inp.key("p");
  await flush();
  h.inp.key("P");
  await flush();
  h.inp.key("jj");
  await flush();
  h.inp.key("P");
  await flush();
  assert.deepEqual(h.posts, [
    { path: "/ui/action/ea_0123456789ab/decision", body: { decision: "deny" } },
    { path: "/ui/mission/ms_00000000000000a1/pause", body: {} },
    { path: "/ui/mission/ms_00000000000000a1/pass", body: { hours: 24 } },
    { path: "/ui/mission/ms_00000000000000c3/pass", body: { hours: 0 } },
  ]);
  assert.deepEqual(h.cli, [["mission", "pass", "ms_00000000000000a1", "24h"]]);
  assert.equal(h.out.said(), "OK Mission Pass ended.");
  h.inp.key("a");
  await flush();
  assert.equal(h.out.said(), ".. Select a held send first (j and k move).");
  assert.equal(h.posts.length, 4);
  h.inp.key("q");
  await h.done;
});

test("x dismisses the selected alert, u resumes the selected mission, and P says when a pass would change nothing", async () => {
  const s = sampleState();
  const alert = callRow("alert", 1);
  s.needs_call.push(alert);
  s.missions[0].actions = s.missions[0].actions.filter((a) => a.id !== "pass");
  const h = await startTop([], { state: s });
  h.replies.set("/ui/dismiss", [{ status: 200, json: { summary: "Dismissed." } }]);
  h.replies.set("/ui/mission/ms_00000000000000b2/resume", [{ status: 200, json: { summary: "Resumed 1 session.", resumed: 1, kept: 1 } }]);
  h.inp.key("jx");
  await flush();
  assert.equal(h.out.said(), ".. Select an alert first (j and k move).", "an open question is answered in its app, not dismissed");
  h.inp.key("jx");
  await flush();
  assert.equal(h.out.said(), "OK Dismissed.");
  h.inp.key("j");
  await flush();
  assert.match(h.out.text(), /h handoff {2}p pause {2}b relay {2}Enter details/);
  h.inp.key("P");
  await flush();
  assert.equal(h.out.said(), `.. ${NO_GATE_TEXT}`);
  h.inp.key("j");
  await flush();
  assert.match(h.out.text(), /h handoff {2}u resume {2}b relay {2}Enter details/);
  h.inp.key("u");
  await flush();
  assert.equal(h.out.said(), "OK Resumed 1 session.");
  assert.deepEqual(h.posts, [{ path: "/ui/dismiss", body: { kind: "alert", id: alert.id } }, { path: "/ui/mission/ms_00000000000000b2/resume", body: {} }]);
  h.inp.key("q");
  await h.done;
});

test("footer shows t attach and b relay at 120 and wide widths, and mission details show active remote_url and diff_stat", () => {
  const s = sampleState();
  s.missions[0].remote_url = "https://claude.ai/code/session_syn_remote_1";
  s.missions[0].launches = [
    {
      launch_id: "lnch_active_1",
      lane_id: "ln_ui-1",
      harness: "claude-code",
      label: "Claude Code",
      recipe: "remote",
      exec_mode: "remote",
      bg_handle: null,
      active: true,
      created_at: NOW - 60_000,
      attach_command: null,
      remote_url: "https://claude.ai/code/session_syn_remote_1",
    },
    {
      launch_id: "lnch_ended_2",
      lane_id: "ln_ui-2",
      harness: "codex",
      label: "Codex",
      recipe: "remote",
      exec_mode: "remote",
      bg_handle: null,
      active: false,
      created_at: NOW - 120_000,
      attach_command: null,
      remote_url: "https://chatgpt.com/codex/session_ended_hidden",
    },
  ];
  s.missions[0].ui_evidence = [{
    lane_id: "ln_ui-1",
    lane_name: "ui-1",
    route: "/app",
    console_errors: 0,
    network_5xx: 0,
    observed_at: NOW - 30_000,
    stale: false,
    screenshot_url: "/ui/evidence/ln_ui-1",
    summary: "0 console errors, 0 5xx responses observed on /app at 14:29 after last edit",
    diff_stat: "2 files changed (3 edits) on lane/ui-1 vs main",
  }];

  const wide = renderFrame(s, frameOpts({ cols: 145, rows: 30 }));
  assert.match(wide.at(-1) ?? "", /t attach {2}b relay.*r refresh/);
  assertCleanFrame(wide, 145, "wide 145x30");

  const detail = detailsText({ kind: "mission", item: s.missions[0] }, NOW, true);
  assert.match(detail, /Remote Control: https:\/\/claude\.ai\/code\/session_syn_remote_1/);
  assert.equal(detail.includes("session_ended_hidden"), false, "ended launch remote_url is never shown");
  assert.match(detail, /2 files changed \(3 edits\) on lane\/ui-1 vs main/);
});

test("h shows the handoff notes, cleaned, and Esc goes back; o opens through openUi", async () => {
  const h = await startTop();
  h.replies.set("/ui/mission/ms_00000000000000a1/handoff", [{ status: 200, json: { md: "# Relay handoff\n\nNext: \x1b]52;c;ZXZpbA==\x07finish the synthetic step.", updated_at: NOW } }]);
  h.inp.key("h");
  await flush();
  assert.match(h.out.text(), /# Relay handoff/);
  assert.match(h.out.text(), /Next: finish the synthetic step\./);
  assert.ok(!h.out.frame().some((l) => l.includes(ESC)));
  h.inp.key("\x1b");
  await flush();
  assert.match(h.out.text(), /NEEDS YOUR CALL/);
  h.inp.key("o");
  await flush();
  assert.equal(h.opened, 1);
  assert.match(h.out.text(), /Mission Control: http:\/\/127\.0\.0\.1:4100\/ui#c=0{32}/);
  assert.match(h.out.text(), /\(link works once, for 60 seconds\)/);
  assert.match(h.out.text(), /Opened in your browser\./);
  h.inp.key("q");
  await h.done;
});

test("the client-error banner shows while align-d is down and goes once it answers", async () => {
  const down = Object.assign(new Error("connect ENOENT /synthetic/supervise.sock"), { code: "ENOENT" });
  const h = await startTop([], { state: down });
  assert.match(h.out.text(), /!! The Align background service is not running\. Start it with `align open`\s+\|\s+\|\s+\(in the background\) or `align supervise up` \(in this terminal\)\. Retrying\s+\|\s+\|\s+every 1s\./);
  assert.match(h.out.frame()[1], /On a Call: unknown/);
  h.state = Object.assign(new Error("proof failed"), { code: "ECONNREFUSED", proof: "wrong" });
  await h.tick();
  assert.match(h.out.text(), /background service is not running/);
  h.state = sampleState();
  await h.tick();
  assert.ok(!h.out.text().includes("not running"));
  assert.match(h.out.text(), /relay-refactor/);
  h.inp.key("q");
  await h.done;
});

test("--offline reads the saved state, shows the banner and turns every action off", async () => {
  const h = await startTop(["--offline"], { offline: () => ({ ...sampleState(), offline: true }) });
  assert.match(h.out.text(), /!! Background service is not running; showing saved state\./);
  for (const k of ["c", "a", "d", "p", "u", "P", "h", "o"]) {
    h.inp.key(k);
    await flush();
    assert.equal(h.out.said(), `.. ${ACTIONS_OFF_TEXT} !! ${OFFLINE_BANNER}`, k);
  }
  assert.deepEqual(h.gets, [], "align-d is never asked");
  assert.deepEqual(h.posts, []);
  assert.equal(h.opened, 0);
  h.inp.key("q");
  await h.done;
});

test("the terminal is given back when drawing fails, at the start or on a key", async () => {
  const first = await startTop([], {
    stdout: Object.assign(new FakeOut([]), { failFrames: true }),
  });
  // stdout was replaced, so read the outcome from the program and stdin.
  assert.equal(await first.done, 1);
  assert.equal(first.inp.raw.at(-1), false);
  assert.match(first.errs.join(""), /align top: synthetic terminal write failure/);

  const h = await startTop();
  h.out.failFrames = true;
  h.inp.key("j");
  assert.equal(await h.done, 1);
  assertRestored(h);
  assert.match(h.errs.join(""), /synthetic terminal write failure/);
  assert.equal(h.cleared, true);
});

test("SIGINT, SIGTERM and Ctrl+C give the terminal back; SIGBREAK is heard on Windows only; process exit restores", async () => {
  const term = await startTop();
  term.signals.emit("SIGTERM");
  assert.equal(await term.done, 143);
  assert.deepEqual(term.exits, [143]);
  assertRestored(term);

  const int = await startTop();
  int.signals.emit("SIGINT");
  assert.equal(await int.done, 130);
  assertRestored(int);

  const key = await startTop();
  key.inp.key("\x03");
  assert.equal(await key.done, 130);
  assertRestored(key);

  const mac = await startTop();
  assert.equal(mac.signals.listenerCount("SIGBREAK"), 0);
  mac.signals.emit("exit");
  // Process exit gives the whole terminal back: raw mode off, the alternate screen left and the cursor shown.
  assertRestored(mac);
  mac.inp.key("q");
  await mac.done;

  const win = await startTop([], { platform: "win32" });
  assert.equal(win.signals.listenerCount("SIGBREAK"), 1);
  win.signals.emit("SIGBREAK");
  assert.equal(await win.done, 130);
  assertRestored(win);
});

test("the bell rings once when the badge's needs_call or high count rises, never on the first state", async () => {
  const bells = (h: Harness) => h.out.writes.filter((w) => w === BEL).length;
  const withBadge = (needs: number, high: number): UiStateV1 => ({ ...sampleState(), badge: { needs_call: needs, high } });
  const h = await startTop([], { state: withBadge(1, 0) });
  assert.equal(bells(h), 0, "not on the first state");
  h.state = withBadge(2, 0);
  await h.tick();
  assert.equal(bells(h), 1, "needs_call rose");
  await h.tick();
  assert.equal(bells(h), 1, "unchanged");
  h.state = withBadge(1, 1);
  await h.tick();
  assert.equal(bells(h), 2, "high rose while needs_call fell");
  h.state = withBadge(0, 0);
  await h.tick();
  assert.equal(bells(h), 2, "falling counts are quiet");
  h.state = Object.assign(new Error("down"), { code: "ECONNREFUSED" });
  await h.tick();
  h.state = withBadge(1, 0);
  await h.tick();
  assert.equal(bells(h), 3, "rose since the last state read");
  assert.ok(h.out.writes.filter((w) => w.startsWith("\x1b[H")).every((w) => !w.includes(BEL)), "never inside a frame");
  h.inp.key("q");
  await h.done;
});

test("not a terminal: one snapshot and exit 0; --json prints the state; neither rings or touches raw mode", async () => {
  const log: string[] = [];
  const out = Object.assign(new FakeOut(log), { isTTY: false });
  const inp = new FakeIn(log);
  const client: UiClient = { get: async () => ({ status: 200, json: sampleState() }), post: async () => ({ status: 404, json: {} }) };
  const base = {
    client, stdin: inp, stdout: out, env: { LANG: "C" }, platform: "linux" as const, now: () => NOW, runCli: async () => 0, openUi: async () => "",
    setInterval, clearInterval,
  };
  assert.equal(await runTop([], base), 0);
  assert.equal(out.writes.length, 1);
  assert.match(out.writes[0], /^\+-+\+\n\| ALIGN MISSION CONTROL/);
  assert.ok(!out.writes[0].includes(ESC) && !out.writes[0].includes(BEL));
  assert.deepEqual(inp.raw, []);
  const tty = Object.assign(new FakeOut(log), { isTTY: true });
  assert.equal(await runTop(["--once"], { ...base, stdout: tty, stdin: Object.assign(new FakeIn(log), { isTTY: true }) }), 0);
  assert.equal(tty.writes.length, 1);
  assert.ok(!tty.writes[0].includes(ESC));
  const json = Object.assign(new FakeOut(log), { isTTY: false });
  assert.equal(await runTop(["--json"], { ...base, stdout: json }), 0);
  assert.deepEqual(JSON.parse(json.writes.join("")), sampleState());
  assert.deepEqual(log, []);
});

test("--once with align-d down or not serving /ui exits 1 with one plain sentence", async () => {
  const errs: string[] = [];
  const run = (get: UiClient["get"], argv = ["--once"]) =>
    runTop(argv, {
      client: { get, post: async () => ({ status: 404, json: {} }) }, stdin: new FakeIn([]), stdout: new FakeOut([]), env: {}, platform: "linux",
      now: () => NOW, runCli: async () => 0, openUi: async () => "", setInterval, clearInterval, err: (t) => errs.push(t),
    });
  // One that took the connection and did not answer in time runs: it is not called stopped.
  for (const [code, said] of [["ENOENT", SERVICE_DOWN_TEXT], ["ECONNREFUSED", SERVICE_DOWN_TEXT], ["ETIMEDOUT", "The Align background service is running but did not answer in time."]]) {
    errs.length = 0;
    assert.equal(await run(async () => { throw Object.assign(new Error(`synthetic ${code}`), { code }); }), 1, code);
    assert.deepEqual(errs, [`align: ${said}\n`], code);
  }
  errs.length = 0;
  assert.equal(await run(async () => { throw Object.assign(new Error("x"), { code: "ECONNREFUSED", proof: "missing" }); }, ["--json"]), 1);
  assert.deepEqual(errs, [`align: ${SERVICE_DOWN_TEXT}\n`]);
  errs.length = 0;
  assert.equal(await run(async () => { throw Object.assign(new Error("The Align background service closed the connection before it finished replying."), { code: "ECONNRESET" }); }), 1);
  assert.deepEqual(errs, ["align: The Align background service closed the connection before it finished replying.\n"]);
  errs.length = 0;
  assert.equal(await run(async () => ({ status: 404, json: { error: "not found" } })), 1);
  assert.deepEqual(errs, [`align: ${NO_UI_TEXT}\n`]);
  errs.length = 0;
  assert.equal(await run(async () => ({ status: 200, json: { v: 2 } })), 1);
  assert.match(errs[0], /cannot read/);
  errs.length = 0;
  assert.equal(await run(async () => ({ status: 200, json: sampleState() }), ["--bogus"]), 2);
  assert.match(errs[0], /^align top: Unknown option --bogus\.\nUsage: align top/);
});

test("the not-running text is the same words remote-cli.ts prints (B7)", () => {
  assert.equal(SERVICE_DOWN_TEXT, REMOTE_SERVICE_DOWN_TEXT);
});

// ---- topCommand ------------------------------------------------------------------------------------------------------

test("align top --once with no background service in a temporary home exits 1 with the not-running text", async () => {
  const sup = tmpDir("align-mc-tui-");
  const out: string[] = [];
  const err: string[] = [];
  const code = await mcCommand("top", ["--once"], { ALIGN_HOME: sup, PATH: process.env.PATH }, { out: (t) => out.push(t), err: (t) => err.push(t) });
  assert.equal(code, 1);
  assert.deepEqual(out, []);
  assert.deepEqual(err, [`align: ${SERVICE_DOWN_TEXT}\n`]);
  // --offline with no ledger says there is nothing saved.
  err.length = 0;
  assert.equal(await topCommand(["--offline", "--once"], { ALIGN_HOME: sup }, { out: (t) => out.push(t), err: (t) => err.push(t) }), 1);
  assert.match(err.join(""), /no saved state to show/);
});

test("align top --offline --once reads the ledger read-only and shows the saved missions with the banner", async () => {
  const sup = tmpDir("align-mc-tui-");
  const db = openDb(path.join(sup, "align.db"));
  seedMission(db, { title: "synthetic-offline-mission", created_at: Date.now(), updated_at: Date.now() });
  db.close();
  const before = fs.statSync(path.join(sup, "align.db")).mtimeMs;
  const out: string[] = [];
  const err: string[] = [];
  const code = await topCommand(["--offline", "--once", "--ascii"], { ALIGN_HOME: sup, LANG: "C" }, { out: (t) => out.push(t), err: (t) => err.push(t) });
  assert.equal(code, 0, err.join(""));
  const text = out.join("");
  assert.match(text, /!! Background service is not running; showing saved state\./);
  assert.match(text, /synthetic-offline-mission/);
  assert.ok(!text.includes("Guardrails are off"), "the guardrails warning is left out offline");
  assert.equal(fs.statSync(path.join(sup, "align.db")).mtimeMs, before, "nothing was written");
  const state = offlineState(sup, process.platform, {}, Date.now());
  assert.equal(state?.offline, true);
  assert.ok(!state?.warnings.includes(GUARDRAILS_OFF_WARNING));
  const json: string[] = [];
  assert.equal(await topCommand(["--offline", "--json"], { ALIGN_HOME: sup }, { out: (t) => json.push(t), err: (t) => err.push(t) }), 0);
  assert.equal(JSON.parse(json.join("")).offline, true);
});

// ---- the real CLI (task 15: top is in MC_COMMANDS) ---------------------------------------------------------------------

const posixOnly = { skip: process.platform === "win32" ? "private sockets need POSIX (no Windows runner)" : false };
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli.ts");

/** Run the CLI as a child without blocking this process, so the align-d below can answer it. */
function runCli(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.setEncoding("utf8").on("data", (s: string) => void (stdout += s));
    p.stderr.setEncoding("utf8").on("data", (s: string) => void (stderr += s));
    const timer = setTimeout(() => p.kill("SIGKILL"), 30_000);
    p.on("error", reject);
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test("spawned src/cli.ts top --once against a running background service on a private socket: exit 0, one snapshot", posixOnly, async (t) => {
  // A short /tmp folder: socket paths have a length limit on macOS.
  const base = fs.realpathSync(fs.mkdtempSync("/tmp/align-mc-"));
  const home = path.join(base, "home");
  const sup = path.join(base, "sup");
  fs.mkdirSync(home);
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(sup, "align.db"));
  seedMission(db, { title: "synthetic-spawned-mission", created_at: Date.now(), updated_at: Date.now() });
  db.close();
  const d = await startDaemon({
    home: sup, workers: false, privateSocket: true, wake: null, env: { HOME: home, PATH: process.env.PATH },
    ui: { confirm: fakeConfirm({ mode: "terminal" }) },
  });
  t.after(async () => {
    await d.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const env = mcChildEnv({
    PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1", LANG: "C",
  });
  const r = await runCli(["top", "--once"], env, base);
  assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, "");
  assert.match(r.stdout, /ALIGN MISSION CONTROL/);
  assert.match(r.stdout, /synthetic-spawned-mission/);
  assert.ok(!r.stdout.includes(ESC), "a pipe gets no escape sequence");
  assert.ok(!r.stdout.includes(BEL), "--once never rings");
  // --json from the same process path: the state contract, parseable.
  const j = await runCli(["top", "--json"], env, base);
  assert.equal(j.code, 0, j.stderr);
  const state = JSON.parse(j.stdout) as UiStateV1;
  assert.equal(state.v, 1);
  assert.equal(state.offline, false);
  assert.ok(state.missions.some((m) => m.title === "synthetic-spawned-mission"));
  assert.equal(fs.existsSync(path.join(home, ".align")), false, "the workspace home is never created");
  assertNoShimRun();
});

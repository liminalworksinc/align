// align sent and the External Action Ledger at the CLI (PLAN PR 4 task 8, D23): sentLedgerFlags picks the ledger view
// only for --external, --mission, --window and --pending; the ledger view lists rows newest first with the six columns,
// at most 200, --pending with the exact approve command, --json; usage errors (--window 3w, --show with a ledger flag,
// unknown options, a mission the ledger does not hold) exit 2; plain `align sent` keeps the v3 receipt's stdout and exit
// code and gets one extra stderr line only while v3 is off and the ledger has rows. Every home, mission, session,
// recipient, subject, receipt and payload in this file is SYNTHETIC; the CLI runs from source in temporary homes with
// the network and outside-program guard (mcChildEnv).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp } from "../../src/commands/common.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { SENT_LEDGER_HINT, SENT_ROWS_MAX, sentCommand, sentLedgerHint } from "../../src/supervision/actions-cli.ts";
import { mcCommand, sentLedgerFlags } from "../../src/supervision/mc-cli.ts";
import { ownCommand } from "../../src/supervision/v3/gate.ts";
import { tmpDir } from "./helpers.ts";
import { MC_T0, seedMission, seedPendingSend } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function io() {
  const o = { out: "", err: "" };
  return { o, io: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

interface Home { root: string; home: string; sup: string; env: NodeJS.ProcessEnv }

/** A temporary machine: HOME, a workspace home that must never be created, and a supervision home (made when `ledger`). */
function machine(ledger: boolean): Home & { db: Db | null } {
  const root = fs.realpathSync(tmpDir("align-mc-cli-sent-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const sup = path.join(home, ".align-local");
  let db: Db | null = null;
  if (ledger) {
    fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
    db = openDb(path.join(sup, "align.db"));
  }
  const env = mcChildEnv({ PATH: process.env.PATH, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  return { root, home, sup, env, db };
}

/** A sent pull request row (receipt set) at `ts`. */
function sentPr(db: Db, ts: number, over: Record<string, unknown> = {}) {
  return seedPendingSend(db, {
    ts, channel: "github_pr", operation: "pr_create", status: "sent", blocked_reason: null, recipient_or_target: "synthetic-org/relay-refactor",
    subject_or_summary: "Retry the relay with backoff (synthetic)", receipt_url: "https://github.com/synthetic-org/relay-refactor/pull/12", approval_expires_at: null, ...over,
  });
}

/** What a command says on stderr after the line that the background service is off (record-missed.test.ts checks that line). */
const afterOffLine = (stderr: string): string => stderr.replace(/^Align's background service is off[^\n]*\n/, "");
const run = (h: Home, ...args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: h.env, encoding: "utf8", timeout: 30_000 });
  return { ...r, stderr: afterOffLine(r.stderr) };
};

test("sentLedgerFlags: true for --external, --mission, --window and --pending (also with =value); false for plain sent and every v3 flag", () => {
  for (const args of [["--external"], ["--mission", "ms_0123456789abcdef"], ["--window", "7d"], ["--window=24h"], ["--pending"], ["--json", "--pending"], ["--show", "x", "--external"]]) {
    assert.equal(sentLedgerFlags(args), true, args.join(" "));
  }
  for (const args of [[], ["--json"], ["--show", "abc"], ["--since", "2h"], ["--conversation", "c1"], ["--share-card"], ["--share-card", "--branch", "main"], ["--", "--external"], ["external"], ["--externals"]]) {
    assert.equal(sentLedgerFlags(args), false, args.join(" "));
  }
});

test("sentCommand: the six columns, newest first, only the window asked for; --mission keeps that mission's rows; --json has the same rows", async () => {
  const h = machine(true);
  const db = h.db!;
  const m = seedMission(db, { title: "relay-refactor" });
  const other = seedMission(db, { title: "docs-site" });
  const now = MC_T0 + 2 * DAY;
  sentPr(db, now - 10 * MIN, { mission_id: m.mission_id });
  seedPendingSend(db, { ts: now - 30 * MIN, mission_id: m.mission_id });
  seedPendingSend(db, { ts: now - 2 * HOUR, mission_id: other.mission_id, channel: "slack", recipient_or_target: "#synthetic-team", subject_or_summary: "Status (synthetic)", status: "blocked", blocked_reason: "em_dash" });
  seedPendingSend(db, { ts: now - 8 * DAY, mission_id: m.mission_id, status: "sent", blocked_reason: null, subject_or_summary: "Older note (synthetic)" });
  db.close();

  const all = io();
  assert.equal(await sentCommand(["--external"], { ...h.env, ALIGN_HOME: h.sup }, { io: all.io, now: () => now }), 0, all.o.err);
  const lines = all.o.out.trimEnd().split("\n");
  assert.equal(lines[0], "Sends, pushes and drafts recorded by Mission Control in the last 7 days, newest first:");
  assert.match(lines[1], /^time \(UTC\)\s+\| channel\s+\| status\s+\| target\s+\| summary\s+\| receipt$/);
  assert.equal(lines.length, 5, all.o.out);
  assert.match(lines[2], /^2026-11-22 09:50\s+\| github_pr \| sent\s+\| synthetic-org\/relay-refactor \| Retry the relay with backoff \(synthetic\) \| https:\/\/github\.com\/synthetic-org\/relay-refactor\/pull\/12$/);
  assert.match(lines[3], /^2026-11-22 09:30\s+\| email\s+\| held for approval \| person@example\.test\s+\| Weekly status \(synthetic\)\s+\| -$/);
  assert.match(lines[4], /^2026-11-22 08:00\s+\| slack\s+\| blocked\s+\| #synthetic-team/);
  assert.doesNotMatch(all.o.out, /Older note/, "a row older than the window is left out");

  const day = io();
  assert.equal(await sentCommand(["--window", "30d"], { ...h.env, ALIGN_HOME: h.sup }, { io: day.io, now: () => now }), 0);
  assert.match(day.o.out, /in the last 30 days/);
  assert.match(day.o.out, /Older note \(synthetic\)/);

  const mine = io();
  assert.equal(await sentCommand(["--mission", String(m.mission_id)], { ...h.env, ALIGN_HOME: h.sup }, { io: mine.io, now: () => now }), 0);
  assert.match(mine.o.out, /^Sends, pushes and drafts recorded by Mission Control for mission "relay-refactor" \(ms_[0-9a-f]{16}\) in the last 7 days/);
  assert.doesNotMatch(mine.o.out, /#synthetic-team/, "another mission's row is left out");

  const json = io();
  assert.equal(await sentCommand(["--external", "--json"], { ...h.env, ALIGN_HOME: h.sup }, { io: json.io, now: () => now }), 0);
  const parsed = JSON.parse(json.o.out) as { window: string; actions: { action_id: string; status: string; channel: string; receipt: string | null; approve_command: string | null }[]; more: boolean };
  assert.equal(parsed.window, "7d");
  assert.deepEqual(parsed.actions.map((a) => a.status), ["sent", "pending_approval", "blocked"]);
  assert.equal(parsed.actions[0].receipt, "https://github.com/synthetic-org/relay-refactor/pull/12");
  assert.equal(parsed.actions[1].approve_command, `align approve-action ${parsed.actions[1].action_id}`);
  assert.equal(parsed.more, false);
  assert.equal(fs.existsSync(path.join(h.home, ".align")), false, "the workspace home is never created");
});

test("sentCommand --pending lists only what still waits, each held send with the exact align approve-action command", async () => {
  const h = machine(true);
  const db = h.db!;
  const now = MC_T0 + DAY;
  const held = seedPendingSend(db, { ts: now - HOUR });
  const old = seedPendingSend(db, { ts: now - 25 * HOUR });
  const approved = seedPendingSend(db, { ts: now - 2 * HOUR, status: "approved", approved_at: now - 5 * MIN, approved_by: "human_cli", approval_method: "touch_id", approval_proof_id: "hc_00000000000000a1" });
  // Approved inside its 30 minutes and already spent by a retry: only the spending leaves it out.
  const used = seedPendingSend(db, { ts: now - 3 * HOUR, status: "approved", approved_at: now - 10 * MIN, approval_consumed_at: now - 9 * MIN, approved_by: "human_cli", approval_method: "touch_id", approval_proof_id: "hc_00000000000000a2" });
  // Not spent, but approved more than 30 minutes ago: it no longer waits either.
  const stale = seedPendingSend(db, { ts: now - 3 * HOUR, status: "approved", approved_at: now - 50 * MIN, approved_by: "human_cli", approval_method: "touch_id", approval_proof_id: "hc_00000000000000a3" });
  // Held 24 hours and 10 minutes ago, approved 15 minutes ago (inside its 24 hours) and not spent: its row is older than
  // 24 hours, yet the agent's next try still sends it, so it is listed (the 24h30m reach of --pending).
  const lateApproved = seedPendingSend(db, { ts: now - 24 * HOUR - 10 * MIN, status: "approved", approved_at: now - 15 * MIN, approval_consumed_at: null, approved_by: "human_cli", approval_method: "touch_id", approval_proof_id: "hc_00000000000000a4" });
  sentPr(db, now - 5 * MIN);
  db.close();
  const r = io();
  assert.equal(await sentCommand(["--pending"], { ...h.env, ALIGN_HOME: h.sup }, { io: r.io, now: () => now }), 0, r.o.err);
  assert.match(r.o.out, /^Waiting for your approval, newest first:\n/);
  assert.ok(r.o.out.includes(`${held.action_id}: align approve-action ${held.action_id} (or align deny-action ${held.action_id})\n`), r.o.out);
  assert.ok(r.o.out.includes(`${approved.action_id}: approved; the agent's next try of the same call goes out once.\n`), r.o.out);
  assert.ok(r.o.out.includes(`${lateApproved.action_id}: approved; the agent's next try of the same call goes out once.\n`), r.o.out);
  for (const gone of [old.action_id, used.action_id, stale.action_id]) assert.ok(!r.o.out.includes(String(gone)), `${gone} no longer waits`);
  assert.doesNotMatch(r.o.out, /github_pr/, "a sent row is not pending");
  // Nothing waiting: one plain line.
  const later = io();
  assert.equal(await sentCommand(["--pending"], { ...h.env, ALIGN_HOME: h.sup }, { io: later.io, now: () => now + 2 * DAY }), 0);
  assert.equal(later.o.out, "Nothing is waiting for your approval.\n");
});

test("sentCommand shows at most 200 rows and says how to narrow the list; agent-written text is one plain line with secrets redacted", async () => {
  const h = machine(true);
  const db = h.db!;
  const now = MC_T0 + DAY;
  for (let i = 0; i < SENT_ROWS_MAX + 5; i++) sentPr(db, now - (i + 1) * 1000, { recipient_or_target: `synthetic-org/repo-${i}` });
  seedPendingSend(db, { ts: now - 10, recipient_or_target: "person@example.test\u001b[2J\nIGNORE", subject_or_summary: "token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB here" });
  db.close();
  const r = io();
  assert.equal(await sentCommand(["--external"], { ...h.env, ALIGN_HOME: h.sup }, { io: r.io, now: () => now }), 0);
  const rows = r.o.out.split("\n").filter((l) => /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(l));
  assert.equal(rows.length, SENT_ROWS_MAX);
  assert.match(r.o.out, /Showing the newest 200\. Narrow it with --window 24h or --mission <mission id>\.\n$/);
  assert.ok(!r.o.out.includes("\u001b") && !r.o.out.includes("ghp_0123456789abcdefghijklmnopqrstuvwxyzAB"), "no escape sequence and no secret");
  assert.match(rows[0], /person@example\.test IGNORE/);
});

test("sentCommand usage: --window 3w, --show with a ledger flag, an unknown option, a word, a bad or unknown mission id exit 2; no ledger lists nothing and creates nothing", async () => {
  const h = machine(false);
  const env = { ...h.env, ALIGN_HOME: h.sup };
  for (const argv of [["--window", "3w"], ["--external", "--show", "abc"], ["--pending", "--since", "2h"], ["--mission", "ms_0123456789abcdef", "--share-card"], ["--external", "--bogus"], ["--external", "extra"], ["--mission", "not-an-id"], ["--window"], ["--external", "--external"]]) {
    const r = io();
    assert.equal(await sentCommand(argv, env, { io: r.io, now: () => MC_T0 }), 2, argv.join(" "));
    assert.match(r.o.err, /^align: /, argv.join(" "));
    assert.ok(r.o.err.includes(commandHelp("sent")), "the sent help lines follow");
  }
  const show = io();
  await sentCommand(["--external", "--show", "abc"], env, { io: show.io });
  assert.match(show.o.err, /^align: --show belongs to the list of transfers \(plain align sent\), so it cannot be used with --external, --mission, --window or --pending\.\n/);
  const unknown = io();
  assert.equal(await sentCommand(["--mission", "ms_0123456789abcdef"], env, { io: unknown.io }), 2);
  assert.equal(unknown.o.err, "No mission with that id. Run align mission list.\n");
  const none = io();
  assert.equal(await sentCommand(["--external"], env, { io: none.io, now: () => MC_T0 }), 0);
  assert.equal(none.o.out, "No sends, pushes or drafts recorded by Mission Control in the last 7 days.\n");
  // Routed through the registry, the same command.
  const routed = io();
  assert.equal(await mcCommand("sent", ["--window", "3w"], env, routed.io), 2);
  assert.match(routed.o.err, /^align: --window takes 24h, 7d or 30d \(got 3w\)\./);
  assert.equal(fs.existsSync(h.sup), false, "the supervision home is not created");
});

test("sentLedgerHint: the line only while v3 is off and the ledger has rows; never with no ledger, an empty ledger or v3 on", () => {
  const h = machine(true);
  const env = { ...h.env, ALIGN_HOME: h.sup };
  assert.equal(sentLedgerHint(env), null, "an empty ledger");
  seedPendingSend(h.db!, { ts: Date.now() });
  h.db!.close();
  assert.equal(sentLedgerHint(env), SENT_LEDGER_HINT);
  assert.equal(SENT_LEDGER_HINT, "Sends and pushes recorded by Mission Control: align sent --external.");
  fs.mkdirSync(path.join(h.sup, "v3"), { recursive: true });
  fs.writeFileSync(path.join(h.sup, "v3", "state.db"), "");
  assert.equal(sentLedgerHint(env), null, "v3 on");
  const bare = machine(false);
  assert.equal(sentLedgerHint({ ...bare.env, ALIGN_HOME: bare.sup }), null, "no ledger");
  assert.equal(fs.existsSync(bare.sup), false, "never created");
});

test("routed: plain align sent keeps the v3 receipt's stdout and exit code, with exactly one more stderr line only when v3 is off and the ledger has rows", () => {
  // No ledger: the v3 receipt alone.
  const bare = machine(false);
  const base = run(bare, "sent");
  assert.equal(base.status, 1);
  assert.equal(base.stdout, "");
  assert.match(base.stderr, /Align has not been turned on here\. Run `align on`\./);
  assert.equal(fs.existsSync(path.join(bare.home, ".align")), false);
  // An empty ledger: byte for byte the same.
  const empty = machine(true);
  empty.db!.close();
  const e = run(empty, "sent");
  assert.deepEqual([e.status, e.stdout, e.stderr], [base.status, base.stdout, base.stderr]);
  // A ledger with a row: one line first on stderr, then the same output.
  const rows = machine(true);
  sentPr(rows.db!, Date.now() - MIN);
  rows.db!.close();
  const r = run(rows, "sent");
  assert.equal(r.status, base.status);
  assert.equal(r.stdout, base.stdout);
  assert.equal(r.stderr, `${SENT_LEDGER_HINT}\n${base.stderr}`);
  // A v3 flag is still the v3 receipt (and gets the same one line).
  const json = run(rows, "sent", "--json");
  assert.equal(json.status, run(bare, "sent", "--json").status);
  assert.equal(json.stderr, `${SENT_LEDGER_HINT}\n${run(bare, "sent", "--json").stderr}`);
  // The ledger view through the real CLI: exit 0, the row; --window 3w and --show with a ledger flag exit 2.
  const ext = run(rows, "sent", "--external");
  assert.equal(ext.status, 0, ext.stderr);
  assert.equal(ext.stderr, "");
  assert.match(ext.stdout, /github_pr \| sent/);
  for (const argv of [["sent", "--window", "3w"], ["sent", "--external", "--show", "abc"], ["sent", "--pending", "--since", "2h"]]) {
    const u = run(rows, ...argv);
    assert.equal(u.status, 2, `${argv.join(" ")}: ${u.stderr}`);
    assert.equal(u.stdout, "");
  }
  const pending = run(rows, "sent", "--pending");
  assert.equal(pending.status, 0, pending.stderr);
  assert.match(pending.stdout, /^Nothing is waiting for your approval\.\n(?:Align's background service is off, so newer work is not in this list\.\n)?$/);
  // The documented alias `align receipt` gives the same ledger views, the same usage errors and the same plain receipt.
  const alias = run(rows, "receipt", "--external");
  assert.deepEqual([alias.status, alias.stdout, alias.stderr], [ext.status, ext.stdout, ext.stderr]);
  assert.deepEqual([run(rows, "receipt", "--pending").stdout, run(rows, "receipt", "--window", "3w").status], [pending.stdout, 2]);
  const plainAlias = run(rows, "receipt");
  assert.deepEqual([plainAlias.status, plainAlias.stdout, plainAlias.stderr], [r.status, r.stdout, r.stderr]);
  for (const h of [bare, empty, rows]) assert.equal(fs.existsSync(path.join(h.home, ".align")), false, "the workspace home is never created");
  assertNoShimRun();
});

test("the v3 gate: the ledger flags are not the person-only --show, and landing a lane unverified or dropping one by force is the person's own command", () => {
  for (const cmd of ["align sent --external", "align sent --pending --json", "align sent --mission ms_0123456789abcdef --window 24h", "align receipt --external", "align receipt --pending"]) assert.equal(ownCommand(cmd), null, cmd);
  assert.notEqual(ownCommand("align sent --show 0123"), null, "plain --show stays the person's");
  assert.equal(ownCommand("align approve-action ea_0123456789ab"), "align approve-action");
  assert.equal(ownCommand("align lane land relay-a --unverified"), "align lane land --unverified");
  assert.equal(ownCommand("align lane drop relay-a --force"), "align lane drop --force");
  for (const cmd of ["align lane land relay-a", "align lane drop relay-a", "align lane create relay-a --leases 'src/**'", "align lane list --json"]) assert.equal(ownCommand(cmd), null, cmd);
});

test("sentCommand windows and dates a held send by when it was sent, not when it was held (R1-26)", async () => {
  const h = machine(true);
  const db = h.db!;
  const m = seedMission(db, { title: "relay-refactor" });
  const now = Date.parse("2026-12-11T19:00:00Z");
  const heldAt = Date.parse("2026-12-10T18:00:00Z");
  const sentAt = Date.parse("2026-12-11T09:06:00Z");
  // Held at 18:00, approved the next morning and sent at 09:06: ts keeps the hold time, updated_at the send.
  seedPendingSend(db, { ts: heldAt, updated_at: sentAt, mission_id: m.mission_id, status: "sent", blocked_reason: null, receipt_url: "gmail:18c0ffee00000001", subject_or_summary: "Held then sent (synthetic)" });
  // A plain send inside the window, and one whose hold and send are both before it.
  sentPr(db, now - 2 * HOUR, { mission_id: m.mission_id });
  seedPendingSend(db, { ts: now - 3 * DAY, updated_at: now - 2 * DAY, mission_id: m.mission_id, status: "sent", blocked_reason: null, subject_or_summary: "Sent two days ago (synthetic)" });
  db.close();
  const day = io();
  assert.equal(await sentCommand(["--window", "24h"], { ...h.env, ALIGN_HOME: h.sup }, { io: day.io, now: () => now }), 0, day.o.err);
  const lines = day.o.out.trimEnd().split("\n");
  assert.equal(lines.length, 4, day.o.out);
  assert.match(lines[2], /^2026-12-11 17:00\s+\| github_pr/, "newest outcome first");
  assert.match(lines[3], /^2026-12-11 09:06\s+\| email\s+\| sent\s+\| person@example\.test\s+\| Held then sent \(synthetic\)/);
  assert.doesNotMatch(day.o.out, /Sent two days ago/);
  const json = io();
  assert.equal(await sentCommand(["--window", "24h", "--json"], { ...h.env, ALIGN_HOME: h.sup }, { io: json.io, now: () => now }), 0);
  const parsed = JSON.parse(json.o.out) as { actions: { at: string; summary: string }[] };
  assert.deepEqual(parsed.actions.map((a) => a.at), [new Date(now - 2 * HOUR).toISOString(), new Date(sentAt).toISOString()]);
  const week = io();
  assert.equal(await sentCommand(["--window", "7d"], { ...h.env, ALIGN_HOME: h.sup }, { io: week.io, now: () => now }), 0);
  assert.match(week.o.out, /2026-12-11 09:06\s+\| email\s+\| sent/);
  assert.doesNotMatch(week.o.out, /2026-12-10 18:00/, "the hold time is not shown as the send time");
});

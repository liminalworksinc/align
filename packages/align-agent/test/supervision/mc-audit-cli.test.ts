// align audit as a person runs it: `node src/cli.ts audit ...` against a SYNTHETIC ledger in a temporary supervision
// home. Every session, folder, model row and dollar amount in this file is synthetic; transcript folders are empty
// temporary folders. Children get the network and outside-program guard through mcChildEnv.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandHelp, ADVANCED_HELP, HELP } from "../../src/commands/common.ts";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { rebuildRollups } from "../../src/supervision/engine/rollup.ts";
import { priceSpend } from "../../src/supervision/spend/record.ts";
import { auditCommand } from "../../src/supervision/audit-cli.ts";
import { AUDIT_ACTION_VERBS, AUDIT_DELTA_BUDGET_MS } from "../../src/supervision/engine/audit.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";
import { seedSession } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(PKG, "src", "cli.ts");
const HOUR = 3_600_000;
const FIRST_LINE = "align audit: read-only local scan. Nothing leaves this machine.";

interface Home {
  root: string;
  home: string;
  sup: string;
  env: NodeJS.ProcessEnv;
}

function makeHome(): Home {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "align-mc-auditcli-")));
  const home = path.join(root, "home");
  const sup = path.join(home, ".align-local");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const env = mcChildEnv({
    ...process.env, HOME: home, ALIGN_HOME: path.join(home, ".align"), ALIGN_SUPERVISION_HOME: sup,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex"), ALIGN_ALLOW_UNSUPPORTED_NODE: "1",
  });
  return { root, home, sup, env };
}

let seq = 0;
function spend(db: Db, session: string, model: string, ts: number, input: number, output: number): void {
  const priced = priceSpend({
    request_key: "x", ts, harness: "claude-code", provider: "anthropic", model, input_tokens: input, output_tokens: output,
    cache_read_tokens: 0, cache_write_5m: 0, cache_write_1h: 0, cache_write_unsplit: 0, metered_cost_micros: null, force_unpriced: null,
  });
  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, repo_root, provider, model, query_source, input_tokens, output_tokens,
                cache_read_tokens, cache_write_5m, cache_write_1h, cache_write_unsplit, cost_micros, pricing_basis, unpriced_reason)
              VALUES (?, ?, ?, 'claude-code', NULL, 'anthropic', ?, 'main', ?, ?, 0, 0, 0, 0, ?, ?, ?)`)
    .run(`synthetic:cli-${++seq}`, ts, session, model, input, output, priced.cost_micros, priced.pricing_basis, priced.unpriced_reason);
}

/** A ledger with two synthetic repositories' sessions and a week of priced requests, closed cleanly. */
function seedLedger(sup: string): void {
  fs.mkdirSync(sup, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(sup, "align.db"));
  const now = Date.now();
  const a = String(seedSession(db, { session_id: "s-cli-a", cwd: "/synthetic/code/repo-a", repo_root: "/synthetic/code/repo-a", workstream_id: "repo-a@main", started_at: now - 5 * 24 * HOUR, last_active_at: now - HOUR }).session_id);
  const b = String(seedSession(db, { session_id: "s-cli-b", cwd: "/synthetic/code/repo-b", repo_root: "/synthetic/code/repo-b", workstream_id: "repo-b@main", started_at: now - 3 * 24 * HOUR, last_active_at: now - 2 * HOUR }).session_id);
  for (let d = 1; d <= 5; d++) {
    spend(db, a, "claude-sonnet-5-5", now - d * 24 * HOUR, 20_000, 1_000);
    spend(db, b, "claude-sonnet-5-5", now - d * 24 * HOUR + HOUR, 10_000, 500);
  }
  rebuildRollups(db);
  db.close();
}

/** What a command says on stderr after the line that the background service is off (record-missed.test.ts checks that line). */
const afterOffLine = (stderr: string): string => stderr.replace(/^Align's background service is off[^\n]*\n/, "");
function run(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr: afterOffLine(stderr) }));
  });
}

/** Every file in a folder: name, size and mtime, plus the ledger's bytes. */
function listing(dir: string): Map<string, { size: number; mtimeMs: number }> {
  return new Map(fs.readdirSync(dir).map((n) => {
    const st = fs.statSync(path.join(dir, n));
    return [n, { size: st.size, mtimeMs: st.mtimeMs }];
  }));
}

test("align audit on a synthetic ledger: --json and text, read-only, align.db bytes unchanged", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const dbFile = path.join(h.sup, "align.db");
  const bytes = fs.readFileSync(dbFile);
  const before = listing(h.sup);

  const j = await run(h.env, "audit", "--window", "90d", "--json");
  assert.equal(j.code, 0, j.stderr);
  const report = JSON.parse(j.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.window.key, "90d");
  assert.equal(report.mode, "hot+delta");
  assert.equal(report.totals.sessions, 2);
  assert.ok(report.totals.priced_usd > 0);
  assert.ok(report.coverage.elapsed_ms < 15_000);
  assert.ok(report.focus.some((f: { label: string }) => f.label === "code/repo-a"));

  const text = await run(h.env, "audit", "--spend");
  assert.equal(text.code, 0, text.stderr);
  const lines = text.stdout.split("\n");
  assert.equal(lines[0], FIRST_LINE);
  for (const heading of ["FOCUS", "SAVINGS AND WASTE", "SHIPPED AND TESTED", "RESOURCES", "ACTIONS"]) {
    assert.ok(lines.includes(heading), `heading ${heading}`);
  }
  assert.doesNotMatch(text.stdout, /\u2014/);
  // align audit reads the logs, so its total for the same days can be another one: the report says why.
  assert.match(text.stdout, /^Note: the Align ledger keeps the price each request had when it was recorded, and leaves out log lines over 512 KiB, so align audit, .* can show another total for the same days\.$/m);

  // Nothing written: align.db is byte for byte the same and no file changed. A read-only connection to a WAL ledger
  // that was closed cleanly makes SQLite create its shared-memory file (align.db-shm) and an empty align.db-wal;
  // those are the only new names allowed, and the -wal stays empty.
  assert.ok(fs.readFileSync(dbFile).equals(bytes), "align.db bytes unchanged");
  const after = listing(h.sup);
  for (const [name, st] of before) assert.deepEqual(after.get(name), st, `${name} unchanged`);
  const added = [...after.keys()].filter((n) => !before.has(n)).sort();
  assert.ok(added.every((n) => n === "align.db-shm" || n === "align.db-wal"), `only SQLite's own files appear: ${added.join(", ")}`);
  if (after.has("align.db-wal") && !before.has("align.db-wal")) assert.equal(after.get("align.db-wal")!.size, 0);
  t.diagnostic(`files SQLite added next to the ledger: ${added.join(", ") || "none"}`);
  assert.equal(fs.existsSync(path.join(h.home, ".align")), false, "the workspace home is never created");
  assertNoShimRun();
});

test("align audit usage errors exit 2: a window over 365 days, options later builds add, and a mission id that is not one", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const big = await run(h.env, "audit", "--window", "400d");
  assert.equal(big.code, 2);
  assert.match(big.stderr, /^align audit: invalid window "400d": use a duration from 1m to 365d, such as 24h, 7d or 90d\.\n/);
  assert.match(big.stderr, /  align audit --spend \[--window 7d\] \[--cold\] \[--json\]/);
  assert.equal(big.stdout, "");
  for (const args of [["--receipt-later"], ["--window"], ["extra"]]) {
    const r = await run(h.env, "audit", "--spend", ...args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, args[0].startsWith("--") && args[0] !== "--window" ? new RegExp(`^align audit: unknown option ${args[0]}\\.\\n`) : /^align audit: /);
  }
  // PR 6 options (mc-updates covers them in full): used the wrong way they are usage errors and nothing runs.
  for (const [args, said] of [
    [["--post-pr", "1"], "--post-pr works with --pr-receipt or --rubric."],
    [["--pr-receipt", "--post-pr", "12345678"], "--post-pr takes a pull request number such as 12 (got 12345678)."],
    [["--pr-receipt", "--rubric"], "--pr-receipt and --rubric are two different reports; give one."],
    [["--rubric", "--json"], "--json does not work with --rubric."],
  ] as const) {
    const r = await run(h.env, "audit", "--spend", ...args);
    assert.equal(r.code, 2, args.join(" "));
    assert.ok(r.stderr.startsWith(`align audit: ${said}\n`), r.stderr);
    assert.equal(r.stdout, "");
  }
  // --mission (PR 2): an id that is not one is a usage error; a well-formed id the ledger does not hold exits 2 with
  // the same words as align handoff, and a missing value is a usage error.
  const bad = await run(h.env, "audit", "--mission", "not-a-mission");
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /^align audit: invalid mission id "not-a-mission": a mission id is ms_ and 16 more characters/);
  const unknown = await run(h.env, "audit", "--mission", "ms_0000000000000000");
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stderr, "No mission with that id. Run align mission list.\n");
  assert.equal(unknown.stdout, "");
  const empty = await run(h.env, "audit", "--mission");
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /^align audit: --mission needs a mission id/);
  const twice = await run(h.env, "audit", "--mission=ms_0000000000000000", "--mission", "ms_0000000000000001");
  assert.equal(twice.code, 2);
  assert.match(twice.stderr, /^align audit: /);
  const help = await run(h.env, "audit", "--spend", "--help");
  assert.equal(help.code, 0);
  assert.equal(help.stdout, `${commandHelp("audit")}\n`);
  assert.match(help.stdout, /^  align audit --spend \[--window 7d\] \[--cold\] \[--json\] \[--mission <mission id>\]\n {31}what your agents spent/);
});

/** One request in a synthetic Claude Code transcript under the home folder's .claude. */
function transcript(home: string, id: string, cwd: string, model: string, usage: Record<string, unknown>, at = Date.now() - 3 * HOUR): void {
  const dir = path.join(home, ".claude", "projects", "synthetic");
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date(at).toISOString();
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), [
    { type: "user", sessionId: id, cwd, timestamp: ts, promptId: "p1", message: { role: "user", content: "synthetic" } },
    { type: "assistant", sessionId: id, cwd, timestamp: ts, requestId: `req-${id}`, message: { id: `m-${id}`, role: "assistant", model, stop_reason: "end_turn", usage, content: [] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
}
/** The commands under ACTIONS. */
const suggested = (text: string) => text.split("\nACTIONS\n")[1].split("\n").filter((l) => /^ {2}align /.test(l)).map((l) => l.trim());

test("no ledger: the spend audit reads the transcripts and says so, and every command it suggests works there too", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  transcript(h.home, "s-tmp", "/private/tmp/job-1", "claude-opus-5-5", { input_tokens: 2_000_000, output_tokens: 0 });
  const plain = await run(h.env, "audit", "--spend");
  assert.equal(plain.code, 0, plain.stderr);
  const lines = plain.stdout.split("\n");
  assert.equal(lines[0], FIRST_LINE);
  assert.match(lines[1], /^Window: 7d .*\. Read from 1 session log \(\d+ bytes\), in \d/);
  assert.doesNotMatch(plain.stdout, /ledger|transcript/i, "a person without the service knows neither word");
  assert.match(plain.stdout, /\nSHIPPED AND TESTED\n {2}Not known without the Align background service, which records edits, commits and test runs\.\n/);
  assert.doesNotMatch(plain.stdout, /No edits, commits or test runs|align focus set|align clean/);
  assert.deepEqual(suggested(plain.stdout), ["align audit --window 24h"]);
  for (const c of suggested(plain.stdout)) {
    const r = await run(h.env, ...c.split(" ").slice(1));
    assert.equal(r.code, 0, `${c}: ${r.stderr}`);
    assert.match(r.stdout, /^Window: 24h /m);
  }
  const cold = await run(h.env, "audit", "--cold", "--json");
  assert.equal(cold.code, 0, cold.stderr);
  const r = JSON.parse(cold.stdout);
  assert.deepEqual([r.mode, r.coverage.no_ledger, r.coverage.looked_in, r.totals.sessions, r.coverage.files_read], ["cold", true, undefined, 1, 1]);
  assert.equal(fs.existsSync(h.sup), false, "no ledger is made");
  assertNoShimRun();
});

test("a report made with --cold on a computer with a ledger suggests a command made with --cold", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  transcript(h.home, "s-tmp", "/private/tmp/job-1", "claude-opus-5-5", { input_tokens: 2_000_000, output_tokens: 0 });
  // With a ledger, a nearly full disk adds align clean --preview.
  const audits = async (...args: string[]) => suggested((await run(h.env, "audit", ...args)).stdout).filter((c) => c.startsWith("align audit"));
  assert.deepEqual(await audits("--spend"), ["align audit --window 24h"]);
  const cold = await audits("--spend", "--cold");
  assert.deepEqual(cold, ["align audit --cold --window 24h"]);
  assert.equal((await run(h.env, ...cold[0].split(" ").slice(1))).code, 0);
});

test("no logs, or only logs without token counts: the spend audit says where it looked and shows no $0.00", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const cursor = path.join(h.home, ".cursor", "projects", "synthetic", "agent-transcripts");
  for (const only of ["nothing", "Cursor"]) {
    if (only === "Cursor") {
      fs.mkdirSync(cursor, { recursive: true });
      fs.writeFileSync(path.join(cursor, "a.jsonl"), `${JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "synthetic" }] } })}\n`);
    }
    const r = await run(h.env, "audit", "--spend");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.stdout.split("\n").slice(2), [
      "No session logs of this window were found, so there is no spend to show. Looked for Claude Code, Codex, Gemini CLI and Antigravity logs in ~/.claude/projects, ~/.codex/sessions, ~/.gemini. Cursor keeps no token counts in its logs, so its spend cannot be read.",
      "",
    ], only);
  }
  // Logs that hold no request: nothing was used, which is not $0.00 across 0 sessions.
  fs.mkdirSync(path.join(h.home, ".claude", "projects", "synthetic"), { recursive: true });
  fs.writeFileSync(path.join(h.home, ".claude", "projects", "synthetic", "s1.jsonl"), `${JSON.stringify({ type: "user", sessionId: "s1", cwd: "/synthetic", timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic" } })}\n`);
  const r = await run(h.env, "audit", "--spend");
  assert.match(r.stdout, /^Spend: no token use was found in this window\.$/m);
  assert.doesNotMatch(r.stdout, /\$0\.00/);
  assertNoShimRun();
});

test("align audit reads model tiers from the supervision home's prices.json and reports a bad entry on stderr", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const db = openDb(path.join(h.sup, "align.db"));
  spend(db, "s-cli-a", "gemini-4-neon", Date.now() - HOUR, 10_000, 500);
  // An hour ago can be yesterday (UTC), whose spend the audit reads from the day rollups.
  rebuildRollups(db);
  db.close();
  fs.writeFileSync(path.join(h.sup, "prices.json"), JSON.stringify({ "$tiers": { "gemini-4-neon": "frontier", "gemini-4-bad": "huge" } }));
  const r = await run(h.env, "audit", "--spend", "--json");
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  const neon = report.models.find((m: { model: string }) => m.model === "gemini-4-neon");
  assert.ok(neon, JSON.stringify(report.models));
  assert.equal(neon.tier, "frontier");
  assert.ok(r.stderr.includes(`align audit: ${path.join(h.sup, "prices.json")}: $tiers.gemini-4-bad: tier must be "frontier", "standard" or "fast" (ignored)\n`), r.stderr);
  // Without the file the model has no tier.
  fs.rmSync(path.join(h.sup, "prices.json"));
  const plain = JSON.parse((await run(h.env, "audit", "--spend", "--json")).stdout);
  assert.equal(plain.models.find((m: { model: string }) => m.model === "gemini-4-neon").tier, null);
  assertNoShimRun();
});

test("an unreadable prices.json is reported as ignored and the audit runs on list prices, like a bad tier", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  // A folder where the file should be: statSync succeeds, reading fails (EISDIR).
  fs.mkdirSync(path.join(h.sup, "prices.json"));
  const o = { out: "", err: "" };
  const io = { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) };
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  assert.equal(await auditCommand(["--json"], env, { io }), 0, o.err);
  assert.equal(JSON.parse(o.out).version, 1);
  assert.ok(JSON.parse(o.out).totals.priced_usd > 0, "list prices still price the ledger");
  const lines = o.err.split("\n").filter(Boolean);
  assert.ok(lines.length >= 1, o.err);
  for (const l of lines) assert.match(l, new RegExp(`^align audit: ${path.join(h.sup, "prices.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: could not read the price file: .*\\(ignored\\)$`), l);
});

test("prices.json problems are printed without control characters and cut short: escape sequences, bidi overrides, a 1 MB key", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const evil = "\u001b[2J\u001b[Hsynthetic-model \u202eevil";
  const huge = "m".repeat(1_000_000);
  fs.writeFileSync(path.join(h.sup, "prices.json"), JSON.stringify({
    "$tiers": { [evil]: "huge", [huge]: "frontier" },
    [evil]: { provider: "nope" },
  }));
  const o = { out: "", err: "" };
  const io = { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) };
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  assert.equal(await auditCommand(["--json"], env, { io }), 0, o.err.slice(0, 500));
  const lines = o.err.split("\n").filter(Boolean);
  assert.ok(lines.length >= 3, `the bad tier, the long name and the bad card are each reported:\n${o.err.slice(0, 2000)}`);
  for (const l of lines) assert.doesNotMatch(l, /[\p{Cc}\p{Cf}]/u, "no control or bidi characters reach the terminal");
  const prefix = `align audit: ${path.join(h.sup, "prices.json")}: `;
  for (const l of lines) {
    assert.ok(l.startsWith(prefix) && l.endsWith(" (ignored)"), l.slice(0, 300));
    assert.ok(l.length <= prefix.length + 200 + " (ignored)".length, `${l.length} characters`);
  }
  assert.ok(lines.some((l) => l.includes("synthetic-model")), "the bad entry is still named");
});

test("auditCommand in process: --cold progress goes to stderr, and a ledger that is not Align's exits 1", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const o = { out: "", err: "" };
  const io = { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) };
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  // Two synthetic Claude transcripts so --cold has files to report progress on.
  const dir = path.join(h.home, ".claude", "projects", "synthetic-project");
  fs.mkdirSync(dir, { recursive: true });
  for (const n of [1, 2]) fs.writeFileSync(path.join(dir, `s${n}.jsonl`), JSON.stringify({ type: "user", sessionId: `syn-${n}`, timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic" } }) + "\n");
  let clock = 0;
  const code = await auditCommand(["--cold", "--json"], env, { io, progressMs: 5_000, clock: () => (clock += 3_000) });
  assert.equal(code, 0, o.err);
  assert.match(o.err, /^align audit: read \d+ of 2 transcript files \(\d+ s\)\n/);
  assert.equal(JSON.parse(o.out).coverage.files_read, 2);

  fs.mkdirSync(h.sup, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const foreign = new DatabaseSync(path.join(h.sup, "align.db"));
  foreign.exec("CREATE TABLE synthetic_other_program (x)");
  foreign.close();
  o.out = o.err = "";
  assert.equal(await auditCommand([], env, { io }), 1);
  assert.match(o.err, /^align audit: could not read the Align ledger at .* read-only \(.*created by another program.*\)\. Align did not change it\.\n$/);
});

test("auditCommand --cold: progress lines keep coming while one slow file is read, starting from 0 of N", async (t) => {
  // One large file can take minutes on a real machine; the person must still see a line every progress interval, not
  // only when a file finishes. A synthetic runner holds the only file for 600 ms; the interval is 100 ms.
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const o = { out: "", err: "" };
  const io = { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) };
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  const dir = path.join(h.home, ".claude", "projects", "synthetic-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), JSON.stringify({ type: "user", sessionId: "syn-1", timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic" } }) + "\n");
  const { inlineRunner } = await import("../../src/supervision/engine/audit-scan.ts");
  const slow = {
    run: async (...args: Parameters<ReturnType<typeof inlineRunner>["run"]>) => {
      await new Promise((r) => setTimeout(r, 600));
      return inlineRunner().run(...args);
    },
  };
  const code = await auditCommand(["--cold", "--json"], env, { io, progressMs: 100, runner: slow });
  assert.equal(code, 0, o.err);
  const waiting = o.err.split("\n").filter((l) => /^align audit: read 0 of 1 transcript files \(\d+ s\)$/.test(l));
  assert.ok(waiting.length >= 2, `lines while the file was read:\n${o.err}`);
  for (const l of o.err.split("\n").filter(Boolean)) {
    assert.match(l, /^align audit: (read \d+ of 1 transcript files(; adding up the results)?|listing transcript files) \(\d+ s\)$/, "there is no ledger to read here");
  }
  assert.equal(JSON.parse(o.out).coverage.files_read, 1);
});

/** Hold this thread for ms milliseconds (a stand-in for slow synchronous work, such as a large ledger slice). */
function busy(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* spin */ }
}

test("auditCommand --cold: a progress line appears while the ledger is read, with no transcript file to read", async (t) => {
  // Before --cold asked for yields, nothing between the start and the transcript read gave the ticker a turn, so a long
  // ledger pass printed nothing. Each day's spend rows here take 60 ms to place (a slow platform call), with a 50 ms
  // interval: the yields after each day let the ticker print.
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  fs.mkdirSync(h.sup, { recursive: true, mode: 0o700 });
  const db = openDb(path.join(h.sup, "align.db"));
  const now = Date.now();
  for (let d = 1; d <= 4; d++) {
    const sid = String(seedSession(db, { session_id: `s-slow-${d}`, cwd: `/synthetic/code/slow-${d}`, repo_root: `/synthetic/code/slow-${d}`, workstream_id: `slow-${d}@main` }).session_id);
    spend(db, sid, "claude-sonnet-5-5", now - d * 24 * HOUR, 1000, 10);
  }
  rebuildRollups(db);
  db.close();
  const o = { out: "", err: "" };
  const io = { out: (x: string) => void (o.out += x), err: (x: string) => void (o.err += x) };
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  const base = platformAdapter({ platform: "darwin", env: {}, homedir: () => h.home, tmpdir: () => "/synthetic/tmp", realpath: (p) => p, statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) });
  const slow = { ...base, tempRootOf: (p: string) => (busy(60), base.tempRootOf(p)) };
  const code = await auditCommand(["--cold", "--json"], env, { io, progressMs: 50, platform: slow });
  assert.equal(code, 0, o.err);
  assert.equal(JSON.parse(o.out).totals.sessions, 4);
  assert.match(o.err, /^align audit: reading the Align ledger and listing transcript files \(\d+ s\)$/m, `stderr:\n${o.err}`);
});

test("auditCommand --cold: after the read, progress says the results are being added up, not only how many files were read", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const o = { out: "", err: "" };
  const io = { out: (x: string) => void (o.out += x), err: (x: string) => void (o.err += x) };
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  const dir = path.join(h.home, ".claude", "projects", "synthetic-project");
  fs.mkdirSync(dir, { recursive: true });
  // A minute back: a row stamped in the same millisecond the audit starts would fall at the window's end.
  const ts = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(path.join(dir, "s1.jsonl"), [
    { type: "user", sessionId: "syn-1", cwd: "/synthetic/code/repo-a", timestamp: ts, message: { role: "user", content: "synthetic" } },
    { type: "assistant", sessionId: "syn-1", timestamp: ts, requestId: "req-syn-1", message: { id: "m_1", model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "Synthetic reply long enough to count." }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  // Placing the read rows is slow here (150 ms), and only after the read finished.
  let read = false;
  const base = platformAdapter({ platform: "darwin", env: {}, homedir: () => h.home, tmpdir: () => "/synthetic/tmp", realpath: (p) => p, statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) });
  const slow = { ...base, tempRootOf: (p: string) => (read && busy(150), base.tempRootOf(p)) };
  const { inlineRunner } = await import("../../src/supervision/engine/audit-scan.ts");
  const runner = { run: async (...args: Parameters<ReturnType<typeof inlineRunner>["run"]>) => {
    const r = await inlineRunner().run(...args);
    read = true;
    return r;
  } };
  const code = await auditCommand(["--cold", "--json"], env, { io, progressMs: 50, platform: slow, runner });
  assert.equal(code, 0, o.err);
  assert.equal(JSON.parse(o.out).coverage.files_read, 1);
  assert.match(o.err, /^align audit: read 1 of 1 transcript files; adding up the results \(\d+ s\)$/m, `stderr:\n${o.err}`);
});

test("auditCommand --cold: when the worker threads fail, one stderr line says so and the files are read on this thread", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const dir = path.join(h.home, ".claude", "projects", "synthetic-project");
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString();
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(dir, `w${n}.jsonl`), [
      { type: "user", sessionId: `syn-w${n}`, cwd: `/synthetic/code/repo-${n}`, timestamp: ts, message: { role: "user", content: "synthetic" } },
      { type: "assistant", sessionId: `syn-w${n}`, timestamp: ts, requestId: `req-w${n}`, message: { id: `m_w${n}`, model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: 100 * n, output_tokens: 5 }, content: [{ type: "text", text: "Synthetic reply long enough to count." }] } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  }
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  const { inlineRunner } = await import("../../src/supervision/engine/audit-scan.ts");
  const runOnce = async (deps: Parameters<typeof auditCommand>[2]) => {
    const o = { out: "", err: "" };
    const io = { out: (x: string) => void (o.out += x), err: (x: string) => void (o.err += x) };
    const code = await auditCommand(["--cold", "--json"], env, { io, now: () => Date.parse(ts) + 60_000, ...deps });
    return { code, ...o };
  };
  let asked = 0;
  const failing = (threads: number) => (asked = threads, { run: async () => { throw new Error("synthetic worker failure"); } });
  const fallback = await runOnce({ coldThreads: 2, workers: failing });
  assert.equal(fallback.code, 0, fallback.err);
  assert.equal(asked, 2, "the worker runner was asked for 2 threads");
  const lines = fallback.err.split("\n").filter((l) => l.includes("worker threads failed"));
  assert.deepEqual(lines, ["align audit: worker threads failed (synthetic worker failure); reading the files on this thread instead."]);
  const inline = await runOnce({ runner: inlineRunner() });
  assert.equal(inline.code, 0, inline.err);
  const a = JSON.parse(fallback.out);
  const b = JSON.parse(inline.out);
  assert.equal(a.coverage.files_read, 3);
  assert.deepEqual([a.coverage.files_read, a.coverage.bytes_read, a.coverage.files_unread], [b.coverage.files_read, b.coverage.bytes_read, b.coverage.files_unread]);
  assert.deepEqual(a.leaks, b.leaks);
  assert.deepEqual(a.totals, b.totals);
});

test("auditCommand without --cold reads transcripts until 12,000 ms after it starts (AUDIT_DELTA_BUDGET_MS)", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const dir = path.join(h.home, ".claude", "projects", "synthetic-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "d1.jsonl"), JSON.stringify({ type: "user", sessionId: "syn-d1", timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic" } }) + "\n");
  const env = { HOME: h.home, ALIGN_HOME: h.sup, CLAUDE_CONFIG_DIR: path.join(h.home, ".claude"), CODEX_HOME: path.join(h.home, ".codex") };
  const { inlineRunner } = await import("../../src/supervision/engine/audit-scan.ts");
  const deadlines: number[] = [];
  const runner = { run: async (...args: Parameters<ReturnType<typeof inlineRunner>["run"]>) => (deadlines.push(args[1]), inlineRunner().run(...args)) };
  const o = { out: "", err: "" };
  const io = { out: (x: string) => void (o.out += x), err: (x: string) => void (o.err += x) };
  const before = Date.now();
  assert.equal(await auditCommand(["--json"], env, { io, runner }), 0, o.err);
  const after = Date.now();
  assert.equal(deadlines.length, 1, "the delta read ran");
  assert.ok(deadlines[0] >= before + AUDIT_DELTA_BUDGET_MS && deadlines[0] <= after + AUDIT_DELTA_BUDGET_MS, `deadline ${deadlines[0] - before} ms after the start`);
});

test("every command the audit can suggest is one the align program runs: each action verb through node src/cli.ts", async (t) => {
  // The audit's own test checks each suggestion against AUDIT_ACTION_VERBS; this checks that list against the real
  // command routing, so a verb renamed or removed from the CLI fails here instead of printing a dead suggestion.
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  seedLedger(h.sup);
  const notACommand = /unknown command|There is no command named|^usage: align supervise|Unknown (supervise|align) command/im;
  /** What each verb prints when it ran (limit needs a dollar amount, so its own usage line is the proof it routed). */
  const ran: Record<(typeof AUDIT_ACTION_VERBS)[number], { code: number; out: RegExp }> = {
    audit: { code: 0, out: new RegExp(`^${RegExp.escape(FIRST_LINE)}`) },
    "clean --preview": { code: 0, out: /^align clean --preview: build cache folders/ },
    "supervise retention status": { code: 0, out: /\S/ },
    "supervise compact": { code: 0, out: /^align supervise compact: \d+\.\d MB -> \d+\.\d MB$/m },
    limit: { code: 2, out: /Give the daily limit in dollars/ },
  };
  assert.deepEqual(Object.keys(ran).sort(), [...AUDIT_ACTION_VERBS].sort(), "every verb has a check here");
  for (const verb of AUDIT_ACTION_VERBS) {
    const r = await run(h.env, ...verb.split(" "), ...(verb === "audit" ? ["--spend"] : []));
    const both = r.stdout + r.stderr;
    assert.doesNotMatch(both, notACommand, `${verb}: ${both}`);
    assert.equal(r.code, ran[verb].code, `${verb}: exit ${r.code}\n${both}`);
    assert.match(both, ran[verb].out, `${verb}: ${both}`);
  }
  assertNoShimRun();
});

test("help: align --help lists audit, mission and handoff, align advanced lists clean, focus and the mission subcommands, and each command finds its lines", async (t) => {
  const h = makeHome();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const help = await run(h.env, "--help");
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^  align audit --spend \[--window 7d\] \[--cold\] \[--json\] \[--mission <mission id>\]$/m);
  assert.match(help.stdout, /^ {31}what your agents spent, where, on which models, and what to change; reads local files only$/m);
  assert.match(help.stdout, /^  align mission enable\|disable\|status\|list\|show\|archive\|pass\n {31}turn mission mode on or off \(enable is for a person only\), or show it; list, show and\n {31}archive missions; pass lets agents on a gated mission work without asking for a while$/m);
  assert.match(help.stdout, /^  align handoff \[<mission id>\|<folder>\] \[--branch <name>\] \[--format md\|json\] \[--refresh\] \[--copy\]\n {31}print the handoff/m);
  assert.match(help.stdout, /^  align advanced {15}workspace sharing, goals/m, "the advanced line keeps its column");
  // Every description in the default help starts at column 31, on the command's line or the line after it.
  for (const l of HELP.split("\n")) {
    const same = /^(  align \S.*?\S) {2,}(\S.*)$/.exec(l);
    if (same) assert.equal(l.length - same[2].length, 31, `description column: ${l}`);
    if (/^ {11}\[--/.test(l)) continue; // the rest of a long line of options (align on)
    const cont = /^( +)\S/.exec(l);
    if (cont && cont[1].length > 2) assert.equal(cont[1].length, 31, `continuation column: ${l}`);
  }
  // The topology checks on the default help still hold.
  for (const verb of ["start", "login", "install", "status", "doctor", "on", "off", "inbox", "approve", "drafts", "sent", "undo", "limit", "permissions", "advanced"]) {
    assert.match(help.stdout, new RegExp(`  align ${verb}(?: |$)`, "m"), verb);
  }
  assert.match(help.stdout, /^  align sent --show <sha256>   print the exact bytes of one transfer\n  align sent --share-card/m, "the share card lines still follow --show");
  const adv = await run(h.env, "advanced");
  assert.match(adv.stdout, /^  align clean --preview {8}build cache folders/m);
  // The same placeholder name align focus --help and its errors use.
  assert.match(adv.stdout, /^  align focus list \| set <focus key> <percent> \| clear <focus key>$/m);
  for (const sub of ["list [--all] [--json]", "show <mission id> [--json]", "archive <mission id>"]) {
    assert.ok(adv.stdout.includes(`\n  align mission ${sub}\n`), `align advanced lists align mission ${sub}`);
  }
  for (const text of [help.stdout, adv.stdout, HELP, ADVANCED_HELP]) {
    assert.doesNotMatch(text, /[\u2013\u2014]/, "no en or em dashes");
  }
  for (const [cmd, line] of [["audit", "  align audit --spend [--window 7d]"], ["mission", "  align mission enable|disable|status"], ["handoff", "  align handoff [<mission id>|<folder>]"], ["clean", "  align clean --preview"], ["focus", "  align focus list | set"]] as const) {
    assert.ok(commandHelp(cmd).startsWith(line), cmd);
    assert.notEqual(commandHelp(cmd), HELP, `${cmd} has its own lines`);
    const r = await run(h.env, cmd, ...(cmd === "audit" ? ["--spend"] : []), "--help");
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.startsWith(line), `${cmd} --help: ${r.stdout}`);
  }
  assert.equal(fs.existsSync(path.join(h.home, ".align")), false);
});

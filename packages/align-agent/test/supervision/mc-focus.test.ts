// align focus: set, list and clear focus targets, the usage errors, and the audit's drift lines. All repos, folders,
// sessions, models and spend rows in this file are SYNTHETIC; the disk figures come from a fake statfs.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openDbReadOnly, type Db } from "../../src/supervision/db/open.ts";
import { FOCUS_TARGETS_TOO_HIGH, readFocusTargets, setFocusTargets } from "../../src/supervision/engine/attribution.ts";
import { renderAuditText, runAudit } from "../../src/supervision/engine/audit.ts";
import { rebuildRollups } from "../../src/supervision/engine/rollup.ts";
import { focusCommand } from "../../src/supervision/focus-cli.ts";
import { platformAdapter } from "../../src/supervision/platform/os.ts";
import { seedSession } from "./mc-support/fixtures.ts";
import { assertNoShimRun, mcChildEnv } from "./mc-support/no-network.ts";
import { tmpDb, tmpHome } from "./helpers.ts";

const NOW = Date.parse("2026-11-20T10:00:00.000Z");

function io() {
  const o = { out: "", err: "" };
  return { o, io: { out: (s: string) => void (o.out += s), err: (s: string) => void (o.err += s) } };
}

async function run(home: string, ...argv: string[]) {
  const { o, io: sink } = io();
  const code = await focusCommand(argv, { ALIGN_HOME: home }, { io: sink, now: () => NOW });
  return { code, ...o };
}

test("align focus: set, list and clear round trip, written through setFocusTargets", async () => {
  const { db, home } = tmpDb();
  db.close();
  let r = await run(home, "list");
  assert.equal(r.code, 0);
  assert.match(r.out, /No focus targets set/);

  r = await run(home, "set", "code/repo-a", "60");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Target set: code\/repo-a 60%\. Targets now add up to 60%\./);
  r = await run(home, "set", "temp/verifier", "25%");
  assert.equal(r.code, 0, r.err);
  r = await run(home, "set", "code/repo-a", "70");
  assert.equal(r.code, 0, "setting a key again replaces its target");

  r = await run(home, "list");
  assert.equal(r.code, 0);
  assert.match(r.out, /code\/repo-a\s+70%/);
  assert.match(r.out, /temp\/verifier\s+25%/);
  assert.match(r.out, /Total\s+95%/);

  const ro = openDbReadOnly(path.join(home, "align.db"))!;
  assert.deepEqual(readFocusTargets(ro), [{ match: "code/repo-a", share: 70 }, { match: "temp/verifier", share: 25 }]);
  const row = ro.prepare("SELECT focus_targets_json, updated_at FROM fleet_state WHERE id = 1").get() as { focus_targets_json: string; updated_at: number };
  assert.deepEqual(JSON.parse(row.focus_targets_json), [{ match: "code/repo-a", share: 70 }, { match: "temp/verifier", share: 25 }]);
  assert.equal(row.updated_at, NOW);
  ro.close();

  r = await run(home, "clear", "temp/verifier");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Target cleared: temp\/verifier\. Targets now add up to 70%\./);
  r = await run(home, "clear", "temp/verifier");
  assert.equal(r.code, 1, "clearing a key with no target is an error");
  assert.match(r.err, /No focus target named temp\/verifier/);
  r = await run(home, "clear", "code/repo-a");
  assert.equal(r.code, 0);
  const ro2 = openDbReadOnly(path.join(home, "align.db"))!;
  assert.deepEqual(readFocusTargets(ro2), []);
  assert.equal((ro2.prepare("SELECT focus_targets_json AS v FROM fleet_state WHERE id = 1").get() as { v: string | null }).v, null);
  ro2.close();
});

test("align focus: a key longer than 60 characters is listed in full, and the listed text clears it", async () => {
  const { db, home } = tmpDb();
  db.close();
  const key = `code/${"synthetic-long-repository-name-".repeat(3)}x`.slice(0, 118);
  assert.ok(key.length > 60 && key.length <= 120, String(key.length));
  let r = await run(home, "set", key, "30");
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.startsWith(`Target set: ${key} 30%.`), r.out);
  r = await run(home, "list");
  assert.equal(r.code, 0);
  const line = r.out.split("\n").find((l) => l.trimEnd().endsWith("30%"));
  assert.ok(line, r.out);
  const shown = line!.trim().replace(/\s+30%$/, "");
  assert.equal(shown, key, "the stored key is printed whole, not cut to a 60-character label");
  r = await run(home, "clear", shown);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.startsWith(`Target cleared: ${key}.`), r.out);
  const ro = openDbReadOnly(path.join(home, "align.db"))!;
  assert.deepEqual(readFocusTargets(ro), []);
  ro.close();
});

test("align focus: a sum over 100% exits 2 with the exact sentence and stores nothing", async () => {
  const { db, home } = tmpDb();
  db.close();
  assert.equal((await run(home, "set", "code/repo-a", "60")).code, 0);
  const r = await run(home, "set", "code/repo-b", "41");
  assert.equal(r.code, 2);
  assert.ok(r.err.startsWith(`${FOCUS_TARGETS_TOO_HIGH}\n`), r.err);
  assert.equal(FOCUS_TARGETS_TOO_HIGH, "Targets add up to more than 100%.");
  const ro = openDbReadOnly(path.join(home, "align.db"))!;
  assert.deepEqual(readFocusTargets(ro), [{ match: "code/repo-a", share: 60 }]);
  ro.close();
  assert.equal((await run(home, "set", "code/repo-b", "40")).code, 0, "exactly 100% is allowed");
});

test("align focus: usage errors exit 2", async () => {
  const { db, home } = tmpDb();
  db.close();
  const long = "a".repeat(121);
  for (const argv of [
    ["set", long, "10"],
    ["set", "code/repo-a", "0"],
    ["set", "code/repo-a", "101"],
    ["set", "code/repo-a", "12.5"],
    ["set", "code/repo-a", "ten"],
    ["set", "code/repo-a"],
    ["set", "", "10"],
    ["set", "code/\u0007repo", "10"],
    ["clear"],
    ["list", "extra"],
    ["bogus"],
    [],
  ]) {
    const r = await run(home, ...argv);
    assert.equal(r.code, 2, `${JSON.stringify(argv)} -> ${r.code}`);
    assert.match(r.err, /usage: align focus/);
  }
  assert.equal((await run(home, "set", "a".repeat(120), "10")).code, 0, "120 characters is allowed");
  assert.equal((await run(home, "set", "code/repo-a", "100")).code, 2, "100 on top of 10 is over 100%");
  const help = await run(home, "--help");
  assert.equal(help.code, 0);
  assert.match(help.out, /usage: align focus list \| set <focus key> <percent> \| clear <focus key>/);
});

test("align focus: a missing ledger is not created; list says none, set exits 1", async () => {
  const home = path.join(tmpHome(), ".align");
  const l = await run(home, "list");
  assert.equal(l.code, 0);
  assert.match(l.out, /No focus targets set/);
  const s = await run(home, "set", "code/repo-a", "60");
  assert.equal(s.code, 1);
  assert.match(s.err, /No Align ledger yet at .*align supervise up/);
  assert.doesNotMatch(s.err, /Run align install/);
  assert.equal(fs.existsSync(path.join(home, "align.db")), false);
});

test("setFocusTargets validates; readFocusTargets tolerates a ledger without fleet_state and bad stored values", () => {
  const { db } = tmpDb();
  assert.throws(() => setFocusTargets(db, [{ match: "a", share: 60 }, { match: "b", share: 41 }], NOW), /more than 100%/);
  assert.throws(() => setFocusTargets(db, [{ match: "a", share: 10 }, { match: "a", share: 10 }], NOW), /listed twice/);
  assert.throws(() => setFocusTargets(db, [{ match: "a", share: 1.5 }], NOW), /whole number/);
  db.prepare("UPDATE fleet_state SET focus_targets_json = ? WHERE id = 1").run('[{"match":"ok","share":5},{"match":3},"x",{"match":"neg","share":-1}]');
  assert.deepEqual(readFocusTargets(db), [{ match: "ok", share: 5 }]);
  db.prepare("UPDATE fleet_state SET focus_targets_json = 'not json' WHERE id = 1").run();
  assert.deepEqual(readFocusTargets(db), []);
  db.exec("DROP TABLE fleet_state");
  assert.deepEqual(readFocusTargets(db), [], "a v13 ledger has no fleet_state");
  db.close();
  const raw = new DatabaseSync(":memory:");
  assert.deepEqual(readFocusTargets(raw as unknown as Db), []);
  raw.close();
});

test("a stored target that set would refuse (a fractional share, a padded, long or control-character key) is left out of list, the audit and the next set", async () => {
  // fleet_state.focus_targets_json has no CHECK, so a hand-edited ledger can hold anything. Before readFocusTargets used
  // setFocusTargets' rules, list showed "33.5%" and every later set failed with an error about the stored entry.
  const { db, home } = tmpDb();
  const stored = [
    { match: "code/repo-a", share: 33.5 },
    { match: " code/padded ", share: 5 },
    { match: `code/${"x".repeat(130)}`, share: 5 },
    { match: "code/esc\u001b[2Jkey", share: 5 },
    { match: "code/kept", share: 20 },
  ];
  db.prepare("UPDATE fleet_state SET focus_targets_json = ? WHERE id = 1").run(JSON.stringify(stored));
  assert.deepEqual(readFocusTargets(db), [{ match: "code/kept", share: 20 }]);
  db.close();

  let r = await run(home, "list");
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /33\.5|repo-a|padded|esc/);
  assert.match(r.out, /code\/kept\s+20%/);

  r = await run(home, "set", "code/repo-b", "10");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Target set: code\/repo-b 10%\. Targets now add up to 30%\./);
  const ro = openDbReadOnly(path.join(home, "align.db"))!;
  try {
    const v = (ro.prepare("SELECT focus_targets_json AS v FROM fleet_state WHERE id = 1").get() as { v: string }).v;
    assert.deepEqual(JSON.parse(v), [{ match: "code/kept", share: 20 }, { match: "code/repo-b", share: 10 }], "the next set writes the list back clean");
  } finally {
    ro.close();
  }
});

test("a key copied from the text audit matches a folder whose name has an en dash: the text prints hyphens, and targets compare that way", async () => {
  const { db, home } = tmpDb();
  const pa = platformAdapter({ platform: "darwin", env: {}, homedir: () => "/syn/home", tmpdir: () => "/syn/tmp", realpath: (p) => p, statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) });
  const sid = String(seedSession(db, { repo_root: "/syn/code/notes\u2013draft", cwd: "/syn/code/notes\u2013draft", workstream_id: "notes-draft@main" }).session_id);
  db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, cost_micros, pricing_basis)
              VALUES ('synthetic:dash-1', ?, ?, 'claude-code', 'anthropic', 'claude-sonnet-5-5', 'main', 3000000, 'estimated')`).run(NOW - 3_600_000, sid);
  rebuildRollups(db);
  db.close();
  const dbFile = path.join(home, "align.db");
  const audit = async () => {
    const ro = openDbReadOnly(dbFile)!;
    try {
      return await runAudit({ window: "7d", now: NOW }, { db: ro, dbFile, pricesFile: "", roots: { claudeDir: "/syn/none/.claude", codexHome: "/syn/none/.codex", geminiDir: "/syn/none/.gemini", manifests: new Map() }, platform: pa, readTranscripts: false });
    } finally {
      ro.close();
    }
  };
  const before = renderAuditText(await audit());
  const printed = before.split("\n").find((l) => l.includes("notes-draft"))!.trim().split(/\s+/)[0];
  assert.equal(printed, "code/notes-draft", "the text prints the en dash as a hyphen");

  assert.equal((await run(home, "set", printed, "40")).code, 0);
  const report = await audit();
  assert.equal(report.focus.length, 1, `one row, no separate empty row for the target: ${JSON.stringify(report.focus)}`);
  assert.equal(report.focus[0].key, "code/notes\u2013draft");
  assert.equal(report.focus[0].target_pct, 40);
  assert.equal(report.focus[0].drift_pct, 60);
  assert.match(renderAuditText(report), /code\/notes-draft .*target 40%, 60\.0 points over/);

  // The stored key with the en dash and the printed one name one target: set replaces it, clear finds it.
  assert.equal((await run(home, "set", "code/notes\u2013draft", "50")).code, 0);
  const ro = openDbReadOnly(dbFile)!;
  try {
    assert.deepEqual(readFocusTargets(ro), [{ match: "code/notes\u2013draft", share: 50 }]);
  } finally {
    ro.close();
  }
  assert.equal((await run(home, "clear", "code/notes-draft")).code, 0);
  assert.throws(() => setFocusTargets(new DatabaseSync(":memory:") as unknown as Db, [{ match: "a-b", share: 10 }, { match: "a\u2013b", share: 10 }], NOW), /listed twice/);
});

test("the audit shows a drift line only for keys with a target, and none without targets", async () => {
  const { db, home } = tmpDb();
  const pa = platformAdapter({ platform: "darwin", env: {}, homedir: () => "/syn/home", tmpdir: () => "/syn/tmp", realpath: (p) => p, statfs: () => ({ bsize: 4096, blocks: 100_000_000, bavail: 50_000_000 }) });
  const a = String(seedSession(db, { repo_root: "/syn/code/repo-a", cwd: "/syn/code/repo-a", workstream_id: "repo-a@main" }).session_id);
  const b = String(seedSession(db, { repo_root: "/syn/code/repo-b", cwd: "/syn/code/repo-b", workstream_id: "repo-b@main" }).session_id);
  let n = 0;
  const spend = (sid: string, micros: number) =>
    db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, cost_micros, pricing_basis)
                VALUES (?, ?, ?, 'claude-code', 'anthropic', 'claude-sonnet-5-5', 'main', ?, 'estimated')`).run(`synthetic:focus-${++n}`, NOW - 3_600_000, sid, micros);
  spend(a, 3_000_000);
  spend(b, 1_000_000);
  rebuildRollups(db);
  db.close();
  const dbFile = path.join(home, "align.db");
  const audit = async () => {
    const ro = openDbReadOnly(dbFile)!;
    try {
      return await runAudit({ window: "7d", now: NOW }, { db: ro, dbFile, pricesFile: "", roots: { claudeDir: "/syn/none/.claude", codexHome: "/syn/none/.codex", geminiDir: "/syn/none/.gemini", manifests: new Map() }, platform: pa, readTranscripts: false });
    } finally {
      ro.close();
    }
  };
  let report = await audit();
  let text = renderAuditText(report);
  assert.doesNotMatch(text, /target \d+%/);
  assert.match(text, /No focus targets set/);
  assert.ok(report.focus.every((f) => f.target_pct === null && f.drift_pct === null));

  assert.equal((await run(home, "set", "code/repo-a", "60")).code, 0);
  report = await audit();
  text = renderAuditText(report);
  const lines = text.split("\n");
  const repoA = lines.find((l) => l.includes("code/repo-a"))!;
  const repoB = lines.find((l) => l.includes("code/repo-b"))!;
  assert.match(repoA, /target 60%, 15\.0 points over/);
  assert.doesNotMatch(repoB, /target/);
  assert.equal(lines.filter((l) => /target \d+%/.test(l)).length, 1);
  const rowA = report.focus.find((f) => f.key === "code/repo-a")!;
  assert.equal(rowA.target_pct, 60);
  assert.equal(rowA.drift_pct, 15);
});

test("routed: node src/cli.ts focus list reads the supervision home's targets and never creates the workspace home", async () => {
  const { db, home } = tmpDb();
  db.close();
  assert.equal((await run(home, "set", "code/repo-a", "60")).code, 0);
  const person = tmpHome();
  const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const env = mcChildEnv({ ...process.env, HOME: person, ALIGN_HOME: path.join(person, ".align"), ALIGN_SUPERVISION_HOME: home, ALIGN_ALLOW_UNSUPPORTED_NODE: "1" });
  const r = spawnSync(process.execPath, [path.join(pkg, "src", "cli.ts"), "focus", "list"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /code\/repo-a/);
  assert.match(r.stdout, /60%/);
  assert.equal(fs.existsSync(path.join(person, ".align")), false);
  const bad = spawnSync(process.execPath, [path.join(pkg, "src", "cli.ts"), "focus", "set", "code/repo-a", "101"], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(bad.status, 2, bad.stderr);
  assertNoShimRun();
});

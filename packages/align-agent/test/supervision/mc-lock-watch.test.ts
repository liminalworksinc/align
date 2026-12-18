// The lock watch (engine/lock-watch.ts, PLAN PR 3 task 2a, D33): the key pin, the lock snapshot that puts back rows
// another program deleted or changed, the call and its pauses, and the ledger file identity. Every repo, session,
// mission and key in this file is SYNTHETIC: temporary supervision homes, ses_synthetic_* sessions, and throwaway
// software keys from the test helper double (v3-support/software-helper.ts), so no approval window opens and no real
// key is read. "Another program" is a second node:sqlite connection on the temporary ledger.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { anyVerifier, approvalsHome, confirmationCovers, recordConfirmation, relaxWhat, REVOKED_PREFIX, v3ApprovalPort, v3ProofVerifier, type ConfirmedRelax, type ConfirmRefusal, type ProofVerifier, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import { newTokenKey, remoteVerifier } from "../../src/supervision/remote/tokens.ts";
import { callOn, pauseAll, readFleet } from "../../src/supervision/engine/fleet.ts";
import {
  KEY_CHANGED_TEXT, LEDGER_REPLACED_TEXT, LOCK_RESTORED_TEXT, lockWatchStale, pinFile, readPinFile, reconcileLocks, startLockWatch, type LockWatch,
} from "../../src/supervision/engine/lock-watch.ts";
import { latchFile } from "../../src/supervision/engine/mailbox.ts";
import { dispatchTick } from "../../src/supervision/engine/dispatch.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { checkModes, liveModes, passUntil, planModeRelax, revokePass, setMode, type Capability, type ModeRow, type Targets } from "../../src/supervision/engine/modes.ts";
import { pruneMissionControl } from "../../src/supervision/engine/compactor.ts";
import { applyRelaxAction, relaxRequestFor, type RelaxAction } from "../../src/supervision/engine/relax.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { lockMirrorPresent } from "../../src/supervision/lock-refusal.ts";
import { LOCKED_OBSERVATION_TIMEOUT_MS, OBSERVATION_TIMEOUT_MS, observationTimeout } from "../../src/supervision/workspace-hook.ts";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";
import { MC_T0, fakeClock, seedEvent, seedMission, seedSession, type FakeClock } from "./mc-support/fixtures.ts";
import { softwareHelper, type SoftwareHelper } from "./v3-support/software-helper.ts";
import { mcChildEnv } from "./mc-support/no-network.ts";
import { tmpDb } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SES = "ses_synthetic_watch_1";
const REPO = "/synthetic/relay-refactor";
const MISSION = "ms_0000aaaa0000aaaa";
const posixOnly = { skip: process.platform === "win32" ? "file identity and modes need a POSIX file system" : false };

test.afterEach(() => setGuardVerifier(null));

interface World {
  db: Db;
  home: string;
  env: NodeJS.ProcessEnv;
  file: string;
  clock: FakeClock;
  helper: SoftwareHelper;
  base: ProofVerifier & { close(): void };
  watch: LockWatch;
  lines: string[];
  done(): void;
}

function approved(answer: ConfirmedRelax | { readonly refused: ConfirmRefusal }): ConfirmedRelax {
  assert.ok(!("refused" in answer), `refused: ${JSON.stringify(answer)}`);
  return answer;
}

/** A person's signature for `req` from `helper`'s key (the first one also sets the key up in approvals/). */
async function sign(w: Pick<World, "env" | "clock">, helper: SoftwareHelper, req: RelaxRequest): Promise<ConfirmedRelax> {
  return approved(await v3ApprovalPort(w.env, { helper, now: w.clock.now, platform: "darwin" }).confirm(req));
}

const passRequest = (until: number): RelaxRequest => ({
  kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id: MISSION, until }), statement: "Let agents work on relay-refactor without asking for a while?",
});

/**
 * A supervision home whose approval key is set up, then align-d's lock watch over its ledger (no timer: the test calls
 * reconcile), with the guard using the watch's pinned verifier as startDaemon sets it. `before` runs before the watch
 * starts, on a second connection, the way the CLI writes a person's lock.
 */
async function world(before?: (cli: Db, now: number) => void): Promise<World> {
  const { db, home } = tmpDb();
  const env: NodeJS.ProcessEnv = { HOME: path.dirname(home), ALIGN_HOME: home };
  const clock = fakeClock();
  const helper = softwareHelper(clock.now);
  // The first relaxing command sets up the key (the pass itself is not recorded here), and an earlier run of align-d
  // pinned it (approvals/pin.json), so this start raises no key set up notice.
  await sign({ env, clock }, helper, passRequest(MC_T0 + HOUR));
  fs.writeFileSync(pinFile(home), `${JSON.stringify({ v: 1, device_id: helper.deviceId, pinned_at: clock.now() })}\n`, { mode: 0o600 });
  const file = path.join(home, "align.db");
  if (before) cli(file, (c) => before(c, clock.now()));
  const base = v3ProofVerifier(home, { now: clock.now });
  const lines: string[] = [];
  const watch = startLockWatch({ db, home, base, intervalMs: null, now: clock.now, log: (l) => void lines.push(l) });
  setGuardVerifier(watch.verifier);
  return {
    db, home, env, file, clock, helper, base, watch, lines,
    done() {
      watch.stop();
      base.close();
      db.close();
    },
  };
}

/** Run `fn` on a second connection to the ledger (the CLI, or another program), then close it. */
function cli<T>(file: string, fn: (c: Db) => T): T {
  const c = openDb(file);
  try {
    return fn(c);
  } finally {
    c.close();
  }
}

/** Raw SQL from another program, through plain node:sqlite. */
function outside(file: string, sql: string, ...args: (string | number | null)[]): void {
  const c = new DatabaseSync(file);
  try {
    c.prepare(sql).run(...args);
  } finally {
    c.close();
  }
}

function personMode(c: Db, now: number, o: { scope?: ModeRow["scope"]; target_id?: string; mode?: "design_only" | "draft_only" | "gated"; expires_at?: number | null; platform?: NodeJS.Platform } = {}): ModeRow {
  return setMode(c, {
    scope: o.scope ?? "session", target_id: o.target_id ?? SES, mode: o.mode ?? "design_only", allow_docs: false, protect_main: true, expires_at: o.expires_at ?? null,
    reason: "Synthetic design review week.", set_by: "human_cli",
  }, now, o.platform ?? "linux");
}

const modeRow = (db: Db, id: string) => {
  const r = db.prepare("SELECT * FROM scope_modes WHERE mode_id = ?").get(id);
  return r ? { ...r } : null;
};
const boundaryRow = (db: Db, id: string) => {
  const r = db.prepare("SELECT * FROM permanent_boundaries WHERE boundary_id = ?").get(id);
  return r ? { ...r } : null;
};
// One row per notice (its terminal row): the lock watch names no channel, so the severity picks them (PR 5).
const watchNotes = (db: Db) =>
  db.prepare("SELECT dedupe_key, severity, body FROM notifications WHERE dedupe_key LIKE 'lock_watch:%' AND channel = 'terminal' ORDER BY created_at, dedupe_key").all().map((r) => ({ ...r }));

/** The person ends a lock through the relax path from another process (the CLI's own connection and verifier). */
async function relaxFromCli(w: World, signer: SoftwareHelper, a: (c: Db, v: ProofVerifier) => RelaxAction): Promise<string> {
  const v = v3ProofVerifier(w.home, { now: w.clock.now });
  const c = openDb(w.file);
  try {
    const action = a(c, v);
    const now = w.clock.now();
    const req = relaxRequestFor(c, action, now);
    const hc = recordConfirmation(c, req, await sign(w, signer, req), "human_cli", null, v, now);
    const r = applyRelaxAction(c, w.home, v, action, { confirmation_id: hc, actor: "human_cli", via: null }, now);
    assert.equal(r.ok, true, JSON.stringify(r));
    return hc;
  } finally {
    c.close();
    v.close();
  }
}

const endModeAction = (target_id = SES) => (c: Db, v: ProofVerifier): RelaxAction => {
  const plan = planModeRelax(c, v, { scope: "session", target_id }, "off", { allow_docs: false, protect_main: true, expires_at: null }, MC_T0);
  assert.ok(plan, "a plan to end the lock");
  return { kind: "mode_relax", plan };
};

/** A PreToolUse Edit from a synthetic Claude Code session, as align-d parses it. */
function editCall(session_id = SES, n = 1) {
  return parseHookInput("claude", "PreToolUse", {
    session_id, cwd: REPO, tool_name: "Edit", tool_input: { file_path: `${REPO}/src/relay.ts`, old_string: "a", new_string: "b" }, tool_use_id: `call_synthetic_edit_${n}`,
  }, new Map())!;
}

test("a person's design_only row deleted by another program is back within one reconcile, and the next Edit is still denied", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now)));
  try {
    assert.ok(row);
    const id = (row as ModeRow).mode_id;
    const stored = modeRow(w.db, id);
    // The snapshot took the row at start.
    assert.deepEqual(w.watch.reconcile(), { read: false, restored: [], left: [], joined: 0, notified: [] }, "nothing changed since start");
    let out = handleHook(w.db, w.home, editCall(SES, 1), w.clock.now(), true, null, false, true, true);
    assert.equal(out.exit_code, 2, "denied while the lock is in place");

    // Another program deletes it. The guard's step 0 sees PRAGMA data_version move and reconciles before it reads.
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", id);
    assert.equal(lockWatchStale(w.db, Number((w.db.prepare("SELECT data_version AS v FROM pragma_data_version").get() as { v: number }).v)), true);
    w.clock.advance(1_000);
    out = handleHook(w.db, w.home, editCall(SES, 2), w.clock.now(), true, null, false, true, true);
    assert.equal(out.exit_code, 2, "the next Edit is still denied");
    assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /design only/);
    assert.deepEqual(modeRow(w.db, id), stored, "written back exactly as it was stored");
    assert.deepEqual(watchNotes(w.db), [{ dedupe_key: "lock_watch:lock_restored", severity: "high", body: LOCK_RESTORED_TEXT }]);
    assert.equal(w.lines.length, 1);
    assert.match(w.lines[0], new RegExp(`^Align: a lock was removed or changed outside Align and was put back \\(${id}\\)\\.$`));
    // The lock mirror follows.
    assert.ok(fs.existsSync(path.join(w.home, "mission-locks.json")));

    // Once per change: nothing more until something else changes.
    assert.deepEqual(w.watch.reconcile(), { read: false, restored: [], left: [], joined: 0, notified: [] });
    assert.equal(watchNotes(w.db).length, 1);
    assert.equal(w.lines.length, 1);

    // A second deletion, put back by the next timer reconcile; its notification waits out the 10-minute cooldown.
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", id);
    const again = w.watch.reconcile();
    assert.deepEqual(again.restored, [id]);
    assert.deepEqual(again.notified, [], "within the cooldown the same notice is not queued twice");
    assert.equal(w.lines.length, 2);
    w.clock.advance(11 * MIN);
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", id);
    const third = w.watch.reconcile();
    assert.deepEqual(third.restored, [id]);
    assert.deepEqual(third.notified, ["lock_watch:lock_restored"]);
    assert.equal(watchNotes(w.db).length, 2);
    assert.deepEqual(modeRow(w.db, id), stored);
  } finally {
    w.done();
  }
});

test("an in-place UPDATE from design_only to gated, or of any lock column, is put back", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now)));
  try {
    const id = (row as unknown as ModeRow).mode_id;
    const stored = modeRow(w.db, id);
    outside(w.file, "UPDATE scope_modes SET mode = 'gated' WHERE mode_id = ?", id);
    let r = w.watch.reconcile();
    assert.deepEqual(r.restored, [id]);
    assert.deepEqual(r.notified, ["lock_watch:lock_restored"]);
    assert.deepEqual(modeRow(w.db, id), stored);
    for (const sql of [
      "UPDATE scope_modes SET target_id = 'ses_synthetic_elsewhere' WHERE mode_id = ?",
      "UPDATE scope_modes SET expires_at = 1 WHERE mode_id = ?",
      "UPDATE scope_modes SET allow_docs = 1, protect_main = 0 WHERE mode_id = ?",
      "UPDATE scope_modes SET active = 0, ended_at = 1, ended_by = 'human_cli' WHERE mode_id = ?",
    ]) {
      outside(w.file, sql, id);
      r = w.watch.reconcile();
      assert.deepEqual(r.restored, [id], sql);
      assert.deepEqual(modeRow(w.db, id), stored, sql);
    }
    assert.equal(watchNotes(w.db).length, 1, "one notification within the cooldown");
  } finally {
    w.done();
  }
});

test("a row ended with a proof that verifies leaves the snapshot; one ended with a forged or borrowed proof id is put back", async () => {
  let a: ModeRow | null = null;
  let b: ModeRow | null = null;
  const w = await world((c, now) => {
    a = personMode(c, now);
    b = personMode(c, now, { target_id: "ses_synthetic_watch_2" });
  });
  try {
    const idA = (a as unknown as ModeRow).mode_id;
    const idB = (b as unknown as ModeRow).mode_id;
    // The person ends A through the relax path in the CLI: the proof verifies against the pinned key, so A leaves.
    const hc = await relaxFromCli(w, w.helper, endModeAction(SES));
    const r = w.watch.reconcile();
    assert.deepEqual(r.left, [idA]);
    assert.deepEqual(r.restored, []);
    assert.deepEqual({ ...(w.db.prepare("SELECT active, ended_proof_id FROM scope_modes WHERE mode_id = ?").get(idA) as object) }, { active: 0, ended_proof_id: hc });
    // Once out of the snapshot, nothing about A is put back.
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", idA);
    assert.deepEqual(w.watch.reconcile().restored, []);

    // B ended with an id that names nothing, then with the id of a real confirmation for another change.
    const storedB = modeRow(w.db, idB);
    outside(w.file, "UPDATE scope_modes SET active = 0, ended_at = ?, ended_by = 'human_cli', ended_proof_id = 'hc_0000000000000000' WHERE mode_id = ?", w.clock.now(), idB);
    assert.deepEqual(w.watch.reconcile().restored, [idB]);
    assert.deepEqual(modeRow(w.db, idB), storedB);
    outside(w.file, "UPDATE scope_modes SET active = 0, ended_at = ?, ended_by = 'human_cli', ended_proof_id = ? WHERE mode_id = ?", w.clock.now(), hc, idB);
    assert.deepEqual(w.watch.reconcile().restored, [idB], "A's proof does not end B");
    assert.deepEqual(modeRow(w.db, idB), storedB);
  } finally {
    w.done();
  }
});

test("a win32 row that reaches its own end time leaves the snapshot and is not put back", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now, { expires_at: now + HOUR, platform: "win32" })));
  try {
    const id = (row as unknown as ModeRow).mode_id;
    const end = (row as unknown as ModeRow).expires_at as number;
    // Before its end a deletion is put back.
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", id);
    assert.deepEqual(w.watch.reconcile().restored, [id]);
    // At its end it leaves, unchanged, and a later deletion is left alone.
    w.clock.set(end);
    const r = w.watch.reconcile(end);
    assert.deepEqual(r.left, [id]);
    assert.deepEqual(r.restored, []);
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", id);
    assert.deepEqual(w.watch.reconcile(end + MIN).restored, []);
    assert.equal(modeRow(w.db, id), null);
  } finally {
    w.done();
  }
});

test("a lock that reaches its end time leaves the lock mirror at the next tick, so the hook clients stop treating the home as locked", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now, { mode: "draft_only", expires_at: now + HOUR })));
  try {
    const id = (row as unknown as ModeRow).mode_id;
    const end = (row as unknown as ModeRow).expires_at as number;
    const mirror = path.join(w.home, "mission-locks.json");
    writeLockMirror(w.db, w.home, w.watch.verifier, w.clock.now());
    w.watch.reconcile(w.clock.now() + 1);
    assert.equal(lockMirrorPresent(w.home, w.clock.now() + 1), true);
    // The mirror says when its last lock ends: past that, a client reads the home as unlocked even before a rewrite
    // (Windows has no align-d to remove it).
    assert.equal(JSON.parse(fs.readFileSync(mirror, "utf8")).live_until, end);
    assert.equal(lockMirrorPresent(w.home, end), false);
    // At the end time the watch drops the row and rewrites the mirror: nothing is live, so the file is removed.
    w.clock.set(end);
    const r = w.watch.reconcile(end);
    assert.deepEqual(r.left, [id]);
    assert.equal(fs.existsSync(mirror), false, "the mirror outlived its last lock");
    assert.equal(lockMirrorPresent(w.home), false);
    assert.equal(observationTimeout(true, w.home), OBSERVATION_TIMEOUT_MS);
    // A lock with no end time keeps the mirror live whatever the time; so does a mirror whose first bytes give no end.
    cli(w.file, (c) => personMode(c, end + MIN, { target_id: "ses_synthetic_watch_2" }));
    writeLockMirror(w.db, w.home, w.watch.verifier, end + MIN);
    assert.equal(JSON.parse(fs.readFileSync(mirror, "utf8")).live_until, null);
    assert.equal(lockMirrorPresent(w.home, end + DAY), true);
    assert.equal(observationTimeout(true, w.home), LOCKED_OBSERVATION_TIMEOUT_MS);
    fs.writeFileSync(mirror, JSON.stringify({ v: 1, written_at: end, boundaries: [], modes: [], passes: [], call: { on_a_call: true, since: end } }), { mode: 0o600 });
    assert.equal(lockMirrorPresent(w.home, end + DAY), true);
  } finally {
    w.done();
  }
});

test("a lock another process added whose own mirror write failed is written to the mirror at the next reconcile", async () => {
  const w = await world();
  try {
    const mirror = path.join(w.home, "mission-locks.json");
    writeLockMirror(w.db, w.home, w.watch.verifier, w.clock.now());
    assert.equal(fs.existsSync(mirror), false, "nothing is live yet");
    w.watch.reconcile(w.clock.now());
    // The CLI commits a person's lock on its own connection; its mirror write fails (EACCES, ENOSPC), so it says the
    // service enforces the change and moves on.
    // (No end time: observationTimeout reads the mirror against the wall clock, and the fake clock is in the past.)
    cli(w.file, (c) => personMode(c, w.clock.now(), { mode: "design_only", expires_at: null }));
    assert.equal(writeLockMirror(w.db, w.home, w.watch.verifier, w.clock.now(), { write: () => { throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" }); } }), false);
    assert.equal(lockMirrorPresent(w.home), false);
    assert.equal(observationTimeout(true, w.home), OBSERVATION_TIMEOUT_MS);
    // align-d's watch sees the new row join and writes the mirror, so the hooks wait the locked time and check offline.
    w.clock.advance(1_000);
    const r = w.watch.reconcile(w.clock.now());
    assert.equal(r.read, true);
    assert.equal(r.joined, 1);
    assert.equal(lockMirrorPresent(w.home, w.clock.now()), true);
    assert.equal(JSON.parse(fs.readFileSync(mirror, "utf8")).live_until, null);
    assert.equal(JSON.parse(fs.readFileSync(mirror, "utf8")).modes.length, 1);
    assert.equal(observationTimeout(true, w.home), LOCKED_OBSERVATION_TIMEOUT_MS);
  } finally {
    w.done();
  }
});

test("an ended unrestricted row written back to active by another program loosens nothing and is ended again", async () => {
  // The person's mission lock, wider than the session the unrestricted row is for.
  const w = await world((c, now) => void personMode(c, now, { scope: "mission", target_id: MISSION }));
  try {
    const t: Targets = { session_id: SES, mission_id: MISSION, workstream_id: "relay-refactor@main", repo_root: null, repo_key: null };
    const editCode = () => checkModes(w.db, w.watch.verifier, t, new Set<Capability>(["edit_code"]), w.clock.now()).decision;
    assert.equal(editCode(), "deny");
    // The person lets this session work without limits (no end time), then turns that off again.
    await relaxFromCli(w, w.helper, (c, v) => {
      const plan = planModeRelax(c, v, { scope: "session", target_id: SES }, "unrestricted", { allow_docs: false, protect_main: false, expires_at: null }, w.clock.now());
      assert.ok(plan);
      return { kind: "mode_relax", plan };
    });
    w.watch.reconcile();
    assert.equal(editCode(), "allow");
    const id = String((w.db.prepare("SELECT mode_id FROM scope_modes WHERE mode = 'unrestricted'").get() as { mode_id: string }).mode_id);
    const insertProof = String(modeRow(w.db, id)!.proof_id);
    w.clock.advance(MIN);
    await relaxFromCli(w, w.helper, endModeAction(SES));
    assert.deepEqual(w.watch.reconcile().restored, []);
    assert.equal(editCode(), "deny");
    const ended = modeRow(w.db, id);
    assert.equal(ended!.active, 0);
    const bound = () => (w.db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(insertProof) as { bound_to: string }).bound_to;
    assert.equal(bound(), `${REVOKED_PREFIX}${id}`, "ending it revoked the proof that inserted it");

    // Another program turns the ended row back on. Its insert proof no longer verifies for it, so it loosens nothing
    // even before the watch looks, and the watch ends it again with a high notice.
    const reactivate = "UPDATE scope_modes SET active = 1, ended_at = NULL, ended_by = NULL, ended_proof_id = NULL WHERE mode_id = ?";
    outside(w.file, reactivate, id);
    assert.equal(editCode(), "deny", "a revoked insert proof does not verify");
    const r = w.watch.reconcile();
    assert.deepEqual(r.restored, [id]);
    assert.deepEqual(r.notified, ["lock_watch:lock_restored"]);
    assert.deepEqual(modeRow(w.db, id), ended, "ended again exactly as it was");

    // The same with the proof's binding written back as well: the watch still ends it again, and marks the proof
    // revoked again (it saw that decision revoked, so no copy or write-back of it counts any more).
    w.clock.advance(MIN);
    outside(w.file, "UPDATE human_confirmations SET bound_to = ? WHERE confirmation_id = ?", id, insertProof);
    outside(w.file, reactivate, id);
    assert.deepEqual(w.watch.reconcile().restored, [`${REVOKED_PREFIX}${insertProof}`, id]);
    assert.equal(bound(), `${REVOKED_PREFIX}${id}`);
    assert.equal(editCode(), "deny");
    assert.deepEqual(modeRow(w.db, id), ended);
    // Thirty days later it is still ended.
    w.clock.advance(30 * 24 * HOUR);
    assert.equal(editCode(), "deny");
  } finally {
    w.done();
  }
});

test("turning off an unrestricted row that replaced a lock at the same target leaves that lock ended in the CLI, a fresh process, align-d and the mirror", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now)));
  let again: LockWatch | null = null;
  try {
    const id = (row as unknown as ModeRow).mode_id;
    const t: Targets = { session_id: SES, mission_id: null, workstream_id: null, repo_root: null, repo_key: null };
    const live = (db: Db, v: ProofVerifier) => liveModes(db, v, t, w.clock.now()).map((r) => `${r.mode}:${r.active}`);
    const editCode = (v: ProofVerifier = w.watch.verifier) => checkModes(w.db, v, t, new Set<Capability>(["edit_code"]), w.clock.now()).decision;
    const mirror = path.join(w.home, "mission-locks.json");
    const offOpts = { allow_docs: false, protect_main: true, expires_at: null };
    assert.equal(editCode(), "deny");

    // `align mode unrestricted` on the locked session: one proof ends the design_only row and inserts the unrestricted row.
    const p1 = await relaxFromCli(w, w.helper, (c, v) => {
      const plan = planModeRelax(c, v, { scope: "session", target_id: SES }, "unrestricted", { allow_docs: false, protect_main: false, expires_at: null }, w.clock.now());
      assert.ok(plan);
      assert.deepEqual(plan.end, [id]);
      return { kind: "mode_relax", plan };
    });
    w.watch.reconcile();
    assert.equal(modeRow(w.db, id)!.ended_proof_id, p1);
    assert.equal(editCode(), "allow");

    // `align mode off` on the same session, on one CLI connection that then reads its own result (and wrote the mirror).
    w.clock.advance(MIN);
    const v = v3ProofVerifier(w.home, { now: w.clock.now });
    const c = openDb(w.file);
    try {
      const action = endModeAction(SES)(c, v);
      const now = w.clock.now();
      const req = relaxRequestFor(c, action, now);
      const hc = recordConfirmation(c, req, await sign(w, w.helper, req), "human_cli", null, v, now);
      assert.equal(applyRelaxAction(c, w.home, v, action, { confirmation_id: hc, actor: "human_cli", via: null }, now).ok, true);
      const insertProof = (c.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(p1) as { bound_to: string }).bound_to;
      assert.ok(insertProof.startsWith(REVOKED_PREFIX), "ending the unrestricted row revoked the proof that inserted it");
      assert.deepEqual(live(c, v), [], "the CLI that turned it off sees no lock");
      assert.equal(planModeRelax(c, v, { scope: "session", target_id: SES }, "off", offOpts, now), null);
    } finally {
      c.close();
      v.close();
    }
    assert.equal(fs.existsSync(mirror), false, "the mirror holds no lock");

    // A fresh CLI process agrees.
    cli(w.file, (fresh) => {
      const fv = v3ProofVerifier(w.home, { now: w.clock.now });
      try {
        assert.deepEqual(live(fresh, fv), []);
      } finally {
        fv.close();
      }
    });

    // align-d's lock watch loads the revoked decision; the design_only row still reads as ended there.
    w.watch.reconcile();
    assert.deepEqual(live(w.db, w.watch.verifier), []);
    assert.equal(editCode(), "allow");
    writeLockMirror(w.db, w.home, w.watch.verifier, w.clock.now());
    assert.equal(fs.existsSync(mirror), false, "align-d's mirror holds no lock either");

    // And after an align-d restart, which reloads every revoked decision from the ledger.
    w.watch.stop();
    again = startLockWatch({ db: w.db, home: w.home, base: w.base, intervalMs: null, now: w.clock.now, log: (l) => void w.lines.push(l) });
    again.reconcile();
    assert.deepEqual(live(w.db, again.verifier), []);
    assert.equal(editCode(again.verifier), "allow");
    assert.deepEqual(watchNotes(w.db), [], "nothing was put back");
  } finally {
    again?.stop();
    w.done();
  }
});

test("an ended row the watch kept after a key change and the prune removed at the end of its retention leaves; it is not put back", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now)));
  let again: LockWatch | null = null;
  try {
    const id = (row as unknown as ModeRow).mode_id;
    // Day 0: the person turns the lock off with key K1.
    await relaxFromCli(w, w.helper, endModeAction(SES));
    assert.deepEqual(w.watch.reconcile().left, [id]);
    const endedAt = Number(modeRow(w.db, id)!.ended_at);
    // Day 40: the person sets up a new key K2 and restarts align-d, which pins K2. The end proof names K1, so the ended
    // row holds again (B10 rule 6) and the new snapshot takes it.
    w.watch.stop();
    const k2 = softwareHelper(w.clock.now);
    outside(path.join(approvalsHome(w.home), "state.db"), "UPDATE v3_enrollment SET device_id = ?, public_key = ? WHERE revoked_at IS NULL", k2.deviceId, k2.publicKeyX963);
    w.clock.set(endedAt + 40 * DAY);
    again = startLockWatch({ db: w.db, home: w.home, base: w.base, intervalMs: null, now: w.clock.now, log: (l) => void w.lines.push(l) });
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = ?", id);
    assert.deepEqual(again.reconcile().restored, [id], "inside its retention the kept row is still put back");
    const restoredNotes = () => watchNotes(w.db).filter((n) => n.dedupe_key === "lock_watch:lock_restored").length;
    assert.equal(restoredNotes(), 1, "the deletion inside the retention raised the notice");

    // Day 91: align-d's sweep prunes it on align-d's own connection; the next outside write makes the watch look. The
    // same sweep fails and removes the day 40 notice, which nothing delivered in 51 days (PR 5 notification expiry).
    w.clock.set(endedAt + 91 * DAY);
    assert.equal(pruneMissionControl(w.db, w.clock.now()).scope_modes, 1);
    cli(w.file, (c) => personMode(c, w.clock.now(), { target_id: "ses_synthetic_watch_9" }));
    const r = again.reconcile();
    assert.deepEqual(r.restored, [], "a pruned row is not put back");
    assert.ok(r.left.includes(id));
    assert.equal(modeRow(w.db, id), null);
    assert.equal(restoredNotes(), 0, "only the deletion inside the retention raised the notice; the pruned row raises none");
    // And no loop: later sweeps and writes leave it gone.
    w.clock.advance(11 * MIN);
    pruneMissionControl(w.db, w.clock.now());
    outside(w.file, "DELETE FROM scope_modes WHERE mode_id = 'sm_0000000000000000'");
    cli(w.file, (c) => personMode(c, w.clock.now(), { target_id: "ses_synthetic_watch_10" }));
    assert.deepEqual(again.reconcile().restored, []);
    assert.equal(modeRow(w.db, id), null);
  } finally {
    again?.stop();
    w.done();
  }
});

test("a boundary deleted or weakened by another program is put back; one removed through the relax path leaves", async () => {
  let ids: string[] = [];
  const w = await world((c, now) => {
    ids = [
      addBoundary(c, "deny_destructive_shell", { protected_branches: ["release"] }, "block", "human_cli", now).boundary_id,
      addBoundary(c, "require_approval_external_send", {}, "approve", "human_cli", now).boundary_id,
    ];
  });
  try {
    const [shell, send] = ids;
    const stored = boundaryRow(w.db, shell);
    outside(w.file, "DELETE FROM permanent_boundaries WHERE boundary_id = ?", shell);
    assert.deepEqual(w.watch.reconcile().restored, [shell]);
    assert.deepEqual(boundaryRow(w.db, shell), stored);
    for (const sql of [
      "UPDATE permanent_boundaries SET enforcement = 'observe' WHERE boundary_id = ?",
      "UPDATE permanent_boundaries SET config_json = '{}' WHERE boundary_id = ?",
      "UPDATE permanent_boundaries SET active = 0, removed_at = 1, removed_by = 'human_cli', removed_proof_id = 'hc_0000000000000000' WHERE boundary_id = ?",
    ]) {
      outside(w.file, sql, shell);
      assert.deepEqual(w.watch.reconcile().restored, [shell], sql);
      assert.deepEqual(boundaryRow(w.db, shell), stored, sql);
    }
    await relaxFromCli(w, w.helper, () => ({ kind: "boundary_remove", boundary_id: send }));
    const r = w.watch.reconcile();
    assert.deepEqual(r.left, [send]);
    assert.deepEqual(r.restored, []);
  } finally {
    w.done();
  }
});

test("the call and its pauses: a call switched off with SQL, a shrunk list, or a resumed session with its latch file gone are put back", posixOnly, async () => {
  const w = await world();
  try {
    const now = w.clock.now();
    seedSession(w.db, { session_id: "ses_synthetic_call_a", last_active_at: now - MIN });
    seedEvent(w.db, { session_id: "ses_synthetic_call_a", ts: now - MIN, kind: "git", target: "git fetch origin", cmd_prefix: null, is_test: 0, is_verify: 0 });
    // The person starts the call from the CLI (another connection): the watch takes it in on its next reconcile.
    const call = cli(w.file, (c) => callOn(c, w.home, now, "human_cli"));
    assert.deepEqual(call.paused, ["ses_synthetic_call_a"]);
    assert.equal(w.watch.reconcile().joined, 1);
    const latch = latchFile(w.home, "ses_synthetic_call_a");
    assert.ok(fs.existsSync(latch));

    outside(w.file, "UPDATE fleet_state SET on_a_call = 0, on_a_call_since = NULL, paused_by_call_json = '[]' WHERE id = 1");
    let r = w.watch.reconcile();
    assert.ok(r.restored.includes("call"), JSON.stringify(r));
    assert.deepEqual(readFleet(w.db), { on_a_call: true, since: call.since, paused: ["ses_synthetic_call_a"] });

    // The session is resumed behind Align's back: status, latch row and latch file.
    outside(w.file, "UPDATE sessions SET status = 'active', pause_origin = NULL WHERE session_id = ?", "ses_synthetic_call_a");
    outside(w.file, "UPDATE latches SET paused = 0 WHERE session_id = ?", "ses_synthetic_call_a");
    fs.rmSync(latch);
    r = w.watch.reconcile();
    assert.deepEqual(r.restored, ["pause:ses_synthetic_call_a"]);
    assert.equal((w.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get("ses_synthetic_call_a") as { status: string }).status, "paused");
    assert.ok(fs.existsSync(latch), "the latch file is written again");

    // Only the latch file goes (no ledger write): still seen.
    fs.rmSync(latch);
    r = w.watch.reconcile();
    assert.deepEqual(r.restored, ["pause:ses_synthetic_call_a"]);
    assert.ok(fs.existsSync(latch));
  } finally {
    w.done();
  }
});

test("a worker pause-all holds that then trips its task budget leaves the pause-all snapshot: it is not put back, and resume-all leaves it paused", posixOnly, async () => {
  const w = await world();
  try {
    const now = w.clock.now();
    const ids = ["ses_synthetic_budget_a", "ses_synthetic_budget_b"];
    for (const id of ids) seedSession(w.db, { session_id: id, last_active_at: now - MIN });
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, now, "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    const state = (id: string) => ({ ...(w.db.prepare("SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?").get(id) as object) });
    // A worker Align spawned for the first session passes its budget; align-d's dispatch tick pauses it (D27).
    const mission_id = String(seedMission(w.db, { title: "relay-lock-budget", repo_root: "/synthetic/relay-lock-budget" }).mission_id);
    w.db.prepare(`INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, budget_micros, rung, state, target_session_id, spawn_pid, created_at, updated_at)
      VALUES ('dp_00000000000000e1', ?, 'claude-code', ?, 'Synthetic task.', 1000000, 'spawn', 'linked', ?, 4242, ?, ?)`).run(mission_id, "0".repeat(64), ids[0], now - MIN, now - MIN);
    w.db.prepare(`INSERT INTO spend_events (request_key, ts, session_id, harness, provider, model, query_source, cost_micros, pricing_basis)
      VALUES ('req_synthetic_lock_budget', ?, ?, 'claude-code', 'anthropic', 'synthetic-model', 'main', 2000000, 'metered')`).run(now - 30_000, ids[0]);
    w.clock.advance(1_000);
    assert.equal((await dispatchTick(w.db, { wake: null, supervisionHome: w.home, log: () => {} }, w.clock.now())).budget_trips, 1);
    assert.deepEqual(state(ids[0]), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
    w.clock.advance(1_000);
    const r = w.watch.reconcile();
    assert.deepEqual(r.restored, [], "the breaker's hold is not tamper");
    assert.deepEqual(state(ids[0]), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" });
    // The person's resume-all names the one session pause-all still holds, and ends the pause-all.
    w.clock.advance(MIN);
    await relaxFromCli(w, w.helper, () => ({ kind: "fleet_resume", scope: "resume_all" }));
    const after = w.watch.reconcile();
    assert.deepEqual(after.restored, []);
    assert.deepEqual(after.left, ["pause_all"]);
    assert.equal((state(ids[1]) as { status: string }).status, "active");
    assert.deepEqual(state(ids[0]), { status: "paused", pause_origin: "breaker", paused_by: "auto_policy" }, "over its budget: still paused");
  } finally {
    w.done();
  }
});

test("a breaker pause forged with SQL (origin rewritten, a tripped spawn dispatch inserted) does not take a session out of pause-all: a later SQL resume is put back", posixOnly, async () => {
  const w = await world();
  try {
    const now = w.clock.now();
    const ids = ["ses_synthetic_forge_a", "ses_synthetic_forge_b"];
    for (const id of ids) seedSession(w.db, { session_id: id, last_active_at: now - MIN });
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, now, "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    const id = ids[0];
    const mission_id = String(seedMission(w.db, { title: "relay-lock-forge", repo_root: "/synthetic/relay-lock-forge" }).mission_id);
    // Step 1, another program: the pause reads as the breaker's, beside a tripped spawn dispatch Align never wrote.
    outside(w.file, "UPDATE sessions SET pause_origin = 'breaker', paused_by = 'auto_policy' WHERE session_id = ?", id);
    outside(w.file, `INSERT INTO dispatches (dispatch_id, mission_id, harness, task_sha256, task, budget_micros, rung, state, target_session_id, spawn_pid, budget_tripped_at, created_at, updated_at)
      VALUES ('dp_00000000000000f9', ?, 'claude-code', ?, 'Synthetic task.', 1, 'spawn', 'linked', ?, 4242, ?, ?, ?)`, mission_id, "0".repeat(64), id, now, now, now);
    w.clock.advance(1_000);
    const r1 = w.watch.reconcile();
    assert.deepEqual(r1.restored, [`pause_all:${id}`], "the rewritten origin is put back to pause-all");
    assert.equal((w.db.prepare("SELECT pause_origin FROM sessions WHERE session_id = ?").get(id) as { pause_origin: string }).pause_origin, "fleet_all");
    // Step 2, another program: the session is resumed behind Align's back (status, latch row and latch file).
    outside(w.file, "UPDATE sessions SET status = 'active', pause_origin = NULL WHERE session_id = ?", id);
    outside(w.file, "UPDATE latches SET paused = 0 WHERE session_id = ?", id);
    fs.rmSync(latchFile(w.home, id), { force: true });
    w.clock.advance(1_000);
    const r2 = w.watch.reconcile();
    assert.ok(r2.restored.includes(`pause_all:${id}`), JSON.stringify(r2));
    assert.equal((w.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(id) as { status: string }).status, "paused");
    assert.ok(fs.existsSync(latchFile(w.home, id)), "the latch file is written again");
    // The person's resume-all names both sessions (the forged one is pause-all's again) and ends the pause-all.
    w.clock.advance(MIN);
    await relaxFromCli(w, w.helper, () => ({ kind: "fleet_resume", scope: "resume_all" }));
    const after = w.watch.reconcile();
    assert.deepEqual(after.restored, []);
    assert.deepEqual(after.left, ["pause_all"]);
    for (const s of ids) assert.equal((w.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(s) as { status: string }).status, "active", s);
  } finally {
    w.done();
  }
});

test("a session held by pause-all or a call whose sessions row, latch row and latch file are deleted is written back and paused again, with a notice", posixOnly, async () => {
  const w = await world();
  try {
    const now = w.clock.now();
    const ids = ["ses_synthetic_gone_a", "ses_synthetic_gone_b"];
    for (const id of ids) seedSession(w.db, { session_id: id, last_active_at: now - MIN });
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, now, "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    const [gone, kept] = ids;
    const stored = { ...(w.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(gone) as object) };
    const state = (id: string) => {
      const r = w.db.prepare("SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?").get(id);
      return r ? { ...r } : null;
    };
    const latched = (id: string) => Number((w.db.prepare("SELECT paused FROM latches WHERE session_id = ?").get(id) as { paused: number } | undefined)?.paused ?? 0);

    // A script deletes one paused session's rows and its latch file.
    const deleteSession = (id: string) => {
      outside(w.file, "DELETE FROM sessions WHERE session_id = ?", id);
      outside(w.file, "DELETE FROM latches WHERE session_id = ?", id);
      fs.rmSync(latchFile(w.home, id), { force: true });
    };
    deleteSession(gone);
    w.clock.advance(1_000);
    const r = w.watch.reconcile();
    assert.deepEqual(r.restored, [`pause_all:${gone}`]);
    assert.deepEqual(r.notified, ["lock_watch:lock_restored"]);
    assert.deepEqual(state(gone), { status: "paused", pause_origin: "fleet_all", paused_by: "human_cli" });
    assert.equal(latched(gone), 1);
    assert.ok(fs.existsSync(latchFile(w.home, gone)), "the latch file is written again");
    const back = { ...(w.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(gone) as object) };
    assert.deepEqual(back, stored, "the row is written back as it was");
    // The session's next call is refused (enforcing align-d: the pause latch is read).
    const out = handleHook(w.db, w.home, editCall(gone, 1), w.clock.now(), false, null, false, true, true);
    assert.equal(out.exit_code, 2);
    assert.deepEqual(state(gone), { status: "paused", pause_origin: "fleet_all", paused_by: "human_cli" });

    // Deleted again, and this time the person runs resume-all before the watch looks: the resume-all lists only the
    // session whose row is still there, and it ends this pause-all; nothing is put back.
    w.clock.advance(MIN);
    deleteSession(gone);
    await relaxFromCli(w, w.helper, () => ({ kind: "fleet_resume", scope: "resume_all" }));
    const after = w.watch.reconcile();
    assert.deepEqual(after.restored, []);
    assert.deepEqual(after.left, ["pause_all"]);
    assert.equal((state(kept) as { status: string }).status, "active");
    assert.equal(state(gone), null);

    // A call: the same deletion of a call-paused session is written back and paused again.
    seedSession(w.db, { session_id: "ses_synthetic_gone_call", last_active_at: w.clock.now() - MIN });
    seedEvent(w.db, { session_id: "ses_synthetic_gone_call", ts: w.clock.now() - MIN, kind: "git", target: "git fetch origin", cmd_prefix: null, is_test: 0, is_verify: 0 });
    const call = cli(w.file, (c) => callOn(c, w.home, w.clock.now(), "human_cli"));
    assert.deepEqual(call.paused, ["ses_synthetic_gone_call"]);
    assert.equal(w.watch.reconcile().joined, 1);
    deleteSession("ses_synthetic_gone_call");
    w.clock.advance(11 * MIN);
    const c = w.watch.reconcile();
    assert.deepEqual(c.restored, ["pause:ses_synthetic_gone_call"]);
    assert.deepEqual(c.notified, ["lock_watch:lock_restored"]);
    assert.deepEqual(state("ses_synthetic_gone_call"), { status: "paused", pause_origin: "on_a_call", paused_by: "human_cli" });
    assert.equal(latched("ses_synthetic_gone_call"), 1);
    assert.ok(fs.existsSync(latchFile(w.home, "ses_synthetic_gone_call")));
    assert.equal(handleHook(w.db, w.home, editCall("ses_synthetic_gone_call", 2), w.clock.now(), false, null, false, true, true).exit_code, 2);
  } finally {
    w.done();
  }
});

test("pause-all: sessions resumed with SQL and their latches removed are paused again; a person's resume-all ends it", posixOnly, async () => {
  const w = await world();
  try {
    const now = w.clock.now();
    const ids = ["ses_synthetic_all_a", "ses_synthetic_all_b"];
    for (const id of ids) seedSession(w.db, { session_id: id, last_active_at: now - MIN });
    // The person runs pause-all from the CLI (another connection); the watch takes both pauses in.
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, now, "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    const latches = ids.map((id) => latchFile(w.home, id));
    for (const f of latches) assert.ok(fs.existsSync(f));
    const state = (id: string) => ({ ...(w.db.prepare("SELECT status, pause_origin, paused_by FROM sessions WHERE session_id = ?").get(id) as object) });

    // A session pause-all did not pause edits the ledger and removes the latch files: no resume-all, no key.
    outside(w.file, "UPDATE sessions SET status = 'active', pause_origin = NULL, paused_by = NULL WHERE pause_origin = 'fleet_all'");
    outside(w.file, "UPDATE latches SET paused = 0");
    for (const f of latches) fs.rmSync(f);
    w.clock.advance(1_000);
    let r = w.watch.reconcile();
    assert.deepEqual([...r.restored].sort(), ids.map((id) => `pause_all:${id}`));
    for (const id of ids) assert.deepEqual(state(id), { status: "paused", pause_origin: "fleet_all", paused_by: "human_cli" }, id);
    for (const f of latches) assert.ok(fs.existsSync(f), "the latch file is written again");
    assert.deepEqual(r.notified, ["lock_watch:lock_restored"]);

    // Only a latch file goes (no ledger write): still seen.
    fs.rmSync(latches[0]);
    r = w.watch.reconcile();
    assert.deepEqual(r.restored, [`pause_all:${ids[0]}`]);
    assert.ok(fs.existsSync(latches[0]));

    // The person's resume-all, with the key, ends it: nothing is put back.
    w.clock.advance(MIN);
    await relaxFromCli(w, w.helper, () => ({ kind: "fleet_resume", scope: "resume_all" }));
    r = w.watch.reconcile();
    assert.deepEqual(r.restored, []);
    assert.deepEqual(r.left, ["pause_all"]);
    for (const id of ids) assert.equal((state(id) as { status: string }).status, "active", id);
    assert.deepEqual(w.watch.reconcile().restored, []);

    // A later pause-all of the same sessions (an equal set): the resume-all spent on the first one does not end it.
    w.clock.advance(MIN);
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, w.clock.now(), "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    outside(w.file, "UPDATE sessions SET status = 'active', pause_origin = NULL, paused_by = NULL WHERE pause_origin = 'fleet_all'");
    outside(w.file, "UPDATE latches SET paused = 0");
    w.clock.advance(1_000);
    r = w.watch.reconcile();
    assert.deepEqual([...r.restored].sort(), ids.map((id) => `pause_all:${id}`));
    for (const id of ids) assert.equal((state(id) as { status: string }).status, "paused", id);

    // The person resumes all and pauses all again before the next reconcile: the new pause-all is not ended by that
    // resume-all either, even with the latch times written back to before it.
    w.clock.advance(MIN);
    await relaxFromCli(w, w.helper, () => ({ kind: "fleet_resume", scope: "resume_all" }));
    w.clock.advance(MIN);
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, w.clock.now(), "human_cli", "linux")).sort(), ids);
    assert.deepEqual(w.watch.reconcile().restored, []);
    outside(w.file, "UPDATE latches SET updated_at = ?", MC_T0);
    assert.deepEqual(w.watch.reconcile().restored, []);
    outside(w.file, "UPDATE sessions SET status = 'active', pause_origin = NULL, paused_by = NULL WHERE pause_origin = 'fleet_all'");
    outside(w.file, "UPDATE latches SET paused = 0");
    w.clock.advance(1_000);
    r = w.watch.reconcile();
    assert.deepEqual([...r.restored].sort(), ids.map((id) => `pause_all:${id}`));
  } finally {
    w.done();
  }
});

/** Copy a confirmation row under a new id, with its plain columns set as another program would. */
function copyConfirmation(file: string, from: string, to: string, o: { bound_to: string | null; at: number }): void {
  outside(file,
    `INSERT INTO human_confirmations (confirmation_id, kind, what, scope_sha256, actor, method, via, decision_payload, decision_signature, decided_at, created_at, bound_to, bound_at)
     SELECT ?, kind, what, scope_sha256, actor, method, via, decision_payload, decision_signature, ?, ?, ?, ? FROM human_confirmations WHERE confirmation_id = ?`,
    to, o.at, o.at, o.bound_to, o.bound_to === null ? null : o.at, from);
}

test("a signed call off that was never applied ends nothing: the call switched off with SQL is put back", posixOnly, async () => {
  const w = await world();
  try {
    const now = w.clock.now();
    seedSession(w.db, { session_id: "ses_synthetic_unspent", last_active_at: now - MIN });
    seedEvent(w.db, { session_id: "ses_synthetic_unspent", ts: now - MIN, kind: "git", target: "git fetch origin", cmd_prefix: null, is_test: 0, is_verify: 0 });
    cli(w.file, (c) => callOn(c, w.home, now, "human_cli"));
    assert.equal(w.watch.reconcile().joined, 1);
    // The person approves a call off, but it is never applied (the apply failed and rolled back): the signed
    // confirmation sits in the ledger, unspent.
    w.clock.advance(1_000);
    const v = v3ProofVerifier(w.home, { now: w.clock.now });
    const c = openDb(w.file);
    try {
      const req = relaxRequestFor(c, { kind: "fleet_resume", scope: "call_off" }, w.clock.now());
      recordConfirmation(c, req, await sign(w, w.helper, req), "human_cli", null, v, w.clock.now());
    } finally {
      c.close();
      v.close();
    }
    // Another program switches the call off with SQL: the unspent confirmation does not count as the person's call off.
    outside(w.file, "UPDATE fleet_state SET on_a_call = 0, on_a_call_since = NULL, paused_by_call_json = '[]' WHERE id = 1");
    const r = w.watch.reconcile();
    assert.ok(r.restored.includes("call"), JSON.stringify(r));
    assert.equal(readFleet(w.db).on_a_call, true);
    assert.deepEqual(r.notified, ["lock_watch:lock_restored"]);
  } finally {
    w.done();
  }
});

test("pause-all: an earlier resume-all redated, or copied under a new id with later times, does not end a later pause-all", posixOnly, async () => {
  const w = await world();
  try {
    const ids = ["ses_synthetic_redate_a", "ses_synthetic_redate_b"];
    for (const id of ids) seedSession(w.db, { session_id: id, last_active_at: w.clock.now() - MIN });
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, w.clock.now(), "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    w.clock.advance(MIN);
    const spent = await relaxFromCli(w, w.helper, () => ({ kind: "fleet_resume", scope: "resume_all" }));
    assert.deepEqual(w.watch.reconcile().left, ["pause_all"]);
    // A later pause-all of the same sessions.
    w.clock.advance(MIN);
    assert.deepEqual(cli(w.file, (c) => pauseAll(c, w.home, w.clock.now(), "human_cli", "linux")).sort(), ids);
    assert.equal(w.watch.reconcile().joined, 2);
    const later = w.clock.now() + 1_000;
    const resumeBySql = () => {
      outside(w.file, "UPDATE sessions SET status = 'active', pause_origin = NULL, paused_by = NULL WHERE pause_origin = 'fleet_all'");
      outside(w.file, "UPDATE latches SET paused = 0");
    };
    // The spent resume-all's plain times are written to after this pause-all began.
    outside(w.file, "UPDATE human_confirmations SET decided_at = ?, created_at = ?, bound_at = ? WHERE confirmation_id = ?", later, later, later, spent);
    resumeBySql();
    w.clock.advance(2_000);
    let r = w.watch.reconcile();
    assert.deepEqual([...r.restored].sort(), ids.map((id) => `pause_all:${id}`), "a redated resume-all ends nothing");
    // A copy under a new id, spent on a resume-all, with later times.
    copyConfirmation(w.file, spent, "hc_00000000c0b1e5a1", { bound_to: "fleet:resume_all", at: later + 1_000 });
    resumeBySql();
    w.clock.advance(2_000);
    r = w.watch.reconcile();
    assert.deepEqual([...r.restored].sort(), ids.map((id) => `pause_all:${id}`), "a copied resume-all ends nothing");
    for (const id of ids) assert.equal((w.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(id) as { status: string }).status, "paused", id);
  } finally {
    w.done();
  }
});

test("a Mission Pass the person ended stays off when its proof's binding and the pass are written back, or the proof is copied", async () => {
  const w = await world((c) => void seedMission(c, { mission_id: MISSION }));
  try {
    const until = w.clock.now() + HOUR;
    const hc = await relaxFromCli(w, w.helper, () => ({ kind: "mission_pass", mission_id: MISSION, until }));
    w.watch.reconcile();
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), until);
    // The person ends it (a tightening, from the CLI); the watch sees the revocation.
    w.clock.advance(MIN);
    assert.equal(cli(w.file, (c) => revokePass(c, MISSION, w.clock.now())), true);
    w.watch.reconcile();
    const bound = (id: string) => (w.db.prepare("SELECT bound_to FROM human_confirmations WHERE confirmation_id = ?").get(id) as { bound_to: string | null }).bound_to;
    assert.equal(bound(hc), `${REVOKED_PREFIX}${MISSION}`);
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), null);

    // Another program writes it all back: the proof's binding and the mission's pass columns.
    const writePass = (proof: string) =>
      outside(w.file, "UPDATE missions SET mission_pass_until = ?, mission_pass_set_by = 'human_cli', mission_pass_proof_id = ? WHERE mission_id = ?", until, proof, MISSION);
    outside(w.file, "UPDATE human_confirmations SET bound_to = ? WHERE confirmation_id = ?", MISSION, hc);
    writePass(hc);
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), null, "refused before the watch looks again");
    let r = w.watch.reconcile();
    assert.deepEqual(r.restored, [`${REVOKED_PREFIX}${hc}`]);
    assert.deepEqual(r.notified, ["lock_watch:lock_restored"]);
    assert.equal(bound(hc), `${REVOKED_PREFIX}${MISSION}`, "marked revoked again");
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), null);

    // A copy of the proof under a new id, bound to the mission, with the pass pointed at it.
    w.clock.advance(MIN);
    copyConfirmation(w.file, hc, "hc_00000000c0b1a551", { bound_to: MISSION, at: w.clock.now() });
    writePass("hc_00000000c0b1a551");
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), null, "a copy of a revoked decision does not verify");
    r = w.watch.reconcile();
    assert.deepEqual(r.restored, [`${REVOKED_PREFIX}hc_00000000c0b1a551`]);
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), null);
    // The person's own new pass still works.
    w.clock.advance(MIN);
    const next = w.clock.now() + HOUR;
    await relaxFromCli(w, w.helper, () => ({ kind: "mission_pass", mission_id: MISSION, until: next }));
    w.watch.reconcile();
    assert.equal(passUntil(w.db, w.watch.verifier, MISSION, w.clock.now()), next);
  } finally {
    w.done();
  }
});

test("a reconcile that lands inside the person's call-off transaction does not put the call back once the call off commits", posixOnly, async () => {
  const w = await world();
  const ids = ["ses_synthetic_race_a", "ses_synthetic_race_b"];
  try {
    const now = w.clock.now();
    for (const id of ids) {
      seedSession(w.db, { session_id: id, last_active_at: now - MIN });
      seedEvent(w.db, { session_id: id, ts: now - MIN, kind: "git", target: "git fetch origin", cmd_prefix: null, is_test: 0, is_verify: 0 });
    }
    cli(w.file, (c) => callOn(c, w.home, now, "human_cli"));
    assert.equal(w.watch.reconcile().joined, 1);
    // The person approves the call off on the CLI's connection.
    const hc = await (async () => {
      const v = v3ProofVerifier(w.home, { now: w.clock.now });
      const c = openDb(w.file);
      try {
        const req = relaxRequestFor(c, { kind: "fleet_resume", scope: "call_off" }, now);
        return recordConfirmation(c, req, await sign(w, w.helper, req), "human_cli", null, v, now);
      } finally {
        c.close();
        v.close();
      }
    })();
    // The CLI applies it in a worker thread and holds its transaction open; align-d's timer fires in that window: the
    // latch files are already gone and the ledger still reads the call as on. The watch's write waits for the commit.
    // The worker holds its transaction until this thread says go (set just before the reconcile), then a further
    // 200 ms, so the reconcile starts inside the open transaction however slow this thread is to get the message.
    let during: ReturnType<LockWatch["reconcile"]> | null = null;
    let filesAtTick: boolean[] = [];
    let tickAt = 0;
    type Msg = { stage: string; ok?: boolean; files?: boolean[]; signalled?: boolean; committedAt?: number };
    const go = new SharedArrayBuffer(4);
    const flag = new Int32Array(go);
    const msgs = await new Promise<Msg[]>((resolve, reject) => {
      const got: Msg[] = [];
      const worker = new Worker(new URL("./mc-support/call-off-worker.ts", import.meta.url), {
        workerData: { file: w.file, home: w.home, hc, now, holdMs: 200, ids, go }, env: mcChildEnv({ ...process.env }),
      });
      worker.on("message", (m: Msg) => {
        got.push(m);
        if (m.stage === "applied") {
          filesAtTick = m.files ?? [];
          tickAt = Date.now();
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
          during = w.watch.reconcile();
        }
      });
      worker.on("error", reject);
      worker.on("exit", () => resolve(got));
    });
    assert.deepEqual(msgs.map((m) => m.stage), ["applied", "committed"]);
    assert.equal(msgs[0].ok, true);
    assert.equal(msgs[1].signalled, true, "the worker held its transaction until the reconcile was about to start");
    assert.ok(tickAt > 0 && tickAt <= (msgs[1].committedAt ?? 0), "the reconcile started before the commit");
    assert.deepEqual(filesAtTick, [false, false], "the tick landed after the latch files went, before the commit");
    assert.ok(during, "the watch reconciled inside the window");
    // The reconcile read the ledger's data_version before the call off committed: the watch is behind the commit now,
    // which it would not be had the reconcile started after it. So the path under test (inside the open transaction)
    // is the one that ran.
    const committed = Number((w.db.prepare("SELECT data_version AS v FROM pragma_data_version").get() as { v: number }).v);
    assert.equal(lockWatchStale(w.db, committed), true, "the reconcile started before the commit");
    assert.deepEqual(during!.restored, [], "nothing was put back");
    assert.deepEqual(during!.left, ["call"]);
    assert.deepEqual(readFleet(w.db), { on_a_call: false, since: null, paused: [] }, "the call stays off");
    for (const id of ids) {
      assert.equal((w.db.prepare("SELECT status FROM sessions WHERE session_id = ?").get(id) as { status: string }).status, "active", id);
      assert.equal(fs.existsSync(latchFile(w.home, id)), false, id);
    }
    assert.deepEqual(watchNotes(w.db), [], "no lock-restored notice");
    assert.deepEqual(w.watch.reconcile().restored, [], "and the next reconcile leaves it off");
  } finally {
    w.done();
  }
});

test("a swapped key: every relaxing proof fails, the key changed notice is raised, and it stays refused after more reconciles", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now)));
  try {
    const id = (row as unknown as ModeRow).mode_id;
    assert.equal(w.watch.pin.pinned()?.device_id, w.helper.deviceId);
    assert.deepEqual(readPinFile(w.home)?.device_id, w.helper.deviceId);
    if (process.platform !== "win32") assert.equal(fs.statSync(pinFile(w.home)).mode & 0o777, 0o600);
    // A pass the person signed verifies through align-d before the swap.
    const req = passRequest(MC_T0 + 2 * HOUR);
    const hc = recordConfirmation(w.db, req, await sign(w, w.helper, req), "human_cli", null, w.watch.verifier, w.clock.now());
    const covers = (v: ProofVerifier, id_: string, what: string) => confirmationCovers(w.db, v, id_, "mission_pass", (x) => canonicalJson(x) === what);
    assert.equal(covers(w.watch.verifier, hc, req.what), true);

    // Another program swaps the enrollment row for a synthetic key it holds.
    const thief = softwareHelper(w.clock.now);
    outside(path.join(approvalsHome(w.home), "state.db"), "UPDATE v3_enrollment SET device_id = ?, public_key = ? WHERE revoked_at IS NULL", thief.deviceId, thief.publicKeyX963);
    w.clock.advance(10_000);
    // It signs an end for the person's lock with the swapped key and writes it through the relax path: the CLI's own
    // verifier trusts whatever the store names, so the write is accepted there.
    const forged = await relaxFromCli(w, thief, endModeAction(SES));
    const thiefReq = passRequest(MC_T0 + 3 * HOUR);
    const thiefHc = recordConfirmation(w.db, thiefReq, await sign(w, thief, thiefReq), "human_cli", null, w.base, w.clock.now());
    assert.equal(covers(w.base, thiefHc, thiefReq.what), true, "the unpinned verifier accepts the swapped key");

    // align-d refuses both keys' proofs from now on.
    const r = w.watch.reconcile();
    assert.deepEqual(r.restored, [id], "the forged end does not verify, so the lock is put back");
    assert.equal(w.watch.pin.changed(), true);
    assert.equal(w.watch.verifier.deviceId(), null);
    assert.equal(covers(w.watch.verifier, thiefHc, thiefReq.what), false);
    assert.equal(covers(w.watch.verifier, hc, req.what), false, "the person's earlier proof is refused too");
    assert.equal((w.db.prepare("SELECT active FROM scope_modes WHERE mode_id = ?").get(id) as { active: number }).active, 1);
    assert.ok(forged);
    const notes = watchNotes(w.db);
    assert.deepEqual(notes.filter((n) => n.dedupe_key === "lock_watch:key_changed"), [{ dedupe_key: "lock_watch:key_changed", severity: "high", body: KEY_CHANGED_TEXT }]);
    assert.ok(w.lines.some((l) => /approval key changed while Align was running/.test(l)));

    // reconcileLocks again, and even with the person's key put back in the store: still refused until a restart.
    w.clock.advance(MIN);
    reconcileLocks(w.db, w.home, w.watch.verifier, w.clock.now());
    w.watch.reconcile();
    outside(path.join(approvalsHome(w.home), "state.db"), "UPDATE v3_enrollment SET device_id = ?, public_key = ? WHERE revoked_at IS NULL", w.helper.deviceId, w.helper.publicKeyX963);
    w.watch.reconcile();
    assert.equal(covers(w.watch.verifier, hc, req.what), false);
    assert.equal(w.watch.verifier.deviceId(), null);
    assert.equal(watchNotes(w.db).filter((n) => n.dedupe_key === "lock_watch:key_changed").length, 1, "raised once");
  } finally {
    w.done();
  }
});

test("a swapped key is refused through align-d's joined verifier too (lock watch plus remote tokens), at the guard and in checkModes (R1-28)", async () => {
  let row: ModeRow | null = null;
  const w = await world((c, now) => void (row = personMode(c, now)));
  try {
    const id = (row as unknown as ModeRow).mode_id;
    // As startDaemon builds it with Mission Control on: the watch's pinned verifier joined with this process's remote
    // token verifier, handed to the guard.
    const joined = anyVerifier(w.watch.verifier, remoteVerifier(newTokenKey(randomBytes)));
    setGuardVerifier(joined);
    const t: Targets = { session_id: SES, mission_id: MISSION, workstream_id: "relay-refactor@main", repo_root: null, repo_key: null };
    const editCode = () => checkModes(w.db, joined, t, new Set<Capability>(["edit_code"]), w.clock.now()).decision;
    const covers = (id_: string, what: string) => confirmationCovers(w.db, joined, id_, "mission_pass", (x) => canonicalJson(x) === what);
    const req = passRequest(MC_T0 + 2 * HOUR);
    const hc = recordConfirmation(w.db, req, await sign(w, w.helper, req), "human_cli", null, joined, w.clock.now());
    assert.equal(covers(hc, req.what), true, "the person's pass verifies through the joined verifier before the swap");
    assert.equal(editCode(), "deny");

    // Another program swaps the key, signs a pass and an end of the person's lock with it, and records both through
    // the CLI's plain verifier.
    const thief = softwareHelper(w.clock.now);
    outside(path.join(approvalsHome(w.home), "state.db"), "UPDATE v3_enrollment SET device_id = ?, public_key = ? WHERE revoked_at IS NULL", thief.deviceId, thief.publicKeyX963);
    w.clock.advance(10_000);
    const forged = await relaxFromCli(w, thief, endModeAction(SES));
    assert.ok(forged);
    const thiefReq = passRequest(MC_T0 + 3 * HOUR);
    const thiefHc = recordConfirmation(w.db, thiefReq, await sign(w, thief, thiefReq), "human_cli", null, w.base, w.clock.now());

    // The joined verifier still names a device (the remote token's), so the refusal comes from the key pin itself.
    assert.match(String(joined.deviceId()), /^remote:/);
    assert.equal(covers(thiefHc, thiefReq.what), false, "the swapped key's pass is refused");
    // The guard's step 0 reconciles with the joined verifier: the forged end does not verify, the lock is back, and
    // the next edit is denied.
    const out = handleHook(w.db, w.home, editCall(SES, 1), w.clock.now(), true, null, false, true, true);
    assert.equal(out.exit_code, 2, out.stdout);
    assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /design only/);
    assert.equal((w.db.prepare("SELECT active FROM scope_modes WHERE mode_id = ?").get(id) as { active: number }).active, 1);
    assert.equal(editCode(), "deny");
    assert.equal(covers(thiefHc, thiefReq.what), false);
  } finally {
    setGuardVerifier(w.watch.verifier);
    w.done();
  }
});

test("a key swapped by renaming another approvals/state.db over the file is seen: proofs are refused and the key changed notice is raised", posixOnly, async () => {
  const w = await world((c, now) => void personMode(c, now));
  try {
    const store = path.join(approvalsHome(w.home), "state.db");
    const req = passRequest(MC_T0 + 2 * HOUR);
    const hc = recordConfirmation(w.db, req, await sign(w, w.helper, req), "human_cli", null, w.watch.verifier, w.clock.now());
    const covers = (v: ProofVerifier, id_: string, what: string) => confirmationCovers(w.db, v, id_, "mission_pass", (x) => canonicalJson(x) === what);
    assert.equal(covers(w.watch.verifier, hc, req.what), true, "the person's pass verifies before the swap");
    assert.equal(w.watch.verifier.deviceId(), w.helper.deviceId);

    // Another program builds its own store naming a synthetic key it holds (a rollback-journal copy, so no WAL file of
    // the old store is read with it) and renames it over the file align-d opened. The old file stays open in align-d.
    const thief = softwareHelper(w.clock.now);
    const copy = `${store}.synthetic-swap`;
    outside(store, "VACUUM INTO ?", copy);
    const c = new DatabaseSync(copy);
    try {
      c.exec("PRAGMA journal_mode=DELETE");
      c.prepare("UPDATE v3_enrollment SET device_id = ?, public_key = ? WHERE revoked_at IS NULL").run(thief.deviceId, thief.publicKeyX963);
    } finally {
      c.close();
    }
    fs.renameSync(copy, store);
    w.clock.advance(10_000);

    assert.equal(w.watch.verifier.deviceId(), null, "the pin reads the file that is there now");
    assert.equal(w.watch.pin.changed(), true);
    assert.equal(covers(w.watch.verifier, hc, req.what), false, "every proof is refused until a restart");
    w.watch.reconcile();
    assert.deepEqual(watchNotes(w.db).filter((n) => n.dedupe_key === "lock_watch:key_changed"), [{ dedupe_key: "lock_watch:key_changed", severity: "high", body: KEY_CHANGED_TEXT }]);
  } finally {
    w.done();
  }
});

test("a replaced align.db raises one high notification per replacement; the watch keeps its own connection", posixOnly, async () => {
  const w = await world((c, now) => void personMode(c, now));
  try {
    const spare = `${w.file}.synthetic-replacement`;
    fs.writeFileSync(spare, "");
    fs.renameSync(spare, w.file);
    const r = w.watch.reconcile();
    assert.equal(r.notified.length, 1);
    assert.match(r.notified[0], /^lock_watch:ledger_replaced:\d+:\d+$/);
    assert.deepEqual(watchNotes(w.db).map((n) => [n.severity, n.body]), [["high", LEDGER_REPLACED_TEXT]]);
    assert.ok(w.lines.some((l) => /was replaced while Align was running/.test(l)));
    assert.deepEqual(w.watch.reconcile().notified, [], "once per replacement");
    // Removed altogether: a new notice.
    fs.rmSync(w.file);
    assert.deepEqual(w.watch.reconcile().notified, ["lock_watch:ledger_replaced:missing"]);
    assert.equal(watchNotes(w.db).length, 2);
  } finally {
    w.done();
  }
});

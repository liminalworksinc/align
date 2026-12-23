// The person proof chain core (engine/confirm.ts): relaxWhat, recordConfirmation, bindConfirmation,
// confirmationCovers, the null and any verifiers, and confirmCli. Proofs come from the shared fake approval port and
// fake verifier (mc-support/fixtures.ts); missions, devices, actions and commands here are SYNTHETIC. No approval
// window opens and no real key is read.
//
// The last part drives the production port and verifier (v3ApprovalPort, v3ProofVerifier) over a temporary
// supervision home with test doubles of the approval helper: the P-256 software double (v3-support/software-helper.ts),
// the real terminal software key with a scripted terminal (mc-support/approval-key.ts), and swiftHelper over a small
// fake program. None of them opens a window or touches a real key.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  APPROVE_ONLY_TEXT, HELPER_OUTDATED_TEXT, KEY_WITHOUT_PASSPHRASE_TEXT, RELAX_FRESH_MS, VERIFIER_DEVICE_TTL_MS, WINDOWS_RELAX_TEXT, anyVerifier,
  approvalKeyWithoutPassphrase, approvalsHome, bindConfirmation, confirmCli, confirmationCovers, keyAccepted, needsKeyText, notEnrolledHint, nullProofVerifier,
  NEWEST_DECISION_ORDER, recordConfirmation, relaxStatement, relaxWhat, v3ApprovalPort, v3ProofVerifier, windowsOverrideText, windowsRelaxText, type ConfirmRefusal, type ConfirmedRelax,
  type ProofVerifier, type RelaxRequest,
} from "../../src/supervision/engine/confirm.ts";
import { KEY_REFUSED_TEXT, keySetUpText, pinFile, readPinFile, startLockWatch } from "../../src/supervision/engine/lock-watch.ts";
import { gateArmed } from "../../src/supervision/v3/armed.ts";
import { Stop } from "../../src/supervision/v3/cli.ts";
import { swiftHelper } from "../../src/supervision/v3/helper.ts";
import type { Challenge, HelperPort, V3Config } from "../../src/supervision/v3/types.ts";
import { terminalKeyHelper } from "./mc-support/approval-key.ts";
import { softwareHelper } from "./v3-support/software-helper.ts";
import { McStop, PERSON_ONLY_HINT, personOnlyText } from "../../src/supervision/mc-person.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { NEWEST_DECISION_ORDER as PRUNE_DECISION_ORDER } from "../../src/supervision/engine/compactor.ts";
import { canonicalJson } from "../../src/supervision/v3/canonical.ts";
import { FAKE_DEVICE_ID, MC_T0, fakeApprovalPort, fakeClock, fakeSignature, fakeVerifier } from "./mc-support/fixtures.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const HOUR = 3_600_000;
const MISSION = "ms_0000aaaa0000aaaa";
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function passRequest(until = MC_T0 + 24 * HOUR, mission_id = MISSION): RelaxRequest {
  return { kind: "mission_pass", what: relaxWhat("mission_pass", { mission_id, until }), statement: "Let agents work on relay-refactor without asking for 24 hours?" };
}

async function proofFor(req: RelaxRequest, o: Parameters<typeof fakeApprovalPort>[0] = {}): Promise<ConfirmedRelax> {
  const answer = await fakeApprovalPort(o).confirm(req);
  assert.ok(!("refused" in answer));
  return answer;
}

interface ConfRow { confirmation_id: string; kind: string; what: string; scope_sha256: string; actor: string; method: string; via: string | null; decision_payload: string; decision_signature: string; decided_at: number; created_at: number; bound_to: string | null; bound_at: number | null }
function rowsOf(db: Db): ConfRow[] {
  return db.prepare("SELECT * FROM human_confirmations ORDER BY created_at").all() as unknown as ConfRow[];
}

/** Run fn as if both ends of this process were a terminal (the person check reads process.stdin/stdout.isTTY). */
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

test("relaxWhat: canonical JSON naming the kind and exactly the fields loosened", () => {
  assert.equal(relaxWhat("mission_pass", { mission_id: MISSION, until: 5 }), `{"kind":"mission_pass","mission_id":"${MISSION}","until":5,"v":1}`);
  assert.equal(relaxWhat("boundary_remove", { boundary_id: "pb_0000aaaa0000aaaa" }), '{"boundary_id":"pb_0000aaaa0000aaaa","kind":"boundary_remove","v":1}');
  assert.equal(
    relaxWhat("action_approve", { action_id: "ea_000000000001", payload_sha256: "b".repeat(64) }),
    `{"action_id":"ea_000000000001","kind":"action_approve","payload_sha256":"${"b".repeat(64)}","v":1}`,
  );
  assert.equal(relaxWhat("fleet_resume", { scope: "call_off", since: 7 }), '{"kind":"fleet_resume","scope":"call_off","since":7,"v":1}');
  assert.equal(relaxWhat("fleet_resume", { scope: "resume_all", paused_sha256: "c".repeat(64) }), `{"kind":"fleet_resume","paused_sha256":"${"c".repeat(64)}","scope":"resume_all","v":1}`);
  assert.equal(
    relaxWhat("cli_override", { command: "mission_enable", target: "synthetic/repo", sha256: "d".repeat(64) }),
    `{"command":"mission_enable","kind":"cli_override","sha256":"${"d".repeat(64)}","target":"synthetic/repo","v":1}`,
  );
  // mode_relax: ended ids sorted and unique, the inserted draft by its fields only.
  const draft = { mode_id: "md_0000aaaa0000aaaa", scope: "session" as const, target_id: "sess-synthetic-1", mode: "unrestricted" as const, allow_docs: 0 as const, protect_main: 1 as const, expires_at: null };
  const a = relaxWhat("mode_relax", { end: ["md_b", "md_a", "md_b"], insert: { ...draft, extra: "ignored" } as typeof draft });
  assert.equal(a, relaxWhat("mode_relax", { end: ["md_a", "md_b"], insert: draft }));
  assert.deepEqual(JSON.parse(a).end, ["md_a", "md_b"]);
  assert.ok(!a.includes("ignored"));
  // Integers only, every field present.
  assert.throws(() => relaxWhat("mission_pass", { mission_id: MISSION, until: 1.5 }), TypeError);
  assert.throws(() => relaxWhat("mission_pass", { mission_id: "", until: 1 }), TypeError);
  assert.throws(() => relaxWhat("mode_relax", { end: [], insert: null }), TypeError);
  assert.throws(() => relaxWhat("fleet_resume", { scope: "everything" } as never), TypeError);
  // The same id under two kinds gives two different texts.
  assert.notEqual(relaxWhat("boundary_remove", { boundary_id: "x_1" }), relaxWhat("action_approve", { action_id: "x_1", payload_sha256: "x_1" }));
});

test("a fresh proof is recorded with an hc_ id and verifies on read for exactly what it signed", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  const req = passRequest();
  const proof = await proofFor(req);
  const id = recordConfirmation(db, req, proof, "human_cli", null, verifier, MC_T0 + 1000);
  assert.match(id, /^hc_[0-9a-f]{16}$/);
  const [row] = rowsOf(db);
  assert.deepEqual(
    { id: row.confirmation_id, kind: row.kind, what: row.what, hash: row.scope_sha256, actor: row.actor, method: row.method, via: row.via, decided: row.decided_at, created: row.created_at, bound: row.bound_at },
    { id, kind: "mission_pass", what: req.what, hash: sha256(req.what), actor: "human_cli", method: "touch_id", via: null, decided: MC_T0, created: MC_T0 + 1000, bound: null },
  );
  assert.equal(row.decision_payload, proof.payload);
  assert.equal(row.decision_signature, proof.signature);

  const until = MC_T0 + 24 * HOUR;
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", (w) => (w as { until: number }).until === until && (w as { mission_id: string }).mission_id === MISSION), true);
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", (w) => (w as { until: number }).until === until + 1), false, "the same proof does not cover until + 1");
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", (w) => canonicalJson(w) === relaxWhat("mission_pass", { mission_id: MISSION, until })), true, "string comparison through canonicalJson");
  assert.equal(confirmationCovers(db, verifier, id, "boundary_remove", () => true), false, "another kind");
  assert.equal(confirmationCovers(db, verifier, "hc_0000000000000000", "mission_pass", () => true), false, "unknown id");
  assert.equal(confirmationCovers(db, verifier, null, "mission_pass", () => true), false);
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", () => {
    throw new Error("a broken check");
  }), false, "a throwing check reads as not covered");
  db.close();
});

test("a decision older than 120 s, or that far ahead, is refused; exactly 120 s is accepted", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  const req = passRequest();
  const proof = await proofFor(req);
  assert.equal(RELAX_FRESH_MS, 120_000);
  assert.throws(() => recordConfirmation(db, req, proof, "human_cli", null, verifier, MC_T0 + RELAX_FRESH_MS + 1), /too old/);
  assert.throws(() => recordConfirmation(db, req, proof, "human_cli", null, verifier, MC_T0 - RELAX_FRESH_MS - 1), /too old/);
  assert.equal(rowsOf(db).length, 0);
  assert.match(recordConfirmation(db, req, proof, "human_cli", null, verifier, MC_T0 + RELAX_FRESH_MS), /^hc_/);
  // A decided_at changed outside the signature does not pass the freshness check.
  const later = await proofFor(passRequest(MC_T0 + 2 * HOUR));
  assert.throws(() => recordConfirmation(db, passRequest(MC_T0 + 2 * HOUR), { ...later, decided_at: MC_T0 + 10 * 60_000 }, "human_cli", null, verifier, MC_T0 + 10 * 60_000), /does not match its signed decision/);
  db.close();
});

test("a proof for another what, a what in the wrong form, and a reused proof are refused", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  const proofA = await proofFor(passRequest(MC_T0 + HOUR, MISSION));
  const reqB = passRequest(MC_T0 + HOUR, "ms_1111bbbb1111bbbb");
  assert.throws(() => recordConfirmation(db, reqB, proofA, "human_cli", null, verifier, MC_T0), /does not verify/);
  // what must be relaxWhat's canonical form for the request's kind.
  const odd: RelaxRequest = { kind: "mission_pass", what: '{"mission_id":"x","until":1}', statement: "s" };
  const oddProof = await proofFor(odd);
  assert.throws(() => recordConfirmation(db, odd, oddProof, "human_cli", null, verifier, MC_T0), /expected form/);
  const mixed: RelaxRequest = { kind: "mission_pass", what: relaxWhat("boundary_remove", { boundary_id: "pb_1" }), statement: "s" };
  const mixedProof = await proofFor(mixed);
  assert.throws(() => recordConfirmation(db, mixed, mixedProof, "human_cli", null, verifier, MC_T0), /expected form/);
  assert.throws(() => recordConfirmation(db, { ...passRequest(), kind: "made_up" as never }, proofA, "human_cli", null, verifier, MC_T0), /Unknown confirmation kind/);
  assert.equal(rowsOf(db).length, 0);
  // Recorded once; the same signed decision cannot be recorded again for a second use.
  const req = passRequest(MC_T0 + HOUR, MISSION);
  recordConfirmation(db, req, proofA, "human_cli", null, verifier, MC_T0);
  assert.throws(() => recordConfirmation(db, req, proofA, "human_cli", null, verifier, MC_T0 + 1), /already used/);
  assert.equal(rowsOf(db).length, 1);
  db.close();
});

test("binding is single use", async () => {
  const { db } = tmpDb();
  const req = passRequest();
  const id = recordConfirmation(db, req, await proofFor(req), "human_cli", null, fakeVerifier(), MC_T0);
  assert.equal(bindConfirmation(db, id, `pass:${MISSION}`, MC_T0 + 5), true);
  assert.equal(bindConfirmation(db, id, "pass:ms_other", MC_T0 + 6), false);
  assert.equal(bindConfirmation(db, "hc_0000000000000000", "x", MC_T0), false);
  assert.equal(bindConfirmation(db, id, "", MC_T0), false);
  const [row] = rowsOf(db);
  assert.equal(row.bound_to, `pass:${MISSION}`);
  assert.equal(row.bound_at, MC_T0 + 5);
  db.close();
});

test("actor, method and channel must agree, before the database CHECK is reached", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  const req = passRequest();
  const touch = await proofFor(req);
  const remote = await proofFor(req, { method: "remote_token" });
  assert.throws(() => recordConfirmation(db, req, remote, "human_cli", null, verifier, MC_T0), /remote token/);
  assert.throws(() => recordConfirmation(db, req, touch, "human_remote", "slack", verifier, MC_T0), /remote token/);
  assert.throws(() => recordConfirmation(db, req, touch, "human_ui", "slack", verifier, MC_T0), /channel/);
  assert.throws(() => recordConfirmation(db, req, remote, "human_remote", "email" as never, verifier, MC_T0), /channel/);
  assert.throws(() => recordConfirmation(db, req, touch, "agent_cli" as never, null, verifier, MC_T0), /from a person/);
  assert.throws(() => recordConfirmation(db, req, { ...touch, method: "password" as never }, "human_cli", null, verifier, MC_T0), /approval method/);
  assert.equal(rowsOf(db).length, 0);
  const id = recordConfirmation(db, req, remote, "human_remote", "telegram", verifier, MC_T0);
  assert.deepEqual([rowsOf(db)[0].actor, rowsOf(db)[0].method, rowsOf(db)[0].via], ["human_remote", "remote_token", "telegram"]);
  assert.ok(id);
  // The schema refuses the same mismatches when a row is written by hand.
  assert.throws(() =>
    db.prepare(`INSERT INTO human_confirmations (confirmation_id, kind, what, scope_sha256, actor, method, via, decision_payload, decision_signature, decided_at, created_at)
      VALUES ('hc_forged', 'mission_pass', 'w', 'h', 'human_cli', 'remote_token', NULL, 'p', 's', 1, 1)`).run(),
  );
  db.close();
});

test("a new approval key, an edited row, or no key makes an old confirmation stop verifying; the signature check is cached", async () => {
  const { db } = tmpDb();
  const verifier = fakeVerifier();
  const req = passRequest();
  const id = recordConfirmation(db, req, await proofFor(req), "human_cli", null, verifier, MC_T0);
  let checkCalls = 0;
  const check = () => (checkCalls++, true);
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", check), true);
  const signatureChecks = verifier.checks.length;
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", check), true);
  assert.equal(verifier.checks.length, signatureChecks, "the second read uses the cached signature check");
  assert.equal(checkCalls, 2, "the kind and the check run on every read");

  assert.equal(confirmationCovers(db, fakeVerifier({ deviceId: "dev_synthetic_02" }), id, "mission_pass", check), false, "re-enrolled with a new key");
  assert.equal(confirmationCovers(db, fakeVerifier({ deviceId: null }), id, "mission_pass", check), false, "no key enrolled");

  // Edit the stored what: the hash no longer matches. Edit the hash too: the signature no longer covers it.
  const other = relaxWhat("mission_pass", { mission_id: MISSION, until: MC_T0 + 48 * HOUR });
  db.prepare("UPDATE human_confirmations SET what = ? WHERE confirmation_id = ?").run(other, id);
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", check), false);
  db.prepare("UPDATE human_confirmations SET scope_sha256 = ? WHERE confirmation_id = ?").run(sha256(other), id);
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", check), false);
  // A forged signature for the edited what fails too.
  db.prepare("UPDATE human_confirmations SET decision_signature = ? WHERE confirmation_id = ?").run(fakeSignature("dev_attacker", "x"), id);
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", check), false);
  db.close();
});

test("nullProofVerifier verifies nothing; anyVerifier accepts what any of its verifiers accepts", async () => {
  const { db } = tmpDb();
  const req = passRequest();
  const proof = await proofFor(req);
  const none = nullProofVerifier();
  assert.equal(none.deviceId(), null);
  assert.equal(none.covers(req.what, proof), false);
  assert.throws(() => recordConfirmation(db, req, proof, "human_cli", null, none, MC_T0), /does not verify/);

  const id = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), MC_T0);
  assert.equal(confirmationCovers(db, none, id, "mission_pass", () => true), false);
  const other = fakeVerifier({ deviceId: "dev_synthetic_02" });
  const both = anyVerifier(null, other, fakeVerifier());
  assert.equal(both.deviceId(), `dev_synthetic_02+${FAKE_DEVICE_ID}`);
  assert.equal(both.covers(req.what, proof), true);
  assert.equal(confirmationCovers(db, both, id, "mission_pass", () => true), true);
  assert.equal(anyVerifier(other).covers(req.what, proof), false);
  const empty = anyVerifier(null);
  assert.equal(empty.deviceId(), null);
  assert.equal(empty.covers(req.what, proof), false);
  const broken = { covers: () => { throw new Error("verifier fault"); }, deviceId: () => { throw new Error("verifier fault"); } };
  assert.equal(anyVerifier(broken, fakeVerifier()).covers(req.what, proof), true, "a throwing verifier counts as no");
  assert.equal(confirmationCovers(db, broken, id, "mission_pass", () => true), false);
  db.close();
});

test("confirmCli: an agent or a missing terminal is refused before the approval window is asked for", async () => {
  const { db } = tmpDb();
  const port = fakeApprovalPort();
  const req = passRequest();
  for (const env of [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "synthetic-thread" }]) {
    await asTerminal(async () => {
      await assert.rejects(confirmCli(env, port, db, fakeVerifier(), req, MC_T0), (err: unknown) => {
        assert.ok(err instanceof McStop);
        assert.equal(err.message, personOnlyText("align mission pass"));
        assert.equal(err.hint, PERSON_ONLY_HINT);
        return true;
      });
    });
  }
  // This test process has no terminal: refused too.
  if (!process.stdout.isTTY || !process.stdin.isTTY) await assert.rejects(confirmCli({}, port, db, fakeVerifier(), req, MC_T0), McStop);
  assert.equal(port.requests.length, 0, "the port was never asked");
  assert.equal(rowsOf(db).length, 0);
  db.close();
});

test("confirmCli: a person who approves gets a recorded human_cli confirmation", async () => {
  const { db } = tmpDb();
  const clock = fakeClock();
  const port = fakeApprovalPort({ now: clock.now });
  const req = passRequest();
  const id = await asTerminal(() => confirmCli({}, port, db, fakeVerifier(), req, clock.advance(2000), clock.now));
  assert.match(id, /^hc_[0-9a-f]{16}$/);
  assert.deepEqual(port.requests, [req]);
  const [row] = rowsOf(db);
  assert.deepEqual([row.confirmation_id, row.actor, row.method, row.via, row.created_at], [id, "human_cli", "touch_id", null, MC_T0 + 2000]);
  db.close();
});

test("confirmCli: every refusal becomes McStop with the needs-your-key text, Windows its own text", async () => {
  const { db } = tmpDb();
  const req = passRequest();
  const reasons: ConfirmRefusal[] = ["not_person", "not_enrolled", "cancelled", "expired", "invalid", "helper_outdated"];
  for (const reason of reasons) {
    const port = fakeApprovalPort({ refuse: reason });
    await asTerminal(async () => {
      await assert.rejects(confirmCli({}, port, db, fakeVerifier(), req, MC_T0), (err: unknown) => {
        assert.ok(err instanceof McStop, reason);
        assert.equal(err.message, needsKeyText("align mission pass"));
        assert.equal(err.message, "align mission pass needs your approval key. Run it yourself in a terminal; you will be asked to confirm with Touch ID or your approval key.");
        assert.equal(err.code, 1);
        assert.ok(err.hint.length > 0, reason);
        if (reason === "helper_outdated") assert.equal(err.hint, HELPER_OUTDATED_TEXT);
        if (reason === "not_person") assert.equal(err.hint, PERSON_ONLY_HINT);
        return true;
      });
    });
    assert.equal(port.requests.length, 1);
  }
  // A port that reports no key support, and a Windows port, give the Windows text; the Windows port is never asked.
  const unsupported = fakeApprovalPort({ refuse: "unsupported_platform" });
  const winText = windowsRelaxText("align mission pass");
  assert.ok(winText.startsWith("align mission pass needs") && winText.endsWith(WINDOWS_RELAX_TEXT), "names the refused command");
  // D21: the phone remote cannot be set up on Windows yet (align remote slack setup is refused there), so no phone
  // approval is promised.
  assert.doesNotMatch(WINDOWS_RELAX_TEXT, /align remote|phone|Slack/i, "promises no phone approval");
  assert.doesNotMatch(windowsOverrideText("This command"), /align remote|phone|Slack/i, "nor does the text for a command that loosens no lock");
  // An agent's lock has an end time the person never typed: the text names the lock's own end, not a --ttl they gave.
  assert.doesNotMatch(WINDOWS_RELAX_TEXT, /you gave|--ttl/, "true for agent locks too");
  assert.match(WINDOWS_RELAX_TEXT, /ends on its own at its end time; align mode status shows it\.$/);
  await asTerminal(() => assert.rejects(confirmCli({}, unsupported, db, fakeVerifier(), req, MC_T0), { message: winText }));
  const win = fakeApprovalPort({ platform: "win32" });
  await asTerminal(() => assert.rejects(confirmCli({}, win, db, fakeVerifier(), req, MC_T0), { message: winText }));
  assert.equal(win.requests.length, 0);
  // A command that loosens no lock (mission enable) is not told about locks or --ttl; the supervise commands asked only
  // while a lock is live keep the lock text.
  const override = (command: "mission_enable" | "supervise_uninstall"): RelaxRequest => ({
    kind: "cli_override", what: relaxWhat("cli_override", { command, target: "/synthetic/home/.align-local", sha256: "0".repeat(64) }), statement: "Synthetic override?",
  });
  await asTerminal(() => assert.rejects(confirmCli({}, win, db, fakeVerifier(), override("mission_enable"), MC_T0), { message: windowsOverrideText("align mission enable") }));
  assert.doesNotMatch(windowsOverrideText("align mission enable"), /lock|--ttl/);
  await asTerminal(() => assert.rejects(confirmCli({}, win, db, fakeVerifier(), override("supervise_uninstall"), MC_T0), { message: windowsRelaxText("align supervise uninstall") }));
  assert.equal(win.requests.length, 0);
  // An approval that does not verify, or arrives too late, is refused the same way.
  const port = fakeApprovalPort();
  await asTerminal(() => assert.rejects(confirmCli({}, port, db, fakeVerifier({ deviceId: "dev_synthetic_02" }), req, MC_T0), { message: needsKeyText("align mission pass") }));
  await asTerminal(() => assert.rejects(confirmCli({}, port, db, fakeVerifier(), req, MC_T0 + RELAX_FRESH_MS + 1), { message: needsKeyText("align mission pass") }));
  const throwing = { platform: "linux" as const, confirm: async () => { throw new Error("helper crashed"); } };
  await asTerminal(() => assert.rejects(confirmCli({}, throwing, db, fakeVerifier(), req, MC_T0), McStop));
  assert.equal(rowsOf(db).length, 0);
  db.close();
});

test("confirmCli names the command in its refusals", async () => {
  const { db } = tmpDb();
  const cases: [RelaxRequest, string][] = [
    [{ kind: "fleet_resume", what: relaxWhat("fleet_resume", { scope: "call_off", since: MC_T0 }), statement: "s" }, "align fleet call off"],
    [{ kind: "fleet_resume", what: relaxWhat("fleet_resume", { scope: "resume_all", paused_sha256: "e".repeat(64) }), statement: "s" }, "align fleet resume-all"],
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "mission_enable", target: "synthetic/repo", sha256: "f".repeat(64) }), statement: "s" }, "align mission enable"],
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "supervise_install_change", target: "/synthetic/home", sha256: "f".repeat(64) }), statement: "s" }, "align supervise install"],
    // A command with no label falls back to plain words.
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "synthetic_unlabelled", target: "/synthetic/cache", sha256: "f".repeat(64) }), statement: "s" }, "This command"],
    // PR 6 task 14: deleting cache folders and archiving finished folders.
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "clean_caches", target: "2 folders", sha256: "f".repeat(64) }), statement: "s" }, "align clean --caches"],
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "clean_archive", target: "/synthetic/archive", sha256: "f".repeat(64) }), statement: "s" }, "align clean --archive-to"],
    // PR 5: setting up the phone remote, and letting Align switch a mission's harness without asking.
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "remote_setup", target: "C0TEST0001", sha256: "f".repeat(64) }), statement: "s" }, "align remote slack setup"],
    [{ kind: "cli_override", what: relaxWhat("cli_override", { command: "failover_auto_on", target: "ms_0000aaaa0000aaaa", sha256: "f".repeat(64) }), statement: "s" }, "align mission failover --auto on"],
    [{ kind: "boundary_remove", what: relaxWhat("boundary_remove", { boundary_id: "pb_1" }), statement: "s" }, "align boundary remove"],
    [{ kind: "action_approve", what: relaxWhat("action_approve", { action_id: "ea_1", payload_sha256: "a".repeat(64) }), statement: "s" }, "align approve-action"],
  ];
  for (const [req, label] of cases) {
    await asTerminal(() => assert.rejects(confirmCli({}, fakeApprovalPort({ refuse: "cancelled" }), db, fakeVerifier(), req, MC_T0), { message: needsKeyText(label) }));
    await assert.rejects(confirmCli({ CLAUDECODE: "1" }, fakeApprovalPort(), db, fakeVerifier(), req, MC_T0), { message: personOnlyText(label) });
  }
  db.close();
});

test("confirmCli: time spent in the approval window does not make a new decision look stale", async () => {
  const { db } = tmpDb();
  const clock = fakeClock();
  const req = passRequest();
  // The person takes 125 seconds (a first-time key setup, then Touch ID). The decision is signed when they answer.
  const slow = fakeApprovalPort({ now: () => clock.advance(125_000) });
  const id = await asTerminal(() => confirmCli({}, slow, db, fakeVerifier(), req, MC_T0, clock.now));
  assert.match(id, /^hc_[0-9a-f]{16}$/);
  const [row] = rowsOf(db);
  assert.deepEqual([row.decided_at, row.created_at], [MC_T0 + 125_000, MC_T0 + 125_000]);
  // A decision signed long before the command started is still refused.
  const { db: db2 } = tmpDb();
  const old = fakeApprovalPort({ now: () => MC_T0 - RELAX_FRESH_MS - 1 });
  await asTerminal(() => assert.rejects(confirmCli({}, old, db2, fakeVerifier(), req, MC_T0, fakeClock().now), { message: needsKeyText("align mission pass") }));
  assert.equal(rowsOf(db2).length, 0);
  db.close();
  db2.close();
});

test("confirmCli: the not_enrolled hint names the platform the approval port runs on", async () => {
  const { db } = tmpDb();
  const req = passRequest();
  const hints: Record<string, string> = {};
  for (const platform of ["darwin", "linux"] as const) {
    await asTerminal(() =>
      assert.rejects(confirmCli({}, fakeApprovalPort({ platform, refuse: "not_enrolled" }), db, fakeVerifier(), req, MC_T0, fakeClock().now), (err: unknown) => {
        assert.ok(err instanceof McStop);
        hints[platform] = err.hint;
        return true;
      }),
    );
  }
  assert.equal(hints.darwin, notEnrolledHint("darwin"));
  assert.match(hints.darwin, /Touch ID/);
  // The key accepts the login password (userPresence), so no Touch ID hardware is required; SSH sessions cannot show it.
  assert.match(hints.darwin, /password or Touch ID/);
  assert.doesNotMatch(hints.darwin, /Mac with Touch ID/);
  assert.match(hints.darwin, /not over SSH/);
  assert.doesNotMatch(hints.darwin, /Linux|allow-software-key/);
  assert.equal(hints.linux, notEnrolledHint("linux"));
  assert.match(hints.linux, /--allow-software-key/);
  assert.match(hints.linux, /ALIGN_ALLOW_SOFTWARE_KEY=1/);
  db.close();
});

test("the signature cache is keyed by the verifier's device id: one verifier object whose key changes checks again", async () => {
  const { db } = tmpDb();
  const req = passRequest();
  const id = recordConfirmation(db, req, await proofFor(req), "human_cli", null, fakeVerifier(), MC_T0);
  // align-d keeps one verifier object and reads the enrolled key through it, so the key can change under it.
  let current = fakeVerifier();
  const verifier: ProofVerifier = { covers: (what, proof) => current.covers(what, proof), deviceId: () => current.deviceId() };
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", () => true), true);
  current = fakeVerifier({ deviceId: "dev_synthetic_02" });
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", () => true), false, "the old key's cached result is not reused");
  assert.equal(current.checks.length, 1, "the signature is checked again under the new key");
  current = fakeVerifier({ deviceId: null });
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", () => true), false, "no key enrolled");
  current = fakeVerifier();
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", () => true), true, "the original key verifies again");
  db.close();
});

// ---- The production port and verifier (B10 rules 1 and 2, D32) ---------------------------------------------------

/** A supervision home whose ledger is open, with the supervision env a CLI command would get. */
function supervisionHome(): { db: Db; home: string; env: NodeJS.ProcessEnv } {
  const { db, home } = tmpDb();
  return { db, home, env: { HOME: path.dirname(home), ALIGN_HOME: home } };
}

function refusalOf(answer: ConfirmedRelax | { readonly refused: ConfirmRefusal }): ConfirmRefusal | null {
  return "refused" in answer ? answer.refused : null;
}

function approved(answer: ConfirmedRelax | { readonly refused: ConfirmRefusal }): ConfirmedRelax {
  assert.ok(!("refused" in answer), `refused: ${JSON.stringify(answer)}`);
  return answer;
}

test("v3ApprovalPort: the first pass sets up the key in approvals/, never v3/, and the proof verifies through v3ProofVerifier", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const helper = softwareHelper(clock.now);
  const errs: string[] = [];
  const port = v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin", io: { err: (t) => void errs.push(t) } });
  assert.equal(port.platform, "darwin");
  const req = passRequest();
  const answer = approved(await port.confirm(req));
  assert.equal(helper.enrollments.length, 1, "no key yet: the Mac sets one up first");
  assert.equal(helper.calls.length, 1);
  const [challenge] = helper.calls;
  assert.equal(challenge.kind, "relax");
  assert.equal(challenge.statement, `${req.statement}\n\n${APPROVE_ONLY_TEXT}`);
  assert.deepEqual(challenge.choices, ["always"]);
  assert.equal(answer.method, "touch_id");
  assert.equal(answer.decided_at, clock.now());
  assert.equal(JSON.parse(answer.payload).kind, "relax");
  // D32: the key and its decisions are in approvals/; v3/ does not exist, so the v3 gate is not armed.
  assert.equal(fs.statSync(path.join(approvalsHome(home), "state.db")).isFile(), true);
  assert.equal(fs.statSync(approvalsHome(home)).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(home, "v3")), false);
  assert.equal(gateArmed(home, {}), false);
  assert.deepEqual(errs, [], "a Touch ID key has no passphrase line");
  // The verifier reads the same store read-only and covers exactly what was signed.
  const verifier = v3ProofVerifier(home, { now: clock.now });
  try {
    assert.equal(verifier.deviceId(), helper.deviceId);
    assert.equal(verifier.covers(req.what, answer), true);
    assert.equal(verifier.covers(passRequest(MC_T0 + 24 * HOUR + 1).what, answer), false, "another until");
    assert.equal(verifier.covers(req.what, { payload: answer.payload, signature: answer.signature.replace(/^./, (c) => (c === "A" ? "B" : "A")) }), false);
    const id = recordConfirmation(db, req, answer, "human_cli", null, verifier, clock.now());
    assert.equal(confirmationCovers(db, verifier, id, "mission_pass", (what) => canonicalJson(what) === req.what), true);
    // A second relax needs no new key: one more window, the same device.
    const second = approved(await port.confirm(passRequest(MC_T0 + 2 * HOUR)));
    assert.equal(helper.enrollments.length, 1);
    assert.equal(helper.calls.length, 2);
    assert.equal(verifier.covers(passRequest(MC_T0 + 2 * HOUR).what, second), true);
    assert.equal(fs.existsSync(path.join(home, "v3")), false);
  } finally {
    verifier.close();
    db.close();
  }
});

test("v3ApprovalPort: a cancelled or unanswered window, or a key that cannot be set up, is a refusal that changes nothing", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const helper = softwareHelper(clock.now);
  const port = v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin", io: { err: () => {} } });
  helper.scriptEnroll("cancel");
  assert.equal(refusalOf(await port.confirm(passRequest())), "cancelled");
  helper.scriptEnroll("timeout");
  assert.equal(refusalOf(await port.confirm(passRequest())), "expired");
  helper.scriptEnroll("unavailable");
  assert.equal(refusalOf(await port.confirm(passRequest())), "not_enrolled");
  assert.equal(helper.calls.length, 0, "no relax window without a key");
  approved(await port.confirm(passRequest()));
  helper.script("cancel");
  assert.equal(refusalOf(await port.confirm(passRequest())), "cancelled");
  helper.script("timeout");
  assert.equal(refusalOf(await port.confirm(passRequest())), "expired");
  helper.script("unavailable");
  assert.equal(refusalOf(await port.confirm(passRequest())), "invalid", "a plain failure is not an outdated helper");
  // A request whose what is not canonical JSON of its own kind, or that has no statement, never reaches a window.
  const before = helper.calls.length;
  assert.equal(refusalOf(await port.confirm({ ...passRequest(), what: '{ "kind": "mission_pass" }' })), "invalid");
  assert.equal(refusalOf(await port.confirm({ ...passRequest(), what: relaxWhat("boundary_remove", { boundary_id: "pb_0000aaaa0000aaaa" }) })), "invalid");
  assert.equal(refusalOf(await port.confirm({ ...passRequest(), statement: "  " })), "invalid");
  assert.equal(helper.calls.length, before);
  assert.equal(fs.existsSync(path.join(home, "v3")), false);
  db.close();
});

test("v3ApprovalPort: a helper that rejects kind relax is helper_outdated, through confirmCli as well", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const inner = softwareHelper(clock.now);
  // A helper built before kind relax existed: it can set up a key, but refuses a relax window as an unknown kind.
  const outdated: HelperPort = {
    enroll: (c) => inner.enroll(c),
    decide: async (c) => (c.kind === "relax" ? { status: "unavailable", reason: "unsupported_kind" } : inner.decide(c)),
  };
  const port = v3ApprovalPort(env, { helper: outdated, now: clock.now, platform: "darwin", io: { err: () => {} } });
  assert.equal(refusalOf(await port.confirm(passRequest())), "helper_outdated");
  await asTerminal(() => assert.rejects(confirmCli({}, port, db, v3ProofVerifier(home), passRequest(), clock.now(), clock.now), (err: unknown) => {
    assert.ok(err instanceof McStop);
    assert.equal(err.message, needsKeyText("align mission pass"));
    assert.equal(err.hint, HELPER_OUTDATED_TEXT);
    return true;
  }));
  assert.equal(rowsOf(db).length, 0);
  db.close();
});

test("v3ApprovalPort: swiftHelper maps the helper program's bad_kind refusal to helper_outdated", { skip: process.platform === "win32" ? "the fake helper program is a POSIX script" : false }, async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  // Set up the key first with the software double, then answer the relax window with an outdated helper program.
  approved(await v3ApprovalPort(env, { helper: softwareHelper(clock.now), now: clock.now, platform: "darwin" }).confirm(passRequest()));
  const dir = tmpDir("align-mc-helper-");
  const binary = path.join(dir, "align-confirm-helper");
  const shebang = /\s/.test(process.execPath) ? "/usr/bin/env node" : process.execPath;
  fs.writeFileSync(binary, `#!${shebang}\nprocess.stdout.write(JSON.stringify({ status: "invalid", reason: "bad_kind" }) + "\\n", () => process.exit(2));\n`, { mode: 0o700 });
  const helper = swiftHelper({ binary, keyPath: path.join(dir, "key.blob"), tmpDir: path.join(dir, "tmp") });
  // swiftHelper times its window on the wall clock, so this port does too.
  const port = v3ApprovalPort(env, { helper, platform: "darwin" });
  assert.equal(refusalOf(await port.confirm(passRequest())), "helper_outdated");
  assert.equal(fs.existsSync(path.join(home, "v3")), false);
  db.close();
});

test("swiftHelper.decide reports bad_kind as an unsupported kind only for a decision kind, never for an enroll challenge", { skip: process.platform === "win32" ? "the fake helper program is a POSIX script" : false }, async () => {
  // The helper program gives bad_kind both when it is older than a kind (relax) and when an enroll challenge is sent
  // to --decide, which it always refuses. Only the first means the helper is out of date.
  const dir = tmpDir("align-mc-helper-kind-");
  const binary = path.join(dir, "align-confirm-helper");
  const shebang = /\s/.test(process.execPath) ? "/usr/bin/env node" : process.execPath;
  fs.writeFileSync(binary, `#!${shebang}\nprocess.stdout.write(JSON.stringify({ status: "invalid", reason: "bad_kind" }) + "\\n", () => process.exit(2));\n`, { mode: 0o700 });
  const helper = swiftHelper({ binary, keyPath: path.join(dir, "key.blob"), tmpDir: path.join(dir, "tmp") });
  // swiftHelper checks expiry on the wall clock, so these challenges are issued now.
  const challengeOf = (kind: Challenge["kind"], statement: string): Challenge => {
    const issuedAt = Date.now();
    return {
      v: 1, id: "ch_" + "c".repeat(64), nonce: "d".repeat(32), salt: "00", kind, issuedAt, expiresAt: issuedAt + 120_000, policyRev: 1,
      statement, statementSha256: sha256(statement), choices: kind === "enroll" ? ["always"] : ["always", "once"],
    };
  };
  assert.deepEqual(await helper.decide(challengeOf("relax", "Let agents work on a synthetic mission without asking?")),
    { status: "unavailable", reason: "unsupported_kind" });
  assert.deepEqual(await helper.decide(challengeOf("enroll", "Set up a synthetic approval key on this computer?")), { status: "unavailable" });
  assert.equal(fs.existsSync(path.join(dir, "key.blob")), false);
  assert.deepEqual(fs.readdirSync(path.join(dir, "tmp")), [], "each challenge file is removed");
});

test("v3ApprovalPort: on a Mac the helper program is put in place before every window; a failure refuses", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const helper = softwareHelper(clock.now);
  const installs: V3Config[] = [];
  const errs: string[] = [];
  const port = v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin", installHelper: (cfg) => void installs.push(cfg), io: { err: (t) => void errs.push(t) } });
  approved(await port.confirm(passRequest()));
  approved(await port.confirm(passRequest()));
  assert.equal(installs.length, 2, "once per window, key or not (a sha compare replaces an outdated helper)");
  assert.equal(installs[0].home, approvalsHome(home));
  // Linux never installs the Mac helper.
  const linuxInstalls: V3Config[] = [];
  approved(await v3ApprovalPort(env, { helper, now: clock.now, platform: "linux", installHelper: (cfg) => void linuxInstalls.push(cfg) }).confirm(passRequest()));
  assert.equal(linuxInstalls.length, 0);
  // A helper that cannot be put in place (the real v3 Stop, whose next step names `align on`): an existing Touch ID key
  // cannot be used and no key can be set up; both are helper_outdated, and nothing tells the person to run align on.
  const fail = () => { throw new Stop("The approval window program is not built.", "Install the Xcode command line tools, run `npm run build:confirm-helper` in the align-agent package, then run `align on` again."); };
  assert.equal(refusalOf(await v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin", installHelper: fail, io: { err: (t) => void errs.push(t) } }).confirm(passRequest())), "helper_outdated");
  assert.deepEqual(errs, ["The approval window program is not built."]);
  const fresh = supervisionHome();
  const freshHelper = softwareHelper(clock.now);
  const freshErrs: string[] = [];
  assert.equal(refusalOf(await v3ApprovalPort(fresh.env, { helper: freshHelper, now: clock.now, platform: "darwin", installHelper: fail, io: { err: (t) => void freshErrs.push(t) } }).confirm(passRequest())), "helper_outdated");
  assert.equal(freshHelper.enrollments.length, 0);
  // Through confirmCli, as a command shows it: the window program's hint, never `align on`.
  const stop = await asTerminal(() => confirmCli(fresh.env,
    v3ApprovalPort(fresh.env, { helper: freshHelper, now: clock.now, platform: "darwin", installHelper: fail, io: { err: (t) => void freshErrs.push(t) } }),
    fresh.db, anyVerifier(), passRequest(), clock.now()).then(() => null, (e: unknown) => e as McStop));
  assert.ok(stop instanceof McStop);
  assert.equal(stop.hint, HELPER_OUTDATED_TEXT);
  assert.match(HELPER_OUTDATED_TEXT, /npm run build:confirm-helper/);
  for (const line of [...errs, ...freshErrs, stop.message, stop.hint]) assert.doesNotMatch(line, /align on/, line);
  db.close();
  fresh.db.close();
});

test("v3ApprovalPort: Windows is refused before anything is created", async () => {
  const { db, home, env } = supervisionHome();
  const helper = softwareHelper(() => MC_T0);
  const port = v3ApprovalPort(env, { helper, now: () => MC_T0, platform: "win32" });
  assert.equal(port.platform, "win32");
  assert.equal(refusalOf(await port.confirm(passRequest())), "unsupported_platform");
  assert.equal(helper.enrollments.length + helper.calls.length, 0);
  assert.equal(fs.existsSync(approvalsHome(home)), false);
  assert.equal(fs.existsSync(path.join(home, "v3")), false);
  db.close();
});

test("v3ApprovalPort: Linux sets up a software key only with --allow-software-key or ALIGN_ALLOW_SOFTWARE_KEY=1", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const helper = softwareHelper(clock.now);
  assert.equal(refusalOf(await v3ApprovalPort(env, { helper, now: clock.now, platform: "linux" }).confirm(passRequest())), "not_enrolled");
  assert.equal(refusalOf(await v3ApprovalPort({ ...env, ALIGN_ALLOW_SOFTWARE_KEY: "true" }, { helper, now: clock.now, platform: "linux" }).confirm(passRequest())), "not_enrolled");
  assert.equal(helper.enrollments.length, 0, "no key setup window without the opt-in");
  // The refusal reaches the person as the needs-your-key text with the Linux hint.
  await asTerminal(() => assert.rejects(confirmCli({}, v3ApprovalPort(env, { helper, now: clock.now, platform: "linux" }), db, nullProofVerifier(), passRequest(), clock.now(), clock.now),
    { message: needsKeyText("align mission pass") }));
  approved(await v3ApprovalPort({ ...env, ALIGN_ALLOW_SOFTWARE_KEY: "1" }, { helper, now: clock.now, platform: "linux" }).confirm(passRequest()));
  assert.equal(helper.enrollments.length, 1);
  // With a key in place, no opt-in is needed for the next window.
  approved(await v3ApprovalPort(env, { helper, now: clock.now, platform: "linux" }).confirm(passRequest()));
  const other = supervisionHome();
  approved(await v3ApprovalPort(other.env, { helper: softwareHelper(clock.now), now: clock.now, platform: "linux", allowSoftwareKey: true }).confirm(passRequest()));
  assert.equal(fs.existsSync(path.join(home, "v3")), false);
  db.close();
  other.db.close();
});

test("a software key set up without a passphrase prints the warning once; with a passphrase it prints nothing", async () => {
  const clock = fakeClock();
  const plain = supervisionHome();
  const errs: string[] = [];
  const helper = terminalKeyHelper(plain.home, { passphrase: null, now: clock.now });
  const port = v3ApprovalPort(plain.env, { helper, now: clock.now, platform: "linux", allowSoftwareKey: true, io: { err: (t) => void errs.push(t) } });
  const first = approved(await port.confirm(passRequest()));
  assert.equal(first.method, "tty_ed25519");
  approved(await port.confirm(passRequest(MC_T0 + 2 * HOUR)));
  assert.deepEqual(errs, [KEY_WITHOUT_PASSPHRASE_TEXT], "once, at key setup");
  assert.equal(helper.opened(), 3, "one setup window and two relax windows");
  assert.ok(helper.written.some((t) => t.includes(APPROVE_ONLY_TEXT)), "the terminal window shows the last line");
  assert.equal(approvalKeyWithoutPassphrase(plain.home), true);
  const verifier = v3ProofVerifier(plain.home, { now: clock.now, accepts: (k) => keyAccepted(k, "linux") });
  assert.equal(verifier.covers(passRequest().what, first), true);
  verifier.close();

  const locked = supervisionHome();
  const quiet: string[] = [];
  const withPass = terminalKeyHelper(locked.home, { passphrase: "synthetic-passphrase-1", now: clock.now });
  approved(await v3ApprovalPort(locked.env, { helper: withPass, now: clock.now, platform: "linux", allowSoftwareKey: true, io: { err: (t) => void quiet.push(t) } }).confirm(passRequest()));
  assert.deepEqual(quiet, []);
  assert.equal(approvalKeyWithoutPassphrase(locked.home), false);
  // No key at all: false, and nothing is created by asking.
  const empty = tmpDir("align-mc-nokey-");
  assert.equal(approvalKeyWithoutPassphrase(empty), false);
  assert.deepEqual(fs.readdirSync(empty), []);
  plain.db.close();
  locked.db.close();
});

test("on a Mac a software key counts as no key: what it signed does not verify, the person is told once, and their next approval replaces it", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  // What a program can do that acts as Linux: set up a software key with a passphrase of its own, and sign with it.
  const other = terminalKeyHelper(home, { passphrase: "synthetic-passphrase-2", now: clock.now });
  const req = passRequest();
  const forged = approved(await v3ApprovalPort(env, { helper: other, now: clock.now, platform: "linux", allowSoftwareKey: true }).confirm(req));
  const key = (platform: NodeJS.Platform, e: NodeJS.ProcessEnv = {}) => {
    const v = v3ProofVerifier(home, { now: clock.now, accepts: (k) => keyAccepted(k, platform, e) });
    const seen = { covers: v.covers(req.what, forged), device: v.deviceId() !== null };
    v.close();
    return seen;
  };
  assert.deepEqual(key("linux"), { covers: true, device: true });
  assert.deepEqual(key("darwin"), { covers: false, device: false });
  // The person's own setting counts, except in a shell that carries an agent's marker.
  assert.deepEqual(key("darwin", { ALIGN_ALLOW_SOFTWARE_KEY: "1" }), { covers: true, device: true });
  assert.deepEqual(key("darwin", { ALIGN_ALLOW_SOFTWARE_KEY: "1", CLAUDECODE: "1" }), { covers: false, device: false });

  const accepts = (k: Parameters<typeof keyAccepted>[0]) => keyAccepted(k, "darwin", {});
  const base = v3ProofVerifier(home, { now: clock.now, accepts });
  const watch = startLockWatch({ db, home, base, accepts, intervalMs: null, now: clock.now, log: () => {} });
  try {
    watch.reconcile();
    watch.reconcile();
    assert.equal(watch.pin.pinned(), null);
    const notes = () => db.prepare("SELECT severity, title, body FROM notifications WHERE channel = 'terminal'").all().map((r) => ({ ...r }));
    assert.deepEqual(notes(), [{ severity: "high", title: "Align refused an approval key", body: KEY_REFUSED_TEXT }]);
    // The person's next command sets up a Touch ID key in its place, and the running align-d accepts that one.
    const mine = softwareHelper(clock.now);
    const answer = approved(await v3ApprovalPort(env, { helper: mine, now: clock.now, platform: "darwin" }).confirm(req));
    assert.equal(answer.method, "touch_id");
    assert.equal(mine.enrollments.length, 1);
    assert.deepEqual([watch.verifier.covers(req.what, answer), watch.verifier.covers(req.what, forged)], [true, false]);
    assert.equal(watch.pin.pinned()?.device_id, mine.deviceId);
  } finally {
    watch.stop();
    base.close();
    db.close();
  }
});

test("v3ProofVerifier: no approvals folder verifies nothing and creates nothing; a key set up later verifies without a restart", async () => {
  const { db, home, env } = supervisionHome();
  const before = fs.readdirSync(home).sort();
  const clock = fakeClock();
  const verifier = v3ProofVerifier(home, { now: clock.now });
  const req = passRequest();
  assert.equal(verifier.deviceId(), null);
  assert.equal(verifier.covers(req.what, { payload: "{}", signature: "AAAA" }), false);
  assert.equal(confirmationCovers(db, verifier, "hc_0000000000000000", "mission_pass", () => true), false);
  assert.deepEqual(fs.readdirSync(home).sort(), before, "no approvals/ and no v3/");
  // align-d started first; the person then sets up a key with their first relax.
  const helper = softwareHelper(clock.now);
  const answer = approved(await v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin" }).confirm(req));
  assert.equal(verifier.covers(req.what, answer), true, "the store is opened once it exists");
  assert.equal(verifier.deviceId(), null, "the device id is read at most every few seconds");
  clock.advance(VERIFIER_DEVICE_TTL_MS);
  assert.equal(verifier.deviceId(), helper.deviceId);
  const id = recordConfirmation(db, req, answer, "human_cli", null, verifier, clock.now());
  assert.equal(confirmationCovers(db, verifier, id, "mission_pass", () => true), true);
  assert.equal(fs.existsSync(path.join(home, "v3")), false);
  assert.equal(gateArmed(home, {}), false);
  verifier.close();
  db.close();
});

test("an align-d started before any key exists verifies the first pass without a restart and raises one key set up notification", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const lines: string[] = [];
  // align-d's lock watch over a home with no approvals folder: nothing is pinned, nothing verifies, nothing is created.
  const base = v3ProofVerifier(home, { now: clock.now });
  const watch = startLockWatch({ db, home, base, intervalMs: null, now: clock.now, log: (l) => void lines.push(l) });
  try {
    assert.equal(watch.pin.pinned(), null);
    assert.equal(watch.verifier.deviceId(), null);
    assert.equal(fs.existsSync(approvalsHome(home)), false);
    // The person runs their first relaxing command: the key is set up then, in another process (the CLI).
    const helper = softwareHelper(clock.now);
    const req = passRequest();
    const answer = approved(await v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin" }).confirm(req));
    const cli = v3ProofVerifier(home, { now: clock.now });
    const id = recordConfirmation(db, req, answer, "human_cli", null, cli, clock.now());
    cli.close();
    // align-d verifies it at once with its pinned verifier: the first key it sees is pinned.
    assert.equal(confirmationCovers(db, watch.verifier, id, "mission_pass", (w) => canonicalJson(w) === req.what), true);
    assert.equal(watch.pin.pinned()?.device_id, helper.deviceId);
    assert.equal(watch.verifier.deviceId(), helper.deviceId);
    assert.deepEqual(readPinFile(home), { v: 1, device_id: helper.deviceId, pinned_at: clock.now() });
    assert.equal(fs.statSync(pinFile(home)).mode & 0o777, 0o600);
    // The next reconcile queues exactly one high notification naming the key; later ones queue nothing more.
    watch.reconcile();
    clock.advance(1_000);
    watch.reconcile();
    watch.reconcile();
    // One row per notice: its terminal row (a high notice also goes to desktop and slack, PR 5 channel defaults).
    const notes = db.prepare("SELECT severity, source_type, body FROM notifications WHERE channel = 'terminal'").all().map((r) => ({ ...r }));
    assert.deepEqual(notes, [{ severity: "high", source_type: "attention", body: keySetUpText(helper.deviceId) }]);
    assert.ok(keySetUpText(helper.deviceId).includes(`(${helper.deviceId})`), "the person can tell which key it was");
    assert.deepEqual(lines, [], "no stderr line for a key that was set up");
    assert.equal(fs.existsSync(path.join(home, "v3")), false);
    // The key keeps working after align-d restarts (it is pinned again from pin.json, D33), so the notification
    // promises no end.
    assert.doesNotMatch(keySetUpText(helper.deviceId), /until|restart/);
    watch.stop();
    const again = startLockWatch({ db, home, base, intervalMs: null, now: clock.now, log: (l) => void lines.push(l) });
    try {
      assert.equal(again.pin.pinned()?.device_id, helper.deviceId);
      assert.equal(confirmationCovers(db, again.verifier, id, "mission_pass", (w) => canonicalJson(w) === req.what), true);
      again.reconcile();
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE channel = 'terminal'").get()?.n, 1, "the restart raises nothing");
      assert.deepEqual(lines, []);
    } finally {
      again.stop();
    }
  } finally {
    watch.stop();
    base.close();
    db.close();
  }
});

test("an align-d started with a key already set up and no pin.json says a key was set up, once, naming it; a restart with the pin says nothing", async () => {
  const { db, home, env } = supervisionHome();
  const clock = fakeClock();
  const lines: string[] = [];
  // A key set up while align-d was not running (stopped, or not installed yet): no pin.json names it.
  const helper = softwareHelper(clock.now);
  const req = passRequest();
  approved(await v3ApprovalPort(env, { helper, now: clock.now, platform: "darwin" }).confirm(req));
  assert.equal(fs.existsSync(pinFile(home)), false);
  const base = v3ProofVerifier(home, { now: clock.now });
  const watch = startLockWatch({ db, home, base, intervalMs: null, now: clock.now, log: (l) => void lines.push(l) });
  try {
    assert.equal(watch.pin.pinned()?.device_id, helper.deviceId);
    watch.reconcile();
    watch.reconcile();
    const notes = db.prepare("SELECT severity, body FROM notifications WHERE channel = 'terminal'").all().map((r) => ({ ...r }));
    assert.deepEqual(notes, [{ severity: "high", body: keySetUpText(helper.deviceId) }]);
    watch.stop();
    const again = startLockWatch({ db, home, base, intervalMs: null, now: clock.now, log: (l) => void lines.push(l) });
    try {
      again.reconcile();
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE channel = 'terminal'").get()?.n, 1, "pin.json names the same key: nothing more");
    } finally {
      again.stop();
    }
  } finally {
    watch.stop();
    base.close();
    db.close();
  }
});

test("relaxStatement adds the last line once", () => {
  assert.equal(relaxStatement("Let agents work on relay-refactor without asking for 24 hours?"), `Let agents work on relay-refactor without asking for 24 hours?\n\n${APPROVE_ONLY_TEXT}`);
  assert.equal(relaxStatement(relaxStatement("Remove the boundary?")), relaxStatement("Remove the boundary?"));
});

test("the prune and the readers order confirmations the same way: by the decision time signed inside the proof first", () => {
  assert.equal(PRUNE_DECISION_ORDER, NEWEST_DECISION_ORDER);
  assert.match(NEWEST_DECISION_ORDER, /^CASE WHEN json_valid\(decision_payload\) THEN json_extract\(decision_payload, '\$\.decided_at'\) END DESC, /);
});

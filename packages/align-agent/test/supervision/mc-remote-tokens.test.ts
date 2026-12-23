// Remote approval tokens and remote proofs (src/supervision/remote/tokens.ts, PLAN PR 5 task 9): minting, the checks
// of consumeToken in order, single use, message binding, the per-process key, and the proof verifier that accepts a
// remote proof only for an approved send or a Mission Pass. Every action id, payload hash, user, workspace, message
// reference and key in this file is SYNTHETIC. The clock is injected (MC_T0) and the random source is a counter, so
// nothing here depends on the wall clock.
import "./mc-support/no-network.ts";
import { assertNoShimRun } from "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/supervision/db/open.ts";
import { anyVerifier, nullProofVerifier, relaxWhat } from "../../src/supervision/engine/confirm.ts";
import { REMOTE_TOKEN_TTL_MS } from "../../src/supervision/engine/mc-thresholds.ts";
import {
  RETIRED_DECISION, TOKEN_SHAPE, bindMessage, consumeToken, getToken, mintToken, newTokenKey, pruneTokens, remoteProof, remoteVerifier, retireToken, tokenHash,
  type TokenKey,
} from "../../src/supervision/remote/tokens.ts";
import type { RemoteButton, RemoteDecisionEvent } from "../../src/supervision/remote/transport.ts";
import { MC_T0 } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const T = MC_T0;
const ACTION = "ea_0123456789ab";
const H = createHash("sha256").update("synthetic payload one").digest("hex");
const REF = "C0TEST0001:1700000000.000100";
const USER = "U0TEST0001";
const TEAM = "T0TEST0001";

/** A random source that never touches the system: call n of seed s gives the first bytes of sha256("s:n"). */
function counterBytes(seed = 0): (n: number) => Buffer {
  let calls = 0;
  return (n) => {
    calls += 1;
    return Buffer.from(createHash("sha256").update(`synthetic:${seed}:${calls}`).digest().subarray(0, n));
  };
}

interface Rig { db: Db; key: TokenKey; random: (n: number) => Buffer }
function rig(): Rig {
  const random = counterBytes(1);
  return { db: tmpDb().db, key: newTokenKey(counterBytes(100)), random };
}

/** A second ledger holding the same token rows, so a test can ask what an unedited row would answer without spending it. */
function rigCopy(r: Rig): Db {
  const copy = tmpDb().db;
  for (const row of r.db.prepare("SELECT * FROM remote_tokens").all() as Record<string, unknown>[]) {
    const cols = Object.keys(row);
    copy.prepare(`INSERT INTO remote_tokens (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(cols.map((c) => row[c]) as (string | number | null)[]));
  }
  return copy;
}

function mint(r: Rig, over: Partial<{ action_kind: "external_action" | "failover" | "watch" | "relax" | "test"; action_id: string; payload_sha256: string; allowed: RemoteButton[]; now: number; bind: string | null }> = {}): string {
  const token = mintToken(r.db, r.key, {
    transport: "slack", action_kind: over.action_kind ?? "external_action", action_id: over.action_id ?? ACTION, payload_sha256: over.payload_sha256 ?? H,
    allowed: over.allowed ?? ["approve", "deny", "pause"],
  }, over.now ?? T, r.random);
  if (over.bind !== null) bindMessage(r.db, token, over.bind ?? REF);
  return token;
}

const press = (token: string, over: Partial<RemoteDecisionEvent> = {}): RemoteDecisionEvent => ({
  transport: "slack", actor_id: USER, action_id: ACTION, approval_token: token, decision: "approve", received_at: T, team_id: TEAM, message_ref: REF, ...over,
});

const rawRow = (db: Db, token: string): Record<string, unknown> => ({ ...(db.prepare("SELECT * FROM remote_tokens WHERE token_hash = ?").get(tokenHash(token)) as Record<string, unknown>) });

test("a minted token has the v1 form, expires after five minutes, and only its hash is stored", () => {
  const r = rig();
  const token = mint(r, { bind: null });
  assert.match(token, TOKEN_SHAPE);
  const [version, nonce, exp, mac] = token.split(".");
  assert.equal(version, "v1");
  assert.equal(Buffer.from(nonce, "base64url").length, 16);
  assert.equal(Number.parseInt(exp, 36), T + REMOTE_TOKEN_TTL_MS);
  assert.equal(REMOTE_TOKEN_TTL_MS, 5 * 60_000);
  assert.equal(Buffer.from(mac, "base64url").length, 32);
  const row = rawRow(r.db, token);
  assert.deepEqual(
    [row.token_hash, row.transport, row.action_kind, row.action_id, row.payload_sha256, row.allowed_json, row.message_ref, row.expires_at, row.created_at, row.consumed_at],
    [tokenHash(token), "slack", "external_action", ACTION, H, '["approve","deny","pause"]', null, T + REMOTE_TOKEN_TTL_MS, T, null],
  );
  const everything = JSON.stringify(r.db.prepare("SELECT * FROM remote_tokens").all());
  assert.ok(!everything.includes(token) && !everything.includes(mac), "neither the token nor its MAC is in the table");
  assert.notEqual(mint(r, { bind: null }), token, "two cards never share a token");
});

test("mint then consume works once; the second press is `used`", () => {
  const r = rig();
  const token = mint(r);
  const first = consumeToken(r.db, r.key, press(token), T + 1_000);
  assert.equal(first.ok, true);
  assert.ok(first.ok);
  assert.deepEqual(
    [first.row.action_kind, first.row.action_id, first.row.payload_sha256, first.row.allowed, first.row.message_ref, first.row.consumed_at, first.row.consumed_by, first.row.decision],
    ["external_action", ACTION, H, ["approve", "deny", "pause"], REF, T + 1_000, USER, "approve"],
  );
  const stored = rawRow(r.db, token);
  assert.deepEqual([stored.consumed_at, stored.consumed_by, stored.decision], [T + 1_000, USER, "approve"]);
  const second = consumeToken(r.db, r.key, press(token, { decision: "deny" }), T + 2_000);
  assert.deepEqual([second.ok, !second.ok && second.why], [false, "used"]);
  assert.deepEqual(rawRow(r.db, token), stored, "a replay changes nothing");
});

test("the last valid moment is the expiry itself; one millisecond later the token is `expired`", () => {
  const r = rig();
  const exp = T + REMOTE_TOKEN_TTL_MS;
  const late = mint(r);
  const res = consumeToken(r.db, r.key, press(late), exp + 1);
  assert.deepEqual([res.ok, !res.ok && res.why], [false, "expired"]);
  assert.ok(!res.ok && res.row && res.row.token_hash === tokenHash(late), "the refusal names the stored token, so a fresh card can be posted");
  assert.equal(rawRow(r.db, late).consumed_at, null);
  assert.equal(consumeToken(r.db, r.key, press(late), exp).ok, true, "at the expiry it still counts");
});

test("the MAC binds the action, its kind, the payload hash and the expiry: a stored row edited to point a posted card's token at something else is `bad_mac`", () => {
  const H2 = createHash("sha256").update("synthetic payload two").digest("hex");
  const OTHER = "ea_ffffffffffff";
  // Each case: a card was posted for one held send; a program that can write the ledger then edits the stored row.
  // The person presses the button of the card they read. Only the MAC stands between that press and the other action.
  const cases: [string, (r: Rig, token: string) => void, Partial<RemoteDecisionEvent>][] = [
    // The press is made to name the other action too, so the action check after the MAC cannot be what refuses it.
    ["action_id", (r, token) => void r.db.prepare("UPDATE remote_tokens SET action_id = ? WHERE token_hash = ?").run(OTHER, tokenHash(token)), { action_id: OTHER }],
    ["payload_sha256", (r, token) => void r.db.prepare("UPDATE remote_tokens SET payload_sha256 = ? WHERE token_hash = ?").run(H2, tokenHash(token)), {}],
    ["action_kind", (r, token) => void r.db.prepare("UPDATE remote_tokens SET action_kind = 'failover' WHERE token_hash = ?").run(tokenHash(token)), {}],
    ["expires_at", (r, token) => void r.db.prepare("UPDATE remote_tokens SET expires_at = expires_at + 3600000 WHERE token_hash = ?").run(tokenHash(token)), {}],
  ];
  for (const [field, edit, over] of cases) {
    const r = rig();
    const token = mint(r);
    assert.equal(consumeToken(rigCopy(r), r.key, press(token, over), T + 1).ok, field === "action_id" ? false : true, `${field}: the unedited row`);
    edit(r, token);
    const res = consumeToken(r.db, r.key, press(token, over), T + 1);
    assert.deepEqual([res.ok, !res.ok && res.why], [false, "bad_mac"], field);
    assert.equal(rawRow(r.db, token).consumed_at, null, `${field}: nothing was spent`);
  }

  // A longer life: the token text is rewritten with a later expiry (same nonce, same MAC) and the stored row is
  // re-keyed to it. The expiry is inside the MAC, so the old MAC does not cover the new one.
  const r = rig();
  const token = mint(r);
  const [v, nonce, exp, m] = token.split(".");
  const later = parseInt(exp, 36) + 7 * 24 * 3_600_000;
  const stretched = `${v}.${nonce}.${later.toString(36)}.${m}`;
  r.db.prepare("UPDATE remote_tokens SET token_hash = ?, expires_at = ? WHERE token_hash = ?").run(tokenHash(stretched), later, tokenHash(token));
  const long = consumeToken(r.db, r.key, press(stretched), T + REMOTE_TOKEN_TTL_MS + 1);
  assert.deepEqual([long.ok, !long.ok && long.why], [false, "bad_mac"]);
  assert.equal(rawRow(r.db, stretched).consumed_at, null);

  // allowed_json is outside the MAC, on purpose, and this pins it: the list says which of a card's buttons count, and
  // a press can only come from a button on the card as it was posted (a ledger edit adds no button to a message in
  // Slack). What a decision may do is decided again by the handler from the action row and its payload hash
  // (remote/decisions.ts), which the MAC does bind. So a widened list is accepted here and gains nothing by itself.
  const w = rig();
  const narrow = mint(w, { allowed: ["deny"] });
  const before = consumeToken(rigCopy(w), w.key, press(narrow, { decision: "approve" }), T + 1);
  assert.deepEqual([before.ok, !before.ok && before.why], [false, "decision_not_allowed"]);
  w.db.prepare("UPDATE remote_tokens SET allowed_json = ? WHERE token_hash = ?").run(JSON.stringify(["approve", "deny"]), tokenHash(narrow));
  assert.equal(consumeToken(w.db, w.key, press(narrow, { decision: "approve" }), T + 1).ok, true);
});

test("a changed MAC is `bad_mac`, a token nobody minted is `unknown`, and text that is not a token is `malformed`", () => {
  const r = rig();
  const token = mint(r);
  const parts = token.split(".");
  const flipped = `${parts.slice(0, 3).join(".")}.${parts[3][0] === "A" ? "B" : "A"}${parts[3].slice(1)}`;
  assert.notEqual(flipped, token);
  const bad = consumeToken(r.db, r.key, press(flipped), T + 1);
  assert.deepEqual([bad.ok, !bad.ok && bad.why, !bad.ok && bad.row], [false, "bad_mac", null]);
  assert.equal(rawRow(r.db, token).consumed_at, null, "the real token is untouched");

  // A well-formed token for an action no card of this ledger was ever about.
  const other = rig();
  const foreign = mint(other, { action_id: "ea_ffffffffffff" });
  const unknown = consumeToken(r.db, r.key, press(foreign, { action_id: "ea_ffffffffffff" }), T + 1);
  assert.deepEqual([unknown.ok, !unknown.ok && unknown.why], [false, "unknown"]);

  for (const text of ["", "v1", "v2." + parts.slice(1).join("."), `${token}x`, ` ${token}`, `v1.${parts[1]}.0${parts[2]}.${parts[3]}`, "v1.a.b.c"]) {
    const res = consumeToken(r.db, r.key, press(text), T + 1);
    assert.deepEqual([res.ok, !res.ok && res.why], [false, "malformed"], JSON.stringify(text));
  }
  const notText = consumeToken(r.db, r.key, press(42 as unknown as string), T + 1);
  assert.deepEqual([notText.ok, !notText.ok && notText.why], [false, "malformed"]);
  assert.equal(consumeToken(r.db, r.key, press(token), T + 2).ok, true, "none of that spent the real token");
});

test("a press from another message, another transport or naming another action is `wrong_message`", () => {
  const r = rig();
  const token = mint(r);
  for (const over of [{ message_ref: "C0TEST0001:1700000000.000999" }, { message_ref: "C0OTHER001:1700000000.000100" }, { transport: "teams" as const }, { action_id: "ea_aaaaaaaaaaaa" }]) {
    const res = consumeToken(r.db, r.key, press(token, over), T + 1);
    assert.deepEqual([res.ok, !res.ok && res.why], [false, "wrong_message"], JSON.stringify(over));
  }
  // A card that was never bound to a message (its post failed) cannot be pressed at all.
  const unbound = mint(r, { bind: null });
  const res = consumeToken(r.db, r.key, press(unbound), T + 1);
  assert.deepEqual([res.ok, !res.ok && res.why], [false, "wrong_message"]);
  assert.equal(consumeToken(r.db, r.key, press(token), T + 2).ok, true);
});

test("a button the card did not offer is `decision_not_allowed`", () => {
  const r = rig();
  const token = mint(r);
  const res = consumeToken(r.db, r.key, press(token, { decision: "failover" }), T + 1);
  assert.deepEqual([res.ok, !res.ok && res.why], [false, "decision_not_allowed"]);
  const junk = consumeToken(r.db, r.key, press(token, { decision: "launch" as RemoteButton }), T + 1);
  assert.deepEqual([junk.ok, !junk.ok && junk.why], [false, "decision_not_allowed"]);
  assert.equal(rawRow(r.db, token).consumed_at, null);
  assert.equal(consumeToken(r.db, r.key, press(token, { decision: "pause" }), T + 2).ok, true);
});

test("a token from a previous key is `bad_mac` and its row is untouched", () => {
  const r = rig();
  const token = mint(r);
  const before = rawRow(r.db, token);
  const restarted = newTokenKey(counterBytes(200));
  assert.notEqual(restarted.id, r.key.id);
  const res = consumeToken(r.db, restarted, press(token), T + 1);
  assert.deepEqual([res.ok, !res.ok && res.why], [false, "bad_mac"]);
  assert.ok(!res.ok && res.row && res.row.token_hash === tokenHash(token), "the stored row is named: the token is the one a previous align-d minted");
  assert.deepEqual(rawRow(r.db, token), before);
});

test("bindMessage binds once, retireToken takes an unused token out of use, pruneTokens removes old rows", () => {
  const r = rig();
  const token = mint(r, { bind: null });
  bindMessage(r.db, token, REF);
  assert.throws(() => bindMessage(r.db, token, "C0TEST0001:1700000000.000200"), /No unused remote token/);
  assert.throws(() => bindMessage(r.db, token, ""), TypeError);
  assert.throws(() => bindMessage(r.db, token, "C0TEST0001:17\n00"), TypeError);
  assert.equal(getToken(r.db, tokenHash(token))?.message_ref, REF);

  assert.equal(retireToken(r.db, tokenHash(token), USER, T + 5), true);
  assert.equal(retireToken(r.db, tokenHash(token), USER, T + 6), false, "already out of use");
  assert.deepEqual([getToken(r.db, tokenHash(token))?.decision, getToken(r.db, tokenHash(token))?.consumed_at], [RETIRED_DECISION, T + 5]);
  const res = consumeToken(r.db, r.key, press(token), T + 7);
  assert.deepEqual([res.ok, !res.ok && res.why], [false, "used"]);
  assert.equal(getToken(r.db, "not a hash"), null);

  const old = mint(r, { now: T - 10 * 24 * 3_600_000 });
  assert.equal(pruneTokens(r.db, T - 7 * 24 * 3_600_000), 1);
  assert.equal(getToken(r.db, tokenHash(old)), null);
  assert.ok(getToken(r.db, tokenHash(token)), "a recent row stays");
});

test("mintToken refuses what it cannot bind and stores nothing then", () => {
  const r = rig();
  const base = { transport: "slack" as const, action_kind: "external_action" as const, action_id: ACTION, payload_sha256: H, allowed: ["approve"] as RemoteButton[] };
  for (const bad of [
    { ...base, transport: "email" }, { ...base, action_kind: "delete" }, { ...base, action_id: "" }, { ...base, action_id: "ea_1\nea_2" }, { ...base, payload_sha256: "abc" },
    { ...base, payload_sha256: H.toUpperCase() }, { ...base, allowed: [] }, { ...base, allowed: ["launch"] },
  ]) {
    assert.throws(() => mintToken(r.db, r.key, bad as never, T, r.random), TypeError, JSON.stringify(bad));
  }
  assert.throws(() => mintToken(r.db, r.key, base, T, () => Buffer.alloc(4)), /16 random bytes/);
  assert.throws(() => newTokenKey(() => Buffer.alloc(3)), /32 random bytes/);
  assert.equal((r.db.prepare("SELECT COUNT(*) AS n FROM remote_tokens").get() as { n: number }).n, 0);
});

test("remoteVerifier covers its own proof for exactly what was approved, and nothing else", () => {
  const r = rig();
  const what = relaxWhat("action_approve", { action_id: ACTION, payload_sha256: H });
  const proof = remoteProof(r.key, { what, transport: "slack", actor_id: USER, team_id: TEAM, message_ref: REF, token_hash: tokenHash("synthetic"), decided_at: T });
  assert.equal(proof.method, "remote_token");
  const signed = JSON.parse(proof.payload) as Record<string, unknown>;
  assert.deepEqual(
    [signed.v, signed.kind, signed.what, signed.transport, signed.actor_id, signed.team_id, signed.message_ref, signed.decided_at, signed.key_id],
    [1, "remote_token", what, "slack", USER, TEAM, REF, T, r.key.id],
  );
  assert.ok(!proof.payload.includes(r.key.secret.toString("hex")) && !proof.payload.includes(r.key.secret.toString("base64url")), "the key is not in the proof");

  const mine = remoteVerifier(r.key);
  assert.equal(mine.covers(what, proof), true);
  assert.equal(mine.deviceId(), `remote:${r.key.id}`);
  assert.equal(remoteVerifier(newTokenKey(counterBytes(300))).covers(what, proof), false, "another key (align-d restarted)");
  assert.equal(mine.covers(relaxWhat("action_approve", { action_id: "ea_aaaaaaaaaaaa", payload_sha256: H }), proof), false, "another action");
  assert.equal(mine.covers(relaxWhat("action_approve", { action_id: ACTION, payload_sha256: createHash("sha256").update("two").digest("hex") }), proof), false, "other content");
  assert.equal(mine.covers(what, { payload: proof.payload, signature: `${proof.signature.slice(0, -1)}${proof.signature.endsWith("A") ? "B" : "A"}` }), false, "a changed signature");
  assert.equal(mine.covers(what, { payload: proof.payload.replace(USER, "U0OTHER001"), signature: proof.signature }), false, "a changed payload");
  assert.equal(mine.covers(what, { payload: "not json", signature: proof.signature }), false);
  assert.equal(mine.covers(what, undefined as never), false);

  // A Mission Pass is the only other change a phone can approve.
  const pass = relaxWhat("mission_pass", { mission_id: "ms_0123456789abcdef", until: T + 3_600_000 });
  const passProof = remoteProof(r.key, { what: pass, transport: "slack", actor_id: USER, team_id: TEAM, message_ref: REF, token_hash: tokenHash("p"), decided_at: T });
  assert.equal(mine.covers(pass, passProof), true);
  // Everything else is refused even when this very key signed it.
  for (const other of [
    relaxWhat("boundary_remove", { boundary_id: "bd_synthetic" }),
    relaxWhat("fleet_resume", { scope: "call_off", since: T }),
    relaxWhat("cli_override", { command: "mission_enable", target: "/synthetic/home", sha256: H }),
    relaxWhat("mode_relax", { end: ["md_synthetic"], insert: null }),
  ]) {
    const forged = remoteProof(r.key, { what: other, transport: "slack", actor_id: USER, team_id: TEAM, message_ref: REF, token_hash: tokenHash(other), decided_at: T });
    assert.equal(mine.covers(other, forged), false, other);
  }
  assert.throws(() => remoteProof(r.key, { what: "", transport: "slack", actor_id: USER, team_id: TEAM, message_ref: REF, token_hash: "x", decided_at: T }), TypeError);
  assert.throws(() => remoteProof(r.key, { what, transport: "slack", actor_id: USER, team_id: TEAM, message_ref: REF, token_hash: "x", decided_at: 1.5 }), TypeError);
});

test("the trust overview's Local Mission Control section names the Slack path for the two changes remoteVerifier accepts, and its limits", () => {
  // remoteVerifier accepts a remote proof for an approved send and a Mission Pass (the test above), and a send can be
  // approved only on a card that shows all of it, which is a command (mc-remote-slack.test.ts). The security overview a
  // reviewer reads must not say those need Touch ID or the terminal key alone, and must not promise more.
  const doc = fs.readFileSync(new URL("../../../../docs/trust/security-overview.md", import.meta.url), "utf8");
  const start = doc.indexOf("Local Mission Control");
  const end = doc.indexOf("## How the code is made", start);
  assert.ok(start > 0 && end > start, "the section is where it was");
  const section = doc.slice(start, end).replace(/\s+/g, " ");
  for (const claim of [
    "or for a held command or a pass only, the optional Slack remote below",
    "`align remote slack setup`, which is confirmed with the approval key",
    "can grant a Mission Pass, or approve one held command when the card shows all of it. It can loosen nothing else",
    "a card for a message or a push leaves parts out, so it can be denied there and is approved on the computer",
    "single-use code that lasts 5 minutes",
    "so it stops counting when the service restarts",
    "recorded as the person's decision made from Slack",
    "can receive a press in place of the service and can edit a card a listed user sees",
    "Align does not detect an edited card.",
    "the Slack remote cannot be set up there either",
    "packages/align-agent/src/supervision/remote/decisions.ts; packages/align-agent/src/supervision/remote/tokens.ts",
  ]) assert.ok(section.includes(claim), claim);
  assert.equal(REMOTE_TOKEN_TTL_MS, 5 * 60_000, "the 5 minutes the overview states");
  assert.ok(!/[\u2014]/.test(section), "no em dash in the section");
});

test("anyVerifier(null, remote) covers a remote proof; anyVerifier(null) alone does not", () => {
  const r = rig();
  const what = relaxWhat("action_approve", { action_id: ACTION, payload_sha256: H });
  const proof = remoteProof(r.key, { what, transport: "slack", actor_id: USER, team_id: TEAM, message_ref: REF, token_hash: tokenHash("synthetic"), decided_at: T });
  const joined = anyVerifier(nullProofVerifier(), remoteVerifier(r.key));
  assert.equal(joined.covers(what, proof), true);
  assert.equal(joined.deviceId(), `remote:${r.key.id}`);
  assert.equal(anyVerifier(nullProofVerifier()).covers(what, proof), false);
  assert.equal(anyVerifier(nullProofVerifier()).deviceId(), null);
});

test("remote/tokens.ts is the only src file that writes remote_tokens, and it compares MACs in constant time", () => {
  const root = fileURLToPath(new URL("../../src/", import.meta.url));
  const writers: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = `${dir}${e.name}`;
      if (e.isDirectory()) walk(`${file}/`);
      else if (e.name.endsWith(".ts") && /\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+remote_tokens\b/i.test(fs.readFileSync(file, "utf8"))) writers.push(file.slice(root.length));
    }
  };
  walk(root);
  assert.deepEqual(writers, ["supervision/remote/tokens.ts"]);
  const src = fs.readFileSync(`${root}supervision/remote/tokens.ts`, "utf8");
  assert.ok(/timingSafeEqual\(/.test(src));
  assert.ok(!/[\u2014\u2013]/.test(src));
  assertNoShimRun();
});

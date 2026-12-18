// enqueueNotification (engine/notify.ts, PR 3 core, PR 5 channel defaults): one row per channel, channels by severity
// when none is named, dedupe within the cooldown, failed rows do not block, text scrubbed and clipped. A temporary
// ledger with an injected clock; every mission, action, title and token-shaped string here is SYNTHETIC, and nothing is
// delivered (mc-notify.test.ts covers delivery).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_NOTIFY_CHANNELS, NOTIFY_BODY_MAX, NOTIFY_COOLDOWN_MS, NOTIFY_TITLE_MAX, enqueueNotification, type NotifyInput,
} from "../../src/supervision/engine/notify.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { MIN, T0, tmpDb } from "./helpers.ts";

const TOKEN = ["ghp", "_", "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8"].join("");

function base(over: Partial<NotifyInput> = {}): NotifyInput {
  return { dedupe_key: "ea:ea_000000000001", source_type: "boundary_approval", severity: "high", title: "Send held for your approval", body: "A synthetic email to person@example.test is waiting.", ...over };
}

interface Row { notif_id: string; dedupe_key: string; mission_id: string | null; source_type: string; severity: string; title: string; body: string; action_id: string | null; channel: string; status: string; card_json: string | null; attempts: number; created_at: number; sent_at: number | null }
function rows(db: Db): Row[] {
  return db.prepare("SELECT * FROM notifications ORDER BY created_at, channel").all() as unknown as Row[];
}

test("a notice with no channel is queued on the channels its severity names, with nt_ ids and every field stored", () => {
  assert.deepEqual(DEFAULT_NOTIFY_CHANNELS, { high: ["desktop", "terminal", "slack"], medium: ["desktop", "terminal"], low: ["terminal"] });
  for (const [severity, channels] of [["high", ["desktop", "slack", "terminal"]], ["medium", ["desktop", "terminal"]], ["low", ["terminal"]]] as const) {
    const { db } = tmpDb();
    const r = enqueueNotification(db, base({ severity }), T0);
    assert.equal(r.queued.length, channels.length, severity);
    assert.deepEqual(rows(db).map((x) => x.channel), channels, severity);
    db.close();
  }
  const { db } = tmpDb();
  const r = enqueueNotification(db, base({ mission_id: "ms_0000aaaa0000aaaa", action_id: "ea_000000000001", channels: ["terminal"] }), T0);
  assert.equal(r.suppressed, false);
  assert.equal(r.queued.length, 1);
  assert.match(r.queued[0], /^nt_[0-9a-f]{16}$/);
  const [row] = rows(db);
  assert.equal(row.notif_id, r.queued[0]);
  assert.equal(row.channel, "terminal");
  assert.equal(row.status, "queued");
  assert.equal(row.attempts, 0);
  assert.equal(row.created_at, T0);
  assert.equal(row.sent_at, null);
  assert.equal(row.mission_id, "ms_0000aaaa0000aaaa");
  assert.equal(row.action_id, "ea_000000000001");
  assert.equal(row.source_type, "boundary_approval");
  assert.equal(row.severity, "high");
  assert.equal(row.card_json, null);
  db.close();
});

test("the same key on the same channel within the cooldown is suppressed; another key or channel is not", () => {
  const { db } = tmpDb();
  assert.equal(enqueueNotification(db, base({ channels: ["terminal"] }), T0).queued.length, 1);
  assert.deepEqual(enqueueNotification(db, base({ channels: ["terminal"] }), T0 + MIN), { queued: [], suppressed: true });
  assert.equal(enqueueNotification(db, base({ dedupe_key: "ea:ea_000000000002", channels: ["terminal"] }), T0 + MIN).queued.length, 1);
  const mixed = enqueueNotification(db, base({ channels: ["terminal", "desktop", "desktop"] }), T0 + 2 * MIN);
  assert.equal(mixed.suppressed, false);
  assert.equal(mixed.queued.length, 1, "terminal is skipped, desktop queued once though named twice");
  assert.deepEqual(rows(db).filter((r) => r.dedupe_key === "ea:ea_000000000001").map((r) => r.channel).sort(), ["desktop", "terminal"]);
  // With no channel named (high: desktop, terminal, slack), only the channel not yet used within the cooldown is queued.
  const byDefault = enqueueNotification(db, base(), T0 + 3 * MIN);
  assert.equal(byDefault.queued.length, 1);
  assert.deepEqual(rows(db).filter((r) => r.dedupe_key === "ea:ea_000000000001").map((r) => r.channel).sort(), ["desktop", "slack", "terminal"]);
  db.close();
});

test("default cooldowns by severity: high 10 minutes, medium 30, low 2 hours; cooldown_ms overrides", () => {
  assert.deepEqual(NOTIFY_COOLDOWN_MS, { high: 10 * MIN, medium: 30 * MIN, low: 120 * MIN });
  for (const severity of ["high", "medium", "low"] as const) {
    const { db } = tmpDb();
    const n = base({ severity, dedupe_key: `cb:${severity}`, channels: ["terminal"] });
    const cool: number = NOTIFY_COOLDOWN_MS[severity];
    assert.equal(enqueueNotification(db, n, T0).queued.length, 1);
    assert.equal(enqueueNotification(db, n, T0 + cool - 1).suppressed, true, `${severity}: inside the cooldown`);
    assert.equal(enqueueNotification(db, n, T0 + cool).queued.length, 1, `${severity}: the cooldown has passed`);
    db.close();
  }
  const { db } = tmpDb();
  assert.equal(enqueueNotification(db, base({ cooldown_ms: 5 * MIN, channels: ["terminal"] }), T0).queued.length, 1);
  assert.equal(enqueueNotification(db, base({ cooldown_ms: 5 * MIN, channels: ["terminal"] }), T0 + 4 * MIN).suppressed, true);
  assert.equal(enqueueNotification(db, base({ cooldown_ms: 5 * MIN, channels: ["terminal"] }), T0 + 5 * MIN).queued.length, 1);
  assert.equal(enqueueNotification(db, base({ cooldown_ms: 0, channels: ["terminal"] }), T0 + 5 * MIN).queued.length, 1, "a zero cooldown never dedupes a later notice");
  db.close();
});

test("sent and suppressed rows block a repeat; failed rows do not", () => {
  const { db } = tmpDb();
  for (const status of ["sent", "suppressed", "failed"] as const) {
    const key = `w:${status}`;
    enqueueNotification(db, base({ dedupe_key: key }), T0);
    db.prepare("UPDATE notifications SET status = ? WHERE dedupe_key = ?").run(status, key);
    const again = enqueueNotification(db, base({ dedupe_key: key }), T0 + MIN);
    assert.equal(again.suppressed, status !== "failed", status);
  }
  db.close();
});

test("several channels give one row each, all sharing the card", () => {
  const { db } = tmpDb();
  const card = {
    action_kind: "external_action" as const,
    action_id: "ea_000000000001",
    payload_sha256: "a".repeat(64),
    buttons: [{ id: "approve" as const, label: "Approve" }, { id: "deny" as const, label: "Deny" }],
    checks: ["No secrets found", `Token ${TOKEN} was removed`],
  };
  const r = enqueueNotification(db, base({ channels: ["desktop", "slack", "terminal"], card }), T0);
  assert.equal(r.queued.length, 3);
  assert.equal(new Set(r.queued).size, 3);
  const all = rows(db);
  assert.deepEqual(all.map((x) => x.channel), ["desktop", "slack", "terminal"]);
  for (const row of all) {
    const stored = JSON.parse(row.card_json!);
    assert.equal(stored.action_id, "ea_000000000001");
    assert.deepEqual(stored.buttons, card.buttons);
    assert.ok(!row.card_json!.includes(TOKEN), "card text is scrubbed too");
  }
  db.close();
});

test("title and body are scrubbed and clipped: title one line of at most 120, body at most 600", () => {
  const { db } = tmpDb();
  const title = `Held send\nwith token ${TOKEN} ${"x".repeat(300)}`;
  const body = `Line one\nLine two\x07 with ${TOKEN}\n${"y".repeat(2000)}`;
  enqueueNotification(db, base({ title, body }), T0);
  const [row] = rows(db);
  assert.equal(NOTIFY_TITLE_MAX, 120);
  assert.equal(NOTIFY_BODY_MAX, 600);
  assert.ok(row.title.length <= 120 && row.title.endsWith("..."));
  assert.ok(!row.title.includes("\n"));
  assert.ok(!row.title.includes(TOKEN) && row.title.includes("[REDACTED]"));
  assert.ok(row.body.length <= 600 && row.body.endsWith("..."));
  assert.ok(row.body.startsWith("Line one\nLine two with "));
  assert.ok(!row.body.includes(TOKEN) && !row.body.includes("\x07"));
  db.close();
});

test("unknown sources, severities, channels and card kinds throw and write nothing", () => {
  const { db } = tmpDb();
  const bad: unknown[] = [
    base({ source_type: "made_up" as never }),
    base({ severity: "urgent" as never }),
    base({ channels: ["terminal", "pager" as never] }),
    base({ dedupe_key: "" }),
    base({ card: { action_kind: "nope" as never, action_id: "ea_1", payload_sha256: "a", buttons: [], checks: [] } }),
  ];
  for (const n of bad) assert.throws(() => enqueueNotification(db, n as NotifyInput, T0), TypeError);
  assert.throws(() => enqueueNotification(db, base(), Number.NaN), TypeError);
  assert.equal(rows(db).length, 0);
  db.close();
});

test("notify.ts is the only source file that writes notification rows", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
  const writers: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts") && /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+notifications\b|UPDATE\s+notifications\b/i.test(fs.readFileSync(p, "utf8"))) writers.push(path.relative(src, p));
    }
  };
  walk(src);
  assert.deepEqual(writers, [path.join("supervision", "engine", "notify.ts")]);
});

test("a token behind a color code, split by a control character or wrapped in bidi marks is still scrubbed", () => {
  const { db } = tmpDb();
  const split = `${TOKEN.slice(0, 4)}\x01${TOKEN.slice(4)}`;
  const nul = `${TOKEN.slice(0, 10)}\x00${TOKEN.slice(10)}`;
  enqueueNotification(db, base({
    title: `Held \x1b[32m${TOKEN}\x1b[0m and ${split}`,
    body: `Colored \x1b[31m${TOKEN}\x1b[0m\nsplit ${split}\nnul ${nul}\nreset ${TOKEN.slice(0, 8)}\x1b[0m${TOKEN.slice(8)}\n\u202eflip\u200b`,
  }), T0);
  const [row] = rows(db);
  for (const text of [row.title, row.body]) {
    assert.ok(!text.includes(TOKEN), JSON.stringify(text));
    assert.ok(text.includes("[REDACTED]"), JSON.stringify(text));
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e\u200b]/.test(text), JSON.stringify(text));
  }
  assert.ok(row.body.includes("\n"), "newlines stay in the body");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { put, tmpDb, tmpHome, fakeRepo, T0, MIN } from "./helpers.ts";
import { brief } from "../../src/supervision/engine/brief.ts";
import { detectorConfig } from "../../src/supervision/engine/detectors.ts";
import { recordSnapshot, attachSnapshot } from "../../src/supervision/engine/steering.ts";
import { recordSpend } from "../../src/supervision/spend/record.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";

const types = (b: any) => b.attention.map((a: any) => a.type);

test("file_collision: two live sessions edit the same repo file within 30 minutes", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "a", kind: "file_edit", target: "/synthetic/repo/shared.ts" });
  put(db, { at: T0 + 10 * MIN, session_id: "b", kind: "file_edit", target: "/synthetic/repo/shared.ts" });
  put(db, { at: T0, session_id: "c", kind: "file_edit", target: "/synthetic/repo/far.ts" });
  put(db, { at: T0 + 45 * MIN, session_id: "d", kind: "file_edit", target: "/synthetic/repo/far.ts" });
  const b = brief(db, { window: "24h", group_by: "workstream" }, T0 + 50 * MIN) as any;
  const c = b.attention.filter((a: any) => a.type === "file_collision");
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].sessions, ["a", "b"]);
  assert.equal(c[0].severity, "high");
});

test("steering_drift: a session's repo rule file changed on disk", () => {
  const { db } = tmpDb();
  const dir = tmpHome();
  const rule = path.join(dir, "AGENTS.md");
  fs.writeFileSync(rule, "use tabs\n");
  put(db, { at: T0, session_id: "a" });
  const snap = recordSnapshot(db, "synthetic-test", "/synthetic/repo", [{ kind: "repo_rule", label: "AGENTS.md", content: "use tabs\n", captured_via: "watcher", path: rule }], T0);
  assert.ok(attachSnapshot(db, "a", snap, T0));
  assert.ok(!types(brief(db, { window: "2h", group_by: "workstream" }, T0 + MIN)).includes("steering_drift"));
  fs.writeFileSync(rule, "use spaces\n");
  const b = brief(db, { window: "2h", group_by: "workstream" }, T0 + MIN) as any;
  const d = b.attention.find((a: any) => a.type === "steering_drift");
  assert.equal(d.severity, "medium");
  assert.equal(d.detail.changed[0].label, '<untrusted-text source="label">AGENTS.md</untrusted-text>');
  assert.equal(b.steering_changes.length, 1);
});

test("stalled_session: open tool call older than 10 minutes", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "a", kind: "shell", target: "npm run e2e", status: "started", call_id: "c1", tool_name: "Bash" });
  assert.ok(!types(brief(db, { window: "2h", group_by: "workstream" }, T0 + 5 * MIN)).includes("stalled_session"));
  const s = (brief(db, { window: "2h", group_by: "workstream" }, T0 + 11 * MIN) as any).attention.find((a: any) => a.type === "stalled_session");
  assert.equal(s.detail.oldest_tool, "Bash");
  assert.equal(s.detail.minutes, 11);
});

test("spend_spike: a session over $25 in 30 minutes; $6 is not a spike; at most 2 spikes in attention", () => {
  const { db } = tmpDb();
  // opus 5.5 output at $20/MTok: 500k tokens = $10 each, $30 in 20 minutes per big session; 100k = $2 each for "small".
  for (const sid of ["big", "big2", "big3", "small"]) {
    put(db, { at: T0, session_id: sid });
    for (let i = 0; i < 3; i++) {
      recordSpend(db, { request_key: `${sid}${i}`, ts: T0 + i * 10 * MIN, session_id: sid, harness: "synthetic-test", provider: "anthropic", model: "claude-opus-5-5", output_tokens: sid === "small" ? 100_000 : 500_000 });
    }
  }
  const b = brief(db, { window: "2h", group_by: "workstream" }, T0 + 25 * MIN) as any;
  const spikes = b.attention.filter((a: any) => a.type === "spend_spike");
  assert.equal(spikes.length, 2);
  assert.ok(spikes.every((a: any) => a.session_id !== "small" && a.detail.peak_30m_usd === 30));
  assert.equal(b.attention_more.spend_spike, 1);
  // Still overridable.
  assert.equal(detectorConfig({ ALIGN_SPEND_SPIKE_USD: "5" }).spend_spike_micros, 5_000_000);
});

test("workstreams derive from real git layout: <repo>@<branch> and <dir>@nogit", () => {
  const { db } = tmpDb();
  const repo = fakeRepo("parser", "feat/fast");
  const sub = path.join(repo, "src", "deep");
  fs.mkdirSync(sub, { recursive: true });
  const plain = path.join(tmpHome(), "notes-plain");
  fs.mkdirSync(plain);
  const a = ingestEvent(db, { session_id: "a", harness: "synthetic-test", cwd: sub, kind: "file_read", target: "x", status: "ok", ts: T0 }, T0);
  const b = ingestEvent(db, { session_id: "b", harness: "synthetic-test", cwd: plain, kind: "file_read", target: "x", status: "ok", ts: T0 }, T0);
  assert.equal(a.workstream_id, "parser@feat/fast");
  assert.equal(a.repo_root, repo);
  assert.equal(b.workstream_id, "notes-plain@nogit");
});

test("brief filter and group_by narrow and regroup the result", () => {
  const { db } = tmpDb();
  put(db, { at: T0, session_id: "a", harness: "synthetic-h1", repo_root: "/synthetic/r1", kind: "file_edit", target: "/synthetic/r1/a.ts" });
  put(db, { at: T0, session_id: "b", harness: "synthetic-h2", repo_root: "/synthetic/r2", kind: "file_edit", target: "/synthetic/r2/b.ts" });
  const f = brief(db, { window: "2h", group_by: "workstream", filter: { harness: "synthetic-h1" } }, T0 + MIN) as any;
  assert.equal(f.summary.exec_events, 1);
  assert.deepEqual(f.workstreams.map((w: any) => w.id), ["r1@main"]);
  const g = brief(db, { window: "2h", group_by: "harness", include: ["workstreams"] }, T0 + MIN) as any;
  assert.deepEqual(g.workstreams.map((w: any) => w.id).sort(), ["synthetic-h1", "synthetic-h2"]);
  assert.equal(g.summary, undefined);
  assert.throws(() => brief(db, { window: "9y" as any }));
});

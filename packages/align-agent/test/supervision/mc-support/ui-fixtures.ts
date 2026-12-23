// Fixtures for Mission Control's surfaces (PLAN PR 6: ui/state.ts, ui/confirm.ts, the /ui routes and align top).
// Everything these build is SYNTHETIC: missions such as relay-refactor on /synthetic/... folders, sessions named
// ses_synthetic_*, recipients at example.test, made-up pull request numbers and fake approval answers. Nothing here
// opens a connection, starts a program or touches a real home.
//
// The row seeders insert raw rows (no ingest, no rollups), like fixtures.ts, whose seeders this file re-exports.
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConfirmedRelax, RelaxRequest } from "../../../src/supervision/engine/confirm.ts";
import { writeResourcesSnapshot, type ResourcesSnapshot } from "../../../src/supervision/engine/resources.ts";
import type { ConfirmMode, UiConfirmPort, UiConfirmResult } from "../../../src/supervision/ui/confirm.ts";
import type { UiStateInput } from "../../../src/supervision/ui/state.ts";
import { FAKE_DEVICE_ID, MC_T0, fakeExec, fakeSignature, missionIdFor, seedEscalation, seedEvent, seedMission, seedPendingSend, seedSession, seedSpan, type ExecResult, type FakeExec } from "./fixtures.ts";

export { MC_T0, missionIdFor, seedEscalation, seedEvent, seedMission, seedPendingSend, seedSession, seedSpan };

type Db = DatabaseSync;
type Row = Record<string, unknown>;

const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");

function insert(db: Db, table: string, row: Row): void {
  const cols = Object.keys(row).filter((k) => row[k] !== undefined);
  for (const name of [table, ...cols]) if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`ui-fixtures: not a plain SQL name: ${name}`);
  db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...cols.map((c) => (typeof row[c] === "boolean" ? (row[c] ? 1 : 0) : row[c]) as string | number | null));
}

const merge = (defaults: Row, over: Row): Row => {
  const out: Row = { ...defaults };
  for (const [k, v] of Object.entries(over)) if (v !== undefined) out[k] = v;
  return out;
};

let n = 0;
const next = (): number => ++n;

/** An external_actions row that went out: a sent email to person@example.test with an https receipt. */
export function seedReceipt(db: Db, over: Row = {}): Row {
  const k = next();
  const ts = Number(over.ts ?? MC_T0);
  const row = merge({
    action_id: `ea_${sha256(`receipt:${k}`).slice(0, 12)}`,
    ts,
    updated_at: ts,
    mission_id: null,
    session_id: "ses_synthetic_1",
    harness: "claude-code",
    call_id: `call_receipt_${k}`,
    channel: "email",
    operation: "send",
    recipient_or_target: "person@example.test",
    subject_or_summary: "Weekly status (synthetic)",
    status: "sent",
    receipt_url: `https://mail.example.test/sent/${k}`,
    payload_sha256: sha256(`receipt-payload:${k}`),
  }, over);
  insert(db, "external_actions", row);
  return row;
}

/** One notice row (a terminal row by default): high, not acknowledged, from a watch. */
export function seedNotification(db: Db, over: Row = {}): Row {
  const k = next();
  const at = Number(over.created_at ?? MC_T0);
  const row = merge({
    notif_id: `nt_${sha256(`notif:${k}`).slice(0, 16)}`,
    dedupe_key: `synthetic:${k}`,
    mission_id: null,
    source_type: "watch",
    severity: "high",
    title: "A synthetic watch fired",
    body: "Synthetic body for a test notice.",
    action_id: null,
    channel: "terminal",
    status: "queued",
    created_at: at,
  }, over);
  insert(db, "notifications", row);
  return row;
}

/** A spend_events row: a metered request of ses_synthetic_1 costing 0.25 USD. */
export function seedSpend(db: Db, over: Row = {}): Row {
  const k = next();
  const unpriced = over.pricing_basis === "unpriced";
  const row = merge({
    request_key: `rq_synthetic_${k}`,
    ts: MC_T0,
    session_id: "ses_synthetic_1",
    harness: "claude-code",
    workstream_id: "relay-refactor@main",
    repo_root: "/synthetic/relay-refactor",
    provider: "synthetic-provider",
    model: "synthetic-model",
    query_source: "main",
    cost_micros: unpriced ? null : 250_000,
    pricing_basis: "metered",
    unpriced_reason: unpriced ? "unknown_model" : null,
  }, over);
  insert(db, "spend_events", row);
  return row;
}

/**
 * A paused session of a mission, as mailbox.ts control() leaves it: sessions.status 'paused' with pause_origin and
 * paused_by, and the latch row with its reason.
 */
export function seedPausedSession(db: Db, o: { mission_id: string; origin: string | null; by: string | null; reason?: string | null; harness?: string; at?: number }): Row {
  const at = o.at ?? MC_T0;
  const row = seedSession(db, {
    mission_id: o.mission_id, status: "paused", pause_origin: o.origin, paused_by: o.by, harness: o.harness ?? "claude-code", started_at: at, last_active_at: at,
  });
  insert(db, "latches", { session_id: row.session_id, paused: 1, reason: o.reason ?? null, updated_at: at });
  return row;
}

/** A stored resources snapshot (engine/resources.ts writeResourcesSnapshot): a disk with 12% free and one cache. */
export function seedResourcesSnapshot(db: Db, over: Partial<ResourcesSnapshot> = {}): ResourcesSnapshot {
  const snap: ResourcesSnapshot = {
    version: 1,
    at: MC_T0,
    disk: { root: "/synthetic", total_bytes: 500e9, free_bytes: 60e9, free_pct: 12, low: true },
    caches: {
      total_bytes: 4e9, partial: false, scanned_roots: 1, entries: 100, unreadable: 0, elapsed_ms: 5,
      findings: [{ label: "relay-refactor/node_modules/.cache", path: "/synthetic/relay-refactor/node_modules/.cache", root: "/synthetic", kind: "node_modules/.cache", bytes: 4e9, files: 10, in_git_worktree: true, git_root: "/synthetic/relay-refactor" }],
    },
    temp_burn: [],
    ...over,
  };
  writeResourcesSnapshot(db, snap);
  return snap;
}

/** A UiStateInput for tests: darwin, terminal confirmation, every service flag on, no gauges. */
export function uiInput(over: Partial<UiStateInput> = {}): UiStateInput {
  const now = over.now ?? MC_T0;
  return {
    now,
    dayStart: over.dayStart ?? new Date(new Date(now).setHours(0, 0, 0, 0)).getTime(),
    home: null,
    platform: "darwin",
    version: "0.0.0-synthetic",
    service: { guardrails: true, steering: true, wake: true },
    confirm: "terminal",
    gauges: null,
    ...over,
  };
}

export interface FakeConfirm extends UiConfirmPort {
  /** Every request confirm() was asked, in order. */
  readonly requests: RelaxRequest[];
  /** Change the mode mode() reports. */
  setMode(m: ConfirmMode): void;
}

/**
 * A UiConfirmPort with a fixed mode and a fixed answer. "approve" signs the request like fixtures.ts fakeApprovalPort
 * (fakeSignature for FAKE_DEVICE_ID, which fixtures.ts fakeVerifier accepts); "decline", "expire" and "fail" refuse.
 * `hold` keeps confirm() waiting until release() is called (to test a pending confirmation).
 */
export function fakeConfirm(o: { mode?: ConfirmMode; answer?: "approve" | "decline" | "expire" | "fail"; now?: () => number; hold?: boolean } = {}): FakeConfirm & { release(): void } {
  const requests: RelaxRequest[] = [];
  let mode: ConfirmMode = o.mode ?? "touch_id";
  let release: () => void = () => undefined;
  const gate = o.hold ? new Promise<void>((r) => (release = r)) : Promise.resolve();
  return {
    requests,
    mode: () => mode,
    setMode: (m) => void (mode = m),
    release: () => release(),
    async confirm(req: RelaxRequest): Promise<UiConfirmResult> {
      requests.push(req);
      if (mode !== "touch_id") return { ok: false, reason: "unavailable", message: "Not available in this mode (synthetic)." };
      await gate;
      const answer = o.answer ?? "approve";
      if (answer === "decline") return { ok: false, reason: "declined", message: "You declined, so nothing changed." };
      if (answer === "expire") return { ok: false, reason: "expired", message: "The approval window closed before you answered, so nothing changed." };
      if (answer === "fail") return { ok: false, reason: "failed", message: "The approval did not verify, so nothing changed." };
      const decided_at = o.now ? o.now() : MC_T0;
      const payload = JSON.stringify({ v: 1, kind: req.kind, what: req.what, device_id: FAKE_DEVICE_ID, decided_at });
      const proof: ConfirmedRelax = { method: "touch_id", payload, signature: fakeSignature(FAKE_DEVICE_ID, payload), decided_at };
      return { ok: true, proof };
    },
  };
}

/**
 * An ExecPort for the GitHub CLI: answers `gh <args>` from `script` (keyed by the arguments joined with spaces, or a
 * function of them); any other program, and an unscripted gh call, gets code 127. Records every call (fixtures.ts
 * fakeExec).
 */
export function fakeGh(script: Record<string, Partial<ExecResult>> | ((args: string[]) => Partial<ExecResult> | undefined) = {}): FakeExec {
  return fakeExec(({ file, args }) => {
    if (file !== "gh" && file !== "gh.exe") return undefined;
    return typeof script === "function" ? script(args) : script[args.join(" ")];
  });
}

/** A runCli for align top: records each argv and answers with `code` (default 0). */
export function fakeRun(code: number | ((argv: string[]) => number) = 0): { run: (argv: string[]) => Promise<number>; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (argv: string[]) => {
      calls.push([...argv]);
      return typeof code === "function" ? code(argv) : code;
    },
  };
}

// What a person's approved command leaves in the ledger, for tests that start from that state: the signed
// confirmation (the fake approval key of fixtures.ts, SYNTHETIC, which fakeVerifier() accepts), recorded and bound the
// way the real command binds it. A reader that verifies on read (the watchdog) then accepts the row; a row written
// without these helpers has no approval behind it, which is what an agent's script can produce.
import type { DatabaseSync } from "node:sqlite";
import { bindConfirmation, recordConfirmation, type RelaxRequest } from "../../../src/supervision/engine/confirm.ts";
import { failoverAutoBinding, failoverHoldRequest, setAutoFailover, type FailoverRow, type HoldChange } from "../../../src/supervision/engine/failover.ts";
import { addWatch, watchHealBinding, watchHealRequest, type AddWatchInput, type WatchRow } from "../../../src/supervision/engine/watches.ts";
import { failoverAutoRequest } from "../../../src/supervision/mission-cli.ts";
import { FAKE_DEVICE_ID, MC_T0, fakeSignature, fakeVerifier } from "./fixtures.ts";

let n = 0;

/** Record the person's signed answer to `request`, not yet spent on any row. Each call is a new decision, a few ms after `now`. */
export function recordAsPerson(db: DatabaseSync, request: RelaxRequest, now: number = MC_T0): { id: string; decided_at: number } {
  const decided_at = now + (n++ % 1_000);
  const payload = JSON.stringify({ v: 1, kind: request.kind, what: request.what, device_id: FAKE_DEVICE_ID, decided_at });
  const id = recordConfirmation(db, request, { method: "touch_id", payload, signature: fakeSignature(FAKE_DEVICE_ID, payload), decided_at }, "human_cli", null, fakeVerifier(), decided_at);
  return { id, decided_at };
}

/** Record the person's signed answer to `request` and bind it. Each call is a new decision, a few ms after `now`. */
export function approveAsPerson(db: DatabaseSync, request: RelaxRequest, bound_to: string, now: number = MC_T0): string {
  const { id, decided_at } = recordAsPerson(db, request, now);
  bindConfirmation(db, id, bound_to, decided_at);
  return id;
}

/**
 * The person's approval to change their Hold on `row` into a switch to `to` (null: Align picks), recorded the way
 * `align mission failover` records it (confirmCli) and not yet spent: reopenFailover spends it.
 */
export function approveHoldChange(db: DatabaseSync, row: FailoverRow, mission: { mission_id: string; title: string | null }, to: string | null, now: number = MC_T0): HoldChange {
  return { proof_id: recordAsPerson(db, failoverHoldRequest(row, mission, to), now).id, to, verifier: fakeVerifier() };
}

/** `align mission failover <id> --auto on` as the person: the approval bound to the mission, and the switch set. */
export function autoFailoverOnAsPerson(db: DatabaseSync, mission: { mission_id: string; title: string | null }, now: number = MC_T0): string {
  const id = approveAsPerson(db, failoverAutoRequest(mission), failoverAutoBinding(mission.mission_id), now);
  setAutoFailover(db, mission.mission_id, true, now);
  return id;
}

/** The approval `align watch add --auto-heal` binds to a person's watch, for a row that already exists. */
export function approveHealWatch(db: DatabaseSync, row: WatchRow, now: number = MC_T0): string {
  return approveAsPerson(db, watchHealRequest(row), watchHealBinding(row.watch_id), now);
}

/** `align watch add ... --auto-heal` as the person: the watch (created_by human_cli) and the approval bound to it. */
export function addPersonHealWatch(db: DatabaseSync, input: Omit<AddWatchInput, "created_by" | "auto_heal">, now: number = MC_T0): WatchRow {
  const row = addWatch(db, { ...input, auto_heal: true, created_by: "human_cli" }, now);
  approveHealWatch(db, row, now);
  return row;
}

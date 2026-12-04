import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../db/immediate.ts";
import type { Db } from "../db/open.ts";
import {
  LOCAL_V3_ALERT_MILESTONES, LOCAL_V3_LIMITS, parseLocalV3AlertEpisode, parseLocalV3ToolInput, type LocalV3AlertEpisode,
} from "./local-v3.ts";
import { fixtureInteger, requireLocalV3Owner, summarizeLocalV3Spend, withLocalV3EvidenceSnapshot, type LocalV3EvidenceScope } from "./local-v3-evidence.ts";

/** This comes from the independent operator adapter; it is not a tool argument. */
export interface LocalV3BudgetOperator {
  readonly kind: "fixture_operator";
  readonly owner_id: string;
}

const operatorOwner = (operator: LocalV3BudgetOperator): string => {
  if (operator?.kind !== "fixture_operator") throw new Error("Independent fixture operator required");
  return operator.owner_id;
};

/** Priced fixture evidence only, not billed spend or an enforceable provider cap. */
export function readLocalV3Budget(db: Db, scope: LocalV3EvidenceScope, now: number) {
  return withLocalV3EvidenceSnapshot(db, () => {
    const workstream = requireLocalV3Owner(db, scope);
    fixtureInteger(now, workstream.updated_at);
    const { workstream_id, budget_epoch, hard_budget_micros, soft_budget_micros } = workstream;
    return {
      workstream_id, budget_epoch, hard_budget_micros, soft_budget_micros, as_of: now,
      spend: summarizeLocalV3Spend(db, workstream, now),
    };
  });
}

const columns = `episode_id,workstream_id,kind,budget_epoch,state,occurrence_count,
                 first_seen_at,last_seen_at,acknowledged_at,resolved_at`;

function projectEpisode(row: Record<string, unknown>): LocalV3AlertEpisode {
  const { acknowledged_at, resolved_at, ...always } = row;
  return parseLocalV3AlertEpisode({ ...always,
    ...(acknowledged_at === null ? {} : { acknowledged_at }), ...(resolved_at === null ? {} : { resolved_at }) });
}

/** Open threshold episodes once. New notifications are the `opened` subset, never acknowledgments or replays. */
export function observeLocalV3Budget(db: Db, scope: LocalV3EvidenceScope, now: number) {
  // Generate identifiers outside the write lock.
  const ids = new Map(LOCAL_V3_ALERT_MILESTONES.map(kind => [kind, `ep_${randomUUID()}`]));
  return withImmediateTransaction(db, () => {
    const budget = readLocalV3Budget(db, scope, now);
    const get = db.prepare(`SELECT ${columns} FROM local_v3_alert_episodes WHERE workstream_id=? AND budget_epoch=? ORDER BY kind`);
    const episodes = () => get.all(budget.workstream_id, budget.budget_epoch).map(projectEpisode);
    const existing = new Map(episodes().map(episode => [episode.kind, episode]));
    const { priced_micros, priced_requests } = budget.spend;
    const { hard_budget_micros: hard, soft_budget_micros: soft } = budget;
    const thresholds = { budget_50: Math.ceil(hard / 2), budget_80: Math.ceil(hard * 4 / 5), budget_soft: soft, budget_100: hard };
    const openedIds = new Set<string>();
    if (priced_micros !== null) for (const kind of LOCAL_V3_ALERT_MILESTONES) {
      if (priced_micros < thresholds[kind]) continue;
      const previous = existing.get(kind);
      if (!previous) {
        const id = ids.get(kind)!;
        db.prepare(`INSERT INTO local_v3_alert_episodes(episode_id,workstream_id,kind,budget_epoch,state,
          occurrence_count,first_seen_at,last_seen_at) VALUES(?,?,?,?,'open',?,?,?)`)
          .run(id, budget.workstream_id, kind, budget.budget_epoch, priced_requests, now, now);
        openedIds.add(id);
      } else if (previous.state !== "resolved" && priced_requests > previous.occurrence_count) {
        if (now < previous.last_seen_at) throw new Error("Fixture observation clock regressed");
        // A durable high-water count of distinct priced request keys, not a count of polls. Retractions do not
        // reset it; if a replacement leaves the count unchanged we intentionally don't claim another occurrence.
        const changed = db.prepare(`UPDATE local_v3_alert_episodes SET occurrence_count=?,last_seen_at=?
          WHERE episode_id=? AND state=? AND occurrence_count=?`).run(priced_requests, now,
          previous.episode_id, previous.state, previous.occurrence_count);
        if (changed.changes !== 1) throw new Error("Fixture alert changed");
      }
    }
    const current = episodes();
    return { budget, episodes: current, opened: current.filter(episode => openedIds.has(episode.episode_id)) };
  });
}

export function ackLocalV3Alert(db: Db, operator: LocalV3BudgetOperator, input: unknown, now: number): LocalV3AlertEpisode {
  const owner_id = operatorOwner(operator);
  const control = parseLocalV3ToolInput("align_control", input);
  if (control.action !== "ack_alert") throw new TypeError("Expected fixture alert acknowledgment");
  fixtureInteger(now);
  return withImmediateTransaction(db, () => {
    const select = db.prepare(`SELECT ${columns} FROM local_v3_alert_episodes WHERE episode_id=? AND workstream_id IN (
      SELECT workstream_id FROM local_v3_workstreams WHERE owner_id=?)`);
    const row = select.get(control.target_id, owner_id);
    if (!row) throw new Error("Fixture alert unavailable");
    const existing = projectEpisode(row);
    // Acknowledgment naturally replays by exact target; never mutates a later episode or reopens a resolved one.
    if (existing.acknowledged_at !== undefined) return existing;
    const workstream = requireLocalV3Owner(db, { workstream_id: existing.workstream_id, owner_id });
    if (existing.state !== "open" || existing.budget_epoch !== workstream.budget_epoch) throw new Error("Fixture alert unavailable");
    fixtureInteger(now, Math.max(existing.last_seen_at, workstream.updated_at));
    const changed = db.prepare(`UPDATE local_v3_alert_episodes SET state='acknowledged',acknowledged_at=?
      WHERE episode_id=? AND budget_epoch=? AND state='open'`).run(now, existing.episode_id, workstream.budget_epoch);
    if (changed.changes !== 1) throw new Error("Fixture alert changed");
    return projectEpisode(select.get(control.target_id, owner_id)!);
  });
}

export interface LocalV3BudgetGrant {
  readonly workstream_id: string;
  readonly from_epoch: number;
  readonly budget_epoch: number;
  readonly amount_micros: number;
  readonly previous_hard_micros: number;
  readonly new_hard_micros: number;
  readonly created_at: number;
}

/** Owner-only fixture policy top-up. It cannot grant transfer, task, or provider permissions. */
export function grantLocalV3Budget(db: Db, operator: LocalV3BudgetOperator, input: unknown, now: number): LocalV3BudgetGrant {
  const owner_id = operatorOwner(operator);
  const control = parseLocalV3ToolInput("align_control", input);
  if (control.action !== "grant_budget") throw new TypeError("Expected fixture budget grant");
  const { target_id: workstream_id, idempotency_key, budget_epoch: from_epoch, amount_micros } = control;
  fixtureInteger(now);
  return withImmediateTransaction(db, () => {
    const w = requireLocalV3Owner(db, { workstream_id, owner_id });
    const previous = db.prepare(`SELECT from_epoch,amount_micros,previous_hard_micros,new_hard_micros,created_at
      FROM local_v3_budget_topups WHERE workstream_id=? AND owner_id=? AND idempotency_key=?`)
      .get(workstream_id, owner_id, idempotency_key) as Omit<LocalV3BudgetGrant, "workstream_id" | "budget_epoch"> | undefined;
    if (previous) {
      if (previous.from_epoch !== from_epoch || previous.amount_micros !== amount_micros) throw new Error("Fixture grant replay conflict");
      return { ...previous, workstream_id, budget_epoch: from_epoch + 1 };
    }
    if (w.budget_epoch !== from_epoch) throw new Error("Fixture budget epoch is stale");
    const { maxEpoch, maxMicros } = LOCAL_V3_LIMITS;
    fixtureInteger(from_epoch, 1, maxEpoch - 1);
    fixtureInteger(w.policy_version, 1, maxEpoch - 1);
    const previous_hard_micros = w.hard_budget_micros;
    const new_hard_micros = previous_hard_micros + amount_micros;
    fixtureInteger(new_hard_micros, previous_hard_micros + 1, maxMicros);
    const latest = db.prepare(`SELECT max(max(last_seen_at,coalesce(acknowledged_at,0))) AS ts
      FROM local_v3_alert_episodes WHERE workstream_id=? AND budget_epoch=? AND state<>'resolved'`).get(workstream_id, from_epoch)?.ts;
    fixtureInteger(now, Math.max(w.updated_at, Number(latest ?? 0)));
    db.prepare(`INSERT INTO local_v3_budget_topups(workstream_id,owner_id,idempotency_key,from_epoch,amount_micros,
      previous_hard_micros,new_hard_micros,created_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(workstream_id, owner_id, idempotency_key, from_epoch, amount_micros, previous_hard_micros, new_hard_micros, now);
    const changed = db.prepare(`UPDATE local_v3_workstreams SET hard_budget_micros=?,budget_epoch=budget_epoch+1,
      policy_version=policy_version+1,updated_at=? WHERE workstream_id=? AND owner_id=? AND budget_epoch=? AND policy_version=?`)
      .run(new_hard_micros, now, workstream_id, owner_id, from_epoch, w.policy_version);
    if (changed.changes !== 1) throw new Error("Fixture budget changed");
    db.prepare(`UPDATE local_v3_alert_episodes SET state='resolved',resolved_at=? WHERE workstream_id=? AND budget_epoch=?
      AND state<>'resolved'`).run(now, workstream_id, from_epoch);
    return { workstream_id, from_epoch, budget_epoch: from_epoch + 1,
      amount_micros, previous_hard_micros, new_hard_micros, created_at: now };
  });
}

import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CodexRoundBinding {
  workstreamId: string; taskId: string; requestId: string; parentRequestId?: string;
  ownerId: string; plannerSessionId: string; executorSessionId: string; executorEpoch: number;
  round: number; baseSha: string; headSha: string;
}

export interface SyntheticCodexTurnScope {
  readonly binding: Readonly<CodexRoundBinding>;
  readonly digest: string;
  readonly bytes: number;
  readonly threadId: string;
  readonly destination: "codex-app-server";
  readonly accountId: string;
  readonly policyRevision: string;
}

type Authorization<K> = SyntheticCodexTurnScope & { readonly kind: K; readonly id: string; readonly expiresAt: number };
export interface SyntheticCodexAuthorizations {
  readonly localApproval: Authorization<"synthetic_local_approval">;
  readonly providerGrant: Authorization<"synthetic_provider_grant">;
}

export interface SyntheticCodexUsage {
  /** Observed fixture cumulative total, not a provider bill or an upper bound. */
  readonly totalTokens: number;
  readonly deltaTokens: number;
  /** Clean fixture completion with a scoped usage observation; not an authoritative provider receipt. */
  readonly complete: boolean;
}

const denied = () => new Error("Synthetic Codex ledger refused");
const id = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9._:@+-]{1,160}$/.test(v);
const sha = (v: unknown) => typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);

function bindingKey(b: Readonly<CodexRoundBinding>): string {
  const { workstreamId, taskId, requestId, parentRequestId, ownerId, plannerSessionId, executorSessionId, executorEpoch, round, baseSha, headSha } = b;
  if (![workstreamId, taskId, requestId, ownerId, plannerSessionId, executorSessionId].every(id) ||
      (round === 1 ? parentRequestId !== undefined : !id(parentRequestId)) ||
      !Number.isSafeInteger(executorEpoch) || executorEpoch < 1 || executorEpoch > 2_147_483_647 ||
      !Number.isSafeInteger(round) || round < 1 || round > 100 || !sha(baseSha) || !sha(headSha)) throw denied();
  return JSON.stringify([workstreamId, taskId, requestId, parentRequestId, ownerId, plannerSessionId, executorSessionId, executorEpoch, round, baseSha, headSha]);
}

function within(root: string, child: string): boolean {
  const rel = relative(root, child);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
}

/** Test setup only. Each ledger is for one fixture lifecycle and lives outside its checkout and child home.
 * Keep it to inspect incomplete attempts across reopen. There is no production schema, issuer or billing sink. */
export function openSyntheticCodexLedger(directory: string) {
  const stat = lstatSync(directory);
  const temp = realpathSync(tmpdir());
  if (directory === temp || !within(temp, directory) || realpathSync(directory) !== directory ||
      !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw denied();
  const file = join(directory, "codex-fixture.sqlite");
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.uid !== stat.uid || existing.nlink !== 1 || (existing.mode & 0o7777) !== 0o600)) throw denied();
  if (!existing) closeSync(openSync(file, "wx", 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS fixture_turns (
        round INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, binding_key TEXT NOT NULL,
        digest TEXT NOT NULL, bytes INTEGER NOT NULL, destination TEXT NOT NULL, account_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, policy_revision TEXT NOT NULL,
        local_id TEXT NOT NULL UNIQUE, local_expiry INTEGER NOT NULL,
        grant_id TEXT NOT NULL UNIQUE, grant_expiry INTEGER NOT NULL, turn_id TEXT UNIQUE,
        starting_total INTEGER NOT NULL, last_total INTEGER NOT NULL,
        usage_seen INTEGER NOT NULL DEFAULT 0, usage_complete INTEGER NOT NULL DEFAULT 0,
        finished INTEGER NOT NULL DEFAULT 0
      ) STRICT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const lookup = db.prepare("SELECT * FROM fixture_turns WHERE round = ?");
  function row(round: number) {
    return lookup.get(round) as { round: number; thread_id: string; turn_id: string | null; account_id: string;
      starting_total: number; last_total: number; usage_seen: number; usage_complete: number; finished: number } | undefined;
  }
  function usage(round: number): SyntheticCodexUsage {
    const saved = row(round);
    if (!saved) throw denied();
    return Object.freeze({ totalTokens: saved.last_total, deltaTokens: saved.last_total - saved.starting_total, complete: saved.usage_complete === 1 });
  }
  return Object.freeze({
    assertSeparateFrom(...roots: string[]) {
      if (roots.some(root => within(root, directory) || within(directory, root))) throw denied();
    },
    close: () => db.close(),
    usage,
    reserve(scope: SyntheticCodexTurnScope, auth: SyntheticCodexAuthorizations | undefined, now: number) {
      const binding = bindingKey(scope.binding);
      if (!id(scope.threadId) || !id(scope.accountId) || !id(scope.policyRevision) || scope.destination !== "codex-app-server" ||
          !/^[0-9a-f]{64}$/.test(scope.digest) || !Number.isSafeInteger(scope.bytes) || scope.bytes < 1 || scope.bytes > 256 * 1024 ||
          !Number.isSafeInteger(now) || !auth) throw denied();
      const { localApproval, providerGrant } = auth;
      function exact(grant: Authorization<string> | undefined, kind: string) {
        if (!grant || grant.kind !== kind || !id(grant.id) || !Number.isSafeInteger(grant.expiresAt) ||
            grant.expiresAt <= now || grant.digest !== scope.digest || grant.bytes !== scope.bytes ||
            grant.threadId !== scope.threadId || grant.destination !== scope.destination || grant.accountId !== scope.accountId || grant.policyRevision !== scope.policyRevision ||
            bindingKey(grant.binding) !== binding) throw denied();
      }
      exact(localApproval, "synthetic_local_approval");
      exact(providerGrant, "synthetic_provider_grant");
      db.exec("BEGIN IMMEDIATE");
      try {
        const prior = row(scope.binding.round - 1);
        if (scope.binding.round !== 1 && (!prior || prior.usage_complete !== 1 || prior.thread_id !== scope.threadId || prior.account_id !== scope.accountId)) throw denied();
        const total = prior?.last_total ?? 0;
        db.prepare(`INSERT INTO fixture_turns (round, request_id, binding_key, digest, bytes, destination, account_id,
          thread_id, policy_revision, local_id, local_expiry, grant_id, grant_expiry, starting_total, last_total)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(scope.binding.round, scope.binding.requestId, binding, scope.digest, scope.bytes, scope.destination, scope.accountId,
            scope.threadId, scope.policyRevision, localApproval.id, localApproval.expiresAt, providerGrant.id, providerGrant.expiresAt, total, total);
        db.exec("COMMIT");
      } catch {
        db.exec("ROLLBACK");
        throw denied();
      }
    },
    accept(round: number, threadId: string, turnId: string) {
      if (!id(turnId) || db.prepare(`UPDATE fixture_turns SET turn_id = ? WHERE round = ? AND thread_id = ? AND turn_id IS NULL AND finished = 0`)
        .run(turnId, round, threadId).changes !== 1) throw denied();
    },
    observe(round: number, threadId: string, turnId: string, total: number) {
      if (!Number.isSafeInteger(total) || total < 0) throw denied();
      const result = db.prepare(`UPDATE fixture_turns SET last_total = max(last_total, ?), usage_seen = 1
        WHERE round = ? AND thread_id = ? AND turn_id = ? AND finished = 0 AND ? >= last_total`)
        .run(total, round, threadId, turnId, total);
      if (result.changes === 0) {
        const saved = row(round);
        if (!saved || saved.thread_id !== threadId || saved.turn_id !== turnId || saved.finished !== 0) throw denied();
      }
      return usage(round);
    },
    finish(round: number, cleanCompleted: boolean) {
      db.prepare(`UPDATE fixture_turns SET finished = 1,
        usage_complete = CASE WHEN ? = 1 AND turn_id IS NOT NULL AND usage_seen = 1 THEN 1 ELSE 0 END
        WHERE round = ? AND finished = 0`).run(cleanCompleted ? 1 : 0, round);
      return usage(round);
    },
  });
}

export type SyntheticCodexLedger = ReturnType<typeof openSyntheticCodexLedger>;

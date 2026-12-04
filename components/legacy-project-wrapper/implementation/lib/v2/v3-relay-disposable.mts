import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { disposableRelaySchema } from "./v3-relay-disposable-schema.mts";

// No HTTP, external identities, arbitrary payloads, existing database paths, or real decision authority.
// The fixed bytes, time and approval assertions are only for exercises invoked by a disposable test.
const fixtureBytes = () => Buffer.from('{"fixture":"bounded same-owner relay"}');
const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const initialStages = "('awaiting_receipt','awaiting_payload','queued')";
const unclaimed = new Set(["awaiting_receipt", "awaiting_payload", "queued"]);
const REVIEW_OWNER = "fixture-owner";
const WORKSPACE = "fixture-workspace";

type Request = {
  id: string; workspace: string; owner: string; workstream: string; origin: string; origin_epoch: number;
  target: string; target_epoch: number; digest: string; bytes: number; deadline: number; stage: string;
  generation: number; held: number; policy: number; consent: number; receipt: string | null;
};
type Scope = { policy: number; consent: number; ceiling: number; paused: number };
type HoldDecision = {
  id: string; request: string; workspace: string; owner: string; target: string; epoch: number; deadline: number;
  generation: number; stage: string; policy: number; consent: number; at: number;
};
type Draft = { workstream: string; attempt: number; parent: string | null; deadline: number };

function requireState(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
const clock = (t: number) => requireState(Number.isSafeInteger(t) && t >= 0, "invalid fixture time");
// The app pins older @types/node; these are the supported Node 24+ SQLite test APIs.
type FixtureDb = DatabaseSync & {
  function(name: string, options: { deterministic: boolean }, fn: (bytes: Uint8Array) => string): void;
};
const backup = (sqlite as typeof sqlite & { backup(source: DatabaseSync, destination: string): Promise<number> }).backup;
function registerDigest(db: DatabaseSync) {
  (db as FixtureDb).function("relay_fixture_sha256", { deterministic: true }, digest);
}
function open(file: string) {
  const db = new sqlite.DatabaseSync(file, { enableForeignKeyConstraints: true });
  db.exec("PRAGMA busy_timeout=0; PRAGMA secure_delete=ON");
  registerDigest(db);
  return db;
}

export function createDisposableRelay() {
  requireState(process.env.HOSTED !== "1", "disposable relay unavailable in hosted mode");
  const dir = mkdtempSync(join(tmpdir(), "align-relay05-"));
  const file = join(dir, "relay.sqlite");
  const image = join(dir, "snapshot.sqlite");
  const connections = new Set<DatabaseSync>();
  try {
    const primary = connect();
    primary.db.exec("PRAGMA journal_mode=WAL;" + disposableRelaySchema);
    primary.db.exec(`
      INSERT INTO scope (workspace,owner,policy,consent,ceiling)
        VALUES ('fixture-workspace','fixture-owner',1,1,128), ('other-workspace','fixture-owner',1,1,128),
               ('fixture-workspace','other-owner',1,1,128);
      INSERT INTO device VALUES ('fixture-workspace','fixture-owner','origin-device',1),
        ('fixture-workspace','fixture-owner','target-device',1), ('other-workspace','fixture-owner','target-device',1),
        ('fixture-workspace','other-owner','other-device',1);
      INSERT INTO session VALUES ('fixture-workspace','fixture-owner','origin-device','origin',1,1),
        ('fixture-workspace','fixture-owner','target-device','target',1,1),
        ('fixture-workspace','fixture-owner','target-device','target',2,0),
        ('other-workspace','fixture-owner','target-device','foreign',1,1),
        ('fixture-workspace','other-owner','other-device','other-owners-target',1,1);
    `);
    return {
      primary, connect: () => connect(), cleanup,
      // Inspect a WAL-aware snapshot, never reopen it for operations (it can contain historical authority).
      async inspectSnapshot(): Promise<DatabaseSync> {
        await backup(primary.db, image);
        const snapshot = new sqlite.DatabaseSync(image, { readOnly: true });
        registerDigest(snapshot);
        connections.add(snapshot);
        return snapshot;
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
  function connect() {
    const db = open(file);
    connections.add(db);
    return protocol(db);
  }
  function cleanup() {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function protocol(db: DatabaseSync) {
  // Origin-local only. Staging performs no SQLite write and no network, hash, or length projection.
  const drafts = new Map<string, Draft>();
  const run = (s: string, ...p: SQLInputValue[]) => db.prepare(s).run(...p).changes;
  const row = <T,>(s: string, ...p: SQLInputValue[]) => db.prepare(s).get(...p) as T | undefined;
  const getRequest = (id: string) => row<Request>("SELECT * FROM request WHERE id=? AND (workspace,owner)=(?,?)", id, WORKSPACE, REVIEW_OWNER);
  const scope = () => row<Scope>("SELECT policy,consent,ceiling,paused FROM scope WHERE (workspace,owner)=(?,?)", WORKSPACE, REVIEW_OWNER)!;
  const writing = <T,>(now: number, fn: () => T): T => {
    clock(now);
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const sessionIsCurrent = (r: Request, id: string, epoch: number) => row(`SELECT 1 FROM session s JOIN device d
    ON (s.workspace,s.owner,s.device)=(d.workspace,d.owner,d.id)
    WHERE (s.workspace,s.owner,s.id,s.epoch,s.current,d.active)=(?,?,?,?,1,1)`, r.workspace,r.owner,id,epoch);
  const authorize = (r: Request | undefined, now: number, held: boolean) => {
    const s = scope();
    requireState(r && unclaimed.has(r.stage) && now < r.deadline, "request is not live");
    requireState(s.paused === 0 && r.held === Number(held), "request hold or Pause prevents action");
    requireState(r.policy === s.policy && r.consent === s.consent && r.bytes <= s.ceiling, "policy, consent or ceiling changed");
    requireState(sessionIsCurrent(r,r.origin,r.origin_epoch) && sessionIsCurrent(r,r.target,r.target_epoch), "stale session");
    return r;
  };
  const finish = (stage: "withdrawn" | "expired", id: string) => {
    const r = getRequest(id);
    if (!r || !unclaimed.has(r.stage)) return false;
    const terminal = r.held ? ",held=0" : "";
    const scrub = r.stage === "queued" ? ",payload=NULL,enqueue_grant=NULL,enqueued_at=NULL" : "";
    run(`UPDATE request SET stage=?${terminal}${scrub} WHERE id=?`,stage,id);
    run("UPDATE grant_record SET voided=1 WHERE request_id=? AND consumed_at IS NULL AND voided=0",id);
    return true;
  };
  return {
    db, // exposed only to regression code to inspect normal relational constraints
    status(id: string) {
      const r = getRequest(id);
      return r ? { stage: r.stage, held: Boolean(r.held), deadline: r.deadline } : undefined;
    },
    stage(id: string, draft: Draft) {
      requireState(!drafts.has(id), "draft already staged");
      drafts.set(id,{ ...draft });
    },
    // A synthetic yes, bound to the staged ID. No verifier, rendered decision or real receipt is claimed.
    author(id: string, yes: { request: string; decision: string; approved: boolean }, now: number) {
      const draft = drafts.get(id);
      requireState(draft && yes.approved && yes.request === id && yes.decision, "no bound author decision");
      writing(now, () => {
        const s = scope();
        const bytes = fixtureBytes();
        requireState(!s.paused && now < draft.deadline && bytes.length <= s.ceiling, "author action not eligible");
        requireState(row(`SELECT 1 FROM session s JOIN device d
          ON (s.workspace,s.owner,s.device)=(d.workspace,d.owner,d.id)
          WHERE (s.workspace,s.owner,s.epoch,s.current,d.active)=(?,?,1,1,1)
            AND s.id IN ('origin','target') GROUP BY s.workspace,s.owner HAVING count(*)=2`, WORKSPACE, REVIEW_OWNER), "stale session");
        run(`INSERT INTO request (id,workspace,owner,workstream,origin,origin_epoch,target,target_epoch,attempt,parent,digest,bytes,policy,consent,author,deadline)
          VALUES (?,?,?,?,'origin',1,'target',1,?,?,?,?,?,?,?,?)`,
          id,WORKSPACE,REVIEW_OWNER,draft.workstream,draft.attempt,draft.parent,digest(bytes),bytes.length,s.policy,s.consent,yes.decision,draft.deadline);
      });
      drafts.delete(id);
    },
    receipt(id: string, decision: string, now: number) {
      writing(now, () => {
        const r = authorize(getRequest(id),now,false);
        requireState(r.stage === "awaiting_receipt" && decision,"no independent fixture receipt");
        run("UPDATE request SET receipt=?,stage='awaiting_payload' WHERE id=?",decision,id);
      });
    },
    grant(id: string, grantId: string, now: number, expires: number) {
      clock(expires);
      writing(now, () => {
        const r = authorize(getRequest(id),now,false);
        requireState(r.stage === "awaiting_payload", "request not awaiting a grant");
        run(`INSERT INTO grant_record(id,request_id,digest,bytes,policy,consent,author,receipt,generation,issued_at,expires_at)
          SELECT ?,id,digest,bytes,policy,consent,author,receipt,generation,?,? FROM request WHERE id=?`,grantId,now,expires,id);
      });
    },
    redeem(id: string, grant: string, now: number) {
      return writing(now, () => {
        const r = authorize(getRequest(id),now,false);
        requireState(r.stage === "awaiting_payload", "request not awaiting payload");
        const bytes = fixtureBytes();
        requireState(r.digest === digest(bytes) && r.bytes === bytes.length, "wrong fixture payload");
        run("UPDATE request SET stage='queued',payload=?,enqueue_grant=?,enqueued_at=? WHERE id=?",bytes,grant,now,id);
      });
    },
    revoke(id: string, grant: string, now: number) {
      return writing(now, () => {
        if (!getRequest(id)) return false;
        return Boolean(run("UPDATE grant_record SET voided=1 WHERE request_id=? AND id=? AND consumed_at IS NULL AND voided=0",id,grant));
      });
    },
    claimFixture(id: string, target: string, epoch: number, now: number) {
      return writing(now, () => {
        const r = authorize(getRequest(id),now,false);
        requireState(r.stage === "queued" && target === r.target && epoch === r.target_epoch, "not a claimable target");
        // This rehearsal has no payload return path, claim endpoint, network send or dispatcher.
        run("UPDATE request SET stage='claimed',payload=NULL,enqueue_grant=NULL,enqueued_at=NULL WHERE id=?",id);
        return { stage: "claimed" } as const;
      });
    },
    pause(now: number) {
      writing(now, () => run("UPDATE scope SET paused=1,generation=generation+1 WHERE (workspace,owner)=(?,?)",WORKSPACE,REVIEW_OWNER));
    },
    resume(now: number) {
      writing(now, () => run("UPDATE scope SET paused=0 WHERE (workspace,owner,paused)=(?,?,1)",WORKSPACE,REVIEW_OWNER));
    },
    reconfirm(decision: HoldDecision, now: number) {
      writing(now, () => {
        const r = authorize(getRequest(decision.request),now,true);
        // The proof takes a fake explicit decision for the exact live hold, not browser or OS authority.
        requireState(decision.id && decision.at === now && decision.workspace === r.workspace && decision.owner === r.owner,
          "missing fresh fixture hold decision");
        run(`INSERT INTO reconfirmed (request_id,generation,decision,stage,target,target_epoch,deadline,policy,consent,decided_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,r.id,decision.generation,decision.id,decision.stage,decision.target,decision.epoch,
          decision.deadline,decision.policy,decision.consent,decision.at);
        // Reconfirmation grants no payload authority. In this proof, discard a prior queued copy;
        // continuing requires independent grant issuance and redemption for this generation.
        if (r.stage === "queued") {
          run("UPDATE request SET held=0,stage='awaiting_payload',payload=NULL,enqueue_grant=NULL,enqueued_at=NULL WHERE id=?",r.id);
        } else {
          run("UPDATE request SET held=0 WHERE id=?",r.id);
        }
      });
    },
    withdraw(id: string, now: number) {
      return writing(now, () => finish("withdrawn",id));
    },
    expire(now: number) {
      return writing(now, () => {
        for (const r of db.prepare(`SELECT id FROM request WHERE deadline<=? AND stage IN ${initialStages}`).all(now)) finish("expired", r.id as string);
      });
    },
  };
}

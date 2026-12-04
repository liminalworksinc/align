// Test-only transaction model. No route/startup, auth parser, real provider or external inputs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const schema = readFileSync(new URL("./relay-pause-proof.sql", import.meta.url), "utf8");
export const fixtureBytes = () => Buffer.from('{"fixture":"hello"}');
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const open = (file) => {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
  db.function("fixture_sha256", { deterministic: true }, sha256);
  return db;
};

// Callers supply only these test identities and an explicit fake clock.
export function createProof(file = ":memory:") {
  const db = open(file);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(schema);
  db.exec(`
    INSERT INTO workspace VALUES ('red',1,32,7),('blue',1,32,7);
    INSERT INTO member VALUES ('red','a',1),('red','b',1),('red','c',1),('blue','a',1),('blue','b',1);
    INSERT INTO device VALUES ('red','a','origin',1),('red','b','inbox',1),('red','c','other',1),('blue','a','origin',1),('blue','b','inbox',1);
    INSERT INTO target VALUES ('red','b','inbox','target',1,1),('red','b','inbox','target',2,0),('red','c','other','other-target',1,1),('blue','b','inbox','target',1,1);
    INSERT INTO goal VALUES ('red','review-goal',1),('red','other-goal',1),('blue','review-goal',1);
    INSERT INTO goal_reader VALUES ('red','review-goal','a',1),('red','review-goal','b',1),
      ('red','other-goal','a',1),('red','other-goal','b',1),('blue','review-goal','a',1),('blue','review-goal','b',1);
  `);
  return connection(db);
}
export function reopenProof(file) { return connection(open(file)); }

const requireState = (truth, code = "ineligible") => { if (!truth) throw new Error(code); };
const unclaimed = "('pending','accepted_awaiting_payload','queued')";
const unaffectable = new Set(["delivered", "withdrawn", "invalidated", "expired"]);
function connection(db) {
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const txn = (action) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const row = (id) => one("SELECT * FROM request WHERE id=?", id);
  const approval = (id) => one("SELECT * FROM approval WHERE request=? ORDER BY sequence DESC LIMIT 1", id);
  const grant = (id) => one("SELECT * FROM grant_record WHERE request=? ORDER BY sequence DESC LIMIT 1", id);
  const ceiling = (ws) => one("SELECT * FROM workspace WHERE id=?", ws);
  const policyDigest = (ws) => sha256(JSON.stringify({ ...ceiling(ws) }));
  const paused = (ws, person) => one("SELECT paused,revision,at FROM pause WHERE ws=? AND person=? ORDER BY revision DESC LIMIT 1", ws, person);
  const active = (ws, person) => one("SELECT active FROM member WHERE ws=? AND person=?", ws, person)?.active === 1;
  const deviceActive = (ws, person, device) => active(ws, person) &&
    one("SELECT active FROM device WHERE ws=? AND person=? AND id=?", ws, person, device)?.active === 1;
  const within = (r, c) => r.bytes <= c.max_bytes && r.retention <= c.max_retention;
  const eligibleGoal = (r) => r.goal === null || Boolean(one(`SELECT 1 FROM goal g
    JOIN goal_reader s ON (s.ws,s.goal,s.person,s.visible)=(g.ws,g.id,?,1)
    JOIN goal_reader t ON (t.ws,t.goal,t.person,t.visible)=(g.ws,g.id,?,1)
    WHERE g.ws=? AND g.id=? AND g.bindable=1`, r.sender, r.recipient, r.ws, r.goal));
  const bound = (r, now) => !unaffectable.has(r.stage) && r.expiry > now &&
    deviceActive(r.ws,r.sender,r.origin) && deviceActive(r.ws,r.recipient,r.receiver) &&
    one(`SELECT opted_in FROM target WHERE (ws,person,device,id,epoch)=(?,?,?,?,?)`,
      r.ws,r.recipient,r.receiver,r.session,r.epoch)?.opted_in === 1 &&
    eligibleGoal(r) && within(r, ceiling(r.ws));
  const notPaused = (r) => !paused(r.ws, r.sender)?.paused && !paused(r.ws, r.recipient)?.paused;
  const ready = (r, now) => {
    requireState(r && bound(r, now));
    requireState(r.hold === null && notPaused(r), "held");
  };
  const matchingRule = (r, id, now) => r.goal !== null && r.sender !== r.recipient &&
    eligibleGoal(r) && within(r, ceiling(r.ws)) && Boolean(one(`SELECT 1 FROM receive_rule
      WHERE (id,ws,goal,sender,recipient,receiver,session,epoch,kind,purpose)=(?,?,?,?,?,?,?,?,?,?)
      AND revoked=0 AND expiry>? AND max_bytes>=? AND max_retention>=?`,
      id,r.ws,r.goal,r.sender,r.recipient,r.receiver,r.session,r.epoch,r.kind,r.purpose,now,r.bytes,r.retention));
  const consentCurrent = (r, a, now) => a && a.author === 1 && a.revision === ceiling(r.ws).revision &&
    (a.rule === null ? a.receipt === 1 : matchingRule(r, a.rule, now));
  const addApproval = (r, sequence, author, receipt, rule) => run(`INSERT INTO approval VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    r.ws,r.id,sequence,ceiling(r.ws).revision,r.digest,r.bytes,r.sender,r.recipient,r.receiver,r.session,r.epoch,r.kind,r.purpose,author,receipt,rule);
  const close = (r, stage, now) => {
    if (unaffectable.has(r.stage)) return false;
    run("UPDATE grant_record SET voided=? WHERE request=? AND voided IS NULL", now,r.id);
    run("UPDATE request SET stage=?,hold=NULL,payload=NULL WHERE id=?", stage,r.id);
    return true;
  };
  return { db, run, one, all, txn, row, approval, grant, policyDigest,
    submit(id, now, overrides = {}) {
      return txn(() => {
        // This adapter starts *after* a separately supplied author approval. A rule cannot supply it.
        const r = { id, ws:"red", sender:"a", origin:"origin", recipient:"b", receiver:"inbox", session:"target", epoch:1,
          goal:null, task:id, round:1, parent:null, kind:"note", purpose:"review", digest:sha256(fixtureBytes()), bytes:fixtureBytes().length,
          retention:3, expiry:100, author:true, stage:"pending", ...overrides };
        requireState(r.author === true, "no author decision");
        requireState(notPaused(r), "held");
        requireState(bound(r,now));
        run(`INSERT INTO request(id,ws,sender,origin,recipient,receiver,session,epoch,goal,task,round,parent,kind,purpose,digest,bytes,retention,expiry,stage)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
          r.id,r.ws,r.sender,r.origin,r.recipient,r.receiver,r.session,r.epoch,r.goal,r.task,r.round,r.parent,r.kind,r.purpose,r.digest,r.bytes,r.retention,r.expiry);
      });
    },
    createRule({ id="rule", ws="red", goal="review-goal", sender="a", recipient="b", receiver="inbox", session="target", epoch=1,
      actor="b", maxBytes=32, maxRetention=7, expiry=90 } = {}) {
      return txn(() => {
        const c = ceiling(ws);
        requireState(actor === recipient && sender !== recipient && active(ws, sender) && deviceActive(ws, recipient, receiver));
        requireState(eligibleGoal({ ws, goal, sender, recipient }) && maxBytes <= c.max_bytes && maxRetention <= c.max_retention);
        run(`INSERT INTO receive_rule(id,ws,goal,sender,recipient,receiver,session,epoch,kind,purpose,max_bytes,max_retention,expiry)
          VALUES (?,?,?,?,?,?,?,?,'note','review',?,?,?)`, id,ws,goal,sender,recipient,receiver,session,epoch,maxBytes,maxRetention,expiry);
      });
    },
    accept(id, now, { author=true, receipt=true, rule=null } = {}) {
      return txn(() => {
        const r = row(id);
        ready(r, now);
        requireState(r.stage === "pending", "wrong stage");
        requireState(author === true && (rule === null ? receipt === true : receipt === false && matchingRule(r,rule,now)), "missing authority");
        const sequence = (approval(id)?.sequence ?? 0) + 1;
        addApproval(r,sequence,1,Number(receipt),rule);
        const g = `${id}/${sequence}`;
        run("INSERT INTO grant_record(id,request,sequence,revision,digest,bytes,issued,expiry) VALUES (?,?,?,?,?,?,?,?)",
          g,id,sequence,ceiling(r.ws).revision,r.digest,r.bytes,now,Math.min(r.expiry,now+10));
        run("UPDATE request SET stage='accepted_awaiting_payload' WHERE id=?", id);
        return g;
      });
    },
    redeem(id, g, now, bytes = fixtureBytes()) {
      return txn(() => {
        const r = row(id);
        ready(r,now);
        requireState(r.stage === "accepted_awaiting_payload" && consentCurrent(r,approval(id),now));
        requireState(bytes.length === r.bytes && sha256(bytes) === r.digest, "not exact bytes");
        const changes = run(`UPDATE grant_record SET consumed=? WHERE (id,request,sequence,revision)=(?,?,?,?)
          AND issued<=? AND expiry>? AND consumed IS NULL AND voided IS NULL`, now,g,id,approval(id).sequence,ceiling(r.ws).revision,now,now).changes;
        requireState(changes === 1, "grant unavailable");
        run("UPDATE request SET stage='queued',payload=? WHERE id=?", bytes,id);
      });
    },
    claim(id, now) {
      return txn(() => {
        const r = row(id);
        ready(r,now);
        const g = grant(id);
        requireState(r.stage === "queued" && g?.consumed !== null && g?.voided === null &&
          g.sequence === approval(id)?.sequence && consentCurrent(r,approval(id),now));
        run("UPDATE request SET stage='delivered',payload=NULL WHERE id=?", id);
        return Buffer.from(r.payload);
      });
    },
    setPause(ws, person, on, now) {
      return txn(() => {
        requireState(active(ws,person));
        // Same-state retries return the same confirmed revision; a newer Pause after a Resume creates another revision.
        const previous = paused(ws,person);
        if (previous?.paused === Number(on)) return previous.revision;
        const revision = Number(run("INSERT INTO pause(ws,person,paused,at) VALUES (?,?,?,?)", ws,person,Number(on),now).lastInsertRowid);
        if (on) run(`UPDATE request SET hold=? WHERE ws=? AND (sender=? OR recipient=?) AND stage IN ${unclaimed}`,
          revision,ws,person,person);
        return revision;
      });
    },
    pauseState(ws, person, { localPaused = false, responseKnown = true } = {}) {
      const current = paused(ws,person);
      const observation = responseKnown && current ? { status: current.paused ? "paused" : "resumed", revision: current.revision } : { status:"unknown" };
      // Project confirmed evidence only; callers may keep their last confirmed view when receipt is lost.
      const held = responseKnown ? all(`SELECT id AS requestId,stage AS phase,session AS targetSessionId,CAST(epoch AS TEXT) AS targetEpochId,
        hold AS holdRevision,expiry AS originalExpiresAtMs FROM request WHERE ws=? AND (sender=? OR recipient=?) AND hold IS NOT NULL ORDER BY id`,
        ws,person,person).map((r) => ({ ...r })) : [];
      return { mode:"fixture_only", workspaceId:ws, personId:person, localPaused, shared:observation, held };
    },
    reconfirm(id, now, decision, { senderCurrent, receiptCurrent, rule = null }) {
      return txn(() => {
        const r = row(id);
        requireState(r && r.hold !== null && notPaused(r) && bound(r,now));
        const { scope, actor, policy } = decision;
        requireState(decision.mode === "fixture_only" && decision.verified === true && decision.decision === "approve" &&
          actor.workspaceId === r.ws && [r.sender,r.recipient].includes(actor.personId) && deviceActive(r.ws,actor.personId,actor.deviceId) &&
          scope.action === "resume_held_receipt" && scope.requestId === r.id && scope.originalExpiresAtMs === r.expiry &&
          scope.targetSessionId === r.session && scope.targetEpochId === String(r.epoch) && scope.holdRevision === r.hold &&
          policy.revision === ceiling(r.ws).revision && policy.workspaceId === r.ws && policy.policyDigest === policyDigest(r.ws) &&
          decision.consentSequence === (approval(id)?.sequence ?? 0) &&
          decision.issuedAtMs >= Math.max(paused(r.ws,r.sender)?.at ?? 0, paused(r.ws,r.recipient)?.at ?? 0) &&
          decision.issuedAtMs <= decision.decidedAtMs && decision.decidedAtMs <= now && decision.expiresAtMs > now, "bad fresh decision");
        requireState(senderCurrent === true && (receiptCurrent === true ? rule === null :
          rule !== null && matchingRule(r,rule,now)), "missing current authority");
        run("INSERT INTO reconfirmation VALUES (?,?,?,?)", decision.challengeId,r.ws,id,r.hold);
        // Conservative rehearsal choice: discard any queued copy and require a new separately issued grant.
        run("UPDATE grant_record SET voided=? WHERE request=? AND voided IS NULL", now,id);
        run("UPDATE request SET hold=NULL,stage='pending',payload=NULL WHERE id=?", id);
      });
    },
    receipt(id, now) {
      const r = row(id);
      const status = r.hold !== null ? "held" : { accepted_awaiting_payload:"accepted", queued:"queued", delivered:"delivered",
        withdrawn:"withdrawn", expired:"expired", pending:"staged", invalidated:"not_sent" }[r.stage];
      return { mode:"fixture_only", receiptId:`receipt-${r.id}-${now}`, actor:{ personId:r.sender, deviceId:r.origin, workspaceId:r.ws },
        route:"relay", originLabel:"fixture origin", destinationLabel:"fixture inbox", provider:null, status, observedAtMs:now,
        receiptRuleId:approval(id)?.rule ?? null, accounting:"not_applicable" };
    },
    withdraw(id, now) { return txn(() => close(row(id),"withdrawn",now)); },
    changeGoal(ws, id, now, { person, enabled }) {
      return txn(() => {
        const q = person === undefined ? run("UPDATE goal SET bindable=? WHERE ws=? AND id=?",Number(enabled),ws,id) :
          run("UPDATE goal_reader SET visible=? WHERE ws=? AND goal=? AND person=?",Number(enabled),ws,id,person);
        requireState(q.changes === 1);
        if (!enabled) {
          run(`UPDATE receive_rule SET revoked=1 WHERE ws=? AND goal=?
            AND (? IS NULL OR ? IN (sender,recipient))`, ws,id,person ?? null,person ?? null);
          for (const r of all(`SELECT * FROM request WHERE ws=? AND goal=? AND stage IN ${unclaimed}
            AND (? IS NULL OR ? IN (sender,recipient))`, ws,id,person ?? null,person ?? null)) close(r,"invalidated",now);
        }
      });
    },
    expire(now) { return txn(() => all(`SELECT * FROM request WHERE stage IN ${unclaimed} AND expiry<=?`, now).forEach(r => close(r,"expired",now))); },
    revokeRule(id, now) {
      return txn(() => {
        run("UPDATE receive_rule SET revoked=1 WHERE id=?", id);
        for (const r of all(`SELECT r.* FROM request r JOIN grant_record g ON g.request=r.id AND g.voided IS NULL
          JOIN approval a ON (a.request,a.sequence)=(g.request,g.sequence) WHERE a.rule=?`, id)) close(r,"invalidated",now);
      });
    },
    changePolicy(ws, now, maxBytes) {
      return txn(() => {
        run("UPDATE workspace SET revision=revision+1,max_bytes=? WHERE id=?", maxBytes,ws);
        for (const r of all(`SELECT * FROM request WHERE ws=? AND stage IN ${unclaimed}`, ws)) close(r,"invalidated",now);
      });
    },
  };
}

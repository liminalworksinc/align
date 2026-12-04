// RELAY-05 candidate only. Never add this schema to the startup migrations or apply it to an app database.
// This same-owner storage model is not a wire format, approval verifier, or production custody protocol.
export const disposableRelaySchema = `
CREATE TABLE scope (
  workspace TEXT NOT NULL, owner TEXT NOT NULL,
  policy INTEGER NOT NULL CHECK (policy > 0), consent INTEGER NOT NULL CHECK (consent > 0),
  ceiling INTEGER NOT NULL CHECK (ceiling > 0),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  PRIMARY KEY (workspace,owner)
) STRICT;
CREATE TABLE device (
  workspace TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  PRIMARY KEY (workspace,owner,id), FOREIGN KEY (workspace,owner) REFERENCES scope ON DELETE CASCADE
) STRICT;
CREATE TABLE session (
  workspace TEXT NOT NULL, owner TEXT NOT NULL, device TEXT NOT NULL,
  id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK (epoch > 0), current INTEGER NOT NULL CHECK (current IN (0,1)),
  PRIMARY KEY (workspace,owner,id,epoch),
  FOREIGN KEY (workspace,owner,device) REFERENCES device ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX session_current_epoch ON session(workspace,owner,id) WHERE current = 1;
CREATE TRIGGER session_binding_immutable BEFORE UPDATE OF workspace,owner,device,id,epoch ON session
BEGIN SELECT RAISE(ABORT,'immutable session binding'); END;
CREATE TRIGGER scope_pause_generation BEFORE UPDATE OF paused,generation ON scope
WHEN NOT ((NEW.paused=1 AND NEW.generation=OLD.generation+1) OR
  (OLD.paused=1 AND NEW.paused=0 AND NEW.generation=OLD.generation))
BEGIN SELECT RAISE(ABORT,'invalid Pause generation'); END;
CREATE TABLE request (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, owner TEXT NOT NULL, workstream TEXT NOT NULL,
  origin TEXT NOT NULL, origin_epoch INTEGER NOT NULL, target TEXT NOT NULL, target_epoch INTEGER NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0), parent TEXT,
  parent_attempt INTEGER GENERATED ALWAYS AS (attempt - 1) STORED,
  digest TEXT NOT NULL CHECK (length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'), bytes INTEGER NOT NULL CHECK (bytes > 0),
  policy INTEGER NOT NULL, consent INTEGER NOT NULL, author TEXT NOT NULL UNIQUE,
  receipt TEXT UNIQUE, deadline INTEGER NOT NULL,
  stage TEXT NOT NULL DEFAULT 'awaiting_receipt' CHECK (stage IN ('awaiting_receipt','awaiting_payload','queued','claimed','withdrawn','expired')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0), held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0,1)),
  payload BLOB, enqueue_grant TEXT, enqueued_at INTEGER,
  FOREIGN KEY (workspace,owner,origin,origin_epoch) REFERENCES session ON DELETE CASCADE,
  FOREIGN KEY (workspace,owner,target,target_epoch) REFERENCES session ON DELETE CASCADE,
  FOREIGN KEY (workspace,owner,workstream,parent_attempt,parent) REFERENCES request(workspace,owner,workstream,attempt,id) ON DELETE CASCADE,
  UNIQUE (workspace,owner,workstream,attempt,id), UNIQUE (workspace,owner,workstream,attempt),
  UNIQUE (id,digest,bytes,policy,consent,author,receipt),
  FOREIGN KEY (id,enqueue_grant) REFERENCES grant_record(request_id,id) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((attempt = 1) = (parent IS NULL)),
  CHECK (stage NOT IN ('awaiting_payload','queued','claimed') OR receipt IS NOT NULL),
  CHECK ((stage='queued') = (payload IS NOT NULL)),
  CHECK (payload IS NULL OR (length(payload) = bytes AND relay_fixture_sha256(payload) = digest)),
  CHECK ((stage='queued') = (enqueue_grant IS NOT NULL AND enqueued_at IS NOT NULL)),
  CHECK (stage='queued' OR (enqueue_grant IS NULL AND enqueued_at IS NULL)),
  CHECK (enqueued_at IS NULL OR enqueued_at < deadline),
  CHECK (stage NOT IN ('claimed','withdrawn','expired') OR held=0)
) STRICT;
CREATE INDEX request_expiry ON request(deadline);
CREATE TABLE grant_record (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL,
  policy INTEGER NOT NULL, consent INTEGER NOT NULL, author TEXT NOT NULL, receipt TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0), issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER, voided INTEGER NOT NULL DEFAULT 0 CHECK (voided IN (0,1)),
  FOREIGN KEY (request_id,digest,bytes,policy,consent,author,receipt)
    REFERENCES request(id,digest,bytes,policy,consent,author,receipt) ON DELETE CASCADE,
  UNIQUE (request_id,id), UNIQUE (request_id,generation), CHECK (issued_at < expires_at),
  CHECK (consumed_at IS NULL OR (voided=0 AND consumed_at >= issued_at AND consumed_at < expires_at))
) STRICT;
CREATE UNIQUE INDEX one_unused_grant ON grant_record(request_id) WHERE consumed_at IS NULL AND voided=0;
CREATE TABLE reconfirmed (
  request_id TEXT NOT NULL REFERENCES request(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, decision TEXT NOT NULL UNIQUE,
  stage TEXT NOT NULL, target TEXT NOT NULL, target_epoch INTEGER NOT NULL,
  deadline INTEGER NOT NULL, policy INTEGER NOT NULL, consent INTEGER NOT NULL, decided_at INTEGER NOT NULL,
  PRIMARY KEY (request_id,generation), CHECK (decided_at < deadline)
) STRICT;
CREATE TRIGGER exact_reconfirmation BEFORE INSERT ON reconfirmed
WHEN NOT EXISTS (
  SELECT 1 FROM request r JOIN scope s USING (workspace,owner)
  WHERE (r.id,r.generation,r.stage,r.target,r.target_epoch,r.deadline,r.policy,r.consent) =
    (NEW.request_id,NEW.generation,NEW.stage,NEW.target,NEW.target_epoch,NEW.deadline,NEW.policy,NEW.consent)
    AND r.held=1 AND s.paused=0 AND r.policy=s.policy AND r.consent=s.consent AND r.bytes<=s.ceiling)
BEGIN SELECT RAISE(ABORT,'reconfirmation needs exact current hold'); END;
CREATE TRIGGER request_starts_unqueued BEFORE INSERT ON request
WHEN NEW.stage<>'awaiting_receipt' OR NEW.receipt IS NOT NULL OR NEW.held<>0 OR NEW.generation<>0
BEGIN SELECT RAISE(ABORT,'expected initial relay state'); END;
CREATE TRIGGER request_binding_immutable BEFORE UPDATE OF id,workspace,owner,workstream,origin,origin_epoch,target,target_epoch,
  attempt,parent,digest,bytes,policy,consent,author,deadline ON request
BEGIN SELECT RAISE(ABORT,'immutable request binding'); END;
CREATE TRIGGER receipt_once BEFORE UPDATE OF receipt ON request
WHEN NOT (OLD.receipt IS NULL AND NEW.receipt IS NOT NULL AND NEW.receipt<>OLD.author
          AND OLD.stage='awaiting_receipt' AND NEW.stage='awaiting_payload' AND OLD.held=0 AND NEW.held=0)
BEGIN SELECT RAISE(ABORT,'invalid receipt transition'); END;
CREATE TRIGGER request_legal_stage BEFORE UPDATE OF stage ON request
WHEN NOT ((OLD.stage IN ('awaiting_receipt','awaiting_payload','queued') AND NEW.stage IN ('withdrawn','expired'))
  OR (OLD.stage='queued' AND NEW.stage='awaiting_payload' AND OLD.held=1 AND NEW.held=0)
  OR (OLD.held=0 AND NEW.held=0 AND (
    (OLD.stage='awaiting_receipt' AND NEW.stage='awaiting_payload') OR
    (OLD.stage='awaiting_payload' AND NEW.stage='queued') OR
    (OLD.stage='queued' AND NEW.stage='claimed'))))
BEGIN SELECT RAISE(ABORT,'illegal relay stage'); END;
CREATE TRIGGER queue_payload_frozen BEFORE UPDATE OF payload,enqueue_grant,enqueued_at ON request
WHEN NOT ((OLD.stage='awaiting_payload' AND NEW.stage='queued') OR
  (OLD.stage='queued' AND NEW.stage IN ('claimed','withdrawn','expired','awaiting_payload')))
BEGIN SELECT RAISE(ABORT,'immutable queued payload'); END;
CREATE TRIGGER held_transition BEFORE UPDATE OF held,generation ON request
WHEN NOT ((NEW.held=1 AND NEW.stage=OLD.stage AND OLD.stage IN ('awaiting_receipt','awaiting_payload','queued')
    AND NEW.generation>OLD.generation AND EXISTS (
      SELECT 1 FROM scope s WHERE (s.workspace,s.owner,s.generation,s.paused)=(OLD.workspace,OLD.owner,NEW.generation,1)))
  OR (OLD.held=1 AND NEW.held=0 AND NEW.generation=OLD.generation AND (
    NEW.stage IN ('withdrawn','expired') OR ((OLD.stage=NEW.stage AND OLD.stage<>'queued'
      OR OLD.stage='queued' AND NEW.stage='awaiting_payload') AND EXISTS (
      SELECT 1 FROM reconfirmed c WHERE (c.request_id,c.generation)=(OLD.id,OLD.generation)) AND EXISTS (
      SELECT 1 FROM scope s WHERE (s.workspace,s.owner,s.paused)=(OLD.workspace,OLD.owner,0))))))
BEGIN SELECT RAISE(ABORT,'invalid hold transition'); END;
CREATE TRIGGER reconfirmed_immutable BEFORE UPDATE ON reconfirmed
BEGIN SELECT RAISE(ABORT,'immutable reconfirmation'); END;
CREATE TRIGGER grant_issued_for_ready_request BEFORE INSERT ON grant_record
WHEN NEW.consumed_at IS NOT NULL OR NEW.voided<>0 OR NOT EXISTS (
  SELECT 1 FROM request r JOIN scope s USING (workspace,owner)
  WHERE (r.id,r.generation,r.stage,r.held,s.paused)=(NEW.request_id,NEW.generation,'awaiting_payload',0,0)
    AND NEW.expires_at<=r.deadline)
BEGIN SELECT RAISE(ABORT,'invalid relay grant issue'); END;
CREATE TRIGGER grant_immutable BEFORE UPDATE OF id,request_id,digest,bytes,policy,consent,author,receipt,generation,issued_at,expires_at ON grant_record
BEGIN SELECT RAISE(ABORT,'immutable grant binding'); END;
CREATE TRIGGER grant_monotonic_void BEFORE UPDATE OF voided ON grant_record
WHEN OLD.voided<>0 OR NEW.voided<>1 OR OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'illegal relay grant revocation'); END;
CREATE TRIGGER pause_holds_and_voids AFTER UPDATE OF paused,generation ON scope WHEN NEW.paused=1
BEGIN
  UPDATE request SET held=1,generation=NEW.generation WHERE (workspace,owner)=(NEW.workspace,NEW.owner)
    AND stage IN ('awaiting_receipt','awaiting_payload','queued');
  UPDATE grant_record SET voided=1 WHERE consumed_at IS NULL AND voided=0 AND request_id IN (
    SELECT id FROM request WHERE (workspace,owner)=(NEW.workspace,NEW.owner) AND held=1);
END;
CREATE TRIGGER grant_consume_only_on_enqueue BEFORE UPDATE OF consumed_at ON grant_record
WHEN OLD.consumed_at IS NOT NULL OR OLD.voided<>0 OR NOT EXISTS (
  SELECT 1 FROM request r WHERE (r.id,r.generation,r.stage,r.enqueue_grant,r.enqueued_at)=
    (OLD.request_id,OLD.generation,'queued',OLD.id,NEW.consumed_at))
BEGIN SELECT RAISE(ABORT,'consumption requires matching enqueue'); END;
CREATE TRIGGER queue_consumes_grant AFTER UPDATE OF stage ON request WHEN NEW.stage='queued'
BEGIN
  UPDATE grant_record SET consumed_at=NEW.enqueued_at WHERE id=NEW.enqueue_grant AND request_id=NEW.id
    AND generation=NEW.generation AND consumed_at IS NULL AND voided=0;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'enqueue requires matching fresh grant') END;
END;
`;

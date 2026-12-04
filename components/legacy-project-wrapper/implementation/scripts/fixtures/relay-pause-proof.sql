-- Disposable SQLite proof ONLY. Do not import in startup, a migration or a route.
CREATE TABLE workspace (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0),
  max_bytes INTEGER NOT NULL CHECK (max_bytes > 0), max_retention INTEGER NOT NULL CHECK (max_retention > 0)
) STRICT;
CREATE TABLE member (
  ws TEXT REFERENCES workspace(id), person TEXT, active INTEGER NOT NULL CHECK (active IN (0,1)),
  PRIMARY KEY (ws,person)
) STRICT, WITHOUT ROWID;
CREATE TABLE device (
  ws TEXT, person TEXT, id TEXT, active INTEGER NOT NULL CHECK (active IN (0,1)),
  PRIMARY KEY (ws,person,id), FOREIGN KEY (ws,person) REFERENCES member(ws,person)
) STRICT, WITHOUT ROWID;
CREATE TABLE target (
  ws TEXT, person TEXT, device TEXT, id TEXT, epoch INTEGER CHECK (epoch > 0),
  opted_in INTEGER NOT NULL CHECK (opted_in IN (0,1)),
  PRIMARY KEY (ws,person,device,id,epoch), FOREIGN KEY (ws,person,device) REFERENCES device(ws,person,id)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX one_opted_in_epoch ON target(ws,person,device,id) WHERE opted_in=1;
CREATE TABLE goal (
  ws TEXT REFERENCES workspace(id), id TEXT, bindable INTEGER NOT NULL CHECK (bindable IN (0,1)),
  PRIMARY KEY (ws,id)
) STRICT, WITHOUT ROWID;
CREATE TABLE goal_reader (
  ws TEXT, goal TEXT, person TEXT, visible INTEGER NOT NULL CHECK (visible IN (0,1)),
  PRIMARY KEY (ws,goal,person), FOREIGN KEY (ws,goal) REFERENCES goal(ws,id),
  FOREIGN KEY (ws,person) REFERENCES member(ws,person)
) STRICT, WITHOUT ROWID;
CREATE TABLE pause (
  revision INTEGER PRIMARY KEY AUTOINCREMENT, ws TEXT NOT NULL, person TEXT NOT NULL,
  paused INTEGER NOT NULL CHECK (paused IN (0,1)), at INTEGER NOT NULL, UNIQUE (ws,revision),
  FOREIGN KEY (ws,person) REFERENCES member(ws,person)
) STRICT;
CREATE TABLE request (
  id TEXT PRIMARY KEY, ws TEXT NOT NULL, sender TEXT NOT NULL, origin TEXT NOT NULL,
  recipient TEXT NOT NULL, receiver TEXT NOT NULL, session TEXT NOT NULL, epoch INTEGER NOT NULL,
  goal TEXT, task TEXT NOT NULL, round INTEGER NOT NULL CHECK (round > 0), parent TEXT,
  parent_round INTEGER GENERATED ALWAYS AS (round-1) STORED,
  kind TEXT NOT NULL CHECK (kind IN ('note','plan')), purpose TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  bytes INTEGER NOT NULL CHECK (bytes > 0), retention INTEGER NOT NULL CHECK (retention > 0),
  expiry INTEGER NOT NULL, stage TEXT NOT NULL CHECK (stage IN ('pending','accepted_awaiting_payload','queued','delivered','withdrawn','invalidated','expired')),
  hold INTEGER, payload BLOB,
  FOREIGN KEY (ws,sender,origin) REFERENCES device(ws,person,id),
  FOREIGN KEY (ws,recipient,receiver,session,epoch) REFERENCES target(ws,person,device,id,epoch),
  FOREIGN KEY (ws,goal,sender) REFERENCES goal_reader(ws,goal,person),
  FOREIGN KEY (ws,goal,recipient) REFERENCES goal_reader(ws,goal,person),
  FOREIGN KEY (ws,task,parent_round,parent) REFERENCES request(ws,task,round,id),
  FOREIGN KEY (ws,hold) REFERENCES pause(ws,revision),
  UNIQUE (ws,task,round), UNIQUE (ws,task,round,id),
  UNIQUE (ws,id,sender,recipient,receiver,session,epoch,kind,purpose),
  UNIQUE (ws,id), UNIQUE (ws,id,digest,bytes),
  CHECK ((round=1)=(parent IS NULL)),
  CHECK (hold IS NULL OR stage IN ('pending','accepted_awaiting_payload','queued')),
  CHECK ((stage='queued')=(payload IS NOT NULL)),
  CHECK (payload IS NULL OR (length(payload)=bytes AND fixture_sha256(payload)=digest))
) STRICT;
CREATE TRIGGER request_binding_fixed BEFORE UPDATE OF id,ws,sender,origin,recipient,receiver,session,epoch,goal,task,round,parent,kind,purpose,digest,bytes,retention,expiry ON request
BEGIN SELECT RAISE(ABORT,'request binding is immutable'); END;
CREATE TRIGGER request_legal_transition BEFORE UPDATE OF stage ON request
WHEN NEW.stage<>OLD.stage AND NOT (
  (OLD.stage='pending' AND NEW.stage='accepted_awaiting_payload') OR
  (OLD.stage='accepted_awaiting_payload' AND NEW.stage='queued') OR
  (OLD.stage='queued' AND NEW.stage='delivered' AND OLD.hold IS NULL) OR
  (OLD.stage IN ('accepted_awaiting_payload','queued') AND NEW.stage='pending' AND OLD.hold IS NOT NULL AND NEW.hold IS NULL) OR
  (OLD.stage IN ('pending','accepted_awaiting_payload','queued') AND NEW.stage IN ('withdrawn','invalidated','expired'))
)
BEGIN SELECT RAISE(ABORT,'illegal transition'); END;
CREATE TABLE receive_rule (
  id TEXT PRIMARY KEY, ws TEXT NOT NULL, goal TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  receiver TEXT NOT NULL, session TEXT NOT NULL, epoch INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind='note'), purpose TEXT NOT NULL CHECK (purpose='review'),
  max_bytes INTEGER NOT NULL CHECK (max_bytes>0), max_retention INTEGER NOT NULL CHECK (max_retention>0),
  expiry INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  FOREIGN KEY (ws,goal,sender) REFERENCES goal_reader(ws,goal,person),
  FOREIGN KEY (ws,goal,recipient) REFERENCES goal_reader(ws,goal,person),
  FOREIGN KEY (ws,recipient,receiver,session,epoch) REFERENCES target(ws,person,device,id,epoch),
  UNIQUE (ws,id,sender,recipient,receiver,session,epoch,kind,purpose)
) STRICT;
CREATE TABLE approval (
  ws TEXT NOT NULL, request TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence>0),
  revision INTEGER NOT NULL CHECK (revision>0), digest TEXT NOT NULL, bytes INTEGER NOT NULL,
  sender TEXT NOT NULL, recipient TEXT NOT NULL, receiver TEXT NOT NULL, session TEXT NOT NULL, epoch INTEGER NOT NULL,
  kind TEXT NOT NULL, purpose TEXT NOT NULL, author INTEGER NOT NULL CHECK (author IN (0,1)),
  receipt INTEGER NOT NULL CHECK (receipt IN (0,1)), rule TEXT,
  PRIMARY KEY (request,sequence), UNIQUE (request,sequence,revision,digest,bytes),
  FOREIGN KEY (ws,request,digest,bytes) REFERENCES request(ws,id,digest,bytes),
  FOREIGN KEY (ws,request,sender,recipient,receiver,session,epoch,kind,purpose) REFERENCES request(ws,id,sender,recipient,receiver,session,epoch,kind,purpose),
  FOREIGN KEY (ws,rule,sender,recipient,receiver,session,epoch,kind,purpose) REFERENCES receive_rule(ws,id,sender,recipient,receiver,session,epoch,kind,purpose),
  CHECK (rule IS NULL OR receipt=0)
) STRICT;
CREATE TABLE grant_record (
  id TEXT PRIMARY KEY, request TEXT NOT NULL, sequence INTEGER NOT NULL, revision INTEGER NOT NULL,
  digest TEXT NOT NULL, bytes INTEGER NOT NULL, issued INTEGER NOT NULL, expiry INTEGER NOT NULL,
  consumed INTEGER, voided INTEGER,
  FOREIGN KEY (request,sequence,revision,digest,bytes) REFERENCES approval(request,sequence,revision,digest,bytes),
  UNIQUE (request,sequence), CHECK (issued<expiry), CHECK (consumed IS NULL OR consumed>=issued AND consumed<expiry),
  CHECK (voided IS NULL OR voided>=coalesce(consumed,issued))
) STRICT;
CREATE UNIQUE INDEX one_live_grant ON grant_record(request) WHERE voided IS NULL;
CREATE TRIGGER grant_binding_fixed BEFORE UPDATE OF id,request,sequence,revision,digest,bytes,issued,expiry ON grant_record
BEGIN SELECT RAISE(ABORT,'grant binding is immutable'); END;
CREATE TRIGGER grant_monotonic BEFORE UPDATE OF consumed,voided ON grant_record WHEN
  (OLD.consumed IS NOT NULL AND NEW.consumed IS NOT OLD.consumed) OR
  (OLD.voided IS NOT NULL AND (NEW.voided IS NOT OLD.voided OR NEW.consumed IS NOT OLD.consumed))
BEGIN SELECT RAISE(ABORT,'grant lifecycle is monotonic'); END;
CREATE TRIGGER approval_binding_fixed BEFORE UPDATE ON approval
BEGIN SELECT RAISE(ABORT,'approval binding is immutable'); END;
CREATE TRIGGER grant_requires_dual_authority BEFORE INSERT ON grant_record
WHEN EXISTS (SELECT 1 FROM approval a WHERE (a.request,a.sequence)=(NEW.request,NEW.sequence)) AND NOT EXISTS (
  SELECT 1 FROM approval a JOIN request r ON r.id=a.request
  LEFT JOIN receive_rule s ON s.id=a.rule
  WHERE (a.request,a.sequence)=(NEW.request,NEW.sequence) AND a.author=1 AND (a.receipt=1 OR r.goal=s.goal)
    AND r.expiry>=NEW.expiry AND r.stage='pending' AND r.hold IS NULL
)
BEGIN SELECT RAISE(ABORT,'grant needs separate approval'); END;
CREATE TRIGGER queue_requires_consumed_grant BEFORE UPDATE OF stage ON request
WHEN NEW.stage='queued' AND OLD.stage<>'queued' AND NOT EXISTS (
  SELECT 1 FROM grant_record g WHERE g.request=NEW.id AND g.consumed IS NOT NULL AND g.voided IS NULL
)
BEGIN SELECT RAISE(ABORT,'queue needs consumed grant'); END;
CREATE TABLE reconfirmation (
  decision TEXT PRIMARY KEY, ws TEXT NOT NULL, request TEXT NOT NULL, hold INTEGER NOT NULL,
  FOREIGN KEY (ws,hold) REFERENCES pause(ws,revision), UNIQUE (request,hold),
  FOREIGN KEY (ws,request) REFERENCES request(ws,id)
) STRICT;

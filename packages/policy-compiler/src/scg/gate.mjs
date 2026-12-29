// The write gate. Every change to a store goes through one transaction that reads what the store already holds about the
// same subject and about linked subjects, asks the compiled policy, and only then writes.
//
// Invariant, at every commit: for every store and every compilation rule of the approved guides, if the facts in that
// store satisfy the rule (for one subject under every known alias, for one group of linked subjects, or for the whole
// store, as the rule says) then the store is approved for the marking the combination has.
//
// The gate's own file sees every store and holds the records that wait for a person. Treat it as the most sensitive part.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join as path } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { goodString } from "../model.mjs";
import { fold, handling } from "./guide.mjs";
import { NONE, isDate, join, readMarking } from "./marking.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join()}]` : isObj(v) ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join()}}` : (JSON.stringify(v) ?? "null"));
const digest = (v) => createHash("sha256").update(canon(v)).digest("base64url");
const uniq = (l) => [...new Set(l)];
const add = (map, k, n) => map.set(k, (map.get(k) ?? 0) + n);
// Only the gate says which fact a derived fact came from.
const plain = (facts) => (Array.isArray(facts) ? facts.map((f) => (isObj(f) && "origin" in f ? { ...f, origin: undefined } : f)) : facts);
const LINKS = ["alias", "related"];

export function readStores(stores) {
  const names = new Set();
  return stores.map((s) => {
    if (!isObj(s) || typeof s.name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(s.name) || names.has(s.name.toLowerCase())) throw new Error(`store "${s?.name}": the name is not valid or is used twice`);
    names.add(s.name.toLowerCase());
    if (!Number.isInteger(s.level) || s.level < 0 || s.level > 3) throw new Error(`store ${s.name}: level must be 0 to 3`);
    const out = { name: s.name, level: s.level, audience: s.audience ?? ["USA"], controls: s.controls ?? [], alternates: s.alternates ?? [] };
    if (!out.audience.length) throw new Error(`store ${s.name}: audience must name at least one country`);
    for (const a of out.alternates) if (!stores.some((x) => x.name === a)) throw new Error(`store ${s.name}: alternate "${a}" does not exist`);
    return out;
  });
}

export class Gate {
  #db;
  #q = new Map();
  #depth = 0;

  // dir: where the files go, one per store and one for the gate. Without it everything is in memory.
  // remember: facts that were deleted, replaced or moved away still count in the store they were in, because someone may
  // have read them there. sync "NORMAL" or "FULL": SQLite then commits all files together or not at all.
  constructor({ dir = null, guides, stores, remember = true, sync = "FULL", cacheMb = 64, timeout = 60_000 }) {
    this.guides = guides;
    this.stores = readStores(stores);
    this.byName = new Map(this.stores.map((s, i) => [s.name, { ...s, i }]));
    this.remember = remember;
    if (!["NORMAL", "FULL", "EXTRA"].includes(sync)) throw new Error("sync must be NORMAL, FULL or EXTRA: with less, a crash could commit one store without the other");
    if (this.stores.length > 10) throw new Error("at most 10 stores: SQLite attaches no more");
    if (dir) mkdirSync(dir, { recursive: true });
    const db = (this.#db = new DatabaseSync(dir ? path(dir, "gate.db") : ":memory:"));
    db.exec(`PRAGMA busy_timeout=${Math.trunc(timeout)}`);
    this.stores.forEach((s, i) => db.prepare(`ATTACH ? AS s${i}`).run(dir ? path(dir, `store-${s.name}.db`) : ":memory:"));
    // Not WAL: with WAL a crash could commit some of the attached files and not others.
    for (const n of ["main", ...this.stores.map((_, i) => `s${i}`)]) {
      if (dir) {
        const mode = db.prepare(`PRAGMA ${n}.journal_mode=TRUNCATE`).get().journal_mode;
        if (mode !== "truncate") throw new Error(`${n}: cannot set the journal mode`);
      }
      db.exec(`PRAGMA ${n}.synchronous=${sync}; PRAGMA ${n}.cache_size=-${Math.trunc((cacheMb * 1024) / (this.stores.length + 1))}`);
    }
    this.#tx(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS subj(name TEXT PRIMARY KEY, same INTEGER NOT NULL, linked INTEGER NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS subj_same ON subj(same);
        CREATE INDEX IF NOT EXISTS subj_linked ON subj(linked);
        CREATE TABLE IF NOT EXISTS link(kind TEXT, a TEXT, b TEXT, by_ TEXT, PRIMARY KEY(kind, a, b)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS link_b ON link(b);
        CREATE INDEX IF NOT EXISTS link_a ON link(a);
        CREATE TABLE IF NOT EXISTS rec(id TEXT PRIMARY KEY, first TEXT, last TEXT, version INTEGER, state TEXT, store INTEGER, outcome TEXT, reasons TEXT) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS past(store INTEGER, subject TEXT, row TEXT, rec TEXT, n INTEGER, PRIMARY KEY(store, subject, row, rec)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS queue(n INTEGER PRIMARY KEY, queue TEXT, kind TEXT, rec TEXT, reasons TEXT, body TEXT, held INTEGER, done TEXT, by_ TEXT);
        CREATE INDEX IF NOT EXISTS queue_rec ON queue(rec);`);
      const byRow = guides.reads.store.size > 0;
      this.stores.forEach((_, i) => db.exec(`CREATE TABLE IF NOT EXISTS s${i}.record(id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS s${i}.fact(subject TEXT, row TEXT, rec TEXT, n INTEGER NOT NULL, PRIMARY KEY(subject, row, rec)) WITHOUT ROWID;
        ${byRow ? `CREATE INDEX IF NOT EXISTS s${i}.fact_row ON fact(row, subject, rec, n);` : ""}`));
      if (byRow) db.exec("CREATE INDEX IF NOT EXISTS past_row ON past(store, row)");
      // The stores were filled under these rules. Other rules need a new gate, filled again from the records.
      const now = digest([guides.ruleSet, this.stores, remember]);
      const was = this.#get("SELECT v FROM meta WHERE k='rules'")?.v;
      if (was === undefined) {
        this.#run("INSERT INTO meta VALUES('rules',?)", now);
        for (const c of guides.concerns) this.#tell(c.queue, c.kind, null, [c.reason]);
      } else if (was !== now) throw new Error("these stores were filled under other guides or settings: fill a new gate from the records instead");
    });
  }
  close() {
    this.#db.close();
  }

  #st(sql) {
    let s = this.#q.get(sql);
    if (!s) this.#q.set(sql, (s = this.#db.prepare(sql)));
    return s;
  }
  #get = (sql, ...a) => this.#st(sql).get(...a);
  #all = (sql, ...a) => this.#st(sql).all(...a);
  #run = (sql, ...a) => this.#st(sql).run(...a);

  // The write lock is taken before the first read, so nothing can change between the check and the write.
  #tx(fn) {
    if (this.#depth) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#depth = 1;
    try {
      const out = fn();
      this.#db.exec("COMMIT");
      return out;
    } catch (e) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw e;
    } finally {
      this.#depth = 0;
    }
  }
  // Runs fn and undoes it unless it returns a truthy value.
  #attempt(fn) {
    this.#db.exec("SAVEPOINT attempt");
    const out = fn();
    this.#db.exec(out ? "RELEASE attempt" : "ROLLBACK TO attempt; RELEASE attempt");
    return out;
  }
  // Several operations in one transaction: all of them happen or none.
  batch(fn) {
    return this.#tx(() => fn(this));
  }

  #tell(queue, kind, rec, reasons, body = null) {
    return Number(this.#run("INSERT INTO queue(queue,kind,rec,reasons,body,held) VALUES(?,?,?,?,?,?)", queue, kind, rec, JSON.stringify(reasons), body && JSON.stringify(body), body ? 1 : 0).lastInsertRowid);
  }

  // ---- working memory ----
  // The names one subject is known by, and the names of everything linked to it.
  #group(subject) {
    const s = this.#get("SELECT same, linked FROM subj WHERE name=?", subject);
    if (!s) return { same: [subject], linked: [subject], sameKey: subject, linkedKey: subject };
    const same = this.#all("SELECT name FROM subj WHERE same=?", s.same).map((x) => x.name);
    const linked = this.guides.reads.linked.size ? this.#all("SELECT name FROM subj WHERE linked=?", s.linked).map((x) => x.name) : same;
    return { same, linked, sameKey: s.same, linkedKey: s.linked };
  }
  // What a store holds, or ever held, about these subjects: Map from row id or counter to a number. For the record being
  // written, its own earlier versions do not count again towards "two or more".
  #tally(store, subjects, reads, rec, past) {
    const out = new Map();
    if (!reads.size) return out;
    for (const s of subjects) {
      const now = this.#all(`SELECT row, rec, n FROM s${store.i}.fact WHERE subject=?`, s);
      for (const f of now) if (reads.has(f.row)) add(out, f.row, f.n);
      if (!past) continue;
      for (const f of this.#all("SELECT row, rec, n FROM past WHERE store=? AND subject=?", store.i, s)) {
        if (!reads.has(f.row) || (f.rec === rec && f.row[0] === "#")) continue;
        const have = now.find((x) => x.row === f.row && x.rec === f.rec)?.n ?? 0;
        if (f.n > have) add(out, f.row, f.n - have);
      }
    }
    return out;
  }
  #tallyStore(store, rec, past) {
    const out = new Map();
    for (const row of this.guides.reads.store) {
      const most = row[0] === "#" ? this.guides.byRule.get(row.slice(1)).atLeast : 1;
      const seen = new Map(); // by record and subject: one record can hold the same row about several subjects
      for (const f of this.#all(`SELECT subject, rec, n FROM s${store.i}.fact WHERE row=? LIMIT ?`, row, most)) seen.set(JSON.stringify([f.rec, f.subject]), f.n);
      if (past && seen.size < most) for (const f of this.#all("SELECT subject, rec, n FROM past WHERE store=? AND row=?", store.i, row)) {
        const key = JSON.stringify([f.rec, f.subject]);
        if (f.rec !== rec || most === 1) seen.set(key, Math.max(f.n, seen.get(key) ?? 0));
      }
      const n = [...seen.values()].reduce((a, b) => a + b, 0);
      if (n) out.set(row, n);
    }
    return out;
  }
  // One policy question per group the record touches, each about the store as it would be after the write.
  #questions(store, p, rec) {
    const groups = p.subjects.map((s) => ({ s, ...this.#group(s) }));
    const all = this.#tallyStore(store, rec, this.remember);
    for (const f of p.facts) for (const t of f.tokens) if (this.guides.reads.store.has(t)) add(all, t, 1);
    const linked = new Map();
    const done = new Set();
    const out = [];
    for (const g of groups) {
      if (done.has(g.sameKey)) continue;
      done.add(g.sameKey);
      if (!linked.has(g.linkedKey)) linked.set(g.linkedKey, this.#with(this.#tally(store, g.linked, this.guides.reads.linked, rec, this.remember), p, groups.filter((x) => x.linkedKey === g.linkedKey), this.guides.reads.linked));
      const subject = this.#with(this.#tally(store, g.same, this.guides.reads.subject, rec, this.remember), p, groups.filter((x) => x.sameKey === g.sameKey), this.guides.reads.subject);
      out.push(this.guides.write(store, p, { subject, linked: linked.get(g.linkedKey), store: all }));
    }
    return out;
  }
  #with(tally, p, groups, reads) {
    const names = new Set(groups.map((g) => g.s));
    for (const f of p.facts) if (names.has(f.subject)) for (const t of f.tokens) if (reads.has(t)) add(tally, t, 1);
    return tally;
  }
  // [] when the store may take the record, else the ids of the rules against it.
  #against(store, p, rec) {
    const why = new Set();
    for (const q of this.#questions(store, p, rec)) {
      this.onAsk?.(q);
      const r = this.guides.policy.evaluate(q);
      if (r.decision !== "permit") for (const x of r.reasons.length ? r.reasons : [r.status === "ok" ? "no rule permits it" : "the request is malformed"]) why.add(x);
    }
    return [...why];
  }

  // ---- records ----
  // Applies the guide to the facts and adds what the sources carry. `problems` is not empty when a person has to look.
  #prepare(input, { facts, sources, parents = [], carried = NONE, op }) {
    const problems = [];
    const say = (kind, reason) => problems.push({ kind, reason });
    if (!isDate(input.date)) say("unclear-record", "the record needs a creation date as YYYY-MM-DD");
    const date = isDate(input.date) ? input.date : "9999-01-01";
    if (!Array.isArray(facts) || !facts.length) say("unclear-record", "the record names no facts");
    if (!Array.isArray(sources) || !sources.length || !sources.every((s) => isObj(s) && goodString(s.ref) && s.ref)) say("no-provenance", "the record names no source, or a source has no reference");
    const read = [];
    let marking = carried;
    for (const [i, f] of (Array.isArray(facts) ? facts : []).entries()) {
      if (!isObj(f) || !goodString(f.subject) || !fold(f.subject) || !goodString(f.element) || (f.attrs !== undefined && !isObj(f.attrs))) {
        say("unclear-fact", `fact ${i + 1} needs a subject and an element`);
        continue;
      }
      const { rows, problems: found } = this.guides.mark(f);
      for (const x of found) say(x.kind, `fact ${i + 1}: ${x.reason}`);
      read.push({ subject: fold(f.subject), rows, tokens: this.guides.tokens(rows) });
      marking = join(marking, this.guides.sum(rows, date));
    }
    for (const s of Array.isArray(sources) ? sources : []) {
      if (!isObj(s) || s.marking === undefined) continue;
      const m = readMarking(s.marking);
      if (!m) say("unclear-marking", `the marking of source "${s.ref}" cannot be read`);
      else marking = join(marking, m);
    }
    const p = { facts: read, subjects: uniq(read.map((f) => f.subject)), rows: uniq(read.flatMap((f) => f.rows)), date, marking, problems };
    p.body = { id: input.id, op, date: input.date, facts, sources, parents, guides: this.guides.guides.map((g) => g.id) };
    this.#raise(p);
    if (p.marking.level > 0 && p.marking.release !== null && !p.marking.release.length) say("release-conflict", "the sources allow release to no country in common");
    return p;
  }
  // Raises the marking for combinations inside the record itself.
  #raise(p) {
    if (!this.guides.rules.length || p.facts.reduce((n, f) => n + f.tokens.length, 0) < 2) return;
    const groups = p.subjects.map((s) => ({ s, ...this.#group(s) }));
    const { subject, linked, store } = this.guides.reads;
    const all = this.#with(new Map(), p, groups, store);
    for (const g of groups)
      for (const id of this.guides.combine({ subject: this.#with(new Map(), p, groups.filter((x) => x.sameKey === g.sameKey), subject), linked: this.#with(new Map(), p, groups.filter((x) => x.linkedKey === g.linkedKey), linked), store: all }))
        p.marking = join(p.marking, this.guides.marking(this.guides.byRule.get(id).limits, p.date));
  }
  #insert(store, p, id) {
    this.#run(`INSERT INTO s${store.i}.record VALUES(?,?)`, id, JSON.stringify({ ...p.body, rows: p.facts.map((f) => f.rows), marking: p.marking }));
    for (const f of p.facts) for (const t of f.tokens) this.#run(`INSERT INTO s${store.i}.fact VALUES(?,?,?,1) ON CONFLICT DO UPDATE SET n=n+1`, f.subject, t, id);
  }
  // A record that already has its rows and marking, waiting for a person.
  #parked(p, store) {
    return { op: "parked", store, record: { ...p.body, rows: p.facts.map((f) => f.rows), marking: p.marking } };
  }
  #body(store, id) {
    return JSON.parse(this.#get(`SELECT body FROM s${store.i}.record WHERE id=?`, id).body);
  }
  // The working form of a stored record, from its own text.
  #reload(body) {
    const facts = body.facts.map((f, i) => ({ subject: fold(f.subject), rows: body.rows[i], tokens: this.guides.tokens(body.rows[i]) }));
    const { rows: _r, marking, ...rest } = body;
    return { facts, subjects: uniq(facts.map((f) => f.subject)), rows: uniq(body.rows.flat()), date: body.date, marking, problems: [], body: rest };
  }
  #take(store, id) {
    const body = this.#body(store, id);
    const p = this.#reload(body);
    const n = new Map();
    for (const f of p.facts) for (const t of f.tokens) add(n, JSON.stringify([f.subject, t]), 1);
    for (const [k, c] of n) {
      const [subject, row] = JSON.parse(k);
      this.#run(`DELETE FROM s${store.i}.fact WHERE subject=? AND row=? AND rec=?`, subject, row, id);
      if (this.remember) this.#run("INSERT INTO past VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET n=max(n,excluded.n)", store.i, subject, row, id, c);
    }
    this.#run(`DELETE FROM s${store.i}.record WHERE id=?`, id);
    return p;
  }
  // Tries the store that was asked for, then its alternates in order. Returns null when none may take the record.
  #place(p, id, wanted, not = []) {
    const names = uniq([wanted.name, ...wanted.alternates]).filter((n) => !not.includes(n));
    const against = {};
    for (const n of names) {
      const store = this.byName.get(n);
      const why = this.#against(store, p, id);
      if (!why.length) {
        this.#insert(store, p, id);
        return { store, against };
      }
      against[n] = why;
    }
    return { store: null, against };
  }
  #settle(id, input, p, placed, wanted, { first, version, last }) {
    const outcome = !placed.store ? "referred" : placed.store.name === wanted.name ? "stored" : "routed";
    const reasons = Object.entries(placed.against).flatMap(([n, why]) => why.map((w) => `${n}: ${w}`));
    this.#run("INSERT INTO rec VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET last=excluded.last, version=excluded.version, state=excluded.state, store=excluded.store, outcome=excluded.outcome, reasons=excluded.reasons",
      id, first, last, version, placed.store ? "stored" : "held", placed.store?.i ?? null, outcome, JSON.stringify(reasons));
    const ticket = placed.store ? undefined : this.#tell(this.guides.queue, "separation", id, reasons, input);
    return { id, outcome, store: placed.store?.name ?? null, reasons, ...(ticket ? { ticket } : {}) };
  }
  #hold(id, body, problems, version, state = true) {
    const reasons = problems.map((x) => `${x.kind}: ${x.reason}`);
    const ticket = this.#tell(this.guides.queue, problems[0].kind, id, reasons, body);
    if (state) this.#run("INSERT INTO rec VALUES(?,?,?,1,'held',NULL,'referred',?)", id, version.first, version.last, JSON.stringify(reasons));
    return { id, outcome: "referred", store: null, reasons, ticket };
  }
  #store(name) {
    const s = this.byName.get(name);
    if (!s) throw new Error(`there is no store "${name}"`);
    return s;
  }
  #id(id) {
    if (!goodString(id) || !id) throw new Error("a record needs an id");
    return id;
  }
  // Same id and same content: the answer that was given before. Same id and other content: a person looks.
  #again(id, d, body) {
    const r = this.#get("SELECT * FROM rec WHERE id=?", id);
    if (!r) return null;
    if (r.first === d) return { id, outcome: r.outcome, store: r.store === null ? null : this.stores[r.store].name, reasons: JSON.parse(r.reasons), retry: true };
    const open = this.#all("SELECT n, body FROM queue WHERE rec=? AND kind='id-reused' AND done IS NULL", id).find((x) => canon(JSON.parse(x.body)) === canon(JSON.parse(JSON.stringify(body))));
    if (open) return { id, outcome: "referred", store: null, reasons: ["id-reused"], ticket: open.n, retry: true };
    return this.#hold(id, body, [{ kind: "id-reused", reason: "another record with this id and other content came earlier" }], null, false);
  }

  // input: { id, store, date, facts: [{subject, element, attrs?, value?}], sources: [{ref, marking?}] }
  write(input) {
    return this.#tx(() => {
      const id = this.#id(input?.id);
      const wanted = this.#store(input.store);
      const d = digest(["write", input]);
      const body = { op: "write", input };
      const before = this.#again(id, d, body);
      if (before) return before;
      const p = this.#prepare(input, { facts: plain(input.facts), sources: input.sources, op: "write" });
      if (p.problems.length) return this.#hold(id, body, p.problems, { first: d, last: d });
      return this.#settle(id, body, p, this.#place(p, id, wanted), wanted, { first: d, last: d, version: 1 });
    });
  }

  // Replaces a stored record. The new version keeps every source and at least the marking of the old one. When the new
  // version cannot be stored, the old one stays and a person looks at the new one.
  update(input) {
    return this.#tx(() => {
      const id = this.#id(input?.id);
      const r = this.#get("SELECT * FROM rec WHERE id=?", id);
      if (!r || r.state !== "stored") throw new Error(`"${id}" is not a stored record`);
      const d = digest(["update", input]);
      const old = this.stores[r.store];
      if (r.last === d) return { id, outcome: r.outcome, store: old.name, reasons: JSON.parse(r.reasons), retry: true };
      const body = { op: "update", input };
      const open = this.#all("SELECT n, body FROM queue WHERE rec=? AND done IS NULL AND held=1", id).find((x) => canon(JSON.parse(x.body)) === canon(JSON.parse(JSON.stringify(body))));
      if (open) return { id, outcome: "referred", store: old.name, reasons: [], ticket: open.n, retry: true };
      if (input.expects !== undefined && input.expects !== r.version) throw new Error(`"${id}" is at version ${r.version}, not ${input.expects}`);
      const wanted = this.#store(input.store ?? old.name);
      const was = this.#body(this.byName.get(old.name), id);
      const sources = this.#sources([was], input.sources ?? []);
      const p = this.#prepare(input, { facts: plain(input.facts), sources, parents: was.parents, carried: was.marking, op: "update" });
      if (p.problems.length) return { ...this.#hold(id, body, p.problems, null, false), store: old.name };
      let placed;
      const ok = this.#attempt(() => {
        this.#take(this.byName.get(old.name), id);
        placed = this.#place(p, id, wanted);
        return placed.store;
      });
      if (ok) return this.#settle(id, body, p, placed, wanted, { first: r.first, last: d, version: r.version + 1 });
      const reasons = Object.entries(placed.against).flatMap(([n, why]) => why.map((w) => `${n}: ${w}`));
      return { id, outcome: "referred", store: old.name, reasons, ticket: this.#tell(this.guides.queue, "separation", id, reasons, body) };
    });
  }

  remove(id, { by } = {}) {
    return this.#tx(() => {
      const r = this.#get("SELECT * FROM rec WHERE id=?", this.#id(id));
      if (!r || r.state === "deleted") return { id, outcome: "absent" };
      if (r.state !== "stored") throw new Error(`"${id}" waits for a person: use reject`);
      this.#take(this.byName.get(this.stores[r.store].name), id);
      this.#run("UPDATE rec SET state='deleted', store=NULL, outcome='deleted', reasons=? WHERE id=?", JSON.stringify([`deleted by ${by ?? "unknown"}`]), id);
      return { id, outcome: "deleted" };
    });
  }

  // Sources of several records together, each kept once, in a stable order.
  #sources(bodies, more) {
    const out = new Map();
    for (const s of [...bodies.flatMap((b) => b.sources), ...more]) out.set(canon(s), s);
    return [...out.values()];
  }

  // op "merge" or "transform": one new record { id, store, date, facts?, sources? } from the records in `from`.
  // op "split": input.parts = [{ id, store, facts: [positions in the source record] }].
  // Every derived record keeps all sources and at least the highest marking of the records it came from. It also keeps
  // all their facts, because a rewording can still say them. A split must place every fact in some part.
  // retire: true removes the source records in the same transaction.
  derive(input) {
    return this.#tx(() => {
      const { op, from } = input ?? {};
      if (!["merge", "transform", "split"].includes(op) || !Array.isArray(from) || !from.length || (op !== "merge" && from.length !== 1)) throw new Error("derive needs op merge, transform or split, and the records it starts from");
      const parts = op === "split" ? input.parts : [input];
      if (!Array.isArray(parts) || !parts.length) throw new Error("split needs parts");
      const d = digest(["derive", input]);
      const key = (part) => digest([d, this.#id(part.id)]);
      const seen = parts.map((part) => this.#get("SELECT first FROM rec WHERE id=?", this.#id(part.id)));
      if (new Set(parts.map((x) => x.id)).size !== parts.length) throw new Error("each part needs its own id");
      if (seen.every((s, i) => s?.first === key(parts[i]))) return parts.map((part) => this.#again(part.id, key(part)));
      if (seen.some(Boolean)) throw new Error("the id of a derived record is already used");
      const bodies = uniq(from).map((id) => {
        const r = this.#get("SELECT * FROM rec WHERE id=?", this.#id(id));
        if (!r || r.state !== "stored") throw new Error(`"${id}" is not a stored record`);
        return { store: this.byName.get(this.stores[r.store].name), body: this.#body(this.byName.get(this.stores[r.store].name), id) };
      });
      const carried = bodies.map((b) => b.body.marking).reduce(join, NONE);
      const mine = (b) => b.facts.map((f, i) => ({ ...f, origin: f.origin ?? `${b.id}#${i + 1}` }));
      const facts = new Map(bodies.flatMap((b) => mine(b.body)).map((f) => [canon(f), f]));
      const base = { sources: this.#sources(bodies.map((b) => b.body), input.sources ?? []), parents: uniq([...bodies.flatMap((b) => [b.body.id, ...b.body.parents])]).sort(), carried, op };
      const held = (problem) => {
        const reasons = [`${problem.kind}: ${problem.reason}`];
        const ticket = this.#tell(this.guides.queue, problem.kind, parts[0].id, reasons, { op: "derive", input });
        for (const part of parts) this.#run("INSERT INTO rec VALUES(?,?,?,1,'held',NULL,'referred',?)", part.id, key(part), key(part), JSON.stringify(reasons));
        return parts.map((part) => ({ id: part.id, outcome: "referred", store: null, reasons, ticket }));
      };
      const chosen = new Map();
      if (op === "split") {
        const all = [...facts.values()];
        const used = new Set(parts.flatMap((x) => x.facts ?? []));
        if (![...used].every((i) => Number.isInteger(i) && i >= 0 && i < all.length) || used.size !== all.length) return held({ kind: "lost-fact", reason: "the parts do not hold every fact of the record that was split" });
        for (const part of parts) chosen.set(part, uniq(part.facts).map((i) => all[i]));
      }
      const made = parts.map((part) => {
        const wanted = this.#store(part.store);
        const list = op === "split" ? chosen.get(part) : [...facts.values(), ...plain(input.facts ?? [])];
        return { part, wanted, p: this.#prepare({ id: part.id, date: part.date ?? input.date }, { ...base, facts: list }) };
      });
      const problem = made.flatMap((m) => m.p.problems)[0];
      if (problem) return held(problem);
      const placed = [];
      const ok = this.#attempt(() => {
        if (input.retire) for (const b of bodies) this.#take(b.store, b.body.id);
        for (const m of made) placed.push(this.#place(m.p, m.part.id, m.wanted));
        // With retire the sources only go once every part has a place.
        return !input.retire || placed.every((x) => x.store);
      });
      if (!ok) return held({ kind: "separation", reason: placed.flatMap((x) => Object.entries(x.against).flatMap(([n, why]) => why.map((w) => `${n}: ${w}`))).join(", ") });
      if (input.retire) for (const b of bodies) this.#run("UPDATE rec SET state='deleted', store=NULL, outcome='retired', reasons='[]' WHERE id=?", b.body.id);
      return made.map((m, i) => this.#settle(m.part.id, this.#parked(m.p, m.wanted.name), m.p, placed[i], m.wanted, { first: key(m.part), last: key(m.part), version: 1 }));
    });
  }

  // ---- links between subjects ----
  // kind "alias": two names of one subject (also how two subjects are merged). kind "related": two subjects that belong
  // together. A link is always recorded, because it is true whether or not it suits the stores. Records it brings into a
  // forbidden combination move to an alternate store, or wait for a person, in the same transaction.
  link({ a, b, kind = "related", by }) {
    if (!LINKS.includes(kind) || !goodString(a) || !goodString(b) || !fold(a) || !fold(b)) throw new Error("a link needs two subjects and the kind alias or related");
    return this.#tx(() => {
      const [x, y] = [fold(a), fold(b)].sort();
      if (x === y || this.#get("SELECT 1 FROM link WHERE kind=? AND a=? AND b=?", kind, x, y)) return { outcome: "known", moved: [] };
      this.#run("INSERT INTO link VALUES(?,?,?,?)", kind, x, y, by ?? null);
      for (const n of [x, y]) if (!this.#get("SELECT 1 FROM subj WHERE name=?", n)) this.#number([n]);
      const before = [x, y].map((n) => this.#group(n));
      const known = new Set(this.stores.flatMap((s) => before.flatMap((g) => this.#broken(this.byName.get(s.name), g, this.remember).map((c) => `${s.name}: ${c}`))));
      const small = this.#union(x, y, "linked");
      const other = kind === "alias" ? this.#union(x, y, "same") : [];
      return { outcome: "linked", moved: this.#repair(x, uniq([...other, ...small]), known, `${kind} link between "${a}" and "${b}"`) };
    });
  }
  #number(names) {
    const n = (this.#get("SELECT v FROM meta WHERE k='group'")?.v ?? 0) * 1 + 1;
    this.#run("INSERT INTO meta VALUES('group',?) ON CONFLICT DO UPDATE SET v=excluded.v", String(n));
    for (const name of names) this.#run("INSERT INTO subj VALUES(?,?,?)", name, n, n);
  }
  // Gives the smaller group the number of the larger one, and returns the names that changed.
  #union(x, y, col) {
    const [p, q] = [x, y].map((n) => this.#get(`SELECT ${col} AS g FROM subj WHERE name=?`, n).g);
    if (p === q) return [];
    const [m, n] = [p, q].map((g) => this.#all(`SELECT name FROM subj WHERE ${col}=?`, g).map((r) => r.name));
    const [small, keep] = m.length < n.length ? [m, q] : [n, p];
    for (const name of small) this.#run(`UPDATE subj SET ${col}=? WHERE name=?`, keep, name);
    return small;
  }
  #repair(subject, small, known, why) {
    const g = this.#group(subject);
    const names = uniq([...g.same, ...g.linked]);
    const evicted = [];
    const exposed = [];
    for (const s of this.stores) {
      const store = this.byName.get(s.name);
      const members = (name) => this.#all(`SELECT DISTINCT rec FROM s${store.i}.fact WHERE subject=?`, name).map((r) => r.rec);
      this.#remark(store, names, members);
      // Also what is no longer there, when the gate remembers it: someone may have read both.
      exposed.push(...this.#broken(store, g, this.remember).map((c) => `${s.name}: ${c}`).filter((c) => !known.has(c)));
      for (;;) {
        const broken = this.#broken(store, g);
        if (!broken.length) break;
        exposed.push(...broken.map((c) => `${s.name}: ${c}`));
        const rule = this.guides.byRule.get(broken[0]);
        const wants = new Set(rule.all ?? [rule.token]);
        const pool = rule.scope === "subject" ? g.same : g.linked;
        const id = [...pool.filter((n) => small.includes(n)), ...pool.filter((n) => !small.includes(n))]
          .flatMap((n) => this.#all(`SELECT row, rec FROM s${store.i}.fact WHERE subject=?`, n)).find((f) => wants.has(f.row)).rec;
        evicted.push({ id, from: store, p: this.#take(store, id) });
      }
    }
    if (exposed.length) this.#tell(this.guides.queue, "late-link", null, [`${why}: facts were in one store before the link was known`, ...uniq(exposed)]);
    return evicted.map(({ id, from, p }) => {
      const placed = this.#place(p, id, from, [from.name]);
      const reasons = [`moved: ${why}`, ...Object.entries(placed.against).flatMap(([n, w]) => w.map((x) => `${n}: ${x}`))];
      this.#run("UPDATE rec SET state=?, store=?, outcome=?, reasons=? WHERE id=?", placed.store ? "stored" : "held", placed.store?.i ?? null, placed.store ? "routed" : "referred", JSON.stringify(reasons), id);
      if (!placed.store) this.#tell(this.guides.queue, "separation", id, reasons, this.#parked(p, from.name));
      return { id, from: from.name, to: placed.store?.name ?? null };
    });
  }
  // A new link can complete a combination inside one record, which raises that record's marking where it stands.
  #remark(store, names, members) {
    for (const id of uniq(names.flatMap(members))) {
      const body = this.#body(store, id);
      const p = this.#reload(body);
      if (p.subjects.length < 2) continue;
      this.#raise(p);
      const text = JSON.stringify({ ...body, marking: p.marking });
      if (text !== JSON.stringify(body)) this.#run(`UPDATE s${store.i}.record SET body=? WHERE id=?`, text, id);
    }
  }
  // Compilation rules that the contents of the store break for one group: the present ones, or also the past ones.
  #broken(store, g, past = false) {
    const none = { rows: [], marking: NONE };
    const tally = { subject: this.#tally(store, g.same, this.guides.reads.subject, null, past), linked: this.#tally(store, g.linked, this.guides.reads.linked, null, past), store: new Map() };
    const r = this.guides.policy.evaluate(this.guides.write(store, none, tally));
    return r.decision === "permit" ? [] : r.reasons.map((x) => x.slice(4));
  }
  // A person withdraws a link that was wrong. Groups only get smaller, so no combination can appear.
  unlink({ a, b, kind = "related", by }) {
    return this.#tx(() => {
      const [x, y] = [fold(a), fold(b)].sort();
      if (!this.#run("DELETE FROM link WHERE kind=? AND a=? AND b=?", kind, x, y).changes) return { outcome: "absent" };
      const names = this.#all("SELECT name FROM subj WHERE linked=(SELECT linked FROM subj WHERE name=?)", x).map((r) => r.name);
      const edges = names.flatMap((n) => this.#all("SELECT kind, a, b FROM link WHERE a=?", n));
      for (const n of names) this.#run("DELETE FROM subj WHERE name=?", n);
      for (const n of names) this.#number([n]);
      for (const e of edges) {
        this.#union(e.a, e.b, "linked");
        if (e.kind === "alias") this.#union(e.a, e.b, "same");
      }
      this.#tell(this.guides.queue, "link-withdrawn", null, [`${kind} link between "${x}" and "${y}" withdrawn by ${by ?? "unknown"}`]);
      return { outcome: "unlinked" };
    });
  }

  // ---- the queue ----
  queue({ open = true, limit = 100 } = {}) {
    return this.#db.prepare(`SELECT n AS ticket, queue, kind, rec AS record, reasons, held, done, by_ AS by FROM queue ${open ? "WHERE done IS NULL" : ""} ORDER BY n LIMIT ?`).all(limit).map((r) => ({ ...r, reasons: JSON.parse(r.reasons) }));
  }
  item(ticket) {
    const r = this.#get("SELECT * FROM queue WHERE n=?", ticket);
    return r && { ticket: r.n, kind: r.kind, record: r.rec, reasons: JSON.parse(r.reasons), body: JSON.parse(r.body), done: r.done, by: r.by_ };
  }
  // A person's answer to a held item. "reject" closes it. "release" writes it again, with the corrections the person
  // made. It passes the same gate: no person can store a forbidden combination this way.
  resolve(ticket, { by, action, correct = {} }) {
    if (!goodString(by) || !by) throw new Error("a person's name is needed");
    return this.#tx(() => {
      const t = this.item(ticket);
      if (!t || t.done) throw new Error(`ticket ${ticket} is not open`);
      const close = (done) => this.#run("UPDATE queue SET done=?, by_=? WHERE n=?", done, by, ticket);
      const rec = t.record === null ? null : this.#get("SELECT * FROM rec WHERE id=?", t.record);
      const waits = t.body && rec?.state === "held" && t.kind !== "id-reused" && t.body.op !== "update";
      const ids = t.body?.op === "derive" && t.body.input.parts ? t.body.input.parts.map((x) => x.id) : [t.record];
      if (action === "note" && !t.body) return close("noted"), { ticket, outcome: "noted" };
      if (action === "reject" && t.body) {
        close("rejected");
        if (waits) for (const id of ids) this.#run("UPDATE rec SET state='rejected', outcome='rejected' WHERE id=?", id);
        return { ticket, outcome: "rejected" };
      }
      if (action !== "release" || !t.body) throw new Error('action must be "release" or "reject", or "note" for an item without a record');
      let out;
      if (t.body.op === "parked") {
        const wanted = this.#store(correct.store ?? t.body.store);
        const p = this.#reload(t.body.record);
        // Links found since then can have raised it.
        this.#raise(p);
        const placed = this.#place(p, t.record, wanted);
        if (placed.store) this.#run("UPDATE rec SET state='stored', store=?, outcome='stored', reasons='[]' WHERE id=?", placed.store.i, t.record);
        out = { id: t.record, outcome: placed.store ? "stored" : "referred", store: placed.store?.name ?? null, reasons: Object.entries(placed.against).flatMap(([n, w]) => w.map((x) => `${n}: ${x}`)) };
        if (!placed.store) return { ticket, ...out };
      } else {
        const input = { ...t.body.input, ...correct };
        if (t.kind === "id-reused" && (input.id === t.record || !correct.id)) throw new Error("give the record an id of its own");
        if (waits) for (const id of ids) this.#run("DELETE FROM rec WHERE id=?", id);
        // Closed first: an update sent again without changes would otherwise find this ticket and stop there.
        close("released");
        out = this[t.body.op](input);
      }
      if (t.body.op === "parked") close("released");
      return { ticket, result: out, outcome: "released" };
    });
  }

  // ---- reading ----
  // Raw rows for the auditor, which works them out again on its own. Read only.
  rows(sql) {
    if (!/^SELECT /.test(sql)) throw new Error("read only");
    return this.#db.prepare(sql).iterate();
  }
  find(id) {
    const r = this.#get("SELECT * FROM rec WHERE id=?", id);
    if (!r) return null;
    const store = r.store === null ? null : this.stores[r.store].name;
    return { id, state: r.state, store, version: r.version, outcome: r.outcome, reasons: JSON.parse(r.reasons), ...(store ? { record: this.#body(this.byName.get(store), id) } : {}) };
  }
  counts() {
    const n = (sql) => this.#db.prepare(sql).get().n;
    return {
      records: Object.fromEntries(this.stores.map((s, i) => [s.name, n(`SELECT count(*) n FROM s${i}.record`)])),
      facts: Object.fromEntries(this.stores.map((s, i) => [s.name, n(`SELECT count(*) n FROM s${i}.fact`)])),
      links: n("SELECT count(*) n FROM link"), open: n("SELECT count(*) n FROM queue WHERE done IS NULL"),
    };
  }
}
// What a writer may be told. "Refused because of X" would itself tell the writer that X is there.
export const receipt = (r) => ({ id: r.id, received: true });

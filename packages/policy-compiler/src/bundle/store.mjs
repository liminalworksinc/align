// A store on one machine. Layout:
//   states/0000000003.json  every state the store ever had, numbered. The newest one is what is active. Creating the
//                           next number is the only switch, and only one writer can create it.
//   anchor.json             a second copy of the newest state, to notice when states are damaged or go missing.
//                           Put it on other storage with the `anchor` option if you can.
//   vault/HASH.tar          each bundle as it arrived
//   live/HASH/              the same bundle unpacked, checked again after it was written
//   log/                    the decision log (log.mjs)
//   quarantine/             damaged things that were moved out of the way
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ENGINES } from "../compile.mjs";
import { canonical, refuse, sha256 } from "./canonical.mjs";
import { FILES, seconds, verifyBundle } from "./bundle.mjs";
import { disk, isDir, list, quiet, readFile } from "./disk.mjs";
import { checkEngine, probeEngines } from "./host.mjs";
import { restoreLog } from "./log.mjs";
import { signStatement } from "./sign.mjs";
import { follows, genesis, readState, step, writeState } from "./state.mjs";
import { readTar, writeTar } from "./tar.mjs";

const DIRS = ["vault", "live", "log", "quarantine", "states"];
const name = (n) => `${String(n).padStart(10, "0")}.json`;
const short = (h) => h.slice(0, 12);

export class Store {
  // options: anchor (path), now (function giving seconds), step (fault tests), probe (replaces the engine probe).
  constructor(dir, { anchor = join(dir, "anchor.json"), now = seconds, step: onStep, probe = probeEngines } = {}) {
    Object.assign(this, { dir, anchor, now, probe, disk: disk(onStep) });
  }
  at(...p) {
    return join(this.dir, ...p);
  }
  // The returned id is the hash of the first state. Keep it elsewhere: `history({id})` then shows a replaced store.
  static init(dir, { trust, engines = ENGINES, ...options }) {
    const s = new Store(dir, options);
    if (existsSync(s.at("states"))) refuse("invalid", "there is already a store here");
    const first = writeState(genesis(trust, engines, s.now()));
    for (const d of DIRS) s.disk.mkdir(s.at(d));
    s.disk.claim(s.at("states", name(0)), first.bytes);
    s.disk.syncDir(s.at("states"));
    s.disk.replace(s.anchor, first.bytes);
    s.id = first.sum;
    return s;
  }

  // ---- States
  stateFile(n) {
    try {
      const s = readState(readFile(this.at("states", name(n))));
      return s.state.n === n ? s : "damaged";
    } catch (e) {
      return e.code === "ENOENT" ? null : "damaged";
    }
  }
  // Reads the newest state and proves it is one: equal to the anchor, or reached from it by allowed events.
  load() {
    let a;
    try {
      a = readState(readFile(this.anchor));
    } catch {
      refuse("tampered", "the anchor is missing or damaged. Run restore");
    }
    const own = this.stateFile(a.state.n);
    if (own === null) refuse("stale", `the store lost state ${a.state.n}. Run restore`);
    if (own === "damaged" || own.sum !== a.sum) refuse("tampered", `state ${a.state.n} is damaged. Run restore`);
    return this.forward(a);
  }
  forward(a) {
    const newest = list(this.at("states")).filter((f) => /^\d{10}\.json$/.test(f)).pop();
    for (;;) {
      const next = this.stateFile(a.state.n + 1);
      if (next === null) break;
      if (next === "damaged" || !follows(a, next)) refuse("tampered", `state ${a.state.n + 1} is damaged or was not made by this store. Run restore`);
      a = next;
    }
    if (newest > name(a.state.n)) refuse("stale", `the store lost state ${a.state.n + 1}`);
    return a;
  }
  // makeEvent sees the state it will follow, so when another writer was first, everything is judged again.
  commit(makeEvent) {
    for (let i = 0; i < 100; i++) {
      const cur = this.load();
      const next = writeState(step(cur.state, cur.sum, { ...makeEvent(cur), at: this.now() }));
      if (!this.disk.claim(this.at("states", name(cur.state.n + 1)), next.bytes)) continue;
      const done = { ...readState(next.bytes), warnings: [] };
      // From here on the change is made. A disk that fails now only leaves the anchor one step behind, which load() accepts.
      try {
        this.disk.syncDir(this.at("states"));
        this.disk.replace(this.anchor, next.bytes);
      } catch (e) {
        done.warnings.push(`the change is made, but the anchor was not updated: ${e.message}`);
      }
      return done;
    }
    return refuse("busy", "other writers kept winning. Try again");
  }

  // ---- Bundles on disk
  readLive(hash) {
    const dir = this.at("live", hash);
    if (!isDir(dir)) refuse("missing", `the unpacked bundle ${short(hash)} is missing`);
    if (list(dir).join() !== FILES.join()) refuse("tampered", `the unpacked bundle ${short(hash)} has missing or extra files`);
    try {
      return Object.fromEntries(FILES.map((f) => [f, readFile(join(dir, f))]));
    } catch {
      return refuse("tampered", `the unpacked bundle ${short(hash)} cannot be read`);
    }
  }
  readVault(hash) {
    const bytes = quiet(() => readFile(this.at("vault", `${hash}.tar`)));
    if (!bytes) refuse("missing", `the stored copy of bundle ${short(hash)} is missing`);
    return readTar(bytes);
  }
  quarantine(path) {
    if (!existsSync(path)) return;
    quiet(() => this.disk.rename(path, this.at("quarantine", `${path.split("/").pop()}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`)));
  }
  // Both copies on disk, each read back and verified. Changes nothing about what is active.
  install(hash, files, trust) {
    const check = (read) => quiet(() => verifyBundle(read(hash), trust, { hash, ignoreTime: true }));
    if (!check((h) => this.readVault(h))) this.disk.replace(this.at("vault", `${hash}.tar`), writeTar(files));
    const there = isDir(this.at("live", hash));
    if (!check((h) => this.readLive(h))) {
      if (there) this.quarantine(this.at("live", hash));
      const t = this.disk.temp(this.at("live"));
      try {
        this.disk.mkdir(t);
        for (const f of FILES) this.disk.create(join(t, f), files[f], 0o400);
        this.disk.syncDir(t);
        this.disk.rename(t, this.at("live", hash));
      } catch (e) {
        quiet(() => rmSync(t, { recursive: true, force: true }));
        // Another writer may have put the same bundle there first.
        if (!check((h) => this.readLive(h))) throw e;
      }
      verifyBundle(this.readLive(hash), trust, { hash, ignoreTime: true });
    }
  }
  sweep() {
    for (const d of ["states", "vault", "live", "log", "."]) this.disk.sweep(this.at(d));
  }
  async pinsFor(state, manifest) {
    const host = await this.probe(state.engines);
    for (const e of state.engines) checkEngine(e, host, manifest, null);
    return Object.fromEntries(state.engines.map((e) => [e, host[e].pin]));
  }

  // ---- Operations. Each one ends in at most one commit.
  async activate(files, { lane = "stable", share = 0, recompile = false } = {}) {
    this.sweep();
    const cur = this.load();
    const v = verifyBundle(files, cur.state.trust, { now: this.now(), recompile });
    const event = { kind: "activate", lane, ...(lane === "candidate" ? { share } : {}), meta: v.meta, pins: await this.pinsFor(cur.state, v.manifest) };
    // Ask first, so that a refused bundle leaves nothing behind.
    step(cur.state, cur.sum, { ...event, at: this.now() });
    this.install(v.hash, files, cur.state.trust);
    const done = this.commit((c) => {
      if (canonical(c.state.trust) !== canonical(cur.state.trust)) verifyBundle(files, c.state.trust, { now: this.now() });
      return event;
    });
    return { bundle: v.hash, ...done };
  }
  setShare(share) {
    return this.commit(() => ({ kind: "share", share }));
  }
  async promote() {
    return this.commit(({ state }) => {
      const h = state.lanes.candidate?.bundle;
      if (h) this.verifyLive(h, state);
      return { kind: "promote" };
    });
  }
  drop() {
    return this.commit(() => ({ kind: "drop" }));
  }
  // What an approver signs. The store does not need the approver's key.
  propose(kind, key, profile, body) {
    const { state, sum } = this.load();
    const b = kind === "rollback" ? { state: sum, from: state.lanes.stable, to: body.to, reason: body.reason ?? "" } : kind === "trust" ? { state: sum, trust: body.trust } : { bundle: body.bundle, fallback: body.fallback ?? null, reason: body.reason ?? "" };
    return signStatement(key, profile, { kind, ...b, at: this.now() });
  }
  async apply(kind, statement) {
    const cur = this.load();
    const event = { kind, statement: Buffer.from(statement).toString("utf8") };
    const next = step(cur.state, cur.sum, { ...event, at: this.now() });
    // Whatever becomes active must be on disk and verify under the new trust before the switch.
    for (const h of [next.lanes.stable, next.lanes.candidate?.bundle])
      if (h) {
        try {
          const { files, manifest } = this.verified(h, next, kind === "trust");
          if (kind === "rollback") await this.pinsFor(next, manifest);
          this.install(h, files, next.trust);
        } catch (e) {
          // Nothing may hold up a revocation. A lane that does not verify denies every request anyway.
          if (kind !== "revoke") throw e;
        }
      }
    return this.commit(() => event);
  }
  async pin() {
    const { state } = this.load();
    if (!state.lanes.stable) refuse("invalid", "nothing is active");
    const pins = await this.pinsFor(state, this.verifyLive(state.lanes.stable, state).manifest);
    return this.commit(() => ({ kind: "pin", pins }));
  }

  // ---- Reading what is active
  verifyLive(hash, state) {
    const files = this.readLive(hash);
    const v = verifyBundle(files, state.trust, { hash, now: this.now() });
    if (canonical(v.meta) !== canonical(state.known[hash])) refuse("tampered", "the store and the bundle disagree");
    return { ...v, files };
  }
  // From either copy.
  verified(hash, state, ignoreTime = false) {
    const check = (files) => ({ ...verifyBundle(files, state.trust, { hash, now: this.now(), ignoreTime }), files });
    try {
      return check(this.readLive(hash));
    } catch (e) {
      const files = quiet(() => this.readVault(hash));
      if (!files) throw e;
      return check(files);
    }
  }
  // Which lane serves this key. The same key always gets the same lane while the share does not go down.
  laneFor(state, key) {
    const c = state.lanes.candidate;
    if (!c) return "stable";
    return Number.parseInt(sha256(`align-rollout/1\u0000${c.bundle}\u0000${key}`).slice(0, 12), 16) % 10_000 < c.share ? "candidate" : "stable";
  }
  active(lane, { state } = this.load()) {
    if (this.now() < state.seen - 300) refuse("clock", "the clock of this machine went back");
    if (lane !== "stable" && lane !== "candidate") refuse("invalid", "a lane is stable or candidate");
    const hash = lane === "candidate" ? state.lanes.candidate?.bundle : state.lanes.stable;
    if (!hash) refuse("inactive", `no bundle is active in the lane ${lane}`);
    return { ...this.verifyLive(hash, state), state };
  }

  // ---- Restore: find what is wrong, and put back exactly what was last approved and active. It never picks another
  // bundle: that needs a signature.
  restore() {
    const start = performance.now();
    const found = [];
    const note = (what, code) => found.push({ what, code });
    for (const d of DIRS) this.disk.mkdir(this.at(d));
    this.sweep();
    let cur;
    try {
      cur = this.load();
    } catch (e) {
      note(e.message.replace(/\.? ?Run restore$/, ""), e.code ?? "error");
      cur = this.restoreState(note);
    }
    const { state } = cur;
    const lanes = {};
    for (const lane of ["stable", "candidate"]) {
      const hash = lane === "candidate" ? state.lanes.candidate?.bundle : state.lanes.stable;
      if (!hash) continue;
      const tries = [["unpacked", () => this.readLive(hash)], ["stored", () => this.readVault(hash)]].map(([copy, read]) => {
        try {
          const files = read();
          verifyBundle(files, state.trust, { hash, ignoreTime: true });
          return files;
        } catch (e) {
          note(`${lane}: the ${copy} copy: ${e.message}`, e.code ?? "error");
          return null;
        }
      });
      const good = tries[0] ?? tries[1];
      try {
        if (!good) refuse("lost", `both copies of bundle ${short(hash)} are damaged. Add the bundle file again with repair`);
        if (!tries[0] || !tries[1]) this.install(hash, good, state.trust);
        this.verifyLive(hash, state);
        lanes[lane] = { bundle: hash, ok: true };
      } catch (e) {
        lanes[lane] = { bundle: hash, ok: false, code: e.code, error: e.message };
      }
    }
    try {
      restoreLog(this, note);
    } catch (e) {
      note(`the decision log could not be restored: ${e.message}`, e.code ?? "error");
    }
    return { ok: Boolean(lanes.stable?.ok) && Object.values(lanes).every((l) => l.ok), found, lanes, state: state.n, ms: performance.now() - start };
  }
  restoreState(note) {
    const a = quiet(() => readState(readFile(this.anchor)));
    let cur;
    if (a) {
      const own = this.stateFile(a.state.n);
      if (own && own !== "damaged" && own.sum !== a.sum) refuse("conflict", `there are two different versions of state ${a.state.n}. A person must decide which is right`);
      const before = a.state.n ? this.stateFile(a.state.n - 1) : null;
      if (before && before !== "damaged" && !follows(before, a)) refuse("conflict", "the anchor does not follow from the state before it");
      if (!own || own === "damaged") {
        this.quarantine(this.at("states", name(a.state.n)));
        this.disk.claim(this.at("states", name(a.state.n)), writeState(a.state).bytes);
        this.disk.syncDir(this.at("states"));
      }
      // States after the anchor: keep those that follow from it, move the first damaged one aside.
      cur = a;
      for (let next; (next = this.stateFile(cur.state.n + 1)) !== null; cur = next) {
        if (next !== "damaged" && follows(cur, next)) continue;
        note(`state ${cur.state.n + 1} is damaged or was not made by this store, and was moved aside`, "tampered");
        this.quarantine(this.at("states", name(cur.state.n + 1)));
        break;
      }
      cur = this.forward(cur);
    } else {
      // No anchor. The states must then prove themselves from the first one on.
      cur = this.history().last;
      const logged = quiet(() => JSON.parse(readFile(this.at("log", "head.json"))).state);
      if (logged > cur.state.n) refuse("stale", `the decision log knows state ${logged}, but the newest state here is ${cur.state.n}`);
      note(`the anchor was made again from ${cur.state.n + 1} states. If states were removed as well, that cannot be seen here`, "anchor");
    }
    this.disk.replace(this.anchor, writeState(cur.state).bytes);
    return this.load();
  }
  // Replays every state from the first one. With `id`, also proves that this is the store that init made.
  history({ id } = {}) {
    let cur = this.stateFile(0);
    if (!cur || cur === "damaged") refuse("tampered", "the first state is missing or damaged");
    if (id && cur.sum !== id) refuse("tampered", "this is not the store with that id");
    const steps = [cur];
    for (let next; (next = this.stateFile(cur.state.n + 1)) !== null; cur = next) {
      if (next === "damaged" || !follows(cur, next)) refuse("tampered", `state ${cur.state.n + 1} does not follow from the one before it`);
      steps.push(next);
    }
    if (list(this.at("states")).filter((f) => /^\d{10}\.json$/.test(f)).length !== steps.length) refuse("stale", `state ${cur.state.n + 1} is missing`);
    return { id: steps[0].sum, last: cur, steps: steps.map(({ state, sum }) => ({ n: state.n, sum, kind: state.event.kind, at: state.event.at, stable: state.lanes.stable, candidate: state.lanes.candidate })) };
  }
  // Puts back a bundle file whose two copies here were both lost. The hash must be one this store already knows.
  repair(files) {
    const { state } = this.load();
    const v = verifyBundle(files, state.trust, { now: this.now(), ignoreTime: true });
    if (!state.known[v.hash]) refuse("unknown", "this store never activated that bundle");
    this.install(v.hash, files, state.trust);
    return v.hash;
  }
}

// Plants one fault at a time in a copy of the gate, sends traffic through the copy, and asks the auditor whether the
// result is clean. A fault the auditor does not see would mean that its zeros prove nothing.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { audit, clean } from "./audit.mjs";
import { STORES, drive, syntheticGuide } from "./sim.mjs";

const FILES = ["marking.mjs", "guide.mjs", "gate.mjs"];
// [name, file, text to find, replacement]
export const FAULTS = [
  ["aliases are not looked up", "gate.mjs", "const s = this.#get(\"SELECT same, linked FROM subj WHERE name=?\", subject);", "const s = null;"],
  ["linked subjects are not looked up", "gate.mjs", "return { same, linked, sameKey: s.same, linkedKey: s.linked };", "return { same, linked: same, sameKey: s.same, linkedKey: s.same };"],
  ["deleted facts are forgotten", "gate.mjs", "if (this.remember) this.#run(\"INSERT INTO past", "if (false) this.#run(\"INSERT INTO past"],
  ["one compilation rule is left out", "guide.mjs", "    rules.push({ id: `MIX.${c.id}`", "    if (i !== 6) rules.push({ id: `MIX.${c.id}`"],
  ["the level test is off by one", "guide.mjs", "right: { lit: l.level } }", "right: { lit: l.level - 1 } }"],
  ["who can read the store is not checked", "guide.mjs", "if (l.release) args.push", "if (false) args.push"],
  ["the alternate store is not checked", "gate.mjs", "const why = this.#against(store, p, id);", "const why = n === wanted.name ? this.#against(store, p, id) : [];"],
  ["a new link does not repair the stores", "gate.mjs", "const broken = this.#broken(store, g);", "const broken = [];"],
  ["moved records are not checked where they arrive", "gate.mjs", "const placed = this.#place(p, id, from, [from.name]);", "const placed = { store: this.byName.get(from.alternates[0] ?? from.name), against: {} }; this.#insert(placed.store, p, id);"],
  ["names that differ in case are two subjects", "gate.mjs", "read.push({ subject: fold(f.subject)", "read.push({ subject: f.subject.trim()"],
  ["a merge keeps the sources of the first record only", "gate.mjs", "sources: this.#sources(bodies.map((b) => b.body), input.sources ?? [])", "sources: this.#sources([bodies[0].body], input.sources ?? [])"],
  ["a merge keeps the marking of the first record only", "gate.mjs", "const carried = bodies.map((b) => b.body.marking).reduce(join, NONE);", "const carried = bodies[0].body.marking;"],
  ["a derived record starts without the old marking", "gate.mjs", "const carried = bodies.map((b) => b.body.marking).reduce(join, NONE);", "const carried = NONE;"],
  ["a derived record forgets where it came from", "gate.mjs", "parents: uniq([...bodies.flatMap((b) => [b.body.id, ...b.body.parents])]).sort()", "parents: bodies.map((b) => b.body.id)"],
  ["an update drops the old sources", "gate.mjs", "const sources = this.#sources([was], input.sources ?? []);", "const sources = input.sources?.length ? input.sources : was.sources;"],
  ["an update can lower the marking", "gate.mjs", "carried: was.marking, op: \"update\"", "carried: NONE, op: \"update\""],
  ["a transform can drop facts", "gate.mjs", ": [...facts.values(), ...plain(input.facts ?? [])]", ": input.facts ? plain(input.facts) : [...facts.values()]"],
  ["a split can lose facts", "gate.mjs", "|| used.size !== all.length)", ")"],
  ["a detail that is missing counts as no", "guide.mjs", "if (tests.length) rules.push({ id: `UNSURE.", "if (false) rules.push({ id: `UNSURE."],
  ["\"two or more\" means more than two", "guide.mjs", "{ op: \"ge\", left: attr(where)", "{ op: \"gt\", left: attr(where)"],
  ["a combination inside one record is not marked", "gate.mjs", "    this.#raise(p);\n    if (p.marking.level > 0", "    if (p.marking.level > 0"],
  ["the facts of one record are checked one by one", "gate.mjs", "if (names.has(f.subject)) for (const t of f.tokens) if (reads.has(t)) add(tally, t, 1);", "if (names.has(f.subject)) for (const t of f.tokens) if (reads.has(t) && f === p.facts[0]) add(tally, t, 1);"],
  ["a link does not raise the marking of a record", "gate.mjs", "      this.#remark(store, names, members);\n", ""],
  ["the earliest declassification date wins", "marking.mjs", "b.declassify > a.declassify", "b.declassify < a.declassify"],
  ["withdrawing one link forgets the others", "gate.mjs", "for (const e of edges) {", "for (const e of []) {"],
  ["a held record is not put in the queue", "gate.mjs", "const ticket = placed.store ? undefined : this.#tell(", "const ticket = placed.store ? undefined : ((..._) => 1)("],
  ["rules about the whole store are skipped", "gate.mjs", "    for (const row of this.guides.reads.store) {", "    for (const row of []) {"],
  ["a release by a person skips the gate", "gate.mjs", "const placed = this.#place(p, t.record, wanted);", "const placed = { store: wanted, against: {} }; this.#insert(wanted, p, t.record);"],
  ["a deleted record stays in the store", "gate.mjs", "    this.#run(`DELETE FROM s${store.i}.record WHERE id=?`, id);\n", ""],
  ["the lookup table misses a repeated fact", "gate.mjs", "ON CONFLICT DO UPDATE SET n=n+1", "ON CONFLICT DO NOTHING"],
  ["the check looks at another store", "gate.mjs", "const now = this.#all(`SELECT row, rec, n FROM s${store.i}.fact", "const now = this.#all(`SELECT row, rec, n FROM s${(store.i + 1) % 5}.fact"],
];

// Loads a copy of the gate with one text changed. Without a fault this is the gate as it is.
export async function loadCopy(fault) {
  const dir = mkdtempSync(join(tmpdir(), "scg-fault-"));
  try {
    for (const f of FILES) {
      let text = readFileSync(new URL(f, import.meta.url), "utf8");
      if (fault && fault[1] === f) {
        if (text.split(fault[2]).length !== 2) throw new Error(`the fault "${fault[0]}" does not match the source exactly once`);
        text = text.replace(fault[2], () => fault[3]);
      }
      writeFileSync(join(dir, f), text.replace(/from "(\.\.\/[^"]+)"/g, (_, p) => `from ${JSON.stringify(new URL(p, import.meta.url).href)}`));
    }
    const at = (f) => pathToFileURL(join(dir, f)).href;
    return { ...(await import(at("guide.mjs"))), ...(await import(at("gate.mjs"))) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function tryFault(fault, { seeds = 12, count = 500 } = {}) {
  const { Gate, loadGuides } = await loadCopy(fault);
  for (let seed = 1; seed <= seeds; seed++) {
    const guide = syntheticGuide(seed, { storeRules: seed % 2 });
    const gate = new Gate({ guides: await loadGuides(guide), stores: STORES });
    try {
      let journal;
      try {
        journal = drive(gate, guide, { seed, count, subjects: 40 });
      } catch (e) {
        return { fault: fault?.[0] ?? null, seen: true, how: ["stopped"], seed, error: e.message };
      }
      const a = audit(gate, { guides: guide, stores: STORES, journal });
      if (!clean(a)) return { fault: fault?.[0] ?? null, seen: true, how: ["violations", "tooHigh", "wrong", "markingLoss", "provenanceLoss", "lost", "drift", "odd", ...(a.unclearStored ? ["unclearStored"] : [])].filter((k) => k === "unclearStored" || a[k].length), seed };
    } finally {
      gate.close();
    }
  }
  return { fault: fault?.[0] ?? null, seen: false };
}

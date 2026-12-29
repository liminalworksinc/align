// polc scg: classification guides and the write gate.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { audit, clean, openStores } from "./audit.mjs";
import { bench } from "./bench.mjs";
import { checkModules } from "./check.mjs";
import { exercise } from "./exercise.mjs";
import { FAULTS, tryFault } from "./faults.mjs";
import { Gate } from "./gate.mjs";
import { GuideError, loadGuides } from "./guide.mjs";
import { STORES, drive, syntheticGuide } from "./sim.mjs";

const USAGE = `Usage:
  polc scg guide GUIDE.json [GUIDE.json ...] --out DIR     check guides, write rules.json and the five engine outputs
  polc scg run --guide GUIDE.json --stores STORES.json --dir DIR OPS.ndjson
                                                           apply {"op","input"} lines: write, update, remove, derive, link, unlink
  polc scg queue --guide GUIDE.json --stores STORES.json --dir DIR
                                                           what waits for a person
  polc scg audit --guide GUIDE.json --stores STORES.json --dir DIR
                                                           independent scan of the stores
  polc scg check --gate FILE [--guide FILE] [--marking FILE] [--seed N]
                                                           does changed code still behave as specified (SPEC.md section 12)
  polc scg exercise                                        the public training exercise against its answer key
  polc scg test [--runs N] [--count N]                     random synthetic traffic, then the auditor
  polc scg faults                                          planted faults against the auditor
  polc scg bench [--entities N] [--per N] [--dir DIR]      speed and memory, synthetic
--guide may be given more than once. Use only training or synthetic guides here.`;
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const OPS = { write: (g, x) => g.write(x), update: (g, x) => g.update(x), remove: (g, x) => g.remove(x.id, x), derive: (g, x) => g.derive(x), link: (g, x) => g.link(x), unlink: (g, x) => g.unlink(x) };

export async function run(args) {
  const { values: o, positionals: [, cmd, ...files] } = parseArgs({
    args: args[0] === "scg" ? args : ["scg", ...args], allowPositionals: true,
    options: { out: { type: "string" }, guide: { type: "string", multiple: true }, stores: { type: "string" }, dir: { type: "string" }, runs: { type: "string" }, count: { type: "string" }, entities: { type: "string" }, per: { type: "string" }, forget: { type: "boolean" }, gate: { type: "string" }, marking: { type: "string" }, seed: { type: "string" } },
  });
  const say = (x) => process.stdout.write(`${typeof x === "string" ? x : JSON.stringify(x)}\n`);
  const guidesOf = (list) => list.flatMap((f) => read(f));
  const asOf = new Date().toISOString().slice(0, 10);
  const ready = o.guide && o.stores && o.dir;
  const gate = async () => new Gate({ dir: o.dir, guides: await loadGuides(guidesOf(o.guide), { asOf }), stores: read(o.stores), remember: !o.forget });
  try {
    if (cmd === "guide" && files.length && o.out) {
      const g = await loadGuides(guidesOf(files), { asOf });
      mkdirSync(o.out, { recursive: true });
      writeFileSync(join(o.out, "rules.json"), `${JSON.stringify(g.ruleSet, null, 2)}\n`);
      for (const [name, text] of Object.entries(g.files)) writeFileSync(join(o.out, name), text);
      for (const c of g.concerns) say(c);
      return 0;
    }
    if (cmd === "run" && ready && files.length === 1) {
      const g = await gate();
      try {
        for (const line of readFileSync(files[0], "utf8").split("\n").filter((l) => l.trim())) {
          const { op, input } = JSON.parse(line);
          if (!Object.hasOwn(OPS, op)) throw new Error(`unknown operation "${op}"`);
          say({ op, result: OPS[op](g, input) });
        }
      } finally {
        g.close();
      }
      return 0;
    }
    if (cmd === "queue" && ready) {
      const g = await gate();
      for (const q of g.queue({ limit: 1_000_000 })) say(q);
      g.close();
      return 0;
    }
    if (cmd === "audit" && ready) {
      const stores = read(o.stores);
      const guides = guidesOf(o.guide);
      let s;
      try {
        s = openStores(o.dir, stores);
        const a = audit(s, { guides, stores });
        say(a);
        return clean(a) ? 0 : 2;
      } catch (e) {
        // Files that the audit cannot read to the end are not sound files.
        say({ unreadable: String(e.message ?? e) });
        return 2;
      } finally {
        s?.close();
      }
    }
    if (cmd === "check" && !files.length && (o.guide ?? []).length < 2) {
      const given = { gate: o.gate, guide: o.guide?.[0], marking: o.marking };
      for (const f of Object.values(given)) if (f) readFileSync(f);
      const v = await checkModules(given, { seed: Number(o.seed ?? 1) });
      say({ verdict: v.verdict, differences: v.differences });
      return v.verdict === "match" ? 0 : 2;
    }
    if (cmd === "exercise") {
      say(JSON.stringify(await exercise(), null, 2));
      return 0;
    }
    if (cmd === "test") {
      const sum = { label: "synthetic", runs: 0 };
      for (let seed = 1; seed <= Number(o.runs ?? 20); seed++) {
        const guide = syntheticGuide(seed, { storeRules: seed % 2 });
        const remember = seed % 3 !== 0;
        const g = new Gate({ guides: await loadGuides(guide), stores: STORES, remember });
        const journal = drive(g, guide, { seed, count: Number(o.count ?? 1000), subjects: 20 + (seed % 5) * 40 });
        const a = audit(g, { guides: guide, stores: STORES, journal, remember });
        g.close();
        sum.runs++;
        sum.operations = (sum.operations ?? 0) + journal.length;
        for (const [k, v] of Object.entries(a)) if (k !== "perStore" && k !== "adherence") sum[k] = (sum[k] ?? 0) + (Array.isArray(v) ? v.length : v);
        if (!clean(a)) say({ seed, ...a, odd: a.odd.slice(0, 5) });
      }
      sum.adherence = sum.risky ? sum.keptApart / sum.risky : 1;
      say(sum);
      return ["violations", "tooHigh", "markingLoss", "drift", "provenanceLoss", "lost", "odd", "wrong", "unclearStored"].some((k) => sum[k]) ? 2 : 0;
    }
    if (cmd === "faults") {
      const plain = await tryFault(null);
      say({ fault: null, seen: plain.seen });
      let seen = 0;
      for (const f of FAULTS) {
        const r = await tryFault(f);
        seen += r.seen;
        say(r);
      }
      say({ label: "synthetic", planted: FAULTS.length, seen, falseAlarm: plain.seen });
      return seen === FAULTS.length && !plain.seen ? 0 : 2;
    }
    if (cmd === "bench") {
      const dir = o.dir ?? mkdtempSync(join(tmpdir(), "scg-bench-"));
      try {
        say(await bench({ dir, entities: Number(o.entities ?? 1_000_000), perEntity: Number(o.per ?? 2), log: (t) => process.stderr.write(`${t}\n`) }));
      } finally {
        if (!o.dir) rmSync(dir, { recursive: true, force: true });
      }
      return 0;
    }
  } catch (e) {
    if (e instanceof GuideError) {
      process.stderr.write(`refused: ${e.message}\n`);
      return 4;
    }
    throw e;
  }
  process.stderr.write(`${USAGE}\n`);
  return 1;
}

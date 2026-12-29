// Fills the stores with many made-up subjects, one core, and measures it. Synthetic numbers only.
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Links, audit, openStores } from "./audit.mjs";
import { Gate } from "./gate.mjs";
import { loadGuides } from "./guide.mjs";
import { STORES, rng, syntheticGuide } from "./sim.mjs";

// The same seed gives the same traffic, so the auditor can go through it again without anyone keeping it in memory.
function* traffic(guide, { seed, entities, perEntity }) {
  const r = rng(seed);
  const names = guide.elements.filter((e) => !e.if).map((e) => e.element);
  let n = 0;
  for (let i = 0; i < entities * perEntity; i++) {
    // The first round names every subject once. Later rounds come in random order.
    const s = i < entities ? i : r.int(entities);
    const store = ["OPEN-A", "OPEN-A", "OPEN-B", "SHARED"][r.int(4)];
    yield { op: "write", input: { id: `r${++n}`, store, date: "2026-03-01", facts: [{ subject: `entity ${s}`, element: r.pick(names), attrs: { zone: "south", size: r.int(20) } }], sources: [{ ref: `source ${r.int(100000)}` }] } };
    if (r.chance(0.03)) yield { op: "link", input: { a: `entity ${s}`, b: `entity ${r.int(entities)}`, kind: r.chance(0.5) ? "alias" : "related" } };
  }
}
const mb = (n) => Math.round(n / 1048576);

export async function bench({ dir, entities = 1_000_000, perEntity = 2, batch = 20_000, seed = 1, parts = 8, check = true, log = () => {} }) {
  rmSync(dir, { recursive: true, force: true });
  const guide = syntheticGuide(seed, { storeRules: 0 });
  const guides = await loadGuides(guide);
  const gate = new Gate({ dir, guides, stores: STORES, cacheMb: 512 });
  const answers = [];
  const counts = { stored: 0, routed: 0, referred: 0, links: 0, moved: 0, retries: 0 };
  let peak = 0;
  const start = process.hrtime.bigint();
  const cpu = process.cpuUsage();
  const every = [];
  let group = [];
  let ops = 0;
  const flush = () => {
    const t = process.hrtime.bigint();
    gate.batch(() => {
      for (const { op, input } of group) {
        const x = gate[op](input);
        if (op === "write") counts[x.outcome]++, answers.push(x.store);
        else counts.links++, (counts.moved += x.moved.length), answers.push(x.moved);
      }
    });
    every.push(Number(process.hrtime.bigint() - t) / 1e6);
    ops += group.length;
    group = [];
    peak = Math.max(peak, process.memoryUsage().rss);
    if (every.length % 10 === 0) log(`${ops} operations, ${Math.round(ops / (Number(process.hrtime.bigint() - start) / 1e9))} a second`);
  };
  for (const t of traffic(guide, { seed, entities, perEntity })) if (group.push(t) === batch) flush();
  if (group.length) flush();
  const seconds = Number(process.hrtime.bigint() - start) / 1e9;
  const used = process.cpuUsage(cpu);
  // One record a transaction, the slowest way in.
  const single = [];
  for (let i = 0; i < 500; i++) {
    const t = process.hrtime.bigint();
    const input = { id: `one${i}`, store: "HIGH", date: "2026-03-01", facts: [{ subject: `entity ${i * 7}`, element: guide.elements[0].element }], sources: [{ ref: "single" }] };
    gate.write(input);
    single.push(Number(process.hrtime.bigint() - t) / 1e6);
    gate.remove(input.id, { by: "bench" });
  }
  single.sort((a, b) => a - b);
  const now = gate.counts();
  gate.close();
  const size = ["gate.db", ...STORES.map((s) => `store-${s.name}.db`)].reduce((n, f) => n + statSync(join(dir, f)).size, 0);
  const out = {
    label: "synthetic", entities, operations: ops, ...counts, batch, seconds: Math.round(seconds * 10) / 10, perSecond: Math.round(ops / seconds), cpuSeconds: Math.round((used.user + used.system) / 1e6),
    peakMb: mb(peak), diskMb: mb(size), singleWriteMs: { median: Math.round(single[250] * 100) / 100, p99: Math.round(single[494] * 100) / 100 }, now,
  };
  if (!check) return out;
  log("auditing");
  const t = Date.now();
  // The auditor works through the subjects in parts, so it never holds more than one part in memory.
  const links = new Links();
  for (const { op, input } of traffic(guide, { seed, entities, perEntity })) if (op === "link") links.add(input);
  const root = links.roots("any");
  const partOf = (subject) => {
    let h = 7;
    for (const c of root(subject)) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
    return h % parts;
  };
  const a = {};
  for (let part = 0; part < parts; part++) {
    const mine = new Set();
    const only = (subject) => partOf(subject) === part;
    const journal = function* () {
      let i = 0;
      for (const { op, input } of traffic(guide, { seed, entities, perEntity })) {
        const got = answers[i++];
        if (op === "link") yield { op, input, result: { moved: got.filter((m) => mine.has(m.id)) } };
        else if (only(input.facts[0].subject)) mine.add(input.id), yield { op, input, result: { store: got } };
      }
    };
    const source = openStores(dir, STORES);
    const x = audit(source, { guides: guide, stores: STORES, journal: journal(), only });
    source.close();
    for (const [k, v] of Object.entries(x)) if (k !== "perStore" && k !== "adherence") a[k] = Array.isArray(v) ? [...(a[k] ?? []), ...v] : (a[k] ?? 0) + v;
    log(`audited part ${part + 1} of ${parts}, ${a.records} records so far`);
  }
  a.adherence = a.risky ? a.keptApart / a.risky : 1;
  a.allRecordsSeen = a.records === Object.values(now.records).reduce((x, y) => x + y, 0) && a.writes === counts.stored + counts.routed + counts.referred;
  for (const k of ["violations", "tooHigh", "markingLoss", "drift", "provenanceLoss", "lost", "wrong"]) if (a[k].length > 20) a[k] = [...a[k].slice(0, 20), `and ${a[k].length - 20} more`];
  return { ...out, audit: { ...a, seconds: Math.round((Date.now() - t) / 1000), parts, peakMb: Math.round(process.resourceUsage().maxRSS / 1024) } };
}

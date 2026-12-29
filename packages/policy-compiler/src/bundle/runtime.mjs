// Decisions from an active bundle. What runs is exactly what was verified: the files are read once, checked, written to
// a private directory, and only those copies reach the engine. A decision is given out only after it is in the log.
// If anything does not check out, the answer is an error, and a caller must treat that as deny.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE } from "../compile.mjs";
import { runAll } from "../engines.mjs";
import { ARTIFACTS } from "./bundle.mjs";
import { refuse, sha256 } from "./canonical.mjs";
import { list, readFile } from "./disk.mjs";
import { checkEngine } from "./host.mjs";
import { append } from "./log.mjs";

export const DENY = { decision: "deny", status: "unavailable", reasons: [] };

// requests: JSON texts, one request each. keys: optional, one per request, for a staged rollout by percentage.
export async function decide(store, { engine, requests, lane, keys, workers = 1 }) {
  const cur = store.load();
  if (!cur.state.engines.includes(engine)) refuse("engine", `this store does not run ${engine}`);
  if (keys && keys.length !== requests.length) refuse("invalid", "there must be one key for each request");
  for (const [i, r] of requests.entries()) {
    try {
      if (r.includes("\n")) throw new Error("line break");
      JSON.parse(r);
    } catch {
      refuse("invalid", `request ${i + 1} is not one line of JSON`);
    }
  }
  const groups = new Map();
  requests.forEach((_, i) => {
    const l = lane ?? (keys ? store.laneFor(cur.state, keys[i]) : "stable");
    groups.set(l, [...(groups.get(l) ?? []), i]);
  });
  const out = Array(requests.length);
  const host = await store.probe([engine]);
  for (const [l, which] of groups) {
    const v = store.active(l, cur);
    checkEngine(engine, host, v.manifest, cur.state.pins);
    const dir = mkdtempSync(join(tmpdir(), "polc-active-"));
    try {
      for (const f of ARTIFACTS) writeFileSync(join(dir, f), v.files[f], { mode: 0o400, flag: "wx" });
      const [got] = await runAll(engine, [{ artifact: join(dir, FILE[engine]), fallback: dir, cases: which.map((i) => requests[i]) }], { workers });
      if (got.loadError) refuse("engine", `${engine} did not load the active bundle: ${got.loadError}`);
      if (got.length !== which.length) refuse("engine", `${engine} gave ${got.length} answers to ${which.length} requests`);
      if (list(dir).join() !== ARTIFACTS.join() || ARTIFACTS.some((f) => !readFile(join(dir, f)).equals(v.files[f]))) refuse("tampered", "the files changed while the engine ran");
      which.forEach((i, k) => {
        const r = got[k].result ?? { decision: "deny", status: "error", reasons: [] };
        out[i] = { decision: r.decision, status: r.status, reasons: r.reasons, bundle: v.hash, lane: l, engine };
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // A bundle that was revoked or replaced while the engine ran does not get to answer.
  const { state } = store.load();
  for (const l of groups.keys()) if ((l === "candidate" ? state.lanes.candidate?.bundle : state.lanes.stable) !== out[groups.get(l)[0]].bundle) refuse("superseded", "the active bundle changed while the engine ran. Ask again");
  const at = store.now();
  append(store, out.map((d, i) => ({ kind: "decision", at, state: cur.state.n, bundle: d.bundle, lane: d.lane, engine, request: sha256(requests[i]), decision: d.decision, status: d.status, reasons: d.reasons })));
  return out;
}

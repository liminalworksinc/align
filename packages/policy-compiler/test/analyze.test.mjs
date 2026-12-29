// Problems inside one rule set: each kind is found where it was planted, and nothing found contradicts random requests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { analyze } from "../src/analyze/cli.mjs";
import { load } from "../src/model.mjs";
import { reference } from "../src/reference.mjs";
import { randomRequest, randomRuleSet, rng } from "./random.mjs";

const skip = spawnSync("python3", ["-I", "-c", "import z3"]).status === 0 ? false : "the solvers are not installed";
const attr = (a) => ({ attr: a });
const lit = (v) => ({ lit: v });
const level = (op, n) => ({ op, left: attr("principal.level"), right: lit(n) });
const starts = (s) => ({ op: "startsWith", left: attr("principal.id"), right: lit(s) });
const rule = (id, effect, action, more = {}) => ({ id, effect, actions: [action], resourceTypes: ["Doc"], ...more });

test("each planted problem is found", { skip }, async () => {
  const r = await analyze({
    format: "align-policy/1", name: "a", version: 1,
    schema: { actions: ["read", "write", "burn"], resourceTypes: ["Doc", "Order"], attributes: { "principal.level": "int", "principal.id": "string", "context.now": "timestamp" } },
    rules: [
      rule("P1", "permit", "read", { when: level("ge", 3) }), rule("P2", "permit", "read", { when: level("ge", 5) }),
      rule("P3", "permit", "write", { when: { op: "and", args: [level("ge", 5), level("lt", 5)] } }),
      rule("P4", "permit", "write", { when: starts("ab") }), rule("F1", "forbid", "write", { when: starts("a") }),
      rule("P5", "permit", "read", { resourceTypes: ["Order"], when: { op: "not", arg: { op: "has", attr: "principal.id" } } }),
      rule("W1", "permit", "read", { window: { from: 100, until: 100 } }),
      rule("W2", "permit", "read", { window: { days: [1], start: 1380, end: 60 } }), rule("W3", "forbid", "read", { window: { days: [2], start: 0, end: 30 } }),
    ],
  });
  const has = (kind, rules, by) => assert.ok(r.findings.some((f) => f.kind === kind && JSON.stringify(f.rules ?? f.action) === JSON.stringify(rules) && (!by || JSON.stringify(f.by) === JSON.stringify(by))), `${kind} ${rules}`);
  has("never fires", ["P3"]);
  has("never fires", ["W1"]);
  has("empty time window", ["W1"]);
  has("unsafe default", ["P5"]);
  has("permit always overridden", ["P4"], ["F1"]);
  has("gap", "burn");
  has("gap", ["P3", "P4"]);
  has("shadowed", ["P2"], ["P1"]);
  has("contradiction", ["P1", "W3"]);
  has("contradiction", ["P4", "F1"]);
  has("overlapping time windows", ["W2", "W3"]);
  assert.deepEqual(r.notSettled, {});
  assert.equal(r.summary["never fires"], 2);
  assert.equal(r.summary.shadowed, 1);
});

test("no random request contradicts a finding", { skip }, async () => {
  const random = rng(77);
  const ruleSet = randomRuleSet(random, 30);
  const r = await analyze(ruleSet, { limit: 100000 });
  const ref = reference(load(ruleSet));
  const of = (kind) => r.findings.filter((f) => f.kind === kind);
  const pairs = new Set([...of("contradiction"), ...of("contradiction when information is missing")].map((f) => f.rules.join(" ")));
  for (let i = 0; i < 20000; i++) {
    const f = ref.fired(randomRequest(random, ruleSet));
    const on = new Set([...f.permit, ...f.forbid]);
    for (const x of of("never fires")) assert.ok(!on.has(x.rules[0]));
    for (const x of of("permit always overridden")) assert.ok(!on.has(x.rules[0]) || x.by.some((b) => on.has(b)));
    for (const x of of("shadowed")) assert.ok(!on.has(x.rules[0]) || on.has(x.by[0]));
    if (!r.notSettled.contradiction) for (const p of f.permit) for (const q of f.forbid) assert.ok(pairs.has(`${p} ${q}`), `${p} ${q}`);
  }
});

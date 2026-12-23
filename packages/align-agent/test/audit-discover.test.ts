// Rule discovery from the person's own words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverRules } from "../src/audit/discover.ts";
import { statements } from "../src/audit/statements.ts";
import type { Session } from "../src/audit/read.ts";

const T0 = Date.parse("2026-11-20T10:00:00Z");
const turn = (m: number, text: string) => ({ text, detectText: text, ts: "", long: false, at: T0 + m * 60_000 });
const s = (id: string, ...texts: string[]): Session => ({ id, tool: "claude", project: "p", cwd: null, turns: texts.map((t, i) => turn(Number(id.slice(1)) * 100 + i, t)), activity: [] });

test("a recurring task is not a rule; a recurring prohibition is", () => {
  // A plain request can add to a repeated instruction, and never makes one.
  assert.deepEqual(statements("check my emails please").filter((x) => x.strong), []);
  assert.deepEqual(statements("Don't edit the lockfile by hand.").map((x) => [x.label, x.strong]), [["don't edit the lockfile", true]]);
  const asks = ["s1", "s2", "s3", "s4"].map((id) => s(id, "go", "check my emails please", "run the export again please"));
  assert.deepEqual(discoverRules(asks, () => false), []);
});

test("a rule said in different words is found as one habit (verify before relying on it)", () => {
  const sessions = [
    s("s1", "start", "Verify your claims at the source."),
    s("s2", "start", "double check your work before you report it"),
    s("s3", "start", "Before anything: verify that it builds."),
  ];
  const rules = discoverRules(sessions, () => false);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].label, "verify before relying on it");
  assert.equal(rules[0].sessions, 3);
});

test("near-identical rules group across sessions; fewer than three sessions is not a restated rule", () => {
  const three = [s("s1", "go", "Never use git stash in this repo."), s("s2", "go", "never use git stash here"), s("s3", "go", "Don't use git stash, ever.")];
  const r = discoverRules(three, () => false);
  assert.equal(r.length, 1);
  assert.equal(r[0].sessions, 3);
  assert.equal(discoverRules(three.slice(0, 2), () => false).length, 0);
});

test("a later possible correction that touches the rule is counted separately from statements", () => {
  const sessions = [
    s("s1", "go", "Run the tests before you say it's done."),
    s("s2", "go", "always run the tests before you commit"),
    s("s3", "go", "tests must pass before you tell me it works", "you didn't run the tests", "no, the wrong colour"),
  ];
  const rules = discoverRules(sessions, (id, i) => id === "s3" && i >= 2);
  assert.equal(rules[0].label, "run the tests before saying it is done");
  assert.equal(rules[0].statements, 3);
  assert.equal(rules[0].laterCorrections, 1);
  assert.deepEqual(rules[0].sessionIds.sort(), ["s1", "s2", "s3"]);
});

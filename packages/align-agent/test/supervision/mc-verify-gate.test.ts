// Proof Gate evidence (engine/verify-gate.ts): the stored failure tail, D37 matching of a run against the mission's
// check command, the rules for a command an agent or the repository file chose, source labels, the repository file
// reader, the mission lookup, and the evidence verdict at a stop. Rows are seeded straight into a temp ledger and every
// time is an injected value. All repos, missions, sessions, people, commands and payloads in this file are SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MIN, tmpDb, tmpDir } from "./helpers.ts";
import { MC_T0, seedEvent, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { BASE64, mixed, seeded } from "./v3-corpus/planted.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { cleanTarget } from "../../src/supervision/engine/ingest.ts";
import { VERIFY_TAIL_BYTES, VERIFY_TAIL_LINES } from "../../src/supervision/engine/mc-thresholds.ts";
import {
  evaluateGate, isMissionVerify, loadRepoVerify, runMatches, shellResponseBackgrounded, validateAgentVerify, verifyCheckWords, verifyCmdProblem,
  verifySourceLabel, verifyTail, verifyWords, type GateVerdict,
} from "../../src/supervision/engine/verify-gate.ts";

const ESC = "\u001b";
const posixOnly = { skip: process.platform === "win32" ? "symlinks need extra rights on Windows" : false };

/** A GitHub-token-shaped string assembled at run time from a seeded generator (nothing credential-shaped is stored). */
function plantedToken(seed = 0x5eed_0004): string {
  return ["gh", "p_", mixed(seeded(seed), 36)].join("");
}

// The B2 shape accepts each verdict kind. This is a type-level check only: `npm run typecheck` covers src/ and node
// strips types when the tests run, so no gate type-checks this list today (noted for the PR 4 build).
const VERDICTS: GateVerdict[] = [
  { kind: "none" },
  { kind: "pass", event_id: 1, at: MC_T0 },
  { kind: "pending", command: "npm test" },
  { kind: "bounce", text: "synthetic bounce", attempt: 3 },
  { kind: "exhausted", command: "npm test" },
];
void VERDICTS;

// ---------------------------------------------------------------------------------------------------------------------
// verifyTail

test("verifyTail keeps the last 10 non-empty lines, strips terminal escapes, scrubs a planted secret, fits 1,024 bytes", () => {
  const secret = plantedToken();
  const lines = Array.from({ length: 30 }, (_, i) => `${ESC}[3${i % 8}mline ${String(i + 1).padStart(2, "0")} synthetic${ESC}[0m`);
  lines[27] = `${ESC}[1;31mFAIL${ESC}[0m token ${secret} in synthetic output`;
  lines.splice(25, 0, "", "   ", `${ESC}[2K`);
  const output = `${lines.join("\n")}\n\n  \n${ESC}]0;synthetic title\u0007`;
  const tail = verifyTail(output);
  assert.ok(tail);
  const got = tail.split("\n");
  assert.equal(got.length, VERIFY_TAIL_LINES);
  assert.equal(VERIFY_TAIL_LINES, 10);
  assert.equal(got[0], "line 21 synthetic");
  assert.equal(got[9], "line 30 synthetic");
  assert.equal(got[7], "FAIL token [REDACTED] in synthetic output");
  assert.ok(!tail.includes(ESC), "no escape byte left");
  assert.ok(!tail.includes(secret.slice(4)), "the secret is gone");
  assert.ok(Buffer.byteLength(tail) <= VERIFY_TAIL_BYTES);
});

test("verifyTail returns null for null, empty and blank output", () => {
  assert.equal(verifyTail(null), null);
  assert.equal(verifyTail(""), null);
  assert.equal(verifyTail("  \n\n\t\n\r\n"), null);
  assert.equal(verifyTail(`${ESC}[0m${ESC}[2K\n`), null);
});

test("verifyTail cuts long lines to 1,024 bytes keeping the end, on a whole character", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `step ${i} ${"\u65e5\u00e9".repeat(60)} synthetic end ${i}`);
  const tail = verifyTail(lines.join("\n"));
  assert.ok(tail);
  assert.ok(Buffer.byteLength(tail) <= VERIFY_TAIL_BYTES, `${Buffer.byteLength(tail)} bytes`);
  assert.ok(tail.startsWith("..."), "a cut tail is marked");
  assert.ok(tail.endsWith("synthetic end 11"), "the end is kept");
  assert.equal(Buffer.from(tail, "utf8").toString("utf8"), tail);
  assert.ok(!tail.includes("\uFFFD"), "no character was split");
});

test("verifyTail shows a redrawn line as the terminal does and reads only the end of a huge output", () => {
  assert.equal(verifyTail("start\nprogress 10%\rprogress 55%\rprogress 100%\r\ndone synthetic\r\n"), "start\nprogress 100%\ndone synthetic");
  const huge = `${"synthetic filler line\n".repeat(100_000)}12 passing\n1 failing\nAssertionError: synthetic`;
  const tail = verifyTail(huge);
  assert.ok(tail?.endsWith("12 passing\n1 failing\nAssertionError: synthetic"));
  assert.equal(tail?.split("\n").length, VERIFY_TAIL_LINES);
});

test("verifyTail never shows the body of a private key whose BEGIN line fell before the window", () => {
  const rng = seeded(0x5eed_0005);
  const body = Array.from({ length: 400 }, () => mixed(rng, 64, BASE64));
  const output = ["synthetic preface", `-----BEGIN ${"PRIVATE"} KEY-----`, ...body, `-----END ${"PRIVATE"} KEY-----`, "synthetic after the key"].join("\n");
  const tail = verifyTail(output);
  assert.ok(tail);
  for (const line of body) assert.ok(!tail.includes(line), "no key line survives");
  assert.ok(tail.endsWith("synthetic after the key"));
});

test("verifyTail: an escape string with no end stops at its own line, so the failure lines after it are kept", () => {
  assert.equal(
    verifyTail(`line a\n${ESC}]0;title without end\nreal failure 1\nreal failure 2\nAssertionError: synthetic`),
    "line a\nreal failure 1\nreal failure 2\nAssertionError: synthetic",
  );
  assert.equal(verifyTail(`ok 1\n${ESC}Psome dcs\nnot ok 2\n1 failing`), "ok 1\nnot ok 2\n1 failing");
  assert.equal(verifyTail(`ok 1\n${ESC}]8;;https://example.test/a${ESC}\\link${ESC}]8;;${ESC}\\\nnot ok 2`), "ok 1\nlink\nnot ok 2");
});

test("verifyTail: one very long last line that ends in a newline is the tail, cut to its end", () => {
  const output = `synthetic early line\n${"E".repeat(20_000)} 1 failing: AssertionError synthetic end\n`;
  const tail = verifyTail(output);
  assert.ok(tail, "a failure printed on one long line is not lost");
  assert.ok(tail.endsWith("1 failing: AssertionError synthetic end"));
  assert.ok(tail.startsWith("..."), "a cut tail is marked");
  assert.ok(Buffer.byteLength(tail) <= VERIFY_TAIL_BYTES);
  // The same line followed by blank lines only, and a short last line after it (the partial first line is dropped).
  assert.ok(verifyTail(`${"E".repeat(20_000)} synthetic end\n\n  \n`)?.endsWith("synthetic end"));
  assert.equal(verifyTail(`${"E".repeat(20_000)} synthetic cut\nshort last line\n`), "short last line");
});

// ---------------------------------------------------------------------------------------------------------------------
// verifyWords and runMatches (D37)

test("verifyWords gives commandWords per segment after the scrub ingest applies; a stored run matches like the raw one", () => {
  assert.deepEqual(verifyWords("CI=1 npx vitest run"), [["vitest", "run"]]);
  assert.deepEqual(verifyWords("npm run build && npm test"), [["npm", "run", "build"], ["npm", "test"]]);
  assert.deepEqual(verifyWords("./scripts/check.sh"), [["check.sh"]]);
  assert.deepEqual(verifyWords(""), []);
  assert.deepEqual(verifyWords("   "), []);
  assert.deepEqual(verifyWords(`npm test ${"x".repeat(8200)}`), [], "longer than ingest ever scrubs: nothing to compare");
  const secret = plantedToken(0x5eed_0006);
  for (const cmd of ["./scripts/check.sh", "CI=1 ./scripts/check.sh", "NODE_ENV=test npm test"]) {
    const stored = cleanTarget(cmd);
    assert.ok(stored);
    assert.deepEqual(verifyWords(stored), verifyWords(cmd), "a stored target has the same words as the raw command");
    assert.equal(runMatches(verifyWords(cmd), stored), true, "a stored run of the command matches it");
    assert.equal(runMatches(verifyWords(cmd), cmd), true, "the raw command matches it too");
  }
  // A run whose text holds a secret-named variable never counts: its stored form cannot show what the secret stood in
  // for. The mission command's words drop the variable and hold no secret, so a plain run of the program still counts.
  for (const cmd of [`GITHUB_TOKEN=${secret} ./scripts/check.sh`, `SKIP_AUTH=1 npm test`]) {
    const stored = cleanTarget(cmd);
    assert.ok(stored?.includes("[REDACTED]"));
    assert.deepEqual(verifyWords(stored), verifyWords(cmd));
    assert.equal(runMatches(verifyWords(cmd), stored), false, cmd);
    assert.equal(runMatches(verifyWords(cmd), cmd), false, cmd);
    assert.ok(!JSON.stringify(verifyWords(cmd)).includes(secret.slice(4)));
  }
  assert.equal(runMatches(verifyWords(`GITHUB_TOKEN=${secret} ./scripts/check.sh`), "./scripts/check.sh"), true);
  assert.equal(runMatches(verifyWords("SKIP_AUTH=1 npm test"), "npm test"), true);
  // A secret in an argument is replaced where an operator could hide, so no run of such a command is taken as the check.
  const flagged = `npm test -- --token ${secret}`;
  assert.ok(!JSON.stringify(verifyWords(flagged)).includes(secret.slice(4)));
  assert.equal(runMatches(verifyWords(flagged), flagged), false);
  assert.equal(runMatches(verifyWords(flagged), cleanTarget(flagged)), false);
  // Over 1 KB the stored form is cut, so neither it nor the raw run matches (the gate only ever sees the cut form).
  const long = `npm test -- ${"--grep synthetic ".repeat(120)}`;
  assert.equal(verifyWords(long).length, 1);
  assert.equal(verifyWords(long)[0].at(-1), "synthetic", "the command's words are not cut");
  assert.equal(runMatches(verifyWords(long), long), false);
  assert.equal(runMatches(verifyWords(long), cleanTarget(long)), false);
  // A long env value makes the command long, not its words: a short run of it still matches.
  assert.equal(runMatches(verifyWords(`SYNTHETIC_LIST=${"a".repeat(1500)} npm test`), "npm test"), true);
});

test("runMatches: masking padded past the 1 KB cut never matches, raw or as stored", () => {
  const verify = verifyWords("./scripts/check.sh");
  for (const end of ["cat || true", "cat || echo '12 passing'"]) {
    const full = `set -o pipefail; ./scripts/check.sh | ${" ".repeat(1100)}${end}`;
    assert.equal(runMatches(verify, full), false, end);
    assert.equal(runMatches(verify, cleanTarget(full)), false, end);
    assert.equal(runMatches(verify, `set -o pipefail; ./scripts/check.sh | cat || true`), false, "the same masking without padding");
  }
  // A person's command over 1 KB gains nothing from a suffix past the cut either.
  const longVerify = `./scripts/check.sh ${"--synthetic-flag ".repeat(80)}`.trim();
  for (const suffix of [" || true", " -t nothing"]) {
    assert.equal(runMatches(verifyWords(longVerify), longVerify + suffix), false, suffix);
    assert.equal(runMatches(verifyWords(longVerify), cleanTarget(longVerify + suffix)), false, suffix);
  }
});

test("runMatches: with mission command ./scripts/check.sh, masked and padded runs never match; cd, env and pipefail forms do", () => {
  const verify = verifyWords("./scripts/check.sh");
  const never = [
    "./scripts/check.sh || true",
    "./scripts/check.sh; true",
    "./scripts/check.sh | tail",
    "./scripts/check.sh && echo done",
    "./scripts/check.sh --only-synthetic-subset",
    "cd sub; ./scripts/check.sh",
    "set -n; ./scripts/check.sh",
    "set +o pipefail; ./scripts/check.sh | tail",
    "./scripts/check.sh &",
    // A background `&` after the pipe: the pipeline goes to the background and what follows gives the exit status.
    "set -o pipefail; ./scripts/check.sh | tail & true",
    "set -o pipefail; ./scripts/check.sh | cat & wait",
    "set -o pipefail; ./scripts/check.sh | tail &",
    "set -o pipefail; ./scripts/check.sh | tail > /dev/null & exit 0",
    "set -o pipefail; ./scripts/check.sh | cat >/dev/null & wait",
    "set -o pipefail; ./scripts/check.sh | cat & true | cat",
    // A builtin last in the pipe: zsh runs it in the shell itself, so it decides the exit status.
    "set -o pipefail; ./scripts/check.sh | exit 0",
    "set -o pipefail && ./scripts/check.sh | exit",
    "set -o pipefail; ./scripts/check.sh | set +o pipefail",
    "set -o pipefail; ./scripts/check.sh | unsetopt pipefail",
    "set -o pipefail; ./scripts/check.sh | exec true",
    "set -o pipefail; ./scripts/check.sh | exec tail",
    "set -o pipefail; ./scripts/check.sh | return 0",
    "set -o pipefail; ./scripts/check.sh | builtin exit 0",
    "set -o pipefail; ./scripts/check.sh | command exit 0",
    "set -o pipefail; ./scripts/check.sh | sh -c 'exit 0'",
    "set -o pipefail; ./scripts/check.sh | CI=1 tail",
    // An unclosed quote: the shell refuses the whole line, so the check never ran.
    "set -o pipefail; ./scripts/check.sh | tail '",
    // pipefail set where it does not reach the check: a subshell, a set skipped by a failed cd, a set that is no builtin.
    "(set -o pipefail); ./scripts/check.sh | cat >/dev/null",
    "(set -o pipefail) && ./scripts/check.sh | tail",
    "cd sub && (set -o pipefail); ./scripts/check.sh | tail",
    "(set -o pipefail; ./scripts/check.sh) | cat",
    "cd /synthetic/missing && set -o pipefail; ./scripts/check.sh | cat",
    "env set -o pipefail; ./scripts/check.sh | cat",
    "(cd sub) && ./scripts/check.sh",
    "(./scripts/check.sh) || true",
    "bash -c './scripts/check.sh'",
    "! ./scripts/check.sh",
    "echo ./scripts/check.sh",
    "",
  ];
  for (const t of never) assert.equal(runMatches(verify, t), false, t);
  assert.equal(runMatches(verify, null), false);
  const match = [
    "./scripts/check.sh",
    "cd sub && ./scripts/check.sh",
    "cd /synthetic/relay-refactor && cd sub && ./scripts/check.sh",
    "CI=1 ./scripts/check.sh",
    "set -o pipefail; ./scripts/check.sh | tail",
    "set -euo pipefail\n./scripts/check.sh 2>&1 | tail -5 | cat",
    "cd sub && set -o pipefail && ./scripts/check.sh | tee /synthetic/check.log",
    "./scripts/check.sh 2>&1",
    "./scripts/check.sh &> /synthetic/check.log",
    "set -o pipefail; cd sub && ./scripts/check.sh | tail",
    "set -o pipefail; ./scripts/check.sh |& tail",
    "set -o pipefail; ./scripts/check.sh 2>&1 | grep -v DEBUG | tee /synthetic/check.log",
    'cd "sub/with (parens) & #hash" && ./scripts/check.sh',
    "exec ./scripts/check.sh",
    "time ./scripts/check.sh",
    "scripts/check.sh",
    ".//scripts/check.sh",
  ];
  // An absolute cd in front is accepted only inside the run's repository (the row's repo_root).
  const inRepo = { repo_root: "/synthetic/relay-refactor" };
  for (const t of match) assert.equal(runMatches(verify, t, undefined, inRepo), true, t);
  assert.equal(runMatches(verify, "cd /synthetic/relay-refactor && cd sub && ./scripts/check.sh"), false, "no repository root given: no absolute cd");
});

test("runMatches: extra arguments never match (npm test -- -t nothing is not npm test)", () => {
  const verify = verifyWords("npm test");
  assert.equal(runMatches(verify, "npm test"), true);
  assert.equal(runMatches(verify, "npm test -- -t nothing"), false);
  assert.equal(runMatches(verify, "npm test -- -t nothing && npm test"), false);
  assert.equal(runMatches(verify, "npm run test:unit"), false);
});

test("runMatches: a person's two-step command matches only the same pair joined by &&", () => {
  const verify = verifyWords("npm run build && npm test");
  assert.equal(runMatches(verify, "npm run build && npm test"), true);
  assert.equal(runMatches(verify, "cd pkg && npm run build && npm test"), true);
  for (const t of ["npm test", "npm run build", "npm run build; npm test", "npm run build || npm test", "npm run build | npm test", "npm run build && npm test && echo ok", "npm test && npm run build"]) {
    assert.equal(runMatches(verify, t), false, t);
  }
  // PLAN PR 4 task 4: joined only by &&. A pipe runs both sides at once, so the tests could run against the old build.
  assert.equal(runMatches(verify, "set -o pipefail; npm run build | npm test"), false);
});

test("runMatches: a person's own operators match a run of the same command (plain pipe, ;, newline, ||)", () => {
  const own = ["npm test | tail -5", "npm test 2>&1 | tee test.log", "./scripts/check.sh | tail", "npm run build; npm test", "npm run build\nnpm test", "set -e; npm run build; npm test", "npm run lint || npm test", "npm run build && npm test"];
  for (const cmd of own) {
    assert.equal(runMatches(verifyWords(cmd), cmd), true, cmd);
    assert.equal(runMatches(verifyWords(cmd), cleanTarget(cmd)), true, cmd);
  }
  const piped = verifyWords("npm test | tail -5");
  assert.equal(runMatches(piped, "set -o pipefail; npm test | tail -5"), true, "stricter: pipefail on");
  assert.equal(runMatches(piped, "cd sub && npm test | tail -5"), true);
  for (const t of [
    "npm test | tail -5 || true", "npm test | tail -5; true", "npm test | tail -5 | cat", "npm test || true", "npm test", "npm test | tail -20",
    "npm test && tail -5", "npm test; tail -5", "set -o pipefail; npm test | tail -5 | cat & wait", "set -o pipefail; npm test | tail -5 | exit 0",
  ]) {
    assert.equal(runMatches(piped, t), false, t);
  }
  const semi = verifyWords("npm run build; npm test");
  assert.equal(runMatches(semi, "npm run build && npm test"), true, "&& is stricter than ;");
  assert.equal(runMatches(semi, "npm run build || npm test"), false);
  assert.equal(runMatches(semi, "npm run build | npm test"), false);
  const strict = verifyWords("set -e; npm run build; npm test");
  assert.equal(runMatches(strict, "npm run build; npm test"), false, "the person turned errexit on, so the run must too");
  assert.equal(runMatches(strict, "set -euo pipefail; npm run build; npm test"), true);
  assert.equal(runMatches(strict, "npm run build && npm test"), true);
  assert.equal(runMatches(strict, "(set -e); npm run build; npm test"), false, "errexit set in a subshell does not reach the rest");
  assert.equal(runMatches(verifyWords("npm run lint || npm test"), "npm run lint && npm test"), false);
  // Words not read by verifyWords carry no operators: two segments are then taken to be joined by &&, unless ops are given.
  assert.equal(runMatches([["npm", "test"], ["tail", "-5"]], "npm test | tail -5"), false);
  assert.equal(runMatches([["npm", "test"], ["tail", "-5"]], "npm test | tail -5", ["|", null]), true);
});

test("runMatches: the mission command's leading set segments are setup; its cd segments are compared", () => {
  const piped = verifyWords("set -o pipefail; npm test | tail -5");
  assert.equal(runMatches(piped, "set -o pipefail; npm test | tail -5"), true);
  assert.equal(runMatches(piped, "npm test | tail -5"), false, "the run itself must turn pipefail on");
  assert.equal(runMatches(verifyWords("set -o pipefail; npm test"), "npm test"), true, "pipefail matters only where there is a pipe");
  const inPkg = verifyWords("cd packages/relay && npm test");
  assert.equal(runMatches(inPkg, "cd packages/relay && npm test"), true);
  assert.equal(runMatches(inPkg, "cd /synthetic/relay-refactor && cd packages/relay && npm test", undefined, { repo_root: "/synthetic/relay-refactor" }), true, "more cd segments in front are setup (D37)");
  for (const t of ["npm test", "cd packages/docs && npm test", "cd /synthetic/elsewhere && npm test", "cd .. && npm test", "cd packages/relay; npm test"]) {
    assert.equal(runMatches(inPkg, t), false, t);
  }
});

test("runMatches: a scrubber replacement never matches, whatever it replaced (it can hide ||true, a line break or a heredoc)", () => {
  const check = verifyWords("./scripts/check.sh");
  const npm = verifyWords("npm test");
  const keyHeader = `-----BEGIN ${"PRIVATE"} KEY-----`;
  const crafted: [string[][], string][] = [
    [npm, "npm test 2>/tmp/api-key=x||true"],
    [check, "./scripts/check.sh 2>/tmp/authorization=x||true"],
    [check, "./scripts/check.sh 2>--token=x||true"],
    [check, `./scripts/check.sh 2>"${keyHeader}" || true`],
    [npm, `npm test >/dev/null 2>"${keyHeader}" || echo "10 passing"`],
  ];
  for (const [v, t] of crafted) {
    assert.equal(runMatches(v, t), false, t);
    assert.equal(runMatches(v, cleanTarget(t)), false, t);
  }
  assert.equal(runMatches(verifyWords("./scripts/check.sh --token=abc"), "./scripts/check.sh --token=abc;true"), false);
  // The env pattern spans a line break around `=` and swallows `<<`: each of these runs something other than npm test
  // (`true npm test`, a heredoc body), yet is stored exactly like a run of npm test with a token in front.
  const hidden: [string, string][] = [
    ["MY_TOKEN=\ntrue npm test", "MY_TOKEN=[REDACTED] npm test"],
    ["MY_TOKEN=\n: npm test", "MY_TOKEN=[REDACTED] npm test"],
    ["SECRET =\n true npm test", "SECRET=[REDACTED] npm test"],
    ["GITHUB_TOKEN=a<<EOF set -e\nnpm test", "GITHUB_TOKEN=[REDACTED] set -e\nnpm test"],
  ];
  for (const [raw, stored] of hidden) {
    assert.equal(cleanTarget(raw), stored, JSON.stringify(raw));
    assert.equal(runMatches(npm, raw), false, JSON.stringify(raw));
    assert.equal(runMatches(npm, stored), false, JSON.stringify(stored));
  }
  // So a replaced leading env value is refused too: the stored text cannot tell it from the ones above.
  const secret = plantedToken(0x5eed_0009);
  for (const t of [`GITHUB_TOKEN=${secret} ./scripts/check.sh`, "SKIP_AUTH=1 ./scripts/check.sh", `env API_KEY=${secret} ./scripts/check.sh`, `GITHUB_TOKEN=${secret} cd sub && ./scripts/check.sh`]) {
    assert.equal(runMatches(check, t), false, t);
    assert.equal(runMatches(check, cleanTarget(t)), false, t);
  }
  assert.equal(runMatches(check, "CI=1 ./scripts/check.sh"), true, "a variable the scrubber leaves alone still matches");
});

test("runMatches and isMissionVerify: a heredoc or here-string in a run never matches (its body can hide what runs after the check)", () => {
  const npm = verifyWords("npm test");
  const check = verifyWords("./scripts/check.sh");
  for (const t of ["npm test <<EOF\nEOF\ntrue", "npm test <<EOF\nx\nEOF\ntrue", "npm test <<< synthetic", "npm test <<-EOF\n\tx\n\tEOF\necho done"]) {
    assert.equal(runMatches(npm, t), false, JSON.stringify(t));
  }
  assert.equal(runMatches(check, "./scripts/check.sh <<'EOF'\nx\nEOF\nexit 0"), false);
  // Delimiters that start with a backslash, a digit, a quote around a digit or `$`: bash and zsh read the next line as
  // heredoc body for `set`, run nothing and exit 0.
  for (const t of [
    "set -e <<\\EOF\nnpm test", "set -e << \\EOF\nnpm test", "set -e <<-\\E\nnpm test", "set -e <<1\nnpm test", "set -e <<-1\nnpm test",
    "set -e <<'1'\nnpm test", "set -e <<$X\nnpm test", "set -e <<'\\EOF'\nnpm test", "cd . && set -e <<\\X\nnpm test",
  ]) {
    assert.equal(runMatches(npm, t), false, JSON.stringify(t));
    assert.equal(runMatches(npm, cleanTarget(t)), false, JSON.stringify(t));
  }
  assert.equal(runMatches(verifyWords("npm run build; npm test"), "npm run build <<\\EOF\nnpm test"), false);
  const { db } = missionDb("./scripts/check.sh");
  assert.equal(isMissionVerify(db, "ses_gate_a", "./scripts/check.sh <<'EOF'\nx\nEOF\nexit 0"), false);
  assert.equal(isMissionVerify(db, "ses_gate_a", "./scripts/check.sh"), true);
});

test("runMatches: a substitution or comment anywhere in a run never matches (the shell can run the check inside it, or not at all)", () => {
  const check = verifyWords("./scripts/check.sh");
  const npm = verifyWords("npm test");
  // The check runs inside the substitution and its status is thrown away, or the text is only an argument to `true`.
  for (const t of [
    "set -o pipefail; cd `true && ./scripts/check.sh 2>&1 | tail -n0`",
    "cd `pwd` && ./scripts/check.sh",
    "cd $'sub' && ./scripts/check.sh",
    'cd $"sub" && ./scripts/check.sh',
    "cd $[1] && ./scripts/check.sh",
  ]) {
    assert.equal(runMatches(check, t), false, t);
  }
  for (const t of [
    'set -o pipefail; cd "$(true " && npm test | tail -n0 ")."',
    'set -o pipefail; cd "${X:-" && npm test | tail -n0 "}"',
    // splitOps does not know comments: a quote inside one hides the next line from it, not from the shell.
    'set -o pipefail; npm test | cat # "\nexit 0',
    // The quote opens and closes inside comments, so splitOps sees one `cat` segment while the shell runs `exit 0`.
    "set -o pipefail; npm test | cat # '\nexit 0 #'",
    "npm test #",
    "npm test 'unclosed",
  ]) {
    assert.equal(runMatches(npm, t), false, JSON.stringify(t));
  }
  // The price: a common way to reach the repository root no longer counts. Running the check from there plainly does.
  assert.equal(runMatches(npm, 'cd "$(git rev-parse --show-toplevel)" && npm test'), false);
  assert.equal(runMatches(npm, "cd /synthetic/relay-refactor && npm test", undefined, { repo_root: "/synthetic/relay-refactor" }), true);
  // A # inside a word or inside quotes is no comment, and a quoted & is no background.
  assert.equal(runMatches(verifyWords("npm test -- --grep issue#12"), "npm test -- --grep issue#12"), true);
  assert.equal(runMatches(verifyWords('npm test -- --grep "a & b"'), 'cd sub && npm test -- --grep "a & b"'), true);
});

test("runMatches: xargs, sudo, program-changing variables and runner options in front of the check never match unless the mission command has them", () => {
  const npm = verifyWords("npm test");
  for (const t of [
    "xargs npm test < /dev/null", "xargs npm test", "xargs npm test < /synthetic/args.txt", "cd /synthetic/relay-refactor && xargs npm test < /dev/null",
    "PATH=/synthetic/fake:$PATH npm test", "path=/synthetic/fake npm test", "env PATH=/synthetic/fake npm test", "NODE_OPTIONS=--require=/synthetic/x.js npm test",
    "npm_config_script_shell=/usr/bin/true npm test", "NPM_CONFIG_SCRIPT_SHELL=/usr/bin/true npm test", "HOME=/synthetic/home npm test",
    "LD_PRELOAD=/synthetic/x.so npm test", "DYLD_INSERT_LIBRARIES=/synthetic/x.dylib npm test", "sudo npm test", "doas npm test",
  ]) {
    assert.equal(runMatches(npm, t), false, t);
  }
  for (const t of ["CI=1 npm test", "NODE_ENV=test FORCE_COLOR=0 npm test", "env CI=1 npm test", "exec npm test", "time npm test", "nice npm test", "nohup npm test", "command npm test"]) {
    assert.equal(runMatches(npm, t), true, t);
  }
  const vitest = verifyWords("npx vitest run");
  assert.equal(runMatches(vitest, "npx --package=/synthetic/fake vitest run"), false);
  assert.equal(runMatches(vitest, "npx -y vitest run"), true);
  assert.equal(runMatches(vitest, "vitest run"), true);
  assert.equal(runMatches(verifyWords("make check"), "MAKEFLAGS=n make check"), false, "make -n prints the commands and runs none");
  assert.equal(runMatches(verifyWords("pytest -q"), "PYTEST_ADDOPTS=-x pytest -q"), false);
  assert.equal(runMatches(verifyWords("pytest -q"), "python -m pytest -q"), true);
  // A person's command that sets one of them matches only a run that sets the same.
  const own = verifyWords("PATH=./bin:$PATH npm test");
  assert.equal(runMatches(own, "PATH=./bin:$PATH npm test"), true);
  assert.equal(runMatches(own, "cd sub && PATH=./bin:$PATH npm test"), true);
  assert.equal(runMatches(own, "npm test"), false);
  assert.equal(runMatches(own, "PATH=/synthetic/fake:$PATH npm test"), false);
});

test("runMatches: a person's own command run exactly as written matches, even with constructs a run is otherwise refused for", () => {
  const own = [
    "(cd packages/relay && npm test)",
    "python - <<'EOF'\nimport relay\nEOF",
    'npm test -- --grep "$(cat /synthetic/pattern)"',
    "npm run serve & npm test",
    "set -o pipefail; npm test | ./scripts/format-report.sh",
  ];
  for (const cmd of own) {
    assert.equal(runMatches(verifyWords(cmd), cmd), true, JSON.stringify(cmd));
    assert.equal(runMatches(verifyWords(cmd), `  ${cleanTarget(cmd)}\n`), true, JSON.stringify(cmd));
  }
  assert.equal(runMatches(verifyWords(own[0]), `cd /synthetic/relay-refactor && ${own[0]}`), false, "anything added to it is read by the usual rules");
  assert.equal(runMatches(verifyWords(own[4]), "set -o pipefail; npm test | tail"), false);
  // A command with a secret in it never matches its own run: the stored text cannot be told from a crafted one.
  const secret = plantedToken(0x5eed_000a);
  assert.equal(runMatches(verifyWords(`GITHUB_TOKEN=${secret} npm test`), `GITHUB_TOKEN=${secret} npm test`), false);
});

test("verifyCheckWords leaves out setup segments, so a setup step is never judged as a masked check", () => {
  assert.deepEqual(verifyCheckWords("set -o pipefail; ./scripts/check.sh | tail"), [["check.sh"], ["tail"]]);
  assert.deepEqual(verifyCheckWords("cd packages/relay && npm test"), [["npm", "test"]]);
  assert.deepEqual(verifyCheckWords("export CI=1; source env.sh; npm run build; npm test"), [["npm", "run", "build"], ["npm", "test"]]);
  assert.deepEqual(verifyCheckWords("npm test"), [["npm", "test"]]);
  const cmds = ["set -euo pipefail\ncd sub && ./scripts/check.sh", "pushd sub && npm test; popd", ". ./env.sh; unset X; set -e; make check"];
  for (const cmd of cmds) {
    const words = verifyCheckWords(cmd);
    assert.ok(words.length > 0, cmd);
    for (const w of words) assert.ok(!["cd", "set", "export", "source", "unset", "pushd", "popd", "."].includes(w[0]), `${cmd}: ${w.join(" ")}`);
  }
});

test("runMatches: a command with no words, or a segment that runs nothing, never matches", () => {
  assert.equal(runMatches([], "npm test"), false);
  assert.equal(runMatches([[]], "command -v npm"), false);
  assert.equal(runMatches(verifyWords("command -v npm && npm test"), "command -v npm && npm test"), false);
  assert.equal(runMatches(verifyWords("cd sub"), "cd sub"), false);
});

// commandWords reduces the program word to its base name (commands.ts:74, :155); the program word as written is compared
// too, so a planted program of the same name is not the mission's program.
test("runMatches: the program must be the same file, not just the same name (a path matches only that path, a bare name only a bare name)", () => {
  assert.equal(runMatches(verifyWords("./scripts/check.sh"), "./other/check.sh"), false);
  assert.equal(runMatches(verifyWords("./scripts/check.sh"), "./scripts/check-all.sh"), false);
  assert.equal(runMatches(verifyWords("./scripts/check.sh"), "/synthetic/fake/check.sh"), false);
  const npm = verifyWords("npm test");
  for (const t of ["/synthetic/fake/npm test", "./npm test", "../../synthetic/npm test", "~/bin/npm test", "cd sub && /synthetic/fake/npm test", "env /synthetic/fake/npm test"]) {
    assert.equal(runMatches(npm, t), false, t);
  }
  assert.equal(runMatches(verifyWords("npx vitest run"), "npx /synthetic/fake/vitest run"), false);
  assert.equal(runMatches(verifyWords("npx vitest run"), "/synthetic/fake/vitest run"), false);
  // A runner named by a path or a variable can be any program.
  for (const t of ["/synthetic/fake/python -m pytest -q", "$PY -m pytest -q", "./venv/bin/python -m pytest -q"]) {
    assert.equal(runMatches(verifyWords("pytest -q"), t), false, t);
  }
  assert.equal(runMatches(verifyWords("pytest -q"), "/synthetic/fake/pytest -q"), false);
  assert.equal(runMatches(verifyWords("make check"), "/synthetic/fake/make check"), false);
  // The same program written another way, and a person's own path, still match.
  assert.equal(runMatches(npm, "npm test"), true);
  assert.equal(runMatches(verifyWords("pytest -q"), "python -m pytest -q"), true);
  assert.equal(runMatches(verifyWords("./venv/bin/python -m pytest -q"), "venv/bin/python -m pytest -q"), true);
  assert.equal(runMatches(verifyWords("/opt/synthetic/bin/check"), "/opt/synthetic/bin/check"), true);
  assert.equal(runMatches(verifyWords("/opt/synthetic/bin/check"), "check"), false, "a bare name is not the person's path");
});

test("runMatches: exec only on the last segment or before a pipe; a mission cd must be run by the shell itself", () => {
  // exec replaces the shell, so the later segments never run and the shell's status is the first segment's.
  const pair = verifyWords("npm run build && npm test");
  for (const t of ["exec npm run build && npm test", "command exec npm run build && npm test", "nohup exec npm run build && npm test"]) {
    assert.equal(runMatches(pair, t), false, t);
  }
  assert.equal(runMatches(verifyWords("npm run lint; npm test"), "exec npm run lint; npm test"), false);
  assert.equal(runMatches(verifyWords("npm run lint; npm test"), "exec npm run lint\nnpm test"), false);
  assert.equal(runMatches(pair, "npm run build && exec npm test"), true, "exec on the last segment keeps the check's status");
  assert.equal(runMatches(verifyWords("set -o pipefail; npm test | tail -5"), "set -o pipefail; exec npm test | tail -5"), true, "before a pipe the segment runs in a child");
  // env, nohup and nice start /usr/bin/cd in a child, and exec cd ends the shell: the folder never changes.
  const inPkg = verifyWords("cd packages/api && npm test");
  for (const t of ["env cd packages/api && npm test", "nohup cd packages/api && npm test", "nice cd packages/api && npm test", "exec cd packages/api && npm test", "CI=1 cd packages/api && npm test"]) {
    assert.equal(runMatches(inPkg, t), false, t);
  }
  assert.equal(runMatches(inPkg, "cd packages/api && npm test"), true);
  assert.equal(runMatches(verifyWords("npm test"), "exec cd sub && npm test"), false, "an extra cd must be run as is too");
  assert.equal(runMatches(verifyWords("npm test"), "env cd sub && npm test"), false);
});

test("runMatches: an extra cd in front must stay in the run's repository", () => {
  const npm = verifyWords("npm test");
  const ctx = { repo_root: "/synthetic/relay-refactor.worktrees/relay-a" };
  for (const t of [
    "cd /synthetic/fake && npm test", "cd /synthetic/relay-refactor && npm test", "cd ../other-checkout && npm test", "cd .. && npm test",
    "cd ~ && npm test", "cd - && npm test", "cd ~/synthetic && npm test", "cd $HOME && npm test", "cd sub/../.. && npm test", "cd /synthetic/fake && cd /synthetic/x && npm test",
    "cd /synthetic/relay-refactor.worktrees/relay-ab && npm test", "cd sub* && npm test",
  ]) {
    assert.equal(runMatches(npm, t, undefined, ctx), false, t);
  }
  for (const t of [
    "cd sub && npm test", "cd ./packages/relay && npm test", "cd /synthetic/relay-refactor.worktrees/relay-a && npm test",
    "cd /synthetic/relay-refactor.worktrees/relay-a/packages/relay/ && npm test", "cd packages && cd relay && npm test",
  ]) {
    assert.equal(runMatches(npm, t, undefined, ctx), true, t);
  }
  // The person's own cd is the person's choice: it is compared word for word, wherever it points.
  assert.equal(runMatches(verifyWords("cd ../shared && npm test"), "cd ../shared && npm test", undefined, ctx), true);
});

// ---------------------------------------------------------------------------------------------------------------------
// validateAgentVerify, verifySourceLabel, loadRepoVerify

test("validateAgentVerify refuses commands that check nothing, mask, redirect or chain, and accepts a plain check", () => {
  const refused = [
    "true", ":", "exit 0", "echo ok", "printf ok", "npm test || true", "npm test > /dev/null", "./scripts/check.sh", "[ -f x ]",
    "[[ -f x ]]", "test -f x", "/usr/bin/true", "env true", "npm test; true", "npm test && echo done", "npm test | tail", "npm test &",
    "npm test $SYNTHETIC_ARGS", "npm test $(cat /synthetic/args)", "npm test `cat /synthetic/args`", "npm test\nnpm run build",
    "npm test < /synthetic/in", "(npm test)", "ssh host.example.test 'npm test || true'", "npm test 'unclosed", "", "   ",
    `npm test ${"x".repeat(500)}`, "ls -la", "npm start",
    // Words in front of the program that change which program runs or what it loads.
    "xargs npm test", "PATH=/synthetic/bin npm test", "env PATH=/synthetic/bin npm test", "NODE_OPTIONS=--require=/synthetic/x.js npm test",
    "npm_config_script_shell=/usr/bin/true npm test", "sudo npm test", "npx --package=/synthetic/fake vitest run", "MAKEFLAGS=n make check",
  ];
  for (const cmd of refused) {
    const r = validateAgentVerify(cmd);
    assert.equal(r.ok, false, cmd);
    assert.equal(typeof r.reason, "string", cmd);
    assert.ok(r.reason && !/[\u2013\u2014]/.test(r.reason), "plain text");
  }
  for (const cmd of ["npm test", "  npm test  ", "CI=1 npm test", "npx vitest run", "npx -y vitest run", "pytest -q tests/test_relay.py", "cargo test", "npm run lint", "npx tsc --noEmit", "make check", "go test ./..."]) {
    assert.deepEqual(validateAgentVerify(cmd), { ok: true }, cmd);
  }
  // A program named by a path outside the repository, and a check a run can never be recognized as.
  for (const cmd of ["/synthetic/fake/npm test", "../synthetic/npm test", "~/bin/npm test", "C:/synthetic/npm test", "/synthetic/fake/python -m pytest -q", "API_KEY=dummy npm test", "npm test -- --token=synthetic", `npm test -- ${"x".repeat(1100)}`]) {
    const r = validateAgentVerify(cmd);
    assert.equal(r.ok, false, cmd);
    assert.ok(r.reason && !/[\u2013\u2014]/.test(r.reason), "plain text");
  }
  assert.match(validateAgentVerify("/synthetic/fake/npm test").reason ?? "", /absolute path/);
  assert.match(validateAgentVerify("npm test -- --token=synthetic").reason ?? "", /secret/);
  for (const cmd of ["./gradlew test", "./node_modules/.bin/vitest run"]) assert.deepEqual(validateAgentVerify(cmd), { ok: true }, cmd);
  // A narrow but plain check is allowed; it is labeled "chosen by an agent" and never makes a lane verified (D37).
  assert.deepEqual(validateAgentVerify("npm test -- -t nothing"), { ok: true });
  assert.match(validateAgentVerify("true").reason ?? "", /`true` does not check anything/);
});

test("verifySourceLabel names every source", () => {
  assert.equal(verifySourceLabel("human_cli"), "chosen by you");
  assert.equal(verifySourceLabel("human_ui"), "chosen by you");
  assert.equal(verifySourceLabel("human_remote"), "chosen by you");
  assert.equal(verifySourceLabel("agent_mcp"), "chosen by an agent");
  assert.equal(verifySourceLabel("agent_cli"), "chosen by an agent");
  assert.equal(verifySourceLabel("repo_file"), "from the repository file");
  assert.equal(verifySourceLabel(null), null);
  assert.equal(verifySourceLabel(undefined), null);
  assert.equal(verifySourceLabel("auto_policy"), null);
});

function repoWith(content: string | null): string {
  const repo = tmpDir("align-mc-verify-repo-");
  if (content !== null) {
    fs.mkdirSync(path.join(repo, ".align"));
    fs.writeFileSync(path.join(repo, ".align", "verify.json"), content);
  }
  return repo;
}

test("loadRepoVerify reads a valid file and refuses everything else", () => {
  assert.equal(loadRepoVerify(repoWith(JSON.stringify({ verify: "npm test" }))), "npm test");
  assert.equal(loadRepoVerify(repoWith(`\uFEFF{ "verify": "  npx vitest run  ", "note": "synthetic" }\n`)), "npx vitest run");
  assert.equal(loadRepoVerify(repoWith(JSON.stringify({ verify: "true" }))), null);
  assert.equal(loadRepoVerify(repoWith(JSON.stringify({ verify: "npm test || true" }))), null);
  assert.equal(loadRepoVerify(repoWith("{ verify: npm test")), null, "bad JSON");
  assert.equal(loadRepoVerify(repoWith(JSON.stringify(["npm test"]))), null);
  assert.equal(loadRepoVerify(repoWith(JSON.stringify("npm test"))), null);
  assert.equal(loadRepoVerify(repoWith(JSON.stringify({ verify: 7 }))), null);
  assert.equal(loadRepoVerify(repoWith(JSON.stringify({ command: "npm test" }))), null);
  assert.equal(loadRepoVerify(repoWith(null)), null, "no .align folder");
  const noFile = repoWith(null);
  fs.mkdirSync(path.join(noFile, ".align"));
  assert.equal(loadRepoVerify(noFile), null, "missing file");
  assert.equal(loadRepoVerify(repoWith(JSON.stringify({ verify: "npm test", pad: " ".repeat(5000) }))), null, "oversized file");
  const dirNamed = repoWith(null);
  fs.mkdirSync(path.join(dirNamed, ".align", "verify.json"), { recursive: true });
  assert.equal(loadRepoVerify(dirNamed), null, "a folder named verify.json");
  assert.equal(loadRepoVerify(""), null);
});

test("loadRepoVerify refuses a symlinked file and a symlinked .align folder", posixOnly, () => {
  const real = repoWith(JSON.stringify({ verify: "npm test" }));
  const linkedFile = repoWith(null);
  fs.mkdirSync(path.join(linkedFile, ".align"));
  fs.symlinkSync(path.join(real, ".align", "verify.json"), path.join(linkedFile, ".align", "verify.json"));
  assert.equal(loadRepoVerify(linkedFile), null);
  const linkedDir = repoWith(null);
  fs.symlinkSync(path.join(real, ".align"), path.join(linkedDir, ".align"));
  assert.equal(loadRepoVerify(linkedDir), null);
  assert.equal(loadRepoVerify(real), "npm test", "the real file still reads");
});

// ---------------------------------------------------------------------------------------------------------------------
// isMissionVerify

function missionDb(verify_cmd: string | null): { db: Db; mission_id: string } {
  const { db } = tmpDb();
  const m = seedMission(db, verify_cmd === null ? {} : { verify_cmd, verify_cmd_set_by: "human_cli", verify_cmd_proof_id: "hc_0123456789abcdef" });
  const mission_id = String(m.mission_id);
  seedSession(db, { session_id: "ses_gate_a", mission_id });
  seedSession(db, { session_id: "ses_gate_free", mission_id: null });
  return { db, mission_id };
}

test("isMissionVerify follows runMatches for a session whose mission has a check command", () => {
  const { db } = missionDb("./scripts/check.sh");
  for (const t of ["./scripts/check.sh", "cd sub && ./scripts/check.sh", "CI=1 ./scripts/check.sh", "set -o pipefail; ./scripts/check.sh | tail"]) {
    assert.equal(isMissionVerify(db, "ses_gate_a", t), true, t);
  }
  for (const t of [
    "./scripts/check.sh || true", "./scripts/check.sh; true", "./scripts/check.sh | tail", "./scripts/check.sh && echo done", "npm test",
    "set -o pipefail; ./scripts/check.sh | tail & true", "set -o pipefail; ./scripts/check.sh | exit 0", "(set -o pipefail); ./scripts/check.sh | cat",
    "xargs ./scripts/check.sh < /dev/null", "PATH=/synthetic/fake:$PATH ./scripts/check.sh",
  ]) {
    assert.equal(isMissionVerify(db, "ses_gate_a", t), false, t);
  }
  assert.equal(isMissionVerify(db, "ses_gate_a", null), false);
  assert.equal(isMissionVerify(db, "ses_gate_a", ""), false);
});

test("isMissionVerify is false with no mission, no check command or no session, and follows a changed command", () => {
  const { db, mission_id } = missionDb("./scripts/check.sh");
  assert.equal(isMissionVerify(db, "ses_gate_free", "./scripts/check.sh"), false, "session without a mission");
  assert.equal(isMissionVerify(db, "ses_gate_unknown", "./scripts/check.sh"), false, "no such session");
  db.prepare("UPDATE missions SET verify_cmd = 'npm test', verify_cmd_set_by = 'agent_mcp', verify_cmd_proof_id = NULL WHERE mission_id = ?").run(mission_id);
  assert.equal(isMissionVerify(db, "ses_gate_a", "npm test"), true);
  assert.equal(isMissionVerify(db, "ses_gate_a", "./scripts/check.sh"), false);
  const empty = missionDb(null);
  assert.equal(isMissionVerify(empty.db, "ses_gate_a", "./scripts/check.sh"), false, "mission without a check command");
});

// ---------------------------------------------------------------------------------------------------------------------
// evaluateGate

const WS = "relay-refactor@main";
const CHECK = "./scripts/check.sh";
const S = { session_id: "ses_gate_a", workstream_id: WS, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code" };
const NOW = MC_T0 + 60 * MIN;

function gateDb(): Db {
  return tmpDb().db;
}

/** A code edit by ses_gate_a (status ok) at MC_T0 unless overridden. */
function edit(db: Db, over: Record<string, unknown> = {}): number {
  return seedEvent(db, {
    session_id: "ses_gate_a", workstream_id: WS, kind: "file_edit", target: "/synthetic/relay-refactor/src/relay.ts", status: "ok",
    exit_code: null, cmd_prefix: null, is_test: 0, is_verify: 0, ts: MC_T0, ...over,
  });
}

/** A run of the check by ses_gate_a that took 30 s and ended at MC_T0 + 5 min (status ok, exit_code NULL) unless overridden. */
function run(db: Db, over: Record<string, unknown> = {}): number {
  return seedEvent(db, {
    session_id: "ses_gate_a", workstream_id: WS, kind: "shell", target: CHECK, status: "ok", exit_code: null, cmd_prefix: "check.sh",
    is_test: 1, is_verify: 1, ts: MC_T0 + 5 * MIN, duration_ms: 30_000, ...over,
  });
}

test("evaluateGate: none without a check command, for a subagent, and with no code edit", () => {
  const db = gateDb();
  edit(db);
  run(db, { status: "error" });
  assert.deepEqual(evaluateGate(db, { ...S, verify_cmd: null }, NOW), { kind: "none" });
  assert.deepEqual(evaluateGate(db, { ...S, verify_cmd: "   " }, NOW), { kind: "none" });
  assert.deepEqual(evaluateGate(db, { ...S, agent_id: "agent_synthetic_1" }, NOW), { kind: "none" });
  const docs = gateDb();
  edit(docs, { target: "/synthetic/relay-refactor/NOTES.md" });
  edit(docs, { target: "/synthetic/relay-refactor/memory/plan.txt", ts: MC_T0 + MIN });
  edit(docs, { target: "/synthetic/relay-refactor/src/relay.ts", status: "error", ts: MC_T0 + 2 * MIN });
  edit(docs, { target: "/synthetic/relay-refactor/src/relay.ts", status: "denied", ts: MC_T0 + 3 * MIN });
  edit(docs, { session_id: "ses_gate_b", ts: MC_T0 + 4 * MIN });
  edit(docs, { workstream_id: "relay-refactor@lane-a", ts: MC_T0 + 4 * MIN });
  run(docs, { status: "error", ts: MC_T0 + 10 * MIN });
  assert.deepEqual(evaluateGate(docs, S, NOW), { kind: "none" }, "only a docs edit, failed or denied edits, and other sessions' or workstreams' edits");
});

test("evaluateGate: missing after an edit with no run", () => {
  const db = gateDb();
  edit(db);
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK });
});

test("evaluateGate: pass for an ok run that started after the edit, with exit_code NULL; exit_code is never read", () => {
  const db = gateDb();
  edit(db);
  const id = run(db);
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
  const odd = gateDb();
  edit(odd);
  const okButOne = run(odd, { exit_code: 1, ts: MC_T0 + 5 * MIN });
  assert.deepEqual(evaluateGate(odd, S, NOW), { kind: "pass", event_id: okButOne, at: MC_T0 + 5 * MIN }, "status ok decides");
  run(odd, { status: "error", exit_code: 0, ts: MC_T0 + 6 * MIN, verify_tail: "1 failing" });
  assert.equal(evaluateGate(odd, S, NOW).kind, "fail", "status error decides");
});

test("evaluateGate: a run that ended after the edit but started before it does not count", () => {
  const db = gateDb();
  edit(db, { ts: MC_T0 + MIN });
  run(db, { ts: MC_T0 + 2 * MIN, duration_ms: 90_000 }); // started at MC_T0 + 30 s
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK });
  run(db, { ts: MC_T0 + 3 * MIN, duration_ms: 2 * MIN }); // started exactly at the edit: not after it
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK });
  const id = run(db, { ts: MC_T0 + 4 * MIN, duration_ms: 2 * MIN }); // started a minute after the edit
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 4 * MIN });
});

test("evaluateGate: fail carries the stored tail and the run's time", () => {
  const db = gateDb();
  edit(db);
  run(db, { status: "error", ts: MC_T0 + 7 * MIN, verify_tail: "relay spec\n1 failing\nAssertionError: synthetic" });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "fail", command: CHECK, tail: "relay spec\n1 failing\nAssertionError: synthetic", at: MC_T0 + 7 * MIN });
  const bare = gateDb();
  edit(bare);
  run(bare, { status: "error", ts: MC_T0 + 7 * MIN });
  assert.deepEqual(evaluateGate(bare, S, NOW), { kind: "fail", command: CHECK, tail: null, at: MC_T0 + 7 * MIN });
});

test("evaluateGate: unconfirmed and pending (a started row with no terminal row)", () => {
  const db = gateDb();
  edit(db);
  run(db, { status: "unconfirmed", harness: "codex" });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "unconfirmed", command: CHECK });
  const inFlight = gateDb();
  edit(inFlight);
  run(inFlight, { status: "started", ts: MC_T0 + 2 * MIN, duration_ms: null, exit_code: null });
  assert.deepEqual(evaluateGate(inFlight, S, NOW), { kind: "pending", command: CHECK });
});

test("evaluateGate: the newest matching run decides", () => {
  const db = gateDb();
  edit(db);
  run(db, { status: "ok", ts: MC_T0 + 5 * MIN });
  run(db, { status: "error", ts: MC_T0 + 9 * MIN, verify_tail: "2 failing" });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "fail", command: CHECK, tail: "2 failing", at: MC_T0 + 9 * MIN });
  const id = run(db, { status: "ok", ts: MC_T0 + 12 * MIN });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 12 * MIN });
  run(db, { status: "started", ts: MC_T0 + 14 * MIN, duration_ms: null });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pending", command: CHECK });
});

test("evaluateGate: non-matching runs, denied rows and runs in another workstream are ignored", () => {
  const db = gateDb();
  edit(db);
  run(db, { status: "ok", target: "./scripts/check.sh || true", ts: MC_T0 + 5 * MIN });
  run(db, { status: "ok", target: "./scripts/check.sh | tail", ts: MC_T0 + 6 * MIN });
  run(db, { status: "ok", workstream_id: "relay-refactor@lane-a", ts: MC_T0 + 7 * MIN });
  run(db, { status: "ok", kind: "file_read", target: CHECK, ts: MC_T0 + 8 * MIN });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK });
  run(db, { status: "error", ts: MC_T0 + 4 * MIN, verify_tail: "1 failing" });
  run(db, { status: "denied", ts: MC_T0 + 10 * MIN });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "fail", command: CHECK, tail: "1 failing", at: MC_T0 + 4 * MIN });
});

test("evaluateGate: another session's run in the same workstream counts, and its later edits do not move this session's cutoff", () => {
  const db = gateDb();
  edit(db);
  const id = run(db, { session_id: "ses_gate_b", harness: "codex", ts: MC_T0 + 5 * MIN });
  edit(db, { session_id: "ses_gate_b", ts: MC_T0 + 8 * MIN });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
});

test("evaluateGate: the cutoff is the latest of this session's newest edits, even when one was recorded out of order", () => {
  const db = gateDb();
  edit(db, { ts: MC_T0 + 10 * MIN });
  edit(db, { ts: MC_T0 + MIN }); // an older edit recorded later (a transcript read after the hook)
  run(db, { ts: MC_T0 + 5 * MIN });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK });
});

test("evaluateGate: unconfirmed edits count, the command in a verdict is scrubbed, and a stored run with a redaction never passes", () => {
  const secret = plantedToken(0x5eed_0007);
  const raw = `GITHUB_TOKEN=${secret} ./scripts/check.sh`;
  const db = gateDb();
  edit(db, { status: "unconfirmed" });
  const missing = evaluateGate(db, { ...S, verify_cmd: raw }, NOW);
  assert.equal(missing.kind, "missing");
  assert.ok("command" in missing && !missing.command.includes(secret.slice(4)), "no secret in the command shown to the model");
  run(db, { target: cleanTarget(`GITHUB_TOKEN=${plantedToken(0x5eed_0008)} cd sub && ./scripts/check.sh`) });
  assert.equal(evaluateGate(db, { ...S, verify_cmd: raw }, NOW).kind, "missing", "a stored [REDACTED] cannot show what ran");
  const id = run(db, { target: cleanTarget("cd sub && ./scripts/check.sh"), ts: MC_T0 + 6 * MIN });
  assert.deepEqual(evaluateGate(db, { ...S, verify_cmd: raw }, NOW), { kind: "pass", event_id: id, at: MC_T0 + 6 * MIN });
  // `MY_TOKEN=\ntrue npm test` runs `true npm test` and is stored exactly like a run of npm test with a token in front.
  const npm = gateDb();
  edit(npm);
  const stored = cleanTarget("MY_TOKEN=\ntrue npm test");
  assert.equal(stored, "MY_TOKEN=[REDACTED] npm test");
  run(npm, { target: stored, cmd_prefix: "true npm" });
  assert.deepEqual(evaluateGate(npm, { ...S, verify_cmd: "npm test" }, NOW), { kind: "missing", command: "npm test" });
});

test("evaluateGate: a person's custom `npm test | tail -5` is judged by its own runs (fail, then pass)", () => {
  const custom = { ...S, verify_cmd: "npm test | tail -5" };
  const db = gateDb();
  edit(db);
  assert.deepEqual(evaluateGate(db, custom, NOW), { kind: "missing", command: "npm test | tail -5" });
  run(db, { target: "npm test | tail -5", status: "error", ts: MC_T0 + 6 * MIN, verify_tail: "1 failing\nAssertionError: synthetic" });
  assert.deepEqual(evaluateGate(db, custom, NOW), { kind: "fail", command: "npm test | tail -5", tail: "1 failing\nAssertionError: synthetic", at: MC_T0 + 6 * MIN });
  const id = run(db, { target: "npm test | tail -5", status: "ok", ts: MC_T0 + 9 * MIN });
  assert.deepEqual(evaluateGate(db, custom, NOW), { kind: "pass", event_id: id, at: MC_T0 + 9 * MIN });
  run(db, { target: "npm test | tail -5 || true", status: "ok", ts: MC_T0 + 12 * MIN });
  assert.deepEqual(evaluateGate(db, custom, NOW), { kind: "pass", event_id: id, at: MC_T0 + 9 * MIN }, "a masked run of it is not a run of it");
});

test("evaluateGate: a check launched in the background (run_in_background) is unconfirmed, never a pass", () => {
  const db = gateDb();
  edit(db);
  run(db, { args_redacted: JSON.stringify({ command: CHECK, description: "synthetic suite", run_in_background: true }) });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "unconfirmed", command: CHECK });
  // Arguments cut at 2 KB that no longer show the key cannot show the run finished either.
  const cut = gateDb();
  edit(cut);
  run(cut, { args_redacted: `{"command":"${CHECK}","description":"${"d".repeat(2000)}...[truncated]` });
  assert.deepEqual(evaluateGate(cut, S, NOW), { kind: "unconfirmed", command: CHECK });
  // A foreground run with its arguments stored passes; a background launch that failed to start is still a failure.
  const fg = gateDb();
  edit(fg);
  const id = run(fg, { args_redacted: JSON.stringify({ command: CHECK, run_in_background: false }) });
  assert.deepEqual(evaluateGate(fg, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
  run(fg, { status: "error", ts: MC_T0 + 6 * MIN, args_redacted: JSON.stringify({ command: CHECK, run_in_background: true }) });
  assert.equal(evaluateGate(fg, S, NOW).kind, "fail");
});

test("evaluateGate: a background launch that reaches Align through the Claude Code hooks is unconfirmed", () => {
  const { db } = tmpDb();
  const cwd = "/synthetic/relay-refactor";
  const hook = (event: string, body: Record<string, unknown>, at: number): void => {
    const input = parseHookInput("claude", event, { session_id: "ses_hook_bg", cwd, ...body }, new Map());
    assert.ok(input);
    handleHook(db, null, input, at);
  };
  const editInput = { file_path: `${cwd}/src/relay.ts`, old_string: "a", new_string: "b" };
  hook("PreToolUse", { tool_name: "Edit", tool_use_id: "toolu_syn_edit", tool_input: editInput }, MC_T0);
  hook("PostToolUse", { tool_name: "Edit", tool_use_id: "toolu_syn_edit", tool_input: editInput, tool_response: {} }, MC_T0 + 1_000);
  const bash = { command: CHECK, description: "synthetic suite", run_in_background: true };
  hook("PreToolUse", { tool_name: "Bash", tool_use_id: "toolu_syn_bg", tool_input: bash }, MC_T0 + 60_000);
  const launched = { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bg_synthetic_1" };
  hook("PostToolUse", { tool_name: "Bash", tool_use_id: "toolu_syn_bg", tool_input: bash, tool_response: launched }, MC_T0 + 60_200);
  const row = db.prepare("SELECT status, workstream_id, args_redacted FROM exec_events WHERE kind = 'shell' AND session_id = 'ses_hook_bg'").get() as { status: string; workstream_id: string; args_redacted: string | null };
  assert.equal(row.status, "ok", "the launch itself is stored as ok");
  assert.match(row.args_redacted ?? "", /"run_in_background":true/);
  const s = { session_id: "ses_hook_bg", workstream_id: row.workstream_id, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code" };
  assert.deepEqual(evaluateGate(db, s, NOW), { kind: "unconfirmed", command: CHECK });
});

test("evaluateGate: files the check run writes itself (redirect, tee) do not move the cutoff past that run", () => {
  const db = gateDb();
  edit(db);
  const id = run(db, { target: `${CHECK} > results.json`, call_id: "toolu_syn_1#0" });
  edit(db, { target: "/synthetic/relay-refactor/results.json", call_id: "toolu_syn_1#1", tool_name: "Bash", ts: MC_T0 + 5 * MIN });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
  const tee = gateDb();
  edit(tee);
  const teeId = run(tee, { target: `set -o pipefail; ${CHECK} | tee report.xml`, call_id: "toolu_syn_2#0", ts: MC_T0 + 7 * MIN });
  edit(tee, { target: "/synthetic/relay-refactor/report.xml", call_id: "toolu_syn_2#1", tool_name: "Bash", ts: MC_T0 + 7 * MIN });
  assert.deepEqual(evaluateGate(tee, S, NOW), { kind: "pass", event_id: teeId, at: MC_T0 + 7 * MIN });
  // An edit by another tool call at that same moment still counts as a change after the run started.
  edit(tee, { target: "/synthetic/relay-refactor/src/relay.ts", call_id: "toolu_syn_3", ts: MC_T0 + 7 * MIN });
  assert.deepEqual(evaluateGate(tee, S, NOW), { kind: "missing", command: CHECK });
  // Coverage HTML inside a report folder is a report too.
  const cov = gateDb();
  edit(cov);
  const covId = run(cov, { target: `set -o pipefail; ${CHECK} | tee coverage/lcov-report/index.html`, call_id: "toolu_syn_4#0" });
  edit(cov, { target: "/synthetic/relay-refactor/coverage/lcov-report/index.html", call_id: "toolu_syn_4#1", tool_name: "Bash", ts: MC_T0 + 5 * MIN });
  assert.deepEqual(evaluateGate(cov, S, NOW), { kind: "pass", event_id: covId, at: MC_T0 + 5 * MIN });
});

test("evaluateGate: a source or config file the check's own call writes is a change after the run started", () => {
  const cases: [string, string][] = [
    [`set -o pipefail; ${CHECK} | tee src/relay.ts`, "/synthetic/relay-refactor/src/relay.ts"],
    [`set -o pipefail; ${CHECK} | sed 's/.*/export const relay = 1;/' > src/relay.ts`, "/synthetic/relay-refactor/src/relay.ts"],
    [`${CHECK} > src/relay.ts`, "/synthetic/relay-refactor/src/relay.ts"],
    [`set -o pipefail; ${CHECK} | tee package.json`, "/synthetic/relay-refactor/package.json"],
    [`set -o pipefail; ${CHECK} | tee public/index.html`, "/synthetic/relay-refactor/public/index.html"],
  ];
  for (const [target, file] of cases) {
    assert.equal(runMatches(verifyWords(CHECK), target), true, `the run itself matches: ${target}`);
    const db = gateDb();
    edit(db);
    run(db, { target, call_id: "toolu_syn_w#0" });
    edit(db, { target: file, call_id: "toolu_syn_w#1", tool_name: "Bash", ts: MC_T0 + 5 * MIN });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK }, target);
  }
});

test("evaluateGate: the same through the Claude Code hooks, where the run and the file it writes share one tool call", () => {
  const { db } = tmpDb();
  const cwd = "/synthetic/relay-refactor";
  const hook = (event: string, body: Record<string, unknown>, at: number): void => {
    const input = parseHookInput("claude", event, { session_id: "ses_hook_tee", cwd, ...body }, new Map());
    assert.ok(input);
    handleHook(db, null, input, at);
  };
  const editInput = { file_path: `${cwd}/src/relay.ts`, old_string: "a", new_string: "b" };
  hook("PreToolUse", { tool_name: "Edit", tool_use_id: "toolu_syn_e1", tool_input: editInput }, MC_T0);
  hook("PostToolUse", { tool_name: "Edit", tool_use_id: "toolu_syn_e1", tool_input: editInput, tool_response: {} }, MC_T0 + 1_000);
  const bash = { command: `set -o pipefail; ${CHECK} | tee src/relay.ts`, description: "synthetic suite" };
  hook("PreToolUse", { tool_name: "Bash", tool_use_id: "toolu_syn_t1", tool_input: bash }, MC_T0 + 60_000);
  const out = { stdout: "12 passing\n", stderr: "", interrupted: false, isImage: false };
  hook("PostToolUse", { tool_name: "Bash", tool_use_id: "toolu_syn_t1", tool_input: bash, tool_response: out }, MC_T0 + 90_000);
  const rows = db.prepare("SELECT kind, call_id, target, workstream_id FROM exec_events WHERE session_id = 'ses_hook_tee' AND call_id LIKE 'toolu_syn_t1#%' ORDER BY call_id").all() as { kind: string; call_id: string; target: string; workstream_id: string }[];
  assert.deepEqual(rows.map((r) => [r.kind, r.call_id]), [["shell", "toolu_syn_t1#0"], ["file_edit", "toolu_syn_t1#1"]], "the run and its write share the call");
  const s = { session_id: "ses_hook_tee", workstream_id: rows[0].workstream_id, mission_id: null, verify_cmd: CHECK, agent_id: null, harness: "claude-code" };
  assert.deepEqual(evaluateGate(db, s, NOW), { kind: "missing", command: CHECK });
});

test("evaluateGate: a started row whose terminal row never came stops counting as pending after 2 hours", () => {
  const db = gateDb();
  edit(db);
  run(db, { status: "started", ts: MC_T0 + 2 * MIN, duration_ms: null });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pending", command: CHECK });
  assert.deepEqual(evaluateGate(db, S, MC_T0 + 2 * MIN + 2 * 60 * MIN), { kind: "pending", command: CHECK }, "exactly 2 hours old");
  assert.deepEqual(evaluateGate(db, S, MC_T0 + 2 * MIN + 2 * 60 * MIN + 1), { kind: "missing", command: CHECK });
  assert.deepEqual(evaluateGate(db, S, MC_T0 + 30 * 24 * 60 * MIN), { kind: "missing", command: CHECK });
  // An older run after the same edit then decides, pass or fail.
  const older = gateDb();
  edit(older);
  const id = run(older, { ts: MC_T0 + MIN, duration_ms: 10_000 });
  run(older, { status: "started", ts: MC_T0 + 2 * MIN, duration_ms: null });
  assert.deepEqual(evaluateGate(older, S, NOW), { kind: "pending", command: CHECK });
  assert.deepEqual(evaluateGate(older, S, MC_T0 + 3 * 60 * MIN), { kind: "pass", event_id: id, at: MC_T0 + MIN });
  run(older, { status: "error", ts: MC_T0 + 90_000, duration_ms: 10_000, verify_tail: "1 failing" });
  assert.deepEqual(evaluateGate(older, S, MC_T0 + 3 * 60 * MIN), { kind: "fail", command: CHECK, tail: "1 failing", at: MC_T0 + 90_000 });
});

test("evaluateGate: runs are ordered by their stored time, not by the order they were recorded", () => {
  const db = gateDb();
  edit(db);
  const id = run(db, { status: "ok", ts: MC_T0 + 12 * MIN });
  // An older failing run recorded later (a transcript read after a hook) does not decide.
  run(db, { status: "error", ts: MC_T0 + 9 * MIN, verify_tail: "1 failing" });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 12 * MIN });
});

test("evaluateGate: a passing run behind hundreds of later commands in the workstream is still found", () => {
  const db = gateDb();
  edit(db);
  const id = run(db, { ts: MC_T0 + 5 * MIN });
  // More later rows than the gate reads (5 pages of 200): only the prefilter on the check's words keeps the pass in reach.
  const insert = db.prepare("INSERT INTO exec_events (ts, session_id, harness, workstream_id, kind, target, status, cmd_prefix, is_test, is_verify) VALUES (?, 'ses_gate_b', 'codex', ?, 'shell', ?, 'ok', 'git status', 0, 0)");
  db.exec("BEGIN");
  for (let i = 0; i < 1050; i++) insert.run(MC_T0 + 6 * MIN + i, WS, `git status --short synthetic-${i}`);
  db.exec("COMMIT");
  // Later runs that hold every word of the command but are not it (extra arguments) are read page by page.
  for (let i = 0; i < 450; i++) run(db, { session_id: "ses_gate_b", target: `${CHECK} --only-synthetic-${i}`, ts: MC_T0 + 10 * MIN + i });
  assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
});

// ---------------------------------------------------------------------------------------------------------------------
// Commands no run can be recognized as (verifyCmdProblem, the unmatchable verdict)

test("verifyCmdProblem names why a check command can never be recognized in a run, and accepts one that can", () => {
  for (const cmd of ["npm test", "./scripts/check.sh", "npm test | tail -5", "set -o pipefail; npm test | tail -5", "cd packages/api && npm test", "CI=1 npm test", "make check"]) {
    assert.equal(verifyCmdProblem(cmd), null, cmd);
  }
  const cases: [string, RegExp][] = [
    ["", /empty/],
    ["   ", /empty/],
    ["cd packages/api", /runs no check/],
    ["command -v npm", /runs no check/],
    ["npm test -- --token=synthetic", /secret/],
    ["npm test -- --password synthetic", /secret/],
    ["API_KEY=dummy npm test", /secret/],
    [`npm test -- ${"x".repeat(1100)}`, /1,024 bytes/],
    ["x".repeat(9000), /1,024 bytes/],
  ];
  for (const [cmd, why] of cases) {
    const got = verifyCmdProblem(cmd);
    assert.match(got ?? "", why, cmd.slice(0, 60));
    assert.ok(got && !/[\u2013\u2014]/.test(got), "plain text");
  }
  // Every one of these was matchable by no run: the stored run holds [REDACTED] or is cut.
  assert.equal(runMatches(verifyWords("npm test -- --token=synthetic"), cleanTarget("npm test -- --token=synthetic")), false);
});

test("evaluateGate: a mission command no run can match is unmatchable with its reason, not missing forever", () => {
  const db = gateDb();
  edit(db);
  const token = { ...S, verify_cmd: "npm test -- --token=synthetic" };
  run(db, { target: cleanTarget("npm test -- --token=synthetic"), ts: MC_T0 + 5 * MIN });
  const got = evaluateGate(db, token, NOW);
  assert.equal(got.kind, "unmatchable");
  assert.ok(got.kind === "unmatchable" && /secret/.test(got.reason) && got.command === "npm test -- --token=[REDACTED]");
  const long = evaluateGate(db, { ...S, verify_cmd: `npm test -- ${"x".repeat(1100)}` }, NOW);
  assert.ok(long.kind === "unmatchable" && /1,024 bytes/.test(long.reason));
  const setupOnly = evaluateGate(db, { ...S, verify_cmd: "cd packages/api" }, NOW);
  assert.ok(setupOnly.kind === "unmatchable" && /runs no check/.test(setupOnly.reason));
  // With no code edit there is nothing to check, so no verdict about the command either.
  assert.deepEqual(evaluateGate(gateDb(), token, NOW), { kind: "none" });
  // A secret only in a leading variable: a run without that variable is still recognized, so the gate goes on.
  const lead = gateDb();
  edit(lead);
  const id = run(lead, { target: "npm test", ts: MC_T0 + 5 * MIN });
  assert.deepEqual(evaluateGate(lead, { ...S, verify_cmd: "SKIP_AUTH=1 npm test" }, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the run's own tool arguments say (background launches, argument vectors, working folders)

test("evaluateGate: Cursor and Antigravity background launches are unconfirmed, whatever the key case", () => {
  const background = [
    { command: CHECK, is_background: true },
    { CommandLine: CHECK, Blocking: false },
    { CommandLine: CHECK, IsDaemon: true },
    { CommandLine: CHECK, blocking: "false" },
    { CommandLine: CHECK, WaitMsBeforeAsync: 500 },
    { command: CHECK, Run_In_Background: "true" },
  ];
  for (const args of background) {
    const db = gateDb();
    edit(db);
    run(db, { args_redacted: JSON.stringify(args) });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "unconfirmed", command: CHECK }, JSON.stringify(args));
  }
  for (const args of [{ command: CHECK, is_background: false }, { CommandLine: CHECK, Blocking: true, WaitMsBeforeAsync: 500 }, { CommandLine: CHECK, IsDaemon: false, WaitMsBeforeAsync: 0 }]) {
    const db = gateDb();
    edit(db);
    const id = run(db, { args_redacted: JSON.stringify(args) });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN }, JSON.stringify(args));
  }
});

test("evaluateGate: an argument vector that does not run its stored text is not a run of the check", () => {
  // normalize.ts stores the word after the first -c argument whatever comes before it, so these rows read as the check.
  const notRun = [
    ["true", "-c", CHECK],
    ["/synthetic/fake/bash", "-c", CHECK],
    ["env", "BASH_ENV=/synthetic/x", "bash", "-c", CHECK],
    ["bash", "--rcfile", "/synthetic/x", "-c", CHECK],
    ["bash", "-nc", CHECK],
    ["bash", "-c", CHECK, "extra"],
    ["node", "-e", "0", "-c", CHECK],
  ];
  for (const argv of notRun) {
    const db = gateDb();
    edit(db);
    run(db, { args_redacted: JSON.stringify({ command: argv, workdir: "/synthetic/relay-refactor" }) });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK }, JSON.stringify(argv));
  }
  for (const argv of [["bash", "-lc", CHECK], ["/bin/bash", "-c", CHECK], ["/usr/bin/zsh", "-c", CHECK], ["sh", "--norc", "-ec", CHECK], ["./scripts/check.sh"]]) {
    const db = gateDb();
    edit(db);
    const id = run(db, { args_redacted: JSON.stringify({ command: argv, workdir: "/synthetic/relay-refactor" }) });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN }, JSON.stringify(argv));
  }
});

test("evaluateGate: a working folder argument outside the run's repository is not a run of the check", () => {
  for (const args of [
    { command: ["bash", "-lc", CHECK], workdir: "/synthetic/fake" },
    { command: ["bash", "-lc", CHECK], workdir: "/synthetic/relay-refactor-other" },
    { command: CHECK, directory: "../other" },
    { CommandLine: CHECK, Cwd: "/synthetic/fake" },
    { command: CHECK, cwd: "~/synthetic" },
  ]) {
    const db = gateDb();
    edit(db);
    run(db, { args_redacted: JSON.stringify(args) });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK }, JSON.stringify(args));
  }
  for (const args of [
    { command: ["bash", "-lc", CHECK], workdir: "/synthetic/relay-refactor" },
    { command: ["bash", "-lc", CHECK], workdir: "/synthetic/relay-refactor/packages/relay/" },
    { command: CHECK, directory: "packages/relay" },
    { CommandLine: CHECK, Cwd: "/synthetic/relay-refactor" },
  ]) {
    const db = gateDb();
    edit(db);
    const id = run(db, { args_redacted: JSON.stringify(args) });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN }, JSON.stringify(args));
  }
  // A row with no repository root accepts no absolute working folder.
  const noRoot = gateDb();
  edit(noRoot);
  run(noRoot, { repo_root: null, args_redacted: JSON.stringify({ command: ["bash", "-lc", CHECK], workdir: "/synthetic/relay-refactor" }) });
  assert.deepEqual(evaluateGate(noRoot, S, NOW), { kind: "missing", command: CHECK });
});

test("evaluateGate: an extra cd in a stored run is judged against that row's repository", () => {
  const inside = gateDb();
  edit(inside);
  const id = run(inside, { target: `cd /synthetic/relay-refactor/packages/relay && ${CHECK}` });
  assert.deepEqual(evaluateGate(inside, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN });
  for (const target of [`cd /synthetic/fake && ${CHECK}`, `cd .. && ${CHECK}`, `cd ~ && ${CHECK}`, `exec cd sub && ${CHECK}`, `/synthetic/fake/check.sh`, `./other/check.sh`]) {
    const db = gateDb();
    edit(db);
    run(db, { target });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK }, target);
  }
});

test("isMissionVerify: the session's repository bounds an extra cd, and the call's arguments can rule a run out", () => {
  const { db } = missionDb("./scripts/check.sh");
  assert.equal(isMissionVerify(db, "ses_gate_a", "cd /synthetic/relay-refactor/sub && ./scripts/check.sh"), true);
  assert.equal(isMissionVerify(db, "ses_gate_a", "cd /synthetic/fake && ./scripts/check.sh"), false);
  assert.equal(isMissionVerify(db, "ses_gate_a", "/synthetic/fake/check.sh"), false);
  assert.equal(isMissionVerify(db, "ses_gate_a", CHECK, { command: ["bash", "-lc", CHECK] }), true);
  assert.equal(isMissionVerify(db, "ses_gate_a", CHECK, { command: ["true", "-c", CHECK] }), false);
  assert.equal(isMissionVerify(db, "ses_gate_a", CHECK, JSON.stringify({ command: ["true", "-c", CHECK] })), false, "stored form too");
  assert.equal(isMissionVerify(db, "ses_gate_a", CHECK, { command: CHECK, workdir: "/synthetic/fake" }), false);
  assert.equal(isMissionVerify(db, "ses_gate_a", CHECK, { command: CHECK, run_in_background: true }), true, "a background run is still the check; the gate marks it unconfirmed");
});

test("shellResponseBackgrounded reads a shell tool's response for a command that went on in the background", () => {
  for (const r of [
    { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bg_synthetic_1" },
    { stdout: "partial", backgroundTaskId: "bg_synthetic_2", backgroundedByUser: true },
    { backgroundedByUser: true },
    "Background command ID: synthetic-7",
    { output: "Command running in background with ID: synthetic-8" },
  ]) {
    assert.equal(shellResponseBackgrounded(r), true, JSON.stringify(r));
  }
  for (const r of [null, undefined, "", "12 passing", [], { stdout: "12 passing", stderr: "", interrupted: false }, { backgroundTaskId: "" }, { backgroundedByUser: false }, { output: "synthetic: Background command ID: inside text" }]) {
    assert.equal(shellResponseBackgrounded(r), false, JSON.stringify(r));
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Files the check's own call writes: report or code change

test("evaluateGate: a build, config, fixture or resource file the run's own call writes is a code change, whatever its type", () => {
  const changes: [string, string | null][] = [
    ["pom.xml", "sha256:synthetic-before"],
    ["pom.xml", "absent"],
    ["src/main/resources/data.csv", "sha256:synthetic-before"],
    ["test/fixtures/expected.json", "sha256:synthetic-before"],
    ["test/fixtures/expected.json", "absent"],
    ["src/config/settings.json", "absent"],
    ["src/__snapshots__/relay.test.ts.snap.json", "absent"],
    ["Relay.Service.csproj", null],
    ["appsettings.Development.json", "absent"],
    ["out.json", "sha256:synthetic-before"],
    ["out.json", null],
  ];
  for (const [rel, hash] of changes) {
    const db = gateDb();
    edit(db);
    run(db, { target: `set -o pipefail; ${CHECK} | tee ${rel}`, call_id: "toolu_syn_r#0" });
    edit(db, { target: `/synthetic/relay-refactor/${rel}`, call_id: "toolu_syn_r#1", tool_name: "Bash", ts: MC_T0 + 5 * MIN, file_hash_before: hash });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "missing", command: CHECK }, `${rel} (${hash})`);
  }
  const reports: [string, string | null][] = [
    ["out.json", "absent"],
    ["junit.xml", "sha256:synthetic-before"],
    ["test-results/results.xml", "sha256:synthetic-before"],
    ["coverage/coverage-final.json", "sha256:synthetic-before"],
    ["reports/relay.sarif", null],
    ["build/test-results/test/TEST-relay.xml", "sha256:synthetic-before"],
  ];
  for (const [rel, hash] of reports) {
    const db = gateDb();
    edit(db);
    const id = run(db, { target: `set -o pipefail; ${CHECK} | tee ${rel}`, call_id: "toolu_syn_r#0" });
    edit(db, { target: `/synthetic/relay-refactor/${rel}`, call_id: "toolu_syn_r#1", tool_name: "Bash", ts: MC_T0 + 5 * MIN, file_hash_before: hash });
    assert.deepEqual(evaluateGate(db, S, NOW), { kind: "pass", event_id: id, at: MC_T0 + 5 * MIN }, `${rel} (${hash})`);
  }
});

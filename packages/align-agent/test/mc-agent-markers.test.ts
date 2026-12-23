// The agent shell markers (PR 3 task 1, D3 amendment 5): agentMayRead treats every name in AGENT_ENV_MARKERS as an
// agent's shell, the list keeps the four names it had, and the tests' person runner (runCliAsPerson) removes every
// one of them, so a person check under a pseudo-terminal passes only with all of them gone. Runs dist/cli.js
// (npm run build first). Every value, id and folder in this file is SYNTHETIC.
import "./supervision/mc-support/no-network.ts";
import { mcChildEnv } from "./supervision/mc-support/no-network.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { AGENT_ENV_MARKERS, agentMayRead } from "../src/hooks/siblings.ts";
import { personPresentIn } from "../src/supervision/mc-person.ts";
import { CLI, makeEnv, runCli, runCliAsPerson, type TestEnv } from "./helpers.ts";

const OLD_MARKERS = ["CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID"];
const NEW_MARKERS = ["CURSOR_AGENT", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_PROJECT_ID", "AI_AGENT", "GEMINI_CLI", "OPENCODE"];
const PERSON_ONLY = /align approve can only be run by a person in their own terminal\./;
const NOT_ON = /Align has not been turned on here\./;
const posixOnly = { skip: process.platform === "win32" ? "script(1) gives the pseudo-terminal; there is none on Windows" : false };

/** A sandbox whose child env carries the test guard (D39). */
function guardedEnv(t: { after(fn: () => void): void }): TestEnv {
  const env = makeEnv();
  t.after(() => env.cleanup());
  env.env = mcChildEnv(env.env);
  return env;
}

test("the list is the four names agentMayRead had plus the seven new ones, and it cannot be changed", () => {
  for (const name of OLD_MARKERS) assert.ok(AGENT_ENV_MARKERS.includes(name), name);
  for (const name of NEW_MARKERS) assert.ok(AGENT_ENV_MARKERS.includes(name), name);
  assert.equal(AGENT_ENV_MARKERS.length, OLD_MARKERS.length + NEW_MARKERS.length);
  assert.equal(new Set(AGENT_ENV_MARKERS).size, AGENT_ENV_MARKERS.length);
  assert.ok(Object.isFrozen(AGENT_ENV_MARKERS));
});

test("each marker alone makes agentMayRead true at a terminal; none, or an empty value, leaves it false", () => {
  for (const name of AGENT_ENV_MARKERS) {
    assert.equal(agentMayRead(true, { [name]: "1" }), true, name);
    assert.equal(agentMayRead(true, { [name]: "" }), false, `${name} set to an empty value`);
  }
  assert.equal(agentMayRead(true, {}), false);
  assert.equal(agentMayRead(true, { PATH: "/usr/bin", HOME: "/synthetic/home" }), false);
  // Output that is not a terminal may always be read by an agent.
  assert.equal(agentMayRead(false, {}), true);
});

test("the Mission Control person check follows the same markers", () => {
  // At a terminal (stdin and stdout read as one for this test): a person with no marker, an agent with any one.
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  try {
    assert.equal(personPresentIn({}), true);
    assert.equal(personPresentIn({ PATH: "/usr/bin", HOME: "/synthetic/home" }), true);
    for (const name of AGENT_ENV_MARKERS) {
      assert.equal(personPresentIn({ [name]: "1" }), false, name);
      assert.equal(personPresentIn({ [name]: "" }), true, `${name} set to an empty value`);
    }
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
  // Without a terminal nobody is a person; an override is taken as given.
  process.stdout.isTTY = false;
  try {
    assert.equal(personPresentIn({}), false);
  } finally {
    process.stdout.isTTY = before.out;
  }
  assert.equal(personPresentIn({ CLAUDECODE: "1" }, true), true);
});

test("runCliAsPerson removes every marker: a person check passes with all of them set", posixOnly, async (t) => {
  const env = guardedEnv(t);
  const all = Object.fromEntries(AGENT_ENV_MARKERS.map((name) => [name, "synthetic"]));
  const person = await runCliAsPerson(env, ["approve", "rq_synthetic01"], all);
  assert.doesNotMatch(person.stdout, PERSON_ONLY, person.stdout);
  // It got past the person check to the next step, which stops because Align was never turned on in this sandbox.
  assert.match(person.stdout, NOT_ON, person.stdout);
  // Piped output is refused whatever the environment says.
  const piped = await runCli(env, ["approve", "rq_synthetic01"]);
  assert.equal(piped.code, 1);
  assert.match(piped.stderr, PERSON_ONLY);
});

/** The CLI under a pseudo-terminal like runCliAsPerson, but with the env exactly as given (markers kept). */
function runUnderTerminal(env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, CLI, ...args];
  const [file, scriptArgs] = process.platform === "darwin"
    ? ["script", ["-q", "/dev/null", ...command]]
    : ["script", ["-qec", command.map(quote).join(" "), "/dev/null"]];
  return new Promise((resolve) => {
    const p = spawn(file, scriptArgs, { env: mcChildEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", () => resolve(out.replaceAll("\r\n", "\n")));
  });
}

test("at a real terminal, each new marker alone is still refused as an agent", posixOnly, async (t) => {
  const env = guardedEnv(t);
  for (const name of NEW_MARKERS) {
    const out = await runUnderTerminal({ ...env.env, [name]: "1" }, ["approve", "rq_synthetic01"]);
    assert.match(out, PERSON_ONLY, `${name}: ${out}`);
  }
});

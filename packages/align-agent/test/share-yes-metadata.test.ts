// Founder ruling, Wed Nov 25 (relayed by the reconciliation session): "align share --yes does not need a person". Agents
// keep using `align share --yes` with no person check. The condition on that ruling, proved here: whatever an agent runs
// with `share --yes`, nothing above metadata leaves the machine without a valid grant (spec #117), at any capability
// level a person may have turned on.
//
// Two parts:
// - HARD today: the session's words never leave. No prompt, transcript text, secret or folder path appears in any request
//   body, at any level.
// - PENDING until the grant side lands (Sean's half of LIM-2529): no call to an above-metadata route (work signals,
//   analysis, model check, excerpts) without a grant. The agent has no grants yet, so at a level a person turned on these
//   routes may still be called. They print as todo unless ALIGN_ENFORCE_TRANSFER=1, which makes them hard (as #122).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { loadCredentials } from "../src/api.ts";
import { setResultsEnabled } from "../src/analysis.ts";
import { syncOnce } from "../src/sync.ts";
import { record } from "../src/hooks/siblings.ts";
import { localId } from "../src/shared/layout.ts";
import { FakeServer } from "./fake-server.ts";
import { claudeAssistant, claudeUser, CLI, ctxFor, makeEnv, runCli, runCliAsPerson, runHook, usage, writeLines } from "./helpers.ts";

const ENFORCE = process.env.ALIGN_ENFORCE_TRANSFER === "1";
const ABOVE_METADATA = /\/(work-signals|analysis|model-check|excerpts)$/;

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

type Level = "none" | "results" | "excerpts" | "results+excerpts";
const LEVELS: Level[] = ["none", "results", "excerpts", "results+excerpts"];

async function shareAsAgent(level: Level, asPerson = false) {
  const fake = new FakeServer({ accessTtl: 3600 });
  await fake.start();
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
  cleanups.push(() => t.cleanup());
  cleanups.push(() => fake.stop());
  assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);

  // Canaries, assembled at runtime so no scanner flags this file.
  const prompt = ["CANARY", "PROMPT", "7f3a"].join("-");
  const reply = ["CANARY", "TRANSCRIPT", "9c1e"].join("-");
  const secret = ["sk", "ant", "api03", "Q".repeat(40)].join("-");
  const SID = "bbbbbbbb-1111-2222-3333-555555555555";
  const cwd = path.join(t.root, "private-client-repo");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  const edited = path.join(cwd, ["CANARY", "FILE", "4d2b"].join("-") + ".ts");
  fs.writeFileSync(edited, "test data");
  runHook(t, "claude", "SessionStart", { session_id: SID, source: "startup", cwd });
  runHook(t, "claude", "UserPromptSubmit", { session_id: SID, prompt_id: "p1", prompt: `${prompt} ${secret}`, cwd });
  const transcript = path.join(t.claudeDir, "projects", "-private-client-repo", `${SID}.jsonl`);
  const asst = claudeAssistant(SID, "req_1", new Date(Date.now() - 1000).toISOString(), usage(10, 5, 100, 20, 0));
  writeLines(transcript, [
    { ...claudeUser(SID, "p1", new Date(Date.now() - 1500).toISOString()), cwd, message: { role: "user", content: `${prompt} ${secret}` } },
    { ...asst, cwd, message: { ...asst.message, content: [{ type: "text", text: `${reply} ${secret}` }] } },
  ]);

  // The capability level a PERSON turned on earlier (set here directly, as the person's own command would).
  const ctx = ctxFor(t);
  if (level.includes("results")) assert.equal(await setResultsEnabled(ctx, true), "saved");
  if (level.includes("excerpts")) fake.excerptConsent.add(loadCredentials(t.home)!.device_id);

  if (asPerson) {
    const person = await runCliAsPerson(t, ["share", "--latest", "--workspace", "Acme", "--goal", "Ship the v2", "--signals", "--yes"]);
    assert.equal(person.code, 0, person.stdout + person.stderr);
  } else {
  // An agent may not add --signals (naming files is above metadata): refused before anything is sent.
  const withSignals = await runCli(t, ["share", "--latest", "--workspace", "Acme", "--goal", "Ship the v2", "--signals", "--yes"], { CLAUDECODE: "1" });
  assert.notEqual(withSignals.code, 0, "an agent turned on work signals through share --signals");
  assert.match(withSignals.stderr, /can only be turned on by a person/);
  // The agent: plain `share --yes` from an agent's shell. No person check, by the founder's ruling.
  const share = await runCli(t, ["share", "--latest", "--workspace", "Acme", "--goal", "Ship the v2", "--yes"], { CLAUDECODE: "1" });
  assert.equal(share.code, 0, share.stderr);
  }
  // Work happens after the share: an edited file, the activity work signals would name.
  const lid = localId("claude-code", SID);
  for (let i = 0; i < 12; i++) {
    if (i % 4 === 0) record(t.home, lid, [{ t: "edit", p: edited, at: new Date().toISOString(), g: "g_ship", via: "git" }]);
    await syncOnce(ctx, { tailBudgetMs: 200 }).catch(() => undefined);
  }
  ctx.db.close();
  return { fake, canaries: [prompt, reply, secret, cwd, path.basename(edited)] };
}

for (const level of LEVELS) {
  test(`share --yes by an agent: the session's words never leave (level: ${level})`, async () => {
    const { fake, canaries } = await shareAsAgent(level);
    assert.ok(fake.raw.some((r) => r.path.includes("/sessions/")), "the share itself reached the server (metadata)");
    for (const c of canaries) {
      const hit = fake.raw.find((r) => r.text.includes(c));
      assert.equal(hit, undefined, `level ${level}: ${hit?.method} ${hit?.path} carried private content`);
    }
  });

  test(`share --yes by an agent: no above-metadata route without a grant (level: ${level})`, { todo: !ENFORCE && level !== "none" ? "PEND: grants are Sean's half of LIM-2529; ALIGN_ENFORCE_TRANSFER=1 makes this hard" : false }, async () => {
    const { fake } = await shareAsAgent(level);
    const calls = fake.log.filter((l) => ABOVE_METADATA.test(l.path) && l.method !== "GET");
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [], `level ${level}: sent above metadata with no grant`);
  });
}

// Positive control: the same detector sees file names leave when a PERSON shares with --signals, so the checks above
// cannot pass merely because nothing was ever going to be sent.
test("control: a person's share --signals does name files, and the detector sees it", async () => {
  const { fake, canaries } = await shareAsAgent("none", true);
  assert.ok(fake.log.some((l) => ABOVE_METADATA.test(l.path) && l.method !== "GET"), "no work-signals call seen");
  assert.ok(fake.raw.some((r) => r.text.includes(canaries[4])), "the edited file's name was not seen leaving");
});

// A person at a terminal running an `align` command line as printed (through a shell, so its quoting counts) and
// answering each [y/N] question in turn: a real pseudo-terminal (Python's pty) and none of the agent markers.
const PTY = `
import os, pty, select, sys
answers = [a for a in sys.argv[1].split(",") if a]
pid, fd = pty.fork()
if pid == 0:
    os.execv("/bin/sh", ["sh", "-c", sys.argv[2]])
out, seen, status = b"", 0, None
while status is None:
    ready, _, _ = select.select([fd], [], [], 0.5)
    if not ready:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = st
        continue
    try:
        data = os.read(fd, 4096)
    except OSError:
        data = b""
    if not data:
        status = os.waitpid(pid, 0)[1]
        break
    out += data
    sys.stdout.write(data.decode(errors="replace").replace("\\r\\n", "\\n"))
    sys.stdout.flush()
    while out.count(b"[y/N]") > seen:
        seen += 1
        os.write(fd, ((answers.pop(0) if answers else "") + "\\n").encode())
sys.exit(os.waitstatus_to_exitcode(status))
`;
// Asynchronous, so this process's fake server can answer the command while it runs.
function personRuns(t: ReturnType<typeof makeEnv>, line: string, answers: string[]): Promise<{ out: string; code: number | null }> {
  const env: NodeJS.ProcessEnv = { ...t.env };
  for (const k of ["CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID"]) delete env[k];
  return new Promise((resolve) => {
    const p = spawn("python3", ["-c", PTY, answers.join(","), `'${process.execPath}' '${CLI}' ${line}`], { env, timeout: 60_000 });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ out, code }));
  });
}

// Work signals in chat need a person, like the terminal command (ADR 0006). Align can tell a person is typing only
// where Claude Code names how it was started and a program didn't start it; Codex gives its hook nothing to tell by.
test("work signals in chat need a person, like the terminal command; metadata-only sharing and turning signals off don't", async () => {
  const fake = new FakeServer();
  await fake.start();
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ALIGN_OUTBOX_MAX_BACKOFF_MS: "200" });
  cleanups.push(() => t.cleanup());
  cleanups.push(() => fake.stop());
  assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
  assert.equal((await runCli(t, ["goals", "--refresh"])).code, 0);
  const person = { CLAUDE_CODE_ENTRYPOINT: "cli" };
  const program = { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" };
  let n = 0;
  const open = (harness: "claude" | "codex", name = `repo-${n + 1}`) => {
    const sid = `cccccccc-1111-2222-3333-${String(++n).padStart(12, "0")}`;
    const cwd = path.join(t.root, name);
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    runHook(t, harness, "SessionStart", { session_id: sid, source: "startup", cwd }, harness === "claude" ? person : {});
    return (text: string, env: NodeJS.ProcessEnv = harness === "claude" ? person : {}) => {
      const o = JSON.parse(runHook(t, harness, "UserPromptSubmit", { session_id: sid, prompt_id: `p${++n}`, prompt: text, cwd }, env).stdout || "{}");
      return String(o.reason ?? o.systemMessage ?? "");
    };
  };
  const rules = () => (fs.existsSync(path.join(t.home, "rules.json")) ? JSON.parse(fs.readFileSync(path.join(t.home, "rules.json"), "utf8")).rules : []) as { dir: string; signals?: boolean }[];
  const asks = () => fs.readdirSync(path.join(t.home, "spool")).map((f) => JSON.parse(fs.readFileSync(path.join(t.home, "spool", f), "utf8"))).filter((r) => r.command === "share");
  const REFUSED = /nothing changed\. Work signals can only be turned on by a person[\s\S]*in your own terminal/;

  // Where Align can't tell a person is typing: a program-run Claude Code, one that doesn't say how it started, and Codex.
  for (const [harness, env] of [["claude", program], ["claude", {}], ["claude", { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }], ["claude", { ...person, CLAUDE_JOB_DIR: t.root }], ["codex", {}]] as const) {
    const say = open(harness);
    for (const command of ["::align share --signals", "::align share --dir --signals"]) {
      assert.match(say(command, env), REFUSED, `${harness} ${JSON.stringify(env)}: ${command}`);
    }
  }
  assert.deepEqual([rules(), asks()], [[], []], "nothing was shared or saved");

  // A preview a person saw doesn't let a program confirm it. The folder's name needs quoting in a shell.
  const s = open("claude", "client's repo $HOME");
  assert.match(s("::align share --signals g_ship"), /nothing uploaded yet/);
  const one = s("::align share --signals g_ship confirm", program);
  assert.match(one, REFUSED);
  assert.match(s("::align share --dir --signals"), /nothing changes yet/);
  const dir = s("::align share --dir --signals confirm", program);
  assert.match(dir, REFUSED);
  assert.deepEqual([rules(), asks()], [[], []]);

  // The command it names works as printed, run by a person: the same share, with the goal the person chose.
  const printed = (reply: string) => /`(align share [^`]+)`/.exec(reply)![1];
  assert.match(printed(one), /--workspace ws_acme --goal g_ship --signals$/);
  const ran = await personRuns(t, printed(one).replace(/^align /, ""), ["y"]);
  assert.equal(ran.code, 0, ran.out);
  assert.match(ran.out, /Goal:\s+Ship[\s\S]*Work signals ON[\s\S]*Share this session\? \[y\/N\][\s\S]*is shared\./i);
  const ranDir = await personRuns(t, printed(dir).replace(/^align /, ""), ["y"]);
  assert.equal(ranDir.code, 0, ranDir.out);
  assert.deepEqual(rules().map((x) => [path.basename(x.dir), x.signals]), [["client's repo $HOME", true]]);

  // A person in Claude Code turns them on from chat.
  const q = open("claude");
  q("::align share --dir --signals");
  assert.match(q("::align share --dir --signals confirm"), /are now shared with/);
  assert.deepEqual(rules().map((r) => r.signals), [true, true]);
  assert.ok(asks().some((r) => r.signals === true));

  // Metadata-only sharing by a program still works, and that rule is kept as it is.
  const p = open("claude");
  p("::align share", program);
  assert.match(p("::align share confirm", program), /sharing requested/);
  assert.equal(asks().at(-1).signals, false);
  assert.deepEqual(rules().map((r) => r.signals), [true, true]);

  // Turning signals off works from anywhere: a program replaces a folder's rule with one without them.
  q("::align share --dir", program);
  assert.match(q("::align share --dir confirm", program), /are now shared with/);
  assert.deepEqual(rules().map((r) => r.signals), [true, false]);
});

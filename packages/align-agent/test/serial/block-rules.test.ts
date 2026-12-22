// What each hook does with a tool call when the Align service gives no usable answer about it: slow, off, or a reply
// that cannot be read. Where a block rule could cover the call it is not run, inside the hook's deadline; everywhere
// else nothing changes. Runs on its own, because it times the hooks.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { startDaemon } from "../../src/supervision/daemon.ts";
import { refreshBlockRecord, removeBlockRecord, writeBlockRecord } from "../../src/supervision/engine/block-record.ts";
import { addGuardrail, removeGuardrail, type AddGuardrailInput } from "../../src/supervision/engine/guardrails.ts";
import { ingestEvent } from "../../src/supervision/engine/ingest.ts";
import { blockRecordFile } from "../../src/supervision/block-rules.ts";
import { PKG } from "../helpers.ts";
import { createObservationPlugin } from "../../dist/supervision/opencode-plugin.js";

const SESSION = "block-rule-session";
const UNCHECKED = /could not check it/;
const root = fs.mkdtempSync("/tmp/align-block-");
const local = path.join(root, ".align-local");
const socket = path.join(local, "supervise.sock");
const repo = path.join(root, "work", "repo");
const other = path.join(root, "work", "other");
const plain = path.join(root, "plain", "project");
/** A linked worktree of `repo`, in a folder beside it. */
const linked = path.join(root, "work", "linked");
const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, ALIGN_HOME: path.join(root, ".align"), ALIGN_SUPERVISION_HOME: local, ALIGN_NO_AUTOSTART: "1" };
let db: Db;
let server: http.Server | null = null;
let asked = 0;

interface Answer { denied: string | null; ms: number }
type Run = (cwd: string, session?: string) => Promise<Answer>;

function child(args: string[], input: string | null, extra: NodeJS.ProcessEnv = {}): Promise<{ out: string; code: number | null; ms: number }> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(process.execPath, args.map((a) => (a.startsWith("dist/") ? path.join(PKG, a) : a)), { env: { ...env, ...extra }, cwd: root, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (c) => (out += c));
    p.on("close", (code) => resolve({ out, code, ms: performance.now() - t0 }));
    if (input !== null) p.stdin.end(input);
  });
}

/** The reason in any harness's refusal, or null when the call may run. */
function refusal(out: string): string | null {
  const o = out.trim() ? JSON.parse(out) : {};
  if (o.hookSpecificOutput?.permissionDecision === "deny") return o.hookSpecificOutput.permissionDecisionReason;
  if (o.permission === "deny") return o.agent_message;
  return o.decision === "deny" ? o.reason : null;
}

const hook = (args: string[], body: (cwd: string, session: string) => object): Run => async (cwd, session = SESSION) => {
  const r = await child(args, JSON.stringify(body(cwd, session)));
  assert.equal(r.code, 0);
  return { denied: refusal(r.out), ms: r.ms };
};
const command = { command: "git push" };
const snake = (cwd: string, session: string) => ({ session_id: session, cwd, tool_name: "Bash", tool_input: command, tool_use_id: "call" });

const CLIENTS: Record<string, Run> = {
  "Claude Code": hook(["dist/hook.js", "claude", "PreToolUse", "--post-tool-use"], snake),
  Codex: hook(["dist/hook.js", "codex", "PreToolUse"], snake),
  Cursor: hook(["dist/hook.js", "cursor", "beforeShellExecution"], (cwd, session) => ({ conversation_id: session, cwd, ...command })),
  "Gemini CLI": hook(["dist/hook.js", "gemini-cli", "BeforeTool"], (cwd, session) => ({ session_id: session, cwd, tool_name: "run_shell_command", tool_input: command })),
  Antigravity: hook(["dist/hook.js", "antigravity", "PreToolUse"], (cwd, session) => ({ conversationId: session, workspacePaths: [cwd], toolCall: { name: "run_command", args: command } })),
  "Antigravity, observed": hook(["dist/supervision/hook.js", "antigravity", "PreToolUse", "--observe", local], (cwd, session) => ({ conversationId: session, workspacePaths: [cwd], toolCall: { name: "run_command", args: command } })),
  OpenCode: async (cwd, session = SESSION) => {
    const plugin = await createObservationPlugin(local)({ directory: cwd, client: {} });
    const t0 = performance.now();
    try {
      await plugin["tool.execute.before"]({ tool: "bash", sessionID: session, callID: "call" }, { args: command });
      return { denied: null, ms: performance.now() - t0 };
    } catch (err) {
      return { denied: (err as Error).message, ms: performance.now() - t0 };
    }
  },
  "a custom adapter": hook(["dist/cli.js", "supervise", "adapter-hook", "fixture", "Before"], snake),
};

const says = (body: string, ms = 0) => (_req: http.IncomingMessage, res: http.ServerResponse) => void setTimeout(() => res.end(body), ms);
const CHECKED = JSON.stringify({ stdout: "", stderr: "", exit_code: 0, guardrails_checked: true });

async function serve(handler: http.RequestListener): Promise<void> {
  await stop();
  server = http.createServer((req, res) => { asked++; req.resume().on("end", () => handler(req, res)); });
  server.listen(socket);
  await once(server, "listening");
  fs.chmodSync(socket, 0o600);
}
async function stop(): Promise<void> {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
}
function rules(...list: Partial<AddGuardrailInput>[]): void {
  db.exec("DELETE FROM guardrails");
  for (const r of list) addGuardrail(db, { scope: "session", target_id: SESSION, enforcement: "block", rule_type: "deny_git_push", ...r } as AddGuardrailInput);
  writeBlockRecord(db, local);
}

const BUSY = "machine too busy to get an answer inside the hook's deadline";
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
/** A run the service answered in time, in up to three tries. Null when none was and starting Node alone is slow here. */
async function answered(run: () => Promise<Answer>): Promise<Answer | null> {
  const bare: number[] = [];
  for (let i = 0; ; i++) {
    const r = await run();
    if (!UNCHECKED.test(r.denied ?? "")) return r;
    bare.push((await child(["-e", "0"], "")).ms);
    if (i === 2) return median(bare) > 160 ? null : r;
  }
}

before(() => {
  for (const dir of [path.join(repo, ".git"), path.join(other, ".git"), path.join(repo, "src"), path.join(plain, "deep")]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [repo, other]) fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const gitDir = path.join(repo, ".git", "worktrees", "linked");
  for (const dir of [gitDir, linked]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/side\n");
  fs.writeFileSync(path.join(gitDir, "commondir"), "../..\n");
  fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${gitDir}\n`);
  fs.mkdirSync(path.join(local, "adapters"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(local, "adapters", "fixture.json"), JSON.stringify({ id: "fixture", hooks: { events: { Before: "pre_tool" }, field_map: {} } }));
  db = openDb(path.join(local, "align.db"));
});
beforeEach(async () => { await stop(); asked = 0; });
after(async () => { await stop(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

for (const [name, run] of Object.entries(CLIENTS)) {
  describe(name, () => {
    test("a call a block rule could cover is not run without an answer", async () => {
      rules({});
      assert.match((await run(repo)).denied ?? "", UNCHECKED, "service off");
      const replies: [string, http.RequestListener][] = [
        ["never answers", () => undefined],
        ["not JSON", says("not JSON")],
        ["empty", says("")],
        ["an error status", (_req, res) => void res.writeHead(500).end("{}")],
        ["cut off", (_req, res) => { res.writeHead(200, { "content-length": "500" }); res.write("{"); setTimeout(() => res.destroy(), 5); }],
        ["an allowance that does not say the rules were checked", says(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }))],
      ];
      for (const [label, reply] of replies) {
        await serve(reply);
        assert.match((await run(repo)).denied ?? "", UNCHECKED, label);
      }
    });

    test("an answer slower than the usual wait still counts", async (t) => {
      rules({});
      await serve(says(CHECKED, 100));
      const answer = await answered(() => run(repo));
      if (!answer) return t.skip(BUSY);
      assert.equal(answer.denied, null);
      assert.ok(asked > 0);
    });

    test("nothing changes without guardrails, with a rule that only warns, or for another session", async () => {
      for (const set of [() => { rules(); removeBlockRecord(local); }, () => rules(), () => rules({ enforcement: "observe" }), () => rules({ target_id: "someone-else" })]) {
        await stop();
        set();
        assert.equal((await run(repo)).denied, null, "service off");
        await serve(() => undefined);
        assert.equal((await run(repo)).denied, null, "never answers");
      }
    });

    test("a repository rule covers that repository only", async () => {
      rules({ scope: "repo", target_id: repo });
      assert.match((await run(path.join(repo, "src"))).denied ?? "", UNCHECKED);
      assert.equal((await run(other)).denied, null);
    });

    test("and its linked worktrees, and a command that acts on it from elsewhere", async () => {
      rules({ scope: "repo", target_id: repo });
      assert.match((await run(linked)).denied ?? "", UNCHECKED, "a worktree");
      try {
        for (const there of [`cd ${repo} && git push`, `git -C ${linked} push`, `cat ${repo}/a`]) {
          command.command = there;
          assert.match((await run(other)).denied ?? "", UNCHECKED, there);
        }
        command.command = `cd ${plain} && git push`;
        assert.equal((await run(other)).denied, null, command.command);
      } finally {
        command.command = "git push";
      }
    });
  });
}

describe("the record of block rules", () => {
  const claude = CLIENTS["Claude Code"];
  test("a workstream rule covers its folder, folders under it, and a session that has since moved", async () => {
    rules({ scope: "workstream", target_id: "repo@main" });
    assert.match((await claude(repo)).denied ?? "", UNCHECKED);
    assert.equal((await claude(other)).denied, null);
    rules({ scope: "workstream", target_id: "project@nogit" });
    assert.match((await claude(path.join(plain, "deep"))).denied ?? "", UNCHECKED);
    const now = Date.now();
    ingestEvent(db, { ts: now, session_id: "moved", harness: "claude-code", cwd: repo, kind: "file_read", target: "a", status: "ok" }, now);
    rules({ scope: "repo", target_id: repo });
    assert.match((await claude(root, "moved")).denied ?? "", UNCHECKED);
    assert.equal((await claude(root, "never-there")).denied, null);
  });

  test("a record that cannot be read counts as a rule that could apply", async () => {
    fs.writeFileSync(blockRecordFile(local), "{");
    assert.match((await claude(other)).denied ?? "", UNCHECKED);
    await serve(says(CHECKED));
    assert.equal((await claude(other)).denied, null);
  });

  test("adding and removing a rule updates it only where guardrails are on", () => {
    rules();
    const added = addGuardrail(db, { scope: "session", target_id: SESSION, enforcement: "block", rule_type: "deny_git_push" });
    refreshBlockRecord(db, local);
    assert.deepEqual(JSON.parse(fs.readFileSync(blockRecordFile(local), "utf8")).sessions, [SESSION]);
    assert.equal(fs.statSync(blockRecordFile(local)).mode & 0o777, 0o600);
    removeGuardrail(db, added.guardrail_id);
    refreshBlockRecord(db, local);
    assert.deepEqual(JSON.parse(fs.readFileSync(blockRecordFile(local), "utf8")).sessions, []);
    removeBlockRecord(local);
    refreshBlockRecord(db, local);
    assert.equal(fs.existsSync(blockRecordFile(local)), false);
  });

  test("the service keeps it while guardrails are on, through a stop, and drops it when started without them", async (t) => {
    rules({});
    removeBlockRecord(local);
    const options = { home: local, env, workers: false, privateSocket: true, wake: null };
    const on = await startDaemon({ ...options, guardrails: true });
    const add = (rule: object) => child(["dist/cli.js", "supervise", "guardrail", "add", JSON.stringify(rule)], "");
    try {
      for (const [name, run] of Object.entries(CLIENTS)) {
        const answer = await answered(() => run(repo));
        if (answer) assert.match(answer.denied ?? "", /Align guardrail/, name);
        else t.diagnostic(`${name}: ${BUSY}`);
      }
      for (const [name, run] of Object.entries(CLIENTS)) assert.equal((await run(repo, "someone-else")).denied, null, name);
      assert.equal((await add({ scope: "session", target_id: "added-later", enforcement: "block", rule_type: "deny_git_push" })).code, 0);
    } finally {
      await on.close();
    }
    assert.match((await claude(other, "added-later")).denied ?? "", UNCHECKED);
    await (await startDaemon(options)).close();
    assert.equal(fs.existsSync(blockRecordFile(local)), false);
    assert.equal((await claude(other, "added-later")).denied, null);
  });
});

test("the whole hook stays inside its deadline when the service never answers", async (t) => {
  rules({});
  await serve(() => undefined);
  const bare: number[] = [], timed: number[] = [];
  for (let i = 0; i < 5; i++) {
    bare.push((await child(["-e", "0"], "")).ms);
    const r = await CLIENTS["Claude Code"](repo);
    assert.match(r.denied ?? "", UNCHECKED);
    timed.push(r.ms);
  }
  t.diagnostic(`hook ${median(timed).toFixed(0)} ms, bare Node ${median(bare).toFixed(0)} ms`);
  if (median(bare) > 160) return t.skip("machine too busy to time the hook");
  // The deadline runs inside the process, so starting Node comes on top of it.
  assert.ok(median(timed) < 300 + 2 * median(bare), `${median(timed)} ms`);
});

test("a long record and a long command leave the hook inside its deadline", async (t) => {
  rules({ scope: "repo", target_id: repo });
  const record = JSON.parse(fs.readFileSync(blockRecordFile(local), "utf8"));
  record.sessions = Array.from({ length: 20_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  record.repos = [...Array.from({ length: 50 }, (_, i) => path.join(root, "work", `gone-${i}`)), repo];
  fs.writeFileSync(blockRecordFile(local), JSON.stringify(record));
  await serve(() => undefined);
  const input = (text: string) => JSON.stringify({ ...snake(other, "not-listed"), tool_input: { command: text } });
  const long = "echo some words here; ".repeat(3000);
  const bare: number[] = [], covered: number[] = [], free: number[] = [];
  for (let i = 0; i < 5; i++) {
    bare.push((await child(["-e", "0"], "")).ms);
    const hit = await child(["dist/hook.js", "claude", "PreToolUse"], input(`${long} cd ${repo} && git push`));
    assert.match(refusal(hit.out) ?? "", UNCHECKED);
    covered.push(hit.ms);
    const miss = await child(["dist/hook.js", "claude", "PreToolUse"], input(`${long} git push`));
    assert.equal(refusal(miss.out), null);
    free.push(miss.ms);
  }
  t.diagnostic(`20,000 sessions, 51 repositories, a 66 KB command: covered ${median(covered).toFixed(0)} ms, not covered ${median(free).toFixed(0)} ms, bare Node ${median(bare).toFixed(0)} ms`);
  if (median(bare) > 160) return t.skip("machine too busy to time the hook");
  assert.ok(median(covered) < 300 + 2 * median(bare), `${median(covered)} ms`);
});

test("a hook that fails before its input is read does not run a call a rule could cover", async () => {
  rules({});
  const stalled = await Promise.race([child(["dist/hook.js", "claude", "PreToolUse"], null), new Promise<never>((_, no) => setTimeout(() => no(new Error("the hook did not finish")), 5000).unref())]);
  assert.match(refusal(stalled.out) ?? "", UNCHECKED);
  rules();
  assert.equal(refusal((await child(["dist/hook.js", "claude", "PreToolUse"], "{")).out), null);
});

test("the reason names the Node version when Node is too old for Align to check", async () => {
  rules({});
  const old = path.join(root, "old-node.mjs");
  fs.writeFileSync(old, 'Object.defineProperty(process.versions, "node", { value: "22.0.0" });\n');
  // The oldest ones have no node:sqlite either. The hook runs there; the align command does not start.
  const noSqlite = path.join(root, "no-sqlite.mjs");
  fs.writeFileSync(noSqlite, `import { registerHooks } from "node:module";
import "./old-node.mjs";
registerHooks({ resolve(name, context, next) { if (name === "node:sqlite") throw new Error("no node:sqlite"); return next(name, context); } });
`);
  const extra = { ALIGN_ALLOW_UNSUPPORTED_NODE: "" };
  const runs = [["dist/hook.js", "claude", "PreToolUse"], ["dist/cli.js", "supervise", "adapter-hook", "fixture", "Before"], ["dist/cli.js", "supervise", "adapter-hook", "fixture", "Before", "--home", local]];
  for (const args of runs) {
    const said = refusal((await child(["--import", args[0] === "dist/hook.js" ? noSqlite : old, ...args], JSON.stringify(snake(repo, SESSION)), extra)).out) ?? "";
    assert.match(said, UNCHECKED);
    assert.match(said, /Align needs Node 24 or later.*Install Node 24 or later/);
  }
  rules();
  assert.equal(refusal((await child(["--import", old, ...runs[0]], JSON.stringify(snake(repo, SESSION)), extra)).out), null);
  assert.equal((await child(["--import", old, ...runs[1]], "{}", extra)).out, "");
});

test("a custom adapter's call that is too large or not JSON is refused only where a block rule could apply", async () => {
  const args = ["dist/cli.js", "supervise", "adapter-hook", "fixture", "Before"];
  for (const input of [JSON.stringify({ ...snake(repo, SESSION), pad: "x".repeat(4 * 1024 * 1024) }), "{", "[]"]) {
    rules({});
    assert.match(refusal((await child(args, input)).out) ?? "", UNCHECKED);
    rules();
    const r = await child(args, input);
    assert.deepEqual([r.out, r.code], ["", 1]);
  }
});

test("a call that names no session is checked by folder while the service is running", async (t) => {
  rules();
  const on = await startDaemon({ home: local, env, workers: false, privateSocket: true, wake: null, guardrails: true });
  const run = (body: object) => answered(async () => ({ denied: refusal((await child(["dist/cli.js", "supervise", "adapter-hook", "fixture", "Before"], JSON.stringify(body))).out), ms: 0 }));
  const call = (cwd: string) => ({ cwd, tool_name: "Bash", tool_input: command });
  const ask = async (body: object, expected: RegExp | null, label: string) => {
    const r = await run(body);
    if (!r) return t.diagnostic(`${label}: ${BUSY}`);
    if (expected) assert.match(r.denied ?? "", expected, label);
    else assert.equal(r.denied, null, label);
  };
  try {
    ingestEvent(db, { ts: Date.now(), session_id: "claude-session", harness: "claude-code", kind: "control", status: "ok", cwd: other }, Date.now());
    ingestEvent(db, { ts: Date.now(), session_id: "fixture-session", harness: "fixture", kind: "control", status: "ok", cwd: other }, Date.now());
    await ask(call(repo), null, "no block rule");
    rules({ scope: "repo", target_id: repo });
    await ask(call(path.join(repo, "src")), /Align guardrail/, "a repository rule, in the repository");
    await ask({ ...call(repo), tool_input: { command: "ls" } }, null, "a repository rule, an action it allows");
    await ask(call(other), null, "a repository rule, elsewhere");
    rules({ scope: "workstream", target_id: "project@nogit" });
    await ask(call(path.join(plain, "deep")), /Align guardrail/, "a workstream rule, in a folder under it");
    rules({ target_id: "claude-session" });
    await ask(call(repo), null, "a rule on another app's session");
    rules({ target_id: "fixture-session" });
    await ask(call(repo), /did not say which session/, "a rule on a session of this app");
    rules({ target_id: "fixture-session", enforcement: "observe" });
    await ask(call(repo), null, "a rule that only warns");
  } finally {
    await on.close();
  }
});

test("uninstall works after the service was killed, and refuses while it runs", async () => {
  const home = fs.mkdtempSync("/tmp/align-br-"), socket = path.join(home, "supervise.sock"), file = blockRecordFile(home);
  const extra = { ALIGN_SUPERVISION_HOME: home, ALIGN_NO_SERVICE: "1" };
  const uninstall = () => child(["dist/cli.js", "supervise", "uninstall"], "", extra);
  const listener = spawn(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1], () => console.log('up'))", socket], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await once(listener.stdout, "data");
    fs.writeFileSync(file, "{}");
    assert.notEqual((await uninstall()).code, 0);
    assert.equal(fs.existsSync(file), true);
    listener.kill("SIGKILL");
    await once(listener, "exit");
    assert.equal(fs.existsSync(socket), true, "the socket file is left behind");
    assert.equal((await uninstall()).code, 0);
    assert.equal(fs.existsSync(file), false);
  } finally {
    listener.kill("SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("uninstall turns block rules off with a broken database and nothing installed", async () => {
  const home = path.join(root, "broken"), file = blockRecordFile(home);
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, "align.db"), "not a database");
  fs.writeFileSync(file, "{}");
  const extra = { ALIGN_SUPERVISION_HOME: home, ALIGN_NO_SERVICE: "1" };
  const args = ["dist/hook.js", "claude", "PreToolUse"];
  assert.match(refusal((await child(args, JSON.stringify(snake(repo, SESSION)), extra)).out) ?? "", /align supervise uninstall/);
  assert.equal((await child(["dist/cli.js", "supervise", "uninstall"], "", extra)).code, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(refusal((await child(args, JSON.stringify(snake(repo, SESSION)), extra)).out), null);
  assert.equal(fs.readFileSync(path.join(home, "align.db"), "utf8"), "not a database");
});

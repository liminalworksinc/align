// The first minutes in a terminal: what `align login` and `align install` say comes next, what a mistyped goal or
// workspace answers, `align goals` reading the server first, a computer without the coding apps, and an address that is
// not an Align server.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, describe, test } from "node:test";
import { saveCredentials, loadCredentials } from "../src/api.ts";
import { FakeServer } from "./fake-server.ts";
import { CLI, makeEnv, runCli, waitFor, type TestEnv } from "./helpers.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const ID = "g_phc6qkpzh2zjej5n3sjc245p";
/** A PATH without the coding apps this computer may have. */
const BARE = "/usr/bin:/bin";

async function world(o: { login?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const fake = new FakeServer();
  await fake.start();
  cleanups.push(() => fake.stop());
  const t = makeEnv({ ALIGN_SERVER: fake.url, ALIGN_DEVICE_POLL_SCALE_MS: "10", ...o.env });
  cleanups.push(() => t.cleanup());
  if (o.login !== false) assert.equal((await runCli(t, ["login", "--name", "Test Mac"])).code, 0);
  return { fake, t };
}

const project = (t: TestEnv, name = "shop") => {
  const dir = path.join(t.root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const addGoal = (fake: FakeServer, id: string, title: string, ws = "ws_acme") => fake.goals.get(ws)!.push(fake.goal(id, title, 1, true));
const share = (t: TestEnv, goal: string, ...more: string[]) => runCli(t, ["share", "--dir", project(t), "--workspace", "Acme", "--goal", goal, ...more]);
/** The words a shell hands to `align` for `line`. */
const words = (line: string): string[] =>
  spawnSync("/bin/sh", ["-c", `align() { printf '%s\\n' "$@"; }\n${line}`], { encoding: "utf8" }).stdout.trimEnd().split("\n");

describe("align goals", () => {
  test("lists a goal made in the browser a moment ago, with an id that can be used", async () => {
    const { fake, t } = await world();
    addGoal(fake, ID, "Made in the browser");
    const r = await runCli(t, ["goals"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Acme$/m, "a list the server just gave has no age");
    const id = /(g_\S+) .*Made in the browser/.exec(r.stdout)?.[1];
    assert.equal(id, ID);
    assert.match((await share(t, id!, "--yes")).stdout, /^Goal: {6}Made in the browser \(v1\)$/m);
  });

  test("without the server it shows the saved list, says so and why, and does not wait long", async () => {
    const { fake, t } = await world();
    const saved = async (why: RegExp) => {
      const t0 = Date.now();
      const r = await runCli(t, ["goals"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^Acme \(saved .+\)$/m);
      assert.match(r.stdout, /Ship the v2 onboarding flow/);
      assert.match(r.stderr, why);
      return Date.now() - t0;
    };
    let release = () => {};
    fake.holdCalls = { match: () => true, release: new Promise<void>((r) => (release = r)) };
    assert.ok((await saved(/^align: could not reach the Align server at \S+ \(no answer within \d s\), so these are the goals saved on this computer\.$/m)) < 12_000);
    release();
    fake.holdCalls = null;
    fake.failCalls = () => true;
    await saved(/^align: the Align server answered HTTP 503 unavailable, so these are the goals saved on this computer\.$/m);
    fake.failCalls = null;
    fake.setOffline(true);
    await saved(/^align: could not reach the Align server at \S+ \(.+\), so these are the goals saved on this computer\.$/m);
    assert.equal((await runCli(t, ["goals", "--refresh"])).code, 1, "--refresh is for the server's list or nothing");
    saveCredentials(t.home, { ...loadCredentials(t.home)!, signed_out: true });
    await saved(/^align: this computer is signed out of Align \(`align login` connects it\), so these are the goals saved on this computer\.$/m);
  });

  test("a goal that is not saved here is looked up once more when the server did not answer the first time", async () => {
    const { fake, t } = await world();
    addGoal(fake, ID, "Made in the browser");
    let refused = 0;
    fake.failCalls = (_m, p) => p.endsWith("/goals") && ++refused === 1;
    const r = await share(t, "Made in the browser", "--yes");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(refused, 2);
    fake.failCalls = (_m, p) => p.endsWith("/goals");
    const no = await share(t, "Never made", "--yes");
    assert.equal(no.code, 2);
    assert.match(no.stderr, /^align: no goal matches "Never made" in Acme\./);
    assert.match(no.stderr, /^These are the goals saved on this computer: the Align server answered HTTP 503 unavailable\.$/m);
  });
});

describe("names that are missing or mistyped", () => {
  test("a mistyped goal answers with the closest ones and a command that works as it is", async () => {
    const { fake, t } = await world();
    for (let i = 0; i < 5; i++) addGoal(fake, `g_more${i}`, `Another plan ${i}`);
    const r = await share(t, "Ship the v2 onbording");
    assert.equal(r.code, 2);
    const lines = r.stderr.trim().split("\n");
    assert.equal(lines[0], 'align: no goal matches "Ship the v2 onbording" in Acme. You can choose:');
    assert.equal(lines[1], '  "Ship the v2 onboarding flow"');
    assert.equal(lines.length, 8, "five of the seven, how many more there are, and the command");
    assert.equal(lines[6], "  and 2 more");
    assert.doesNotMatch(r.stderr, /Someone else's private plan/, "only goals this person's sessions can work toward");
    assert.equal(lines[7], 'For example: align share --dir --workspace "Acme" --goal "Ship the v2 onboarding flow"');
    assert.match((await runCli(t, [...words(lines[7].replace("For example: align", "align")), "--yes"], {})).stdout, /^Goal: {6}Ship the v2 onboarding flow \(v1\)$/m);
  });

  test("a goal or a workspace that was left out is asked for with the names there are", async () => {
    const { fake, t } = await world();
    addGoal(fake, ID, "Made in the browser");
    const none = await runCli(t, ["share", "--dir", project(t)]);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /^align: say which goal in Acme the sessions work toward\. You can choose:\n {2}"Made in the browser"\n {2}"Cut hook latency"\n {2}"Ship the v2 onboarding flow"\nFor example: align share --dir --workspace "Acme" --goal "Made in the browser"$/m);
    fake.workspaces.push({ id: "ws_side", name: "Side Co", role: "member", teams: [] });
    fake.goals.set("ws_side", [fake.goal("g_side", "Side quest tooling", 1, true)]);
    assert.equal((await runCli(t, ["goals"])).code, 0);
    const two = await runCli(t, ["share", "--dir", project(t), "--goal", "it's $HOME"]);
    assert.equal(two.code, 2);
    assert.match(two.stderr, /^align: say which workspace\. This computer can use:\n {2}"Acme"\n {2}"Side Co"$/m);
    assert.deepEqual(words(/^For example: (align .+)$/m.exec(two.stderr)![1]), ["share", "--dir", "--workspace", "Acme", "--goal", "it's $HOME"]);
    const both = await runCli(t, ["share", "--dir", project(t)]);
    assert.match(both.stderr, /"Side Co"\nFor example: align share --dir --workspace "Acme" --goal "<title>"$/m);
    const wrong = await runCli(t, ["share", "--dir", project(t), "--workspace", "Sied Co", "--goal", "none"]);
    assert.match(wrong.stderr, /^align: unknown workspace "Sied Co"\. This computer can use:\n {2}"Side Co"\n {2}"Acme"\nFor example: --workspace "Side Co"$/m);
  });

  test("a name the shell or Align would read as something else is given by its id", async () => {
    const { fake, t } = await world();
    const odd = ['Say "hello" first', "Reach $1M", "Use `make`", "Ship it!", "back\\slash", "-dash first", "None", "Ship the v2 onboarding flow", "two  spaces", "bell\u0007rings"];
    odd.forEach((title, i) => addGoal(fake, `g_odd${i}`, title));
    addGoal(fake, "g_plain", "Ann's plan, 50% done");
    for (const [i, title] of odd.entries()) {
      const { stderr } = await share(t, `${title} zz`);
      const said = words(/^For example: (align .+)$/m.exec(stderr)![1]);
      assert.equal(said.at(-1), `g_odd${i}`, stderr);
      assert.doesNotMatch(stderr.split("\n").slice(1).join("\n"), /\u0007/);
    }
    assert.equal(words(/^For example: (align .+)$/m.exec((await share(t, "Ann's plan, 60%")).stderr)![1]).at(-1), "Ann's plan, 50% done");
  });
});

describe("what comes next", () => {
  test("login names align install, install names the folder to share, and a shared folder ends it", async () => {
    const { fake, t } = await world({ login: false, env: { PATH: BARE } });
    addGoal(fake, ID, "Ship the public beta");
    const login = await runCli(t, ["login", "--name", "Test Mac"]);
    assert.match(login.stdout, /^Connected\. Next: `align install` adds Align to the coding apps on this computer\.\n$/m);
    const next = [
      "Next, in the folder of a project you work on:",
      '  align share --dir --workspace "Acme" --goal "Ship the public beta"',
      "It shows what is sent, then asks. Until a folder is shared, your agents get nothing from Align.",
      "",
    ].join("\n");
    const install = await runCli(t, ["install"]);
    assert.equal(install.code, 0, install.stderr);
    assert.ok(install.stdout.endsWith(next), install.stdout);
    const again = await runCli(t, ["login"]);
    assert.ok(again.stdout.endsWith(`Connected.\n${next}`), again.stdout);
    assert.equal((await runCli(t, [...words(next.split("\n")[1]), project(t), "--yes"])).code, 0);
    assert.doesNotMatch((await runCli(t, ["install"])).stdout, /Next/);
  });

  test("a folder shared before `align install` says what is still missing", async () => {
    const { t } = await world();
    const missing = /^No new session is shared until you run `align install`: it adds Align to the coding apps on this computer\.$/m;
    assert.match((await share(t, "Ship the v2 onboarding flow", "--yes")).stdout, missing);
    assert.equal((await runCli(t, ["install"])).code, 0);
    const after = await share(t, "Ship the v2 onboarding flow", "--yes");
    assert.match(after.stdout, /^New sessions in .+ will be shared with Acme/m);
    assert.doesNotMatch(after.stdout, missing);
  });

  test("without a goal, and signed out, the next step is that one", async () => {
    const { fake, t } = await world({ login: false });
    assert.match((await runCli(t, ["install"])).stdout, /^Next: connect this computer to Align with `align login --server <address>`, the address your browser shows for Align\.\n$/m);
    fake.goals.set("ws_acme", []);
    const login = await runCli(t, ["login"]);
    assert.ok(login.stdout.endsWith(`Connected.\nNext: set a goal at ${fake.url}/app, then share a project folder toward it with \`align share --dir\`. Until a folder is shared, your agents get nothing from Align.\n`), login.stdout);
  });
});

describe("a computer without the coding apps", () => {
  test("install writes the hooks and says which app is not there; status says it too", async () => {
    const { t } = await world({ login: false, env: { PATH: BARE } });
    fs.rmSync(t.claudeDir, { recursive: true });
    fs.rmSync(t.codexHome, { recursive: true });
    const none = await runCli(t, ["install"]);
    assert.equal(none.code, 0, none.stderr);
    const both = /^Claude Code and Codex were not found on this computer\. The hooks are in place and start working once they are installed\.$/m;
    assert.match(none.stdout, both);
    assert.doesNotMatch(none.stdout, /Restart running/);
    assert.match((await runCli(t, ["status"])).stdout, /^ {2}Hooks: .*; Claude Code and Codex not found on this computer$/m);
    assert.match((await runCli(t, ["install"])).stdout, both, "Align's own files are not taken for the app");
    const bin = path.join(t.root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const one = await runCli(t, ["install"], { PATH: `${bin}:${BARE}` });
    assert.match(one.stdout, /^Codex was not found on this computer\. The hooks are in place and start working once it is installed\.$/m);
    assert.match(one.stdout, /Restart running Claude Code/);
    fs.writeFileSync(path.join(t.codexHome, "config.toml"), "");
    const found = await runCli(t, ["install"], { PATH: `${bin}:${BARE}` });
    assert.doesNotMatch(found.stdout, /not found/);
    assert.doesNotMatch((await runCli(t, ["status"], { PATH: `${bin}:${BARE}` })).stdout, /not found/);
  });
});

describe("align start", () => {
  test("after Ctrl+C it ends once the web app has stopped, and says nothing went wrong", async () => {
    const { t } = await world({ login: false });
    const app = project(t, "align-app");
    fs.mkdirSync(path.join(app, "scripts"));
    fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "align" }));
    fs.writeFileSync(
      path.join(app, "scripts", "quickstart.mjs"),
      `import fs from "node:fs";
      process.on("SIGINT", () => setTimeout(() => { fs.writeFileSync("stopped", ""); process.exit(0); }, 500));
      setInterval(() => {}, 1000);
      fs.writeFileSync("started", "");`,
    );
    // In a process group of its own, which gets the signal as the one in front of a terminal does.
    const p = spawn(process.execPath, [CLI, "start"], { env: { ...t.env, ALIGN_APP_DIR: app }, stdio: "ignore", detached: true });
    const ended = new Promise<[number | null, boolean]>((r) => p.on("exit", (code) => r([code, fs.existsSync(path.join(app, "stopped"))])));
    await waitFor(() => fs.existsSync(path.join(app, "started")), 20_000, "the web app's start");
    process.kill(-p.pid!, "SIGINT");
    assert.deepEqual(await ended, [0, true]);
  });
});

describe("plain words", () => {
  test("a code that ran out names the server to connect to again", async () => {
    const { fake, t } = await world({ login: false });
    fake.holdNextPairing = true;
    const login = runCli(t, ["login", "--server", fake.url], { ALIGN_SERVER: "" });
    await waitFor(() => fake.heldPairing !== null, 20_000, "the pairing");
    fake.pending.clear();
    const r = await login;
    assert.equal(r.code, 1);
    assert.equal(r.stderr.trim(), `align: the code expired; run \`align login --server ${fake.url}\` again`);
  });

  test("an address that answers but is not an Align server is said to be that", async () => {
    const page = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Hello</h1>"));
    await new Promise<void>((r) => page.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => void page.close(() => r())));
    const at = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
    const { t } = await world({ login: false });
    const r = await runCli(t, ["login", "--server", at]);
    assert.equal(r.code, 2);
    assert.equal(r.stderr.trim(), `align: ${at} did not answer as an Align server does (HTTP 200). Pass the address your browser shows for Align, for example \`align login --server http://127.0.0.1:3100\` when it runs on this computer.`);
  });

  test("the preview of a folder share names what is sent without Align's own terms", async () => {
    const { t } = await world();
    const { stdout } = await share(t, "Ship the v2 onboarding flow");
    assert.match(stdout, /^Sent for each session: the coding app, a hash of the repository, when it started, and which goal it counted toward and when\.$/m);
    assert.match(stdout, /^For each model request: the model, its token counts, how it is billed and its estimated list cost\.$/m);
    assert.match(stdout, /^Never sent: prompts, responses, tool input or output, paths, branch names\.$/m);
    assert.doesNotMatch(stdout, /harness|keyed repo|epoch|basis/);
  });
});

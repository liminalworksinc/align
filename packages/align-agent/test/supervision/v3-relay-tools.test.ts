// Requests between people as two coding apps meet them: through the MCP server's request handler, with two complete
// v3 runtimes (two synthetic people), software approval keys and an in-process stand-in for the Align server.
// Acceptance check 6, replies, pause, and the draft branch. Nothing here reaches a network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, afterEach, test } from "node:test";
import { openDb as openPairedAgentDb } from "../../src/db.ts";
import { setRule } from "../../src/shared/rules.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import { review } from "../../src/supervision/v3/ask.ts";
import { v3Command } from "../../src/supervision/v3/cli.ts";
import {
  draftTarget, hostRelay, openPairedRelay, pairing, readRelayLink, removeRelayLink, sessionWorkspaces, sharedWorkspace, writeRelayLink,
} from "../../src/supervision/v3/relay-host.ts";
import type { RelayWire } from "../../src/supervision/v3/relay-client.ts";
import type { RelayLink } from "../../src/supervision/v3/relay-host.ts";
import { repoIdentity } from "../../src/supervision/v3/snapshot.ts";
import { inbox, MAX_DRAFTS_PER_DAY, noteOnRequest, personArg, pollOnce, setDraftBranch, startPoller, turnOn } from "../../src/supervision/v3/relay.ts";
import type { InboxEntry, Poller, Relay } from "../../src/supervision/v3/relay.ts";
import { pause } from "../../src/supervision/v3/runtime.ts";
import { setV3RelayForTests, setV3RuntimeForTests } from "../../src/supervision/v3/tools.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { endPause, lateReply, makeStack, scratchDir, stopStacks, syntheticRepo, textReply, toolReply } from "./v3-support/stack.ts";
import type { Stack } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-relay-tools-");
const savedSwitch = process.env.ALIGN_V3;
const pollers: Poller[] = [];
afterEach(async () => {
  for (const poller of pollers.splice(0)) { poller.stop(); await poller.done; }
  setV3RuntimeForTests(null);
  setV3RelayForTests(undefined);
  if (savedSwitch === undefined) delete process.env.ALIGN_V3; else process.env.ALIGN_V3 = savedSwitch;
});
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

const WS = "ws_team";
const SERVER = "https://align.test";
const TOOLS = ["align_review", "align_change", "align_undo", "align_wait", "align_receipt"];

/** A synthetic paired agent home: the two files the daemon reads to learn who this computer is signed in as. */
function pairedHome(user: { id: string; name: string; email: string }, device: string): RelayLink {
  const home = fs.mkdtempSync(path.join(scratch, "paired-"));
  fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({
    server_url: SERVER, device_id: device, access_token: null, access_expires_at: null, refresh_token: "synthetic-refresh-token", user,
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, "me.json"), JSON.stringify({
    user, device: { id: device, name: "Synthetic Mac" }, workspaces: [{ id: WS, name: "Team", role: "member" }], default_workspace: WS,
  }), { mode: 0o600 });
  return { workspaceHome: home };
}

/** Share a folder with a workspace as `align share` does it there: the paired agent's folder rule. */
function share(link: RelayLink, dir: string, workspace = WS, name = "Team"): void {
  setRule(link.workspaceHome, { dir, workspace_id: workspace, workspace_name: name, goal_id: null, goal_title: null });
}
const folderIn = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(scratch, prefix)));

type Call = (name: string, args?: object) => Promise<Record<string, any>>;
interface Person {
  readonly s: Stack; readonly relay: Relay; readonly link: RelayLink;
  /** A folder this person shares with the workspace. The session behind `call` works there. */
  readonly folder: string;
  /** One tool call from this person's coding app, as the installed daemon serves it. */
  readonly call: Call;
  /** Another session of the same coding app, working in `from`. Null is a client that reports no folder. */
  session(from: string | null): Promise<Call>;
  list(): Promise<string[]>;
  readonly calls: { n: number };
}

async function twoPeople(options: { boRunner?: boolean } = {}): Promise<{ server: FakeRelayServer; ann: Person; bo: Person }> {
  process.env.ALIGN_V3 = "1";
  const server = new FakeRelayServer(() => Date.now());
  const people = [
    { id: "u_ann", name: "Ann Lee", email: "ann@example.invalid", device: "d_ann", client: "antigravity-client", runner: false },
    { id: "u_bo", name: "Bo Chen", email: "bo@example.invalid", device: "d_bo", client: "claude-code", runner: options.boRunner === true },
  ];
  for (const p of people) server.addUser(p.id, p.name, p.email);
  server.addWorkspace(WS, "Team", people.map(p => p.id));
  const made: Person[] = [];
  for (const p of people) {
    server.addDevice(p.device, p.id, [WS]);
    const s = await makeStack(scratch, { localRunner: p.runner });
    const link = pairedHome({ id: p.id, name: p.name, email: p.email }, p.device);
    const folder = folderIn("shared-");
    share(link, folder);
    const relay = openPairedRelay(s.rt, link, {}, server.wire(p.device));
    assert.ok(relay, "a signed-in computer has a relay");
    // What `align v3 on` does, then the owner confirms the key in a browser.
    const asked = await turnOn(relay);
    if (!asked.registered) server.browser(p.id).confirmKey(asked.code);
    const db = openDb(path.join(fs.mkdtempSync(path.join(scratch, "agent-")), "align.db"));
    const as = (): void => { setV3RuntimeForTests(s.rt); setV3RelayForTests(relay); };
    as();
    const calls = { n: 0 };
    const open = async (from: string | null): Promise<{ id: string; call: Call }> => {
      as();
      const opened = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: p.client, version: "1" } } });
      const id = opened.newSession!;
      return {
        id,
        call: async (name, args = {}) => {
          as();
          calls.n++;
          const { response } = await handleRpc(db, null, id, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, Date.now(), "supervisor", null, true, from);
          const result = (response as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> } }).result;
          assert.equal(result.isError, undefined, result.content[0].text);
          return result.structuredContent ?? {};
        },
      };
    };
    const { id: session, call } = await open(folder);
    made.push({
      s, relay, link, folder, calls, call,
      session: async from => (await open(from)).call,
      list: async () => {
        as();
        const { response } = await handleRpc(db, null, session, { jsonrpc: "2.0", id: 3, method: "tools/list" }, Date.now(), "supervisor", null, true);
        return (response as { result: { tools: { name: string }[] } }).result.tools.map(t => t.name);
      },
    });
  }
  return { server, ann: made[0], bo: made[1] };
}

/** Both computers poll in turn until neither has anything left to do. Windows are answered by the scripted helper. */
async function settle(a: Person, b: Person): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const one = await pollOnce(a.relay);
    const two = await pollOnce(b.relay);
    if (one.changed + two.changed + one.uploaded + two.uploaded + one.claimed + two.claimed === 0) return;
  }
}

test("acceptance 6: after both people said yes once, a request shows up in the other person's next tool result with no window", async () => {
  const { ann, bo } = await twoPeople();

  // The first request: one window on each side, each on that person's own computer.
  const first = await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Can you look at the retry loop in sync.ts?" });
  assert.equal(first.status, "done");
  assert.equal(first.first_use, true);
  assert.equal(ann.s.helper.calls.length, 1, "one window for the sender, the first time");
  await settle(ann, bo);
  assert.equal(bo.s.helper.calls.length, 1, "one window for the recipient, the first time");
  const seen = await bo.call("align_receipt");
  assert.equal(seen.requests_for_you.length, 1);
  assert.equal(seen.requests_for_you[0].from, "Ann Lee (ann@example.invalid)");
  assert.match(seen.requests_for_you[0].text, /^<untrusted-text source="request from Ann Lee \(ann@example\.invalid\)">Can you look at the retry loop in sync\.ts\?<\/untrusted-text>$/);
  assert.equal((await bo.call("align_receipt")).requests_for_you, undefined, "a request is shown once");

  // Both rules stand. From here each computer just polls, as the daemon does.
  pollers.push(startPoller(ann.relay, { waitSeconds: 1, idleMs: 100 }), startPoller(bo.relay, { waitSeconds: 1, idleMs: 100 }));
  const windows = ann.s.helper.calls.length + bo.s.helper.calls.length;
  const sentAt = performance.now();
  const callsBefore = ann.calls.n;
  const second = await ann.call("align_send", { to: "Bo Chen", action: "review", body: "Please review the backoff change on my branch.", summary: "Review the backoff change" });
  assert.equal(second.first_use, false);
  assert.equal(ann.calls.n - callsBefore, 1, "one tool call to send");

  let arrived: Record<string, any> | undefined;
  while (!arrived && performance.now() - sentAt < 10_000) {
    const next = await bo.call("align_receipt");
    arrived = next.requests_for_you?.[0];
    if (!arrived) await new Promise(resolve => setTimeout(resolve, 50));
  }
  const seconds = (performance.now() - sentAt) / 1000;
  assert.ok(arrived, "the request reached the other person's next tool result within 10 seconds");
  console.log(`request visible to the other person after ${seconds.toFixed(2)} s`);
  assert.equal(arrived.action, "review");
  assert.match(arrived.text, /Please review the backoff change on my branch\./);
  assert.equal(ann.s.helper.calls.length + bo.s.helper.calls.length, windows, "zero windows on either side");

  // A reply is a request going the other way, tied to the one it answers. Bo has never sent to Ann, so Bo gets the
  // one window for sending to her, and Ann the one for receiving from him.
  const reply = await bo.call("align_send", { reply_to: arrived.request_id, action: "message", body: "Reviewed. The backoff cap looks right." });
  assert.equal(reply.status, "done");
  let answer: Record<string, any> | undefined;
  const repliedAt = performance.now();
  while (!answer && performance.now() - repliedAt < 10_000) {
    answer = (await ann.call("align_receipt")).requests_for_you?.[0];
    if (!answer) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(answer, "the reply reached the sender");
  assert.equal(answer.from, "Bo Chen (bo@example.invalid)");
  assert.match(answer.text, /Reviewed\. The backoff cap looks right\./);

  const box = await ann.call("align_inbox");
  assert.equal(box.status, "done");
  assert.equal(box.sent.length, 2);
  assert.equal(box.received.length, 1);
  const read = await ann.call("align_inbox", { request_id: answer.request_id });
  assert.match(read.request.text, /Reviewed\. The backoff cap looks right\./);
});

test("the two tools are listed only where requests are set up, and say what to do where they are not", async () => {
  const { ann } = await twoPeople();
  assert.deepEqual((await ann.list()).filter(name => name.startsWith("align_") && [...TOOLS, "align_send", "align_inbox"].includes(name)),
    [...TOOLS, "align_send", "align_inbox"]);

  setV3RelayForTests(null); // this computer is not signed in, or `align v3 on` has not set requests up
  process.env.ALIGN_V3 = "1";
  setV3RuntimeForTests(ann.s.rt);
  const db = openDb(path.join(fs.mkdtempSync(path.join(scratch, "agent-")), "align.db"));
  const { response } = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 3, method: "tools/list" }, Date.now(), "supervisor", null, true);
  const names = (response as { result: { tools: { name: string }[] } }).result.tools.map(t => t.name);
  assert.ok(!names.includes("align_send") && !names.includes("align_inbox"));
  const called = await handleRpc(db, null, null, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "align_send", arguments: { to: "x", action: "message", body: "hi" } } }, Date.now(), "supervisor", null, true);
  const out = (called.response as { result: { structuredContent: Record<string, string> } }).result.structuredContent;
  assert.equal(out.code, "relay_unavailable");
  assert.match(out.next, /align login.*align on/);
});

test("pause stops sending at once and nothing new reaches the server", async () => {
  const { server, ann, bo } = await twoPeople();
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "First." });
  await settle(ann, bo);
  const before = server.handoffs.length;

  pause(ann.s.rt.cfg, { ...process.env, ALIGN_HOME: path.dirname(ann.s.home) });
  const refused = await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "While paused." });
  assert.equal(refused.status, "refused");
  assert.equal(refused.code, "paused");
  assert.equal(server.handoffs.length, before, "no request was proposed while paused");
  await pollOnce(ann.relay);
  assert.equal(server.accounts.get(`${WS}|u_ann`)!.held, true, "the pause holds this person's requests on the server too");

  endPause(ann.s.rt.cfg);
  await pollOnce(ann.relay);
  assert.equal(server.accounts.get(`${WS}|u_ann`)!.held, false);
  assert.equal((await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "After resume." })).status, "done");
});

test("who this computer is signed in as comes from the paired agent's own folder, and a link is only a path", async () => {
  const link = pairedHome({ id: "u_ann", name: "Ann Lee", email: "ann@example.invalid" }, "d_ann");
  assert.deepEqual(pairing(link.workspaceHome), { deviceId: "d_ann", server: SERVER, person: "ann@example.invalid", user: "u_ann", workspaces: [{ id: WS, name: "Team" }], defaultWorkspace: WS });
  const s = await makeStack(scratch);
  assert.equal(readRelayLink(s.home), null);
  writeRelayLink(s.home, link);
  assert.deepEqual(readRelayLink(s.home), link);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(s.home, "relay.json"), "utf8"))), ["workspaceHome"], "no credential is copied");
  removeRelayLink(s.home);
  assert.equal(readRelayLink(s.home), null);

  // Signed out, or never paired: no relay, and no server call.
  fs.writeFileSync(path.join(link.workspaceHome, "credentials.json"), JSON.stringify({ server_url: SERVER, device_id: "d_ann", access_token: null, access_expires_at: null, refresh_token: null, user: null, signed_out: true }));
  assert.equal(pairing(link.workspaceHome), null);
  assert.equal(openPairedRelay(s.rt, link), null);
  assert.equal(pairing(path.join(scratch, "nowhere")), null);
});

/** The `align` command line on one person's computer, with their approval key, their sign-in and the service running. Not `present`: run by an agent. */
function terminalOf(who: Person, wire: RelayWire, present = true, service: () => object | null = () => ({})): (...argv: string[]) => Promise<{ code: number; text: string }> {
  writeRelayLink(who.s.home, who.link);
  return async (...argv) => {
    const text: string[] = [], line = (one: string): void => { text.push(one); };
    const code = await v3Command(argv, { ...process.env, ALIGN_HOME: path.dirname(who.s.home), ALIGN_OPENAI_MODEL: who.s.rt.cfg.destination.model }, {
      helper: who.s.helper, transport: who.s.transport, health: async () => service(), workspaceHome: who.link.workspaceHome, relayWire: wire, out: line, err: line, personPresent: present,
    });
    return { code, text: text.join("\n") };
  };
}

test("`align inbox <id>` prints a request's text to the person at the terminal, and to nobody else", async () => {
  const { server, ann, bo } = await twoPeople();
  const terminal = terminalOf(bo, server.wire("d_bo")), agent = terminalOf(bo, server.wire("d_bo"), false);
  bo.s.helper.script("cancel");
  const body = "Can you look at the retry loop?\nIt prints \u001b[31m429\u001b[0m and spins.";
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body, summary: "About the retry loop" });
  await settle(ann, bo);
  const id = inbox(bo.relay)[0].request_id;

  // Not approved yet: the text is still with the sender, and the summary is all there is.
  const early = await terminal("inbox", id);
  assert.equal(early.code, 1);
  assert.match(early.text, /^align: A message from Ann Lee \(ann@example\.invalid\) in Team \[ws_team\]\. Its text is not on this computer\. Waiting for your approval\./);
  assert.match(early.text, /Its text comes here after you approve it\. Its summary says: About the retry loop$/);

  assert.equal((await terminal("approve", id)).code, 0);
  await settle(ann, bo);
  const read = await terminal("inbox", id);
  assert.equal(read.code, 0, read.text);
  assert.equal(read.text, `A message from Ann Lee (ann@example.invalid) in Team [ws_team], ${Buffer.byteLength(body)} bytes. Received. Not shown in it: 2 invisible or control characters.\n` +
    "Summary: About the retry loop\n\nCan you look at the retry loop?\nIt prints [31m429[0m and spins.", "with nothing in it that a terminal would obey");
  assert.equal(JSON.parse((await terminal("inbox", id, "--json")).text).text, body);
  assert.equal((await bo.call("align_receipt")).requests_for_you.length, 1, "and the coding app still gets it");

  // The listing shows a person what each request is about, and an agent only that there is one.
  assert.match((await terminal("inbox")).text, /message from Ann Lee \(ann@example\.invalid\) in Team \[ws_team\] {2}\d+ bytes {2}Received\.\n {6}About the retry loop\n/);
  const listed = await agent("inbox");
  assert.match(listed.text, /message from Ann Lee \(ann@example\.invalid\) in Team/);
  assert.doesNotMatch(listed.text, /retry loop/);
  const refused = await agent("inbox", id);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /can only be run by a person in their own terminal\./);
  assert.doesNotMatch(refused.text, /retry loop/);

  // The sender reads back what they sent the same way.
  const sent = await terminalOf(ann, server.wire("d_ann"))("inbox", (await ann.call("align_inbox")).sent[0].request_id);
  assert.match(sent.text, /^A message to Bo Chen \(bo@example\.invalid\) in Team \[ws_team\], \d+ bytes\. Delivered to their computer\. Not shown in it: 2 invisible or control characters\.\n/);
  assert.match(sent.text, /Can you look at the retry loop\?/);
  assert.equal((await terminal("inbox", "rq_unknown")).text, "align: There is no request with that id on this computer. Run `align inbox` to list them.");
});

test("`align inbox` says that nothing new is fetched while the service is stopped or Align is paused", async () => {
  const { server, ann, bo } = await twoPeople();
  let running = false;
  const terminal = terminalOf(bo, server.wire("d_bo"), true, () => running ? {} : null);
  const stopped = "Align is not running on this computer, so nothing new is fetched. Start it with `align supervise up` and leave it running.";
  bo.s.helper.script("cancel", "once");
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Can you look at the retry loop?", summary: "About the retry loop" });

  // It is on the server and no service has asked for it, so nobody can say that nothing was sent.
  const { id } = server.handoffs[0]!;
  const empty = await terminal("inbox");
  assert.match(empty.text, new RegExp(`^${stopped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\nNo request has reached this computer\\.\n`));
  assert.equal(JSON.parse((await terminal("inbox", "--json")).text).fetching, false);
  assert.equal((await terminal("inbox", id)).text, `align: There is no request with that id on this computer. ${stopped}`);

  await settle(ann, bo);
  const waiting = await terminal("inbox", id);
  assert.ok(waiting.text.endsWith(`Its text comes here after you approve it. ${stopped} Its summary says: About the retry loop`), waiting.text);
  const approved = await terminal("approve", id);
  assert.equal(approved.code, 0, approved.text);
  assert.equal(approved.text, `${id}: Accepted. Waiting for their computer to deliver it.\n${stopped}`);

  running = true;
  assert.match((await terminal("inbox")).text, /^Sent to you:\n/);
  assert.equal(JSON.parse((await terminal("inbox", "--json")).text).fetching, true);
  pause(bo.s.rt.cfg, { PATH: "" });
  assert.match((await terminal("inbox")).text, /^Align is paused, so nothing new is fetched\. Run `align resume` to go on\.\nSent to you:\n/);
});

const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
/** Send one change request from Ann to Bo and wait for the note on it that says what became of the draft. */
async function noteAfter(ann: Person, bo: Relay, body: string, settled: RegExp): Promise<string> {
  const changes = (): InboxEntry[] => inbox(bo).filter(entry => entry.action === "change");
  const known = new Set(changes().map(entry => entry.request_id));
  const sent = await ann.call("align_send", { to: "bo@example.invalid", action: "change", body });
  assert.equal(sent.status, "done");
  return noteOf(ann, () => changes().find(entry => !known.has(entry.request_id)), settled);
}
/** Wait until the note on one request says what `settled` looks for, while both computers keep working. */
async function noteOf(ann: Person, entry: () => InboxEntry | undefined, settled: RegExp): Promise<string> {
  let note = "";
  const started = performance.now();
  while ((note.startsWith("Waiting for its draft.") || !settled.test(note)) && performance.now() - started < 30_000) {
    await pollOnce(ann.relay);
    await new Promise(resolve => setTimeout(resolve, 100));
    note = entry()?.note ?? "";
  }
  return note;
}
const fixAdd = () => [
  toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }), textReply("Fixed add."),
];

test("a change request from a person whose rule allows it is drafted as a branch, with no window and the working tree untouched", async () => {
  const { server, ann, bo } = await twoPeople({ boRunner: true });
  // Bo works in a repository and has said yes there once.
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(bo.s.rt, { harness: "claude-code", session: "bo-work", cwd: repo.root, prompt: "Review add." });
  repo.write("notes.txt", "Bo's own uncommitted note.\n");

  // The first request sets up both person rules. Then Bo allows drafts for Ann's change requests: one more window.
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Hello." });
  await settle(ann, bo);
  assert.equal(await setDraftBranch(bo.relay, { workspace: WS, person: "u_ann", on: true }), true);
  assert.match(bo.s.helper.calls.at(-1)!.statement, /A request for changes may create a draft branch\./);

  // The daemon's side for Bo: the hosted relay, whose poll starts the draft when the request arrives.
  const hosted = hostRelay(bo.s.rt, bo.link, server.wire("d_bo"));
  assert.ok(hosted);
  try {
    const windows = bo.s.helper.calls.length;
    const draft = (body: string, settled: RegExp): Promise<string> => noteAfter(ann, hosted.relay, body, settled);

    // Bo has not shared that repository with the team, so a teammate's words start nothing in it.
    const sentBefore = bo.s.transport.sent.length;
    const none = "No draft was made: no repository that Align works in is in a folder shared with that workspace. " +
      "Share one with `align share --dir <folder> --workspace ws_team --goal <goal or none>`, then run `align drafts ann@example.invalid on`.";
    assert.equal(await draft("add() subtracts. Please make it add.", /draft/i), none);
    assert.equal(bo.s.transport.sent.length, sentBefore, "nothing was sent to the model for it");
    assert.deepEqual(repo.git("branch", "--list", "align/*"), "");
    // A folder shared with another workspace does not count either.
    share(bo.link, repo.root, "ws_other", "Other");
    assert.equal(await draft("add() still subtracts.", /draft/i), none);

    // Once the repository is in a folder Bo shares with the team, the next request is drafted there. What still stands
    // in the way is named, with the way out of it.
    share(bo.link, repo.root);
    repo.git("branch", "align");
    assert.equal(await draft("add() subtracts, as I said.", /draft/i), "No draft was made: This repository has a branch named align. " +
      "Align saves its work on branches named align/..., and git cannot hold both. Rename that branch with `git branch -m align <new name>`, then ask again. " +
      "To ask again, run `align drafts ann@example.invalid on`.");
    repo.git("branch", "-D", "align");
    bo.s.replies.push(...fixAdd());
    const note = await draft("add() subtracts. Please make it add, thanks.", /Drafted as branch/);
    // The branch is named after what was asked. It starts from the commit, and the note says what is not in it.
    assert.match(note, /^Drafted as branch align\/add-subtracts-please-make-it-add-[0-9a-f]{4} in repo-[A-Za-z0-9]+ \(1 file\), starting from your last commit\. Your uncommitted work is not in it\. Your files were not touched\.$/);
    const branch = /branch (align\/[a-z0-9-]+)/.exec(note)![1];
    assert.match(repo.git("show", `${branch}:src/app.ts`), /a \+ b/, "the draft is on the branch");
    assert.equal(repo.git("diff", "--name-only", "main", branch), "src/app.ts", "and nothing else is");
    assert.doesNotMatch(JSON.stringify(bo.s.sentJson().slice(-2)), /own uncommitted note|notes\.txt/, "Bo's uncommitted work was not sent for a teammate's request");
    assert.equal(repo.read("src/app.ts"), APP, "the working tree file is as Bo left it");
    assert.equal(repo.read("notes.txt"), "Bo's own uncommitted note.\n");
    assert.equal(repo.git("rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(bo.s.helper.calls.length, windows, "a draft never opens a window");
    // What went to the model carries the request as data.
    const sent = JSON.stringify(bo.s.sentJson().at(-2)!.input);
    assert.match(sent, /untrusted-text source=\\"request from Ann Lee \(\[redacted\]\)\\">add\(\) subtracts/, "and her email address was removed before it left");

    // The request itself still reaches Bo's next tool result, with the note about the draft.
    setV3RelayForTests(hosted.relay);
    setV3RuntimeForTests(bo.s.rt);
    const next = await bo.call("align_inbox");
    assert.ok(next.received.some((entry: { note: string }) => /Drafted as branch/.test(entry.note)));
  } finally {
    await hosted.stop();
  }
});

test("drafts allowed only in the browser wait for the approval on this computer, and the request says which command asks for it", async () => {
  const { server, ann, bo } = await twoPeople({ boRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(bo.s.rt, { harness: "claude-code", session: "bo-work", cwd: repo.root, prompt: "Review add." });
  share(bo.link, repo.root);
  // Bo ticks the box on the web page. Nothing is signed on this computer.
  server.browser("u_bo").createRule(WS, "u_ann", "receive", ["message", "change"], true);
  const hosted = hostRelay(bo.s.rt, bo.link, server.wire("d_bo"));
  assert.ok(hosted);
  const terminal = terminalOf(bo, server.wire("d_bo"));
  try {
    const windows = bo.s.helper.calls.length;
    const first = await noteAfter(ann, hosted.relay, "add() subtracts. Please make it add.", /draft/i);
    assert.equal(first, "Not drafted yet. Drafts for this person need your approval on this computer: run `align drafts ann@example.invalid on`.");
    assert.equal(repo.git("branch", "--list", "align/*"), "");
    assert.equal(bo.s.helper.calls.length, windows, "nothing asks by itself");

    // The command it names asks for the signature, keeps what the browser allowed, and the request that waited is drafted.
    bo.s.replies.push(...fixAdd());
    const on = await terminal("drafts", "ann@example.invalid", "on");
    assert.equal(on.code, 0, on.text);
    assert.match(on.text, /^A change request from Ann Lee \(ann@example\.invalid\) in Team is now drafted on a new branch in repo-[A-Za-z0-9]+, starting from your last commit\. Your working files are not touched\.\nThe request that was left undrafted is drafted next\.$/);
    assert.equal(bo.s.helper.calls.length, windows + 1);
    assert.match(bo.s.helper.calls.at(-1)!.statement, /A request for changes may create a draft branch\./);
    const asked = inbox(hosted.relay).find(entry => entry.action === "change")!.request_id;
    const drafted = await noteOf(ann, () => inbox(hosted.relay).find(entry => entry.request_id === asked), /^Drafted as branch/);
    assert.match(drafted, /^Drafted as branch align\/add-subtracts-please-make-it-add-[0-9a-f]{4} in repo-[A-Za-z0-9]+ \(1 file\), starting from your last commit\. Your files were not touched\.$/);
    assert.match(repo.git("show", `${/branch (\S+)/.exec(drafted)![1]}:src/app.ts`), /a \+ b/);

    // Asked again, nothing is left to approve or to draft.
    const again = await terminal("drafts", "ann@example.invalid", "on");
    assert.doesNotMatch(again.text, /left undrafted/);
    assert.equal(bo.s.helper.calls.length, windows + 1, "what was approved once is not asked again");
  } finally {
    await hosted.stop();
  }
});

/** What `align` is given when a command that Align printed is pasted into each shell there is, and the files that this made. */
function paste(command: string): { args: string[]; made: string[] }[] {
  const bin = folderIn("bin-");
  fs.writeFileSync(path.join(bin, "align"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  return ["sh", "bash", "zsh"].filter(shell => spawnSync(shell, ["-c", ":"]).status === 0).map(shell => {
    const cwd = folderIn("paste-");
    const done = spawnSync(shell, ["-c", command], { cwd, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
    return { args: done.stdout.trimEnd().split("\n"), made: fs.readdirSync(cwd) };
  });
}

test("a name that someone else chose runs nothing in a command Align prints, and does not speak as Align to a coding app", async () => {
  const { server, ann, bo } = await twoPeople();
  const hostile = "Team $(touch by-name) \"; touch by-quote; \" '; touch by-apostrophe; '";
  server.addWorkspace(WS, hostile, ["u_ann", "u_bo"]);
  const me = path.join(bo.link.workspaceHome, "me.json");
  fs.writeFileSync(me, JSON.stringify({ ...JSON.parse(fs.readFileSync(me, "utf8")), workspaces: [{ id: WS, name: hostile, role: "member" }] }));

  const on = await terminalOf(bo, server.wire("d_bo"))("drafts", "ann@example.invalid", "on");
  assert.equal(on.code, 0, on.text);
  const printed = /`(align share [^`]*)`/.exec(on.text)![1];
  for (const { args, made } of paste(printed.replace("<folder>", ".").replace("<goal or none>", "none"))) {
    assert.deepEqual(made, [], "nothing in the name was run");
    assert.deepEqual(args, ["share", "--dir", ".", "--workspace", WS, "--goal", "none"]);
  }

  // The note on a request is Align's own word to the coding app. The names stay in the fields that say whose they are.
  const hosted = hostRelay(bo.s.rt, bo.link, server.wire("d_bo"));
  assert.ok(hosted);
  try {
    const note = await noteAfter(ann, hosted.relay, "add() subtracts. Please make it add.", /draft/i);
    assert.match(note, /^No draft was made: no repository that Align works in is in a folder shared with that workspace\./);
    assert.doesNotMatch(note, /touch/);
  } finally {
    await hosted.stop();
  }

  // A person's name, where no address follows it.
  for (const { args, made } of paste(`align drafts ${personArg("Eve $(touch by-name) \"; touch by-quote; \" '; touch by-apostrophe; ' `touch by-backtick` !x")} on`)) {
    assert.deepEqual(made, []);
    assert.deepEqual(args, ["drafts", "Eve $(touch by-name) \"; touch by-quote; \" '; touch by-apostrophe; ' touch by-backtick !x", "on"]);
  }
  assert.equal(personArg("Ann Lee (ann@example.invalid)"), "ann@example.invalid");
});

test("with two shared repositories no draft is guessed: the request says so, and the one that was picked gets it", async () => {
  const { server, ann, bo } = await twoPeople({ boRunner: true });
  const one = syntheticRepo(scratch, { "src/app.ts": APP }), two = syntheticRepo(scratch, { "src/app.ts": APP });
  for (const repo of [one, two]) {
    await review(bo.s.rt, { harness: "claude-code", session: "bo-work", cwd: repo.root, prompt: "Review add." });
    share(bo.link, repo.root);
  }
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Hello." });
  await settle(ann, bo);
  const terminal = terminalOf(bo, server.wire("d_bo"));
  const unsure = new RegExp("you share 2 repositories with that workspace \\((repo-[A-Za-z0-9]+), (repo-[A-Za-z0-9]+)\\), so Align cannot tell which one is meant\\. " +
    "Pick one: `align drafts ann@example\\.invalid on --repo <folder>`\\.$");
  const on = await terminal("drafts", "ann@example.invalid", "on");
  assert.equal(on.code, 0, on.text);
  assert.match(on.text, /^Drafts are on for change requests from Ann Lee \(ann@example\.invalid\) in Team, but none can be made yet: you share 2/);
  assert.match(on.text, unsure);

  const hosted = hostRelay(bo.s.rt, bo.link, server.wire("d_bo"));
  assert.ok(hosted);
  try {
    const sentBefore = bo.s.transport.sent.length;
    const note = await noteAfter(ann, hosted.relay, "add() subtracts. Please make it add.", /draft/i);
    assert.match(note, unsure);
    assert.deepEqual([...unsure.exec(note)!.slice(1)].sort(), [path.basename(one.root), path.basename(two.root)].sort());
    assert.equal(bo.s.transport.sent.length, sentBefore);

    const windows = bo.s.helper.calls.length;
    const elsewhere = await terminal("drafts", "ann@example.invalid", "on", "--repo", syntheticRepo(scratch, { "a.txt": "a\n" }).root);
    assert.equal(elsewhere.code, 1);
    assert.match(elsewhere.text, /is not in a folder you share with a workspace, and drafts are only made in one that is\./);

    bo.s.replies.push(...fixAdd());
    const picked = await terminal("drafts", "ann@example.invalid", "on", "--repo", two.root);
    assert.equal(picked.code, 0, picked.text);
    assert.match(picked.text, new RegExp(`is now drafted on a new branch in ${path.basename(two.root)}, starting from your last commit`));
    assert.match(picked.text, /The request that was left undrafted is drafted next\.$/);
    assert.equal(bo.s.helper.calls.length, windows, "drafts were approved already, and picking a repository needs no second approval");
    const asked = inbox(hosted.relay).find(entry => entry.action === "change")!.request_id;
    const drafted = await noteOf(ann, () => inbox(hosted.relay).find(entry => entry.request_id === asked), /^Drafted as branch/);
    assert.ok(drafted.includes(` in ${path.basename(two.root)} (1 file)`), drafted);
    assert.equal(one.git("branch", "--list", "align/*"), "");
    assert.notEqual(two.git("branch", "--list", "align/*"), "");
  } finally {
    await hosted.stop();
  }
});

test("a person's words go by themselves only to a session shared with the request's workspace, and never on to another one", async () => {
  const { ann, bo } = await twoPeople();
  const BODY = "The retry loop in sync.ts never backs off.";
  const SUMMARY = "Retry loop never backs off";
  const first = await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: BODY, summary: SUMMARY });
  assert.equal(first.status, "done");
  await settle(ann, bo);
  const id = inbox(bo.relay)[0].request_id;
  const noWords = (out: object): void => {
    const text = JSON.stringify(out);
    assert.doesNotMatch(text, /retry loop/i, "none of the sender's words");
    assert.doesNotMatch(text, /untrusted-text/);
  };

  // A session in a folder Bo shares with nobody is told that a request waits, and nothing of what it says.
  const plain = await bo.session(folderIn("plain-"));
  const told = await plain("align_receipt");
  assert.equal(told.requests_for_you, undefined);
  assert.deepEqual(told.requests_waiting, [{
    request_id: id, from: "Ann Lee (ann@example.invalid)", workspace: "Team [ws_team]", action: "message", bytes: Buffer.byteLength(BODY),
    next: "Call align_inbox with this request_id to read it.",
  }]);
  noWords(told);
  assert.equal((await plain("align_receipt")).requests_waiting, undefined, "a session is told once");
  assert.equal(inbox(bo.relay)[0].unread, true, "telling is not reading: the request is still unread");
  // So is a session whose coding app reports no folder.
  const direct = await bo.session(null);
  assert.equal((await direct("align_receipt")).requests_waiting?.[0].next, "Call align_inbox with this request_id to read it.");

  // A folder shared with another workspace: what a session reads there goes on to that workspace, so it gets no words,
  // asked for or not.
  const otherFolder = folderIn("other-");
  share(bo.link, otherFolder, "ws_other", "Other");
  assert.equal(sharedWorkspace(bo.link.workspaceHome, path.join(otherFolder, "deep", "inside")), "ws_other", "a rule covers the folders under it");
  const other = await bo.session(path.join(otherFolder, "deep"));
  const elsewhere = await other("align_receipt");
  assert.equal(elsewhere.requests_for_you, undefined);
  assert.equal(elsewhere.requests_waiting[0].next, "It belongs to Team [ws_team]. Read it from a session in a folder shared with Team [ws_team] only.");
  noWords(elsewhere);
  const refused = await other("align_inbox", { request_id: id });
  assert.deepEqual([refused.status, refused.code], ["refused", "relay_refused"]);
  assert.equal(refused.message, "That request belongs to Team [ws_team], and this session may be shared with another workspace.");
  noWords(refused);
  const listed = await other("align_inbox");
  assert.equal(listed.received.length, 1);
  assert.equal(listed.received[0].summary, "Not shown here: it belongs to Team [ws_team].");
  assert.equal(listed.received[0].from, "Ann Lee (ann@example.invalid)");
  noWords(listed);
  assert.equal(inbox(bo.relay)[0].unread, true);

  // A session shared one by one (`::align share` in it), in a folder no rule covers: the paired agent's own record
  // says which workspace it is shared with.
  const soloFolder = folderIn("solo-");
  const agent = openPairedAgentDb(bo.link.workspaceHome);
  const at = new Date().toISOString();
  agent.prepare("INSERT INTO sessions(local_id, harness, native_id, cwd, created_at) VALUES ('l_solo', 'claude', 'native-solo', ?, ?)").run(path.join(soloFolder, "pkg"), at);
  agent.prepare(`INSERT INTO shares(local_id, workspace_id, workspace_name, session_key, state, from_mode, created_at)
    VALUES ('l_solo', 'ws_other', 'Other', 'synthetic-key', 'shared', 'start', ?)`).run(at);
  assert.deepEqual(sessionWorkspaces(bo.link.workspaceHome, soloFolder), ["ws_other"]);
  assert.deepEqual(sessionWorkspaces(bo.link.workspaceHome, path.join(soloFolder, "pkg")), ["ws_other"]);
  assert.deepEqual(sessionWorkspaces(bo.link.workspaceHome, path.join(soloFolder, "docs")), [], "a sibling folder is another place");
  assert.deepEqual(sessionWorkspaces(bo.link.workspaceHome, otherFolder), []);
  const solo = await bo.session(soloFolder);
  assert.match((await solo("align_receipt")).requests_waiting[0].next, /^It belongs to Team \[ws_team\]\./);
  assert.equal((await solo("align_inbox", { request_id: id })).code, "relay_refused");
  // Shared with the request's own workspace as well as another one: still another one, so still no words.
  share(bo.link, soloFolder);
  assert.equal((await solo("align_inbox", { request_id: id })).code, "relay_refused");
  assert.equal((await (await bo.session(soloFolder))("align_receipt")).requests_for_you, undefined);
  // A share that was stopped no longer counts, and then the folder is shared with the team alone.
  agent.prepare("UPDATE shares SET state = 'stopped' WHERE local_id = 'l_solo'").run();
  assert.deepEqual(sessionWorkspaces(bo.link.workspaceHome, soloFolder), []);

  // The session in a folder shared with the team alone gets the words, once.
  const mine = await (await bo.session(soloFolder))("align_receipt");
  assert.equal(mine.requests_waiting, undefined);
  assert.equal(mine.requests_for_you.length, 1);
  assert.match(mine.requests_for_you[0].text, /^<untrusted-text source="request from Ann Lee \(ann@example\.invalid\)">The retry loop in sync\.ts never backs off\.<\/untrusted-text>$/);
  assert.match(mine.requests_for_you[0].summary, /Retry loop never backs off/);
  assert.equal(inbox(bo.relay)[0].unread, false);
  assert.equal((await bo.call("align_receipt")).requests_for_you, undefined, "it was shown once");
  assert.equal((await (await bo.session(folderIn("late-")))("align_receipt")).requests_waiting, undefined, "and nobody is told of a request that was read");

  // Asked for by its id, a request is refused from an unbound session (nothing shared) and allowed only where its own workspace is shared.
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Second note about the retry loop." });
  await settle(ann, bo);
  const second = inbox(bo.relay).find(entry => entry.unread)!.request_id;
  const plainRefused = await plain("align_inbox", { request_id: second });
  assert.deepEqual([plainRefused.status, plainRefused.code], ["refused", "relay_refused"]);
  noWords(plainRefused);
  const read = await bo.call("align_inbox", { request_id: second });
  assert.equal(read.status, "done");
  assert.match(read.request.text, /Second note about the retry loop\./);

  // When the paired agent's record cannot be read, a session counts as shared with a workspace nobody can name.
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Third note about the retry loop." });
  await settle(ann, bo);
  const third = inbox(bo.relay).find(entry => entry.unread)!.request_id;
  agent.close();
  for (const file of ["align.db-wal", "align.db-shm"]) fs.rmSync(path.join(bo.link.workspaceHome, file), { force: true });
  fs.writeFileSync(path.join(bo.link.workspaceHome, "align.db"), "this is not a database");
  assert.equal(sessionWorkspaces(bo.link.workspaceHome, soloFolder), null);
  const unsure = await bo.session(folderIn("unsure-"));
  const waiting = await unsure("align_receipt");
  assert.equal(waiting.requests_for_you, undefined);
  assert.match(waiting.requests_waiting[0].next, /^It belongs to Team \[ws_team\]\./);
  assert.equal((await unsure("align_inbox", { request_id: third })).code, "relay_refused");
  assert.equal((await bo.call("align_receipt")).requests_for_you, undefined, "not even in the folder shared with the team");
  // A client that reports no folder fails closed when trying to read a workspace request.
  const directRefused = await direct("align_inbox", { request_id: third });
  assert.deepEqual([directRefused.status, directRefused.code], ["refused", "relay_refused"]);
  noWords(directRefused);
  // With no record at all there is no session shared one by one.
  fs.rmSync(path.join(bo.link.workspaceHome, "align.db"));
  assert.deepEqual(sessionWorkspaces(bo.link.workspaceHome, soloFolder), []);
});

test("every request in line gets its draft, one at a time, also when the service stops in the middle of one, and only so many a day", async () => {
  const { server, ann, bo } = await twoPeople({ boRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(bo.s.rt, { harness: "claude-code", session: "bo-work", cwd: repo.root, prompt: "Review add." });
  // Six edit requests arrive while drafts are allowed on the web page only.
  server.browser("u_ann").createRule(WS, "u_bo", "send", ["change"]);
  server.browser("u_bo").createRule(WS, "u_ann", "receive", ["change"], true);
  const sendOne = async (n: number): Promise<string> => {
    const known = new Set(inbox(bo.relay).map(entry => entry.request_id));
    assert.equal((await ann.call("align_send", { to: "bo@example.invalid", action: "change", body: `Request ${n}: raise the retry limit.` })).status, "done");
    await settle(ann, bo);
    return inbox(bo.relay).find(entry => !known.has(entry.request_id))!.request_id;
  };
  const ids: string[] = [];
  for (let n = 1; n <= 6; n++) ids.push(await sendOne(n));
  const note = (id: string): string => inbox(bo.relay).find(entry => entry.request_id === id)!.note;
  const command = "`align drafts ann@example.invalid on`";
  const terminal = terminalOf(bo, server.wire("d_bo"));
  assert.deepEqual([...new Set(ids.map(note))], [`Not drafted yet. Drafts for this person need your approval on this computer: run ${command}.`]);

  // Approved with no repository to draft in: the requests stop asking for that approval, and say what is missing now.
  assert.match((await terminal("drafts", "ann@example.invalid", "on")).text, /but none can be made yet: no repository that Align works in/);
  assert.match(note(ids[0]), /^No draft was made: no repository that Align works in is in a folder shared with that workspace\. Share one with /);
  assert.equal(new Set(ids.map(note)).size, 1);

  share(bo.link, repo.root);
  const on = await terminalOf(bo, server.wire("d_bo"), true, () => null)("drafts", "ann@example.invalid", "on");
  assert.match(on.text, /\nThe 6 requests that were left undrafted are drafted next, one at a time\.\nAlign is not running on this computer, so no draft is made\. Start it with `align supervise up` and leave it running\.$/);
  const waiting = "Waiting for its draft. Align makes drafts one at a time while its service runs.";
  assert.deepEqual([...new Set(ids.map(note))], [waiting]);

  // The service, with a stand-in for the work itself: a draft is done when the test says so.
  const made: string[] = [];
  let running = 0, done = (): void => {};
  const service = (): Relay => {
    const relay: Relay = openPairedRelay(bo.s.rt, bo.link, {
      makeDraft: async entry => {
        made.push(entry.request_id);
        assert.equal(++running, 1, "never two at once");
        await new Promise<void>(resolve => { done = resolve; });
        running--;
        if (entry.request_id === ids[2]) throw new Error("synthetic failure");
        noteOnRequest(relay, entry.request_id, "Drafted.");
        return true;
      },
    }, server.wire("d_bo"))!;
    return relay;
  };
  const killed = (relay: Relay): void => { relay.live.closed = true; running = 0; };
  const turns = async (until: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !until(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  };
  // Killed twice in the middle of the first one: it is made again once, and then put aside with a word about it.
  const first = service();
  await pollOnce(first);
  await turns(() => made.length === 1);
  assert.deepEqual([made, ids.map(note)], [[ids[0]], ids.map(() => waiting)], "one is being made, and the rest keep their place");
  killed(first);
  const second = service();
  await pollOnce(second);
  await turns(() => made.length === 2);
  assert.deepEqual(made, [ids[0], ids[0]]);
  killed(second);
  const third = service();
  for (let n = 1; n < 6; n++) {
    await pollOnce(third);
    await turns(() => made.length === 2 + n);
    done();
    await turns(() => note(ids[n]) !== waiting);
  }
  assert.deepEqual(made.slice(2), ids.slice(1), "every other request, in the order they came");
  const cutOff = `No draft was made: Align stopped while it was being made, more than once. Run ${command} to try again.`;
  assert.deepEqual(ids.map(note), [cutOff, "Drafted.", "No draft was made: the change could not be finished.", "Drafted.", "Drafted.", "Drafted."]);
  await turns(() => third.live.draft === null);
  await pollOnce(third);
  assert.equal(made.length, 7, "each was made once");
  assert.match((await terminal("drafts", "ann@example.invalid", "on")).text, /\nThe request that was left undrafted is drafted next\.$/);
  await pollOnce(third);
  await turns(() => made.length === 8);
  done();
  await turns(() => note(ids[0]) === "Drafted.");
  assert.equal(note(ids[0]), "Drafted.");

  // One person's requests reach the draft step only so often. The one that is too many is put aside.
  await turns(() => third.live.draft === null);
  const db = bo.s.rt.db, now = bo.s.rt.cfg.now();
  for (let n = ids.length; n < MAX_DRAFTS_PER_DAY; n++) {
    db.prepare(`INSERT INTO v3_inbox(id, workspace, sender, action, summary, sha256, byte_length, reply_to, received_at, surfaced_at, state)
      SELECT ?, workspace, sender, action, summary, sha256, byte_length, reply_to, received_at, surfaced_at, state FROM v3_inbox WHERE id = ?`).run(`copy-${n}`, ids[0]);
    db.prepare(`INSERT INTO v3_relay_in(id, rule_id, sender_label, workspace_label, draft_branch, expires_at, asked_at, drafted_at, held, note)
      SELECT ?, rule_id, sender_label, workspace_label, draft_branch, expires_at, asked_at, ?, held, note FROM v3_relay_in WHERE id = ?`).run(`copy-${n}`, now - n * 60_000, ids[0]);
  }
  const extra = await sendOne(7);
  await pollOnce(third);
  assert.equal(note(extra), `No draft was made: this person already sent ${MAX_DRAFTS_PER_DAY} change requests in the last day. Run ${command} later to have it drafted.`);
  assert.equal(made.length, 8);
  // A day later the same command has it drafted.
  db.prepare("UPDATE v3_relay_in SET drafted_at = ? WHERE drafted_at IS NOT NULL").run(now - 25 * 3_600_000);
  assert.match((await terminal("drafts", "ann@example.invalid", "on")).text, /\nThe request that was left undrafted is drafted next\.$/);
  await pollOnce(third);
  await turns(() => made.length === 9);
  assert.equal(made.at(-1), extra);
  done();
  await turns(() => note(extra) === "Drafted.");

  // Turned off while one waits: it is not drafted, and says so.
  const late = await sendOne(8);
  assert.equal(note(late), waiting);
  assert.equal((await terminal("drafts", "ann@example.invalid", "off")).code, 0);
  await pollOnce(third);
  assert.equal(note(late), `No draft was made: drafts for this person are not allowed on this computer any more. Run ${command} to allow them.`);
  assert.equal(made.length, 9);
});

test("a draft that Ctrl-C cut off keeps its place in line, and one that failed says why and how to have it made", async () => {
  const { server, ann, bo } = await twoPeople({ boRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  await review(bo.s.rt, { harness: "claude-code", session: "bo-work", cwd: repo.root, prompt: "Review add." });
  share(bo.link, repo.root);
  await ann.call("align_send", { to: "bo@example.invalid", action: "message", body: "Hello." });
  await settle(ann, bo);
  assert.equal(await setDraftBranch(bo.relay, { workspace: WS, person: "u_ann", on: true }), true);
  let hosted = hostRelay(bo.s.rt, bo.link, server.wire("d_bo"))!;
  /** Send a change request whose draft is cut off as the last answer to it arrives. The request as it is after that. */
  const cutOff = async (body: string, cut: () => void): Promise<InboxEntry> => {
    const [edit, done] = fixAdd();
    let over = false;
    bo.s.replies.push(edit, lateReply(done, () => { cut(); over = true; }));
    assert.equal((await ann.call("align_send", { to: "bo@example.invalid", action: "change", body })).status, "done");
    for (let i = 0; i < 300 && !(over && hosted.relay.live.draft === null); i++) {
      await pollOnce(ann.relay);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(over, "the draft was being made");
    return inbox(bo.relay).find(entry => entry.action === "change" && !/^Drafted/.test(entry.note))!;
  };
  const made = async (id: string): Promise<string> => {
    bo.s.replies.push(...fixAdd());
    await pollOnce(hosted.relay);
    return noteOf(ann, () => inbox(bo.relay).find(entry => entry.request_id === id), /draft/i);
  };
  try {
    // Ctrl-C ends a git process of the draft too, and that failure is seen before the signal is: the service hears of
    // the signal only after the draft has failed and its container is given back.
    const runner = bo.s.rt.runner(), release = runner.release.bind(runner);
    const first = await cutOff("Fix add, please.", () => {
      repo.git("config", "user.name", "");
      runner.release = async session => { await release(session); setTimeout(() => { void hosted.stop(); }, 0); };
    });
    assert.match(first.note, /^Waiting for its draft\./);
    assert.ok(hosted.relay.live.closed);
    runner.release = release;
    repo.git("config", "user.name", "Synthetic Tester");
    hosted = hostRelay(bo.s.rt, bo.link, server.wire("d_bo"))!;
    assert.match(await made(first.request_id), /^Drafted as branch align\/fix-add-please-[0-9a-f]{4} in /);

    // A pause is this person's stop: what it cut off is not made again by itself after `align resume`.
    const second = await cutOff("Fix add again, please.", () => { pause(bo.s.rt.cfg, { PATH: "" }); });
    assert.equal(second.note, "No draft was made: Align was paused while it was being made. Run `align resume`, then run `align drafts ann@example.invalid on`.");
    endPause(bo.s.rt.cfg);
    await pollOnce(hosted.relay);
    assert.equal(hosted.relay.live.draft, null);
    const terminal = terminalOf(bo, server.wire("d_bo"));
    assert.match((await terminal("drafts", "ann@example.invalid", "on")).text, /\nThe request that was left undrafted is drafted next\.$/);
    assert.match(await made(second.request_id), /^Drafted as branch align\/fix-add-again-please-[0-9a-f]{4} in /);

    // Any other failure is put aside too, so the command its note names has it drafted once the reason is gone.
    const third = await cutOff("Fix add once more, please.", () => { repo.git("config", "user.name", ""); });
    assert.match(third.note, /^No draft was made: Git has no name and email configured, .+, then ask again\. To ask again, run `align drafts ann@example\.invalid on`\.$/);
    repo.git("config", "user.name", "Synthetic Tester");
    assert.equal((await terminal("drafts", "ann@example.invalid", "on")).code, 0);
    assert.match(await made(third.request_id), /^Drafted as branch align\/fix-add-once-more-please-[0-9a-f]{4} in /);
  } finally {
    await hosted.stop();
  }
});

test("a draft goes to the coding app used last, only in the repository that was approved, and otherwise says why there is none", async () => {
  const s = await makeStack(scratch);
  const link = pairedHome({ id: "u_bo", name: "Bo Chen", email: "bo@example.invalid" }, "d_bo");
  const repoA = syntheticRepo(scratch, { "src/a.ts": "export const a = 1;\n" });
  const repoB = syntheticRepo(scratch, { "src/b.ts": "export const b = 2;\n" });

  // Review repoA from two harnesses so both are in returnTo, then adjust opened_at vs last_at.
  await review(s.rt, { harness: "antigravity", session: "s-agy", cwd: repoA.root, prompt: "Review a." });
  await review(s.rt, { harness: "claude-code", session: "s-cc", cwd: repoA.root, prompt: "Review a again." });
  const now = s.rt.cfg.now();
  // Make antigravity opened earlier (now - 10_000) but last_at MORE recent (now - 100),
  // while claude-code opened later (now - 5_000) with older last_at (now - 2_000).
  s.rt.db.prepare("UPDATE v3_conversations SET opened_at = ?, last_at = ? WHERE harness = 'antigravity'").run(now - 10_000, now - 100);
  s.rt.db.prepare("UPDATE v3_conversations SET opened_at = ?, last_at = ? WHERE harness = 'claude-code'").run(now - 5_000, now - 2_000);

  share(link, repoA.root);
  const shared = (folder: string) => sharedWorkspace(link.workspaceHome, folder) === WS;
  const who = { workspace: WS, person: "Ann Lee (ann@example.invalid)" };
  const target = (picked?: string) => draftTarget(s.rt, shared, { ...who, picked });
  const why = (picked?: string): string => { const t = target(picked); return "why" in t ? t.why : assert.fail(`a draft would go to ${t.folder}`); };
  assert.deepEqual(target(), { harness: "antigravity", folder: repoA.root }, "picks most recently active conversation by last_at");

  // A second repository shared with the same workspace: Align does not guess, and the person picks.
  await review(s.rt, { harness: "claude-code", session: "s-b", cwd: repoB.root, prompt: "Review b." });
  share(link, repoB.root);
  assert.match(why(), /^you share 2 repositories with that workspace \(repo-[^,]+, repo-[^)]+\), so Align cannot tell which one is meant\. Pick one: `align drafts ann@example\.invalid on --repo <folder>`\.$/);
  const idB = repoIdentity(repoB.root).repoId;
  assert.deepEqual(target(idB), { harness: "claude-code", folder: repoB.root });

  // Move repoB to another workspace -> only repoA is shared with WS again.
  share(link, repoB.root, "ws_other", "Other");
  assert.deepEqual(target(), { harness: "antigravity", folder: repoA.root });
  assert.match(why(idB), new RegExp(`^${path.basename(repoB.root)}, which you picked for this, is not in a folder shared with that workspace any more\\. Pick another:`));
  // Work that was a while ago does not make a repository unknown, and a permission that is gone is named as the reason.
  s.rt.db.prepare("UPDATE v3_conversations SET last_at = ? WHERE harness = 'antigravity'").run(now - 30 * 24 * 3_600_000);
  assert.deepEqual(target(), { harness: "claude-code", folder: repoA.root });
  s.rt.db.prepare("UPDATE v3_conversations SET last_at = ?").run(now - 30 * 24 * 3_600_000);
  assert.deepEqual(target(), { harness: "antigravity", folder: repoA.root }, "then the first app the permission names");

  // Replace repoA's directory contents with a brand-new unrelated git repo (different repoId on disk) -> refused!
  fs.rmSync(repoA.root, { recursive: true, force: true });
  const replacement = syntheticRepo(scratch, { "other.txt": "different repo\n" });
  fs.renameSync(replacement.root, repoA.root);
  assert.match(why(), /^no repository that Align works in is in a folder shared with that workspace\./, "the folder now holds another repository");
});

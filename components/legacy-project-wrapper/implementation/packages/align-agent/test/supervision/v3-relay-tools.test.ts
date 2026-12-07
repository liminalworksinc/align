// Requests between people as two coding apps meet them: through the MCP server's request handler, with two complete
// v3 runtimes (two synthetic people), software approval keys and an in-process stand-in for the Align server.
// Acceptance check 6, replies, pause, and the draft branch. Nothing here reaches a network.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, afterEach, test } from "node:test";
import { openDb as openPairedAgentDb } from "../../src/db.ts";
import { setRule } from "../../src/shared/rules.ts";
import { openDb } from "../../src/supervision/db/open.ts";
import { handleRpc } from "../../src/supervision/mcp/server.ts";
import { review } from "../../src/supervision/v3/ask.ts";
import {
  draftQueue, draftTarget, hostRelay, MAX_DRAFTS_PER_DAY, MAX_DRAFTS_WAITING, openPairedRelay, pairing, readRelayLink, removeRelayLink, sessionWorkspaces,
  sharedWorkspace, writeRelayLink,
} from "../../src/supervision/v3/relay-host.ts";
import type { RelayLink } from "../../src/supervision/v3/relay-host.ts";
import { inbox, pollOnce, setDraftBranch, startPoller, turnOn } from "../../src/supervision/v3/relay.ts";
import type { InboxEntry, Poller, Relay } from "../../src/supervision/v3/relay.ts";
import { pause } from "../../src/supervision/v3/runtime.ts";
import { setV3RelayForTests, setV3RuntimeForTests } from "../../src/supervision/v3/tools.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { endPause, makeStack, scratchDir, stopStacks, syntheticRepo, textReply, toolReply } from "./v3-support/stack.ts";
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
  assert.match(out.next, /align login.*align v3 on/);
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
  assert.deepEqual(pairing(link.workspaceHome), { deviceId: "d_ann", server: SERVER, person: "ann@example.invalid", workspaces: [{ id: WS, name: "Team" }], defaultWorkspace: WS });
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

test("a change request from a person whose rule allows it is drafted as a branch, with no window and the working tree untouched", async () => {
  const { server, ann, bo } = await twoPeople({ boRunner: true });
  // Bo works in a repository and has said yes there once.
  const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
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
    /** Send one change request and wait for the note on it that says what became of the draft. */
    const changes = (): InboxEntry[] => inbox(hosted.relay).filter(entry => entry.action === "change");
    const noteAfter = async (body: string, settled: RegExp): Promise<string> => {
      const known = new Set(changes().map(entry => entry.request_id));
      const sent = await ann.call("align_send", { to: "bo@example.invalid", action: "change", body });
      assert.equal(sent.status, "done");
      let note = "";
      const started = performance.now();
      while (!settled.test(note) && performance.now() - started < 15_000) {
        await pollOnce(ann.relay);
        await new Promise(resolve => setTimeout(resolve, 100));
        note = changes().find(entry => !known.has(entry.request_id))?.note ?? "";
      }
      return note;
    };

    // Bo has not shared that repository with the team, so a teammate's words start nothing in it.
    const sentBefore = bo.s.transport.sent.length;
    assert.equal(await noteAfter("add() subtracts. Please make it add.", /draft/i),
      "No draft was made: no repository shared with Team [ws_team] on this Mac has a standing approval that covers a change.");
    assert.equal(bo.s.transport.sent.length, sentBefore, "nothing was sent to the model for it");
    assert.deepEqual(repo.git("branch", "--list", "align/*"), "");
    // A folder shared with another workspace does not count either.
    share(bo.link, repo.root, "ws_other", "Other");
    assert.match(await noteAfter("add() still subtracts.", /draft/i), /^No draft was made: no repository shared with Team \[ws_team\]/);

    // Once the repository is in a folder Bo shares with the team, the next request is drafted there.
    share(bo.link, repo.root);
    bo.s.replies.push(toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }), textReply("Fixed add."));
    const note = await noteAfter("add() subtracts. Please make it add, thanks.", /Drafted as branch/);
    assert.match(note, /^Drafted as branch align\/[a-z0-9-]+ in repo-[A-Za-z0-9]+ \(1 files\)\. Your working tree was not touched\.$/);
    const branch = /branch (align\/[a-z0-9-]+)/.exec(note)![1];
    assert.match(repo.git("show", `${branch}:src/app.ts`), /a \+ b/, "the draft is on the branch");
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

test("drafts run one at a time, a few may wait, and one person's requests reach the draft step only so often", async () => {
  const { ann, bo } = await twoPeople();
  await ann.call("align_send", { to: "bo@example.invalid", action: "change", body: "Please rename the helper." });
  await settle(ann, bo);
  const entry: InboxEntry = inbox(bo.relay).find(item => item.action === "change")!;
  const db = bo.s.rt.db;
  const note = (): string => inbox(bo.relay).find(item => item.request_id === entry.request_id)!.note;

  let running = 0, most = 0, started = 0;
  const release: (() => void)[] = [];
  const queue = draftQueue(bo.s.rt, () => bo.relay, async () => {
    started++;
    most = Math.max(most, ++running);
    await new Promise<void>(resolve => release.push(resolve));
    running--;
    return "done";
  });
  const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  const work = Array.from({ length: MAX_DRAFTS_WAITING }, () => queue(entry));
  assert.ok(work.every(item => item !== null));
  assert.equal(queue(entry), null, "one more than may wait is left undrafted");
  assert.equal(note(), "No draft was made: other drafts were still waiting.");
  await turn();
  assert.equal(started, 1, "only the first has started");
  for (let done = 1; done <= MAX_DRAFTS_WAITING; done++) {
    release.shift()!();
    await work[done - 1];
    await turn();
    assert.equal(started, Math.min(done + 1, MAX_DRAFTS_WAITING), "the next starts when the one before it has ended");
  }
  assert.equal(most, 1, "never two at once");
  // A draft that fails does not stop the ones after it.
  const failing = draftQueue(bo.s.rt, () => bo.relay, async () => { throw new Error("synthetic failure"); });
  await failing(entry);
  const after = failing(entry);
  assert.ok(after);
  await after;
  // No relay yet: nothing is queued.
  assert.equal(draftQueue(bo.s.rt, () => null)(entry), null);

  // The day's number for one sender. Each row here is a copy of the one real request with its own id.
  const copy = (n: number, draftedAt: number): void => {
    db.prepare(`INSERT INTO v3_inbox(id, workspace, sender, action, summary, sha256, byte_length, reply_to, received_at, surfaced_at, state)
      SELECT ?, workspace, sender, action, summary, sha256, byte_length, reply_to, received_at, surfaced_at, state FROM v3_inbox WHERE id = ?`).run(`${entry.request_id}-${n}`, entry.request_id);
    db.prepare(`INSERT INTO v3_relay_in(id, rule_id, sender_label, workspace_label, draft_branch, expires_at, asked_at, drafted_at, held, note)
      SELECT ?, rule_id, sender_label, workspace_label, draft_branch, expires_at, asked_at, ?, held, note FROM v3_relay_in WHERE id = ?`).run(`${entry.request_id}-${n}`, draftedAt, entry.request_id);
  };
  const now = bo.s.rt.cfg.now();
  db.prepare("UPDATE v3_relay_in SET drafted_at = ? WHERE id = ?").run(now, entry.request_id);
  for (let n = 1; n < MAX_DRAFTS_PER_DAY; n++) copy(n, now - n * 60_000);
  const quick = draftQueue(bo.s.rt, () => bo.relay, async () => "done");
  const allowed = quick(entry);
  assert.ok(allowed, `request ${MAX_DRAFTS_PER_DAY} of the day is drafted`);
  await allowed;
  copy(MAX_DRAFTS_PER_DAY, now - 1000);
  assert.equal(quick(entry), null, "the one after it is not");
  assert.equal(note(), `No draft was made: Ann Lee (ann@example.invalid) already sent ${MAX_DRAFTS_PER_DAY} change requests in the last day.`);
  // Requests from more than a day ago do not count.
  db.prepare("UPDATE v3_relay_in SET drafted_at = ? WHERE id LIKE ?").run(now - 25 * 3_600_000, `${entry.request_id}-%`);
  const next = quick(entry);
  assert.ok(next);
  await next;
});

test("draftTarget orders by last_at, verifies on-disk repoIdentity, and refuses when >1 distinct repo is shared", async () => {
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
  assert.deepEqual(draftTarget(s.rt, shared), { harness: "antigravity", folder: repoA.root }, "picks most recently active conversation by last_at");

  // Sharing a second distinct repo with the same workspace makes the target ambiguous -> returns null.
  await review(s.rt, { harness: "claude-code", session: "s-b", cwd: repoB.root, prompt: "Review b." });
  share(link, repoB.root);
  assert.equal(draftTarget(s.rt, shared), null, "refuses when >1 distinct repo is shared with that workspace");

  // Move repoB to another workspace -> only repoA is shared with WS again.
  share(link, repoB.root, "ws_other", "Other");
  assert.deepEqual(draftTarget(s.rt, shared), { harness: "antigravity", folder: repoA.root });

  // Replace repoA's directory contents with a brand-new unrelated git repo (different repoId on disk) -> refused!
  fs.rmSync(repoA.root, { recursive: true, force: true });
  const replacement = syntheticRepo(scratch, { "other.txt": "different repo\n" });
  fs.renameSync(replacement.root, repoA.root);
  assert.equal(draftTarget(s.rt, shared), null, "refuses when on-disk repoIdentity no longer matches rule's repoId");
});

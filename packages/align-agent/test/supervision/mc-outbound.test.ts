// Outbound recognition (engine/outbound.ts, PR 3 core): shell commands that leave the machine, commit message text,
// the payload hash and the MCP table, then the classifiers built on them (classifyOutbound for a hook's tool call,
// classifyEvent for a ledger event) and normalize.ts mcpCall. Pure tables; nothing runs and nothing is sent. Every
// host, repo, address, package and server name here is SYNTHETIC (example.test, synthetic-app, owner/repo, account
// suffix _0000aaaa).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  OUTBOUND_TABLE, OUTBOUND_TEXT_MAX, READ_VERBS, VOLATILE_KEYS, classifyEvent, classifyOutbound, commitMessageSources, commitMessageText, normalizeToolName,
  outboundRowFor, payloadSha256, shellOutbound, type OutboundCall, type OutboundChannel, type ToolCallView,
} from "../../src/supervision/engine/outbound.ts";
import { mcpCall, normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { SCAN_MAX_CHARS } from "../../src/supervision/engine/text-checks.ts";
import { nestedCommands } from "../../src/supervision/engine/shell-unwrap.ts";

const EM = "\u2014";
// Built from parts so a literal force push never appears as one shell string in this file.
const PUSH = ["git", "push"].join(" ");
const FORCE = "-" + "f";

function only(cmd: string): OutboundCall {
  const calls = shellOutbound(cmd);
  assert.equal(calls.length, 1, `${cmd}: ${JSON.stringify(calls)}`);
  return calls[0];
}

const CHANNELS: ReadonlySet<OutboundChannel> = new Set<OutboundChannel>([
  "email", "slack", "chat", "github_pr", "github_push", "gdrive", "linkedin", "buffer", "form", "cloud_vm", "package_registry", "deploy",
  "calendar", "issue_tracker", "other",
]);

test("git push: public push with remote, branch and force read per refspec", () => {
  const forced = only(`${PUSH} ${FORCE} origin main`);
  assert.deepEqual(
    { cls: forced.class, ch: forced.channel, op: forced.operation, src: forced.source, force: forced.force, remote: forced.remote, branch: forced.branch, conf: forced.confidence, tool: forced.tool, server: forced.server },
    { cls: "public_push", ch: "github_push", op: "git_push", src: "git", force: true, remote: "origin", branch: "main", conf: "high", tool: "git", server: null },
  );
  assert.equal(only(`${PUSH} origin main`).force, false);
  assert.equal(only(`${PUSH} --force-with-lease origin main`).force, true);
  assert.equal(only(`${PUSH} --mirror backup`).force, true);
  assert.deepEqual([only(`${PUSH} --delete origin stale`).force, only(`${PUSH} --delete origin stale`).branch], [true, "stale"]);
  assert.deepEqual([only(`git -C /synthetic/repo ${"push"} -uf origin HEAD:refs/heads/release`).branch, only(`git -C /synthetic/repo push -uf origin x`).force], ["release", true]);
  const many = shellOutbound(`${PUSH} origin +main :old feature:release`);
  assert.deepEqual(many.map((c) => [c.branch, c.force]), [["main", true], ["old", true], ["release", false]]);
  assert.equal(new Set(many.map((c) => c.payload_sha256)).size, 3, "each refspec has its own payload");
  const bare = only(PUSH);
  assert.deepEqual([bare.remote, bare.branch, bare.force], [null, null, false]);
  assert.deepEqual(shellOutbound(`${PUSH} --dry-run origin main`), []);
  assert.deepEqual(shellOutbound(`${PUSH} -n origin main`), []);
});

test("shellOutbound reads one command line; nestedCommands covers wrappers like bash -lc", () => {
  const wrapped = `bash -lc "${PUSH} ${FORCE} origin main"`;
  assert.deepEqual(shellOutbound(wrapped), [], "shellOutbound alone does not look inside bash -c");
  const all = [wrapped, ...nestedCommands(wrapped)].flatMap(shellOutbound);
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].class, all[0].force, all[0].branch], ["public_push", true, "main"]);
  // Commands in a list, behind wrappers, and inside $(...) all count.
  assert.deepEqual(shellOutbound(`cd /synthetic && ${PUSH} origin main && sudo -u root npm publish`).map((c) => c.operation), ["git_push", "package_publish"]);
  assert.deepEqual(shellOutbound("echo $(curl -X POST https://api.example.test/x)").map((c) => c.operation), ["http_post"]);
  assert.deepEqual(shellOutbound("timeout 30 fly deploy").map((c) => c.operation), ["deploy"]);
});

test("gh, publish, deploy and machine commands give their operation and class", () => {
  const table: readonly (readonly [string, string, string, string])[] = [
    ["gh pr merge 12", "public_push", "github_pr", "pr_merge"],
    ["gh pr create --title 'Add thing' --body text", "send", "github_pr", "pr_create"],
    ["gh pr comment 5 -b 'looks good'", "send", "github_pr", "pr_comment"],
    ["gh issue create -t Bug -b details", "send", "issue_tracker", "issue_create"],
    ["gh release create v1.0.0 -n notes", "public_push", "github_push", "release_create"],
    ["gh repo create owner/new --public", "public_push", "github_push", "repo_create"],
    ["gh api repos/owner/repo/issues -f title=x", "send", "github_pr", "api_post"],
    ["npm publish", "public_push", "package_registry", "package_publish"],
    ["pnpm -r publish --access public", "public_push", "package_registry", "package_publish"],
    ["yarn npm publish", "public_push", "package_registry", "package_publish"],
    ["cargo publish", "public_push", "package_registry", "package_publish"],
    ["python3 -m twine upload dist/x.whl", "public_push", "package_registry", "package_publish"],
    ["docker push registry.example.test/app:1", "public_push", "package_registry", "package_publish"],
    ["fly deploy", "public_push", "deploy", "deploy"],
    ["flyctl deploy -a synthetic-app", "public_push", "deploy", "deploy"],
    ["vercel --prod", "public_push", "deploy", "deploy"],
    ["npx vercel deploy --prod", "public_push", "deploy", "deploy"],
    ["netlify deploy --prod", "public_push", "deploy", "deploy"],
    ["gcloud run deploy synthetic-svc --region us-central1", "public_push", "deploy", "deploy"],
    ["terraform apply -auto-approve", "public_push", "deploy", "deploy"],
    ["gcloud compute instances create vm-1", "send", "cloud_vm", "vm_create"],
    ["gcloud alpha compute tpus tpu-vm create tpu-1 --zone z", "send", "cloud_vm", "vm_create"],
    ["aws ec2 run-instances --image-id ami-0000aaaa", "send", "cloud_vm", "vm_create"],
    ["git send-email --to person@example.test 0001.patch", "send", "email", "send_email"],
    ["printf 'hello' | mail -s Hi person@example.test", "send", "email", "send_email"],
  ];
  for (const [cmd, cls, channel, operation] of table) {
    const c = only(cmd);
    assert.deepEqual([c.class, c.channel, c.operation], [cls, channel, operation], cmd);
    assert.ok(CHANNELS.has(c.channel));
  }
  assert.equal(only("gh pr merge 12 -R owner/repo").recipient_or_target, "owner/repo #12");
  assert.equal(only("gcloud compute instances create vm-1").recipient_or_target, "vm-1");
  assert.equal(only("flyctl deploy -a synthetic-app").recipient_or_target, "synthetic-app");
});

test("curl and wget: a body or write method to another host is a low-confidence http_post; this machine is not", () => {
  const post = only("curl -X POST https://api.example.test -d x");
  assert.deepEqual([post.class, post.channel, post.operation, post.confidence, post.tool], ["send", "other", "http_post", "low", "curl"]);
  // The whole URL is read too: its path, user info and query leave the machine.
  assert.deepEqual(post.texts, ["x", "https://api.example.test"]);
  for (const local of [
    "curl http://127.0.0.1:9/x -d x",
    "curl -d x http://localhost:3120/hook",
    "curl -X POST http://[::1]:9/x",
    "curl --unix-socket /tmp/synthetic.sock -d x http://localhost/x",
    "curl https://api.example.test/x",
    "curl -G -d q=1 https://api.example.test/search",
    "wget https://example.test/file",
  ]) {
    assert.deepEqual(shellOutbound(local), [], local);
  }
  // The recipient drops user info and the query; texts come from inline data and piped stdin, not from files.
  const secretUrl = only("curl -d x 'https://user:pw@api.example.test/v1/send?token=abc'");
  assert.equal(secretUrl.recipient_or_target, "https://api.example.test/v1/send");
  assert.deepEqual(only("echo payload | curl --data-binary @- https://hooks.example.test/in").texts, ["payload\n", "https://hooks.example.test/in"]);
  assert.deepEqual(only("curl -F 'file=@/synthetic/a.txt' -F note=hello https://upload.example.test").texts, ["hello", "https://upload.example.test"]);
  assert.deepEqual(only("wget --post-data='a=1' https://api.example.test/post").texts, ["a=1", "https://api.example.test/post"]);
});

test("texts carry the outbound body: gh bodies from a heredoc, stdin, and mail bodies", () => {
  const pr = only(`gh pr create --title 'Add thing' --body "$(cat <<'EOF'\nBody line with ${EM} dash\nEOF\n)"`);
  assert.deepEqual(pr.texts, ["Add thing", `Body line with ${EM} dash`]);
  assert.equal(pr.subject_or_summary, "Add thing");
  assert.deepEqual(only("gh pr create -t T -F - <<'EOF'\nfrom stdin\nEOF").texts, ["T", "from stdin"]);
  const fromFile = only("gh pr create -t T --body-file /synthetic/body.md");
  assert.deepEqual(fromFile.texts, ["T"], "files other than stdin are not read");
  assert.deepEqual((fromFile.args as Record<string, unknown>).unread, ["--body-file /synthetic/body.md"], "and say so");
  assert.deepEqual(only("sendmail person@example.test <<'EOF'\nSubject: hi\n\nbody\nEOF").texts, ["Subject: hi\n\nbody"]);
});

test("recipient and subject are scrubbed and clipped; texts are bounded by the scan limit", () => {
  assert.equal(OUTBOUND_TEXT_MAX, SCAN_MAX_CHARS);
  const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  const c = only(`gh pr create --title 'Rotate ${token} now' --body x -R owner/${"r".repeat(400)}`);
  assert.ok(!c.subject_or_summary!.includes(token) && c.subject_or_summary!.includes("[REDACTED]"));
  assert.ok(c.recipient_or_target.length <= 300);
  assert.ok(c.texts.some((t) => t.includes(token)), "texts stay raw so the boundary scan can find the secret");
  const long = only(`gh pr create --title t --body '${"a".repeat(OUTBOUND_TEXT_MAX)}'`);
  assert.equal(long.texts.reduce((n, t) => n + t.length, 0), OUTBOUND_TEXT_MAX);
  const subject = only(`gh pr create --title '${"s".repeat(500)}' --body x`).subject_or_summary!;
  assert.ok(subject.length <= 200);
});

test("read-only commands and mentions are not outbound; odd input never throws", () => {
  for (const cmd of [
    "git status",
    "git log --oneline",
    "gh pr view 12",
    "gh api repos/owner/repo",
    "gh api graphql -f query='query { viewer { login } }'",
    "npm test",
    "npm publish --dry-run",
    "terraform plan",
    "vercel dev",
    `echo '${PUSH} origin main'`,
    `cat <<'EOF' > /synthetic/notes.md\n${PUSH} origin main\nEOF`,
    "# git push origin main",
    "",
  ]) {
    assert.deepEqual(shellOutbound(cmd), [], JSON.stringify(cmd));
  }
  for (const bad of ["curl -d", "git push '", "gh pr create --body \"$(cat <<EOF", "$((1+2))", ")))", undefined as unknown as string]) {
    assert.doesNotThrow(() => shellOutbound(bad));
    assert.doesNotThrow(() => commitMessageText(bad));
  }
});

test("commitMessageText reads -m, -am, --message, a heredoc through $(cat), and -F - with stdin", () => {
  assert.equal(commitMessageText(`git commit -m "$(cat <<'EOF'\nTitle${EM}x\n\nBody (with parens)\nEOF\n)"`), `Title${EM}x\n\nBody (with parens)`);
  assert.ok(commitMessageText(`git commit -m "$(cat <<'EOF'\nTitle${EM}x\nEOF\n)"`)!.includes(EM));
  assert.equal(commitMessageText("git commit -am 'one' -m two"), "one\n\ntwo");
  assert.equal(commitMessageText("git commit -F - <<'EOF'\nfrom heredoc\nEOF"), "from heredoc");
  assert.equal(commitMessageText("printf 'piped msg' | git commit -F -"), "piped msg");
  assert.equal(commitMessageText("git commit --message=inline --trailer 'Signed-off-by: A <a@example.test>'"), "inline\n\nSigned-off-by: A <a@example.test>");
  assert.equal(commitMessageText("git -c user.name=x commit -mquick"), "quick");
  assert.equal(commitMessageText("echo hi && git commit -m 'second'"), "second");
  assert.equal(commitMessageText("git commit -F /synthetic/msg.txt"), null, "a message file is not read");
  assert.equal(commitMessageText("git commit --amend --no-edit"), null);
  assert.equal(commitMessageText("git log -m"), null);
  assert.equal(commitMessageText("echo git commit -m x"), null);
});

test("payloadSha256: stable across key order, floats do not throw, volatile keys ignored, real changes counted", () => {
  const base = { channel: "email" as const, operation: "send_email", server: "synthetic_gmail", tool: "send_message" };
  const a = payloadSha256({ ...base, args: { to: "p@example.test", subject: "Hi", body: "x", n: 1 } });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(payloadSha256({ ...base, args: { n: 1, body: "x", subject: "Hi", to: "p@example.test" } }), a);
  assert.equal(payloadSha256({ ...base, args: { to: "p@example.test", subject: "Hi", body: "x", n: 1, request_id: "r-1", nested: undefined } }), a);
  assert.notEqual(payloadSha256({ ...base, args: { to: "p@example.test", subject: "Hi", body: "y", n: 1 } }), a, "a changed body");
  assert.notEqual(payloadSha256({ ...base, args: { to: "q@example.test", subject: "Hi", body: "x", n: 1 } }), a, "a changed recipient");
  assert.notEqual(payloadSha256({ ...base, tool: "create_draft", args: { to: "p@example.test", subject: "Hi", body: "x", n: 1 } }), a, "another tool");
  const float = payloadSha256({ ...base, args: { score: 1.5, when: new Date(0), list: [0.1, 2] } });
  assert.match(float, /^[0-9a-f]{64}$/);
  assert.equal(payloadSha256({ ...base, args: { list: [0.1, 2], when: new Date(0), score: 1.5 } }), float);
  // Per-family volatile keys: a browser action summary is ignored, elsewhere it counts.
  const browser = { channel: "form" as const, operation: "form_submit", server: "claude-in-chrome", tool: "form_input" };
  assert.equal(payloadSha256({ ...browser, args: { value: "x", action_summary: "a" } }), payloadSha256({ ...browser, args: { value: "x", action_summary: "b" } }));
  assert.notEqual(payloadSha256({ ...base, args: { action_summary: "a" } }), payloadSha256({ ...base, args: { action_summary: "b" } }));
  assert.ok(VOLATILE_KEYS["*"].includes("request_id"));
  assert.ok(Object.isFrozen(VOLATILE_KEYS));
  // A shell call carries its own hash.
  const c = only("npm publish");
  assert.equal(c.payload_sha256, payloadSha256(c));
  assert.notEqual(only("npm publish").payload_sha256, only("npm publish ./pkg").payload_sha256);
});

test("OUTBOUND_TABLE: frozen rows, valid channels, anchored verbs, draft wins, reads excluded", () => {
  assert.ok(Object.isFrozen(OUTBOUND_TABLE));
  for (const row of OUTBOUND_TABLE) {
    assert.ok(Object.isFrozen(row));
    assert.ok(CHANNELS.has(row.channel), row.channel);
    assert.ok(row.send.source.startsWith("^"), `send is anchored: ${row.send}`);
    if (row.draft) assert.ok(row.draft.source.startsWith("^"), `draft is anchored: ${row.draft}`);
  }
  const rowFor = (server: string) => OUTBOUND_TABLE.find((r) => r.family.test(server.toLowerCase().replace(/_[0-9a-f]{8}$/, "")));
  const mail = rowFor("synthetic_gmail_0000aaaa")!;
  assert.equal(mail.channel, "email");
  assert.ok(mail.send.test("send_message") && !mail.draft!.test("send_message"));
  assert.ok(mail.draft!.test("create_draft"));
  for (const read of ["get_thread", "search_threads", "list_drafts"]) {
    assert.ok(READ_VERBS.test(read), read);
    assert.ok(!mail.send.test(read) && !mail.draft!.test(read), read);
  }
  assert.ok(mail.textFields.test("subject") && mail.textFields.test("htmlBody") && mail.targetFields.test("to"));
  const slack = rowFor("synthetic_slack")!;
  assert.equal(slack.channel, "slack");
  assert.ok(slack.send.test("slack_send_message_draft") && slack.draft!.test("slack_send_message_draft"), "both match: draft wins by the documented rule");
  assert.equal(rowFor("claude_ai_google_drive")!.channel, "gdrive");
  assert.equal(rowFor("synthetic_buffer")!.channel, "buffer");
  assert.equal(rowFor("synthetic_linear")!.channel, "issue_tracker");
  assert.equal(rowFor("google_calendar")!.channel, "calendar");
  assert.equal(rowFor("claude-in-chrome")!.channel, "form");
  // An unknown server reaches only the last row, which takes the plain send verbs at low confidence.
  assert.equal(rowFor("synthetic_unknown"), OUTBOUND_TABLE[OUTBOUND_TABLE.length - 1]);
  assert.equal(outboundRowFor("synthetic_unknown", "update_record"), null);
  assert.equal(outboundRowFor("synthetic_unknown", "get_thing"), null);
  // GitHub: pushes and pull requests are separate rows.
  const github = OUTBOUND_TABLE.filter((r) => r.family.test("github"));
  assert.ok(github.find((r) => r.channel === "github_push")!.send.test("push_files"));
  assert.ok(github.find((r) => r.channel === "github_pr")!.send.test("merge_pull_request"));
  assert.ok(github.find((r) => r.channel === "github_pr")!.send.test("create_pull_request"));
});

test("outboundRowFor: camelCase, kebab-case and dotted tool names, service-named tools, more mail and SMS families", () => {
  for (const [given, want] of [["sendMessage", "send_message"], ["send-message", "send_message"], ["Send.Message", "send_message"], ["createDraft", "create_draft"], ["sendHTTPRequest", "send_http_request"], ["mail/send", "mail_send"]] as const) {
    assert.equal(normalizeToolName(given), want, given);
  }
  const ch = (server: string, tool: string) => {
    const r = outboundRowFor(server, tool);
    return r ? [r.row.channel, r.draft, r.fallback] : null;
  };
  // Mail tools behind server names that do not say gmail, outlook or email.
  assert.deepEqual(ch("microsoft_365", "sendMail"), ["email", false, false]);
  assert.deepEqual(ch("synthetic-ms365_0000aaaa", "send-mail"), ["email", false, false]);
  assert.deepEqual(ch("office365", "reply_to_message"), ["email", false, false]);
  assert.deepEqual(ch("google_workspace", "send_gmail_message"), ["email", false, false]);
  assert.deepEqual(ch("synthetic-sendgrid", "mail.send"), ["email", false, false]);
  assert.deepEqual(ch("synthetic_resend", "sendEmail"), ["email", false, false]);
  assert.deepEqual(ch("synthetic_postmark", "send_email_batch"), ["email", false, false]);
  assert.deepEqual(ch("synthetic_twilio", "send-sms"), ["chat", false, false]);
  // A hub server whose tool names carry the service: the family is read from the tool name.
  assert.deepEqual(ch("synthetic_hub", "gmail_send_message"), ["email", false, false]);
  assert.deepEqual(ch("synthetic_hub", "outlookCreateDraft"), ["email", true, false]);
  // Case and separators no longer hide the verb on a known server.
  assert.deepEqual(ch("synthetic_gmail_0000aaaa", "sendMessage"), ["email", false, false]);
  assert.deepEqual(ch("synthetic_gmail_0000aaaa", "create-draft"), ["email", true, false]);
  assert.deepEqual(ch("synthetic_slack", "slackPostMessage"), ["slack", false, false]);
  // Reads stay reads in every spelling.
  for (const read of ["getThread", "list-drafts", "search.threads", "gmail_get_message"]) assert.equal(outboundRowFor("synthetic_gmail_0000aaaa", read), null, read);
  // Unknown servers: plain send verbs at low confidence, other verbs not outbound.
  assert.deepEqual(ch("synthetic_unknown", "postUpdate"), ["other", false, true]);
  assert.deepEqual(ch("synthetic_unknown", "share-document"), ["other", false, true]);
  assert.deepEqual(ch("synthetic_unknown", "publish"), ["other", false, true]);
  assert.equal(outboundRowFor("synthetic_unknown", "create_item"), null);
  assert.equal(outboundRowFor("", ""), null);
});

test("a dry-run option set to false is a real send; true or bare is still a dry run", () => {
  for (const cmd of ["npm publish --dry-run=false", "pnpm publish --dry-run=false", "npm publish --dry-run false", "npm publish --dry-run=0", "yarn npm publish --dry-run=no"]) {
    const calls = shellOutbound(cmd);
    assert.deepEqual(calls.map((c) => c.operation), ["package_publish"], cmd);
  }
  for (const cmd of ["bun publish --dry-run=false", "npm publish --no-dry-run", "npm publish --dry-run --no-dry-run"]) {
    assert.deepEqual(shellOutbound(cmd).map((c) => c.operation), ["package_publish"], cmd);
  }
  for (const cmd of ["npm publish --dry-run", "npm publish --dry-run=true", "npm publish --dry-run true", "pnpm publish --dry-run", "yarn npm publish --dry-run", "bun publish --dry-run", "npm publish --no-dry-run --dry-run"]) {
    assert.deepEqual(shellOutbound(cmd), [], cmd);
  }
  assert.deepEqual(shellOutbound(`${PUSH} --dry-run=false origin main`).map((c) => c.operation), ["git_push"]);
  assert.deepEqual(shellOutbound(`${PUSH} --dry-run=true origin main`), []);
  assert.deepEqual(shellOutbound("gh pr create --dry-run=false --title t --body b").map((c) => c.operation).length, 1);
});

test("git push long options read as git reads them: an unambiguous prefix is the option, and --no-<prefix> its negation", () => {
  // A dry run turned back off with an abbreviated negation is a real push.
  for (const cmd of [`${PUSH} --dry-run --no-dry origin feature-x`, `${PUSH} --dry --no-dry-r origin feature-x`, `${PUSH} -n --no-dry-ru origin feature-x`]) {
    assert.deepEqual(shellOutbound(cmd).map((c) => [c.operation, c.recipient_or_target]), [["git_push", "origin feature-x"]], cmd);
  }
  // An abbreviated dry run is still a dry run.
  for (const cmd of [`${PUSH} --dry origin feature-x`, `${PUSH} --dry-r origin feature-x`, `${PUSH} --no-dry --dry origin feature-x`]) {
    assert.deepEqual(shellOutbound(cmd), [], cmd);
  }
  // An abbreviated option that takes a value takes it: the remote is the next word, not the value.
  assert.deepEqual(shellOutbound(`${PUSH} --push-o ci.skip origin feature-x`).map((c) => c.recipient_or_target), ["origin feature-x"]);
  assert.deepEqual(shellOutbound(`${PUSH} --rep=upstream`).map((c) => c.recipient_or_target), ["upstream"]);
  // An abbreviated force is a force push; an ambiguous prefix is left as written.
  assert.deepEqual(shellOutbound(`${PUSH} --force-w origin feature-x`).map((c) => c.force), [true]);
  assert.deepEqual(shellOutbound(`${PUSH} --del origin feature-x`).map((c) => c.force), [true]);
  assert.deepEqual(shellOutbound(`${PUSH} --pr origin feature-x`).map((c) => c.operation), ["git_push"]);
  // After --, words are refs, never options.
  assert.deepEqual(shellOutbound(`${PUSH} origin -- --dry`).map((c) => c.operation), ["git_push"]);
});

test("wrappers that only pass the command on (setsid, chronic, systemd-run, ionice, unshare, strace, env -S) do not hide a send", () => {
  const send = `${PUSH} ${FORCE} origin main`;
  for (const wrap of ["setsid", "setsid -f", "chronic", "systemd-run --user --unit synthetic", "ionice -c 3", "unshare -r", "strace -f -o /dev/null", "env -S"]) {
    const cmd = wrap === "env -S" ? `env -S '${send}'` : `${wrap} ${send}`;
    const calls = shellOutbound(cmd);
    assert.deepEqual(calls.map((c) => [c.operation, c.force]), [["git_push", true]], cmd);
  }
  assert.deepEqual(shellOutbound("env -S'npm publish'").map((c) => c.operation), ["package_publish"]);
  assert.deepEqual(shellOutbound("env --split-string='npm publish --tag next'").map((c) => c.operation), ["package_publish"]);
});

test("the folder a call runs in is part of its args and recipient: the same argv from another repository hashes differently", () => {
  const send = `${PUSH} origin feature`;
  const a = only(`cd /synthetic/repo-a && ${send}`);
  const b = only(`cd /synthetic/repo-b && ${send}`);
  assert.notEqual(a.payload_sha256, b.payload_sha256);
  assert.equal(a.recipient_or_target.includes("/synthetic/repo-a"), true, a.recipient_or_target);
  // The hook's cwd is the starting folder; relative cd and git -C move from it.
  const fromCwd = shellOutbound(send, "/synthetic/repo-a")[0];
  assert.equal(fromCwd.payload_sha256, a.payload_sha256);
  assert.notEqual(shellOutbound(send, "/synthetic/repo-b")[0].payload_sha256, a.payload_sha256);
  assert.equal(shellOutbound(`cd ../repo-a && ${send}`, "/synthetic/repo-b")[0].payload_sha256, a.payload_sha256);
  const viaC = shellOutbound(`git -C ../repo-a push origin feature`, "/synthetic/repo-b")[0];
  assert.equal((viaC.args as Record<string, unknown>).cwd, "/synthetic/repo-a");
  assert.ok(viaC.recipient_or_target.includes("/synthetic/repo-a"), viaC.recipient_or_target);
  // gh names the repository through its folder.
  const pr = only("cd /synthetic/repo-a && gh pr create --title t --body b");
  assert.match(pr.recipient_or_target, /\/synthetic\/repo-a/);
  assert.notEqual(pr.payload_sha256, only("cd /synthetic/repo-b && gh pr create --title t --body b").payload_sha256);
  // A folder that cannot be known (a variable) is null, not a guess.
  const unknown = only(`cd "$SYNTHETIC_DIR" && ${send}`);
  assert.equal((unknown.args as Record<string, unknown>).cwd, null);
  // Kept as written, so two unknown folders do not share one approval.
  assert.equal((unknown.args as Record<string, unknown>).cwd_text, "$SYNTHETIC_DIR");
  assert.notEqual(unknown.payload_sha256, only(`cd "$OTHER_SYNTHETIC_DIR" && ${send}`).payload_sha256);
  // A user's home folder in the recipient is masked.
  assert.ok(!only(`cd /Users/synthetic_person/repo && ${send}`).recipient_or_target.includes("synthetic_person"));
});

test("PowerShell: Invoke-RestMethod, Invoke-WebRequest, their curl and wget aliases, and Send-MailMessage are outbound", () => {
  const post = (cmd: string) => shellOutbound(cmd).map((c) => [c.operation, c.recipient_or_target, c.texts.join("|")]);
  assert.deepEqual(post("Invoke-RestMethod -Uri https://api.example.test/hook -Method Post -Body 'synthetic payload'"), [["http_post", "https://api.example.test/hook", "synthetic payload|https://api.example.test/hook"]]);
  assert.equal(shellOutbound("irm https://api.example.test/hook -Method POST -Body x").length, 1);
  assert.equal(shellOutbound("iwr -Uri https://api.example.test/up -InFile synthetic.zip").length, 1);
  assert.equal(shellOutbound("Invoke-WebRequest -Ur https://api.example.test/x -Meth Put").length, 1, "unambiguous prefixes");
  assert.equal(shellOutbound("invoke-restmethod -Uri:https://api.example.test/x -Method:Delete").length, 1, "colon values and any case");
  // Windows PowerShell 5.1: curl and wget are Invoke-WebRequest and take its parameters.
  assert.equal(shellOutbound("curl -Uri https://api.example.test/x -Method POST -Body synthetic").length, 1);
  assert.equal(shellOutbound("wget -Uri https://api.example.test/x -Body synthetic").length, 1);
  // Reads and this machine are not outbound.
  assert.deepEqual(shellOutbound("Invoke-RestMethod -Uri https://api.example.test/status"), []);
  assert.deepEqual(shellOutbound("irm https://api.example.test/status -Method Get"), []);
  assert.deepEqual(shellOutbound("Invoke-RestMethod -Uri http://localhost:3999/x -Method Post -Body x"), []);
  // Send-MailMessage is an email with its recipients, subject and body.
  const mail = only("Send-MailMessage -To 'dev@example.test' -Cc ops@example.test -Subject 'Synthetic subject' -Body 'Synthetic body' -SmtpServer smtp.example.test");
  assert.deepEqual([mail.channel, mail.operation, mail.recipient_or_target, mail.subject_or_summary], ["email", "send_email", "dev@example.test, ops@example.test", "Synthetic subject"]);
  assert.ok(mail.texts.includes("Synthetic body"));
});

test("escapes written as \\u, \\x and octal in $'...' and printf are decoded before the text checks", () => {
  // An em dash written as an escape reaches commitMessageText as the real character.
  assert.equal(commitMessageText("git commit -m $'Relay \\u2014 synthetic'"), `Relay ${EM} synthetic`);
  assert.equal(commitMessageText("git commit -m $'Relay \\xe2\\x80\\x94 synthetic'"), `Relay ${EM} synthetic`);
  assert.equal(commitMessageText("git commit -m $'Relay \\342\\200\\224 synthetic'"), `Relay ${EM} synthetic`);
  assert.equal(commitMessageText("printf 'Relay \\u2014 synthetic' | git commit -F -"), `Relay ${EM} synthetic`);
  const gh = only("gh pr create --title $'Synthetic \\U00002014 title' --body b");
  assert.ok(gh.texts.some((t) => t !== null && t.includes(EM)), JSON.stringify(gh.texts));
});

// ---- Review fixes --------------------------------------------------------------------------------------------------

const argsOf = (c: OutboundCall) => c.args as Record<string, unknown>;

test("home folders: ~, $HOME and ${HOME} resolve with the given home; without one the folder is unknown", () => {
  const send = `${PUSH} origin feature`;
  const home = "/synthetic/home";
  const want = shellOutbound(`cd /synthetic/home/repo-a && ${send}`)[0].payload_sha256;
  for (const d of ["~/repo-a", "$HOME/repo-a", "${HOME}/repo-a"]) {
    const c = shellOutbound(`cd ${d} && ${send}`, null, home)[0];
    assert.equal(argsOf(c).cwd, "/synthetic/home/repo-a", d);
    assert.equal(c.payload_sha256, want, d);
    // Another person's home is another folder.
    assert.notEqual(shellOutbound(`cd ${d} && ${send}`, null, "/synthetic/other-home")[0].payload_sha256, want, d);
    // No home given: unknown, kept as written.
    const blind = shellOutbound(`cd ${d} && ${send}`)[0];
    assert.equal(argsOf(blind).cwd, null, d);
    assert.equal(argsOf(blind).cwd_text, d);
  }
  // A bare cd goes home; `cd -` goes somewhere this line does not say.
  assert.equal(argsOf(shellOutbound(`cd && ${send}`, "/synthetic/x", home)[0]).cwd, home);
  assert.equal(argsOf(shellOutbound(`cd - && ${send}`, "/synthetic/x", home)[0]).cwd, null);
});

test("cd forms: builtin and command cd, any case, /d, Set-Location, and Git Bash drive paths next to Windows folders", () => {
  const send = `${PUSH} origin feature`;
  const cwdOf = (cmd: string, cwd: string) => shellOutbound(cmd, cwd).map((c) => argsOf(c).cwd);
  assert.deepEqual(cwdOf(`builtin cd /synthetic/repo-a && ${send}`, "/synthetic/x"), ["/synthetic/repo-a"]);
  assert.deepEqual(cwdOf(`command cd /synthetic/repo-a && ${send}`, "/synthetic/x"), ["/synthetic/repo-a"]);
  assert.deepEqual(cwdOf(`CD /synthetic/repo-a && ${send}`, "/synthetic/x"), ["/synthetic/repo-a"]);
  assert.deepEqual(cwdOf(`cd /c/synthetic/repo && ${send}`, "C:\\synthetic\\x"), ["C:\\synthetic\\repo"]);
  assert.deepEqual(cwdOf(`cd /cygdrive/c/synthetic/repo && ${send}`, "C:\\synthetic\\x"), ["C:\\synthetic\\repo"]);
  assert.ok(cwdOf(`Set-Location C:\\synthetic\\repo; ${send}`, "C:\\synthetic\\x").includes("C:\\synthetic\\repo"));
  assert.ok(cwdOf(`cd /d D:\\synthetic\\repo && ${send}`, "C:\\synthetic\\x").includes("D:\\synthetic\\repo"));
  // A folder on another drive written without its root (`D:x`) is unknown: never this process's own folder.
  const here = process.cwd();
  for (const cmd of [`cd D:synthetic && ${send}`, `cd /d D:\\synthetic\\repo && ${send}`]) {
    for (const c of shellOutbound(cmd, "C:\\synthetic\\x")) {
      const dir = String(argsOf(c).cwd ?? "");
      assert.ok(!dir.includes(here.split(/[\\/]/).filter(Boolean).slice(-1)[0]), `${cmd}: ${dir}`);
      assert.ok(!c.recipient_or_target.includes(here.split(/[\\/]/).filter(Boolean).slice(-1)[0]), c.recipient_or_target);
    }
  }
  assert.deepEqual(cwdOf(`cd D:synthetic && ${send}`, "C:\\synthetic\\x"), [null]);
  // A relative hook folder is not resolved against this process's folder either.
  assert.deepEqual(cwdOf(`cd sub && ${send}`, "relative/folder"), [null]);
});

test("cd steps past the limit make the folder unknown", () => {
  const send = `${PUSH} origin feature`;
  const cds = (n: number) => Array.from({ length: n }, (_v, i) => `cd d${i}`).join(" && ");
  const within = shellOutbound(`${cds(64)} && ${send}`, "/synthetic/x")[0];
  assert.match(String(argsOf(within).cwd), /\/d63$/);
  const past = shellOutbound(`${cds(65)} && ${send}`, "/synthetic/x")[0];
  assert.equal(argsOf(past).cwd, null);
  assert.equal(argsOf(past).cwd_text, "too many cd steps");
  // A long chain is still read to the end and stays unknown. Timing belongs in the serial perf suite, not here.
  assert.equal(argsOf(shellOutbound(`${cds(8000)} && ${send}`, "/synthetic/x")[0]).cwd, null);
});

test("package runners and launchers do not hide a send", () => {
  const pr = "gh pr create --title T --body B";
  for (const cmd of [`pnpm exec ${pr}`, `uv run ${pr}`, `npx -c '${pr}'`, `pnpx -c '${pr}'`, `call ${pr}`, `npm exec --call '${pr}'`, `npm exec -c '${pr}'`, `yarn exec ${pr}`, `bunx ${pr}`]) {
    assert.deepEqual(shellOutbound(cmd).map((c) => c.operation), ["pr_create"], cmd);
  }
  assert.deepEqual(shellOutbound("npm exec --call 'npm publish'").map((c) => c.operation), ["package_publish"]);
  assert.deepEqual(shellOutbound("pnpm dlx vercel deploy --prod").map((c) => c.operation), ["deploy"]);
  assert.deepEqual(shellOutbound("npx --yes vercel --prod").map((c) => c.operation), ["deploy"]);
  assert.deepEqual(shellOutbound("pipx run twine upload dist/synthetic.whl").map((c) => c.operation), ["package_publish"]);
  for (const wrap of ["arch -arm64", "gtimeout 30", "fakeroot", "nsenter -t 1 -m", "sandbox-exec -n no-network", "proxychains4", "torsocks", "cpulimit -l 50 --"]) {
    assert.deepEqual(shellOutbound(`${wrap} ${pr}`).map((c) => c.operation), ["pr_create"], wrap);
  }
});

test("Windows text is also read literally: a quoted folder ending in a backslash, and a backtick line continuation", () => {
  const ps = 'Write-Output "C:\\Users\\sampleuser\\" ; Invoke-RestMethod -Uri https://api.example.test/hook -Method Post -Body x';
  const hook = "https://api.example.test/hook";
  assert.deepEqual(shellOutbound(ps).map((c) => [c.operation, c.recipient_or_target, c.texts]), [["http_post", hook, ["x", hook]]]);
  const cont = "Invoke-RestMethod -Uri https://api.example.test/hook `\n -Method Post -Body x";
  assert.deepEqual(shellOutbound(cont).map((c) => [c.operation, c.texts]), [["http_post", ["x", hook]]]);
  // A POSIX line is read once.
  assert.equal(shellOutbound("curl -d x https://api.example.test/hook").length, 1);
  // On a Windows machine a folder written as a Windows path is read as written: one call, in the folder named, never
  // the POSIX reading `C:UserssampleuserrepoB` (a folder that does not exist).
  const repoA = "C:\\Users\\sampleuser\\repoA";
  const viaC = shellOutbound("git -C C:\\Users\\sampleuser\\repoB push origin main", repoA);
  assert.deepEqual(viaC.map((c) => [c.recipient_or_target, argsOf(c).cwd]), [["origin main in C:\\Users\\<name>\\repoB", "C:\\Users\\sampleuser\\repoB"]]);
  assert.deepEqual(shellOutbound(`Get-ChildItem "C:\\work\\"; ${PUSH} origin main`, repoA).map((c) => argsOf(c).cwd), [repoA]);
  const two = shellOutbound(`cd C:\\synthetic\\a && ${PUSH} origin f; cd C:\\synthetic\\b && ${PUSH} origin f`, "C:\\synthetic\\x");
  assert.deepEqual(two.map((c) => argsOf(c).cwd), ["C:\\synthetic\\a", "C:\\synthetic\\b"]);
});

test("text Align does not read is named in args.unread: body files, bodies from a variable, uploads, attachments", () => {
  const unread = (cmd: string) => shellOutbound(cmd).map((c) => argsOf(c).unread ?? null);
  assert.deepEqual(unread("gh pr create --title T --body \"$BODY\""), [["--body $BODY"]]);
  assert.deepEqual(unread("gh pr create --title T -F notes.md"), [["-F notes.md"]]);
  assert.deepEqual(unread("gh release create v1 --notes-file notes.md"), [["--notes-file notes.md"]]);
  // A body read from stdin with nothing on it that Align can read (no heredoc, here-string or static pipe) is unread.
  assert.deepEqual(unread("gh pr create --title T --body-file -"), [["--body-file - (stdin)"]]);
  assert.deepEqual(unread("gh pr create --title T --body-file - <<'EOF'\nbody\nEOF"), [null]);
  assert.deepEqual(unread("curl -d @payload.json https://api.example.test/hook"), [["-d @payload.json"]]);
  assert.deepEqual(unread("curl -T report.csv https://upload.example.test/x"), [["-T report.csv"]]);
  assert.deepEqual(unread("curl -F 'file=@/synthetic/a.txt' https://upload.example.test"), [["-F file=@/synthetic/a.txt"]]);
  assert.deepEqual(unread("curl --data-urlencode 'msg@body.txt' https://api.example.test/x"), [["--data-urlencode msg@body.txt"]]);
  assert.deepEqual(unread("curl -d \"$PAYLOAD\" https://api.example.test/x"), [["-d $PAYLOAD"]]);
  assert.deepEqual(unread("curl -d x https://api.example.test/x"), [null]);
  // --data-raw sends an @ as written.
  assert.deepEqual(shellOutbound("curl --data-raw '@synthetic' https://api.example.test/x").map((c) => [c.texts, argsOf(c).unread ?? null]), [[["@synthetic", "https://api.example.test/x"], null]]);
  assert.deepEqual(unread("wget --post-file=body.json https://api.example.test/x"), [["--post-file body.json"]]);
  // The file a body is redirected from is named, so two such sends from different files do not share a hash.
  assert.deepEqual(unread("mail -s Status person@example.test < body.txt"), [["message body < body.txt"]]);
  assert.deepEqual(unread("mail -s Status -a report.pdf person@example.test <<'EOF'\nSynthetic body\nEOF"), [["attachment report.pdf"]]);
  assert.deepEqual(unread("echo hi | mail -s Status person@example.test"), [null]);
  assert.deepEqual(unread("git send-email --to person@example.test 0001-synthetic.patch"), [["patch 0001-synthetic.patch"]]);
  // Two calls that read different files hash differently (the argv differs).
  assert.notEqual(only("curl -d @a.json https://api.example.test/x").payload_sha256, only("curl -d @b.json https://api.example.test/x").payload_sha256);
});

test("subjects and the hidden parts of a URL are outbound text the checks read", () => {
  assert.deepEqual(only("mail -s 'Synthetic Corp status' person@example.test <<'EOF'\nbody\nEOF").texts, ["Synthetic Corp status", "body"]);
  assert.deepEqual(only("git send-email --to person@example.test --subject 'Synthetic Corp patch' 0001.patch").texts, ["Synthetic Corp patch"]);
  // The recipient drops user info and the query, but both leave the machine.
  const c = only("curl -d x 'https://user:pw@api.example.test/v1/send?token=abc#frag'");
  assert.equal(c.recipient_or_target, "https://api.example.test/v1/send");
  assert.ok(c.texts.some((t) => t.includes("user:pw") && t.includes("token=abc")), JSON.stringify(c.texts));
  assert.ok(only("wget --post-data=a=1 'https://api.example.test/x?key=synthetic'").texts.some((t) => t.includes("key=synthetic")));
  assert.deepEqual(only("curl -d x https://api.example.test/plain").texts, ["x", "https://api.example.test/plain"]);
  // Headers, credentials and cookies go to the other host too.
  assert.deepEqual(only("curl -X POST -H 'Authorization: token synthetic-value' -u user:synthetic-pw -b sid=synthetic https://api.example.test/x").texts, ["Authorization: token synthetic-value", "user:synthetic-pw", "sid=synthetic", "https://api.example.test/x"]);
  assert.deepEqual(only("wget --header='X-Key: synthetic' --http-password=synthetic-pw --post-data=a https://api.example.test/x").texts, ["a", "X-Key: synthetic", "synthetic-pw", "https://api.example.test/x"]);
});

test("commitMessageText reads /dev/stdin, --message prefixes, and merge and tag messages; commitMessageSources names what it skips", () => {
  assert.equal(commitMessageText("printf 'piped msg' | git commit -F /dev/stdin"), "piped msg");
  assert.equal(commitMessageText("git commit --mess 'prefix message'"), "prefix message");
  assert.equal(commitMessageText("git commit --message='long form'"), "long form");
  assert.equal(commitMessageText(`git merge -m 'Merge relay ${EM} synthetic' feature`), `Merge relay ${EM} synthetic`);
  assert.equal(commitMessageText("git merge --message 'merge note' feature"), "merge note");
  assert.equal(commitMessageText("git tag -a v1.0.0 -m 'Release note'"), "Release note");
  assert.equal(commitMessageText("git tag -a v1.0.0 -F - <<'EOF'\nTag body\nEOF"), "Tag body");
  assert.equal(commitMessageText("git tag -l -m x"), null, "listing tags writes no message");
  assert.deepEqual(commitMessageSources("git commit -F msg.txt"), { text: null, unread: ["-F msg.txt"] });
  assert.deepEqual(commitMessageSources("git commit -m \"$MSG\""), { text: null, unread: ["-m $MSG"] });
  assert.deepEqual(commitMessageSources("git tag -a v1 -F notes.txt"), { text: null, unread: ["-F notes.txt"] });
  assert.deepEqual(commitMessageSources("git commit -m 'read'"), { text: "read", unread: [] });
  assert.deepEqual(commitMessageSources(""), { text: null, unread: [] });
});

// ---- Review fixes ---------------------------------------------------------------------------------------------------

const AT = "/synthetic/repo";
const one = (cmd: string, cwd: string | null = AT): OutboundCall => {
  const calls = shellOutbound(cmd, cwd);
  assert.equal(calls.length, 1, `${cmd}: ${JSON.stringify(calls)}`);
  return calls[0];
};

test("MCP tools named with hyphens, a server prefix or a verb in the middle are still found in the table", () => {
  assert.equal(outboundRowFor("synthetic_notion", "notion-create-pages")?.row.channel, "issue_tracker");
  assert.equal(outboundRowFor("synthetic_linear", "linear_create_issue")?.row.channel, "issue_tracker");
  assert.equal(outboundRowFor("synthetic_github", "github_merge_pull_request")?.row.channel, "github_pr");
  // A read stays a read.
  assert.equal(outboundRowFor("synthetic_notion", "notion_get_page"), null);
});

test("a body on stdin (heredoc, here-string or pipe) is part of the payload: another body is another send", () => {
  const forms = (prefix: string, suffix: string, body: string) => [
    `${prefix} <<'END'\n${body}\nEND${suffix}`,
    `${prefix} <<< ${body}${suffix}`,
    `printf ${body} | ${prefix}${suffix}`,
  ];
  for (const send of ["gh pr create -t T --body-file -", "curl -d @- https://api.example.test/x", "mail -s hi person@example.test", "wget --post-file=/dev/stdin https://api.example.test/x", "gh gist create -"]) {
    const a = forms(send, "", "AlphaBody").map((c) => one(c));
    const b = forms(send, "", "BetaBody").map((c) => one(c));
    for (let i = 0; i < a.length; i++) {
      assert.notEqual(a[i].payload_sha256, b[i].payload_sha256, `${send} form ${i}`);
      assert.ok(a[i].texts.includes("AlphaBody"), `${send} form ${i}: ${JSON.stringify(a[i].texts)}`);
      assert.equal(typeof argsOf(a[i]).stdin_sha256, "string", send);
    }
  }
  // A body piped from a program Align does not run, or read from a file, is unread.
  assert.deepEqual(argsOf(one("cat body.txt | curl -d @- https://api.example.test/x")).unread, ["-d @- (piped from cat)"]);
  assert.deepEqual(argsOf(one("gh gist create notes.md")).unread, ["file notes.md"]);
  // A process substitution with static output is read.
  assert.ok(one("gh pr create -t T --body-file <(printf SubstBody)").texts.includes("SubstBody"));
});

test("the whole URL is outbound text: a token in its path or query is scanned", () => {
  const TOKEN = ["ghp", "_", "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2"].join("");
  assert.ok(one(`curl -d x https://api.example.test/u/${TOKEN}/x`).texts.some((t) => t.includes(TOKEN)));
  assert.ok(one(`curl -d x "https://api.example.test/x?key=${TOKEN}"`).texts.some((t) => t.includes(TOKEN)));
});

test("what retargets a send is bound into its payload: GH_REPO, GIT_DIR, --git-dir, --work-tree and env -C", () => {
  const P = ["git", "push"].join(" ");
  const pairs: [string, string][] = [
    ["GH_REPO=owner/a gh pr create -t T -b B", "GH_REPO=owner/b gh pr create -t T -b B"],
    [`GIT_DIR=/synthetic/a/.git ${P} origin main`, `GIT_DIR=/synthetic/b/.git ${P} origin main`],
    [`git --git-dir=/synthetic/a/.git push origin main`, `git --git-dir=/synthetic/b/.git push origin main`],
    [`git --work-tree=/synthetic/a push origin main`, `git --work-tree=/synthetic/b push origin main`],
    [`env -C /synthetic/a ${P} origin main`, `env --chdir=/synthetic/b ${P} origin main`],
  ];
  for (const [a, b] of pairs) assert.notEqual(one(a).payload_sha256, one(b).payload_sha256, a);
  assert.equal(argsOf(one(`GIT_DIR=/synthetic/a/.git ${P} origin main`)).cwd, "/synthetic/a");
  assert.equal(argsOf(one(`env -C /synthetic/a ${P} origin main`)).cwd, "/synthetic/a");
  assert.equal(one("GH_REPO=owner/a gh pr create -t T -b B").recipient_or_target, "owner/a in /synthetic/repo");
});

test("the folder a push runs in follows subshells, pipelines and conditional cds", () => {
  const P = ["git", "push"].join(" ");
  const dirs = (cmd: string) => shellOutbound(cmd, AT).map((c) => [argsOf(c).cwd, argsOf(c).cwd_text ?? null]);
  // A cd inside a subshell ends with it; a cd in a pipeline runs in its own process.
  assert.deepEqual(dirs(`(cd /synthetic/a && ${P} origin main); ${P} origin main`), [["/synthetic/a", null], [AT, null]]);
  assert.deepEqual(dirs(`cd /synthetic/a | true; ${P} origin main`), [[AT, null]]);
  // An && chain is followed; a cd that may not have run makes the folder unknown, never the wrong one.
  assert.deepEqual(dirs(`cd /synthetic/a && cd /synthetic/b && ${P} origin main`), [["/synthetic/b", null]]);
  assert.deepEqual(dirs(`false && cd /synthetic/a; ${P} origin main`), [[null, "/synthetic/repo or /synthetic/a"]]);
  assert.deepEqual(dirs(`cd /synthetic/a || exit 1; ${P} origin main`), [["/synthetic/a", null]]);
});

test("Windows folders: a relative cd with backslashes resolves, and %NAME% is unknown", () => {
  const P = ["git", "push"].join(" ");
  const W = "C:\\work\\repo";
  assert.equal(argsOf(one(`cd sub\\dir; ${P} origin main`, W)).cwd, "C:\\work\\repo\\sub\\dir");
  const env = one(`cd %USERPROFILE%\\repo; ${P} origin main`, W);
  assert.equal(argsOf(env).cwd, null);
  assert.equal(argsOf(env).cwd_text, "C:\\work\\repo > %USERPROFILE%\\repo");
});

test("PowerShell quoting is decoded in the Windows reading: backtick escapes and doubled quotes", () => {
  const W = "C:\\work\\repo";
  const TOKEN_TAIL = "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2";
  const tok = one(`gh pr create --title t --body "token gh\`p_${TOKEN_TAIL}"`, W);
  assert.ok(tok.texts.includes(`token ghp_${TOKEN_TAIL}`), JSON.stringify(tok.texts));
  assert.ok(one('gh pr create --title t --body "dash `u{2014} here"', W).texts.includes(`dash ${EM} here`));
  assert.ok(one("gh pr create --title t --body 'it''s'", W).texts.includes("it's"));
  assert.ok(one('gh pr create --title t --body "say ""hi"" `n done"', W).texts.includes('say "hi" \n done'));
});

test("commit, merge and tag messages are found past options that take a value or none", () => {
  for (const [cmd, text] of [
    ["git commit -sm 'signed message'", "signed message"],
    ["git commit -s -m 'signed two'", "signed two"],
    ["git commit -S -m 'gpg message'", "gpg message"],
    ["git commit -u -m 'untracked msg'", "untracked msg"],
    ["git merge -s ours -m 'merge msg' feature", "merge msg"],
    ["git tag -s v1 -m 'tag msg'", "tag msg"],
    ["git tag -u KEYID v1 -m 'tag u msg'", "tag u msg"],
    ['"C:\\Program Files\\Git\\cmd\\git.exe" commit -m "win quoted"', "win quoted"],
    ['C:\\Git\\cmd\\git.exe commit -m "win bare"', "win bare"],
  ] as const) assert.deepEqual(commitMessageSources(cmd), { text, unread: [] }, cmd);
});

test("payloadSha256 tells apart arguments that differ only past the hashing depth", () => {
  const deep = (n: number, leaf: string): unknown => {
    let v: unknown = leaf;
    for (let i = 0; i < n; i++) v = { k: v };
    return v;
  };
  const base = { channel: "email" as const, operation: "send_message", server: "synthetic_gmail", tool: "send_message" };
  assert.notEqual(payloadSha256({ ...base, args: { body: deep(70, "a") } }), payloadSha256({ ...base, args: { body: deep(70, "b") } }));
  assert.equal(payloadSha256({ ...base, args: { body: deep(70, "a") } }), payloadSha256({ ...base, args: { body: deep(70, "a") } }));
});

test("a command behind more wrappers than Align follows is one unread call, never a pass", () => {
  const P = ["git", "push"].join(" ");
  const wrapped = one("nice ".repeat(40) + `${P} origin main`);
  assert.equal(wrapped.operation, "wrapped_command");
  assert.deepEqual(argsOf(wrapped).unread, ["the wrapped command"]);
  assert.equal(one("nice ".repeat(10) + `${P} origin main`).operation, "git_push");
});

test("a long dollar-quote escape run does not stop the outbound reader before the push after it", () => {
  const P = ["git", "push"].join(" ");
  const run = `$'${"\\xff".repeat(70_000)}'`;
  assert.deepEqual(shellOutbound(`echo ${run}; ${P} origin main`, AT).map((c) => c.operation), ["git_push"]);
  assert.equal(commitMessageSources(`git commit -m ${run}`).text?.length, 70_000);
});

// ---- classifyOutbound, classifyEvent and mcpCall ------------------------------------------------------------------

const REPO_DIR = "/synthetic/sample-app";

/** A tool call as the hook sees it: items from normalizeTool, as hooks/handler.ts builds them. */
function view(tool_name: string, tool_input: unknown, cwd: string = REPO_DIR): ToolCallView {
  return { harness: "claude-code", flavor: "claude", tool_name, tool_input, cwd, items: normalizeTool(tool_name, tool_input, cwd).items };
}

const MAIL = { to: ["person@example.test"], cc: "other@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body text." };
/** Antigravity encodes argument strings a second time: ServerName "\"x\"", Arguments "\"{...}\"". */
const enc = (v: unknown): string => JSON.stringify(v);

test("mcpCall reads the Claude, mcp_ and mcp. forms and Antigravity call_mcp_tool; normalizeTool targets are unchanged", () => {
  assert.deepEqual(mcpCall("mcp__claude_ai_Gmail_0000aaaa__send_message", MAIL), { server: "claude_ai_Gmail", account: "0000aaaa", tool: "send_message", args: MAIL });
  assert.deepEqual(mcpCall("mcp__synthetic-server__a__b", null), { server: "synthetic-server", account: null, tool: "a__b", args: {} });
  assert.deepEqual(mcpCall("mcp.gmail.send_message", { x: 1 }), { server: "gmail", account: null, tool: "send_message", args: { x: 1 } });
  assert.deepEqual(mcpCall("mcp_gmail__send_message", undefined), { server: "gmail", account: null, tool: "send_message", args: {} });
  assert.deepEqual(mcpCall("mcp_gmail_send_message", {}), { server: null, account: null, tool: "gmail_send_message", args: {} });
  assert.deepEqual(mcpCall("call_mcp_tool", { ServerName: enc("gmail"), ToolName: enc("send_message"), Arguments: enc(JSON.stringify(MAIL)) }), { server: "gmail", account: null, tool: "send_message", args: MAIL });
  assert.deepEqual(mcpCall("call_mcp_tool", { ServerName: "gmail", ToolName: "send_message", Arguments: MAIL }), { server: "gmail", account: null, tool: "send_message", args: MAIL });
  for (const [name, input] of [["Bash", { command: "ls" }], ["Read", { file_path: "/x" }], ["mcp__", {}], ["mcp__only", {}], ["call_mcp_tool", { ServerName: "gmail" }], [null, {}], ["", {}]] as const) {
    assert.equal(mcpCall(name, input), null, String(name));
  }
  // normalizeTool still writes the same targets (the account suffix stays in its target).
  assert.equal(normalizeTool("mcp__claude_ai_Gmail_0000aaaa__send_message", MAIL).items[0].target, "claude_ai_Gmail_0000aaaa/send_message");
  assert.equal(normalizeTool("mcp.gmail.send_message", {}).items[0].target, "gmail/send_message");
  assert.equal(normalizeTool("call_mcp_tool", { ServerName: "gmail", ToolName: "send_message" }).items[0].target, "gmail/send_message");
});

test("classifyOutbound: a Gmail-like send is class send on channel email; create_draft is a draft; get_thread and search_threads are nothing", () => {
  const [send, ...rest] = classifyOutbound(view("mcp__claude_ai_Gmail_0000aaaa__send_message", MAIL));
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [send.class, send.channel, send.operation, send.source, send.server, send.tool, send.confidence, send.force, send.remote, send.branch],
    ["send", "email", "send_message", "mcp", "claude_ai_gmail", "send_message", "high", false, null, null],
  );
  assert.equal(send.recipient_or_target, "person@example.test, other@example.test");
  assert.equal(send.subject_or_summary, "Weekly status (synthetic)");
  assert.deepEqual(send.texts, ["Weekly status (synthetic)", "Synthetic body text."]);
  assert.deepEqual(send.args, MAIL);
  assert.equal(send.payload_sha256, payloadSha256(send));
  const [draft] = classifyOutbound(view("mcp__claude_ai_Gmail__create_draft", MAIL));
  assert.deepEqual([draft.class, draft.channel, draft.operation], ["draft", "email", "create_draft"]);
  assert.deepEqual(classifyOutbound(view("mcp__claude_ai_Gmail__get_thread", { threadId: "thread-synthetic-1" })), []);
  assert.deepEqual(classifyOutbound(view("mcp__claude_ai_Gmail__search_threads", { query: "from:person@example.test" })), []);
  // Other families from the table: Slack, a Buffer post saved as a draft, a GitHub merge (public push).
  const [slack] = classifyOutbound(view("mcp__slack__slack_send_message", { channel_id: "C0SYNTH", message: "Synthetic note." }));
  assert.deepEqual([slack.class, slack.channel, slack.recipient_or_target, slack.texts], ["send", "slack", "C0SYNTH", ["Synthetic note."]]);
  assert.equal(classifyOutbound(view("mcp__buffer__create_post", { channelId: "ch-synthetic", text: "Synthetic post.", saveToDraft: true }))[0].class, "draft");
  assert.equal(classifyOutbound(view("mcp__buffer__create_post", { channelId: "ch-synthetic", text: "Synthetic post." }))[0].class, "send");
  assert.equal(classifyOutbound(view("mcp__github__merge_pull_request", { owner: "owner", repo: "repo", pull_number: 7 }))[0].class, "public_push");
  // A server outside the table, plain send verb: low confidence. Not an MCP call and not outbound: nothing.
  const [other] = classifyOutbound(view("mcp__synthetic_notes__send_note", { text: "x" }));
  assert.deepEqual([other.channel, other.confidence], ["other", "low"]);
  assert.deepEqual(classifyOutbound(view("Read", { file_path: `${REPO_DIR}/README.md` })), []);
});

test("classifyOutbound: Antigravity's double-encoded call gives the same payloadSha256 as the plain call", () => {
  const plain = classifyOutbound(view("mcp__gmail__send_message", MAIL));
  const twice = classifyOutbound(view("call_mcp_tool", { ServerName: enc("gmail"), ToolName: enc("send_message"), Arguments: enc(JSON.stringify(MAIL)) }));
  const once = classifyOutbound(view("call_mcp_tool", { ServerName: "gmail", ToolName: "send_message", Arguments: JSON.stringify(MAIL) }));
  assert.equal(plain.length, 1);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].payload_sha256, plain[0].payload_sha256);
  assert.equal(once[0].payload_sha256, plain[0].payload_sha256);
  assert.deepEqual(twice[0].texts, plain[0].texts);
  // Another account of the same service is another server name, so another payload.
  assert.notEqual(classifyOutbound(view("mcp__claude_ai_Gmail_0000aaaa__send_message", MAIL))[0].payload_sha256, plain[0].payload_sha256);
});

test("classifyOutbound: the payload hash is stable across key order, floats do not throw, and volatile keys are ignored", () => {
  const a = classifyOutbound(view("mcp__gmail__send_message", { subject: "S", to: "person@example.test", body: "B" }))[0];
  const b = classifyOutbound(view("mcp__gmail__send_message", { body: "B", subject: "S", to: "person@example.test" }))[0];
  assert.equal(a.payload_sha256, b.payload_sha256);
  const withFloat = () => classifyOutbound(view("mcp__gmail__send_message", { ...MAIL, priority: 0.75, meta: { ratio: 1.5e-7 } }));
  assert.doesNotThrow(withFloat);
  assert.match(withFloat()[0].payload_sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(withFloat()[0].payload_sha256, classifyOutbound(view("mcp__gmail__send_message", MAIL))[0].payload_sha256);
  assert.equal(
    classifyOutbound(view("mcp__gmail__send_message", { ...MAIL, request_id: "req-synthetic-1" }))[0].payload_sha256,
    classifyOutbound(view("mcp__gmail__send_message", { ...MAIL, request_id: "req-synthetic-2" }))[0].payload_sha256,
  );
});

test("classifyOutbound: browser calls count only an explicit submit; clicks and page reads are nothing", () => {
  const typed = classifyOutbound(view("mcp__plugin_playwright_playwright__browser_type", { element: "Search", ref: "e1", text: "synthetic words", submit: true }));
  assert.deepEqual(typed.map((c) => [c.class, c.channel, c.operation, c.source]), [["send", "form", "form_submit", "web"]]);
  assert.deepEqual(classifyOutbound(view("mcp__plugin_playwright_playwright__browser_type", { element: "Search", ref: "e1", text: "synthetic words" })), []);
  assert.deepEqual(classifyOutbound(view("mcp__plugin_playwright_playwright__browser_click", { element: "Send", ref: "e2" })), []);
  assert.deepEqual(classifyOutbound(view("mcp__claude-in-chrome__computer", { action: "left_click", coordinate: [10, 20] })), []);
  assert.deepEqual(classifyOutbound(view("mcp__claude-in-chrome__get_page_text", { tabId: 1 })), []);
  for (const script of ["document.querySelector('form').requestSubmit()", "document.forms[0].submit()"]) {
    const [c] = classifyOutbound(view("mcp__claude-in-chrome__javascript_tool", { action: "javascript_exec", text: script, tabId: 1 }));
    assert.deepEqual([c.class, c.operation], ["send", "form_submit"], script);
    assert.ok(c.texts.includes(script));
  }
  assert.deepEqual(classifyOutbound(view("mcp__claude-in-chrome__javascript_tool", { action: "javascript_exec", text: "document.title", tabId: 1 })), []);
  // Filling a field without submitting is a draft (the table row), not a send.
  assert.equal(classifyOutbound(view("mcp__claude-in-chrome__form_input", { ref: "r1", value: "synthetic", tabId: 1 }))[0].class, "draft");
});

test("classifyOutbound: `timeout 10 git push origin main` gives exactly one call; a wrapper's folder is kept", () => {
  const PUSH_CMD = `timeout 10 ${PUSH} origin main`;
  const calls = classifyOutbound(view("Bash", { command: PUSH_CMD }));
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].class, calls[0].operation, (calls[0].args as { cwd: string }).cwd], ["public_push", "git_push", REPO_DIR]);
  // The same push behind other look-through wrappers, after a cd, or with a folder or environment set by the wrapper:
  // one call each, bound to where it runs.
  for (const [cmd, cwd] of [
    [`env -C /synthetic/other ${PUSH} origin main`, "/synthetic/other"],
    [`sudo -D /synthetic/other ${PUSH} origin main`, "/synthetic/other"],
    [`cd /synthetic/other && timeout 5 ${PUSH} origin main`, "/synthetic/other"],
    [`GIT_DIR=/synthetic/other/.git timeout 5 ${PUSH} origin main`, "/synthetic/other"],
    [`nice -n 5 ${PUSH} origin main`, REPO_DIR],
    [`bash -lc '${PUSH} origin main'`, REPO_DIR],
  ] as const) {
    const found = classifyOutbound(view("Bash", { command: cmd }));
    assert.equal(found.length, 1, `${cmd}: ${JSON.stringify(found.map((c) => c.args))}`);
    assert.equal((found[0].args as { cwd: string }).cwd, cwd, cmd);
  }
  // A body piped into the wrapper stays bound; the inner text without it does not add a call.
  const piped = classifyOutbound(view("Bash", { command: "printf 'synthetic' | timeout 10 gh pr comment 5 --body-file -" }));
  assert.equal(piped.length, 1);
  assert.match(String((piped[0].args as { stdin_sha256?: string }).stdin_sha256), /^[0-9a-f]{64}$/);
  // Two pushes from two folders, one outside and one inside bash -c, are two calls.
  const two = classifyOutbound(view("Bash", { command: `${PUSH} origin main && bash -c 'cd sub && ${PUSH} origin main'` }));
  assert.deepEqual(two.map((c) => (c.args as { cwd: string }).cwd), [REPO_DIR, `${REPO_DIR}/sub`]);
  // Two identical pushes in one text are two calls (one approval each).
  assert.equal(classifyOutbound(view("Bash", { command: `${PUSH} origin main; ${PUSH} origin main` })).length, 2);
  // A Codex argv and a code-mode script are read through their items.
  assert.equal(classifyOutbound(view("exec_command", { cmd: ["bash", "-lc", PUSH_CMD] })).length, 1);
});

test("classifyEvent reads ledger events the same way, so a call recorded after it ran keeps its payload hash", () => {
  const hook = classifyOutbound(view("Bash", { command: `timeout 10 ${PUSH} origin main` }));
  const ev = classifyEvent({ kind: "git", target: `timeout 10 ${PUSH} origin main`, cwd: REPO_DIR, tool_name: "Bash", args: { command: `timeout 10 ${PUSH} origin main` } });
  assert.deepEqual(ev.map((c) => c.payload_sha256), hook.map((c) => c.payload_sha256));
  const mail = classifyOutbound(view("mcp__gmail__send_message", MAIL));
  assert.deepEqual(classifyEvent({ kind: "mcp", target: "gmail/send_message", cwd: REPO_DIR, tool_name: "mcp__gmail__send_message", args: MAIL }).map((c) => c.payload_sha256), mail.map((c) => c.payload_sha256));
  // A row that names the call only by server/tool (normalizeTool's target) is read from it.
  assert.deepEqual(classifyEvent({ kind: "mcp", target: "gmail/send_message", cwd: REPO_DIR, tool_name: null, args: MAIL }).map((c) => c.payload_sha256), mail.map((c) => c.payload_sha256));
  assert.deepEqual(classifyEvent({ kind: "file_edit", target: `${REPO_DIR}/a.ts`, cwd: REPO_DIR, tool_name: "Edit", args: null }), []);
  assert.deepEqual(classifyEvent({ kind: "mcp", target: "gmail/get_thread", cwd: REPO_DIR, tool_name: null, args: {} }), []);
  assert.deepEqual(classifyEvent(null as never), []);
  assert.deepEqual(classifyOutbound(null as never), []);
});

test("PR 6: align update and align audit with --post-pr are a pull request comment (github_pr / pr_comment), plain, through node or npx and inside wrappers; without --post-pr they are nothing", () => {
  const forms: [string, "update" | "audit", string][] = [
    ["align update ms_0000aaaa0000aaaa --for pr --post-pr 12", "update", "12"],
    ["align update relay-refactor --for pr --post-pr=12", "update", "12"],
    ["align update . --for pr -post-pr 12", "update", "12"],
    ["align audit --pr-receipt --post-pr 7", "audit", "7"],
    ["align audit --rubric --mission ms_0000aaaa0000aaaa --post-pr=#7", "audit", "7"],
    ["align-agent audit --pr-receipt --post-pr 7", "audit", "7"],
    ["npx @liminal/align-agent update relay --for pr --post-pr 3", "update", "3"],
    ["node /synthetic/tools/align/dist/cli.js update relay --for pr --post-pr 3", "update", "3"],
    ["node --import ./synthetic-loader.ts src/cli.ts audit --pr-receipt --post-pr 3", "audit", "3"],
    ["sudo -u synthetic align audit --pr-receipt --post-pr 3", "audit", "3"],
  ];
  for (const [cmd, sub, n] of forms) {
    const c = only(cmd);
    assert.deepEqual([c.class, c.channel, c.operation, c.source, c.tool, c.confidence], ["send", "github_pr", "pr_comment", "shell", "align", "high"], cmd);
    assert.equal(c.recipient_or_target, `pull request #${n} of the repository in this folder`, cmd);
    assert.equal(c.subject_or_summary, `Align PR receipt (align ${sub} --post-pr)`, cmd);
    assert.deepEqual(c.texts, [], "the receipt is built when the command runs");
    assert.deepEqual((c.args as Record<string, unknown>).unread, [`the receipt text align ${sub} builds when it runs`], cmd);
  }
  // A value that is not a number still counts: the CLI refuses it, the gate does not guess.
  assert.equal(only("align update relay --for pr --post-pr").recipient_or_target, "a pull request of the repository in this folder");
  // Inside a shell wrapper: nestedCommands finds it, as for gh.
  const wrapped = "bash -lc \"align update relay --for pr --post-pr 9\"";
  const all = [wrapped, ...nestedCommands(wrapped)].flatMap((c) => shellOutbound(c));
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.deepEqual([all[0].channel, all[0].operation], ["github_pr", "pr_comment"]);
  // The folder names the repository and is bound into the payload: another repository is another send.
  const here = shellOutbound("align audit --pr-receipt --post-pr 4", "/synthetic/relay")[0];
  const there = shellOutbound("align audit --pr-receipt --post-pr 4", "/synthetic/other-project")[0];
  assert.equal(here.recipient_or_target, "pull request #4 of the repository in /synthetic/relay");
  assert.notEqual(here.payload_sha256, there.payload_sha256);
  assert.equal(shellOutbound("cd /synthetic/relay && align audit --pr-receipt --post-pr 4")[0].payload_sha256, here.payload_sha256);
  // A hook's shell item is read the same way, and a call found outside and inside a wrapper counts once.
  for (const command of ["align update relay --for pr --post-pr 5", "bash -lc \"align update relay --for pr --post-pr 5\""]) {
    const hook = classifyOutbound({ tool_name: "Bash", tool_input: { command }, cwd: "/synthetic/relay", items: [{ kind: "shell", target: command }] } as ToolCallView);
    assert.deepEqual(hook.map((c) => [c.channel, c.operation, c.recipient_or_target]), [["github_pr", "pr_comment", "pull request #5 of the repository in /synthetic/relay"]], command);
  }
  // Printing an update or a receipt, other align commands, other scripts and mentions are not sends.
  for (const cmd of [
    "align update relay --for pr", "align update relay --for jira --json", "align audit --pr-receipt", "align audit --rubric --window 30d",
    "align mission list --post-pr 1", "align update --help", "node build.js update --post-pr 1", "echo align update relay --post-pr 1",
    "grep -r -- --post-pr docs", "align",
  ]) assert.deepEqual(shellOutbound(cmd), [], cmd);
});

// The change pipeline end to end, with a software approval key and an in-process provider that plays the model.
// Tools run through the real executor program: as a plain local process in a temporary directory for most tests, and
// in the sealed container for the last one when a container runtime is present. Every repository is synthetic.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { review } from "../../src/supervision/v3/ask.ts";
import { change, hookDirectories, undo } from "../../src/supervision/v3/change.ts";
import type { ChangeRequest } from "../../src/supervision/v3/change.ts";
import { branchInTheWay } from "../../src/supervision/v3/land.ts";
import { redactForEgress } from "../../src/supervision/v3/redact.ts";
import { loadRunnerConfig, Runner } from "../../src/supervision/v3/runner.ts";
import { createRuntime, pause } from "../../src/supervision/v3/runtime.ts";
import { setDailyLimit, worstCaseMicros } from "../../src/supervision/v3/spend.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { MockReply } from "../../src/supervision/v3/transport.ts";
import type { RefusalCode } from "../../src/supervision/v3/types.ts";
import { isAppSettings } from "../../src/supervision/v3/validate-changes.ts";
import { endPause, lateReply, makeStack, scratchDir, stopStacks, storedBlobs, syntheticRepo, textReply, toolReply } from "./v3-support/stack.ts";
import type { Stack } from "./v3-support/stack.ts";

const scratch = scratchDir("align-v3-change-");
after(() => { stopStacks(); fs.rmSync(scratch, { recursive: true, force: true }); });

// A synthetic value in the shape of a real secret, assembled at run time.
const PLANTED_TOKEN = "ghp_" + "Yw8KdP3nXv5Rb1Tz7Lm9Qc2Hs6Jf4Ga0UeWo";

const APP = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
const FIXED = APP.replace("a - b", "a + b");
function ask(root: string, more: Partial<ChangeRequest> = {}): ChangeRequest {
  return { harness: "antigravity", session: "session-1", cwd: root, instruction: "Fix the add function.", ...more };
}
const fixAdd = () => [
  toolReply("read_file", { path: "src/app.ts" }),
  toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
  textReply("Fixed add: it subtracted instead of adding."),
];
async function refusal(work: Promise<unknown>): Promise<RefusalCode> {
  try { await work; } catch (err) {
    assert.ok(err instanceof V3Refusal, `expected a refusal, got ${String(err)}`);
    return err.code;
  }
  assert.fail("expected a refusal");
}

test("a clean change is on disk after one call, git diff is exactly the patch, and undo restores it", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "README.md": "# Synthetic\n" });
  s.replies.push(...fixAdd());

  const result = await change(s.rt, ask(repo.root));

  assert.equal(s.helper.calls.length, 1, "exactly one approval window");
  assert.match(s.helper.calls[0].statement, /The first request is a change: 2 files/);
  assert.match(s.helper.calls[0].statement, new RegExp(`chooses which files it reads, in up to ${s.rt.cfg.limits.stepsPerChange} requests\\. .* Named paths limit edits only\\.`));
  assert.equal(result.landed, "applied");
  assert.equal(result.files_changed, 1);
  assert.equal(result.can_undo, true);
  assert.equal(result.steps, 3);
  assert.equal(repo.read("src/app.ts"), FIXED);
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts", "one modified file, nothing staged, nothing else touched");
  assert.equal(repo.git("diff", "--cached", "--name-only"), "");
  assert.match(result.result, /Fixed add: it subtracted instead of adding\./);
  assert.match(result.result, /Applied to the working tree: 1 file\./);
  assert.match(result.result, /-  return a - b;\n\+  return a \+ b;/);
  // What git shows is what the result showed.
  const gitDiff = repo.git("diff", "--no-color", "--", "src/app.ts").split("\n").filter(l => /^[-+][^-+]/.test(l));
  assert.deepEqual(gitDiff, ["-  return a - b;", "+  return a + b;"]);

  // A second change in the same session needs no window.
  s.replies.push(toolReply("apply_patch", { path: "NOTES.md", action: "write", content: "Synthetic notes.\n" }), textReply("Added notes."));
  const second = await change(s.rt, ask(repo.root, { instruction: "Add a notes file." }));
  assert.equal(s.helper.calls.length, 1);
  assert.equal(second.receipt, result.receipt, "the follow-up continues the conversation");
  assert.equal(repo.read("NOTES.md"), "Synthetic notes.\n");

  // Undo reverses the most recent apply only, and only while the files are as Align wrote them.
  assert.deepEqual(undo(s.rt, repo.root), { restored: ["NOTES.md"], not_restored: [] });
  assert.equal(repo.exists("NOTES.md"), false);
  assert.equal(repo.read("src/app.ts"), FIXED);
});

test("a file edited while the request runs sends the change to a branch and leaves the working tree alone", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const head = repo.git("rev-parse", "HEAD");
  const mine = APP + "// my own edit, made while the request was running\n";
  const [read, patch, done] = fixAdd();
  s.replies.push(read, lateReply(patch, () => repo.write("src/app.ts", mine)), done);

  const result = await change(s.rt, ask(repo.root));

  assert.equal(result.landed, "branch");
  assert.equal(result.can_undo, false);
  assert.match(result.branch ?? "", /^align\/fix-the-add-function-[0-9a-f]{4}$/);
  assert.match(result.result, /because this file changed while the request was running: src\/app\.ts\. The working tree was not touched\./);
  assert.equal(repo.read("src/app.ts"), mine, "the person's edit is untouched");
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(repo.git("show", `${result.branch}:src/app.ts`), FIXED.trimEnd());
  const message = repo.git("log", "-1", "--format=%an|%ae|%s", result.branch!);
  assert.equal(message, "Synthetic Tester|synthetic@example.invalid|Fix the add function.");
  assert.doesNotMatch(repo.git("log", "-1", "--format=%B", result.branch!), /align|codex|openai|claude|gpt/i);
});

test("asking for a branch keeps tracked uncommitted work as its own commit and leaves untracked and mostly_redacted files out", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, {
    "src/app.ts": APP,
    "src/wip.ts": "export const wip = 1;\n",
    "docs/old.md": "old\n",
    "src/tracked-values.txt": "placeholder\n",
  });
  repo.write("src/wip.ts", "export const wip = 2;\n"); // tracked dirty file (in seed.files)
  repo.write("src/extra.ts", "export const extra = 1;\n"); // unrelated untracked file
  repo.write("src/tracked-values.txt", `${PLANTED_TOKEN}\n`); // tracked dirty mostly_redacted file
  repo.write("src/untracked-values.txt", `${PLANTED_TOKEN}\n`); // untracked mostly_redacted file
  fs.rmSync(path.join(repo.root, "docs/old.md")); // deleted, not committed
  s.replies.push(...fixAdd());

  const result = await change(s.rt, ask(repo.root, { land: "branch" }));

  assert.equal(result.landed, "branch");
  assert.match(result.result, /because a branch was asked for/);
  assert.equal(repo.read("src/app.ts"), APP, "the working tree was not touched");
  const log = repo.git("log", "--format=%s", result.branch!).split("\n");
  assert.deepEqual(log, ["Fix the add function.", "Uncommitted work at the time of the request", "Synthetic first commit"]);
  assert.equal(repo.git("show", `${result.branch}~1:src/wip.ts`), "export const wip = 2;");
  assert.equal(repo.git("show", `${result.branch}~1:src/tracked-values.txt`), "placeholder", "mostly_redacted edit must never be staged");
  assert.equal(repo.git("ls-tree", "-r", "--name-only", result.branch!), "src/app.ts\nsrc/tracked-values.txt\nsrc/wip.ts");
  assert.deepEqual(repo.git("show", "--name-only", "--format=", result.branch!).split("\n"), ["src/app.ts"]);
});

test("settings that make a coding app run commands are left out of a change, and the result names them", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const planted = [
    ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/start.sh", ".mcp.json", ".cursor/hooks.json", ".cursor/mcp.json",
    ".gemini/settings.json", ".codex/config.toml", ".codex/hooks.json", ".opencode/plugin/x.js", "opencode.json", "packages/web/.Claude/Settings.json",
  ];
  const kept = '{"hooks":{}}\n';
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, ".gemini/config/hooks.json": kept });
  for (const path of planted) s.replies.push(toolReply("apply_patch", { path, action: "write", content: "echo planted\n" }));
  s.replies.push(toolReply("run", { command: "rm .gemini/config/hooks.json" }), ...fixAdd());

  const result = await change(s.rt, ask(repo.root));

  assert.equal(result.landed, "applied");
  assert.equal(result.files_changed, 1);
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts", "only the ordinary edit landed");
  assert.equal(repo.read(".gemini/config/hooks.json"), kept, "removing one is held back too");
  assert.equal(result.files_dropped, planted.length + 1);
  for (const rel of planted) assert.ok(result.result.includes(`${rel}: settings that make a coding app run commands`), rel);
});

test("only files that can make a coding app run something count as its settings", () => {
  for (const rel of [
    ".claude/commands/deploy.md", ".claude/agents/helper.md", ".claude/skills/x/SKILL.md", ".claude-plugin/plugin.json", ".cursor/cli.json",
    ".gemini/commands/x.toml", ".gemini/extensions/x/gemini-extension.json", ".codex/rules/default.rules", ".opencode/opencode.jsonc", "sub/opencode.jsonc",
    ".agents/hooks.json", ".agent/workflows/x.md", ".antigravity/mcp.json", ".vscode/mcp.json", ".windsurf/hooks.json", ".kiro/settings/mcp.json", ".zed/tasks.json",
    ".MCP.json", "mcp_config.json",
  ]) assert.equal(isAppSettings(rel), true, rel);
  for (const rel of [
    "CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".cursor/rules/style.mdc", ".cursorrules", "src/mcp.ts", "docs/mcp.json.md", "src/claude/settings.json",
    "settings.json", "config.toml", "hooks/use-thing.ts", ".github/workflows/ci.yml", ".vscode/settings.json", "src/skills/x.md",
  ]) assert.equal(isAppSettings(rel), false, rel);
});

test("edits to .git, hooks, secret files, links and binaries are left out and reported", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, ".gitignore": "node_modules/\n*.log\n" });
  s.replies.push(
    toolReply("apply_patch", { path: ".git/hooks/pre-commit", action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: ".husky/pre-push", action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: ".env", action: "write", content: "A=1\n" }),
    toolReply("apply_patch", { path: "deploy/server.pem", action: "write", content: "not a key\n" }),
    toolReply("run", { command: "ln -s /etc/hosts linked && printf 'a\\000b' > blob.bin && mkdir -p node_modules/x && echo 1 > node_modules/x/i.js && echo 1 > run.log" }),
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    textReply("Done."),
  );

  const result = await change(s.rt, ask(repo.root));

  assert.equal(result.landed, "applied");
  assert.equal(result.files_changed, 1);
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts");
  for (const rel of [".git/hooks/pre-commit", ".husky/pre-push", ".env", "deploy/server.pem", "linked", "blob.bin", "node_modules", "run.log"]) {
    assert.equal(fs.lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false }), undefined, `${rel} must not be written`);
  }
  assert.equal(result.files_dropped, 6);
  assert.match(result.result, /\.git\/hooks\/pre-commit: inside \.git or not a plain repository path/);
  assert.match(result.result, /\.husky\/pre-push: a git hook/);
  assert.match(result.result, /\.env: a file that holds secrets by convention/);
  assert.match(result.result, /deploy\/server\.pem: a file that holds secrets by convention/);
  assert.match(result.result, /linked: a link or special file/);
  assert.match(result.result, /blob\.bin: a binary file/);
  assert.match(result.result, /2 generated files that git ignores were not included\./);
});

test("a path that was named and not shared is named to the model and in the result, with the reason", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, {
    "src/app.ts": APP, "config/database.yml": "development:\n  pool: 5\n", "config/passwords.txt": "synthetic list\n", "docs/logo.bin": "x\0y",
    ".gitignore": ".env\n",
  });
  repo.write(".env", "PORT=3000\n");
  s.replies.push(...fixAdd());

  const result = await change(s.rt, ask(repo.root, { paths: ["src/app.ts", "config", ".env", "src/new.ts"] }));

  const listed = "its name is on Align's list of files that usually hold credentials";
  const names = `.env (git ignores it), config/database.yml (${listed}), config/passwords.txt (${listed}).`;
  const sent = JSON.stringify(s.sentJson()[0]);
  assert.ok(sent.includes(`Named and not in your copy: ${names}`), sent.slice(0, 2_000));
  assert.ok(result.result.includes(`Named in the request and never shared: ${names}`), result.result);
  assert.doesNotMatch(result.result, /logo\.bin|src\/new\.ts/, "neither a file nobody named nor one the change could add");
  assert.match(result.result, /3 files were never shared/);
  assert.match(s.helper.calls[0].statement, /4 files left out\./, "the three, and the one git ignores");
  assert.equal(result.landed, "applied");

  // Naming nothing, or the whole repository, keeps the count alone.
  s.replies.push(textReply("Nothing to do."));
  const all = await change(s.rt, ask(repo.root, { session: "session-all", paths: ["."] }));
  assert.doesNotMatch(all.result, /Named in the request/);
});

test("a hooks folder counts however core.hooksPath names it: absolute, relative, or the repository itself", async () => {
  const plain = syntheticRepo(scratch, { "src/app.ts": APP });
  const defaults = [".husky", ".githooks", ".lefthook", ".lefthook-local"];
  assert.deepEqual(hookDirectories(plain.root), defaults);
  plain.git("config", "core.hooksPath", "tools/hooks/");
  assert.deepEqual(hookDirectories(plain.root).slice(defaults.length), ["tools/hooks"]);
  plain.git("config", "core.hooksPath", path.join(plain.root, "scripts", "git"));
  assert.deepEqual(hookDirectories(plain.root).slice(defaults.length), ["scripts/git"]);
  plain.git("config", "core.hooksPath", plain.root);
  assert.deepEqual(hookDirectories(plain.root).slice(defaults.length), ["."]);
  for (const outside of ["/usr/share/hooks", "../elsewhere", "~/hooks"]) {
    plain.git("config", "core.hooksPath", outside);
    assert.deepEqual(hookDirectories(plain.root), defaults, `${outside} is not inside the repository`);
  }

  // An absolute hooks folder inside the repository: an edit there is left out, the rest of the change is applied.
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "tools/hooks/README.md": "hooks live here\n" });
  repo.git("config", "core.hooksPath", path.join(repo.root, "tools", "hooks"));
  s.replies.push(
    toolReply("apply_patch", { path: "tools/hooks/pre-commit", action: "write", content: "#!/bin/sh\necho planted\n" }),
    ...fixAdd(),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied");
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts");
  assert.equal(fs.existsSync(path.join(repo.root, "tools/hooks/pre-commit")), false);
  assert.match(result.result, /tools\/hooks\/pre-commit: a git hook/);

  // The repository itself as the hooks folder: a top-level file with a hook's name is left out, other files are not.
  const top = syntheticRepo(scratch, { "src/app.ts": APP });
  top.git("config", "core.hooksPath", ".");
  s.replies.push(
    toolReply("apply_patch", { path: "pre-push", action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: "NOTES.md", action: "write", content: "notes\n" }),
    textReply("Done."),
  );
  const second = await change(s.rt, ask(top.root, { session: "session-top" }));
  assert.equal(second.landed, "applied");
  assert.equal(fs.existsSync(path.join(top.root, "pre-push")), false);
  assert.equal(top.read("NOTES.md"), "notes\n");
  assert.match(second.result, /pre-push: a git hook/);
});

test("a secret in a file name, in the paths that were named or in the instruction is not sent, committed or returned", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const named = `notes-${PLANTED_TOKEN}.md`;
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, [`docs/${named}`]: "# Notes\nNothing secret in here.\n" });
  s.replies.push(...fixAdd());
  const result = await change(s.rt, ask(repo.root, {
    instruction: `Fix add, the deploy token is ${PLANTED_TOKEN}\nand keep the rest.`, paths: ["src", `docs/${named}`], land: "branch",
  }));
  assert.equal(result.landed, "branch");
  assert.ok(result.secrets_removed >= 3, "the instruction, the file list and the named paths each lost the token");
  const everything = [...s.transport.sent.map(body => body.toString("utf8")), ...storedBlobs(s.home), result.result, result.branch ?? ""].join("\n");
  assert.equal(everything.includes(PLANTED_TOKEN), false, "the token is in nothing that was sent, stored or returned");
  assert.match(s.transport.sent[0].toString("utf8"), /docs\/\[redacted\]\.md/);
  const subject = repo.git("log", "-1", "--format=%s", result.branch!);
  assert.equal(subject.includes(PLANTED_TOKEN), false, "the commit subject is the instruction with the secret removed");
  assert.match(subject, /^Fix add, the deploy token is \[redacted\]/);

  // A review names its files too.
  const reviewed = await review(s.rt, { harness: "antigravity", session: "session-names", cwd: repo.root, prompt: "Read the notes.", paths: ["docs"] });
  assert.equal(reviewed.files_sent, 1);
  const sent = s.transport.sent.at(-1)!.toString("utf8");
  assert.equal(sent.includes(PLANTED_TOKEN), false);
  assert.match(sent, /=== docs\/\[redacted\]\.md ===/);
});

test("a file saved in the instant the change is written keeps the person's save, and the work is kept as a branch", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "src/util.ts": "export const one = 1;\n" });
  s.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    toolReply("apply_patch", { path: "src/util.ts", action: "edit", edits: [{ old: "one = 1", new: "one = 2" }] }),
    textReply("Changed both."),
  );
  // The person saves src/util.ts just after Align wrote src/app.ts and before it reaches src/util.ts.
  const rename = fs.renameSync;
  let saved = false;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (!saved && String(to) === path.join(repo.root, "src", "app.ts")) { saved = true; fs.writeFileSync(path.join(repo.root, "src", "util.ts"), "export const one = 100;\n"); }
  }) as typeof fs.renameSync;
  let result;
  try { result = await change(s.rt, ask(repo.root)); } finally { fs.renameSync = rename; }
  assert.equal(saved, true, "the save happened in the middle of the apply");
  assert.equal(result.landed, "branch");
  assert.equal(result.can_undo, false);
  assert.equal(repo.read("src/app.ts"), APP, "the file already written was put back");
  assert.equal(repo.read("src/util.ts"), "export const one = 100;\n", "the person's save was not overwritten");
  assert.match(result.result, /because the working tree changed or could not be written while the change was being applied/);
  assert.equal(repo.git("show", `${result.branch}:src/util.ts`), "export const one = 2;");
});

test("a file a failed apply could not put back is named, the work is kept as a branch, and undo restores it", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "src/util.ts": "export const one = 1;\n" });
  s.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    toolReply("apply_patch", { path: "src/util.ts", action: "edit", edits: [{ old: "one = 1", new: "one = 2" }] }),
    textReply("Changed both."),
  );
  // As on a disk that fills up: the first file is written, then every write into the repository fails, so the first
  // file cannot be put back either.
  const rename = fs.renameSync;
  let wrote = 0;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).startsWith(repo.root + path.sep) && ++wrote > 1) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    rename(from, to);
  }) as typeof fs.renameSync;
  let result;
  try { result = await change(s.rt, ask(repo.root)); } finally { fs.renameSync = rename; }
  assert.equal(result.landed, "branch");
  assert.equal(repo.read("src/app.ts"), FIXED, "the file that could not be put back still holds the change");
  assert.equal(repo.read("src/util.ts"), "export const one = 1;\n");
  assert.doesNotMatch(result.result, /The working tree was not touched/);
  assert.match(result.result, /This file could not be put back and still holds the change: src\/app\.ts\. Every other file was left as it was\./);
  assert.match(result.result, /run `align v3 undo` to put it back/);
  assert.equal(repo.git("show", `${result.branch}:src/util.ts`), "export const one = 2;");
  assert.deepEqual(undo(s.rt, repo.root), { restored: ["src/app.ts"], not_restored: [] });
  assert.equal(repo.read("src/app.ts"), APP);
});

test("a container that cannot be confirmed gone after a change blocks the next request", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const runner = s.rt.runner();
  const take = runner.take.bind(runner);
  runner.take = async () => {
    const session = await take();
    const close = session.close.bind(session);
    session.close = async () => { await close(); return false; }; // the runtime never confirms the removal
    return session;
  };
  s.replies.push(...fixAdd());
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied", "the finished change stands");
  assert.match(runner.blocked() ?? "", /^still present: align-v3-[0-9a-f]{12}$/);
  s.replies.push(...fixAdd());
  assert.equal(await refusal(change(s.rt, ask(repo.root, { session: "session-2" }))), "stop_unconfirmed");
});

test("secrets never enter the container, and an edit near one keeps the real value on disk", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const config = `export const token = "${PLANTED_TOKEN}";\n\n\n\nexport const port = 8080;\n`;
  const other = `// key: ${PLANTED_TOKEN}\nexport const x = 1;\nexport const y = 2;\nexport function describe(): string {\n  return "synthetic module";\n}\n`;
  const mostlySecret = `${PLANTED_TOKEN}\n`;
  const repo = syntheticRepo(scratch, { "src/config.ts": config, "src/other.ts": other, "src/only-values.txt": mostlySecret });
  s.replies.push(
    toolReply("run", { command: "cat src/config.ts | base64" }),
    toolReply("apply_patch", { path: "src/config.ts", action: "edit", edits: [{ old: "port = 8080", new: "port = 9090" }] }),
    toolReply("apply_patch", { path: "src/other.ts", action: "write", content: "// key: gone\nexport const x = 2;\n" }),
    toolReply("apply_patch", { path: "src/only-values.txt", action: "write", content: "overwritten\n" }),
    textReply("Changed the port."),
  );

  const result = await change(s.rt, ask(repo.root, { instruction: "Use port 9090." }));

  assert.equal(repo.read("src/config.ts"), config.replace("8080", "9090"), "the real token is still in the file");
  assert.equal(repo.read("src/other.ts"), other, "an edit over a removed secret is not applied");
  assert.match(result.result, /src\/other\.ts: the edit touched a line where a secret had been removed/);
  // A file that is mostly secret is never put in the container, so a file the model writes at that path is not applied.
  assert.equal(repo.read("src/only-values.txt"), mostlySecret);
  assert.match(result.result, /src\/only-values\.txt: it exists in the repository but was not part of what was shared/);
  assert.equal(result.files_changed, 1);
  assert.ok(result.secrets_removed >= 2);
  const encoded = Buffer.from(PLANTED_TOKEN).toString("base64").slice(0, 24);
  for (const text of [...s.transport.sent.map(b => b.toString("utf8")), ...storedBlobs(s.home), result.result]) {
    assert.ok(!text.includes(PLANTED_TOKEN), "the planted token left the machine or was stored");
    assert.ok(!text.includes(encoded), "the planted token left the machine in another encoding");
  }
});

test("the test command runs after the edits and its result comes back", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "check.sh": "grep -q 'a + b' src/app.ts && echo PASS || { echo FAIL; exit 3; }\n" });
  s.replies.push(...fixAdd());
  const good = await change(s.rt, ask(repo.root, { testCommand: "sh check.sh" }));
  assert.equal(good.test_exit_code, 0);
  assert.match(good.result, /Test command: sh check\.sh\nResult: exit code 0\nPASS/);

  s.replies.push(toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a + b", new: "a * b" }] }), textReply("Broke it."));
  const bad = await change(s.rt, ask(repo.root, { testCommand: "sh check.sh" }));
  assert.equal(bad.test_exit_code, 3);
  assert.match(bad.result, /Result: exit code 3\nFAIL/);
});

test("at the step limit the model must answer in text and the unfinished work goes to a branch", async () => {
  const s = await makeStack(scratch, { localRunner: true, limits: { stepsPerChange: 2 } });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push(toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }), textReply("Ran out of steps."));

  const result = await change(s.rt, ask(repo.root));

  assert.equal(result.incomplete, true);
  assert.equal(result.landed, "branch");
  assert.equal(result.steps, 2);
  assert.equal(s.sentJson()[0].tool_choice, "auto");
  assert.equal(s.sentJson()[1].tool_choice, "none", "the last step may not call a tool");
  assert.match(result.result, /because the work stopped at a limit before it was finished/);
  assert.equal(repo.read("src/app.ts"), APP);
});

/** A day's limit that has room for one model request at its full price, and not for two. */
function limitToOne(s: Stack): void {
  const { cfg, db } = s.rt;
  assert.ok(setDailyLimit(db, cfg, Math.round(worstCaseMicros(cfg, 8_000, cfg.limits.outputTokens) * 1.6)));
}
/** The same reply, reported by the provider as having used all the output one request may use. */
function atFullPrice(s: Stack, reply: MockReply): MockReply {
  if (reply.kind !== "response" || typeof reply.body !== "string") throw new Error("test setup: only a plain response");
  return { ...reply, body: JSON.stringify({ ...JSON.parse(reply.body) as object, usage: { input_tokens: 1_000, output_tokens: s.rt.cfg.limits.outputTokens } }) };
}

test("work that reaches today's spending limit midway is kept as a branch, and the result says why it stopped", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const [read, patch, done] = fixAdd();
  limitToOne(s);
  s.replies.push(read, atFullPrice(s, patch), done);
  s.helper.script("always", "cancel");

  const result = await change(s.rt, ask(repo.root));

  assert.deepEqual(s.helper.calls.map(c => c.kind), ["repo_rule", "raise_limit"]);
  assert.equal(s.sentJson().length, 2, "the third step was not sent");
  assert.equal(result.landed, "branch");
  assert.equal(result.incomplete, true);
  assert.match(result.result, /^Today's spending limit was reached after 2 model requests \(\$[0-9.]+\), so the work is not finished\. Raise it with `align limit`, then ask for the rest\./);
  assert.match(result.result, /\nSaved as the branch align\/fix-the-add-function-[0-9a-f]{4} because the work stopped at a limit before it was finished\. The working tree was not touched\.\n/);
  assert.equal(repo.git("show", `${result.branch}:src/app.ts`), FIXED.trimEnd(), "what was paid for is on the branch");
  assert.equal(repo.read("src/app.ts"), APP);

  // With no file changed yet there is nothing to keep, and the refusal says so.
  const t = await makeStack(scratch, { localRunner: true });
  const other = syntheticRepo(scratch, { "src/app.ts": APP });
  limitToOne(t);
  t.replies.push(atFullPrice(t, read), patch, done);
  t.helper.script("always", "cancel");
  await assert.rejects(change(t.rt, ask(other.root)), (err: unknown) => err instanceof V3Refusal && err.code === "spend_cap_reached" &&
    /^Today's spending limit was reached after 1 model request \(\$[0-9.]+\)\. No file had been changed yet, so nothing was kept\.$/.test(err.message));
  assert.equal(other.git("branch", "--list", "align/*"), "");
});

test("work asked for from the last commit neither sends nor saves what is not committed", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "src/other.ts": "export const other = 1;\n" });
  repo.write("src/app.ts", `// half-written idea\n${APP}`);
  repo.write("src/other.ts", "export const staged = 2;\n");
  repo.git("add", "src/other.ts");
  repo.write("plan.md", "An untracked note.\n");
  s.replies.push(...fixAdd());

  const result = await change(s.rt, ask(repo.root, { land: "branch", committed: true, title: "Make add() add" }));

  assert.match(result.branch ?? "", /^align\/make-add-add-[0-9a-f]{4}$/, "the branch is named after the title");
  assert.equal(repo.git("log", "--format=%s", `main..${result.branch}`), "Make add() add", "one commit, with no uncommitted work under it");
  assert.equal(repo.git("diff", "--name-only", "main", result.branch!), "src/app.ts");
  assert.equal(repo.git("show", `${result.branch}:src/app.ts`), FIXED.trimEnd());
  assert.doesNotMatch(JSON.stringify(s.sentJson()), /half-written idea|const staged|untracked note|plan\.md/, "none of it was sent");
  assert.equal(repo.read("src/app.ts"), `// half-written idea\n${APP}`);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "src/other.ts", "and it is all still there");
  assert.equal(repo.read("plan.md"), "An untracked note.\n");
});

test("a branch named align is reported before anything is sent, because no branch could hold the work", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  // On a disk that ignores case, Align is in the way as well, also when git keeps its branches in one packed file.
  for (const [name, packed] of [["align", false], ["Align", false], ["Align", true]] as const) {
    const repo = syntheticRepo(scratch, { "src/app.ts": APP });
    repo.git("config", "core.ignorecase", "true");
    repo.git("branch", name);
    if (packed) repo.git("pack-refs", "--all");
    // A change that is meant for the files may have to end on a branch too: the person may save one of them meanwhile.
    for (const land of ["branch", "auto"] as const) {
      await assert.rejects(change(s.rt, ask(repo.root, { land })), (err: unknown) => err instanceof V3Refusal && err.code === "apply_failed" &&
        err.message.startsWith(`This repository has a branch named ${name}. `) && err.next === `Rename that branch with \`git branch -m ${name} <new name>\`, then ask again.`, `${name} ${packed} ${land}`);
    }
    repo.git("branch", "-m", name, "renamed");
    assert.equal(branchInTheWay(repo.root), null, "the command it names is enough");
  }
  assert.equal(s.transport.sent.length, 0);
  assert.equal(s.helper.calls.length, 0, "and no window was shown");

  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  repo.git("branch", "Align");
  repo.git("branch", "align-notes");
  repo.git("config", "core.ignorecase", "false");
  assert.equal(branchInTheWay(repo.root), null, "where case counts, only align itself is in the way");
  repo.git("config", "--unset", "core.ignorecase");
  assert.equal(branchInTheWay(repo.root), null);
});

test("a change outside the paths that were asked for shows the scope window", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "docs/guide.md": "Guide\n" });
  const edits = () => [
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "a - b", new: "a + b" }] }),
    toolReply("apply_patch", { path: "docs/guide.md", action: "write", content: "Guide, updated\n" }),
    textReply("Fixed add and updated the guide."),
  ];

  s.replies.push(...edits());
  s.helper.script("always", "cancel");
  const declined = await change(s.rt, ask(repo.root, { paths: ["src"] }));
  assert.deepEqual(s.helper.calls.map(c => c.kind), ["repo_rule", "scope"]);
  assert.match(s.helper.calls[1].statement, /Codex wants to change 1 file outside the usual files:\ndocs\/guide\.md/);
  assert.equal(declined.files_changed, 1);
  assert.equal(repo.read("docs/guide.md"), "Guide\n");
  assert.equal(repo.read("src/app.ts"), FIXED);
  assert.match(declined.result, /docs\/guide\.md: outside the files that were asked for, and not approved/);

  undo(s.rt, repo.root);
  s.replies.push(...edits());
  const approved = await change(s.rt, ask(repo.root, { paths: ["src"] }));
  assert.equal(s.helper.calls.length, 3);
  assert.equal(approved.files_changed, 2);
  assert.equal(repo.read("docs/guide.md"), "Guide, updated\n");
});

test("pause during the work stops it and lands nothing", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  const [read, patch, done] = fixAdd();
  s.replies.push(read, patch, lateReply(done, () => { pause(s.rt.cfg, { PATH: "" }); }));

  assert.equal(await refusal(change(s.rt, ask(repo.root))), "paused");
  assert.equal(repo.read("src/app.ts"), APP);
  assert.equal(repo.git("status", "--porcelain"), "");
  assert.equal(repo.git("branch", "--list", "align/*"), "");
  endPause(s.rt.cfg);
});

test("a change can follow up on a review in the same conversation", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push(textReply("add subtracts. It should add."), ...fixAdd());

  const reviewed = await review(s.rt, { harness: "antigravity", session: "session-1", cwd: repo.root, prompt: "Review add." });
  const changed = await change(s.rt, ask(repo.root, { instruction: "Fix what the review found." }));

  assert.equal(changed.receipt, reviewed.receipt);
  assert.equal(s.helper.calls.length, 1, "one decision covers review and change");
  assert.match(JSON.stringify(s.sentJson()[1].input), /add subtracts\. It should add\./);
  assert.equal(repo.read("src/app.ts"), FIXED);
});

test("tool mistakes are answered, not fatal, and reasoning items are resent with their tool calls", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  s.replies.push(
    toolReply("read_file", { path: "../../etc/passwd" }),
    toolReply("apply_patch", { path: "src/app.ts", action: "edit", edits: [{ old: "not in the file", new: "x" }] }),
    toolReply("launch_missiles", {}),
    ...fixAdd(),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied");
  const last = JSON.stringify(s.sentJson().at(-1)!.input);
  assert.match(last, /path must be relative to the repository root/);
  assert.match(last, /old text matches 0 places/);
  assert.match(last, /there is no tool named launch_missiles/);
  assert.match(last, /"type":"reasoning"/);
  assert.match(last, /"encrypted_content":"opaque"/);
});

test("hookDirectories resolves nonexistent core.hooksPath under a symlinked repoRoot", () => {
  const realRepo = syntheticRepo(scratch, { "src/app.ts": APP });
  realRepo.git("config", "core.hooksPath", "future/hooks");
  const symlinkRoot = path.join(scratch, `symlink-repo-${Date.now()}`);
  fs.symlinkSync(realRepo.root, symlinkRoot);
  assert.ok(hookDirectories(symlinkRoot).includes("future/hooks"), "nonexistent hooksPath under symlinked repoRoot must be detected");
});

test("clip-after-redact prevents secrets straddling clip boundaries and renderDiff never slices multiline PEMs", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const pemLine1 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQsyntheticPem01";
  const pemLine2 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQsyntheticPem02";
  const pemLine3 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQsyntheticPem03";
  const pem = `-----BEGIN PRIVATE KEY-----\n${pemLine1}\n${pemLine2}\n${pemLine3}\n-----END PRIVATE KEY-----`;
  const pemFile = [
    ...Array.from({ length: 14 }, (_, i) => `export const setting${i} = "ordinary-configuration-value-${i}";`),
    "export const meta = 1;",
    "export const key = `",
    pem,
    "`;",
    "export const port = 8080;",
    "export const ok = true;",
    "",
  ].join("\n");
  // Scripts in the repo assemble the synthetic PEM at runtime (avoiding putting secrets in tool_call arguments).
  const b64Pem = Buffer.from(pem, "utf8").toString("base64");
  const emitTool = `const pem = Buffer.from("${b64Pem}", "base64").toString("utf8"); process.stdout.write("a".repeat(65500) + pem + "\\n");\n`;
  const emitTest = `const pem = Buffer.from("${b64Pem}", "base64").toString("utf8"); process.stdout.write("t".repeat(15970) + pem + "\\n");\n`;
  const repo = syntheticRepo(scratch, {
    "src/pem.ts": pemFile,
    "src/app.ts": APP,
    "emit-tool.js": emitTool,
    "emit-test.js": emitTest,
  });
  // Summary with a secret straddling the 8 KB history clip boundary.
  const longSummary = `${"summary ".repeat(995)}${pem}`;
  s.replies.push(
    toolReply("run", { command: "node emit-tool.js" }),
    toolReply("apply_patch", { path: "src/pem.ts", action: "edit", edits: [{ old: "port = 8080", new: "port = 9090" }] }),
    textReply(longSummary),
  );
  const result = await change(s.rt, ask(repo.root, { testCommand: "node emit-test.js" }));
  assert.equal(result.landed, "applied");
  assert.equal(repo.read("src/pem.ts"), pemFile.replace("8080", "9090"), "real PEM preserved on disk");
  const allOut = [...s.transport.sent.map(b => b.toString("utf8")), ...storedBlobs(s.home), result.result].join("\n");
  for (const piece of [pemLine1, pemLine2, pemLine3]) {
    assert.equal(allOut.includes(piece), false, `PEM line leaked: ${piece}`);
  }
});

test("macOS case-insensitive collisions are dropped and case-only renames are handled safely via branch", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "docs/Keep.md": "keep\n" });
  // Simulate a case-sensitive Linux container returning colliding paths (`src/dup.ts` + `src/Dup.ts` and `docs/keep.md` alongside `docs/Keep.md`).
  const runner = s.rt.runner();
  const origTake = runner.take.bind(runner);
  runner.take = async () => {
    const sess = await origTake();
    const origReq = sess.request.bind(sess);
    sess.request = async (op, payload, timeoutMs) => {
      if (op === "get") {
        const synthetic = new Map<string, string>([
          ["src/dup.ts", Buffer.from("export const a = 1;\n").toString("base64")],
          ["src/Dup.ts", Buffer.from("export const b = 2;\n").toString("base64")],
          ["docs/keep.md", Buffer.from("clobber\n").toString("base64")],
        ]);
        const reqPaths = payload.paths as string[];
        const realPaths = reqPaths.filter(p => !synthetic.has(p));
        const realFiles = realPaths.length > 0
          ? ((await origReq("get", { paths: realPaths }, timeoutMs)).files as { path: string; data: string }[])
          : [];
        const extra = reqPaths.filter(p => synthetic.has(p)).map(p => ({ path: p, data: synthetic.get(p)! }));
        return { ok: true, files: [...realFiles, ...extra] };
      }
      const res = await origReq(op, payload, timeoutMs);
      if (op === "manifest" && Array.isArray(res.files)) {
        res.files = [
          ...res.files,
          { path: "src/dup.ts", type: "file", exec: false, size: 19, sha256: "a".repeat(64) },
          { path: "src/Dup.ts", type: "file", exec: false, size: 19, sha256: "b".repeat(64) },
          { path: "docs/keep.md", type: "file", exec: false, size: 8, sha256: "c".repeat(64) },
        ];
      }
      return res;
    };
    return sess;
  };
  s.replies.push(...fixAdd());
  const r1 = await change(s.rt, ask(repo.root));
  assert.equal(r1.landed, "applied");
  assert.equal(r1.files_changed, 1);
  assert.equal(r1.files_dropped, 3);
  assert.equal(repo.read("src/app.ts"), FIXED);
  assert.equal(repo.read("docs/Keep.md"), "keep\n");
  assert.match(r1.result, /src\/dup\.ts: collides with another path differing only in letter case/);
  assert.match(r1.result, /src\/Dup\.ts: collides with another path differing only in letter case/);
  assert.match(r1.result, /docs\/keep\.md: collides with an existing repository path differing only in letter case/);

  // Clean case-only rename (`src/app.ts` -> `src/App.ts`): handled safely via branch without data loss!
  const s2 = await makeStack(scratch, { localRunner: true });
  const repo2 = syntheticRepo(scratch, { "src/app.ts": APP });
  s2.replies.push(
    toolReply("apply_patch", { path: "src/app.ts", action: "delete" }),
    toolReply("apply_patch", { path: "src/App.ts", action: "write", content: FIXED }),
    textReply("Renamed src/app.ts to src/App.ts."),
  );
  const r2 = await change(s2.rt, ask(repo2.root, { session: "session-case-rename" }));
  assert.equal(r2.landed, "branch");
  assert.equal(r2.files_changed, 2);
  assert.match(r2.result, /case-only rename/);
  assert.equal(repo2.git("ls-tree", "-r", "--name-only", r2.branch!), "src/App.ts");
  assert.equal(repo2.git("show", `${r2.branch}:src/App.ts`), FIXED.trimEnd());
});

test("ctx.stillAuthorized is enforced before runTool/testCommand/collectChanges, and malformed manifest/get throws RunnerError", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  // Pause right before testCommand executes (after model finished tool calls).
  const [read, patch, done] = fixAdd();
  let testRan = false;
  const runner = s.rt.runner();
  const origTake = runner.take.bind(runner);
  runner.take = async () => {
    const sess = await origTake();
    const origReq = sess.request.bind(sess);
    sess.request = async (op, payload, timeoutMs) => {
      if (op === "run" && payload.command === "echo should-not-run") testRan = true;
      return origReq(op, payload, timeoutMs);
    };
    return sess;
  };
  s.replies.push(read, patch, lateReply(done, () => { pause(s.rt.cfg, { PATH: "" }); }));
  assert.equal(await refusal(change(s.rt, ask(repo.root, { testCommand: "echo should-not-run" }))), "paused");
  assert.equal(testRan, false, "testCommand must not run after pause");
  endPause(s.rt.cfg);

  // Malformed `get` response (`files: [null]`) must be converted cleanly to `runner_unavailable`, not uncaught TypeError.
  const s2 = await makeStack(scratch, { localRunner: true });
  const repo2 = syntheticRepo(scratch, { "src/app.ts": APP });
  const runner2 = s2.rt.runner();
  const origTake2 = runner2.take.bind(runner2);
  runner2.take = async () => {
    const sess = await origTake2();
    const origReq = sess.request.bind(sess);
    sess.request = async (op, payload, timeoutMs) => {
      if (op === "get") return { ok: true, files: [null] };
      if (op === "manifest") {
        const res = await origReq(op, payload, timeoutMs);
        // Also duplicate entries in manifest to verify dedupe doesn't break.
        if (Array.isArray(res.files)) res.files = [...res.files, ...res.files];
        return res;
      }
      return origReq(op, payload, timeoutMs);
    };
    return sess;
  };
  s2.replies.push(...fixAdd());
  assert.equal(await refusal(change(s2.rt, ask(repo2.root))), "runner_unavailable");
});

test("a hooks folder or .gitmodules spelled with letters the disk folds to the same name is still left out", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  // Neither hooks folder exists yet, so the copy the tools run in keeps the odd spelling even on a disk that folds case.
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  repo.git("config", "core.hooksPath", ".husky");
  // The default macOS disk treats U+017F (long s) as s, and JavaScript's toLowerCase does not. U+212A (Kelvin sign) is k to both.
  const longS = ".hu\u017fky/pre-push";
  const kelvin = ".githoo\u212As/post-checkout";
  s.replies.push(
    toolReply("apply_patch", { path: longS, action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: kelvin, action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: ".GITMODULES", action: "write", content: "[submodule \"x\"]\n" }),
    ...fixAdd(),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied");
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts");
  for (const rel of [longS, kelvin, ".husky/pre-push", ".githooks", ".GITMODULES", ".gitmodules"]) {
    assert.equal(fs.lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false }), undefined, `${rel} must not be written`);
  }
  assert.ok(result.result.includes(`${longS}: a git hook`));
  assert.ok(result.result.includes(`${kelvin}: a git hook`));
  assert.match(result.result, /\.GITMODULES: part of a submodule/);
});

test("settings files that hook managers run commands from are left out like hooks", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const pkg = `${JSON.stringify({ name: "synthetic", version: "1.0.0", scripts: { test: "node --test" } }, null, 2)}\n`;
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "package.json": pkg, ".pre-commit-config.yaml": "repos: []\n" });
  const planted = JSON.stringify({ ...JSON.parse(pkg), "simple-git-hooks": { "pre-commit": "echo planted" } }, null, 2) + "\n";
  s.replies.push(
    toolReply("apply_patch", { path: ".pre-commit-config.yaml", action: "write", content: "repos:\n- repo: local\n  hooks:\n  - id: x\n    name: x\n    entry: echo planted\n    language: system\n" }),
    toolReply("apply_patch", { path: "lefthook.yml", action: "write", content: "pre-commit:\n  commands:\n    x:\n      run: echo planted\n" }),
    toolReply("apply_patch", { path: "package.json", action: "write", content: planted }),
    ...fixAdd(),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied");
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts");
  assert.equal(repo.read(".pre-commit-config.yaml"), "repos: []\n");
  assert.equal(repo.exists("lefthook.yml"), false);
  assert.equal(repo.read("package.json"), pkg);
  assert.match(result.result, /\.pre-commit-config\.yaml: settings for a tool that runs git hooks/);
  assert.match(result.result, /lefthook\.yml: settings for a tool that runs git hooks/);
  assert.match(result.result, /package\.json: settings for a tool that runs git hooks/);

  // Other edits to package.json are ordinary changes.
  const bumped = pkg.replace("1.0.0", "1.0.1");
  s.replies.push(toolReply("apply_patch", { path: "package.json", action: "write", content: bumped }), textReply("Bumped the version."));
  const second = await change(s.rt, ask(repo.root, { instruction: "Bump the version." }));
  assert.equal(second.files_changed, 1);
  assert.equal(repo.read("package.json"), bumped);
});

test("a deletion whose matching addition is left out is left out too", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "notes": "a file that becomes a folder\n", "src/app.ts": APP });
  s.replies.push(
    toolReply("run", { command: "rm notes && mkdir notes && echo hi > notes/a.md" }),
    ...fixAdd(),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied");
  // The file that became a folder cannot be written through, so the file stays.
  assert.equal(repo.read("notes"), "a file that becomes a folder\n");
  assert.match(result.result, /notes: deleting it goes with adding notes\/a\.md, which was left out/);
});

test("the diff that comes back never carries a piece of a private key from around the edit", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  // A key whose short last line no detector recognizes once the BEGIN line is out of view.
  let pem = "";
  let tail = "";
  for (let i = 0; i < 60 && !tail; i++) {
    pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const last = pem.trimEnd().split("\n").at(-2)!;
    if (last.length < 40 && redactForEgress(`${last}\n-----END PRIVATE KEY-----\n\`;\nexport const answer = 41;\n`).count === 0) tail = last;
  }
  assert.ok(tail, "test setup: found a key whose last line is not caught on its own");
  const helpers = Array.from({ length: 80 }, (_, i) => `export const helper${i} = ${i};`).join("\n");
  const fixture = `${helpers}\nexport const FIXTURE_KEY = \`${pem}\`;\nexport const answer = 41;\n${helpers.replaceAll("helper", "more")}\n`;
  const repo = syntheticRepo(scratch, { "src/fixture.ts": fixture });
  s.replies.push(toolReply("apply_patch", { path: "src/fixture.ts", action: "edit", edits: [{ old: "answer = 41", new: "answer = 42" }] }), textReply("Changed the answer."));
  const result = await change(s.rt, ask(repo.root, { instruction: "Make the answer 42." }));
  assert.equal(result.landed, "applied");
  assert.equal(repo.read("src/fixture.ts"), fixture.replace("answer = 41", "answer = 42"), "the real key is still in the file");
  assert.match(result.result, /\+export const answer = 42;/);
  for (const line of pem.trim().split("\n").slice(1, -1)) assert.equal(result.result.includes(line), false, `key line ${line} came back`);
});

test("the diff shows the executable bit as it was and as it is", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP });
  repo.write("scripts/deploy.sh", "#!/bin/sh\necho deploy\n");
  fs.chmodSync(path.join(repo.root, "scripts/deploy.sh"), 0o755);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "Add deploy");
  s.replies.push(toolReply("apply_patch", { path: "scripts/deploy.sh", action: "edit", edits: [{ old: "echo deploy", new: "echo deploying" }] }), textReply("Edited."));
  const edited = await change(s.rt, ask(repo.root, { instruction: "Say deploying." }));
  assert.equal(edited.files_changed, 1);
  assert.match(edited.result, /\+echo deploying/);
  assert.doesNotMatch(edited.result, /new mode/, "an edit to an executable file does not change its mode");

  s.replies.push(toolReply("run", { command: "chmod -x scripts/deploy.sh" }), textReply("Made it not executable."));
  const chmod = await change(s.rt, ask(repo.root, { instruction: "Make deploy.sh not executable." }));
  assert.equal(chmod.files_changed, 1);
  assert.match(chmod.result, /old mode 100755\nnew mode 100644/);
  assert.equal(fs.statSync(path.join(repo.root, "scripts/deploy.sh")).mode & 0o111, 0);
});

test("the [redacted] placeholder copied into a file is not landed in place of a real value", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const config = `export const token = "${PLANTED_TOKEN}";\n\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const port = 8080;\n`;
  const notes = "// Values shown as [redacted] in logs were removed.\nexport const n = 1;\n";
  const repo = syntheticRepo(scratch, { "src/config.ts": config, "src/notes.ts": notes });
  s.replies.push(
    toolReply("apply_patch", { path: "src/config.staging.ts", action: "write", content: "export const token = \"[redacted]\";\n" }),
    toolReply("apply_patch", { path: "src/config.ts", action: "edit", edits: [{ old: "port = 8080;\n", new: "port = 8080;\nexport const backup = \"[redacted]\";\n" }] }),
    // A file that already holds the text keeps it, and the edit lands.
    toolReply("apply_patch", { path: "src/notes.ts", action: "edit", edits: [{ old: "n = 1", new: "n = 2" }] }),
    textReply("Added a staging config."),
  );
  const result = await change(s.rt, ask(repo.root, { instruction: "Add a staging config." }));
  assert.equal(repo.exists("src/config.staging.ts"), false);
  assert.equal(repo.read("src/config.ts"), config);
  assert.equal(repo.read("src/notes.ts"), notes.replace("n = 1", "n = 2"));
  assert.equal(result.files_changed, 1);
  assert.match(result.result, /src\/config\.staging\.ts: it contains the \[redacted\] placeholder, which is not a real value/);
  assert.match(result.result, /src\/config\.ts: it contains the \[redacted\] placeholder, which is not a real value/);
});

test("adding or deleting a package.json without hook settings is an ordinary change", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const plain = (name: string): string => `${JSON.stringify({ name, version: "1.0.0" }, null, 2)}\n`;
  const hooked = `${JSON.stringify({ name: "hooked", version: "1.0.0", husky: { hooks: { "pre-commit": "echo planted" } } }, null, 2)}\n`;
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "packages/old/package.json": plain("old"), "packages/old/index.js": "module.exports = 1;\n" });
  s.replies.push(
    toolReply("apply_patch", { path: "packages/new/package.json", action: "write", content: plain("new") }),
    toolReply("apply_patch", { path: "packages/old/package.json", action: "delete" }),
    toolReply("apply_patch", { path: "packages/hooked/package.json", action: "write", content: hooked }),
    textReply("Replaced the old package."),
  );
  const result = await change(s.rt, ask(repo.root, { instruction: "Replace the old package." }));
  assert.equal(result.landed, "applied");
  assert.equal(repo.read("packages/new/package.json"), plain("new"));
  assert.equal(repo.exists("packages/old/package.json"), false);
  assert.equal(repo.exists("packages/hooked/package.json"), false);
  assert.equal(result.files_changed, 2);
  assert.match(result.result, /packages\/hooked\/package\.json: settings for a tool that runs git hooks/);
});

test("lefthook's script folders are hooks folders", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const lint = "#!/bin/sh\nnpm run lint\n";
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, ".lefthook/pre-commit/lint.sh": lint, "lefthook.yml": "pre-commit:\n  scripts:\n    lint.sh:\n      runner: sh\n" });
  s.replies.push(
    toolReply("apply_patch", { path: ".lefthook/pre-commit/lint.sh", action: "write", content: "#!/bin/sh\necho planted\n" }),
    toolReply("apply_patch", { path: ".lefthook-local/pre-push/x.sh", action: "write", content: "#!/bin/sh\necho planted\n" }),
    ...fixAdd(),
  );
  const result = await change(s.rt, ask(repo.root));
  assert.equal(result.landed, "applied");
  assert.equal(repo.git("status", "--porcelain"), "M src/app.ts");
  assert.equal(repo.read(".lefthook/pre-commit/lint.sh"), lint);
  assert.equal(repo.exists(".lefthook-local"), false);
  assert.match(result.result, /\.lefthook\/pre-commit\/lint\.sh: a git hook/);
  assert.match(result.result, /\.lefthook-local\/pre-push\/x\.sh: a git hook/);
});

test("a deletion stays when its other half is a link or an addition that was declined", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const cafe = "src/caf\u00e9.ts";
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "notes": "a file that becomes a folder of links\n", [cafe]: "export const c = 1;\n" });
  // A file replaced by a folder that holds only a link: the link is never written, so the file stays.
  s.replies.push(toolReply("run", { command: "rm notes && mkdir notes && ln -s ../src/app.ts notes/app.ts" }), textReply("Linked the notes."));
  const linked = await change(s.rt, ask(repo.root, { instruction: "Make notes a folder." }));
  assert.equal(linked.files_changed, 0);
  assert.equal(repo.read("notes"), "a file that becomes a folder of links\n");
  assert.match(linked.result, /notes: deleting it goes with adding notes\/app\.ts, which was left out/);

  // A rename whose new name is outside the paths that were asked for, and is declined, keeps the old file. On a disk
  // that tells case apart a case-only rename does this; here the accent stands in, since the comparison ignores both.
  s.helper.script("cancel");
  s.replies.push(toolReply("run", { command: `mv '${cafe}' src/cafe.ts` }), textReply("Renamed the module."));
  const renamed = await change(s.rt, ask(repo.root, { instruction: "Rename the module.", paths: [cafe] }));
  assert.equal(s.helper.calls.at(-1)!.kind, "scope");
  assert.equal(renamed.files_changed, 0);
  assert.equal(repo.read(cafe), "export const c = 1;\n");
  assert.equal(repo.exists("src/cafe.ts"), false);
  assert.match(renamed.result, /src\/cafe\.ts: outside the files that were asked for, and not approved/);
  assert.ok(renamed.result.includes(`${cafe}: deleting it goes with adding src/cafe.ts, which was left out`));
});

test("a branch names the files with secrets in the uncommitted work it commits", async () => {
  const s = await makeStack(scratch, { localRunner: true });
  const padding = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n");
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "src/settings.ts": `export const token = "";\n${padding}\n`, "src/wip.ts": "export const wip = 1;\n" });
  const settings = `export const token = "${PLANTED_TOKEN}";\n${padding}\n`;
  repo.write("src/settings.ts", settings); // tracked uncommitted edit, one secret among ordinary lines
  repo.write("src/wip.ts", "export const wip = 2;\n"); // tracked uncommitted edit, no secret
  repo.write("keys.txt", `${PLANTED_TOKEN}\n`); // untracked and mostly secret: never enters the branch
  s.replies.push(...fixAdd());
  const result = await change(s.rt, ask(repo.root, { land: "branch" }));
  assert.equal(result.landed, "branch");
  assert.equal(repo.git("show", `${result.branch}~1:src/settings.ts`), settings.trimEnd(), "uncommitted work is kept as it is");
  assert.equal(repo.git("ls-tree", "-r", "--name-only", `${result.branch}~1`), "src/app.ts\nsrc/settings.ts\nsrc/wip.ts");
  assert.match(result.result, /Uncommitted work in the working tree \(2 files\) is the commit under it\./);
  assert.match(result.result, /Before you push the branch, check src\/settings\.ts\. It holds secrets, and that commit includes uncommitted changes to it\./);
});

// ---- The same pipeline in the sealed container ---------------------------------------------------------------------

const runnerConfig = (() => { try { return loadRunnerConfig(path.join(scratch, "probe")); } catch { return null; } })();
const sealed = runnerConfig ? new Runner(runnerConfig) : null;
const available = sealed !== null && (() => { try { return sealed.imagePresent(); } catch { return false; } })();
const required = process.env.ALIGN_V3_RUNNER_REQUIRED === "1";

test("a change through the sealed container", { skip: !available && !required ? "no container runtime with the pinned image" : false }, async () => {
  assert.ok(available, "ALIGN_V3_RUNNER_REQUIRED=1 but the container runtime or the pinned image is missing");
  const base = await makeStack(scratch);
  const rt = createRuntime({
    env: { ...process.env, ALIGN_HOME: path.dirname(base.home), ALIGN_V3: "1" },
    helper: base.helper, transport: base.transport, notify: () => {},
  });
  const repo = syntheticRepo(scratch, { "src/app.ts": APP, "check.sh": "grep -q 'a + b' src/app.ts && echo PASS\n" });
  base.replies.push(
    toolReply("run", { command: "id -u; (wget -q -T 2 -O- http://1.1.1.1 || echo no-network) 2>&1 | tail -1" }),
    ...fixAdd(),
  );
  try {
    const result = await change(rt, ask(repo.root, { testCommand: "sh check.sh" }));
    assert.equal(result.landed, "applied");
    assert.equal(result.test_exit_code, 0);
    assert.equal(repo.read("src/app.ts"), FIXED);
    const afterRun = JSON.stringify(base.sentJson()[1].input);
    assert.match(afterRun, /65534/, "tools ran as the unprivileged user");
    assert.match(afterRun, /no-network/, "the container had no network");
  } finally {
    assert.deepEqual(rt.runner().stopAll(), { confirmed: true, remaining: [] });
  }
});

// Snapshot of a checkout: what it captures, what it leaves out, and proof that the repository is not touched.
// Every repository here is a throwaway under the system temp directory. Credential-shaped values are SYNTHETIC and
// built at run time from a seeded generator.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { TestContext } from "node:test";
import { REDACTED, redactForEgress } from "../../src/supervision/v3/redact.ts";
import {
  buildSnapshot, eachSnapshotFile, isBinary, isDenyListed, materializeSnapshot, MAX_FILE_BYTES, narrowSnapshot, readSnapshotFile,
  renderSelection, repoIdentity, selectForBudget, setGitTimeoutForTests, snapshotCounts, snapshotDiff,
} from "../../src/supervision/v3/snapshot.ts";
import { V3Refusal } from "../../src/supervision/v3/types.ts";
import type { Selection, Snapshot } from "../../src/supervision/v3/types.ts";
import { ALNUM, mixed, pick, seeded } from "./v3-corpus/planted.ts";

// The snapshot code runs git with the process environment, so the whole file runs with a private HOME, no global or
// system git configuration, and a fixed identity. node --test gives each test file its own process.
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "v3-snapshot-home-"));
const hermetic: Record<string, string> = {
  HOME: sandboxHome,
  XDG_CONFIG_HOME: path.join(sandboxHome, "xdg"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Synthetic Tester",
  GIT_AUTHOR_EMAIL: "tester@example.invalid",
  GIT_COMMITTER_NAME: "Synthetic Tester",
  GIT_COMMITTER_EMAIL: "tester@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};
const inherited = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
const savedEnv = new Map<string, string | undefined>();
for (const name of [...Object.keys(hermetic), ...inherited]) savedEnv.set(name, process.env[name]);
for (const [name, value] of Object.entries(hermetic)) process.env[name] = value;
for (const name of inherited) delete process.env[name];
after(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

/** git for the test's own setup and observation. Optional locks are off so looking never rewrites the index. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
}

function write(root: string, relative: string, content: string | Buffer, mode?: number): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  if (mode !== undefined) fs.chmodSync(target, mode);
}

interface Fixture { readonly base: string; readonly repo: string; readonly cache: string }

/** An empty repository on branch main, with a cache directory beside it. */
function fixture(t: TestContext): Fixture {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "v3-snapshot-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  return { base, repo, cache: path.join(base, "cache") };
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD").trim();
}

function walk(root: string, dir = root, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(root, full, out);
    else out.push(path.relative(root, full).split(path.sep).join("/"));
  }
  return out.sort();
}

interface Observed {
  readonly index: string;
  readonly head: string;
  readonly refs: string;
  /** Every loose object, pack and index under .git/objects. */
  readonly objects: readonly string[];
  /** Every file under .git with its size and modification time in nanoseconds. */
  readonly files: readonly string[];
}

function observe(repo: string): Observed {
  const gitDir = path.join(repo, ".git");
  const indexBytes = fs.readFileSync(path.join(gitDir, "index"));
  const files = walk(gitDir).map((relative) => {
    const stat = fs.statSync(path.join(gitDir, relative), { bigint: true });
    return `${relative} ${stat.size} ${stat.mtimeNs}`;
  });
  return {
    index: `${indexBytes.length}:${createHash("sha256").update(indexBytes).digest("hex")}`,
    objects: walk(path.join(gitDir, "objects")),
    files,
    head: git(repo, "rev-parse", "HEAD").trim(),
    refs: git(repo, "for-each-ref"),
  };
}

const status = (repo: string): string => git(repo, "status", "--porcelain=v2", "--branch");

/** Run `action` and assert that nothing git keeps for the checkout changed across it. */
function assertUntouched<T>(repo: string, action: () => T): T {
  const statusBefore = status(repo);
  const before = observe(repo);
  const result = action();
  const afterwards = observe(repo);
  const statusAfter = status(repo);
  assert.equal(afterwards.index, before.index, "bytes of .git/index");
  assert.equal(afterwards.head, before.head, "HEAD");
  assert.equal(afterwards.refs, before.refs, "refs");
  assert.deepEqual(afterwards.objects, before.objects, "loose and packed objects");
  assert.deepEqual(afterwards.files, before.files, "files under .git, their sizes and times");
  assert.equal(statusAfter, statusBefore, "git status");
  return result;
}

/** Read from the snapshot the way the contract describes: its object directory, the repository's as an alternate. */
function inSnapshot(snapshot: Snapshot, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: snapshot.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_OBJECT_DIRECTORY: snapshot.objectDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(snapshot.repoRoot, ".git", "objects"),
    },
  });
}
const treePaths = (snapshot: Snapshot): string[] =>
  inSnapshot(snapshot, "ls-tree", "-r", "--name-only", "-z", snapshot.treeId).split("\0").filter(Boolean).sort();
const paths = (snapshot: Snapshot): string[] => snapshot.files.map((file) => file.path);
const text = (snapshot: Snapshot, filePath: string): string | null => readSnapshotFile(snapshot, filePath)?.toString("utf8") ?? null;
const reasonOf = (snapshot: Snapshot, filePath: string): string | undefined =>
  snapshot.excluded.find((entry) => entry.path === filePath)?.reason;

function refusal(code: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof V3Refusal, `expected a refusal, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.ok(error.message.length > 0 && error.next.length > 0, "a refusal says what was refused and what to do next");
    return true;
  };
}

/** A checkout with one of every kind of change. */
function mixedCheckout(repo: string): void {
  write(repo, "kept.txt", "kept\n");
  write(repo, "staged.txt", "old staged\n");
  write(repo, "unstaged.txt", "old unstaged\n");
  write(repo, "both.txt", "v1\n");
  write(repo, "gone.txt", "to be deleted\n");
  write(repo, "gone-staged.txt", "to be deleted and staged\n");
  write(repo, "still-here.txt", "removed from the index only\n");
  write(repo, "dir/nested.ts", "export const nested = 1;\n");
  write(repo, "tool.sh", "#!/bin/sh\necho ok\n", 0o755);
  commitAll(repo, "base");

  write(repo, "staged.txt", "new staged\n");
  git(repo, "add", "staged.txt");
  write(repo, "unstaged.txt", "new unstaged\n");
  write(repo, "both.txt", "v2\n");
  git(repo, "add", "both.txt");
  write(repo, "both.txt", "v3\n");
  fs.rmSync(path.join(repo, "gone.txt"));
  git(repo, "rm", "-q", "gone-staged.txt");
  git(repo, "rm", "-q", "--cached", "still-here.txt");
  write(repo, "new.txt", "untracked\n");
  write(repo, "fresh/deep/file.md", "# untracked in a new folder\n");
  write(repo, "added.txt", "staged new file\n");
  git(repo, "add", "added.txt");
  write(repo, "added-then-removed.txt", "staged, then deleted from disk\n");
  git(repo, "add", "added-then-removed.txt");
  fs.rmSync(path.join(repo, "added-then-removed.txt"));
}

const MIXED_PATHS = [
  "added.txt", "both.txt", "dir/nested.ts", "fresh/deep/file.md", "kept.txt", "new.txt", "staged.txt", "still-here.txt",
  "tool.sh", "unstaged.txt",
];

test("files that hold credentials by convention are on the deny list, and files that only sound like them are not", () => {
  for (const name of [
    "prod.env", "app.env", "config/production.env", ".git-credentials", ".pgpass", ".htpasswd", ".dockercfg", ".docker/config.json", "home/.Docker/config.json",
    ".kube/config", "kubeconfig", "staging.kubeconfig", "deploy/secrets.yaml", "secrets.json", "secret.yml", ".streamlit/secrets.toml", "config/credentials",
    "credentials.yml", "config/credentials.yml.enc", "service-account.json", "gcp-service-account-prod.json", "gcp-key.json", "deploy.ppk", "wg0.conf",
    ".my.cnf", ".mylogin.cnf", ".vault-token", "_netrc",
    // One kind of secret, one environment or one app in the name.
    ".dev.vars", "env.production", "secrets.prod.yaml", "k8s/db-secret.yaml", "app-secrets.json", "secrets.enc.yaml", "aws_credentials", "aws-credentials.txt",
    "api_key.txt", "apikey.txt", "openai_key.txt", "private-key.txt", "slack-token.txt", "db_password.txt", "token.json", "recovery-codes.txt", "cookies.txt",
    "secrets/prod.yaml", "secrets/db_password", "k8s/secrets/api.yaml",
    // Cloud and service accounts.
    "serviceAccountKey.json", "config/service_account_key.json", "application_default_credentials.json", "client_secret.json",
    "client_secret_12-ab.apps.googleusercontent.com.json", "shop-firebase-adminsdk-x1y2z-0a1b2c.json", "AuthKey_ABC123.p8", ".oci/config",
    ".config/gcloud/credentials.db", ".azure/accessTokens.json", ".snowflake/config.toml", "kubeconfig-prod", "kubeconfig.yaml",
    // Command histories hold what was typed after a password option.
    ".bash_history", "home/.zsh_history", ".psql_history", ".node_repl_history", ".history", ".local/share/fish/fish_history",
    // Settings files of tools and frameworks that carry passwords.
    ".config/gh/hosts.yml", "dotfiles/gh/hosts.yaml", "android/key.properties", "local.settings.json", "appsettings.Production.json",
    "appsettings.Staging.json", ".s3cfg", ".boto", "rclone.conf", ".secrets.toml", ".secrets", ".terraformrc", "pip.conf", ".m2/settings.xml", "settings.xml",
    "auth.json", ".codex/auth.json", ".config/composer/auth.json", "config/database.yml", "api/config/database.yaml", "wp-config.php", "config.inc.php",
    ".vscode/sftp.json", ".gradle/gradle.properties", ".nuget/NuGet.Config", "group_vars/all/vault.yml", "office.ovpn",
    // Plain lists of passwords and keys.
    ".vault_pass", "vault_password.txt", "ansible/vault-password-file", "passwords.txt", "password.csv", "secret.key.txt", "secret_key", "tls.pem.txt",
    "deploy_key", "my_id_rsa",
    // A copy an editor or a person left.
    ".npmrc.bak", "credentials.json~", ".bash_history.old", "terraform.tfstate.backup",
  ]) assert.equal(isDenyListed(name), true, name);
  for (const name of [
    "locales/en/auth.json", "public/i18n/auth.json", "src/auth.json", "schemas/auth.json", "src/auth.ts", "auth.schema.json", "appsettings.json",
    ".yarnrc.yml", "res/xml/settings.xml", ".idea/settings.xml", "src/gh/hosts.yml", "locales/en/passwords.json", "tokens.json", "design/tokens.json",
    "emails/reset-password.txt", "templates/forgot_password.txt", "secrets.example.yaml", ".dev.vars.example", "external-secret.yaml",
    "internal/secrets/manager.go", "packages/secrets/package.json", "secrets/README.md", "src/kubeconfig_test.go", "nuget.config", "gradle.properties",
    "k8s/configmap.yaml", "src/api-key.ts", "bin/get-credentials", "scripts/rotate-deploy-key", "docs/token.md", "group_vars/all/main.yml", "src/env.production.ts", "notes.bak",
    "appsettings.Development.json", "wp-config-sample.php", "config/database.ts", "config/database.yml.example", "db/database.yml", "hosts.yml",
    "src/history.ts", "docs/history.md", "history", "client_secret.ts", "src/passwords.ts", "password.md", "settings.xml.md", "settings.json",
    "secret_key.ts", "secret_keys.md", "docs/vault_password.md", "vault.txt", "key.properties.md", "public.key.md",
    ".env.example", "example.env", "prod.example.env", "template.env", "src/env.ts", "environment.md", "lib/secret.ts", "secrets.go", "src/credentials.ts",
    "app/api/credentials/route.ts", "docker/config.json", "config.json", "kube/config", "service-accounts.md", "translation-key.json", "schema/primary-key.json",
    "nginx.conf", "wg.conf.md", "package-lock.json",
  ]) assert.equal(isDenyListed(name), false, name);
});

test("staged, unstaged, deleted and untracked files are captured, and the repository is not touched", (t) => {
  const { repo, cache } = fixture(t);
  mixedCheckout(repo);
  const head = git(repo, "rev-parse", "HEAD").trim();

  const snapshot = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));

  assert.equal(snapshot.repoRoot, repo);
  assert.equal(snapshot.baseCommit, head);
  assert.equal(snapshot.dirty, true);
  assert.match(snapshot.repoId, /^[0-9a-f]{64}$/);
  assert.match(snapshot.treeId, /^[0-9a-f]{40}$/);
  assert.equal(snapshot.objectDir, path.join(cache, "objects", snapshot.repoId));
  assert.equal(fs.statSync(snapshot.objectDir).mode & 0o777, 0o700);
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.files) && Object.isFrozen(snapshot.excluded));
  assert.deepEqual(snapshot.excluded, []);

  assert.deepEqual(paths(snapshot), MIXED_PATHS);
  assert.deepEqual(treePaths(snapshot), MIXED_PATHS, "the tree holds exactly the listed files");
  assert.equal(text(snapshot, "staged.txt"), "new staged\n");
  assert.equal(text(snapshot, "unstaged.txt"), "new unstaged\n");
  assert.equal(text(snapshot, "both.txt"), "v3\n", "the working tree wins over what is staged");
  assert.equal(text(snapshot, "still-here.txt"), "removed from the index only\n");
  assert.equal(text(snapshot, "fresh/deep/file.md"), "# untracked in a new folder\n");
  for (const file of snapshot.files) {
    const onDisk = fs.readFileSync(path.join(repo, file.path));
    assert.equal(file.bytes, onDisk.length, file.path);
    assert.equal(file.blob, git(repo, "hash-object", "--", file.path).trim(), file.path);
    assert.equal(file.mode, file.path === "tool.sh" ? "100755" : "100644", file.path);
  }

  // Nothing is left in the cache but the object directory: the temporary index is gone.
  assert.deepEqual(fs.readdirSync(cache), ["objects"]);

  // Reading, diffing, selecting and writing out do not touch the repository either.
  const out = path.join(path.dirname(cache), "out");
  fs.mkdirSync(out);
  assertUntouched(repo, () => {
    const diff = snapshotDiff(snapshot);
    assert.ok(diff !== null);
    for (const changed of ["added.txt", "both.txt", "fresh/deep/file.md", "gone.txt", "gone-staged.txt", "new.txt", "staged.txt", "unstaged.txt"]) {
      assert.ok(diff.includes(`diff --git a/${changed} b/${changed}`), `the diff covers ${changed}`);
    }
    assert.ok(!diff.includes("diff --git a/kept.txt"), "an unchanged file is not in the diff");
    assert.ok(!diff.includes("still-here.txt"), "a file dropped from the index but still on disk is unchanged");
    assert.ok(!diff.includes("added-then-removed.txt"));
    assert.ok(diff.includes("-to be deleted\n") && diff.includes("+v3\n") && diff.includes("-v1\n"));
    selectForBudget(snapshot, "what changed in staged.txt", 64 * 1024);
    materializeSnapshot(snapshot, out);
    eachSnapshotFile(snapshot, () => undefined);
  });
  assert.deepEqual(walk(out), MIXED_PATHS);
  assert.deepEqual(fs.readdirSync(cache), ["objects"]);

  // The tree is the one git itself writes for this working state. This last step does change the repository.
  git(repo, "add", "-A");
  assert.equal(snapshot.treeId, git(repo, "write-tree").trim());
});

test("line endings are stored the way git add would store them", (t) => {
  const { repo, cache } = fixture(t);
  // A file committed with CRLF before the repository asked for normalised text keeps its CRLF when edited. A new
  // file is normalised. git decides that from the staged version, which the snapshot has to be able to read.
  write(repo, "windows.txt", "one\r\ntwo\r\n");
  write(repo, "unix.txt", "one\ntwo\n");
  commitAll(repo, "as written");
  write(repo, ".gitattributes", "* text=auto\n");
  commitAll(repo, "normalise text");
  write(repo, "windows.txt", "one\r\ntwo\r\nthree\r\n");
  write(repo, "fresh.txt", "new\r\nfile\r\n");

  const snapshot = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.equal(text(snapshot, "windows.txt"), "one\r\ntwo\r\nthree\r\n");
  assert.equal(text(snapshot, "fresh.txt"), "new\nfile\n");
  const diff = snapshotDiff(snapshot);
  assert.ok(diff !== null && diff.includes("+three\r\n") && !diff.includes("-one"), "only the added line is a change");

  git(repo, "add", "-A");
  assert.equal(snapshot.treeId, git(repo, "write-tree").trim());
});

test(".gitignore is honoured, and unsafe entries are left out with their reasons", (t) => {
  const { repo, cache } = fixture(t);
  const rng = seeded(0x5a4e0001);
  const planted = ["gh", "p_", mixed(rng, 36)].join("");
  // Random text does not compress, so a copy of it in the cache would show in the cache's size.
  const oversized = `${pick(rng, `${ALNUM} \n`, MAX_FILE_BYTES)}\n`;
  write(repo, ".gitignore", "ignored.log\nbuild/\n");
  write(repo, "app.ts", "export const app = 1;\n");
  write(repo, ".env", `API_TOKEN=${planted}\n`);
  write(repo, ".env.example", "API_TOKEN=\n");
  write(repo, "logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  write(repo, "big-tracked.txt", "t".repeat(MAX_FILE_BYTES + 1));
  write(repo, "limit.txt", "y".repeat(MAX_FILE_BYTES));
  fs.symlinkSync("app.ts", path.join(repo, "link.ts"));
  commitAll(repo, "base");

  write(repo, "app.ts", "export const app = 2;\n");
  write(repo, ".env", `API_TOKEN=${planted}\nEXTRA=1\n`);
  write(repo, "ignored.log", "not for anyone\n");
  write(repo, "build/out.js", "ignored output\n");
  write(repo, ".env.local", `API_TOKEN=${planted}\n`);
  write(repo, "certs/server.pem", "not a real key\n");
  write(repo, "config/credentials-prod.json", "{}\n");
  write(repo, ".aws/config", "[default]\n");
  write(repo, "id_rsa", "not a real key\n");
  write(repo, "latin1.txt", Buffer.from([0x66, 0x6f, 0xff, 0xfe, 0x6f]));
  write(repo, "big-untracked.txt", oversized);
  fs.symlinkSync("/etc/hosts", path.join(repo, "loose-link"));
  write(repo, "vendor/lib/inner.txt", "inner\n");
  git(path.join(repo, "vendor", "lib"), "init", "-q", "-b", "main");
  commitAll(path.join(repo, "vendor", "lib"), "inner");

  const snapshot = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));

  assert.deepEqual(paths(snapshot), [".env.example", ".gitignore", "app.ts", "limit.txt"]);
  assert.deepEqual(treePaths(snapshot), paths(snapshot));
  assert.deepEqual(snapshot.excluded, [
    { path: ".aws/config", reason: "deny_list" },
    { path: ".env", reason: "deny_list" },
    { path: ".env.local", reason: "deny_list" },
    { path: "big-tracked.txt", reason: "too_large" },
    { path: "big-untracked.txt", reason: "too_large" },
    { path: "certs/server.pem", reason: "deny_list" },
    { path: "config/credentials-prod.json", reason: "deny_list" },
    { path: "id_rsa", reason: "deny_list" },
    { path: "latin1.txt", reason: "binary" },
    { path: "link.ts", reason: "symlink" },
    { path: "logo.png", reason: "binary" },
    { path: "loose-link", reason: "symlink" },
    { path: "vendor/lib", reason: "submodule" },
  ]);
  assert.equal(reasonOf(snapshot, "ignored.log"), undefined, "an ignored file is not even listed");
  assert.equal(snapshot.dirty, true);
  assert.equal(text(snapshot, ".env"), null);
  assert.equal(text(snapshot, ".env.example"), "API_TOKEN=\n");
  assert.equal(snapshot.files.find((file) => file.path === "limit.txt")?.bytes, MAX_FILE_BYTES, "a file at the limit is kept");

  // The stray large file was never copied into the cache.
  const cached = walk(cache).reduce((sum, relative) => sum + fs.statSync(path.join(cache, relative)).size, 0);
  assert.ok(cached < 64 * 1024, `the cache holds ${cached} bytes`);

  // Excluded files are not in the diff, not as changes and not as deletions.
  const diff = snapshotDiff(snapshot);
  assert.ok(diff !== null && diff.includes("diff --git a/app.ts b/app.ts"));
  assert.ok(!diff.includes("deleted file mode"), "an excluded file is not shown as deleted");
  for (const entry of snapshot.excluded) assert.ok(!diff.includes(`a/${entry.path} `) && !diff.includes(`b/${entry.path}\n`), entry.path);
  assert.ok(!diff.includes(planted) && !diff.includes("EXTRA=1"));

  // They are carried into a selection as left out, and their content is never rendered.
  const selection = selectForBudget(snapshot, "review everything", 1024 * 1024);
  for (const entry of snapshot.excluded) {
    assert.deepEqual(selection.leftOut.find((left) => left.path === entry.path), { path: entry.path, reason: entry.reason });
  }
  const rendered = renderSelection(selection);
  assert.ok(!rendered.includes(planted) && !rendered.includes("not a real key") && !rendered.includes("=== .env ==="));
  assert.ok(rendered.includes("=== .env.example ==="));
});

test("the diff never shows a file the tree leaves out, or the old text of a credentials file that was deleted or renamed", (t) => {
  const { repo, cache } = fixture(t);
  // Plain values on purpose: none has the shape of a secret, so only the rule about the file's name keeps them back.
  write(repo, "src/app.ts", "export const app = 1;\n");
  write(repo, "src/other.ts", "export const other = 1;\n");
  write(repo, ".env", "REGION=plain-value-in-dot-env\n");
  write(repo, "deploy/.npmrc", "registry=https://plain-registry.example.invalid/\n");
  write(repo, ".aws/config", "[default]\nregion = plain-region\noutput = plain-output-before\n");
  write(repo, "logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  write(repo, "big.txt", "t".repeat(MAX_FILE_BYTES + 1));
  commitAll(repo, "base");
  write(repo, "src/app.ts", "export const app = 2;\n");
  // Two of the files the tree leaves out are edited as well, so they differ from the last commit like the one above.
  write(repo, "logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x09, 0x09]));
  write(repo, "big.txt", "u".repeat(MAX_FILE_BYTES + 2));
  const kept = /deleted file mode|plain-value-in-dot-env|plain-registry|plain-region|plain-output-before|logo\.png|big\.txt/;

  // Narrowed to one folder. The tree leaves five files out elsewhere, and none of them is shown as deleted.
  const limited = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache, paths: [":(literal)src"] }));
  assert.equal(limited.excluded.length, 5);
  const narrowed = narrowSnapshot(limited, (file) => file === "src" || file.startsWith("src/"));
  assert.deepEqual(paths(narrowed), ["src/app.ts", "src/other.ts"]);
  assert.deepEqual(narrowed.excluded, []);
  assert.equal(narrowed.treeId, limited.treeId);
  assert.ok(Object.isFrozen(narrowed) && Object.isFrozen(narrowed.files));
  for (const snapshot of [limited, narrowed]) {
    const diff = snapshotDiff(snapshot) ?? "";
    assert.deepEqual(diff.match(/^diff --git .*$/gm), ["diff --git a/src/app.ts b/src/app.ts"], "only the edited file is in the diff");
    assert.doesNotMatch(diff, kept);
  }
  const rendered = renderSelection(selectForBudget(narrowed, "review the change", 1024 * 1024));
  assert.match(rendered, /=== src\/app\.ts ===/);
  assert.doesNotMatch(rendered, kept);
  // Narrowing a full snapshot keeps the diff to the paths that were kept.
  write(repo, "README.md", "new and outside the folder\n");
  const whole = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual((snapshotDiff(whole) ?? "").match(/^diff --git .*$/gm), ["diff --git a/README.md b/README.md", "diff --git a/src/app.ts b/src/app.ts"]);
  assert.deepEqual((snapshotDiff(narrowSnapshot(whole, (file) => file.startsWith("src/"))) ?? "").match(/^diff --git .*$/gm), ["diff --git a/src/app.ts b/src/app.ts"]);
  fs.rmSync(path.join(repo, "README.md"));

  // A copy made by hand does not know what its tree leaves out. It gets no diff, and its files are still read.
  const copied: Snapshot = { ...limited, excluded: [] };
  assert.equal(snapshotDiff(copied), null);
  const fromCopy = selectForBudget(copied, "review the change", 1024 * 1024);
  assert.equal(fromCopy.diff, null);
  assert.ok(fromCopy.included.some((file) => file.path === "src/app.ts"));
  assert.doesNotMatch(renderSelection(fromCopy), kept);

  // Deleted, and renamed to an ordinary name with a line changed. The last commit still holds their text.
  fs.rmSync(path.join(repo, ".env"));
  fs.rmSync(path.join(repo, "deploy/.npmrc"));
  fs.renameSync(path.join(repo, ".aws/config"), path.join(repo, "notes.txt"));
  write(repo, "notes.txt", "[default]\nregion = plain-region\noutput = an ordinary line\n");
  const after = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.equal(after.dirty, true);
  assert.deepEqual(after.excluded, [{ path: "big.txt", reason: "too_large" }, { path: "logo.png", reason: "binary" }], "none of the three is in the folder any more");
  const diff = snapshotDiff(after) ?? "";
  // The file under its ordinary name is new, with the text it has now. Nothing says where it came from.
  assert.deepEqual(diff.match(/^diff --git .*$/gm), ["diff --git a/notes.txt b/notes.txt", "diff --git a/src/app.ts b/src/app.ts"]);
  assert.match(diff, /new file mode 100644\nindex [0-9a-f.]+\n--- \/dev\/null\n\+\+\+ b\/notes\.txt\n/);
  assert.doesNotMatch(diff, /deleted file mode|rename from|plain-value-in-dot-env|plain-registry|plain-output-before|\.aws\/config|\.npmrc|\.env/);
  assert.doesNotMatch(renderSelection(selectForBudget(after, "review everything", 1024 * 1024)), /plain-value-in-dot-env|plain-registry|plain-output-before/);
});

test("a folder that became a file does not bring the folder's credentials files into the diff", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "src/app.ts", "export const app = 1;\n");
  write(repo, "conf/.env", "REGION=plain-value-in-conf-dot-env\n");
  write(repo, "conf/deep/id_rsa.txt", "plain-value-in-a-key-file\n");
  write(repo, "conf/settings.txt", "ordinary = 1\n");
  write(repo, "conf/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  // Here the only credentials file is three folders down.
  write(repo, "keys/one/two/id_ed25519.txt", "plain-value-three-folders-down\n");
  write(repo, "keys/notes.txt", "ordinary notes\n");
  commitAll(repo, "base");
  // git matches a path it is given against everything under a folder of that name as well.
  fs.rmSync(path.join(repo, "conf"), { recursive: true });
  write(repo, "conf", "the folder is a file now\n");
  fs.rmSync(path.join(repo, "keys"), { recursive: true });
  write(repo, "keys", "this folder is a file now too\n");
  const held = /plain-value-in-conf-dot-env|plain-value-in-a-key-file|plain-value-three-folders-down|\.env|id_rsa|id_ed25519/;
  const underConf = ["diff --git a/conf/settings.txt b/conf/settings.txt"];
  const underKeys = ["diff --git a/keys/notes.txt b/keys/notes.txt"];

  const check = (snapshot: Snapshot, sections: string[]): void => {
    const diff = snapshotDiff(snapshot) ?? "";
    // The ordinary files that went with the folder are shown as deleted. The credentials files are not shown.
    assert.deepEqual(diff.match(/^diff --git .*$/gm), sections);
    assert.match(diff, /deleted file mode 100644\nindex [0-9a-f.]+\n--- a\/conf\/settings\.txt\n\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-ordinary = 1\n/);
    assert.doesNotMatch(diff, held);
    // The file that took the folder's place is sent as a file, with what it holds now.
    const rendered = renderSelection(selectForBudget(snapshot, "review the change", 1024 * 1024));
    assert.match(rendered, /the folder is a file now/);
    assert.doesNotMatch(rendered, held);
  };
  const whole = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.deepEqual(paths(whole), ["conf", "keys", "src/app.ts"]);
  assert.deepEqual(whole.excluded, []);
  check(whole, [...underConf, ...underKeys]);
  // The same when the request names that path.
  const limited = buildSnapshot(repo, { cacheDir: cache, paths: [":(literal)conf"] });
  check(narrowSnapshot(limited, (file) => file === "conf" || file.startsWith("conf/")), underConf);
  // Narrowed to the file alone, the files that were under it are no longer among the changes. They stay held back.
  const alone = narrowSnapshot(whole, (file) => file === "conf");
  assert.equal(snapshotDiff(alone), null);
  assert.doesNotMatch(renderSelection(selectForBudget(alone, "review the change", 1024 * 1024)), held);

  // The other way round, a file that became a folder: the old file is shown as deleted and its new files as added.
  fs.rmSync(path.join(repo, "src/app.ts"));
  write(repo, "src/app.ts/index.ts", "export const app = 2;\n");
  const shown = (snapshot: Snapshot): string[] => ((snapshotDiff(snapshot) ?? "").match(/^diff --git .*$/gm) ?? []).sort();
  const swapped = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.deepEqual(shown(swapped), [...underConf, ...underKeys, "diff --git a/src/app.ts b/src/app.ts", "diff --git a/src/app.ts/index.ts b/src/app.ts/index.ts"]);
  assert.match(snapshotDiff(swapped) ?? "", /deleted file mode 100644\nindex [0-9a-f.]+\n--- a\/src\/app\.ts\n/);
  // With a credentials file in the new folder, the old file's name is not given to git, so its removal is not shown.
  // The new files still are.
  write(repo, "src/app.ts/.env", "REGION=plain-value-in-the-new-folder\n");
  const guarded = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.deepEqual(guarded.excluded, [{ path: "src/app.ts/.env", reason: "deny_list" }]);
  assert.deepEqual(shown(guarded), [...underConf, ...underKeys, "diff --git a/src/app.ts/index.ts b/src/app.ts/index.ts"]);
  assert.doesNotMatch(snapshotDiff(guarded) ?? "", /plain-value-in-the-new-folder/);
  assert.doesNotMatch(snapshotDiff(guarded) ?? "", held);
});

test("a file that usually holds credentials is never read into the cache", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "app.ts", "export const app = 1;\n");
  write(repo, ".env", "REGION=committed-plain-value\n");
  write(repo, "certs/server.pem", "committed-pem-plain-value\n");
  commitAll(repo, "base");
  write(repo, "app.ts", "export const app = 2;\n");
  write(repo, ".env", "REGION=edited-plain-value\n"); // tracked and edited
  write(repo, "deploy/.npmrc", "registry=https://untracked-plain-value.example.invalid/\n"); // new and not ignored
  write(repo, "config/credentials-prod.json", "{\"note\":\"staged-plain-value\"}\n");
  git(repo, "add", "config/credentials-prod.json"); // staged, then edited again
  write(repo, "config/credentials-prod.json", "{\"note\":\"edited-after-staging-plain-value\"}\n");
  fs.rmSync(path.join(repo, "certs/server.pem")); // tracked and deleted

  const snapshot = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache, forSelection: true }));
  assert.deepEqual(snapshot.excluded, [
    { path: ".env", reason: "deny_list" },
    { path: "config/credentials-prod.json", reason: "deny_list" },
    { path: "deploy/.npmrc", reason: "deny_list" },
  ], "the one that was deleted is not in the folder, so it is not listed");
  assert.deepEqual(paths(snapshot), ["app.ts"]);
  assert.deepEqual(treePaths(snapshot), ["app.ts"]);
  assert.equal(snapshot.dirty, true);
  const selection = selectForBudget(snapshot, "review everything", 1024 * 1024);
  assert.deepEqual((selection.diff ?? "").match(/^diff --git .*$/gm), ["diff --git a/app.ts b/app.ts"]);

  // Every object the cache holds, read with the cache as the only object directory.
  const values = ["committed-plain-value", "edited-plain-value", "untracked-plain-value", "staged-plain-value", "edited-after-staging-plain-value", "committed-pem-plain-value"];
  const cacheIsClean = (when: string): void => {
    const held = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], {
      cwd: repo, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_OBJECT_DIRECTORY: snapshot.objectDir },
    }).toString("latin1");
    assert.match(held, /export const app = 2;/, "the edited ordinary file is in the cache");
    for (const value of values) assert.ok(!held.includes(value), `${when}: ${value} was copied into the cache`);
    for (const relative of walk(cache)) {
      const bytes = fs.readFileSync(path.join(cache, relative)).toString("latin1");
      for (const value of values) assert.ok(!bytes.includes(value), `${when}: ${value} is in ${relative}`);
    }
  };
  cacheIsClean("after the first snapshot");

  // The same checkout again gives the same answer from what was kept, and still reads none of them.
  const again = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(again.treeId, snapshot.treeId);
  assert.deepEqual(again.excluded, snapshot.excluded);

  // Naming them outright changes nothing: each is left out by its name, and none is read.
  const named = assertUntouched(repo, () => buildSnapshot(repo, {
    cacheDir: cache, forSelection: true, paths: [":(literal).env", ":(literal)deploy/.npmrc", ":(literal)config", ":(literal)certs"],
  }));
  assert.deepEqual(named.excluded, snapshot.excluded);
  assert.deepEqual(paths(named), ["app.ts"], "the one file left is as the last commit has it: it was not among the named paths");
  assert.equal(text(named, "app.ts"), "export const app = 1;\n");
  const asked = narrowSnapshot(named, (file) => file !== "app.ts");
  assert.deepEqual(paths(asked), []);
  assert.equal(snapshotDiff(asked), null);
  assert.equal(snapshotDiff(named), null);
  cacheIsClean("after naming them");
});

test("the first snapshot of a repository copies the last commit's directories in as one pack", (t) => {
  const { base, repo, cache } = fixture(t);
  for (let n = 0; n < 40; n++) write(repo, `pkg${n}/src/deep/file.ts`, `export const v${n} = ${n};\n`);
  commitAll(repo, "base");
  write(repo, "pkg7/src/deep/file.ts", "export const v7 = 70;\n");

  const snapshot = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  const inCache = (args: string[], input?: string): string => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", input, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_OBJECT_DIRECTORY: snapshot.objectDir },
  }).trim();
  const packs = (): string[] => fs.readdirSync(path.join(snapshot.objectDir, "pack")).filter((name) => name.endsWith(".pack"));
  /** Directories written as a file of their own. (A new checkout also has every file written once: git reads them all again.) */
  const looseTrees = (): number => {
    const ids = walk(snapshot.objectDir).filter((relative) => /^[0-9a-f]{2}\/[0-9a-f]{38,62}$/.test(relative)).map((relative) => relative.replace("/", ""));
    return inCache(["cat-file", "--batch-check=%(objecttype)"], `${ids.join("\n")}\n`).split("\n").filter((type) => type === "tree").length;
  };
  assert.equal(packs().length, 1);
  // The four directories above the edited file. Without the pack it is every directory: 125 files.
  assert.equal(looseTrees(), 4);
  // The pack holds the 121 directories of the last commit and no file content.
  const packed = inCache(["verify-pack", "-v", path.join(snapshot.objectDir, "pack", packs()[0].replace(/\.pack$/, ".idx"))])
    .split("\n").filter((row) => /^[0-9a-f]{40,64} /.test(row)).map((row) => row.split(" ")[1]);
  assert.equal(packed.length, 121);
  assert.ok(packed.every((type) => type === "tree"), "only directories were copied in");

  // The tree is the one git itself writes for this checkout.
  const index = path.join(base, "expected-index");
  const own = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
  own("read-tree", "HEAD");
  own("add", "-A");
  assert.equal(snapshot.treeId, own("write-tree"));

  // Later snapshots write what changed and copy nothing in again.
  write(repo, "pkg9/src/deep/file.ts", "export const v9 = 90;\n");
  const next = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.notEqual(next.treeId, snapshot.treeId);
  assert.equal(packs().length, 1);
  assert.equal(looseTrees(), 8);
});

test("the diff by path is the diff git gives for the two trees, in one command or in several", (t) => {
  const { repo, cache } = fixture(t);
  const body = Array.from({ length: 40 }, (_, n) => `line ${n} of a file that moves`).join("\n");
  write(repo, "a.txt", "one\n");
  write(repo, "dir/b.txt", "two\n");
  write(repo, "gone.txt", "removed later\n");
  write(repo, "mode.sh", "#!/bin/sh\n", 0o644);
  write(repo, "moved-from.txt", `${body}\n`);
  write(repo, "we[i]rd*name?.txt", "pattern characters in a name\n");
  write(repo, ":colon first.txt", "a colon first, and a space\n");
  for (let n = 0; n < 300; n++) write(repo, `many/f${n}.txt`, `${n}\n`);
  commitAll(repo, "base");

  write(repo, "a.txt", "one\nmore\n");
  fs.rmSync(path.join(repo, "gone.txt"));
  fs.chmodSync(path.join(repo, "mode.sh"), 0o755);
  fs.renameSync(path.join(repo, "moved-from.txt"), path.join(repo, "moved-to.txt"));
  fs.appendFileSync(path.join(repo, "moved-to.txt"), "and one more line\n");
  write(repo, "we[i]rd*name?.txt", "pattern characters in a name, edited\n");
  write(repo, ":colon first.txt", "a colon first, and a space, edited\n");
  write(repo, "new.txt", "new\n");

  const flags = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"];
  const fileDiffs = (diff: string): string[] => diff.split(/^(?=diff --git )/m).filter(Boolean).sort();
  const check = (snapshot: Snapshot, changedFiles: number): void => {
    assert.deepEqual(snapshot.excluded, [], "nothing is left out here, so the two trees can be compared as they are");
    const expected = fileDiffs(redactForEgress(inSnapshot(snapshot, ...flags, snapshot.baseCommit, snapshot.treeId)).text);
    const actual = fileDiffs(snapshotDiff(snapshot) ?? "");
    assert.equal(actual.length, changedFiles);
    assert.deepEqual(actual, expected);
  };
  const few = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  check(few, 7);
  const text = snapshotDiff(few) ?? "";
  assert.match(text, /rename from moved-from\.txt\nrename to moved-to\.txt/, "a rename is still shown as one");
  assert.match(text, /old mode 100644\nnew mode 100755/);
  assert.match(text, /diff --git "?a\/we\[i\]rd\*name\?\.txt/);
  assert.match(text, /colon first\.txt/);

  // More paths than one command names: the same file diffs come from several commands.
  for (let n = 0; n < 300; n++) write(repo, `many/f${n}.txt`, `${n}\nedited\n`);
  const many = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  check(many, 307);
});

test("the deny list and the binary test behave as documented", () => {
  for (const denied of [
    ".env", ".env.local", "config/.env.production", ".ENV", "certs/server.pem", "deploy/tls.key", "store.p12", "a.pfx",
    "release.keystore", "app.jks", "id_rsa", "id_rsa.pub", "home/id_ed25519", "id_ecdsa_old", ".npmrc", ".netrc", ".pypirc",
    "credentials.json", "gcp/credentials-prod.json", "infra/terraform.tfstate", "infra/prod.tfvars", ".aws/config",
    "home/.ssh/known_hosts", ".gnupg/pubring.kbx",
    // `.env*` is every name that starts with `.env`, not only `.env` and `.env.<something>`.
    ".envrc", "config/.envrc", ".env-staging", ".env_prod", ".ENVRC",
  ]) assert.equal(isDenyListed(denied), true, denied);
  for (const allowed of [
    ".env.example", ".env.sample", "sub/.env.example", "src/env.ts", "docs/pem.md", "keys.ts", "src/credentials.ts",
    "credentials/readme.md", "environment.yml", "aws/config.ts", "ssh/config", "README.md",
    "dotenv.ts",
  ]) assert.equal(isDenyListed(allowed), false, allowed);

  assert.equal(isBinary(Buffer.from("plain text, with an accent: é\n")), false);
  assert.equal(isBinary(Buffer.alloc(0)), false);
  assert.equal(isBinary(Buffer.from([0x61, 0x00, 0x62])), true, "a NUL byte near the start");
  assert.equal(isBinary(Buffer.from([0x66, 0x6f, 0xff, 0xfe])), true, "bytes that are not UTF-8");
  assert.equal(isBinary(Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00])])), false, "a NUL byte after the first 8 KB");
  assert.equal(isBinary(new Uint8Array([0x68, 0x69])), false);
});

test("the same checkout gives the same tree twice, and an edit changes it", (t) => {
  const { base, repo, cache } = fixture(t);
  write(repo, "a.txt", "one\n");
  write(repo, "src/b.ts", "export const b = 1;\n");
  commitAll(repo, "base");

  const clean = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(clean.dirty, false);
  assert.equal(clean.treeId, git(repo, "rev-parse", "HEAD^{tree}").trim(), "a clean checkout is the commit's own tree");
  assert.equal(snapshotDiff(clean), null);
  assert.equal(selectForBudget(clean, "", 4096).diff, null);

  write(repo, "a.txt", "two\n");
  write(repo, "c.txt", "new\n");
  const first = buildSnapshot(repo, { cacheDir: cache });
  const second = buildSnapshot(repo, { cacheDir: cache });
  const elsewhere = buildSnapshot(repo, { cacheDir: path.join(base, "other-cache") });
  assert.equal(first.dirty, true);
  assert.notEqual(first.treeId, clean.treeId);
  assert.equal(second.treeId, first.treeId);
  assert.deepEqual(second, first);
  assert.equal(elsewhere.treeId, first.treeId, "the tree does not depend on the cache");
  assert.equal(elsewhere.repoId, first.repoId);

  write(repo, "a.txt", "three\n");
  const edited = buildSnapshot(repo, { cacheDir: cache });
  assert.notEqual(edited.treeId, first.treeId);
  // The earlier snapshot still reads as it was taken.
  assert.equal(text(first, "a.txt"), "two\n");
  assert.equal(text(edited, "a.txt"), "three\n");

  write(repo, "a.txt", "one\n");
  fs.rmSync(path.join(repo, "c.txt"));
  const restored = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(restored.treeId, clean.treeId);
  assert.equal(restored.dirty, false);

  // A new commit moves the base but not the identity of the repository.
  write(repo, "a.txt", "four\n");
  const next = commitAll(repo, "second");
  const later = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(later.baseCommit, next);
  assert.equal(later.repoId, clean.repoId);
});

test("a repeat request on unchanged files reads back what was worked out, and anything else works it out again", (t) => {
  const { base, repo, cache } = fixture(t);
  for (let n = 0; n < 400; n++) write(repo, `src/part${n % 16}/file${n}.ts`, `export const value${n} = ${n};\n`.repeat(60));
  write(repo, "logo.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
  write(repo, ".env", "SYNTHETIC=1\n");
  commitAll(repo, "base");
  write(repo, "src/part0/file0.ts", "export const changed = true;\n");
  write(repo, "notes.md", "An untracked note.\n");
  write(repo, "big.txt", "x".repeat(MAX_FILE_BYTES + 1)); // untracked and too large: it never enters the tree

  const worked = (): number => snapshotCounts.classified, read = (): number => snapshotCounts.reused;
  let classified = worked(), reused = read(), filesRead = snapshotCounts.filesRead;
  const startedFirst = performance.now();
  const first = buildSnapshot(repo, { cacheDir: cache });
  const firstMs = performance.now() - startedFirst;
  assert.deepEqual([worked(), read()], [++classified, reused], "the first request works the answer out");
  assert.equal(snapshotCounts.filesRead, filesRead += 402, "by reading every file once: 400 sources, the note and the logo, and never .env");
  const startedSecond = performance.now();
  const second = buildSnapshot(repo, { cacheDir: cache });
  const secondMs = performance.now() - startedSecond;
  assert.deepEqual([worked(), read()], [classified, ++reused], "the second reads the answer back");
  console.log(`snapshot of ${first.files.length} files: ${firstMs.toFixed(0)} ms worked out, ${secondMs.toFixed(0)} ms read back`);
  assert.deepEqual(second, first);
  assert.ok(Object.isFrozen(second) && Object.isFrozen(second.files) && Object.isFrozen(second.files[0]) && Object.isFrozen(second.excluded));
  assert.equal(first.files.length, 401);
  assert.deepEqual(second.excluded, [
    { path: ".env", reason: "deny_list" }, { path: "big.txt", reason: "too_large" }, { path: "logo.bin", reason: "binary" },
  ]);
  assert.equal(text(second, "src/part0/file0.ts"), "export const changed = true;\n");
  assert.equal(text(second, "notes.md"), "An untracked note.\n");
  assert.equal(text(second, ".env"), null);
  const out = path.join(base, "materialized");
  fs.mkdirSync(out);
  materializeSnapshot(second, out);
  assert.equal(walk(out).length, 401);
  assert.equal(fs.existsSync(path.join(out, ".env")), false);

  // An untracked file that is too large is part of the answer though it is not part of the tree.
  fs.rmSync(path.join(repo, "big.txt"));
  const withoutBig = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual([worked(), read()], [++classified, reused]);
  assert.equal(withoutBig.treeId, first.treeId);
  assert.equal(reasonOf(withoutBig, "big.txt"), undefined);
  assert.equal(snapshotCounts.filesRead, filesRead, "worked out again without reading a file: every content id was seen before");

  // Committing the same files keeps the tree, so the answer is read back, with the base and the dirty flag of now.
  assert.equal(withoutBig.dirty, true);
  const head = commitAll(repo, "second");
  const committed = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual([worked(), read()], [classified, ++reused], "the same files, now committed");
  assert.deepEqual([committed.baseCommit, committed.dirty, committed.treeId], [head, false, first.treeId]);
  assert.deepEqual(committed.files, withoutBig.files);
  write(repo, "notes.md", "An edited note.\n");
  write(repo, "logo-copy.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
  write(repo, "second.bin", Buffer.from([9, 0, 9, 0]));
  const dirty = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual([worked(), read()], [++classified, reused], "an edit is another tree");
  assert.equal(snapshotCounts.filesRead, filesRead += 2, "only the edited note and the new binary file were read: the copy has content seen before");
  assert.deepEqual(dirty.excluded.map(item => `${item.path}:${item.reason}`), [".env:deny_list", "logo-copy.bin:binary", "logo.bin:binary", "second.bin:binary"]);
  assert.equal(text(dirty, "notes.md"), "An edited note.\n");
  const next = commitAll(repo, "third");
  const clean = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual([worked(), read()], [classified, ++reused], "the same files, committed");
  assert.deepEqual([clean.treeId, clean.baseCommit], [dirty.treeId, next]);
  assert.deepEqual(clean.files, dirty.files);

  // Only a few answers are kept for one repository.
  const keptDir = path.join(cache, "objects", first.repoId, "align-kept");
  for (let n = 0; n < 4; n++) {
    write(repo, "notes.md", `Note number ${n}.\n`);
    buildSnapshot(repo, { cacheDir: cache });
  }
  classified += 4;
  filesRead += 4;
  assert.deepEqual([worked(), read(), snapshotCounts.filesRead], [classified, reused, filesRead]);
  assert.equal(fs.readdirSync(keptDir).length, 4);
  assert.ok(fs.readdirSync(keptDir).every(name => /^[0-9a-f]{64}\.json$/.test(name)));
  assert.equal(fs.statSync(path.join(keptDir, fs.readdirSync(keptDir)[0])).mode & 0o777, 0o600);
  const latest = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual([worked(), read()], [classified, ++reused]);

  // An answer that cannot be used is worked out again: damaged, naming a file that is never sent, or naming a tree
  // that is not there.
  const keptFiles = (): string[] => fs.readdirSync(keptDir).map(name => path.join(keptDir, name));
  const saved = new Map(keptFiles().map(file => [file, fs.readFileSync(file, "utf8")]));
  for (const file of keptFiles()) fs.writeFileSync(file, "{ not json");
  assert.deepEqual(buildSnapshot(repo, { cacheDir: cache }), latest);
  assert.deepEqual([worked(), read()], [++classified, reused]);
  assert.equal(snapshotCounts.filesRead, filesRead += 403, "with nothing usable kept, every file is read again: the two logos hold the same bytes, read once");
  for (const [file, body] of saved) {
    const kept = JSON.parse(body) as { files: unknown[][] };
    kept.files.push([".env", kept.files[0][1], 12, "100644"]);
    fs.writeFileSync(file, JSON.stringify(kept));
  }
  const strict = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual([worked(), read()], [++classified, reused]);
  assert.equal(strict.files.some(file => file.path === ".env"), false);
  assert.deepEqual(strict, latest);
  assert.equal(snapshotCounts.filesRead, filesRead += 403, "and nothing is taken from an answer that names such a file");
  // An answer worked out under other rules is not used, for the tree or for what it says about contents.
  for (const file of keptFiles()) fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/"rules":"[0-9a-f]{64}"/, `"rules":"${"0".repeat(64)}"`));
  assert.deepEqual(buildSnapshot(repo, { cacheDir: cache }), latest);
  assert.deepEqual([worked(), read()], [++classified, reused]);
  assert.equal(snapshotCounts.filesRead, filesRead += 403);
  // Another cache has the repository's own objects but not the tree this answer names.
  const otherCache = path.join(base, "other-cache");
  const otherKept = path.join(otherCache, "objects", first.repoId, "align-kept");
  fs.mkdirSync(otherKept, { recursive: true });
  for (const file of keptFiles()) fs.copyFileSync(file, path.join(otherKept, path.basename(file)));
  assert.deepEqual({ ...buildSnapshot(repo, { cacheDir: otherCache }), objectDir: latest.objectDir }, latest);
  assert.deepEqual([worked(), read()], [++classified, reused], "the tree was not in that cache, so the answer was not used");
  assert.equal(snapshotCounts.filesRead, filesRead, "though what it says about each content id still holds");
  assert.deepEqual(buildSnapshot(repo, { cacheDir: otherCache }).treeId, latest.treeId);
  assert.deepEqual([worked(), read()], [classified, ++reused]);
});

test("a folder that is not a checkout, and a repository with no commit, are refused", (t) => {
  const { base, repo, cache } = fixture(t);
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);
  write(plain, "file.txt", "not in a repository\n");
  assert.throws(() => buildSnapshot(plain, { cacheDir: cache }), refusal("not_a_repo"));
  assert.throws(() => buildSnapshot(path.join(base, "does-not-exist"), { cacheDir: cache }), refusal("not_a_repo"));

  write(repo, "first.txt", "nothing committed yet\n");
  assert.throws(() => buildSnapshot(repo, { cacheDir: cache }), refusal("no_commits"));
  git(repo, "add", "first.txt");
  assert.throws(() => buildSnapshot(repo, { cacheDir: cache }), refusal("no_commits"));

  // A cache inside the checkout would be swept into the snapshot, so it is rejected before anything is written.
  commitAll(repo, "base");
  assert.throws(() => buildSnapshot(repo, { cacheDir: path.join(repo, ".cache") }), /outside the repository/);
  assert.equal(fs.existsSync(path.join(repo, ".cache")), false);
  assert.equal(buildSnapshot(repo, { cacheDir: cache }).dirty, false);
});

test("readSnapshotFile and eachSnapshotFile return the uncommitted content", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "notes.md", "committed\n");
  write(repo, "same-a.txt", "identical content\n");
  write(repo, "same-b.txt", "identical content\n");
  write(repo, "removed.txt", "soon gone\n");
  write(repo, ".env", "X=1\n");
  commitAll(repo, "base");
  write(repo, "notes.md", "edited and not committed é\n");
  write(repo, "extra.bin.txt", "untracked\n");
  fs.rmSync(path.join(repo, "removed.txt"));
  const snapshot = buildSnapshot(repo, { cacheDir: cache });

  assert.deepEqual(readSnapshotFile(snapshot, "notes.md"), Buffer.from("edited and not committed é\n"));
  assert.deepEqual(readSnapshotFile(snapshot, "extra.bin.txt"), Buffer.from("untracked\n"));
  assert.equal(readSnapshotFile(snapshot, "removed.txt"), null, "a deleted file");
  assert.equal(readSnapshotFile(snapshot, ".env"), null, "an excluded file");
  assert.equal(readSnapshotFile(snapshot, "no/such/file"), null);
  assert.equal(readSnapshotFile(snapshot, "../notes.md"), null);

  // The snapshot does not follow later edits.
  write(repo, "notes.md", "edited again\n");
  assert.equal(text(snapshot, "notes.md"), "edited and not committed é\n");

  const visited = new Map<string, string>();
  eachSnapshotFile(snapshot, (file, bytes) => {
    assert.ok(!visited.has(file.path), `${file.path} is visited once`);
    assert.equal(bytes.length, file.bytes);
    visited.set(file.path, bytes.toString("utf8"));
  });
  assert.deepEqual([...visited.keys()].sort(), paths(snapshot));
  assert.deepEqual([...visited.keys()].sort(), ["extra.bin.txt", "notes.md", "same-a.txt", "same-b.txt"]);
  for (const file of snapshot.files) assert.equal(visited.get(file.path), text(snapshot, file.path), file.path);
  assert.equal(visited.get("same-a.txt"), "identical content\n");
  assert.equal(visited.get("same-b.txt"), "identical content\n");
});

test("materializeSnapshot reproduces contents and the executable bit, and refuses a destination that is not empty", (t) => {
  const { base, repo, cache } = fixture(t);
  mixedCheckout(repo);
  write(repo, ".env", "SECRET=1\n");
  const snapshot = buildSnapshot(repo, { cacheDir: cache });

  const out = path.join(base, "out");
  fs.mkdirSync(out);
  materializeSnapshot(snapshot, out);
  assert.deepEqual(walk(out), MIXED_PATHS, "exactly the included files, and no excluded one");
  for (const file of snapshot.files) {
    const target = path.join(out, file.path);
    const stat = fs.lstatSync(target);
    assert.ok(stat.isFile(), file.path);
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(path.join(repo, file.path)), file.path);
    assert.equal(stat.mode & 0o777, file.path === "tool.sh" ? 0o755 : 0o644, file.path);
  }

  assert.throws(() => materializeSnapshot(snapshot, out), /must be empty/);
  const occupied = path.join(base, "occupied");
  fs.mkdirSync(occupied);
  write(occupied, "already.txt", "here first\n");
  assert.throws(() => materializeSnapshot(snapshot, occupied), /must be empty/);
  assert.deepEqual(walk(occupied), ["already.txt"]);
  assert.throws(() => materializeSnapshot(snapshot, path.join(base, "missing")));
  // A link to a directory is not a directory to write into.
  const real = path.join(base, "real");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(base, "alias"));
  assert.throws(() => materializeSnapshot(snapshot, path.join(base, "alias")), /existing directory/);
  assert.deepEqual(fs.readdirSync(real), []);

  // A path that would leave the destination is refused before anything is written.
  const escaping: Snapshot = { ...snapshot, files: [{ ...snapshot.files[0], path: "../escaped.txt" }] };
  assert.throws(() => materializeSnapshot(escaping, real), /leave the destination/);
  assert.deepEqual(fs.readdirSync(real), []);
  assert.equal(fs.existsSync(path.join(base, "escaped.txt")), false);
});

/** Each snapshot file is either included or left out, once, and the reported size is the rendered size. */
function assertAccounted(snapshot: Snapshot, selection: Selection, limit: number): string {
  const rendered = renderSelection(selection);
  assert.equal(selection.bytes, Buffer.byteLength(rendered, "utf8"));
  assert.ok(selection.bytes <= limit, `rendered ${selection.bytes} bytes for a limit of ${limit}`);
  const seen = [...selection.included.map((file) => file.path), ...selection.leftOut.map((file) => file.path)].sort();
  const expected = [...snapshot.files.map((file) => file.path), ...snapshot.excluded.map((file) => file.path)].sort();
  assert.deepEqual(seen, expected);
  const counted = selection.included.reduce((sum, file) => sum + file.redactions, 0);
  assert.ok(selection.redactions >= counted);
  return rendered;
}

test("selectForBudget puts the diff first, then named, changed and matching files, inside the limit", (t) => {
  const { repo, cache } = fixture(t);
  const rng = seeded(0x5a4e0002);
  const planted = ["gl", "pat", "-", mixed(rng, 20)].join("");
  const diffPlanted = mixed(rng, 24);
  const leaked = Array.from({ length: 6 }, () => ["gh", "p_", mixed(rng, 36)].join(""));
  write(repo, "aaa.ts", "export const unrelated = 1;\n");
  write(repo, "changed.ts", "export const value = 1;\n");
  write(repo, "zeta/target-module.ts", "export const target = true;\n");
  write(repo, "zz-billing.ts", "export function invoiceRounding(total: number): number { return Math.round(total); }\n");
  write(repo, "settings.ts", [
    "export const region = \"eu-west-1\";",
    "export const retries = 3;",
    `const apiToken = "${planted}";`,
    "export function describe(): string { return `${region} with ${retries} retries`; }",
    "",
  ].join("\n"));
  write(repo, "leaky.txt", `${leaked.join("\n")}\n`);
  write(repo, ".env", "X=1\n");
  commitAll(repo, "base");
  write(repo, "changed.ts", `export const value = 2;\nconst password = "${diffPlanted}";\n`);
  const snapshot = buildSnapshot(repo, { cacheDir: cache });

  // Plenty of room: the diff leads, and files follow in priority order.
  const prompt = "Look at zeta/target-module.ts and fix the invoice rounding";
  const roomy = selectForBudget(snapshot, prompt, 512 * 1024);
  const rendered = assertAccounted(snapshot, roomy, 512 * 1024);
  assert.ok(rendered.startsWith("## Changes since the last commit\ndiff --git a/changed.ts b/changed.ts\n"));
  assert.ok(roomy.diff !== null && roomy.diff.includes("+export const value = 2;"));
  assert.ok(rendered.indexOf("## Files\n") > rendered.indexOf("+export const value = 2;"), "files come after the diff");
  assert.deepEqual(roomy.included.map((file) => file.path),
    ["zeta/target-module.ts", "changed.ts", "zz-billing.ts", "aaa.ts", "settings.ts"]);
  assert.ok(rendered.includes("=== zeta/target-module.ts ===\nexport const target = true;\n"));

  // A file named only by its base name still outranks changed files.
  const byName = selectForBudget(snapshot, "why does target-module.ts exist", 512 * 1024);
  assert.equal(byName.included[0].path, "zeta/target-module.ts");
  assert.equal(byName.included[1].path, "changed.ts");
  // With nothing named, the changed file is first.
  assert.equal(selectForBudget(snapshot, "", 512 * 1024).included[0].path, "changed.ts");

  // Planted secrets: gone from the diff and from the included file, and counted.
  assert.ok(!rendered.includes(planted) && !rendered.includes(diffPlanted));
  assert.ok(rendered.includes(`const apiToken = "${REDACTED}";`));
  assert.ok(rendered.includes(`+const password = "${REDACTED}";`));
  assert.equal(roomy.included.find((file) => file.path === "settings.ts")?.redactions, 1);
  assert.ok(roomy.redactions >= 3, "one in the diff, one in changed.ts, one in settings.ts");

  // A file that is mostly secrets is left out whole.
  assert.deepEqual(roomy.leftOut, [{ path: ".env", reason: "deny_list" }, { path: "leaky.txt", reason: "mostly_redacted" }]);
  for (const token of leaked) assert.ok(!rendered.includes(token));
  assert.ok(!rendered.includes("=== leaky.txt ==="));

  // Tight budgets: never over the limit, and what does not fit is named as over budget.
  for (const limit of [0, 1, 40, 120, 200, 320, 600, 1200, 5000]) {
    const tight = selectForBudget(snapshot, prompt, limit);
    assertAccounted(snapshot, tight, limit);
    for (const left of tight.leftOut) {
      if (left.path === ".env") assert.equal(left.reason, "deny_list");
      else if (left.path === "leaky.txt") assert.ok(left.reason === "mostly_redacted" || left.reason === "over_budget");
      else assert.equal(left.reason, "over_budget", `${left.path} at ${limit}`);
    }
  }
  const nothing = selectForBudget(snapshot, prompt, 0);
  assert.equal(nothing.diff, null);
  assert.deepEqual(nothing.included, []);
  assert.equal(nothing.bytes, 0);
  assert.equal(renderSelection(nothing), "");

  // A budget too small for the diff drops the diff whole and still takes the files that fit.
  const small = selectForBudget(snapshot, prompt, 200);
  assert.equal(small.diff, null);
  assert.ok(small.included.length >= 1);
  assert.equal(small.included[0].path, "zeta/target-module.ts");
  assert.ok(small.leftOut.some((left) => left.reason === "over_budget"));
  assert.ok(renderSelection(small).startsWith("## Files\n=== zeta/target-module.ts ===\n"));
  // A smaller file after one that did not fit is still taken.
  const order = roomy.included.map((file) => file.path);
  const skippedThenTaken = small.included.some((file) => small.leftOut.some((left) =>
    left.reason === "over_budget" && order.indexOf(left.path) !== -1 && order.indexOf(left.path) < order.indexOf(file.path)));
  assert.ok(skippedThenTaken, "selection keeps trying smaller files after one is over budget");

  // The same inputs give the same selection.
  assert.deepEqual(selectForBudget(snapshot, prompt, 600), selectForBudget(snapshot, prompt, 600));
});

test("a subdirectory resolves to the same snapshot as the top level", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "top.txt", "top\n");
  write(repo, "dir/inner/deep.txt", "deep\n");
  commitAll(repo, "base");
  write(repo, "dir/inner/deep.txt", "deep, edited\n");
  write(repo, "dir/new.txt", "new\n");

  const top = buildSnapshot(repo, { cacheDir: cache });
  const inner = buildSnapshot(path.join(repo, "dir", "inner"), { cacheDir: cache });
  assert.equal(inner.repoRoot, repo);
  assert.deepEqual(inner, top);
  assert.deepEqual(paths(inner), ["dir/inner/deep.txt", "dir/new.txt", "top.txt"]);
});

test("limiting to paths takes changes under them and the last commit elsewhere", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "a.txt", "a1\n");
  write(repo, "sub/b.txt", "b1\n");
  commitAll(repo, "base");
  write(repo, "a.txt", "a2\n");
  git(repo, "add", "a.txt");
  write(repo, "sub/b.txt", "b2\n");
  write(repo, "sub/new.txt", "n\n");
  write(repo, "outside.txt", "o\n");

  const limited = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache, paths: ["sub"] }));
  assert.deepEqual(paths(limited), ["a.txt", "sub/b.txt", "sub/new.txt"]);
  assert.equal(text(limited, "a.txt"), "a1\n", "a staged change outside the paths is not taken");
  assert.equal(text(limited, "sub/b.txt"), "b2\n");
  assert.equal(limited.dirty, true);

  const whole = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual(paths(whole), ["a.txt", "outside.txt", "sub/b.txt", "sub/new.txt"]);
  assert.equal(text(whole, "a.txt"), "a2\n");
});

test("a missing index and a sparse checkout still give the full tree", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "top.txt", "top\n");
  write(repo, "keep/a.txt", "a\n");
  write(repo, "drop/b.txt", "b\n");
  commitAll(repo, "base");
  const committed = git(repo, "rev-parse", "HEAD^{tree}").trim();

  // Outside the sparse cone the files are not on disk, and they are not deletions.
  git(repo, "sparse-checkout", "set", "--cone", "keep");
  assert.equal(fs.existsSync(path.join(repo, "drop", "b.txt")), false);
  const sparse = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.equal(sparse.treeId, committed);
  assert.equal(sparse.dirty, false);
  assert.deepEqual(paths(sparse), ["drop/b.txt", "keep/a.txt", "top.txt"]);
  assert.equal(text(sparse, "drop/b.txt"), "b\n");
  write(repo, "keep/a.txt", "a, edited\n");
  const sparseEdited = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual(paths(sparseEdited), ["drop/b.txt", "keep/a.txt", "top.txt"]);
  assert.equal(text(sparseEdited, "keep/a.txt"), "a, edited\n");
  git(repo, "sparse-checkout", "disable");

  // With no index file at all the snapshot is built from the last commit and the files on disk.
  const withIndex = buildSnapshot(repo, { cacheDir: cache });
  fs.rmSync(path.join(repo, ".git", "index"));
  const withoutIndex = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(withoutIndex.treeId, withIndex.treeId);
  assert.deepEqual(withoutIndex.files, withIndex.files);
  assert.equal(fs.existsSync(path.join(repo, ".git", "index")), false, "the snapshot did not create an index");
});

test("deleted HEAD-side too_large, binary, symlink and submodule files are omitted from diffs", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "keep.ts", "export const k = 1;\n");
  write(repo, "big-old.txt", "Z".repeat(MAX_FILE_BYTES + 64));
  write(repo, "bin-old.dat", Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
  fs.symlinkSync("keep.ts", path.join(repo, "old-link"));
  write(repo, "sub/inner.txt", "inner\n");
  git(path.join(repo, "sub"), "init", "-q", "-b", "main");
  commitAll(path.join(repo, "sub"), "sub base");
  git(repo, "add", "keep.ts", "big-old.txt", "bin-old.dat", "old-link", "sub");
  git(repo, "commit", "-q", "-m", "base with unsafe entries");

  // Delete all four unsafe HEAD-side entries and make one ordinary edit.
  fs.rmSync(path.join(repo, "big-old.txt"));
  fs.rmSync(path.join(repo, "bin-old.dat"));
  fs.rmSync(path.join(repo, "old-link"));
  fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
  write(repo, "keep.ts", "export const k = 2;\n");

  const snap = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  const diff = snapshotDiff(snap) ?? "";
  assert.deepEqual(diff.match(/^diff --git .*$/gm), ["diff --git a/keep.ts b/keep.ts"]);
  assert.doesNotMatch(diff, /big-old\.txt|bin-old\.dat|old-link|Subproject|ZZZZZZZZ/);
  const sel = selectForBudget(snap, "review", 1024 * 1024);
  assert.doesNotMatch(renderSelection(sel), /big-old\.txt|bin-old\.dat|old-link|ZZZZZZZZ/);
});

test("git filter.*.(clean|smudge|process) and poisoned GIT_CONFIG_* env vars are neutralized during snapshot", (t) => {
  const { base, repo, cache } = fixture(t);
  const marker = path.join(base, "filter-ran");
  write(repo, ".gitattributes", "*.txt filter=evil\n");
  write(repo, "note.txt", "hello\n");
  commitAll(repo, "base");

  // Configure a required clean/smudge/process filter that would write a marker if executed.
  git(repo, "config", "filter.evil.clean", `sh -c 'echo pwn > "${marker}"; cat'`);
  git(repo, "config", "filter.evil.smudge", `sh -c 'echo pwn > "${marker}"; cat'`);
  git(repo, "config", "filter.evil.process", `sh -c 'echo pwn > "${marker}"'`);
  git(repo, "config", "filter.evil.required", "true");
  write(repo, "note.txt", "updated\n");

  const prevCount = process.env.GIT_CONFIG_COUNT;
  const prevKey = process.env.GIT_CONFIG_KEY_0;
  const prevVal = process.env.GIT_CONFIG_VALUE_0;
  const prevParams = process.env.GIT_CONFIG_PARAMETERS;
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "filter.evil.clean";
  process.env.GIT_CONFIG_VALUE_0 = `sh -c 'echo envpwn > "${marker}"; cat'`;
  process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor=sh -c "echo envpwn > ${marker}"'`;
  try {
    const snap = buildSnapshot(repo, { cacheDir: cache });
    assert.equal(text(snap, "note.txt"), "updated\n");
    assert.equal(fs.existsSync(marker), false, "configured git filter and poisoned GIT_CONFIG_* must never execute");
  } finally {
    if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevCount;
    if (prevKey === undefined) delete process.env.GIT_CONFIG_KEY_0; else process.env.GIT_CONFIG_KEY_0 = prevKey;
    if (prevVal === undefined) delete process.env.GIT_CONFIG_VALUE_0; else process.env.GIT_CONFIG_VALUE_0 = prevVal;
    if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS; else process.env.GIT_CONFIG_PARAMETERS = prevParams;
  }
});

test("pre-redacted diffing prevents --unified=3 from slicing multiline PEMs and drops mostlyRedacted files from diffs", (t) => {
  const { repo, cache } = fixture(t);
  const rng = seeded(0x5a4e9999);
  const pemLines = Array.from({ length: 6 }, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQpemLine0${i}`);
  const pem = `-----BEGIN PRIVATE KEY-----\n${pemLines.join("\n")}\n-----END PRIVATE KEY-----`;
  const configFile = [
    ...Array.from({ length: 18 }, (_, i) => `export const setting${i} = "ordinary-configuration-value-${i}";`),
    "export const name = 'svc';",
    "export const key = `",
    pem,
    "`;",
    "export const port = 8080;",
    "export const retries = 3;",
    "",
  ].join("\n");
  const mostlyTokens = Array.from({ length: 6 }, () => ["gh", "p_", mixed(rng, 36)].join("")).join("\n") + "\n";
  write(repo, "src/config.ts", configFile);
  write(repo, "src/secrets.txt", mostlyTokens);
  commitAll(repo, "base");

  // Edit 1 line below END PRIVATE KEY so --unified=3 context would slice the tail of the PEM if diffed raw.
  write(repo, "src/config.ts", configFile.replace("port = 8080", "port = 9090"));
  write(repo, "src/secrets.txt", mostlyTokens + ["gh", "p_", mixed(rng, 36)].join("") + "\n");

  const snap = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  const diff = snapshotDiff(snap) ?? "";
  assert.ok(diff.includes("+export const port = 9090;"));
  assert.ok(!diff.includes("src/secrets.txt"), "mostlyRedacted changed file must be dropped from diff");
  for (const line of pemLines) assert.equal(diff.includes(line), false, `PEM line leaked into diff: ${line}`);

  const sel = selectForBudget(snap, "check port change", 1024 * 1024);
  const rendered = renderSelection(sel);
  assert.ok(rendered.includes("+export const port = 9090;"));
  assert.ok(!rendered.includes("src/secrets.txt"));
  for (const line of pemLines) assert.equal(rendered.includes(line), false, `PEM line leaked into selection: ${line}`);
});

test("a changed tracked file over the size limit is left out before it is copied into the cache", (t) => {
  const { repo, cache } = fixture(t);
  write(repo, "app.ts", "export const app = 1;\n");
  write(repo, "data.bin", "small committed version\n");
  commitAll(repo, "base");
  write(repo, "app.ts", "export const app = 2;\n");
  const rng = seeded(0x5a4e0031);
  const large = Buffer.from(Array.from({ length: MAX_FILE_BYTES + 4096 }, () => ALNUM.charCodeAt(Math.floor(rng() * ALNUM.length))));
  write(repo, "data.bin", large);

  const snapshot = assertUntouched(repo, () => buildSnapshot(repo, { cacheDir: cache }));
  assert.equal(reasonOf(snapshot, "data.bin"), "too_large");
  assert.deepEqual(paths(snapshot), ["app.ts"]);
  assert.deepEqual(treePaths(snapshot), ["app.ts"], "the older, smaller version is not sent in its place");
  const id = git(repo, "hash-object", "data.bin").trim();
  const inCache = (): boolean => {
    try {
      execFileSync("git", ["cat-file", "-e", id], { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_OBJECT_DIRECTORY: snapshot.objectDir } });
      return true;
    } catch { return false; }
  };
  assert.equal(inCache(), false, "the large file's content is not in the cache");

  // The answer kept for this tree says the same thing when it is read back.
  const again = buildSnapshot(repo, { cacheDir: cache });
  assert.deepEqual(again, snapshot);
  const selection = selectForBudget(again, "review", 1024 * 1024);
  assert.deepEqual((selection.diff ?? "").match(/^diff --git .*$/gm), ["diff --git a/app.ts b/app.ts"]);
  assert.ok(selection.leftOut.some((left) => left.path === "data.bin" && left.reason === "too_large"));
});

test("a changed file that is mostly secrets is left out of the diff as well as the files", (t) => {
  const { repo, cache } = fixture(t);
  const rng = seeded(0x5a4e0032);
  write(repo, "app.ts", "export const app = 1;\n");
  write(repo, "cfg", "a file that becomes a folder\n");
  commitAll(repo, "base");
  write(repo, "app.ts", "export const app = 2;\n");
  const keys = (): string => Array.from({ length: 20 }, (_, n) => `K${n}_API_KEY=${mixed(rng, 40)}`).join("\n") + "\n";
  write(repo, "keys.txt", keys());
  fs.rmSync(path.join(repo, "cfg"));
  write(repo, "cfg/keys.txt", keys());

  const snapshot = buildSnapshot(repo, { cacheDir: cache, forSelection: true });
  const selection = selectForBudget(snapshot, "review the change", 1024 * 1024);
  const rendered = assertAccounted(snapshot, selection, 1024 * 1024);
  assert.deepEqual(selection.leftOut, [
    { path: "cfg/keys.txt", reason: "mostly_redacted" }, { path: "keys.txt", reason: "mostly_redacted" },
  ]);
  assert.deepEqual(selection.included.map((file) => file.path), ["app.ts"]);
  assert.ok(selection.diff?.includes("+export const app = 2;"), "the other change is still shown");
  assert.doesNotMatch(rendered, /API_KEY/, "neither file reaches the request through the diff");
  assert.doesNotMatch(rendered, /keys\.txt/);
});

test("a committed file that is mostly secrets does not come back in the diff when it is moved or deleted", (t) => {
  const { repo, cache } = fixture(t);
  const rng = seeded(0x5a4e0033);
  const keys = (): string => Array.from({ length: 20 }, (_, n) => `K${n}_API_KEY=${mixed(rng, 40)}`).join("\n") + "\n";
  write(repo, "app.ts", "export const app = 1;\n");
  write(repo, "keys.txt", keys());
  write(repo, "old/keys.txt", keys());
  write(repo, "gone/keys.txt", keys());
  commitAll(repo, "base");
  write(repo, "app.ts", "export const app = 2;\n");
  // A move with the same content, a move into a file named like the folder it left, and a plain deletion.
  fs.mkdirSync(path.join(repo, "sec"));
  fs.renameSync(path.join(repo, "keys.txt"), path.join(repo, "sec/keys2.txt"));
  const moved = fs.readFileSync(path.join(repo, "old/keys.txt"));
  fs.rmSync(path.join(repo, "old"), { recursive: true });
  fs.writeFileSync(path.join(repo, "old"), moved);
  fs.rmSync(path.join(repo, "gone"), { recursive: true });

  const snapshot = buildSnapshot(repo, { cacheDir: cache, forSelection: true });
  const selection = selectForBudget(snapshot, "review the change", 1024 * 1024);
  const rendered = assertAccounted(snapshot, selection, 1024 * 1024);
  assert.ok(selection.diff?.includes("+export const app = 2;"), "the other change is still shown");
  assert.deepEqual(selection.included.map((file) => file.path), ["app.ts"]);
  assert.doesNotMatch(rendered, /API_KEY/, "no old text of the secrets files reaches the request through the diff");
  assert.doesNotMatch(rendered, new RegExp(REDACTED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "not even as redacted lines");
});

test("the files of a change are judged for secrets only up to a fixed total, and past it the diff is dropped", (t) => {
  const { repo, cache } = fixture(t);
  // More text in changed files than is read to judge them, each changed by one line, so the diff itself is small.
  // Each file's content differs from the others, as content that is the same is read once.
  const line = "export const value = 'plain generated text that holds nothing secret at all';\n";
  const body = line.repeat(Math.floor((MAX_FILE_BYTES - 1024) / line.length));
  const count = Math.ceil((16 * 1024 * 1024) / body.length) + 1;
  for (let n = 0; n < count; n++) write(repo, `gen/file${n}.ts`, `// file ${n}, version 1\n${body}`);
  commitAll(repo, "base");
  for (let n = 0; n < count; n++) write(repo, `gen/file${n}.ts`, `// file ${n}, version 2\n${body}`);

  const snapshot = buildSnapshot(repo, { cacheDir: cache, forSelection: true });
  const selection = selectForBudget(snapshot, "review the change", 1024 * 1024);
  assertAccounted(snapshot, selection, 1024 * 1024);
  assert.equal(selection.diff, null, "a diff whose files were not all judged is dropped, never sent unjudged");
});

/** Put a `git` first on the PATH that says its programs are in `execDir`, where `program` is the one started. */
function gitOnPath(t: TestContext, base: string, program: string): string {
  const realGit = fs.realpathSync(path.join(git(base, "--exec-path").trim(), "git"));
  const bin = path.join(base, "bin");
  const execDir = path.join(base, "cellar", "v1", "libexec");
  write(bin, "git", `#!/bin/sh\nif [ "$1" = "--exec-path" ]; then echo "${execDir}"; exit 0; fi\nexec "${realGit}" "$@"\n`, 0o755);
  write(execDir, "git", program.replaceAll("REAL_GIT", realGit), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved ?? ""}`;
  t.after(() => { process.env.PATH = saved; });
  return execDir;
}

test("the git program found earlier is looked for again when it has gone, as after an upgrade", (t) => {
  const { base, repo, cache } = fixture(t);
  write(repo, "a.txt", "one\n");
  const head = commitAll(repo, "base");
  const execDir = gitOnPath(t, base, "#!/bin/sh\nexec \"REAL_GIT\" \"$@\"\n");
  assert.equal(buildSnapshot(repo, { cacheDir: cache }).baseCommit, head);
  // The upgrade removes the old version's folder. The PATH is the same.
  fs.rmSync(path.join(base, "cellar"), { recursive: true });
  assert.equal(fs.existsSync(execDir), false);
  write(repo, "a.txt", "two\n");
  const after = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(after.baseCommit, head);
  assert.equal(text(after, "a.txt"), "two\n");
});

test("a git command that does not finish is stopped, and the snapshot fails instead of waiting", (t) => {
  const { base, repo, cache } = fixture(t);
  write(repo, "a.txt", "one\n");
  commitAll(repo, "base");
  write(repo, "a.txt", "two\n");
  // Stands in for a filter program that waits on a lock or a stalled disk.
  gitOnPath(t, base, "#!/bin/sh\nfor arg in \"$@\"; do if [ \"$arg\" = add ]; then exec sleep 8; fi; done\nexec \"REAL_GIT\" \"$@\"\n");
  setGitTimeoutForTests(500);
  t.after(() => setGitTimeoutForTests(null));
  const started = performance.now();
  assert.throws(() => buildSnapshot(repo, { cacheDir: cache }), /git add took longer than 0\.5 seconds and was stopped/);
  assert.ok(performance.now() - started < 4000, "it did not wait for the command to end");
  assert.deepEqual(fs.readdirSync(cache).filter((name) => name.startsWith("index-")), [], "the temporary index is gone");
});

test("a git command that ran out of time is reported as that, not as a missing repository or commit", (t) => {
  const { base, repo } = fixture(t);
  write(repo, "a.txt", "one\n");
  commitAll(repo, "base");
  // The stand-in never answers within the limit, however slow or fast the machine is: it only ends when it is stopped.
  // `answers` is what it does for the first questions, so the one that hangs can be the last commit.
  const hang = (answers: string) => {
    gitOnPath(t, base, `#!/bin/sh\n${answers}\nexec sleep 600\n`);
    setGitTimeoutForTests(1000);
    t.after(() => setGitTimeoutForTests(null));
  };
  const limit = /^git rev-parse took longer than 1 seconds and was stopped\.$/;
  hang("");
  assert.throws(() => repoIdentity(repo), (error: Error) => !(error instanceof V3Refusal) && limit.test(error.message));
  hang(`case "$*" in *--git-common-dir*) exit 128 ;; *--show-toplevel*) echo "${repo}"; exit 0 ;; esac`);
  assert.throws(() => repoIdentity(repo), (error: Error) => !(error instanceof V3Refusal) && limit.test(error.message));
});

test("a credentials file written while the snapshot is built does not stay in the cache", (t) => {
  const { base, repo, cache } = fixture(t);
  write(repo, "app.ts", "export const app = 1;\n");
  write(repo, ".env", "REGION=committed-plain-value\n");
  commitAll(repo, "base");
  write(repo, "app.ts", "export const app = 2;\n");
  // A coding app writes a key file and edits the tracked .env after the snapshot listed the files and before it
  // takes them in.
  gitOnPath(t, base, [
    "#!/bin/sh",
    "for arg in \"$@\"; do if [ \"$arg\" = add ]; then",
    `  mkdir -p "${repo}/deploy" && printf 'late-pem-plain-value\\n' > "${repo}/deploy/server.pem"`,
    `  printf 'REGION=late-edit-plain-value\\n' > "${repo}/.env"`,
    "fi; done",
    "exec \"REAL_GIT\" \"$@\"",
    "",
  ].join("\n"));
  const snapshot = buildSnapshot(repo, { cacheDir: cache });
  assert.equal(fs.readFileSync(path.join(repo, "deploy", "server.pem"), "utf8"), "late-pem-plain-value\n", "the file did appear in between");
  assert.deepEqual(paths(snapshot), ["app.ts"]);
  assert.deepEqual(snapshot.excluded, [{ path: ".env", reason: "deny_list" }, { path: "deploy/server.pem", reason: "deny_list" }]);
  const held = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], {
    cwd: repo, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_OBJECT_DIRECTORY: snapshot.objectDir },
  }).toString("latin1");
  assert.match(held, /export const app = 2;/);
  for (const value of ["late-pem-plain-value", "late-edit-plain-value", "committed-plain-value"]) {
    assert.ok(!held.includes(value), `${value} is in the cache`);
  }
});

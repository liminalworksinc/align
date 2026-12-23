// Loaded before every test file (the test scripts in package.json pass it with --import). It does two things:
//
//   1. The home directory of the test process, and of every program a test starts, is a new temporary directory. So
//      `~/.align`, `~/.codex`, `~/.claude` and the like resolve to empty folders that belong to this one test file.
//   2. Touching the real ones fails the test file: the file system call throws, and the process exits with a failure
//      that names each path, so product code that swallows the error cannot hide it.
//
// A developer who opts in to a live test names the real files it may read in ALIGN_TEST_ALLOW_REAL (a list separated
// like PATH) or, for the provider key of the live model test, ALIGN_V3_TEST_KEY_FILE.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The account's home as the operating system records it. Unlike os.homedir() it does not follow $HOME.
const realHome = fs.realpathSync(os.userInfo().homedir);

/** Folders under the real home that hold Align's own state or a coding app's data. */
const GUARDED = [".claude", ".claude.json", ".codex", ".gemini", ".cursor", ".antigravity", ".config/openai", ".config/opencode",
  ".config/align", ".local/share/opencode", ".local/state/opencode"];
const guardedRoots = GUARDED.map(rel => path.join(realHome, rel));

const allowed = [process.env.ALIGN_V3_TEST_KEY_FILE, ...(process.env.ALIGN_TEST_ALLOW_REAL ?? "").split(path.delimiter)]
  .filter((entry): entry is string => !!entry).map(entry => path.resolve(entry));

const within = (dir: string, file: string): boolean => file === dir || file.startsWith(dir + path.sep);

function guarded(target: unknown): string | null {
  let file: string;
  if (typeof target === "string") file = target;
  else if (target instanceof URL) { try { file = fileURLToPath(target); } catch { return null; } }
  else if (Buffer.isBuffer(target)) file = target.toString();
  else return null;
  file = path.resolve(file);
  // macOS reports the same folder under /private as well.
  if (file.startsWith("/private" + realHome)) file = file.slice("/private".length);
  if (!within(realHome, file)) return null;
  if (allowed.some(ok => within(ok, file))) return null;
  const first = path.relative(realHome, file).split(path.sep)[0];
  return first.startsWith(".align") || guardedRoots.some(root => within(root, file)) ? file : null;
}

const violations = new Set<string>();
function check(name: string, args: readonly unknown[], paths: number): void {
  for (let i = 0; i < paths; i++) {
    const hit = guarded(args[i]);
    if (!hit) continue;
    violations.add(`${name} ${hit}`);
    const err = new Error(`A test touched the real home directory: ${name} ${hit}. Point it at a temporary directory.`) as NodeJS.ErrnoException;
    err.code = "EACCES";
    throw err;
  }
}

/** Every file system entry point that takes a path first. The ones in TWO take a second path as well. */
const ONE = ["access", "appendFile", "chmod", "chown", "exists", "lstat", "mkdir", "mkdtemp", "open", "opendir", "readFile", "readdir",
  "readlink", "realpath", "rm", "rmdir", "stat", "statfs", "truncate", "unlink", "utimes", "watch", "writeFile", "createReadStream",
  "createWriteStream"];
const TWO = ["copyFile", "cp", "link", "rename", "symlink"];

type Fn = (...args: unknown[]) => unknown;
function wrap(holder: Record<string, unknown>, name: string, paths: number, rejects: boolean): void {
  const original = holder[name];
  if (typeof original !== "function") return;
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    if (rejects) {
      try { check(name, args, paths); } catch (err) { return Promise.reject(err); }
    } else check(name, args, paths);
    return (original as Fn).apply(this, args);
  };
  // Keep what callers read off the function itself, such as fs.realpathSync.native.
  holder[name] = Object.assign(wrapped, original);
}

const sync = fs as unknown as Record<string, unknown>;
const promised = fs.promises as unknown as Record<string, unknown>;
for (const [names, paths] of [[ONE, 1], [TWO, 2]] as const) {
  for (const name of names) {
    wrap(sync, name, paths, false);
    wrap(sync, `${name}Sync`, paths, false);
    wrap(promised, name, paths, true);
  }
}
syncBuiltinESMExports();

// A home of this test file's own. Programs a test starts inherit it.
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "align-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
// A developer's shell may point these at real data. A test that needs one sets its own.
for (const name of ["ALIGN_HOME", "ALIGN_SUPERVISION_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CONFIG_DIR", "XDG_CONFIG_HOME",
  "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
  const value = process.env[name];
  if (value && guarded(value.startsWith("~") ? path.join(realHome, value.slice(1)) : value) !== null) delete process.env[name];
  else if (value && name.startsWith("XDG_") && within(realHome, path.resolve(value))) delete process.env[name];
}
if (process.env.PATH) {
  process.env.PATH = process.env.PATH.split(path.delimiter).filter(dir => !dir || guarded(dir) === null).join(path.delimiter);
}
// The tests may run in a session that a program started or that works in the background, which hooks treat differently.
for (const name of ["CLAUDE_CODE_ENTRYPOINT", "CLAUDE_JOB_DIR"]) delete process.env[name];
// A daemon a test starts must not run the developer's real `claude agents`. A test of the probe passes its own.
process.env.ALIGN_BLOCKED_PROBE ??= "0";

process.on("exit", () => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* a leftover temporary folder is harmless */ }
  if (violations.size === 0) return;
  process.stderr.write(`\nThis test file touched the real home directory, which tests must never do:\n${[...violations].map(v => `  ${v}`).join("\n")}\n`);
  if (!process.exitCode) process.exitCode = 1;
});

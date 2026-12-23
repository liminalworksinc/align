// What a shell command does beyond its own words, for the two strict modes: the pushes, sends and file changes in the
// scripts, package scripts, make targets, aliases and hooks it runs, and code it hands an interpreter. The first reader
// (mode-rules.ts capabilitiesOf) sees the command line; shell-actions.ts follows it into files. Nothing is run.
import fs from "node:fs";
import path from "node:path";
import { scrubPrefix } from "../scrub.ts";
import { untrusted } from "../untrusted.ts";
import { plainlyReads } from "./code-reads.ts";
import { capabilitiesOf, writtenPaths, type Capability, type CapabilityContext } from "./mode-rules.ts";
import type { ToolItem } from "./normalize.ts";
import type { OutboundCall } from "./outbound.ts";
import { fileUses, isPush, shellCommands, UNKNOWN, type ShellCommand } from "./shell-actions.ts";
import { shellJoin } from "./shell-unwrap.ts";

/** At most this many commands of followed scripts are read for one call, each once. */
const COMMANDS_MAX = 400;

/** Folders and files a build or a test run makes: a script may write them under design only. */
const OUTPUT_DIR = /(?:^|\/)(?:node_modules|dist|build|out|target|coverage|htmlcov|tmp|temp|logs?|reports?|test-results|playwright-report|__pycache__|\.[\w-]*cache|\.next|\.nuxt|\.turbo|\.nyc_output|\.svelte-kit|\.output|\.parcel-cache|\.venv|\.tox)(?:\/|$)/;
const OUTPUT_FILE = /\.(?:log|tmp|pid|tsbuildinfo|lcov|tap)$|(?:^|\/)\.(?:coverage|eslintcache)$|(?:^|\/)junit[^/]*\.xml$/;
/** A test in a language other than the shell: what it does is taken to happen in its own temporary folders. */
const TEST_FILE = /(?:^|\/)(?:tests?|specs?|__tests__|e2e)\/.*\.(?:[cm]?[jt]sx?|py|rb|pl|php)(?:,|$)|(?:\.|_|-)(?:test|spec)\.(?:[cm]?[jt]sx?|py|rb)(?:,|$)|(?:^|[/ ])test_[^/]*\.py(?:,|$)/;

/** Programs that take a name away: on a link they act on the link, not on what it leads to. */
const REMOVES = /^(?:rm|unlink|rmdir|trash|trash-put)$/;

const isShell = (it: ToolItem): it is ToolItem & { target: string } => (it.kind === "shell" || it.kind === "git") && typeof it.target === "string" && it.target !== "";

/** What one followed command needs that the call's own reading may have missed. */
export interface StrictFinding {
  readonly caps: ReadonlySet<Capability>;
  /** Where the command is written (`./deploy.sh`), or null for the command line itself. */
  readonly via: string | null;
  readonly calls: readonly OutboundCall[];
  readonly writes: readonly { folder: string; cap: Capability; tree?: boolean; carry?: boolean }[];
}

/** The command as text again, with the git options its reader took off. */
function textOf(c: ShellCommand): string {
  const words = c.args.map((w) => w.text);
  const line = c.git ? ["git", ...(c.git.gitDir ? [`--git-dir=${c.git.gitDir}`] : []), ...c.git.config.flatMap(([k, v]) => ["-c", `${k}=${v}`]), c.git.sub, ...words] : [c.name, ...words];
  return c.name || c.git ? shellJoin(line) : "";
}

/**
 * A path in a program file's text that names nothing here: a bare name with no such file (`join(out, "index.html")`), or
 * a path in a folder that is not there. The program most likely makes it below a folder it is given.
 */
function isLoose(p: string, cwd: string | null): boolean {
  if (p.includes(UNKNOWN) || !path.isAbsolute(p)) return false;
  try {
    return !fs.existsSync(p) && (path.dirname(p) === cwd || !fs.existsSync(path.dirname(p)));
  } catch {
    return false;
  }
}

function isOutput(p: string, root: string | null): boolean {
  if (p.includes(UNKNOWN)) return true; // a name the script makes up while it runs
  const rel = root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p;
  return OUTPUT_DIR.test(rel) || OUTPUT_FILE.test(rel);
}

/**
 * What the shell and git items of a call do that needs more than reading: for a command in a followed script, every
 * capability it needs; for the line itself, the pushes and file changes only the second reader sees. `classify` is
 * classifyOutbound for a shell command in a folder.
 */
export function strictFindings(items: readonly ToolItem[], ctx: CapabilityContext, classify: (command: string, cwd: string | null) => OutboundCall[]): StrictFinding[] {
  const out: StrictFinding[] = [];
  const seen = new Set<string>();
  const cwd = ctx.cwd ?? null;
  const root = ctx.repo_root ?? null;
  for (const it of items) {
    if (!isShell(it)) continue;
    for (const c of shellCommands(it.target, cwd).commands) {
      const via = c.via ?? null;
      if (via !== null && TEST_FILE.test(via)) continue;
      const push = isPush(c);
      const edits = fileUses(c).filter((u) => u.op === "edit" && !(via !== null && c.uses && isLoose(u.path, cwd)));
      if (via === null && !push && !edits.length) continue;
      const text = via === null && !push ? "" : textOf(c);
      const key = `${via ?? ""}\0${c.dir ?? ""}\0${text}\0${edits.map((e) => e.path).join("\0")}`;
      if (seen.has(key)) continue;
      if (seen.size >= COMMANDS_MAX) return out;
      seen.add(key);

      const at = c.dir === null || c.dir === cwd ? "" : `cd ${shellJoin([c.dir])} && `;
      const parts: ToolItem[] = text ? [{ kind: "shell", target: at + text } as ToolItem] : [];
      if (via !== null) {
        const paths = [...edits.map((e) => e.path), ...writtenPaths(parts, ctx).map((w) => w.path)];
        // A followed script may write what builds and test runs make; its other effects are still read.
        if (paths.length && !push && paths.every((p) => isOutput(p, root))) continue;
      }
      const files = edits.filter((e) => via === null || !isOutput(e.path, root));
      if (files.length) parts.push({ kind: "shell", target: `${REMOVES.test(c.name) ? "rm" : "touch"} -- ${shellJoin(files.slice(0, 200).map((e) => e.path))}` } as ToolItem);
      const writes: { folder: string; cap: Capability; tree?: boolean; carry?: boolean }[] = [];
      for (const e of files) if (e.tree && path.isAbsolute(e.path) && !e.path.includes(UNKNOWN)) writes.push({ folder: e.path, cap: "edit_code", tree: true });
      const calls = text ? classify(text, c.dir) : [];
      const caps = new Set(capabilitiesOf(parts, calls, { ...ctx, onWrite: (folder, cap, tree, carry) => writes.push({ folder, cap, tree: tree === true, carry: carry === true }), onUnplaced: null, onUnread: undefined, onPath: null }));
      if (push) caps.add("push");
      caps.delete("read");
      caps.delete("run_local");
      if (caps.size) out.push({ caps, via, calls, writes });
    }
  }
  return out;
}

/**
 * The first push, send or draft among the findings that `held` says needs the person's approval and that nothing holds:
 * one in a followed script, or one on the line itself in a form the outbound reader has no call for.
 */
export function unheldSend(findings: readonly StrictFinding[], outbound: readonly OutboundCall[], held: (caps: ReadonlySet<Capability>) => boolean): StrictFinding | null {
  return findings.find((f) => {
    const caps = new Set([...f.caps].filter((c) => c === "send" || c === "push" || c === "draft"));
    return caps.size > 0 && (f.via !== null || !outbound.some((c) => c.class === "public_push")) && held(caps);
  }) ?? null;
}

/** Added to a refusal for something a script does: where Align read it. */
export function foundInText(via: string | null): string {
  return via === null ? "" : ` Align read this in what the command runs: ${untrusted("command", scrubPrefix(via, 120).replace(/[\x00-\x1f\x7f]/g, " "))}`;
}

/** The first code the line hands an interpreter that does not plainly only read, or null. */
export function inlineCodeUnread(command: string, cwd: string | null): string | null {
  if (!/python|pypy|node|bun|deno|tsx|perl|ruby|php|lua|Rscript|julia|elixir|sh\b/.test(command)) return null;
  // The folder is known only while no command of the line changes it.
  const at = /\b(?:cd|pushd|popd|chdir|env|sudo)\b/.test(command) ? null : cwd;
  for (const c of shellCommands(command, cwd).inline) if (!plainlyReads(c, at)) return c.name;
  return null;
}

export function inlineCodeText(mode: string, name: string): string {
  return `Align: this work is locked to ${mode}, and Align cannot tell that the code given to ${untrusted("command", name.slice(0, 40))} only reads. Read files with ordinary commands (cat, grep, jq, git show), or use only plain reading and printing calls in the code. A change to files goes through the edit tools where the lock allows it.`;
}

// Network-heavy work (spec 5.4, On a Call): which shell commands and tool calls move a lot over the network. Pure, and
// free of the ledger: engine/fleet.ts uses it to pick the sessions a call pauses, the mission guard to pause a session
// that joins a call, and the hook clients' offline lock check (S/mission-lock.ts) to stop such a call while align-d
// cannot be reached. It imports nothing that opens a database, so the offline check stays light (and loads where
// node:sqlite is missing).
import { commandWords, gateReadings, programWords } from "./commands.ts";
import type { ToolItem } from "./normalize.ts";
import type { OutboundCall } from "./outbound.ts";
import { nestedCommands } from "./shell-unwrap.ts";

/** Commands longer than this are read only up to it. */
const COMMAND_MAX_CHARS = 8 * 1024;

/** git options that take the next word as their value. */
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
/** Package manager options that take the next word as their value (`npm --prefix app install`). */
const PM_VALUE_OPTS = new Set(["--prefix", "-C", "--dir", "--cwd", "-w", "--workspace", "--filter", "-F", "--registry"]);
const PM_HEAVY = new Set(["install", "i", "ci", "add", "publish"]);
const PIP_HEAVY = new Set(["install", "add", "sync"]);
const DOCKER_HEAVY = new Set(["pull", "push", "build"]);
const ALWAYS_HEAVY = new Set(["curl", "wget", "gcloud", "gsutil", "ssh", "scp", "rsync", "sftp"]);
/** MCP servers that drive a browser (browser automation pulls whole pages). */
const BROWSER_SERVER = /chrome|browser|playwright|puppeteer|devtools/i;
/** Outbound channels whose calls move data over the network from this machine (pushes, publishes, deploys, VMs). */
const HEAVY_CHANNELS: ReadonlySet<string> = new Set(["github_push", "package_registry", "deploy", "cloud_vm"]);

/**
 * A program word as the table names it: without its folder (cut at the last `/` or `\`, so `C:\Python312\Scripts\pip.exe`
 * is pip), lower case (Windows and macOS find programs without regard to case), and without a Windows program
 * extension (`npm.cmd`, `yarn.bat`, `pip.ps1`, `curl.exe`).
 */
const base = (w: string): string => w.slice(Math.max(w.lastIndexOf("/"), w.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");

/** The non-option words after the program, skipping the values of options in `valueOpts`. */
function operands(words: readonly string[], valueOpts: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("-")) {
      if (valueOpts.has(w)) i++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/** One simple command's words (program first, wrappers already removed). */
function heavyWords(words: readonly string[]): boolean {
  if (!words.length) return false;
  const prog = base(words[0]);
  if (ALWAYS_HEAVY.has(prog)) return true;
  switch (prog) {
    case "git":
    case "hub": {
      const ops = operands(words, GIT_VALUE_OPTS);
      if (["push", "fetch", "pull", "clone"].includes(ops[0])) return true;
      return ops[0] === "lfs" && ["push", "fetch", "pull"].includes(ops[1]);
    }
    case "npm":
    case "pnpm":
    case "bun":
      return PM_HEAVY.has(operands(words, PM_VALUE_OPTS)[0]);
    case "yarn": {
      const ops = operands(words, PM_VALUE_OPTS);
      return ops.length === 0 || PM_HEAVY.has(ops[0]); // a bare `yarn` installs
    }
    case "pip":
    case "pip3":
    case "poetry":
      return PIP_HEAVY.has(operands(words, PM_VALUE_OPTS)[0]);
    case "uv": {
      const ops = operands(words, PM_VALUE_OPTS);
      return ops[0] === "add" || ops[0] === "sync" || ((ops[0] === "pip" || ops[0] === "tool") && ops[1] === "install");
    }
    case "docker":
    case "podman": {
      const ops = operands(words, new Set(["-H", "--host", "--context", "-c", "--config"]));
      if (DOCKER_HEAVY.has(ops[0])) return true;
      return (ops[0] === "buildx" && ops[1] === "build") || (ops[0] === "image" && (ops[1] === "pull" || ops[1] === "push"));
    }
    case "aws":
      return operands(words, new Set(["--profile", "--region", "--output", "--endpoint-url"]))[0] === "s3";
    case "huggingface-cli":
    case "hf":
      return operands(words, new Set())[0] === "download";
    default:
      return false;
  }
}

/** One word for commandWords to read back as it is: single-quoted, a single quote inside written as '\''. */
const quoteWord = (w: string): string => `'${w.replace(/'/g, "'\\''")}'`;

/**
 * True when some simple command of one command line (no look-through) is network-heavy. Read as the mode readers read
 * it (gateReadings): a `#` comment (whose quote would otherwise swallow the next lines), a line continuation and a
 * background `&` as the shell reads them, quotes inside a word removed (`n''pm install`), and a line that looks like
 * Windows with its backslashes kept. programWords drops assignments, wrappers and shell syntax in front of the program
 * (`if`, `{`, `function f {`, `coproc`); commandWords then drops runners (`npx`, `uv run`, `python -m`).
 */
function heavyLine(text: string): boolean {
  for (const reading of gateReadings(text, false)) {
    for (const seg of reading.segs) {
      const lead = programWords(reading.words(seg));
      if (!lead.length) continue;
      // Each word is quoted again, so a word with a space in it (`"C:\Program Files\Docker\docker.exe"`) stays one word.
      if (heavyWords(commandWords(lead.map(quoteWord).join(" ")))) return true;
    }
  }
  return false;
}

/**
 * True when a shell command moves a lot over the network: git push, fetch, pull or clone; npm, pnpm, yarn or bun
 * install, ci, add or publish; pip, pip3, uv or poetry install, add or sync; docker pull, push or build; curl, wget,
 * gcloud, gsutil, aws s3, ssh, scp, sftp, rsync; huggingface-cli download. Wrappers that run another command
 * (`bash -c "..."`, `script -q /dev/null ...`, `timeout 60 ...`) are looked through (nestedCommands). Pure.
 */
export function isNetworkHeavyCommand(cmd: string | null | undefined): boolean {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  const text = cmd.length > COMMAND_MAX_CHARS ? cmd.slice(0, COMMAND_MAX_CHARS) : cmd;
  try {
    if (heavyLine(text)) return true;
    for (const inner of nestedCommands(text)) if (heavyLine(inner)) return true;
  } catch {
    // A command Align cannot read is not judged heavy: a call pause is a courtesy, not a lock.
  }
  return false;
}

/** True for an MCP call to a browser-driving server, given the event target "server/tool" or the server name. */
export function isBrowserMcp(target: string | null | undefined): boolean {
  if (typeof target !== "string" || !target) return false;
  const server = target.includes("/") ? target.slice(0, target.indexOf("/")) : target;
  return BROWSER_SERVER.test(server);
}

/**
 * True when one tool call is network-heavy: a shell or git item whose command isNetworkHeavyCommand, an MCP call to a
 * browser server, or an outbound call (classifyOutbound) that pushes, publishes, deploys, creates a cloud VM or
 * submits through a browser. Pure.
 */
export function isNetworkHeavyCall(items: readonly Pick<ToolItem, "kind" | "target">[], outbound: readonly OutboundCall[] = []): boolean {
  for (const it of items ?? []) {
    if (!it) continue;
    if ((it.kind === "shell" || it.kind === "git") && isNetworkHeavyCommand(it.target)) return true;
    if (it.kind === "mcp" && isBrowserMcp(it.target)) return true;
  }
  for (const c of outbound ?? []) {
    if (!c) continue;
    if (c.operation === "wrapped_command" || c.operation === "unread_command") continue;
    if (HEAVY_CHANNELS.has(c.channel) || c.source === "web") return true;
  }
  return false;
}

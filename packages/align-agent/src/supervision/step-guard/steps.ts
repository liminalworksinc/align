// A tool call of any coding app as the steps the guard judges. A shell call is its command; a Codex code-mode script is
// each command it names; any other call is the tool's name and its input. Used by the hooks and by `align guard replay`.
import fs from "node:fs";
import path from "node:path";
import { normalizeTool, isCodeModeScript } from "../engine/normalize.ts";
import type { Step } from "./facts.ts";

export type Part = Pick<Step, "tool" | "command" | "shell" | "cwd">;

const PARTS_MAX = 20;
export const READ_MAX_BYTES = 64 * 1024;
const READS_PER_STEP = 10;
const OUTPUT_MAX = 100_000;

export function partsOf(tool: string, input: unknown, cwd: string | null): Part[] {
  const items = normalizeTool(tool, input, cwd, { expandCodeMode: isCodeModeScript(tool, input) }).items;
  const shell = items.filter((it) => (it.kind === "shell" || it.kind === "git") && it.target).slice(0, PARTS_MAX);
  if (shell.length) return shell.map((it) => ({ tool, command: it.target!, shell: true, cwd: it.folder ?? cwd }));
  return [{ tool, command: `${tool} ${typeof input === "string" ? input : JSON.stringify(input ?? {})}`, shell: false, cwd }];
}

/** Places whose files are not files on this computer's disk. */
const NOT_DISK = process.platform === "win32" ? /^[\\/]{2}/ : /^\/(?:dev|proc|sys|net|Network)(?:\/|$)|^\/\//;

/** The start of a regular file, for at most READS_PER_STEP different files. A pipe, a device or a folder gives null. */
export function fileReader(): (file: string) => string | null {
  const seen = new Map<string, string | null>();
  return (file) => {
    const known = seen.get(file);
    if (known !== undefined) return known;
    if (seen.size >= READS_PER_STEP) return null;
    const text = readStart(file);
    seen.set(file, text);
    return text;
  };
}

function readStart(file: string): string | null {
  if (!path.isAbsolute(file) || file.includes("\0") || NOT_DISK.test(file)) return null;
  let fd: number | null = null;
  try {
    const real = fs.realpathSync(file);
    if (NOT_DISK.test(real) || !fs.statSync(real).isFile()) return null;
    // Without O_NONBLOCK, a pipe put there after the check would keep the hook waiting.
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(READ_MAX_BYTES);
    return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The text in what a tool gave back, whatever its shape in this app. */
export function outputText(...values: unknown[]): string {
  const out: string[] = [];
  let left = OUTPUT_MAX;
  const take = (v: unknown, depth: number): void => {
    if (left <= 0 || depth > 6 || v === null || v === undefined) return;
    if (typeof v === "string") {
      // Cursor and some MCP servers put the result as JSON inside a string.
      if (depth < 4 && /^\s*[[{]/.test(v) && v.length < OUTPUT_MAX) {
        try {
          return take(JSON.parse(v), depth + 1);
        } catch {
          /* text that only starts like JSON */
        }
      }
      out.push(v.slice(0, left));
      left -= v.length;
    } else if (typeof v === "object") for (const x of Object.values(v)) take(x, depth + 1);
  };
  for (const v of values) take(v, 0);
  return out.join("\n");
}

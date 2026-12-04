// Read-only doctor checks for the staged preview. The standard doctor does not
// discover this bundle or inspect live harness settings for it.
import fs from "node:fs";
import path from "node:path";
import type { Check } from "./doctor.ts";

export const GATE_PREVIEW_NAME = "align-gate-preview";
export const GATE_PREVIEW_RUNTIME = "runtime/supervision/hooks/gate-preview.js";
export const GATE_PREVIEW_COMMAND = `node ./${GATE_PREVIEW_RUNTIME}`;
export const GATE_PREVIEW_FILES = Object.freeze([
  GATE_PREVIEW_RUNTIME,
  "runtime/supervision/hooks/align-hook.js",
  "runtime/supervision/hooks/gate-shell.js",
  "runtime/supervision/coordination/local-v3.js",
]);

function regularFile(root: string, relative: string, maxBytes: number): Buffer | undefined {
  try {
    let file = root;
    if (!fs.lstatSync(root).isDirectory()) return undefined;
    const parts = relative.split("/");
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part);
      const stat = fs.lstatSync(file);
      if (i < parts.length - 1 ? !stat.isDirectory() : (!stat.isFile() || !stat.size || stat.size > maxBytes)) return undefined;
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || !stat.size || stat.size > maxBytes) return undefined;
      const buf = Buffer.alloc(stat.size + 1);
      const n = fs.readSync(fd, buf);
      return n === stat.size ? buf.subarray(0, n) : undefined;
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}
function readJson(root: string, file: string): unknown {
  try { return JSON.parse(regularFile(root, file, 8192)?.toString("utf8") ?? ""); }
  catch { return undefined; }
}

function hasOnlyExpectedEntries(dir: string, permitted: readonly string[]): boolean {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    const contents = fs.opendirSync(dir);
    try {
      for (let i = 0; i <= permitted.length; i++) {
        const entry = contents.readSync();
        if (!entry) return true;
        if (!permitted.includes(entry.name) || (!entry.isDirectory() && !entry.isFile())) return false;
      }
      return false;
    } finally { contents.closeSync(); }
  } catch { return false; }
}

/** Inspects the separately built native preview; it is not part of the default staged plugin. */
export function inspectCompiledGateShim(packageRoot: string): Check {
  const name = "compiled gate preview";
  const relative = "dist/bin/align-gate-shim";
  try {
    const bytes = regularFile(packageRoot, relative, 8 * 1024 * 1024);
    const magic = bytes?.subarray(0, 4).toString("hex");
    const executable = !!bytes && (fs.lstatSync(path.join(packageRoot, relative)).mode & 0o100) !== 0;
    if (executable && (magic === "cffaedfe" || magic === "7f454c46")) {
      return { name, level: "ok", detail: "native preview present; no activation or authority inferred" };
    }
  } catch { /* Optional artifact; leave the existing preview untouched. */ }
  return { name, level: "action", detail: "native preview missing or invalid; run the separate build on a supported host" };
}

export function inspectStagedGatePlugin(root: string): Check[] {
  const m = readJson(root, "plugin.json") as { name?: unknown; disabled?: unknown } | undefined;
  const manifest = m?.name === GATE_PREVIEW_NAME && m.disabled === true;
  const hooks = readJson(root, "hooks.json");
  const expected = { [GATE_PREVIEW_NAME]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: GATE_PREVIEW_COMMAND, timeout: 1 }] }] } };
  const registration = JSON.stringify(hooks) === JSON.stringify(expected)
    && hasOnlyExpectedEntries(root, ["plugin.json", "hooks.json", "README.md", "runtime"]);
  const runtime = GATE_PREVIEW_FILES.every(file => regularFile(root, file, 128 * 1024) !== undefined)
    && JSON.stringify(readJson(root, "runtime/package.json")) === '{"type":"module"}';
  return [
    { name: "gate manifest", level: manifest ? "ok" : "fail", detail: manifest ? "preview declares itself disabled" : "missing or invalid disabled preview manifest" },
    { name: "gate registration", level: registration ? "ok" : "fail", detail: registration ? "staged PreToolUse wiring only" : "missing or changed preview registration" },
    { name: "gate runtime", level: runtime ? "ok" : "fail", detail: runtime ? "expected staged runtime files present" : "missing or invalid preview runtime files" },
    { name: "gate authority", level: "action", detail: "staging does not prove harness activation, permission enforcement, or current fixture policy" },
  ];
}

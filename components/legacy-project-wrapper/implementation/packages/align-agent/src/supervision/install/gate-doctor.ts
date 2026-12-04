// Read-only doctor checks for the staged preview. The standard doctor does not
// discover this bundle or inspect live harness settings for it.
import fs from "node:fs";
import path from "node:path";
import type { Check } from "./doctor.ts";

export const GATE_SHIM_PATH = "native/align-gate-shim/bin/align-gate-shim";
export const GATE_PREVIEW_NAME = "align-gate-preview";
export const GATE_PREVIEW_RUNTIME = "runtime/supervision/hooks/gate-preview.js";
export const GATE_PREVIEW_COMMAND = `node ./${GATE_PREVIEW_RUNTIME}`;
export const GATE_PREVIEW_FILES = Object.freeze([
  GATE_PREVIEW_RUNTIME,
  "runtime/supervision/hooks/align-hook.js",
  "runtime/supervision/hooks/gate-shell.js",
  "runtime/supervision/coordination/local-v3.js",
]);

function readRegularFile(root: string, relative: string, maxBytes: number, executable = false): Buffer | undefined {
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
      if (!stat.isFile() || !stat.size || stat.size > maxBytes || (executable && !(stat.mode & 0o100))) return undefined;
      const buf = Buffer.alloc(stat.size + 1);
      let n = 0;
      while (n < buf.length) {
        const read = fs.readSync(fd, buf, n, buf.length - n, null);
        if (!read) break;
        n += read;
      }
      return n === stat.size ? buf.subarray(0, n) : undefined;
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}
function readJson(root: string, file: string): unknown {
  try { return JSON.parse(readRegularFile(root, file, 8192)?.toString("utf8") ?? ""); }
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

function matchingMachO(bytes: Buffer, cpu: number): boolean {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== cpu
      || bytes.readUInt32LE(8) !== (cpu === 0x0100000c ? 0 : 3) || bytes.readUInt32LE(12) !== 2) return false;
  const count = bytes.readUInt32LE(16);
  const end = 32 + bytes.readUInt32LE(20);
  if (!count || count > 1024 || end > bytes.length) return false;
  let at = 32;
  let macOS = false;
  let entry = -1n;
  const executableSegments: Array<{ start: bigint; end: bigint }> = [];
  for (let i = 0; i < count; i++) {
    if (at + 8 > end) return false;
    const command = bytes.readUInt32LE(at);
    const size = bytes.readUInt32LE(at + 4);
    if (size < 8 || size % 8 !== 0 || at + size > end) return false;
    if (command === 0x32) { // LC_BUILD_VERSION, platform macOS
      if (size < 24 || size !== 24 + 8 * bytes.readUInt32LE(at + 20)) return false;
      macOS = bytes.readUInt32LE(at + 8) === 1;
    } else if (command === 0x24) { // LC_VERSION_MIN_MACOSX (older toolchain)
      if (size !== 16) return false;
      macOS = true;
    } else if (command === 0x80000028) { // LC_MAIN
      if (size !== 24 || entry !== -1n) return false;
      entry = bytes.readBigUInt64LE(at + 8);
    } else if (command === 0x19) { // LC_SEGMENT_64
      if (size < 72 || size !== 72 + 80 * bytes.readUInt32LE(at + 64)) return false;
      const start = bytes.readBigUInt64LE(at + 40);
      const stop = start + bytes.readBigUInt64LE(at + 48);
      if (stop > BigInt(bytes.length)) return false;
      if (bytes.readUInt32LE(at + 60) & 4) executableSegments.push({ start, end: stop });
    }
    at += size;
  }
  return at === end && macOS && entry >= BigInt(end) && executableSegments.some(p => entry >= p.start && entry < p.end);
}

function matchingElf(bytes: Buffer, machine: number): boolean {
  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1 || bytes[6] !== 1
      || (bytes[7] !== 0 && bytes[7] !== 3) || ![2, 3].includes(bytes.readUInt16LE(16))
      || bytes.readUInt16LE(18) !== machine || bytes.readUInt32LE(20) !== 1
      || bytes.readUInt16LE(52) !== 64 || bytes.readUInt16LE(54) !== 56) return false;
  const entry = bytes.readBigUInt64LE(24);
  const offset = bytes.readBigUInt64LE(32);
  const count = bytes.readUInt16LE(56);
  if (offset < 64n || !count || count > 1024 || offset + BigInt(count * 56) > BigInt(bytes.length) || entry === 0n) return false;
  let executableEntry = false;
  for (let i = 0; i < count; i++) {
    const at = Number(offset) + i * 56;
    if (bytes.readUInt32LE(at) !== 1) continue; // PT_LOAD
    const start = bytes.readBigUInt64LE(at + 8);
    const addr = bytes.readBigUInt64LE(at + 16);
    const size = bytes.readBigUInt64LE(at + 32);
    if (start + size > BigInt(bytes.length) || size > bytes.readBigUInt64LE(at + 40)) return false;
    if ((bytes.readUInt32LE(at + 4) & 1) && entry >= addr && entry < addr + size) executableEntry = true;
  }
  return executableEntry;
}

/** Bounded, descriptor-consistent format/architecture sanity check, not execution or attestation. */
export function inspectCompiledGateShim(packageRoot: string): Check {
  const name = "compiled gate preview";
  const bytes = readRegularFile(packageRoot, GATE_SHIM_PATH, 8 * 1024 * 1024, true);
  const arch = process.arch;
  if (bytes && (arch === "arm64" || arch === "x64") && (
    process.platform === "darwin" ? matchingMachO(bytes, arch === "arm64" ? 0x0100000c : 0x01000007)
      : process.platform === "linux" && matchingElf(bytes, arch === "arm64" ? 183 : 62))) {
    return { name, level: "ok", detail: "native preview format and host architecture match; execution and authority not verified" };
  }
  return { name, level: "action", detail: "native preview missing or invalid for this host; run the separate build on a supported host" };
}

export function inspectStagedGatePlugin(root: string): Check[] {
  const m = readJson(root, "plugin.json") as { name?: unknown; disabled?: unknown } | undefined;
  const manifest = m?.name === GATE_PREVIEW_NAME && m.disabled === true;
  const hooks = readJson(root, "hooks.json");
  const expected = { [GATE_PREVIEW_NAME]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: GATE_PREVIEW_COMMAND, timeout: 1 }] }] } };
  const registration = JSON.stringify(hooks) === JSON.stringify(expected)
    && hasOnlyExpectedEntries(root, ["plugin.json", "hooks.json", "README.md", "runtime"]);
  const runtime = GATE_PREVIEW_FILES.every(file => readRegularFile(root, file, 128 * 1024) !== undefined)
    && JSON.stringify(readJson(root, "runtime/package.json")) === '{"type":"module"}';
  return [
    { name: "gate manifest", level: manifest ? "ok" : "fail", detail: manifest ? "preview declares itself disabled" : "missing or invalid disabled preview manifest" },
    { name: "gate registration", level: registration ? "ok" : "fail", detail: registration ? "staged PreToolUse wiring only" : "missing or changed preview registration" },
    { name: "gate runtime", level: runtime ? "ok" : "fail", detail: runtime ? "expected staged runtime files present" : "missing or invalid preview runtime files" },
    { name: "gate authority", level: "action", detail: "staging does not prove harness activation, permission enforcement, or current fixture policy" },
  ];
}

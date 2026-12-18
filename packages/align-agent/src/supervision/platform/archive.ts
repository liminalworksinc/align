// Packs one folder into one archive file, for `align clean --archive-to` (PLAN task 14, B9 "Archive for align clean"),
// and checks a written archive by reading it again. Every program runs through an ExecPort (platform/exec.ts): argv
// only, shell false on every OS, a time limit, an output limit. Nothing runs at import time.
//
// What runs, per OS:
//   darwin, linux  `zstd --version` once per create, to see whether zstd is installed. With zstd:
//                  `tar -cf <stem>.tar -C <parent> <name>` then `zstd -q --rm -o <stem>.tar.zst <stem>.tar`
//                  (two runs, no pipe, so no shell). Without zstd: `tar -czf <stem>.tar.gz -C <parent> <name>`.
//                  tar is started by name (found on PATH by execvp, as git is).
//   win32          `<SystemRoot>\System32\tar.exe -czf <stem>.tar.gz -C <parent> <name>`, started by its full path
//                  (platform/perms.ts systemProgramPath) with System32 as its working folder, never by a bare name
//                  Windows would look up in the current folder first. tar.exe is bsdtar (libarchive), shipped with
//                  Windows 10 1803 and later. When it is missing, create says so and writes nothing.
//
// Compress-Archive (pr6.md table row "bsdtar or Compress-Archive") is not used: Windows PowerShell 5.1's
// Compress-Archive is reported to leave out hidden files and folders (not checked here), .git is hidden on Windows,
// and the clean command removes the folder once the archive is verified (PLAN task 14: the archive includes .git), so
// an archive without .git would lose history. Not verified on Windows: tar.exe's flags as used here (-c, -z, -f and -C
// are standard bsdtar flags) and its handling of long paths.
//
// The archive includes everything under the folder, .git included; tar stores symlinks as links and does not follow
// them (tar's default without -h). A folder name that begins with "-" is passed as "./<name>" so tar never reads it as
// an option. create refuses an output path that is not absolute, that already exists (nothing is overwritten), or
// that lies inside the folder being packed. On any failure the files create made are removed.
//
// API (recorded for C7, the clean command):
//   archivePortFor(platform, { exec, env, fs? }) -> ArchivePort
//   port.create(folder, stem) -> { ok: true, file, format, sha256, bytes } | { ok: false, error }
//     folder: the absolute folder to pack; stem: the absolute output path without its ending (the port adds
//     ".tar.zst" or ".tar.gz" and returns the full name in `file`).
//   port.plan(folder, stem, zstd) -> the argv list create would run (pure; for tests and dry runs).
//   fileSha256(file) -> { sha256, bytes } (reads the whole file again; streaming).
//   verifyArchive(file, sha256) -> { ok, sha256, bytes, error? }: re-reads the file and compares its SHA-256 with
//     the one create returned. PLAN task 14 has the clean command remove a folder only after this returns ok (the
//     clean command is not built in this change).
// What verifyArchive does not check: that the archive lists every file. It proves the bytes on disk are the bytes
// create measured, not that tar wrote a complete archive; tar's own exit status (0) is the check for that.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExecOpts, ExecPort, ExecResult } from "./exec.ts";
import { systemProgramPath } from "./perms.ts";

export type ArchiveFormat = "tar.zst" | "tar.gz";

/** One program run create makes: the program, its argv and its working folder (undefined: inherited). */
export interface ArchiveStep {
  file: string;
  args: string[];
  cwd?: string;
}

export type ArchiveResult =
  | { ok: true; file: string; format: ArchiveFormat; sha256: string; bytes: number }
  | { ok: false; error: string };

export interface ArchivePort {
  /** "tar" on darwin and linux (zstd when installed), "bsdtar" on win32, "none" elsewhere. */
  readonly tool: "tar" | "bsdtar" | "none";
  /** The runs create would make for folder and stem, with or without zstd (win32 never uses zstd). Pure. */
  plan(folder: string, stem: string, zstd: boolean): { file: string; format: ArchiveFormat; steps: ArchiveStep[] };
  /** Pack folder into <stem>.tar.zst or <stem>.tar.gz. Never rejects. */
  create(folder: string, stem: string): Promise<ArchiveResult>;
}

/** The file operations create uses on the output files. Tests pass a recording copy; default node:fs. */
export interface ArchiveFs {
  exists(p: string): boolean;
  remove(p: string): void;
  /** Default fileSha256. */
  digest(p: string): Promise<{ sha256: string; bytes: number }>;
}

export interface ArchiveDeps {
  exec: ExecPort;
  /** The environment programs run with (also SystemRoot on win32). */
  env: NodeJS.ProcessEnv;
  fs?: ArchiveFs;
}

/** Archives of a large repository take time; a run longer than this is stopped. */
const ARCHIVE_TIMEOUT_MS = 30 * 60_000;
/** tar and zstd print nothing on success here (no -v); this only bounds an error message. */
const ARCHIVE_MAX_BUFFER = 1024 * 1024;
const PROBE_TIMEOUT_MS = 10_000;

const realArchiveFs: ArchiveFs = {
  exists: (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined,
  remove: (p) => fs.rmSync(p, { force: true }),
  digest: (p) => fileSha256(p),
};

/** The last non-empty line a failed program printed, cut to 300 characters, for an error sentence. */
function lastLine(r: ExecResult): string {
  if (r.timedOut) return "it ran longer than the time limit";
  if (r.overflow) return "it printed more than the output limit";
  const line = `${r.stderr}\n${r.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
  const cut = line.length > 300 ? `${line.slice(0, 300)}...` : line;
  return cut ? `exit ${r.code ?? "signal"}: ${cut}` : `exit ${r.code ?? "signal"}`;
}

/** The SHA-256 and size of a file, read again from disk (streaming, so a large archive is not held in memory). */
export async function fileSha256(file: string): Promise<{ sha256: string; bytes: number }> {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

/** Re-read file and compare its SHA-256 with expected (hex). Never rejects. */
export async function verifyArchive(file: string, expected: string): Promise<{ ok: boolean; sha256: string | null; bytes: number; error?: string }> {
  try {
    const got = await fileSha256(file);
    if (got.sha256 === expected.toLowerCase()) return { ok: true, ...got };
    return { ok: false, ...got, error: "The archive changed after it was written: its SHA-256 no longer matches." };
  } catch (error) {
    return { ok: false, sha256: null, bytes: 0, error: `The archive could not be read again (${(error as NodeJS.ErrnoException).code ?? "error"}).` };
  }
}

/** p is q or inside q, by whole folder names (case ignored on win32). */
function inside(p: string, q: string, api: typeof path.posix | typeof path.win32, win: boolean): boolean {
  const norm = (s: string) => (win ? api.resolve(s).toLowerCase() : api.resolve(s));
  const rel = api.relative(norm(q), norm(p));
  return rel === "" || (!rel.startsWith("..") && !api.isAbsolute(rel));
}

export function archivePortFor(platform: NodeJS.Platform, deps: ArchiveDeps): ArchivePort {
  const win = platform === "win32";
  const posix = platform === "darwin" || platform === "linux";
  const api = win ? path.win32 : path.posix;
  const files = deps.fs ?? realArchiveFs;
  const opts = (cwd?: string, timeoutMs = ARCHIVE_TIMEOUT_MS): ExecOpts => ({ timeoutMs, maxBuffer: ARCHIVE_MAX_BUFFER, env: deps.env, ...(cwd ? { cwd } : {}) });

  const plan: ArchivePort["plan"] = (folder, stem, zstd) => {
    const parent = api.dirname(api.resolve(folder));
    const base = api.basename(api.resolve(folder));
    const name = base.startsWith("-") ? `./${base}` : base;
    if (win) {
      const tar = systemProgramPath("tar", deps.env);
      return { file: `${stem}.tar.gz`, format: "tar.gz", steps: [{ file: tar, args: ["-czf", `${stem}.tar.gz`, "-C", parent, name], cwd: api.dirname(tar) }] };
    }
    if (zstd) {
      return {
        file: `${stem}.tar.zst`,
        format: "tar.zst",
        steps: [
          { file: "tar", args: ["-cf", `${stem}.tar`, "-C", parent, name] },
          { file: "zstd", args: ["-q", "--rm", "-o", `${stem}.tar.zst`, `${stem}.tar`] },
        ],
      };
    }
    return { file: `${stem}.tar.gz`, format: "tar.gz", steps: [{ file: "tar", args: ["-czf", `${stem}.tar.gz`, "-C", parent, name] }] };
  };

  return {
    tool: win ? "bsdtar" : posix ? "tar" : "none",
    plan,
    async create(folder, stem) {
      if (!win && !posix) return { ok: false, error: `Align cannot make archives on ${platform}.` };
      if (!api.isAbsolute(folder) || !api.isAbsolute(stem)) return { ok: false, error: "The folder and the archive path must be full paths." };
      if (inside(stem, folder, api, win)) return { ok: false, error: "The archive cannot be written inside the folder it packs." };
      let zstd = false;
      if (posix) {
        const probe = await deps.exec("zstd", ["--version"], opts(undefined, PROBE_TIMEOUT_MS));
        zstd = probe.code === 0;
      }
      const planned = plan(folder, stem, zstd);
      const outputs = [...new Set([planned.file, ...(zstd ? [`${stem}.tar`] : [])])];
      const taken = outputs.find((f) => files.exists(f));
      if (taken) return { ok: false, error: `${taken} already exists; Align does not overwrite it.` };
      const cleanup = () => {
        for (const f of outputs) {
          try {
            files.remove(f);
          } catch {
            /* nothing to remove */
          }
        }
      };
      for (const step of planned.steps) {
        const r = await deps.exec(step.file, step.args, opts(step.cwd));
        if (r.code !== 0) {
          cleanup();
          const program = api.basename(step.file);
          if (r.code === 127) return { ok: false, error: win ? "tar.exe was not found in the Windows System32 folder, so Align cannot make the archive." : `${program} is not installed, so Align cannot make the archive.` };
          return { ok: false, error: `${program} could not make the archive (${lastLine(r)}).` };
        }
      }
      try {
        const { sha256, bytes } = await files.digest(planned.file);
        if (bytes === 0) {
          cleanup();
          return { ok: false, error: "The archive is empty." };
        }
        return { ok: true, file: planned.file, format: planned.format, sha256, bytes };
      } catch (error) {
        cleanup();
        return { ok: false, error: `The archive could not be read back (${(error as NodeJS.ErrnoException).code ?? "error"}).` };
      }
    },
  };
}

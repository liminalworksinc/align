// The program that runs inside the sealed container. It is the only thing there that talks to the daemon, and it only
// answers: it never asks for anything. The daemon sends one request frame at a time and waits for one response frame.
//
// executorMain is serialized with Function.prototype.toString and started with `node -e`, so it must be self-contained:
// no imports, no references to anything outside its own body. Types are fine, they are erased before it runs.

/** Largest frame either side accepts. A larger length prefix ends the ask. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const WORK_DIR = "/work";

export function executorMain(): void {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const crypto = require("node:crypto") as typeof import("node:crypto");
  const childProcess = require("node:child_process") as typeof import("node:child_process");

  // The container always uses /work. Tests that run this program outside a container point it at a temporary directory.
  const ROOT = process.env.ALIGN_EXECUTOR_ROOT || "/work";
  const MAX_FRAME = 16 * 1024 * 1024;
  const MAX_READ_BYTES = 64 * 1024;
  const MAX_RUN_OUTPUT = 64 * 1024;
  const MAX_MANIFEST = 50_000;
  const MAX_HASH_BYTES = 8 * 1024 * 1024;
  /** How long output may keep arriving after the shell has ended before the answer goes without it. */
  const DRAIN_MS = 1000;

  type Json = Record<string, unknown>;

  function send(frame: Json): void {
    const body = Buffer.from(JSON.stringify(frame), "utf8");
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    fs.writeSync(1, head);
    let off = 0;
    while (off < body.length) off += fs.writeSync(1, body, off, Math.min(65536, body.length - off));
  }

  /** A path inside the work directory, or an error. Symlinks are resolved by the kernel, so nothing here is trusted by the daemon. */
  function inside(rel: unknown): string {
    if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024 || rel.includes("\0")) throw new Error("bad path");
    const clean = rel === "." ? "" : rel;
    if (path.isAbsolute(clean) || clean.split(/[\\/]/).includes("..")) throw new Error("path must be relative to the repository root");
    return path.join(ROOT, clean);
  }

  function put(req: Json): Json {
    const files = req.files as { path: string; mode: number; data: string }[];
    if (!Array.isArray(files)) throw new Error("files required");
    for (const f of files) {
      const full = inside(f.path);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.from(String(f.data), "base64"), { mode: f.mode === 0o755 ? 0o755 : 0o644 });
    }
    return { count: files.length };
  }

  function listDir(req: Json): Json {
    const full = inside(req.path ?? ".");
    const entries = fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const out = entries.slice(0, 400).map(e => {
      const type = e.isDirectory() ? "dir" : e.isFile() ? "file" : e.isSymbolicLink() ? "link" : "other";
      let size: number | undefined;
      if (type === "file") { try { size = fs.lstatSync(path.join(full, e.name)).size; } catch { size = undefined; } }
      return { name: e.name, type, size };
    });
    return { entries: out, truncated: entries.length > out.length };
  }

  function readFile(req: Json): Json {
    const full = inside(req.path);
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw new Error("not a file");
    if (stat.size > 4 * 1024 * 1024) throw new Error("file is too large to read");
    const raw = fs.readFileSync(full);
    if (raw.includes(0)) throw new Error("binary file");
    const lines = raw.toString("utf8").split("\n");
    const start = Math.max(1, Number(req.start_line) || 1);
    const max = Math.min(2000, Math.max(1, Number(req.max_lines) || 400));
    const picked: string[] = [];
    let bytes = 0;
    let next = start;
    for (; next <= lines.length && picked.length < max; next++) {
      const line = lines[next - 1] as string;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_READ_BYTES) break;
      picked.push(line);
    }
    if (picked.length === 0 && next <= lines.length) {
      // The first line asked for is itself over the limit. Its start is returned, cut between characters, and the
      // next read begins at the line after it, so reading always moves forward.
      const line = Buffer.from(lines[next - 1] as string, "utf8");
      let end = MAX_READ_BYTES;
      while (end > 0 && (line[end]! & 0xc0) === 0x80) end--;
      const text = `${line.subarray(0, end).toString("utf8")}\n[line ${next} is longer than 64 KB and was cut here; the run tool can read the rest]`;
      next++;
      return { text, start_line: start, total_lines: lines.length, truncated: next <= lines.length, next_line: next <= lines.length ? next : null };
    }
    return { text: picked.join("\n"), start_line: start, total_lines: lines.length, truncated: next <= lines.length, next_line: next <= lines.length ? next : null };
  }

  function applyPatch(req: Json): Json {
    const full = inside(req.path);
    const action = req.action;
    if (action === "delete") {
      fs.rmSync(full);
      return { message: "deleted" };
    }
    if (action === "write") {
      if (typeof req.content !== "string") throw new Error("content is required for write");
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const existed = fs.existsSync(full);
      fs.writeFileSync(full, req.content);
      return { message: existed ? "replaced" : "created" };
    }
    if (action === "edit") {
      const edits = req.edits as { old: string; new: string }[];
      if (!Array.isArray(edits) || edits.length === 0) throw new Error("edits are required for edit");
      let text = fs.readFileSync(full, "utf8");
      edits.forEach((edit, i) => {
        if (typeof edit.old !== "string" || typeof edit.new !== "string" || edit.old.length === 0) throw new Error(`edit ${i + 1}: old and new are required`);
        const count = text.split(edit.old).length - 1;
        if (count !== 1) {
          throw new Error(`edit ${i + 1}: old text matches ${count} places, it must match exactly one. ` +
            (count === 0 ? "Read the file again and copy the text exactly." : "Include more surrounding lines."));
        }
        text = text.replace(edit.old, () => edit.new);
      });
      fs.writeFileSync(full, text);
      return { message: `applied ${edits.length} edit${edits.length === 1 ? "" : "s"}` };
    }
    throw new Error("action must be write, edit or delete");
  }

  function run(req: Json, done: (result: Json) => void): void {
    const command = req.command;
    if (typeof command !== "string" || command.length === 0 || command.length > 8192) throw new Error("command required");
    const timeoutMs = Math.min(120_000, Math.max(1000, Number(req.timeout_ms) || 120_000));
    const child = childProcess.spawn("/bin/sh", ["-c", command], {
      cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", CI: "1", NO_COLOR: "1", LANG: "C.UTF-8" },
    });
    // Keep the start and the end: failures are usually at the end, the command echo at the start.
    const HEAD = 16 * 1024;
    const TAIL = MAX_RUN_OUTPUT - HEAD;
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let total = 0;
    const take = (chunk: Buffer) => {
      total += chunk.length;
      if (head.length < HEAD) {
        const room = HEAD - head.length;
        head = Buffer.concat([head, chunk.subarray(0, room)]);
        chunk = chunk.subarray(room);
      }
      if (chunk.length) {
        tail = Buffer.concat([tail, chunk]);
        if (tail.length > TAIL) tail = tail.subarray(tail.length - TAIL);
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let timedOut = false;
    const kill = () => { try { process.kill(-(child.pid as number), "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
    let drain: ReturnType<typeof setTimeout> | null = null;
    // The answer is due when the shell ends, not when every holder of its output pipes lets go. Whatever the shell left
    // running in its group is killed then. A process that left the group can keep the pipes open, so the output still
    // in flight gets DRAIN_MS, and then the answer goes without it.
    const ended = (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      kill();
      if (!drain) drain = setTimeout(() => finish(code, signal), DRAIN_MS);
    };
    // timed_out is set only when the timer is what ended the shell.
    const timer = setTimeout(() => { timedOut = true; kill(); ended(null, "SIGKILL"); }, timeoutMs);
    let finished = false;
    const finish = (code: number | null, signal: string | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
      const truncated = total > head.length + tail.length;
      const output = truncated
        ? head.toString("utf8") + `\n[... ${total - head.length - tail.length} bytes left out ...]\n` + tail.toString("utf8")
        : Buffer.concat([head, tail]).toString("utf8");
      done({ exit_code: code, signal, timed_out: timedOut, output: error ? `${output}${error}` : output, truncated });
    };
    child.on("error", err => finish(null, null, String(err.message)));
    child.on("exit", (code, signal) => ended(code, signal));
    child.on("close", (code, signal) => finish(code, signal));
  }

  function manifest(): Json {
    const files: Json[] = [];
    let truncated = false;
    const walk = (dir: string, rel: string) => {
      if (truncated) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (files.length >= MAX_MANIFEST) { truncated = true; return; }
        const full = path.join(dir, e.name);
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { walk(full, relPath); continue; }
        if (!e.isFile()) { files.push({ path: relPath, type: e.isSymbolicLink() ? "link" : "other" }); continue; }
        const stat = fs.lstatSync(full);
        const entry: Json = { path: relPath, type: "file", size: stat.size, exec: (stat.mode & 0o111) !== 0 };
        if (stat.size <= MAX_HASH_BYTES) entry.sha256 = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        files.push(entry);
      }
    };
    walk(ROOT, "");
    return { files, truncated };
  }

  function get(req: Json): Json {
    const paths = req.paths as string[];
    if (!Array.isArray(paths)) throw new Error("paths required");
    const files: Json[] = [];
    let bytes = 0;
    for (const rel of paths) {
      const full = inside(rel);
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) throw new Error(`not a regular file: ${rel}`);
      bytes += stat.size;
      if (bytes > 8 * 1024 * 1024) throw new Error("too much data for one frame");
      files.push({ path: rel, data: fs.readFileSync(full).toString("base64") });
    }
    return { files };
  }

  function handle(req: Json, done: (result: Json) => void): void {
    switch (req.op) {
      case "put": return done(put(req));
      case "list_dir": return done(listDir(req));
      case "read_file": return done(readFile(req));
      case "apply_patch": return done(applyPatch(req));
      case "run": return run(req, done);
      case "manifest": return done(manifest());
      case "get": return done(get(req));
      default: throw new Error("unknown op");
    }
  }

  // One request at a time, in arrival order.
  const queue: Json[] = [];
  let busy = false;
  function pump(): void {
    if (busy) return;
    const req = queue.shift();
    if (!req) return;
    busy = true;
    const reply = (frame: Json) => { send({ id: req.id, ...frame }); busy = false; pump(); };
    try {
      handle(req, result => reply({ ok: true, ...result }));
    } catch (err) {
      reply({ ok: false, error: String((err as Error).message).slice(0, 2000) });
    }
  }

  let pending = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 4) return;
      const length = pending.readUInt32BE(0);
      if (length > MAX_FRAME) process.exit(2);
      if (pending.length < 4 + length) return;
      const body = pending.subarray(4, 4 + length);
      pending = pending.subarray(4 + length);
      let frame: Json;
      try { frame = JSON.parse(body.toString("utf8")) as Json; } catch { process.exit(2); }
      queue.push(frame);
      pump();
    }
  });
  process.stdin.on("end", () => process.exit(0));
  fs.mkdirSync(ROOT, { recursive: true });
  send({ ready: true, node: process.version });
}

/** The argv that starts the executor inside the image. */
export function executorArgv(): string[] {
  return ["node", "-e", `(${executorMain.toString()})()`];
}

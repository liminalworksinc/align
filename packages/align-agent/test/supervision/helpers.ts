// Test helpers. Every event these helpers build is SYNTHETIC test data, labeled as such through the harness name
// "synthetic-test" unless a test overrides it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../../src/supervision/db/open.ts";
import { ingestEvent, type ExecEventInput } from "../../src/supervision/engine/ingest.ts";

const made: string[] = [];

/**
 * A new temporary folder, removed with everything in it when this test process exits (a test may remove it sooner).
 * Test ledgers run to hundreds of megabytes, so folders left behind add up on a developer's disk run after run.
 */
export function tmpDir(prefix = "align-local-test-", parent = os.tmpdir()): string {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  if (!made.length) {
    process.on("exit", () => {
      for (const d of made) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          /* a leftover temporary folder is harmless */
        }
      }
    });
  }
  made.push(dir);
  return dir;
}

/**
 * A temporary folder for a test repository that must not count as a temp folder. Align lets a command write under /tmp
 * whatever is locked, and Linux keeps os.tmpdir() there, so on such a machine the folder is made in /var/tmp.
 */
export function tmpRepoDir(prefix = "align-local-test-"): string {
  const temp = fs.realpathSync(os.tmpdir());
  return /^(\/private)?\/tmp(\/|$)/.test(temp) ? tmpDir(prefix, "/var/tmp") : tmpDir(prefix);
}

/** What the work in limitHere takes on a fast laptop, in milliseconds of processor time. */
const FAST_MS = 8;
let slowdown: number | undefined;
/**
 * A time limit written for a fast machine, stretched for a slower one: up to four times, by how long a fixed piece of
 * text work takes here. Shared Linux machines differ threefold from one run to the next. On a
 * fast machine the limit stays as written, so a reading that gets slower still fails there.
 */
export function limitHere(ms: number): number {
  if (slowdown === undefined) {
    const text = "git push origin x; rm config/a | cat ".repeat(20_000);
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const from = process.cpuUsage();
      const words = new Map<string, number>();
      let word = "";
      for (let i = 0; i < text.length; i++) {
        if (text[i] === " " || text[i] === ";") {
          words.set(word, (words.get(word) ?? 0) + 1);
          word = "";
        } else word += text[i];
      }
      const used = process.cpuUsage(from);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    slowdown = Math.min(4, Math.max(1, best / FAST_MS));
  }
  return ms * slowdown;
}

export function tmpHome(): string {
  return tmpDir("align-local-test-");
}

export function tmpDb(): { db: Db; home: string } {
  const home = path.join(tmpHome(), ".align");
  return { db: openDb(path.join(home, "align.db")), home };
}

export const T0 = Date.parse("2026-11-20T10:00:00.000Z");
export const MIN = 60_000;

let n = 0;
export function ev(over: Partial<ExecEventInput> & { at?: number }): ExecEventInput {
  const { at, ...rest } = over;
  return {
    ts: at ?? T0,
    session_id: "s1",
    harness: "synthetic-test",
    repo_root: "/synthetic/repo",
    git_branch: "main",
    kind: "file_read",
    target: `/synthetic/repo/f${n++}.ts`,
    status: "ok",
    ...rest,
  };
}

export function put(db: Db, e: Partial<ExecEventInput> & { at?: number }) {
  return ingestEvent(db, ev(e), T0);
}

/** A fake git repo on disk (HEAD only) for workstream resolution. */
export function fakeRepo(name: string, branch: string): string {
  const root = path.join(tmpHome(), name);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  return root;
}

import http from "node:http";
import { startDaemon, type Daemon } from "../../src/supervision/daemon.ts";

export async function daemon(over: Parameters<typeof startDaemon>[0] = {}): Promise<Daemon & { home: string }> {
  const home = path.join(tmpHome(), ".align");
  const d = await startDaemon({ home, port: 0, workers: false, ...over });
  return Object.assign(d, { home });
}

export function request(port: number, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { "content-type": "application/json", ...(data ? { "content-length": data.length } : {}), ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

/** POST a native hook payload the way hook.js would; returns {stdout, stderr, exit_code}. */
export async function hook(port: number, harness: string, event: string, payload: Record<string, unknown>) {
  const r = await request(port, "POST", `/hook/${harness}/${event}`, payload);
  return r.json as { stdout: string; stderr: string; exit_code: number };
}

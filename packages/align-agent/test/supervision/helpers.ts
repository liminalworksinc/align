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
export function tmpDir(prefix = "align-local-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

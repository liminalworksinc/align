import { stmt } from "../db/open.ts";
// Steering provenance: every distinct set of instructions a session ran under (wire system prompt, repo rule files,
// Align injections) is stored as content-addressed blobs plus an ordered manifest snapshot.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/open.ts";

/**
 * Where a steering source came from. "align_injection" is text Align itself put in front of the session (a supervisor
 * message, a handoff); "agent_peer_message" is a message another agent session sent (origin 'agent_peer'), stored as
 * the session saw it, under the header that says it is not from the person.
 */
export type SourceKind = "wire_system" | "repo_rule" | "align_injection" | "agent_peer_message";

export interface SourceInput {
  kind: SourceKind;
  label: string;
  content: string;
  captured_via: string;
  /** Absolute path on disk for repo_rule sources; enables drift checks. */
  path?: string;
}

export interface SourceRef {
  kind: SourceKind;
  label: string;
  sha256: string;
  bytes: number;
  captured_via: string;
  path?: string;
}

export const sha256 = (s: string | Buffer): string => crypto.createHash("sha256").update(s).digest("hex");

export function putBlob(db: Db, content: string, now = Date.now()): string {
  const h = sha256(content);
  stmt(db, "INSERT OR IGNORE INTO steering_blobs (sha256, size_bytes, content, created_at) VALUES (?,?,?,?)").run(h, Buffer.byteLength(content), content, now);
  return h;
}

/** Store a snapshot (idempotent by manifest hash) and return its id. */
export function recordSnapshot(db: Db, harness: string, repo_root: string | null, sources: SourceInput[], now = Date.now()): string {
  const refs: SourceRef[] = sources.map((s) => ({
    kind: s.kind,
    label: s.label,
    sha256: putBlob(db, s.content, now),
    bytes: Buffer.byteLength(s.content),
    captured_via: s.captured_via,
    ...(s.path ? { path: s.path } : {}),
  }));
  const manifest_hash = sha256(JSON.stringify([harness, repo_root, refs.map((r) => [r.kind, r.label, r.sha256])]));
  const snapshot_id = `st_${manifest_hash.slice(0, 16)}`;
  stmt(db, "INSERT OR IGNORE INTO steering_snapshots (snapshot_id, manifest_hash, harness, repo_root, sources_json, created_at) VALUES (?,?,?,?,?,?)").run(
    snapshot_id, manifest_hash, harness, repo_root, JSON.stringify(refs), now,
  );
  return snapshot_id;
}

/** Point a session at a snapshot, appending history only when it actually changed. Returns true on change. */
export function attachSnapshot(db: Db, session_id: string, snapshot_id: string, now = Date.now()): boolean {
  const cur = stmt(db, "SELECT current_steering_id FROM sessions WHERE session_id = ?").get(session_id) as { current_steering_id: string | null } | undefined;
  if (!cur || cur.current_steering_id === snapshot_id) return false;
  stmt(db, "UPDATE sessions SET current_steering_id = ? WHERE session_id = ?").run(snapshot_id, session_id);
  stmt(db, "INSERT INTO session_steering_history (session_id, snapshot_id, seen_at) VALUES (?,?,?)").run(session_id, snapshot_id, now);
  return true;
}

const hashCache = new Map<string, { mtimeMs: number; size: number; sha: string | null }>();

/** SHA-256 of a file on disk, cached by mtime and size; null when the file is gone. */
export function fileSha(p: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    hashCache.delete(p);
    return null;
  }
  const hit = hashCache.get(p);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.sha;
  const sha = sha256(fs.readFileSync(p));
  hashCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, sha });
  return sha;
}

export interface Drift {
  label: string;
  path: string;
  snapshot_sha256: string;
  disk_sha256: string | null;
}

export function snapshotDrift(sourcesJson: string): Drift[] {
  const out: Drift[] = [];
  for (const s of JSON.parse(sourcesJson) as SourceRef[]) {
    if (s.kind !== "repo_rule" || !s.path) continue;
    const disk = fileSha(s.path);
    if (disk !== s.sha256) out.push({ label: s.label, path: s.path, snapshot_sha256: s.sha256, disk_sha256: disk });
  }
  return out;
}

/** Repo-level steering files every supported harness reads, plus any a manifest adapter adds. */
export const RULE_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md", "CLAUDE.local.md", "SKILL.md"];
export const RULE_DIRS = [".agents/rules", ".claude/rules", ".cursor/rules"];
const MAX_RULE_BYTES = 512 * 1024;

/** Read the repo's steering files (root and the working folder's ancestors up to the root) as snapshot sources. */
export function captureRepoRules(repo_root: string | null, cwd: string | null, extra: string[] = []): SourceInput[] {
  const base = repo_root ?? cwd;
  if (!base) return [];
  const dirs: string[] = [base];
  if (cwd && repo_root && cwd.startsWith(repo_root + path.sep)) {
    let d = cwd;
    while (d !== repo_root && d.startsWith(repo_root)) {
      dirs.push(d);
      d = path.dirname(d);
    }
  }
  const files: string[] = [];
  for (const d of dirs) for (const f of [...RULE_FILES, ...extra]) files.push(path.join(d, f));
  for (const rd of RULE_DIRS) {
    try {
      for (const f of fs.readdirSync(path.join(base, rd)).sort()) files.push(path.join(base, rd, f));
    } catch {
      /* no such dir */
    }
  }
  const out: SourceInput[] = [];
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      if (!st.isFile() || st.size > MAX_RULE_BYTES) continue;
      out.push({ kind: "repo_rule", label: path.relative(base, f) || path.basename(f), content: fs.readFileSync(f, "utf8"), captured_via: "watcher", path: f });
    } catch {
      /* missing */
    }
  }
  return out;
}

/**
 * Replace one kind of source in a session's current snapshot (keeping the others) and attach the result. Returns the
 * snapshot id and whether it changed.
 */
export function updateSessionSteering(
  db: Db,
  session_id: string,
  replace: { kind: SourceKind; sources: SourceInput[] } | { append: SourceInput },
  now = Date.now(),
): { snapshot_id: string | null; changed: boolean } {
  const s = stmt(db, "SELECT harness, repo_root, current_steering_id FROM sessions WHERE session_id = ?").get(session_id) as
    | { harness: string; repo_root: string | null; current_steering_id: string | null }
    | undefined;
  if (!s) return { snapshot_id: null, changed: false };
  let current: SourceInput[] = [];
  if (s.current_steering_id) {
    const snap = stmt(db, "SELECT sources_json FROM steering_snapshots WHERE snapshot_id = ?").get(s.current_steering_id) as { sources_json: string } | undefined;
    for (const r of snap ? (JSON.parse(snap.sources_json) as SourceRef[]) : []) {
      const blob = stmt(db, "SELECT content FROM steering_blobs WHERE sha256 = ?").get(r.sha256) as { content: string } | undefined;
      if (blob) current.push({ kind: r.kind, label: r.label, content: blob.content, captured_via: r.captured_via, ...(r.path ? { path: r.path } : {}) });
    }
  }
  if ("append" in replace) current.push(replace.append);
  else current = [...current.filter((c) => c.kind !== replace.kind), ...replace.sources];
  // Stable order: wire system first, then repo rules, then Align injections and peer messages in delivery order.
  const rank: Record<SourceKind, number> = { wire_system: 0, repo_rule: 1, align_injection: 2, agent_peer_message: 2 };
  current.sort((a, b) => rank[a.kind] - rank[b.kind]);
  if (!current.length) return { snapshot_id: s.current_steering_id, changed: false };
  const id = recordSnapshot(db, s.harness, s.repo_root, current, now);
  return { snapshot_id: id, changed: attachSnapshot(db, session_id, id, now) };
}

/** Line diff of two blobs (LCS, capped), as unified-style lines. */
export function diffBlobs(a: string, b: string, maxLines = 400): string[] {
  const A = a.split("\n").slice(0, 2000);
  const B = b.split("\n").slice(0, 2000);
  const n = A.length;
  const m = B.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while ((i < n || j < m) && out.length < maxLines) {
    if (i < n && j < m && A[i] === B[j]) {
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) out.push(`+ ${B[j++]}`);
    else out.push(`- ${A[i++]}`);
  }
  return out;
}

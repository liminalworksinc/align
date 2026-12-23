// Team activity inside the normal sync pass (no extra process): upload what this machine's shared sessions recorded in
// activity/<lid>.jsonl, and cache other machines' activity for the hooks. Repo-relative paths, commit subjects and
// task labels go up only with the user's "share work signals" consent; without it only hashes do (plain SHA-256 with no
// secret, so a guessed path can be checked against them), which let two sessions see they touched the same file. docs/v2/WIRE.md "Activity".
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { api, clockOffset, loadCredentials, postTimed, type Resp } from "./api.ts";
import { kvGet, kvSet } from "./db.ts";
import { epochFor, getSession } from "./ledger.ts";
import { activityBase, confirming, liveGoalId, madeActs, pathHash, rawActs, record, relTo, repoIdentity, type Act, type PodFeed, type RemoteItem } from "./hooks/siblings.ts";
import { privateActivity, sharedNow } from "./hooks/private.ts";
import { inTurn, lastChange, turnsOf } from "./hooks/turns.ts";
import { activityLids, PENDING_MS, settle, verdictFor, verdictsOf } from "./hooks/evidence.ts";
import { gitInfo } from "./shared/anchors.ts";
import { commitCounts } from "./shared/commits-notice.ts";
import { readJson, writeJsonAtomic } from "./shared/fsx.ts";
import { getShare } from "./hot.ts";
import { matchRule, readRules } from "./shared/rules.ts";
import { layout } from "./shared/layout.ts";
import type { HotState, InjectedState } from "./shared/types.ts";
import { grantRefused, requestGrant } from "./transfer.ts";

const KEEP_MS = 6 * 3_600_000;
const DEFAULT_BRANCHES = new Set(["main", "master", "trunk", "develop", "dev"]);
const BATCH = 200;

/** An existing share's choice belongs to that session. */
export function signalsAllowed(ctx: Ctx, lid: string): boolean {
  const saved = kvGet(ctx.db, `signals:${lid}`);
  if (saved !== null) return saved === "1";
  const share = getShare(ctx, lid);
  if (!share || !ctx.db.prepare("SELECT 1 FROM epochs WHERE local_id=? AND origin='folder_rule' LIMIT 1").get(lid)) return false;
  const rule = matchRule(readRules(ctx.home), getSession(ctx.db, lid)?.cwd ?? null);
  const on = !!rule?.signals && rule.workspace_id === share.workspace_id && rule.created_at <= share.created_at;
  kvSet(ctx.db, `signals:${lid}`, on ? "1" : "0");
  return on;
}

interface Item {
  session_key: string;
  kind: "edit" | "commit" | "task" | "claim";
  at: string;
  repo_id: string;
  epoch_id?: string | null;
  path_hash?: string | null;
  path?: string | null;
  text?: string | null;
}

interface GitSnap {
  head: string | null;
  files: Record<string, number>;
  at: number;
  /** Changed files whose turn may still be running: its next hook decides. */
  wait?: string[];
}

function git(top: string, args: string[]): string {
  return execFileSync("git", ["-C", top, ...args], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 << 20 });
}

/** HEAD plus every changed or untracked file in the working tree with its mtime. */
function gitState(top: string): GitSnap | null {
  try {
    let head: string | null = null;
    try {
      head = git(top, ["rev-parse", "HEAD"]).trim();
    } catch {
      /* no commits yet */
    }
    const parts = git(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
    const files: Record<string, number> = {};
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i];
      if (!e || e.length < 4) continue;
      const st = e.slice(0, 2);
      if (st[0] === "R" || st[0] === "C") i++; // the next entry is the original path
      if (st.includes("D")) continue;
      try {
        files[e.slice(3)] = Math.floor(fs.statSync(path.join(top, e.slice(3))).mtimeMs);
      } catch {
        /* gone meanwhile */
      }
    }
    return { head, files, at: Date.now() };
  } catch {
    return null;
  }
}

/** Hook-seen edits by file: the file's change time when the sync pass took the edit as made (`act_cover`). */
const COVER_KEY = "act_cover";

function readCover(ctx: Ctx): Record<string, number> {
  try {
    const v = JSON.parse(kvGet(ctx.db, COVER_KEY) || "{}");
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** Remember that a hook (or an earlier git pass) saw these files' latest change (6 hours, at most 5,000 files). */
function addCover(ctx: Ctx, edits: Act[]): void {
  if (!edits.length) return;
  const cover = readCover(ctx);
  for (const a of edits) {
    let m = Date.parse(a.at) || 0;
    try {
      m = Math.max(m, Math.floor(fs.statSync(a.p as string).mtimeMs));
    } catch {
      /* gone since */
    }
    cover[a.p as string] = Math.max(cover[a.p as string] || 0, m);
  }
  const now = Date.now();
  const kept = Object.entries(cover)
    .filter(([, m]) => now - m < KEEP_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5000);
  kvSet(ctx.db, COVER_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/**
 * Decide, by their evidence, the waiting edits and commits of every session that recorded activity here (those whose
 * own next hook has not come yet): only those made before their turn's last hook, the rest wait for the next one or for
 * their hour (A2-local-1); a Claude Code call whose PostToolUse has not come within a minute (its session was killed or
 * interrupted mid-tool) is decided from its content evidence too (A3-local-5).
 */
export function settleActivity(ctx: Ctx): number {
  let n = 0;
  for (const lid of activityLids(ctx.home, PENDING_MS)) {
    try {
      n += settle(ctx.home, lid, { by: "pass" }, (acts) => record(ctx.home, lid, acts));
    } catch {
      /* the next pass */
    }
  }
  return n;
}

/**
 * What hooks on this machine saw, for the git pass: files whose latest change a hook recorded since `since` (made, or
 * still waiting for its verdict), from every session that recorded activity here, whether or not it is still shared
 * (A2-local-6: an edit a share's sign-out left un-uploaded was credited to another session after the next sign-in).
 */
function hookSeen(ctx: Ctx, since: number): { paths: Set<string>; made: Act[] } {
  const paths = new Set<string>();
  const made: Act[] = [];
  const now = Date.now();
  const lids = new Set([...activityLids(ctx.home), ...(ctx.db.prepare("SELECT local_id FROM shares").all() as { local_id: string }[]).map((r) => r.local_id)]);
  for (const lid of lids) {
    for (const a of undecidedEdits(ctx, lid)) if (a.p) paths.add(a.p);
    const raw = rawActs(ctx.home, lid);
    if (!raw.length) continue;
    const v = verdictsOf(raw);
    const confirmed = confirming(ctx.home, lid);
    for (const a of madeActs(raw, confirmed, v)) {
      if (a.t === "edit" && !a.via && a.p && Date.parse(a.at) >= since) {
        paths.add(a.p);
        made.push(a);
      }
    }
    for (const a of raw) {
      if (a.t !== "edit" || a.via || !a.p || now - Date.parse(a.at) >= PENDING_MS || verdictFor(a, v) !== null) continue;
      if (a.c || a.v || (confirmed && a.u)) paths.add(a.p); // waiting for its verdict
    }
  }
  return { paths, made };
}

/**
 * Sessions on this machine that worked in the repo at `top` since the previous pass (at `prevAt`, ms) and are not
 * shared toward `workspace`: unshared ones (private, a share stopped or ended), from the local marks their hooks leave
 * and from the sessions this machine meters (whose last activity, read from transcripts, may lag: two minutes of
 * slack), and those shared to another workspace (A3-local-2).
 */
function othersActive(ctx: Ctx, top: string, prevAt: number, workspace: string): boolean {
  // Hook marks carry the time of the work itself; a session shared since then is read through its own activity.
  if (privateActivity(ctx.home, ctx.secret, top, prevAt - 1000).some((m) => !sharedNow(ctx.home, m.lid))) return true;
  const since = prevAt - 120_000;
  const rows = ctx.db
    .prepare("SELECT s.local_id AS lid, s.cwd AS cwd, s.last_active AS last, h.state AS state, h.workspace_id AS ws FROM sessions s LEFT JOIN shares h ON h.local_id = s.local_id WHERE s.last_active IS NOT NULL AND s.cwd IS NOT NULL")
    .all() as { lid: string; cwd: string; last: string; state: string | null; ws: string | null }[];
  for (const r of rows) {
    if (!(Date.parse(r.last) >= since)) continue;
    const shared = r.state === "shared" || r.state === "pending" || fs.existsSync(layout.activityStarting(ctx.home, r.lid));
    if (shared && (r.ws === workspace || r.ws === null)) continue;
    let real = r.cwd;
    try {
      real = fs.realpathSync(r.cwd);
    } catch {
      /* gone */
    }
    if (real === top || real.startsWith(top + path.sep)) return true;
  }
  return false;
}

/** The goal a session counts toward now, as its hooks read it (null: none known). */
function goalNow(ctx: Ctx, lid: string): string | null {
  const hot = readJson<HotState>(layout.hot(ctx.home, lid));
  return hot ? liveGoalId(hot, readJson<InjectedState>(layout.injected(ctx.home, lid))) : null;
}

/**
 * Files changed in a shared session's repo since the previous pass (working tree, and commits made since) while one of
 * its turns was running, recorded as its edits (of the session most recently active, when several were), with the goal
 * it counts toward then (A3-cross-4). Hooks see edit tools and plain shell writes; this catches the rest (a script, a
 * code-mode tool). A file changed at any other time is the person's and is left out; one changed after the last hook of
 * an open turn waits for the next hook, which shows whether the turn went on. The first pass only takes a
 * baseline, so earlier changes are never attributed. A file whose latest change a hook already recorded, in any session
 * here, is never credited again, whenever it is committed (A1-local-2, A2-local-6); nor is one an earlier pass already
 * credited or left alone, when it is committed later (A2-local-6: a committed file that was already changed, with the
 * same change time, at the previous pass is no new change). When a session that is not shared toward that workspace
 * (private, its share stopped or ended, or shared elsewhere) worked in the repo since the previous pass, nothing is
 * credited there at all: its work is no one's to report, and missed credit beats a leaked path (A3-local-2).
 */
export function detectGitEdits(ctx: Ctx): number {
  const rows = ctx.db
    .prepare("SELECT s.local_id AS lid, s.cwd AS cwd, s.last_active AS last, h.workspace_id AS ws FROM shares h JOIN sessions s ON s.local_id = h.local_id WHERE h.state = 'shared'")
    .all() as { lid: string; cwd: string | null; last: string | null; ws: string }[];
  const byRepo = new Map<string, { lid: string; last: string | null; ws: string }[]>();
  for (const r of rows) {
    const top = r.cwd ? gitInfo(r.cwd)?.toplevel : null;
    if (!top) continue;
    byRepo.set(top, [...(byRepo.get(top) || []), r]);
  }
  let found = 0;
  let seenAt = Infinity;
  let hooks: { paths: Set<string>; made: Act[] } | null = null;
  for (const [top, sessions] of byRepo) {
    const key = `git_snap:${crypto.createHash("sha256").update(top).digest("hex").slice(0, 16)}`;
    const cur = gitState(top);
    if (!cur) continue;
    const prevRaw = kvGet(ctx.db, key);
    kvSet(ctx.db, key, JSON.stringify(cur));
    if (!prevRaw) continue;
    const prev = JSON.parse(prevRaw) as GitSnap;
    const changed = new Set([...(prev.wait ?? []), ...Object.keys(cur.files).filter((f) => cur.files[f] !== prev.files[f])]);
    if (prev.head && cur.head && prev.head !== cur.head) {
      try {
        for (const f of git(top, ["diff", "--name-only", prev.head, cur.head]).split("\n")) {
          if (!f) continue;
          let m: number;
          try {
            m = Math.floor(fs.statSync(path.join(top, f)).mtimeMs);
          } catch {
            continue;
          }
          // Committing a change the previous pass already saw (credited, hook-seen or left alone) is no new change.
          if (prev.files[f] !== m) changed.add(f);
        }
      } catch {
        /* history rewritten */
      }
    }
    if (!changed.size) continue;
    const working = sessions
      .map((s) => ({ ...s, turns: turnsOf(ctx.home, s.lid) }))
      .filter((s) => s.turns.length)
      .sort((a, b) => (Date.parse(b.last ?? "") || 0) - (Date.parse(a.last ?? "") || 0));
    const candidates = [...changed].flatMap((f) => {
      const at = lastChange(path.join(top, f));
      if (at === null) return []; // gone meanwhile
      const during = working.map((s) => inTurn(s.turns, at));
      const sure = during.includes(true);
      const owner = working[during.indexOf(sure ? true : null)];
      return owner && (sure || Date.now() - at < KEEP_MS) ? [{ f, p: path.join(top, f), owner, sure }] : [];
    });
    const others = new Map([...new Set(candidates.map((c) => c.owner.ws))].map((ws) => [ws, othersActive(ctx, top, prev.at, ws)]));
    if (![...others.values()].includes(false)) continue;
    // A change a hook already recorded, in any session here (shared now or not), is that session's edit and goes up
    // with it once: one recorded since the last pass, one recorded earlier whose file was only written later (an edit
    // approved after a pass read it, C4-5), or one an earlier pass took as made, while the file has not changed since
    // (a commit of it, A1-local-2). Only the rest is credited to the session most recently active here.
    if (!hooks || prev.at - 5_000 < seenAt) {
      seenAt = prev.at - 5_000;
      hooks = hookSeen(ctx, seenAt);
      addCover(ctx, hooks.made);
    }
    const seen = hooks.paths;
    const cover = readCover(ctx);
    const covered = (p: string) => {
      if (cover[p] === undefined) return false;
      try {
        return fs.statSync(p).mtimeMs <= cover[p] + 1000;
      } catch {
        return false;
      }
    };
    const left = candidates.filter((c) => !others.get(c.owner.ws) && !seen.has(c.p) && !covered(c.p));
    const wait = left.filter((c) => !c.sure).map((c) => c.f);
    if (wait.length) kvSet(ctx.db, key, JSON.stringify({ ...cur, wait }));
    const at = new Date().toISOString();
    for (const owner of new Set(left.filter((c) => c.sure).map((c) => c.owner))) {
      const g = goalNow(ctx, owner.lid);
      const acts = left.filter((c) => c.sure && c.owner === owner).map((c): Act => ({ t: "edit", at, p: c.p, via: "git", g }));
      record(ctx.home, owner.lid, acts);
      // Credited once: a commit of the same change later credits nobody (A2-local-6).
      addCover(ctx, acts);
      found += acts.length;
    }
  }
  return found;
}

/**
 * How long an edit a hook recorded waits for its file to change (the user may sit on the harness's permission prompt)
 * before it counts as refused and is dropped. Until then it is neither uploaded nor lost (C4-5).
 */
const UNDECIDED_EDIT_MS = 60 * 60_000;

const actKey = (a: Act) => `${a.t}\0${a.at}\0${a.p ?? ""}\0${a.u ?? ""}`;

/** Edits of a session that a pass read before their file changed: kept, not uploaded yet (C4-5). */
function undecidedEdits(ctx: Ctx, lid: string): Act[] {
  try {
    const list = JSON.parse(kvGet(ctx.db, `act_undecided:${lid}`) || "[]") as Act[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Edits and commits a hook recorded that have not happened (no verdict yet, or their file has not changed) and may
 *  still; one decided as not made never will. */
function stillUndecided(all: Act[], made: Act[], v: Map<string, boolean>, now = Date.now()): Act[] {
  const done = new Set(made.map(actKey));
  return all.filter(
    (a) => ((a.t === "edit" && !a.via && a.p) || (a.t === "commit" && a.u)) && !done.has(actKey(a)) && verdictFor(a, v) !== false && now - Date.parse(a.at) < UNDECIDED_EDIT_MS,
  );
}

/**
 * Complete lines appended to a session's activity file since the last upload, and the offset after them. Offsets are
 * logical: the bytes a trim dropped (the file's `base` line) plus the position in what is left, so a trim never makes
 * the pass resume mid-file (A1-local-8). The hook drops only lines up to the uploaded offset (below 4 MB).
 */
function newActs(file: string, from: number): { acts: Act[]; next: number } {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { acts: [], next: from };
  }
  const head = activityBase(buf.subarray(0, 128));
  let start = head.len + Math.max(0, from - head.base);
  if (start > buf.length) start = head.len; // a different file than the offset is about: start over
  const rest = buf.subarray(start);
  const end = rest.lastIndexOf(10);
  const at = head.base + (start - head.len);
  if (end < 0) return { acts: [], next: at };
  const acts: Act[] = [];
  for (const line of rest.subarray(0, end).toString("utf8").split("\n")) {
    try {
      const a = JSON.parse(line) as Act;
      if (a && typeof a.at === "string") acts.push(a);
    } catch {
      /* torn line */
    }
  }
  return { acts, next: at + end + 1 };
}

/** Save how far the session's activity went up: in the database for the pass, and beside the file for the hook's trim. */
function saveOffset(ctx: Ctx, lid: string, next: number): void {
  kvSet(ctx.db, `act_off:${lid}`, String(next));
  try {
    fs.writeFileSync(layout.activityUploaded(ctx.home, lid), String(next), { mode: 0o600 });
  } catch {
    /* the hook then keeps more lines */
  }
}

/** Nothing about a commit goes up, not even when it was made, unless the person accepted the notice about commits first. */
const maySend = (ctx: Ctx, ws: string) => (a: Act): boolean => a.t !== "commit" || commitCounts(ctx.home, ws, a.at);

/** Activity items this machine's shared sessions recorded that wait to upload (what the next pass would send, branch
 *  label aside): counted when a pass could not reach the server, so its message does not say nothing waits. */
export function waitingActivity(ctx: Ctx): number {
  // Shares the server has not confirmed yet (`pending`) wait too: their activity goes up once it does (E2E acycle3
  // A3-cross-6, where a count of 0 was printed while a commit and an edit waited).
  const shares = ctx.db.prepare("SELECT local_id, workspace_id FROM shares WHERE state IN ('shared','pending')").all() as { local_id: string; workspace_id: string }[];
  let n = 0;
  for (const s of shares) {
    const all = [...undecidedEdits(ctx, s.local_id), ...newActs(layout.activity(ctx.home, s.local_id), Number(kvGet(ctx.db, `act_off:${s.local_id}`) || 0)).acts];
    const cwd = getSession(ctx.db, s.local_id)?.cwd ?? null;
    const repo = repoIdentity(s.workspace_id, cwd);
    if (!repo) continue;
    const named = signalsAllowed(ctx, s.local_id);
    const v = verdictsOf([...rawActs(ctx.home, s.local_id), ...all], true);
    const made = madeActs(all, confirming(ctx.home, s.local_id), v);
    // Edits and commits held for their call's verdict (or their file's change) wait as well, until they are decided.
    for (const a of [...made, ...stillUndecided(all, made, v)].filter(maySend(ctx, s.workspace_id))) {
      if ((a.t === "edit" || a.t === "claim") && a.p) n += relTo(repo.toplevel, a.p) ? 1 : 0;
      else if (a.t === "commit" || (a.t === "task" && named && a.s)) n++;
    }
  }
  return n;
}

/** A line for each reason why the names of files that this computer may share did not leave it, for `align sync`,
 *  `align status` and `align data-sharing`: the person's choice on the web counts as well, and it starts at no again when
 *  a server is updated to the version that asks for each send. */
export function namesHeldLines(ctx: Ctx): string[] {
  const server = loadCredentials(ctx.home)?.server_url ?? ctx.config.server_url;
  const held = (ctx.db.prepare("SELECT local_id, workspace_id FROM shares WHERE state='shared'").all() as { local_id: string; workspace_id: string }[])
    .filter((s) => signalsAllowed(ctx, s.local_id)).map((s) => ({ ws: s.workspace_id, why: kvGet(ctx.db, `names_held:${s.local_id}`) }));
  const count = (n: number) => `allowed on this computer for ${n} shared session${n === 1 ? "" : "s"}, and not sent`;
  const off = held.filter(({ why }) => why === "capability_not_released").length;
  const asks = held.filter(({ why }) => why === "consent_required");
  return [
    ...[...new Set(asks.map(({ ws }) => ws))].map((ws) => {
      const n = asks.filter((s) => s.ws === ws).length;
      return `${count(n)}. Press "Share file names" for ${n === 1 ? "it" : "each"} at ${server}/app/w/${ws}/sessions`;
    }),
    ...(off ? [`${count(off)}, because this Align server does not take file names`] : []),
  ];
}

export async function uploadActivity(ctx: Ctx): Promise<number> {
  const shares = ctx.db.prepare("SELECT local_id, workspace_id, session_key FROM shares WHERE state='shared'").all() as { local_id: string; workspace_id: string; session_key: string }[];
  let sent = 0;
  for (const s of shares) {
    const offKey = `act_off:${s.local_id}`;
    const waitKey = `act_undecided:${s.local_id}`;
    const fresh = newActs(layout.activity(ctx.home, s.local_id), Number(kvGet(ctx.db, offKey) || 0));
    const next = fresh.next;
    // Edits read by an earlier pass before their file changed come first; each counts once its file has changed (an
    // edit the user refused never does, C3-9), and is kept until then rather than skipped for good (C4-5).
    const all = [...undecidedEdits(ctx, s.local_id), ...fresh.acts];
    // Verdicts on the session's tool calls: an edit or commit counts once its own call is known to have made it
    // (A1-local-1, A2-local-1, 5); the pass decided what it could just before (`settleActivity`).
    const v = verdictsOf([...rawActs(ctx.home, s.local_id), ...fresh.acts], true);
    const made = madeActs(all, confirming(ctx.home, s.local_id), v);
    const waiting = stillUndecided(all, made, v).filter(maySend(ctx, s.workspace_id));
    const acts = made.filter(maySend(ctx, s.workspace_id));
    addCover(ctx, acts.filter((a) => a.t === "edit" && !a.via && a.p));
    const cwd = getSession(ctx.db, s.local_id)?.cwd ?? null;
    const repo = repoIdentity(s.workspace_id, cwd);
    if (!repo) {
      saveOffset(ctx, s.local_id, next);
      kvSet(ctx.db, waitKey, "[]");
      continue;
    }
    const shared = () => {
      const current = getShare(ctx, s.local_id);
      return current?.state === "shared" && current.workspace_id === s.workspace_id && current.session_key === s.session_key;
    };
    const canName = () => shared() && signalsAllowed(ctx, s.local_id);
    const named = canName();
    const branchChanged = repo.branch && !DEFAULT_BRANCHES.has(repo.branch) && kvGet(ctx.db, `act_branch:${s.local_id}`) !== repo.branch;
    const items: Item[] = [];
    const base = { session_key: s.session_key, repo_id: repo.repo_id };
    // The branch name is a useful default label, except for the default branch, which says nothing about the work.
    if (named && repo.branch && branchChanged) {
      items.push({ ...base, kind: "task", at: new Date().toISOString(), text: `branch ${repo.branch}` });
    }
    for (const a of acts) {
      if ((a.t === "edit" || a.t === "claim") && a.p) {
        const rel = relTo(repo.toplevel, a.p);
        if (!rel) continue;
        items.push({ ...base, kind: a.t, at: a.at, path_hash: pathHash(repo.repo_id, rel), path: named ? rel : null, text: a.t === "claim" && named ? a.s ?? null : null });
      } else if (a.t === "commit") items.push({ ...base, kind: "commit", at: a.at, text: named ? a.s ?? null : null });
      else if (a.t === "task" && named && a.s) items.push({ ...base, kind: "task", at: a.at, text: a.s });
    }
    let ok = true;
    const metadata = (item: Item): Item | null => {
      if (item.kind === "task") return null;
      return { ...item, path: null, text: null };
    };
    const url = `/api/v2/workspaces/${encodeURIComponent(s.workspace_id)}/activity`;
    const protocol = { work_signals_version: 2 };
    const post = (list: Item[], epoch: string | null) => postTimed<Item>(ctx, url, "items", list, "activity", protocol, (item) => (shared() ? item : null),
      epoch === null ? undefined : async (body) => {
        const { grant, status, error } = await requestGrant(ctx, s.workspace_id, { capability: "activity_names", session_key: s.session_key, epoch_id: epoch }, body, { timeoutMs: 1500 });
        return grant ? { headers: grant.headers, live: () => grant.live() && canName() } : { status, json: { error }, clockOffsetMs: null } as unknown as Resp;
      });
    // Names go up in batches of one goal period, each under its own grant. Anything else goes up as hashes only.
    const groups = new Map<string | null, Item[]>();
    for (const item of items) {
      const epoch = epochFor(ctx.db, s.local_id, null, item.at);
      const epoch_id = epoch?.workspace_id === s.workspace_id && epoch.synced === 1 ? epoch.epoch_id : null;
      const names = epoch_id !== null && canName() && (item.path != null || item.text != null);
      const ready = names ? item : metadata(item);
      if (ready) groups.set(names ? epoch_id : null, [...(groups.get(names ? epoch_id : null) ?? []), { ...ready, epoch_id }]);
    }
    const batches = [...groups].flatMap(([epoch, list]) => Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) => ({ epoch, batch: list.slice(i * BATCH, (i + 1) * BATCH) })));
    for (const { epoch, batch } of batches) {
      if (!ok) break;
      const { r, refused } = await post(batch, epoch);
      // No grant, or one that no longer holds: nothing was stored, and the same work goes up without its names.
      const unnamed = epoch !== null && (grantRefused(r) || r?.status === 403 || r?.status === 404);
      ok = unnamed || (!!r && r.status >= 200 && r.status < 300);
      if (!ok) continue;
      if (epoch !== null) kvSet(ctx.db, `names_held:${s.local_id}`, unnamed ? String(r?.json?.error ?? "") : refused.some(({ reason }) => reason === "work_signals_off") ? "consent_required" : "");
      if (!unnamed) sent += batch.length - refused.length;
      const hashOnly = (unnamed ? batch : refused.filter(({ reason }) => reason === "work_signals_off").map(({ index }) => batch[index])).flatMap((item) => metadata(item) ?? []);
      if (hashOnly.length) {
        const retry = await post(hashOnly, null);
        ok = !!retry.r && retry.r.status >= 200 && retry.r.status < 300;
        if (ok) sent += hashOnly.length - retry.refused.length;
      }
      if (ok && !unnamed && repo.branch && branchChanged && batch.some((item, index) =>
        item.kind === "task" && item.text === `branch ${repo.branch}` && !refused.some((x) => x.index === index))) {
        kvSet(ctx.db, `act_branch:${s.local_id}`, repo.branch);
      }
    }
    if (ok) {
      // On failure the same lines (and the same waiting edits) go up on the next pass.
      saveOffset(ctx, s.local_id, next);
      kvSet(ctx.db, waitKey, JSON.stringify(waiting));
    }
  }
  return sent;
}

/** Fetch new team activity by cursor and keep the last 6 hours of other machines' unexpired items (at most 1,000), with the clock offset
 *  this machine knows, so hooks read the items' server times on the server's clock (E2E acycle1 A1-cross-5). */
export async function fetchPod(ctx: Ctx, ws: string): Promise<number> {
  const prev = readJson<PodFeed>(layout.podFeed(ctx.home, ws));
  const r = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(ws)}/activity?after=${prev?.cursor ?? 0}`);
  if (r.status !== 200 || !Array.isArray(r.json?.items)) return 0;
  const offset = clockOffset(ctx.home);
  const now = Date.now();
  const snow = now + offset;
  const fresh = r.json.items as RemoteItem[];
  if (!fresh.length && prev && now - Date.parse(prev.fetched_at) < 60_000 && (prev.clock_offset_ms || 0) === offset) return 0;
  // This machine's own items are never shown back (its sessions are read locally), so they are not kept: they would push
  // other people's recent work out of the 1,000 (A2-local-8).
  const own = new Set((ctx.db.prepare("SELECT session_key FROM shares").all() as { session_key: string }[]).map((r) => r.session_key));
  const items = [...(prev?.items || []), ...fresh].filter((i) => !own.has(i.session_key) && Date.parse(i.expires_at) > snow && snow - Date.parse(i.at) < KEEP_MS).slice(-1000);
  const next: PodFeed = { v: 1, workspace_id: ws, cursor: Number(r.json.cursor) || prev?.cursor || 0, fetched_at: new Date().toISOString(), items };
  if (offset) next.clock_offset_ms = offset;
  writeJsonAtomic(layout.podFeed(ctx.home, ws), next);
  return fresh.length;
}

import type { Ctx } from "./context.ts";
import { normalizeWorkspaceLaunchPolicy, renderEndedShares, renderHot, snapshot } from "./hot.ts";
import { endSharesWithoutAccess, noticeWorkspacesAdded } from "./share.ts";
import { api, apiOk, DeviceChanged, HttpError, loadCredentials, NetworkError } from "./api.ts";
import { tx } from "./db.ts";
import { clean } from "./shared/envelope.ts";
import { layout } from "./shared/layout.ts";
import { readJson, writeJsonAtomic } from "./shared/fsx.ts";
import type { FeedFile, Goal, MeFile } from "./shared/types.ts";

export function loadMe(home: string): MeFile | null {
  return readJson<MeFile>(layout.me(home));
}

/**
 * Writes the server's answer to a request sent at `asked`, unless the file already holds the answer to a later one.
 * Several processes read the server side by side (a hook's pass, a read of the plan, a command), so a slow answer can
 * arrive after a newer one: written, it would undo a hold, a launch or a workspace that already got here, until the next
 * pass. Returns what the file holds then. A time ahead of the clock (the clock was set back) counts as no time.
 */
export function storeAnswer<T extends { asked_at?: number }>(ctx: Ctx, file: string, asked: number, make: (cur: T | null) => T | null): { stored: boolean; value: T | null } {
  return tx(ctx.db, () => {
    const cur = readJson<T>(file);
    if (cur?.asked_at !== undefined && cur.asked_at > asked && cur.asked_at <= Date.now()) return { stored: false, value: cur };
    const next = make(cur);
    if (!next) return { stored: false, value: cur };
    const value = { ...next, asked_at: asked };
    writeJsonAtomic(file, value);
    return { stored: true, value };
  });
}

/** The server's answer said it worked and lacks what was asked for: it was cut off, or another page came in its place.
 *  Stored, it would empty what is cached here, and with the real ETag it would stay empty. */
const unread = (what: string) => new NetworkError(`the Align server's answer about ${what} could not be read`);

/** `deadline`: when to stop waiting for the server (a time in ms), for a command that has a saved copy to show. */
export async function refreshMe(ctx: Ctx, deadline?: number): Promise<MeFile> {
  const asked = Date.now();
  const device = loadCredentials(ctx.home)?.device_id;
  const me = (await apiOk(ctx, "GET", "/api/v2/me", { deadline })) as MeFile;
  if (!Array.isArray(me?.workspaces)) throw unread("your workspaces");
  const now = loadCredentials(ctx.home);
  if (!now || now.signed_out || now.device_id !== device) throw new DeviceChanged("this machine's Align pairing changed while its workspaces were read");
  const prev = loadMe(ctx.home);
  const { stored, value } = storeAnswer<MeFile>(ctx, layout.me(ctx.home), asked, () => ({ ...me, default_workspace: defaultWorkspace(ctx, me) }));
  const next = value as MeFile;
  if (!stored) return next;
  // A workspace this device can no longer reach (its person was removed or left): its shares here end now.
  endSharesWithoutAccess(ctx, next);
  // One this same device could not reach at the last read and can now (given to it when an invite was accepted): said
  // once, here and in the sessions it matters to. A new pairing's first read says nothing (its login lists them).
  if (prev && !prev.signed_out && prev.device?.id && prev.device.id === next.device?.id) {
    const before = new Set(prev.workspaces.map((w) => w.id));
    const added = next.workspaces.filter((w) => !before.has(w.id));
    if (added.length) workspacesAdded.push(...noticeWorkspacesAdded(ctx, next, added));
  }
  // Sessions whose share ended: their deny says whether `::align share` can share them again now (C6-2), and their
  // notices are worded from the same state when shown, so one whose share a sign-out ended hears that this machine is
  // signed in again (C7-2) and one whose lost workspace is in reach again that it is back (C11-3).
  renderEndedShares(ctx);
  return next;
}

/**
 * The device's default workspace, worked out afresh from each `/me`, never carried over from the last one (C5-2): the
 * server's, else `default_workspace` in config.json, while the device reaches it; else the only workspace it reaches;
 * else none. A device that reached one workspace and reaches several again has no default, as the server says.
 */
export function defaultWorkspace(ctx: Ctx, me: MeFile): string | null {
  const reach = (id: string | null | undefined): id is string => !!id && me.workspaces.some((w) => w.id === id);
  if (reach(me.default_workspace)) return me.default_workspace;
  if (reach(ctx.config.default_workspace)) return ctx.config.default_workspace;
  return me.workspaces.length === 1 ? me.workspaces[0].id : null;
}

/** Workspaces this process saw added to the device (by refreshMe), for `align sync` to print once. */
const workspacesAdded: { id: string; name: string }[] = [];

export function takeWorkspacesAdded(): { id: string; name: string }[] {
  return workspacesAdded.splice(0);
}

/** Is workspace `ws` still in this device's reach? Asks the server (`/me`), which also ends this machine's shares in
 *  any workspace it can no longer reach. True when the server can't say (unreachable), so nothing ends on a guess. */
export async function hasWorkspace(ctx: Ctx, ws: string): Promise<boolean> {
  try {
    return (await refreshMe(ctx)).workspaces.some((w) => w.id === ws);
  } catch {
    return true;
  }
}

export function loadFeed(home: string, ws: string): FeedFile | null {
  return readJson<FeedFile>(layout.feed(home, ws));
}

export async function refreshFeed(ctx: Ctx, ws: string, deadline?: number): Promise<{ changed: boolean; feed: FeedFile | null }> {
  const asked = Date.now();
  const prev = loadFeed(ctx.home, ws);
  const me = loadMe(ctx.home);
  const name = me?.workspaces.find((w) => w.id === ws)?.name || prev?.workspace_name || ws;
  const r = await api(ctx, "GET", `/api/v2/workspaces/${encodeURIComponent(ws)}/goals`, { headers: prev?.etag ? { "if-none-match": prev.etag } : {}, deadline });
  if (r.status === 304 && prev) {
    // Unchanged since `prev`: said of the file only while that is still what it holds.
    const same = storeAnswer<FeedFile>(ctx, layout.feed(ctx.home, ws), asked, (cur) => (cur?.etag === prev.etag ? { ...cur, fetched_at: new Date().toISOString() } : null));
    if (same.value) syncSnapshots(ctx, same.value, false);
    return { changed: false, feed: same.value };
  }
  if (r.status !== 200) throw new HttpError(r.status, r.json?.error ?? null, r.json);
  if (!Array.isArray(r.json?.goals)) throw unread("the workspace's goals");
  const answer: FeedFile = {
    workspace_id: ws,
    workspace_name: name,
    version: String(r.json?.version ?? ""),
    etag: r.headers.get("etag"),
    fetched_at: new Date().toISOString(),
    goals: r.json.goals as Goal[],
    due_expectations: Array.isArray(r.json?.due_expectations) ? r.json.due_expectations : undefined,
    steering: r.json?.steering === "on" ? "on" : "off",
    questions: r.json?.questions === "on" ? "on" : "off",
    ...(r.json && Object.hasOwn(r.json, "launch_policy") ? { launch_policy: normalizeWorkspaceLaunchPolicy(r.json.launch_policy) } : {}),
  };
  const { stored, value: feed } = storeAnswer<FeedFile>(ctx, layout.feed(ctx.home, ws), asked, () => answer);
  if (feed) syncSnapshots(ctx, feed, stored);
  return { changed: stored, feed };
}

/**
 * Bring bound and pending goal snapshots up to the feed's version (never backwards). Also when this read changed
 * nothing: a session shared while another process was reading the goals has its copy from before that read, and no
 * directive told it of the new version, since it was not shared when that was launched.
 */
function syncSnapshots(ctx: Ctx, feed: FeedFile, changed: boolean): void {
  const byId = new Map(feed.goals.map((g) => [g.id, g]));
  const touched = new Set<string>();
  const shares = ctx.db.prepare("SELECT local_id, binding_goal, goal_json FROM shares WHERE workspace_id=? AND binding_goal IS NOT NULL").all(feed.workspace_id) as {
    local_id: string;
    binding_goal: string;
    goal_json: string | null;
  }[];
  for (const s of shares) {
    const g = byId.get(s.binding_goal);
    const cur = s.goal_json ? JSON.parse(s.goal_json) : null;
    if (g && (!cur || g.version > cur.version)) {
      ctx.db.prepare("UPDATE shares SET goal_json=? WHERE local_id=?").run(JSON.stringify(snapshot(g)), s.local_id);
      touched.add(s.local_id);
    }
  }
  const pend = ctx.db
    .prepare("SELECT p.local_id, p.goal_id, p.goal_json FROM pending_bindings p JOIN shares s ON s.local_id=p.local_id WHERE s.workspace_id=? AND p.goal_id IS NOT NULL")
    .all(feed.workspace_id) as { local_id: string; goal_id: string; goal_json: string | null }[];
  for (const p of pend) {
    const g = byId.get(p.goal_id);
    const cur = p.goal_json ? JSON.parse(p.goal_json) : null;
    if (g && (!cur || g.version > cur.version)) {
      ctx.db.prepare("UPDATE pending_bindings SET goal_json=? WHERE local_id=?").run(JSON.stringify(snapshot(g)), p.local_id);
      touched.add(p.local_id);
    }
  }
  // Every shared session in this workspace re-reads its parents and dependencies from the new feed.
  const all = changed ? (ctx.db.prepare("SELECT local_id FROM shares WHERE workspace_id=?").all(feed.workspace_id) as { local_id: string }[]) : [];
  for (const s of all) touched.add(s.local_id);
  for (const lid of touched) renderHot(ctx, lid);
}

/** Resolve a workspace by id or case-insensitive name from the cached /me. */
export function resolveWorkspace(home: string, ref: string | null | undefined): { id: string; name: string } | null {
  const me = loadMe(home);
  if (!me) return null;
  const wsList = me.workspaces || [];
  if (!ref) {
    const def = me.default_workspace ? wsList.find((w) => w.id === me.default_workspace) : wsList.length === 1 ? wsList[0] : null;
    return def ? { id: def.id, name: def.name } : null;
  }
  const exact = wsList.find((w) => w.id === ref) || wsList.find((w) => w.name.toLowerCase() === ref.toLowerCase());
  return exact ? { id: exact.id, name: exact.name } : null;
}

export class GoalRefError extends Error {}

/** The goal `ref` names: by id, or by a case-insensitive title or the start of one, when only one goal has it. Null when
 *  none does. */
export function findGoal(feed: FeedFile | null, ref: string): Goal | null {
  const goals = feed?.goals || [];
  const byId = goals.find((g) => g.id === ref);
  if (byId) return byId;
  const q = ref.trim().toLowerCase();
  const exact = goals.filter((g) => g.title.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const prefix = goals.filter((g) => g.title.toLowerCase().startsWith(q));
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) {
    const some = prefix.slice(0, 5).map((g) => `"${clean(g.title, 80)}" (${g.id})`);
    throw new GoalRefError(`"${ref}" matches ${prefix.length} goals: ${some.join(", ")}${prefix.length > some.length ? ", and more" : ""}. Use the id of the one you mean`);
  }
  return null;
}

export function resolveGoal(feed: FeedFile | null, ref: string): Goal {
  const goal = findGoal(feed, ref);
  if (!goal) throw new GoalRefError(`no goal matches "${ref}" among the goals saved on this computer; \`align goals\` reads them again`);
  return goal;
}

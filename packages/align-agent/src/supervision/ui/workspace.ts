// What the Align home of this computer (~/.align, next to the supervision home) knows that Mission Control shows: which
// coding apps run Align's hooks, whether they run in a session, the server the computer is signed in to, and the goal a
// shared session works toward with the version Align delivered to it. It reads files of that home and of the coding
// apps, writes none, and nothing it reads leaves the computer. `env` is the Align home's own environment (ALIGN_HOME is that home).
import fs from "node:fs";
import path from "node:path";
import { detectAllHarnesses, resolveHarnessPaths } from "../../adapters/registry.ts";
import { loadCredentials } from "../../api.ts";
import { liveGoalId } from "../../hooks/siblings.ts";
import { inspectHooksReadOnly } from "../../local-topology.ts";
import { resolvePaths } from "../../paths.ts";
import { readJson } from "../../shared/fsx.ts";
import { layout, localId } from "../../shared/layout.ts";
import type { Harness, HotState, InjectedState, MeFile } from "../../shared/types.ts";
import { harnessLabel } from "../engine/human-voice.ts";

/** Coding apps found on this computer, by name: those that run Align's hooks, and those that do not. */
export interface HookedApps { hooked: string[]; unhooked: string[] }

/** The goal a shared session works toward, as Align's hooks have it. */
export interface SessionGoal {
  id: string;
  title: string;
  /** The version Align delivered to the session; null when none was delivered yet. */
  version: number | null;
  /** The version in force. */
  current: number;
  /** The goal's page on the paired server; null when this computer is not signed in. */
  url: string | null;
}

export interface UiWorkspace {
  apps(): HookedApps;
  planUrl(): string | null;
  goalOf(harness: string, session_id: string, now: number): SessionGoal | null;
  /** A hook of this session reached the service. */
  sawHook(session_id: string): void;
  /** Whether Align's hooks run in a session: one reached the service since it started, or left the session's file in the Align home. */
  hooksRun(harness: string, session_id: string): boolean;
}

/**
 * Whether a pause can stop a session: Align's hooks run in it. Of any other session Align only reads the log. The ledger
 * alone does not tell: `watcher` is its word for a log, and for an app whose hooks report no results (Codex). Without a
 * reader nothing is known, and the answer is yes.
 */
export function pauseStops(workspace: UiWorkspace | null | undefined, s: { session_id: string; harness: string; capture_tier: string }): boolean {
  return !workspace || s.capture_tier === "native" || s.capture_tier === "manifest" || workspace.hooksRun(s.harness, s.session_id);
}

/** What a pause leaves at work: `n` sessions a pause cannot stop (pauseStops). */
export const goesOnText = (who: string, n: number): string => `${who} ${n === 1 ? "goes on: Align only reads its log and cannot stop it" : "go on: Align only reads their logs and cannot stop them"}.`;

/** Which of the coding apps on this computer run Align's hooks. `supervisionHome`: whose own hooks count too. */
export function hookedApps(env: NodeJS.ProcessEnv, supervisionHome: string | null): HookedApps {
  const found = detectAllHarnesses(resolveHarnessPaths(resolvePaths(env), env), env);
  const h = inspectHooksReadOnly(env);
  // `align supervise install` writes these two apps' hooks itself when `align install` did not.
  const own = supervisionHome ? readJson<{ antigravity?: unknown; opencode?: unknown }>(path.join(supervisionHome, "supervise-install.json")) : null;
  const has: Record<Harness, boolean> = {
    "claude-code": h.claude !== "not installed", codex: h.codex !== "not installed", cursor: h.cursor !== "not installed",
    "gemini-cli": h.gemini !== "not installed", antigravity: h.antigravity !== "not installed" || own?.antigravity === true,
    opencode: h.opencode !== "not installed" || own?.opencode === true,
  };
  const names = (hooked: boolean) => (Object.keys(has) as Harness[]).filter((a) => has[a] === hooked && (hooked || found[a].installed)).map(harnessLabel);
  return { hooked: names(true), unhooked: names(false) };
}

/** "Claude Code, Codex and Cursor". */
export function listed(names: readonly string[], last = "and"): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${last} ${names.at(-1)}`;
}

/** What Align cannot do in an app that does not run its hooks. */
export const NO_HOOKS_TEXT = "Align only reads their logs: it cannot pause an agent, hold a send or give it your team's plan.";

/** Said while no coding app here runs Align's hooks: what does not work, and the command that installs them. */
export function hooksMissingText(apps: HookedApps): string | null {
  if (apps.hooked.length) return null;
  const who = apps.unhooked.length ? `${listed(apps.unhooked)} ${apps.unhooked.length === 1 ? "does" : "do"} not run Align's hooks yet` : "No coding app here runs Align's hooks yet";
  return `${who}, so ${NO_HOOKS_TEXT} Install the hooks with \`align install\`, then start a new session.`;
}

/** The address of a page on the server this computer is signed in to: http or https, without a user name in it. */
function pageOn(server: unknown, ...parts: string[]): string | null {
  try {
    const u = new URL(String(server));
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    return [u.origin, "app", ...parts.map(encodeURIComponent)].join("/");
  } catch {
    return null;
  }
}

/** How long an answer about the set-up is used before its files are read again. */
const KEEP_MS = 5_000;
const FILES_MAX = 400;

export function workspaceReader(env: NodeJS.ProcessEnv, supervisionHome: string, clock: () => number = Date.now): UiWorkspace {
  const home = resolvePaths(env).alignHome;
  const kept = <T>(read: () => T): (() => T) => {
    let last: { at: number; value: T } | null = null;
    return () => {
      const now = clock();
      if (!last || now < last.at || now - last.at >= KEEP_MS) last = { at: now, value: read() };
      return last.value;
    };
  };
  const hooked = new Set<string>();
  // A session's two files are read again only when they changed: the state is built every second or two.
  const files = new Map<string, { mark: string; value: unknown }>();
  const file = <T>(at: string): T | null => {
    const s = fs.statSync(at, { throwIfNoEntry: false });
    if (!s) return null;
    const mark = `${s.mtimeMs}:${s.size}:${s.ino}`;
    const had = files.get(at);
    if (had?.mark === mark) return had.value as T | null;
    const value = readJson<T>(at);
    if (files.size >= FILES_MAX) files.clear();
    files.set(at, { mark, value });
    return value;
  };
  const server = kept(() => {
    const c = loadCredentials(home);
    return c && !c.signed_out && c.refresh_token ? c.server_url : null;
  });
  const planUrl = kept(() => {
    const at = server();
    if (!at) return null;
    const me = readJson<MeFile>(layout.me(home));
    const ws = me?.workspaces?.some((w) => w.id === me.default_workspace) ? me.default_workspace : me?.workspaces?.length === 1 ? me.workspaces[0].id : null;
    return ws ? pageOn(at, "w", ws) : pageOn(at);
  });
  return {
    apps: kept(() => hookedApps(env, supervisionHome)),
    planUrl,
    sawHook: (session_id) => void hooked.add(session_id),
    hooksRun(harness, session_id) {
      const lid = localId(harness as Harness, session_id);
      return hooked.has(session_id) || fs.existsSync(layout.hot(home, lid)) || fs.existsSync(layout.privateMark(home, lid));
    },
    goalOf(harness, session_id, now) {
      const lid = localId(harness as Harness, session_id);
      const hot = file<HotState>(layout.hot(home, lid));
      if (hot?.share?.state !== "shared") return null;
      const told = file<InjectedState>(layout.injected(home, lid));
      const id = liveGoalId(hot, told, now);
      const goal = hot.goal?.id === id ? hot.goal : told?.opened_epoch?.goal;
      if (!id || !goal || goal.id !== id) return null;
      const at = server();
      return {
        id, title: goal.title, current: goal.version, version: told?.goal_id === id ? (told.goal_version ?? null) : null,
        url: at ? pageOn(at, "w", hot.share.workspace_id, "goals", id) : null,
      };
    },
  };
}

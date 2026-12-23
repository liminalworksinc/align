// What a command can name: the workspaces this computer can use and the goals its sessions can work toward, for a person
// who left one out or mistyped it, and for the next step that `align login` and `align install` end with. The lists are
// the ones saved on this computer, which the command has read from the server just before when it could.
import { HttpError, loadCredentials, signedIn, SignedOut } from "../api.ts";
import type { Ctx } from "../context.ts";
import { loadFeed, loadMe } from "../goals.ts";
import { clean, nameInCommand } from "../shared/envelope.ts";
import { readRules } from "../shared/rules.ts";

interface Named {
  id: string;
  name: string;
}

const SHOWN = 5;

/** How long a command that has a saved list to fall back on waits for the server. */
export const ASK_MS = 3_000;

export const SIGNED_OUT = "this computer is signed out of Align (`align login` connects it)";

/** Why the server's answer is not there, in the person's words. */
export function unreadWords(e: Error): string {
  if (e instanceof SignedOut) return SIGNED_OUT;
  if (e instanceof HttpError) return `the Align server answered ${e.message}`;
  return /budget expired|lock busy/.test(e.message) ? "the Align server did not answer in time" : e.message;
}

/** How alike two names are, from 0 to 1, by the letter pairs they share. */
function alike(a: string, b: string): number {
  const pairs = (s: string) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.toLowerCase().slice(i, i + 2)));
  const [x, y] = [pairs(a), pairs(b)];
  return x.size + y.size ? (2 * [...x].filter((p) => y.has(p)).length) / (x.size + y.size) : 0;
}

/** How a command names one of `all`: by its id also when another has the same name. */
function arg(x: Named, all: Named[]): string {
  const same = (o: Named) => o.name.trim().toLowerCase() === x.name.trim().toLowerCase();
  return all.filter(same).length === 1 ? nameInCommand(x) : x.id;
}

/** `why`, the closest five of `all`, and `command` with the closest of them. */
function choose(why: string, ref: string | undefined, heading: string, all: Named[], command: (word: string) => string): string {
  const near = all.map((x) => ({ x, like: ref ? alike(ref, x.name) : 0 })).sort((a, b) => b.like - a.like).map(({ x }) => x);
  const word = (x: Named) => arg(x, all);
  const lines = near.slice(0, SHOWN).map((x) => `  ${word(x)}${word(x) === x.id ? ` ${clean(x.name, 80)}` : ""}`);
  const more = all.length > SHOWN ? [`  and ${all.length - SHOWN} more`] : [];
  return [`${why} ${heading}`, ...lines, ...more, `For example: ${command(word(near[0]))}`].join("\n");
}

const workspaces = (ctx: Ctx): Named[] => loadMe(ctx.home)?.workspaces ?? [];

/** The active goals of a workspace this person's sessions can work toward, newest first. */
const goals = (ctx: Ctx, wsId: string): Named[] =>
  (loadFeed(ctx.home, wsId)?.goals ?? [])
    .filter((g) => g.bindable && g.status === "active")
    .map((g) => ({ id: g.id, name: g.title }))
    .reverse();

/** For a workspace that was left out or not found. */
export function whichWorkspace(ctx: Ctx, ref: string | undefined, command = (word: string) => `--workspace ${word}`): string {
  const why = !ref ? "say which workspace." : `unknown workspace "${ref}".`;
  const all = workspaces(ctx);
  return all.length ? choose(why, ref, "This computer can use:", all, command) : `${why} This computer can use none yet.`;
}

/** For a goal that was left out or not found in `ws`. */
export function whichGoal(ctx: Ctx, ws: Named, ref: string | undefined, command = (word: string) => `--goal ${word}`): string {
  const place = clean(ws.name, 80);
  const why = !ref ? `say which goal in ${place} the sessions work toward.` : `no goal matches "${ref}" in ${place}.`;
  const all = goals(ctx, ws.id);
  return all.length ? choose(why, ref, "You can choose:", all, command) : `${why} You and your teams have no active goal in ${place} yet. Set one in the web app, or use --goal none.`;
}

/** The command that shares the folder a person is in, filled in. */
export const shareCommand = (ctx: Ctx, ws: Named, goalWord: string): string => `align share --dir --workspace ${arg(ws, workspaces(ctx))} --goal ${goalWord}`;

/** What is left before an agent gets anything, once the hooks are in. Nothing when a folder is shared already. */
export function nextShare(ctx: Ctx): string[] {
  if (!signedIn(ctx.home)) return ["Next: connect this computer to Align with `align login --server <address>`, the address your browser shows for Align."];
  if (readRules(ctx.home).length) return [];
  const until = "Until a folder is shared, your agents get nothing from Align.";
  for (const ws of workspaces(ctx)) {
    const all = goals(ctx, ws.id);
    if (all.length) return ["Next, in the folder of a project you work on:", `  ${shareCommand(ctx, ws, arg(all[0], all))}`, `It shows what is sent, then asks. ${until}`];
  }
  const server = (loadCredentials(ctx.home)?.server_url || ctx.config.server_url).replace(/\/$/, "");
  return [`Next: set a goal at ${server}/app, then share a project folder toward it with \`align share --dir\`. ${until}`];
}

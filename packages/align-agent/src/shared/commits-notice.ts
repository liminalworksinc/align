// Whether the person accepted the notice about commits (LIM-2510), kept on this machine for each workspace. Until they
// do, nothing about a commit is recorded for a stamp, not even here. Hook-safe: no process, no database.
import path from "node:path";
import { readJson, writeJsonAtomic } from "./fsx.ts";
import { layout } from "./layout.ts";
import type { MeFile } from "./types.ts";

/** Goes up when a later notice describes something more: an answer to an earlier one doesn't cover it. */
export const COMMITS_NOTICE = 1;

export const COMMITS_PREVIEW =
  "For each commit the session makes: its ID (SHA), a fingerprint of the change (git patch id, which Align stores only in a keyed form), the goal version the agent had in context, the model and the time. A commit ID can show who wrote the commit to anyone with access to the code.";

interface Answer { notice: number; yes: boolean; at: string; user: string }
interface AnswersFile { v: 1; workspaces: Record<string, Answer> }

const file = (home: string): string => path.join(home, "commits-notice.json");
const user = (home: string): string | null => readJson<MeFile>(layout.me(home))?.user?.id ?? null;

/** The signed-in person's answer for one workspace, or null when they have not answered this notice. Another person's
 *  answer on the same machine is not theirs. */
function answer(home: string, ws: string): Answer | null {
  const a = readJson<AnswersFile>(file(home))?.workspaces?.[ws];
  return a && a.notice >= COMMITS_NOTICE && a.user === user(home) && Number.isFinite(Date.parse(a.at)) ? a : null;
}

/** When the person accepted (ms): only commits made after it count. Null: not accepted, so nothing is recorded. */
export function commitsAccepted(home: string, ws: string): number | null {
  const a = answer(home, ws);
  return a?.yes ? Date.parse(a.at) : null;
}

/** The person said no, which is not the same as having no answer to read (signed out, or someone else signed in). */
export const commitsDeclined = (home: string, ws: string): boolean => answer(home, ws)?.yes === false;

/** Someone is signed in here and has not answered this notice. With no one signed in there is nobody to ask. */
export const commitsUnanswered = (home: string, ws: string): boolean => user(home) !== null && !answer(home, ws);

/** Keep the person's answer. The caller has made sure a person gave it. False when no one is signed in here. */
export function answerCommits(home: string, ws: string, yes: boolean): boolean {
  const who = user(home);
  if (!who) return false;
  if (answer(home, ws)?.yes === yes) return true; // an earlier yes keeps its time
  const all = readJson<AnswersFile>(file(home))?.workspaces ?? {};
  writeJsonAtomic(file(home), { v: 1, workspaces: { ...all, [ws]: { notice: COMMITS_NOTICE, yes, at: new Date().toISOString(), user: who } } } satisfies AnswersFile);
  return true;
}

/** What a share preview says about commits. `person`: whether the one who confirms it is a person, so that counts as
 *  accepting; an agent's confirmation never does. */
export function commitsLine(home: string, ws: string, workspace: string, person: boolean): string {
  if (commitsAccepted(home, ws) !== null) return `${COMMITS_PREVIEW} You accepted this for ${workspace}.`;
  if (commitsDeclined(home, ws)) return `Nothing about commits is recorded, as you chose for ${workspace}. \`align data-sharing commits on\` changes that.`;
  return `${COMMITS_PREVIEW} ${person
    ? `Confirming accepts this for everything this computer shares with ${workspace}, from now on. To share without it, type \`::align commits no\` or run \`align data-sharing commits off\` first.`
    : "None of this is recorded until a person accepts it with `align data-sharing commits on`."}`;
}

/** One line at a session's start, for the developer only. */
export const COMMITS_ASK = "Align: commits can now be recorded with the goal version the agent had in context. Nothing is recorded unless you accept. Type `::align commits` to read the notice.";
export const COMMITS_LIMITS = "Only commits made after you accept count. This never includes a commit message, path, branch or code.";
export const COMMITS_ON = "Commits made from now on are recorded for what this computer shares with";
export const COMMITS_OFF = "Nothing about commits is recorded for what this computer shares with";

// Whether the person accepted the notice about commits (LIM-2510), kept on this machine for each workspace. Until they
// do, nothing about a commit is recorded for a stamp, not even here. Hook-safe: no process, no database.
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJsonAtomic } from "./fsx.ts";
import { layout } from "./layout.ts";
import type { MeFile } from "./types.ts";

/** Goes up when a later notice describes something more: an answer to an earlier one doesn't cover it. */
export const COMMITS_NOTICE = 1;

export const COMMITS_PREVIEW =
  "For each commit the session makes: its ID (SHA), a fingerprint of the change (git patch id, which Align stores only in a keyed form), the goal version the agent had in context, the model and the time. A commit ID can show who wrote the commit to anyone with access to the code. People who can read the goal can look up a commit and see which goal version it was made under; the model and coding tool show only to people who can see the goal's activity.";

/** `was_on`: someone accepted here before, so records may have been sent. It outlives a later no. */
interface Answer { notice: number; yes: boolean; at: string; user: string; was_on?: true }
interface Shown { notice: number; at: string; user: string }
interface AnswersFile { v: 1; workspaces: Record<string, Answer>; shown?: Record<string, Shown> }

/** How long after reading the notice in a session a typed yes still answers it, as for a share preview. */
const SHOWN_MS = 10 * 60_000;

const file = (home: string): string => path.join(home, "commits-notice.json");

/** One writer at a time, so an answer is never overwritten by a write that read the file before it. Held only for a
 *  read and a write. A lock left by a process that died is taken over after a moment, so an answer is never lost. */
function locked(home: string, write: () => void): void {
  const dir = `${file(home)}.lock`;
  for (const until = Date.now() + 2_000; ; ) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break;
      if (Date.now() > until) {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    write();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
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

/** Whether a commit whose call was seen at `at` counts: after the person accepted, not before or while they were asked. */
export function commitCounts(home: string, ws: string, at: string): boolean {
  const since = commitsAccepted(home, ws);
  return since !== null && Date.parse(at) > since;
}

/** The person said no, which is not the same as having no answer to read (signed out, or someone else signed in). */
export const commitsDeclined = (home: string, ws: string): boolean => answer(home, ws)?.yes === false;

/** Someone is signed in here and has not answered this notice. With no one signed in there is nobody to ask. */
export const commitsUnanswered = (home: string, ws: string): boolean => user(home) !== null && !answer(home, ws);

/** Whether recording was ever on for this workspace on this computer, whoever turned it on. */
export function commitsEverOn(home: string, ws: string): boolean {
  const a = readJson<AnswersFile>(file(home))?.workspaces?.[ws];
  return !!a && (a.yes || a.was_on === true);
}

/** Keep the person's answer. The caller has made sure a person gave it. False when no one is signed in here. */
export function answerCommits(home: string, ws: string, yes: boolean): boolean {
  const who = user(home);
  if (!who) return false;
  locked(home, () => {
    if (answer(home, ws)?.yes === yes) return; // an earlier yes keeps its time
    const all = readJson<AnswersFile>(file(home));
    const { [ws]: _read, ...shown } = all?.shown ?? {};
    const wasOn = commitsEverOn(home, ws);
    writeJsonAtomic(file(home), {
      v: 1,
      workspaces: { ...all?.workspaces, [ws]: { notice: COMMITS_NOTICE, yes, at: new Date().toISOString(), user: who, ...(wasOn ? { was_on: true as const } : {}) } },
      ...(Object.keys(shown).length ? { shown } : {}),
    } satisfies AnswersFile);
  });
  return true;
}

/** The notice was just put in front of the signed-in person in a session. */
export function noteCommitsShown(home: string, ws: string): void {
  const who = user(home);
  if (!who) return;
  locked(home, () => {
    const all = readJson<AnswersFile>(file(home));
    writeJsonAtomic(file(home), { v: 1, workspaces: all?.workspaces ?? {}, shown: { ...all?.shown, [ws]: { notice: COMMITS_NOTICE, at: new Date().toISOString(), user: who } } } satisfies AnswersFile);
  });
}

/** Whether a typed yes answers a notice this person has just seen. */
export function commitsJustShown(home: string, ws: string): boolean {
  const s = readJson<AnswersFile>(file(home))?.shown?.[ws];
  const age = s ? Date.now() - Date.parse(s.at) : NaN;
  return !!s && s.notice === COMMITS_NOTICE && s.user === user(home) && age >= 0 && age < SHOWN_MS;
}

/** A coding agent run by a program, not a person typing: `claude -p` and the Agent SDK set this for their hooks,
 *  whatever the shell that started them had. */
export const runByProgram = (env: NodeJS.ProcessEnv = process.env): boolean => /^sdk/.test(env.CLAUDE_CODE_ENTRYPOINT ?? "");

/** What a share preview says about commits. Confirming a share never answers the notice (founder decision of
 *  2026-12-17): `asked` is true when a person confirming it is then asked on its own, in the terminal or in chat. */
export function commitsLine(home: string, ws: string, workspace: string, asked: boolean): string {
  if (commitsAccepted(home, ws) !== null) return `${COMMITS_PREVIEW} You accepted this for ${workspace}.`;
  if (commitsDeclined(home, ws)) return `Nothing about commits is recorded, as you chose for ${workspace}. \`align data-sharing commits on\` changes that.`;
  return `${COMMITS_PREVIEW} ${asked
    ? `Confirming the share doesn't turn this on: Align asks you about it separately afterwards, and your answer doesn't change the share.`
    : "None of this is recorded until a person accepts it with `align data-sharing commits on`."}`;
}

/** The question asked on its own once a person's share is confirmed: it covers more than this share. */
export const commitsQuestion = (workspace: string): string =>
  `Also record commits for everything this computer shares with ${workspace}, including sessions and folders shared before? Your answer doesn't change the share.`;

/** One line at a session's start, for the developer only. */
export const COMMITS_ASK = "Align: commits can now be recorded with the goal version the agent had in context. Nothing is recorded unless you accept. Type `::align commits` to read the notice.";
export const COMMITS_LIMITS = "Only commits made after you accept count. This never includes a commit message, path, branch or code.";
export const COMMITS_ON = "Commits made from now on are recorded for what this computer shares with";
export const COMMITS_OFF = "Nothing about commits is recorded for what this computer shares with";
const COMMITS_KEPT = "Records already sent stay until 13 months after their session ends, or until you delete its shared history with `align delete-history <session>`.";
/** " Records already sent…", or nothing when recording was never on here, since then there are none. */
export const commitsKept = (home: string, ws: string): string => (commitsEverOn(home, ws) ? ` ${COMMITS_KEPT}` : "");

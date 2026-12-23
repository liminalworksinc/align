import type { GitInfo } from "./anchors.ts";
import type { GoalSnapshot, Limit } from "./types.ts";
import type { EpochOrigin } from "./epoch-origin.ts";

/** Hook state for the turn that actually received the goal, including a binding that has yet to sync. */
export interface AnalysisTurn {
  root: string;
  at: string;
  transcript: string | null;
  endOffset?: number;
  cwd: string | null;
  git?: GitInfo | null;
  binding: {
    workspace: string;
    key: string;
    epoch: string;
    origin: EpochOrigin | null;
    goal: GoalSnapshot;
  } | null;
}

/** Declaration for work using a decision model. It must pass the same consent gate before it receives input. */
export interface AnalysisExtension {
  kind: "model_check" | "goal_suggestion";
  tier: 3;
  recipient: "session" | "provider";
}

export type Evidence = "wording" | "example" | "tool" | "file" | "git" | "model";
export const EVIDENCE_WORDS: Record<Evidence, string> = {
  wording: "The reply stated an action that may cross this limit.",
  example: "The reply matched the crossing example.",
  tool: "A tool confirmed a change to a path covered by this limit.",
  file: "A file change matched a path covered by this limit.",
  model: "A model flagged the final reply.",
  git: "A change seen in Git matched a path covered by this limit.",
};

export interface AnalysisNotice {
  id: string;
  root: string;
  version: number;
  title: string;
  limit: Pick<Limit, "id" | "text" | "type">;
  digest: string;
  repeat?: string;
  evidence: Evidence;
  /** The question to the goal's owner that covers this finding, once the server accepted it. */
  question?: string;
}

export interface DriftFeedback {
  kind: "wrong" | "missed";
  root: string;
  version: number | null;
  finding: string | null;
  digest?: string;
  at: string;
}

export const RESULTS_PREVIEW = "Derived findings stay on this machine with hosted Align. A local Align server can receive them only if you turn sharing on in your browser. Model checks and excerpts require separate consent. Run `align data-sharing` to review it.";

/** What goes up about files with work signals on or off, and which files count as the agent's (`src/activity.ts`). */
const FILES_SENT =
  "for each file the agent changes or claims, Align receives the time and hashes of the repository and the file's path. A file counts when one of the agent's tools changed it, or when it changed while one of the agent's turns was running, so a file you change at that moment counts too. These are plain hashes, because computers in the workspace must get the same value to match files. Someone who can read the workspace's activity and guesses a repository and a path can check the guess.";

export function signalsPreview(enabled: boolean): string {
  return enabled
    ? `Work signals ON: ${FILES_SENT} Repo-relative paths of those files, commit subjects if you also accept the notice about commits, task labels and the branch name, plus claim labels, go to Align and people who can read the goal, once you also press 'Share file names' for the session in your browser and if the workspace allows it. Run \`align data-sharing signals <session> off\` to turn it off for a session.`
    : `Work signals OFF: ${FILES_SENT} Add --signals to share paths and labels with people who can read the goal.`;
}

// Person check for Mission Control commands (D28). A command that only a person may run (it loosens what agents can
// do) calls requirePersonFor before it changes anything. The check is agentMayRead's: both ends of the command are a
// terminal and no agent shell marker is set. It is the same check and wording as the v3 commands (v3/cli.ts
// requirePerson), not needPerson's "turned on" wording, which is wrong for approvals and removals.
//
// A terminal alone is not proof of a person: an agent can run the CLI under a pseudo-terminal. From PR 3 on, relaxing
// commands also need a signed confirmation (D34); this module is the first gate, not the last.
import { agentMayRead } from "../hooks/siblings.ts";

/** A Mission Control command that cannot go on: the message, one next step (hint), and the exit code. */
export class McStop extends Error {
  readonly code: number;
  readonly hint: string;
  constructor(message: string, code = 1, hint = "") {
    super(message);
    this.name = "McStop";
    this.code = code;
    this.hint = hint;
  }
}

export const PERSON_ONLY_HINT = "Run this command yourself in a terminal; an agent can't run it.";

/** The sentence a refused command prints, for example "align mission enable can only be run by ...". */
export function personOnlyText(what: string): string {
  return `${what} can only be run by a person in their own terminal.`;
}

/**
 * Whether a person, not an agent, is running this command: override when given (tests and callers that already know),
 * else both stdin and stdout are a terminal and env has no agent shell marker.
 */
export function personPresentIn(env: NodeJS.ProcessEnv, override?: boolean): boolean {
  if (override !== undefined) return override;
  return !agentMayRead(!!process.stdout.isTTY && !!process.stdin.isTTY, env);
}

/** Throw McStop (exit 1, the person-only text and hint) unless a person is running this command. */
export function requirePersonFor(what: string, env: NodeJS.ProcessEnv, override?: boolean): void {
  if (!personPresentIn(env, override)) throw new McStop(personOnlyText(what), 1, PERSON_ONLY_HINT);
}

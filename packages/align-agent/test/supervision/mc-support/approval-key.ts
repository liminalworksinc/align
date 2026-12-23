// TEST SUPPORT. Mission Control approval keys in a temporary supervision home (D32: <home>/approvals). The terminal
// helper here is the real software key helper (v3/tty-helper.ts) driven by a scripted terminal instead of /dev/tty, so
// a key with or without a passphrase is created exactly as a person at a Linux terminal would create it. Every home,
// passphrase and answer here is SYNTHETIC. Nothing reads or writes the real home.
import path from "node:path";
import { approvalsHome } from "../../../src/supervision/engine/confirm.ts";
import { SOFTWARE_KEY_FILENAME, ttySoftwareHelper, type TtySession } from "../../../src/supervision/v3/tty-helper.ts";
import type { HelperPort } from "../../../src/supervision/v3/types.ts";

/** The code the scripted terminal is shown and types back. */
export const TERMINAL_CODE = "BCD-FGH";

/** A terminal that answers every window with "always <code>" (or the given lines) and records what was shown. */
function scriptedTerminal(lines: readonly string[], written: string[]): TtySession {
  const queue = [...lines];
  return {
    isTTY: true,
    write: (text: string) => void written.push(text),
    async readLine(options?: { readonly signal?: AbortSignal }): Promise<string | null> {
      if (options?.signal?.aborted) return null;
      return queue.length ? queue.shift()! : null;
    },
    close() {},
  };
}

export interface TerminalKeyHelper extends HelperPort {
  /** Everything every window wrote to its terminal. */
  readonly written: string[];
  /** How many windows were opened. */
  readonly opened: () => number;
}

/**
 * The software key helper for the approvals folder of `supervisionHome`, answering each window at a scripted terminal.
 * passphrase null sets up (and uses) a key stored without a passphrase; a string encrypts it with that passphrase.
 * Its environment holds no agent marker, so it works when the test itself runs inside an agent's shell.
 */
export function terminalKeyHelper(supervisionHome: string, o: { passphrase: string | null; now: () => number }): TerminalKeyHelper {
  const written: string[] = [];
  let opened = 0;
  const helper = ttySoftwareHelper({
    keyPath: path.join(approvalsHome(supervisionHome), "confirm", SOFTWARE_KEY_FILENAME),
    now: o.now,
    env: { PATH: process.env.PATH, HOME: supervisionHome },
    openTty: () => {
      opened += 1;
      return scriptedTerminal([`always ${TERMINAL_CODE}`], written);
    },
    generateCode: () => TERMINAL_CODE,
    allowUnencrypted: o.passphrase === null,
    ...(o.passphrase === null ? {} : { passphraseProvider: () => o.passphrase }),
  });
  return { enroll: (c) => helper.enroll(c), decide: (c) => helper.decide(c), written, opened: () => opened };
}

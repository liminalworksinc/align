// Names as people say them, for text a person reads.
import { harnessLabel as mailboxHarnessLabel } from "./mailbox.ts";

/** A harness id as people say it ("claude-code" is "Claude Code"): the one label table, engine/mailbox.ts. */
export function harnessLabel(id: string): string {
  return mailboxHarnessLabel(id);
}

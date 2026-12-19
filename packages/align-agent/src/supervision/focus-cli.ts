// `align focus list | set <focus key> <percent> | clear <focus key>`: the share of priced spend a person aims to put on
// each focus key. align audit --spend compares the FOCUS shares against these targets and prints a drift line for each key
// that has one. Anyone may run it: targets are display only and loosen nothing.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home). `list` opens the ledger
// read-only and never upgrades it; `set` and `clear` open it with openDb, which upgrades an older ledger in place, and
// write fleet_state.focus_targets_json through setFocusTargets. A missing ledger is never created: `list` says no
// targets are set (exit 0), `set` and `clear` exit 1.
import fs from "node:fs";
import path from "node:path";
import { openDb, openDbReadOnly, tx } from "./db/open.ts";
import {
  FOCUS_MATCH_MAX, FOCUS_TARGETS_TOO_HIGH, foldDashes, printableKey, readFocusTargets, safeLabel, setFocusTargets, type FocusTarget,
} from "./engine/attribution.ts";
import { layout } from "./paths.ts";

export interface FocusIo {
  out(text: string): void;
  err(text: string): void;
}

export interface FocusDeps {
  /** Default: process.stdout and process.stderr. */
  io?: FocusIo;
  /** Clock for fleet_state.updated_at (default Date.now). */
  now?: () => number;
}

export const FOCUS_USAGE = `usage: align focus list | set <focus key> <percent> | clear <focus key>

  list                         show your focus targets and what they add up to
  set <focus key> <percent>    aim for this share of priced spend on one focus key (a whole number from 1 to 100)
  clear <focus key>            remove the target for one focus key

A focus key is a name align audit --spend prints under FOCUS, for example code/repo-a or temp/verifier (at most ${FOCUS_MATCH_MAX}
characters; quote it when it has spaces). All targets together add up to at most 100%. align audit --spend shows how far each
key's share is from its target. Targets are display only.
`;

const defaultIo: FocusIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };

class Usage extends Error {}

const pct = (n: number): string => `${n}%`;
const total = (ts: readonly FocusTarget[]): number => ts.reduce((n, t) => n + t.share, 0);

/** The focus key as typed: one argument, trimmed, 1 to 120 characters, no control characters. */
function parseMatch(raw: string | undefined): string {
  const m = (raw ?? "").trim();
  if (!m) throw new Usage("Name a focus key, as align audit --spend prints it under FOCUS.");
  if (Array.from(m).length > FOCUS_MATCH_MAX) throw new Usage(`A focus key is at most ${FOCUS_MATCH_MAX} characters.`);
  if (/[\p{Cc}\p{Cf}]/u.test(m)) throw new Usage("A focus key cannot contain control characters.");
  return m;
}

/** "60" or "60%": a whole number from 1 to 100. */
function parsePercent(raw: string | undefined): number {
  const m = /^(\d{1,3})%?$/.exec((raw ?? "").trim());
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Usage("The percent is a whole number from 1 to 100, for example 60.");
  return n;
}

/** Every key in full (printableKey), so any line can be copied into align focus clear or set. */
function listText(targets: readonly FocusTarget[]): string {
  if (!targets.length) return "No focus targets set. Add one with align focus set <focus key> <percent>; align audit --spend lists the focus keys under FOCUS.\n";
  const labels = targets.map((t) => printableKey(t.match));
  const width = Math.max(5, ...labels.map((l) => l.length));
  const lines = targets.map((t, i) => `  ${labels[i].padEnd(width)}  ${pct(t.share).padStart(4)}`);
  return `Focus targets (share of priced spend):\n${lines.join("\n")}\n  ${"Total".padEnd(width)}  ${pct(total(targets)).padStart(4)}\n`;
}

/**
 * Run `align focus <argv>`. Returns 0 on success, 1 when the ledger is missing or a target to clear is not set, 2 on a
 * usage error (unknown subcommand, wrong argument count, a key over 120 characters, a percent outside 1 to 100, or
 * targets that would add up to more than 100%).
 */
export async function focusCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: FocusDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  const now = deps.now ?? Date.now;
  const [sub, ...args] = argv;
  if (argv.some((a) => a === "--help" || a === "-h") || sub === "help") {
    io.out(FOCUS_USAGE);
    return 0;
  }
  const lay = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined);
  try {
    if (sub === "list") {
      if (args.length) throw new Usage("align focus list takes no arguments.");
      const db = fs.existsSync(lay.db) ? openDbReadOnly(lay.db) : null;
      try {
        io.out(listText(db ? readFocusTargets(db) : []));
      } finally {
        db?.close();
      }
      return 0;
    }
    if (sub === "set" || sub === "clear") {
      if (sub === "set" && args.length !== 2) throw new Usage("align focus set takes a focus key and a percent, for example align focus set code/repo-a 60.");
      if (sub === "clear" && args.length !== 1) throw new Usage("align focus clear takes one focus key.");
      const match = parseMatch(args[0]);
      const share = sub === "set" ? parsePercent(args[1]) : 0;
      if (!fs.existsSync(lay.db)) {
        io.err(`No Align ledger yet at ${lay.db}. Start the Align background service with align supervise up (or align supervise install --start), then set focus targets.\n`);
        return 1;
      }
      const db = openDb(lay.db);
      try {
        const result = tx(db, (): { code: number; text: string } => {
          // readFocusTargets leaves out stored entries setFocusTargets would refuse, so writing this list back cannot fail
          // on an entry the person did not type. Keys compare with dashes folded, as the audit prints and matches them.
          const current = readFocusTargets(db);
          const at = current.findIndex((t) => foldDashes(t.match) === foldDashes(match));
          if (sub === "clear") {
            if (at < 0) return { code: 1, text: `No focus target named ${printableKey(match)}. align focus list shows the targets.\n` };
            const next = current.filter((_, i) => i !== at);
            setFocusTargets(db, next, now());
            return { code: 0, text: `Target cleared: ${printableKey(match)}. Targets now add up to ${pct(total(next))}.\n` };
          }
          const next = at < 0 ? [...current, { match, share }] : current.map((t, i) => (i === at ? { match, share } : t));
          if (total(next) > 100) {
            return { code: 2, text: `${FOCUS_TARGETS_TOO_HIGH}\nThey would add up to ${pct(total(next))}. Lower or clear another target first (align focus list).\n` };
          }
          setFocusTargets(db, next, now());
          return { code: 0, text: `Target set: ${printableKey(match)} ${pct(share)}. Targets now add up to ${pct(total(next))}.\n` };
        });
        if (result.code === 0) io.out(result.text);
        else io.err(result.text);
        return result.code;
      } finally {
        db.close();
      }
    }
    throw new Usage(sub ? `Unknown focus command: ${safeLabel(sub)}.` : "Name a focus command: list, set or clear.");
  } catch (err) {
    if (err instanceof Usage) {
      io.err(`${err.message}\n\n${FOCUS_USAGE}`);
      return 2;
    }
    throw err;
  }
}

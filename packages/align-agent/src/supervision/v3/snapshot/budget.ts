// Prompt-ranked, redacted file selection under byte and context budgets.
import { mostlyRedacted, redactForEgress } from "../redact.ts";
import type { LeftOutReason, RedactionReport, Selection, Snapshot, SnapshotFile } from "../types.ts";
import { wordMatcher, wordsInBytes } from "../words.ts";
import { redactedDiff } from "./diff.ts";
import { KEEP_READ_BYTES, byPath, eachBlob, git, nulList, snapshotChanges, snapshotContent, snapshotEnv } from "./git.ts";

const SCORE_BYTES = 64 * 1024 * 1024;
const DIFF_HEADING = "## Changes since the last commit";
const FILES_HEADING = "## Files";

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const endLine = (text: string): string => (text === "" || text.endsWith("\n") ? text : `${text}\n`);
const diffSection = (diff: string): string => `${DIFF_HEADING}\n${endLine(diff)}`;
const fileSection = (filePath: string, text: string): string => `=== ${filePath} ===\n${endLine(text)}`;

/** The text block sent to the model: the diff section when present, then each included file under a header line. */
export function renderSelection(selection: Selection): string {
  const sections: string[] = [];
  if (selection.diff !== null) sections.push(diffSection(selection.diff));
  if (selection.included.length > 0) {
    sections.push(`${FILES_HEADING}\n${selection.included.map((file) => fileSection(file.path, file.text)).join("")}`);
  }
  return sections.join("\n");
}

const NAME_CHAR = /[A-Za-z0-9_-]/;

/** True when `needle` appears in the prompt as a whole name, not as part of a longer one. */
function mentioned(prompt: string, needle: string): boolean {
  for (let at = prompt.indexOf(needle); at !== -1; at = prompt.indexOf(needle, at + 1)) {
    const before = at === 0 ? "" : prompt[at - 1];
    const after = prompt[at + needle.length] ?? "";
    if (!NAME_CHAR.test(before) && !NAME_CHAR.test(after)) return true;
  }
  return false;
}

function promptWords(prompt: string): Set<string> {
  const words = new Set<string>();
  for (const word of prompt.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    words.add(word);
    if (words.size >= 256) break;
  }
  return words;
}

/** Distinct prompt words found in the path or in the text. */
function wordScore(words: ReadonlySet<string>, filePath: string, inText: ReadonlySet<string> | undefined): number {
  const lowerPath = filePath.toLowerCase();
  let score = inText ? inText.size : 0;
  for (const word of words) if (!inText?.has(word) && lowerPath.includes(word)) score++;
  return score;
}

interface Ranked { readonly file: SnapshotFile; readonly tier: number; readonly score: number }

/** After this many files in a row did not fit in the allowance for unasked files, the rest are left out unread. */
const CONTEXT_MISSES = 8;

/**
 * What one request carries, in order: the diff, files named in the prompt, changed files, then the rest by how many
 * prompt words they hold. Everything is limited by `limitBytes`. Files nobody named or changed are also limited by
 * `contextBytes`, so a small change in a large repository does not send the whole budget every time.
 */
export function selectForBudget(snapshot: Snapshot, prompt: string, limitBytes: number, contextBytes = Number.POSITIVE_INFINITY): Selection {
  const limit = Number.isFinite(limitBytes) ? Math.max(0, Math.floor(limitBytes)) : 0;
  const contextLimit = Number.isNaN(contextBytes) ? 0 : Math.max(0, Math.floor(contextBytes));
  const env = snapshotEnv(snapshot);
  const leftOut: { path: string; reason: LeftOutReason }[] = snapshot.excluded.map((entry) => ({ path: entry.path, reason: entry.reason }));
  let used = 0;
  let redactions = 0;

  // Which files changed since the last commit. The snapshot found that out when it was built. One that was put
  // together from another (its files narrowed to some paths) asks git.
  const changed: ReadonlySet<string> = snapshotChanges.get(snapshot) ??
    new Set(nulList(git(snapshot.repoRoot, env, ["diff", "--name-only", "--no-renames", "-z", snapshot.baseCommit, snapshot.treeId]))
      .map((raw) => raw.toString("utf8")));
  // What was read while the snapshot was worked out is used here and not read again.
  const read = snapshotContent.get(snapshot) ?? new Map<string, Buffer>();
  snapshotContent.delete(snapshot);

  // The diff goes first and whole. One that cannot fit is dropped, never cut. A raw diff several times the budget
  // is dropped without scanning it: redaction would have to remove most of it for it to fit.
  let diff: string | null = null;
  const largest = limit * 4 + 1024 * 1024;
  const reports = new Map<string, RedactionReport>();
  const secretHeavy = new Set<string>();
  const diffResult = redactedDiff(snapshot, { maxBytes: largest, maxJudgeBytes: KEEP_READ_BYTES, read, reports, secretHeavy });
  if (diffResult && utf8Bytes(diffSection(diffResult.text)) <= limit) {
    diff = diffResult.text;
    used = utf8Bytes(diffSection(diff));
    redactions += diffResult.redactions;
  }

  const lowerPrompt = prompt.toLowerCase();
  const words = promptWords(prompt);
  const scores = new Map<string, number>();
  if (words.size > 0) {
    // Contents are searched for prompt words up to a fixed total, smallest files first. Past that, a file is ranked
    // by its path alone.
    const sized: (readonly [string, number])[] = [];
    let total = 0;
    for (const pair of [...new Map(snapshot.files.map((file) => [file.blob, file.bytes] as const))].sort((a, b) => a[1] - b[1])) {
      if (total + pair[1] > SCORE_BYTES) break;
      total += pair[1];
      sized.push(pair);
    }
    const inText = new Map<string, Set<string>>();
    const matcher = wordMatcher(words);
    // In a repository small enough, what is read here to rank the files is kept, so a file that is sent is read once.
    const keep = total <= KEEP_READ_BYTES;
    const unread: (readonly [string, number])[] = [];
    for (const pair of sized) {
      const had = read.get(pair[0]);
      if (had) inText.set(pair[0], wordsInBytes(matcher, had));
      else unread.push(pair);
    }
    eachBlob(snapshot.repoRoot, env, unread, (id, bytes) => {
      inText.set(id, wordsInBytes(matcher, bytes));
      if (keep) read.set(id, bytes);
    });
    for (const file of snapshot.files) scores.set(file.path, wordScore(words, file.path, inText.get(file.blob)));
  }
  for (const file of snapshot.files) if (secretHeavy.has(file.path)) leftOut.push({ path: file.path, reason: "mostly_redacted" });
  const ranked: Ranked[] = snapshot.files.filter((file) => !secretHeavy.has(file.path)).map((file) => {
    const lowerPath = file.path.toLowerCase();
    const base = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
    const named = mentioned(lowerPrompt, lowerPath) ? 0
      : (base.includes(".") || base.length >= 5) && mentioned(lowerPrompt, base) ? 1 : -1;
    return { file, tier: named >= 0 ? named : changed.has(file.path) ? 2 : 3, score: scores.get(file.path) ?? 0 };
  });
  ranked.sort((a, b) => a.tier - b.tier || b.score - a.score || a.file.bytes - b.file.bytes || byPath(a.file, b.file));

  const included: { path: string; text: string; redactions: number }[] = [];
  let contextUsed = 0;
  let contextMisses = 0;
  const unasked = (entry: Ranked): boolean => entry.tier === 3;
  const missedContext = (file: SnapshotFile): void => { leftOut.push({ path: file.path, reason: "not_selected" }); contextMisses++; };
  // A file that is not mostly redacted keeps at least a sixth of its bytes, so one more than six times the space
  // left cannot fit and is not read.
  const cannotFit = (entry: Ranked): LeftOutReason | null => {
    if (entry.file.bytes > 6 * (limit - used)) return "over_budget";
    if (unasked(entry) && (contextMisses >= CONTEXT_MISSES || entry.file.bytes > 6 * (contextLimit - contextUsed))) return "not_selected";
    return null;
  };
  const leaveOut = (entry: Ranked, reason: LeftOutReason): void => {
    if (reason === "not_selected") missedContext(entry.file);
    else leftOut.push({ path: entry.file.path, reason });
  };
  const consider = (entry: Ranked, bytes: Buffer): void => {
    const { file } = entry;
    const report = reports.get(file.blob) ?? redactForEgress(bytes.toString("utf8"));
    if (mostlyRedacted(report)) { leftOut.push({ path: file.path, reason: "mostly_redacted" }); return; }
    const heading = included.length === 0 ? utf8Bytes(`${FILES_HEADING}\n`) + (diff === null ? 0 : 1) : 0;
    // The file's name is sent too, so it is redacted like the text: a name that holds a token or an address loses that part.
    const shown = redactForEgress(file.path);
    const cost = heading + utf8Bytes(fileSection(shown.text, report.text));
    if (used + cost > limit) { leftOut.push({ path: file.path, reason: "over_budget" }); return; }
    if (unasked(entry)) {
      if (contextUsed + cost > contextLimit) { missedContext(file); return; }
      contextUsed += cost;
      contextMisses = 0;
    }
    included.push({ path: shown.text, text: report.text, redactions: report.count + shown.count });
    used += cost;
    redactions += report.count + shown.count;
  };
  // Files are read in small batches, in rank order. A batch of unasked files is no larger than about twice the room
  // left for them, so a large repository is not read to fill a small allowance.
  let next = 0;
  while (next < ranked.length) {
    const batch: Ranked[] = [];
    let batchBytes = 0;
    let unaskedBytes = 0;
    while (next < ranked.length && batch.length < 64 && batchBytes < 4 * 1024 * 1024) {
      const entry = ranked[next];
      const reason = cannotFit(entry);
      if (reason === null && unasked(entry) && batch.length > 0 && unaskedBytes + entry.file.bytes > 2 * (contextLimit - contextUsed) + 64 * 1024) break;
      next++;
      if (reason !== null) { leaveOut(entry, reason); continue; }
      batch.push(entry);
      batchBytes += entry.file.bytes;
      if (unasked(entry)) unaskedBytes += entry.file.bytes;
    }
    if (batch.length === 0) continue;
    const contents = new Map<string, Buffer>();
    const unread: (readonly [string, number])[] = [];
    for (const [id, bytes] of new Map(batch.map((entry) => [entry.file.blob, entry.file.bytes] as const))) {
      const had = read.get(id);
      if (had) contents.set(id, had);
      else if (!reports.has(id)) unread.push([id, bytes]);
    }
    eachBlob(snapshot.repoRoot, env, unread, (id, bytes) => { contents.set(id, Buffer.from(bytes)); });
    for (const entry of batch) {
      const reason = cannotFit(entry);
      if (reason !== null) leaveOut(entry, reason);
      else consider(entry, contents.get(entry.file.blob) ?? Buffer.alloc(0));
    }
  }

  const selection = { included: Object.freeze(included), diff, leftOut: Object.freeze(leftOut.sort(byPath)), redactions, bytes: 0 };
  selection.bytes = utf8Bytes(renderSelection(selection));
  return Object.freeze(selection);
}

// Secrets whose name heads their column or opens their row: a Markdown table, a CSV file, the rows of an INSERT and of
// a COPY. Every row is read once, so the scan stays linear.
import { labelled, rowValue } from "./beside.ts";
import { classifyKey, isQuote, type KeyInfo, type Span } from "./patterns.ts";

interface Cell { readonly s: number; readonly e: number }
interface Table {
  readonly mark: number;
  readonly heads: readonly (KeyInfo | null)[];
  /** The columns with the heading Value or Default. */
  readonly values: readonly number[];
  /** The first heading. A line that opens with it again belongs to a list of like lines and not to a table. */
  readonly first: string;
}

/** Longer lines are data or minified code. */
const LINE_MAX = 4096;
const PIPE = 124;
const TAB = 9;

/** A label in a cell: `**Password**`, `DB_PASSWORD`, `Admin password (staging):`. */
const LABEL = /^[ \t*`]{0,8}([A-Za-z][A-Za-z0-9._-]{0,64}(?: [A-Za-z0-9._-]{1,24}){0,4})[ \t*`:]{0,8}(?:\([^()]{0,40}\)[ \t*`:]{0,8})?$/;
/** The heading of the column that holds what the first cell of a row names. */
const VALUE_HEADING = /^[ \t*`]{0,8}(?:default|current|example|sample)?[ \t]?(?:value|default|example|wert|valor|valeur)[ \t*`]{0,8}$/i;

function named(cell: string): KeyInfo | null {
  const label = cell.length > 160 ? undefined : LABEL.exec(cell)?.[1];
  const info = label === undefined ? null : classifyKey(label.replaceAll(" ", "_"));
  return info?.keywordLast ? info : null;
}

/** The cells of the line [ls, le). A quoted cell of a CSV file may hold the mark, and so may an escaped one in Markdown. */
function cellsOf(text: string, ls: number, le: number, mark: number): Cell[] {
  const cells: Cell[] = [];
  let s = ls;
  let quoted = false;
  for (let i = ls; i < le; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 && mark !== PIPE) quoted = !quoted;
    else if (c === mark && !quoted && !(mark === PIPE && text.charCodeAt(i - 1) === 92)) { cells.push({ s, e: i }); s = i + 1; }
  }
  cells.push({ s, e: le });
  if (mark !== PIPE) return cells;
  // `| a | b |` opens and closes with the mark.
  if (cells.length > 1 && text.slice(s, le).trim() === "") cells.pop();
  if (cells.length > 0 && /^[+-]?[ \t]*$/.test(text.slice(cells[0].s, cells[0].e))) cells.shift();
  return cells;
}

const CSV_NAME = /^"?[A-Za-z][\w.-]{0,40}(?: [\w.-]{1,24}){0,4}"?$/;
const COPY = /^[+-]?COPY\s{1,4}[\w."]{1,128}\s{0,4}\(([^()]{1,1000})\)\s{1,4}FROM\s{1,4}stdin\b/i;

/** The table a line opens: the headings of a CSV file with a column for a password, or the columns of a COPY. */
function opened(line: string): Table | null {
  const copy = COPY.exec(line);
  if (copy !== null) return { mark: TAB, heads: copy[1].split(",").map((name) => named(name.replace(/["\s]/g, ""))), values: [], first: "" };
  const mark = /[,;\t]/.exec(line)?.[0];
  if (mark === undefined) return null;
  const names = line.replace(/^[+-]/, "").trimEnd().split(mark);
  if (!names.every((name) => CSV_NAME.test(name))) return null;
  const heads = names.map((name) => named(name.replaceAll('"', "")));
  return heads.some((info) => info?.passwordish) ? { mark: mark.charCodeAt(0), heads, values: [], first: names[0] } : null;
}

/** `| Password | ... |`, a column with the heading Password, and the same in a CSV file or a COPY. */
function detectTables(text: string, out: Span[]): void {
  const pipes = text.includes("|");
  if (!pipes && !/pass|pwd|secret/i.test(text)) return;
  let table: Table | null = null;
  let above: Cell[] = [];
  const take = (cell: Cell | undefined, info: KeyInfo): void => {
    const span = cell === undefined ? null : labelled(text, cell.s, cell.e, info);
    if (span !== null) out.push(span);
  };
  for (let ls = 0, le = 0; ls < text.length; ls = le + 1) {
    le = text.indexOf("\n", ls);
    if (le === -1) le = text.length;
    if (le - ls > LINE_MAX) { table = null; above = []; continue; }
    if (table !== null && table.mark !== PIPE) {
      const row = cellsOf(text, ls, le, table.mark);
      if (row.length === table.heads.length && text.slice(row[0].s, row[0].e).replace(/^[+-]/, "") !== table.first) {
        table.heads.forEach((info, k) => { if (info?.passwordish) take(row[k], info); });
        continue;
      }
      table = null;
    }
    const line = text.slice(ls, le);
    if (!line.includes("|")) {
      above = [];
      table = /pass|pwd|secret/i.test(line) ? opened(line) : null;
      continue;
    }
    const row = cellsOf(text, ls, le, PIPE);
    if (/^[+-]?[\s|:-]*-[\s|:-]*$/.test(line)) {
      const heads = above.map((cell) => text.slice(cell.s, cell.e));
      table = { mark: PIPE, heads: heads.map(named), values: heads.flatMap((head, k) => (VALUE_HEADING.test(head) ? [k] : [])), first: "" };
      continue;
    }
    above = row;
    if (row.length < 2 || (table === null && !/^[+-]?[ \t]*\|/.test(line))) continue;
    for (let k = 0; k < row.length; k++) {
      const head = table?.heads[k];
      if (head?.passwordish) { take(row[k], head); continue; }
      const info = named(text.slice(row[k].s, row[k].e));
      if (info === null) continue;
      for (const at of new Set([k + 1, ...(table?.values ?? [])])) if (at > k) take(row[at], info);
    }
  }
}

const INSERT = /\b(?:INSERT|REPLACE)\s{1,8}(?:IGNORE\s{1,8}|OR\s{1,8}\w{1,16}\s{1,8})?INTO\s{1,8}[\w."'`[\]]{1,160}\s{0,8}\(([^()]{1,1000})\)\s{0,16}VALUES\s{0,16}(?=\()/gi;
const VALUE_MAX = 8 * 1024;

/** Where the value of a row that starts at `at` ends: its `,` or `)`. -1 when it does not end in reach. */
function valueEnd(text: string, at: number): number {
  const cap = Math.min(text.length, at + VALUE_MAX);
  let depth = 0;
  for (let i = at; i < cap; i++) {
    const c = text.charCodeAt(i);
    if (isQuote(c)) {
      for (i++; i < cap && text.charCodeAt(i) !== c; i++) if (text.charCodeAt(i) === 92) i++;
    } else if (c === 40) depth++;
    else if (c === 41) { if (depth-- === 0) return i; } else if (c === 44 && depth === 0) return i;
  }
  return -1;
}

const pastSpace = (text: string, at: number): number => {
  let i = at;
  while (i < text.length && (text.charCodeAt(i) <= 32 || ((text[i] === "+" || text[i] === "-") && text[i - 1] === "\n"))) i++;
  return i;
};

/** `INSERT INTO users (email, password) VALUES ('...', '...'), ('...', '...')`. */
function detectInserts(text: string, out: Span[]): void {
  INSERT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INSERT.exec(text)) !== null) {
    const names = m[1].split(",").map((name) => named(name.replace(/["'`[\]\s]/g, "")));
    if (names.every((info) => info === null)) continue;
    let at = INSERT.lastIndex;
    rows: while (text[at] === "(") {
      for (let k = 0; ; k++) {
        at = pastSpace(text, at + 1);
        const info = names[k];
        const span = info ? rowValue(text, at, info) : null;
        if (span !== null) out.push(span);
        at = valueEnd(text, at);
        if (at === -1) break rows;
        if (text[at] === ")") break;
      }
      at = pastSpace(text, at + 1);
      if (text[at] !== ",") break;
      at = pastSpace(text, at + 1);
    }
    INSERT.lastIndex = Math.max(INSERT.lastIndex, at);
  }
}

export function detectRows(text: string, out: Span[]): void {
  detectTables(text, out);
  detectInserts(text, out);
}

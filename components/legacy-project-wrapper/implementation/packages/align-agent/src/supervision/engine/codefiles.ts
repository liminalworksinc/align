// Which edited files are code. Documents, notes, logs, checksums and agent memory files are edited without tests by
// design, so they never count toward an edit-without-test spin loop or an "unverified" workstream.

export const NON_CODE_EXTENSIONS = [".md", ".markdown", ".mdx", ".txt", ".rst", ".out", ".log", ".jsonl", ".sha256", "sha256sums", ".sha256sum"];

export function isCodeFile(p: string | null | undefined): boolean {
  if (!p) return false;
  const lower = p.toLowerCase();
  if (NON_CODE_EXTENSIONS.some((e) => lower.endsWith(e))) return false;
  return !/(^|\/)memory\//.test(lower);
}

/** The same rule as SQL over a target column, for queries that must stay in the index scan. */
export function codeFileSql(col = "target"): string {
  return `(${NON_CODE_EXTENSIONS.map((e) => `${col} NOT LIKE '%${e}'`).join(" AND ")} AND ${col} NOT LIKE '%/memory/%' AND ${col} NOT LIKE 'memory/%')`;
}

// LIM-2529, specs/align/transfer-authorization.md "Released only when switched on": every capability above metadata
// is off unless the server setting ALIGN_TRANSFER_CAPABILITIES lists it (comma-separated, default empty), in Mode L
// and hosted alike. The setting is read once, at start-up.
//
// A listed capability still needs its person's choice in the browser and a single-use grant for each send
// (lib/v2/transfer-grants.ts). A local operator may list one for their own server. Hosted may not until the author's own
// decision on each item is built: there the setting must stay empty and the server refuses to start with it set
// (hostedProblems, lib/config.ts).
//
// This file imports nothing, so lib/config.ts can read the setting without opening anything. The refusals a route
// throws are in lib/v2/transfer-gate.ts.

/** The spec's capability table. `finding_delete` may be listed, and is never refused: deletion needs no release. */
export const TRANSFER_CAPABILITIES = ["activity_names", "finding", "finding_delete", "model_check", "suggestion", "excerpt"] as const;
export type TransferCapability = typeof TRANSFER_CAPABILITIES[number];

/** The schema that holds the grants (lib/v2/migrations/m44.mts). */
const GRANTS_SCHEMA = 44;

const known = (name: string): name is TransferCapability => TRANSFER_CAPABILITIES.some((capability) => capability === name);
const names = (env: NodeJS.ProcessEnv) =>
  (env.ALIGN_TRANSFER_CAPABILITIES ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);

/** What is wrong with ALIGN_TRANSFER_CAPABILITIES; empty means the server may start (lib/config.ts). */
export function transferReleaseProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = names(env);
  const unknown = listed.filter((name) => !known(name));
  const problems: string[] = [];
  if (unknown.length) {
    problems.push(`ALIGN_TRANSFER_CAPABILITIES names ${unknown.join(", ")}; it may list only ${TRANSFER_CAPABILITIES.join(", ")}`);
  }
  if (env.HOSTED === "1" && listed.length) {
    problems.push("ALIGN_TRANSFER_CAPABILITIES must be empty when hosted: transfers above metadata stay off there until each item's author can decide it in the browser");
  }
  if (env.HOSTED !== "1" && listed.length && env.ALIGN_SCHEMA_MAX && Number(env.ALIGN_SCHEMA_MAX) < GRANTS_SCHEMA) {
    problems.push(`ALIGN_TRANSFER_CAPABILITIES needs database schema ${GRANTS_SCHEMA}, where sharing permissions are kept: unset ALIGN_SCHEMA_MAX or clear the list`);
  }
  return problems;
}

let listed: ReadonlySet<TransferCapability> | null = null;

/** Whether this server has switched the capability on. Always false when hosted. */
export function released(capability: TransferCapability): boolean {
  listed ??= new Set(process.env.HOSTED === "1" ? [] : names(process.env).filter(known));
  return listed.has(capability);
}

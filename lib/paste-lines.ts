// The terminal lines the web app shows for a person to paste (the Apps tab, Home's first-run card, the Goals tab, the
// devices pages). What comes from a request or a person never reaches the shell as code: the server's address (built
// from the Host header) is checked, and it and every workspace and goal name are single-quoted (shq). The MCP lines only
// add Align as an MCP server; hooks come from the align CLI (`align install`). scripts/test-paste-lines.mjs runs the
// lines in sh, bash and zsh with hostile addresses and names. No imports, so Node runs this file as is in that test.

/** POSIX single quotes: nothing inside is expanded (no $, `, \, ! or newline handling) in sh, bash or zsh. */
export function shq(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/**
 * The MCP URL the Apps tab shows, or null if it isn't one Align could have made: http(s), a host of letters, digits,
 * dots and dashes or a bracketed IPv6 address, an optional numeric port, and the path /api/mcp. Anything else (a
 * strict-Host refusal gives http(s)://invalid.invalid, which passes and reaches nothing) shows no command at all.
 */
export function safeMcpUrl(url: string): string | null {
  return /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?\/api\/mcp$/.test(url) ? url : null;
}

/** Claude Code: add Align for this user (every folder), then start the sign-in. */
export function claudeCodeLine(url: string): string | null {
  const u = safeMcpUrl(url);
  return u ? `claude mcp add --transport http --scope user align ${shq(u)}; claude mcp login align` : null;
}

/** Codex (CLI, IDE extension and the ChatGPT desktop app's Codex mode): add Align; Codex starts the sign-in itself. */
export function codexLine(url: string): string | null {
  const u = safeMcpUrl(url);
  return u ? `codex mcp add align --url ${shq(u)}` : null;
}

/** Antigravity: install local hooks + MCP via align CLI and pair with this server. */
export function antigravityLine(url: string): string | null {
  const u = safeMcpUrl(url);
  if (!u) return null;
  const origin = u.slice(0, -"/api/mcp".length);
  return `align install --antigravity && align login --server ${shq(origin)}`;
}

/** Cursor: install local hooks + MCP via align CLI and pair with this server. */
export function cursorLine(url: string): string | null {
  const u = safeMcpUrl(url);
  if (!u) return null;
  const origin = u.slice(0, -"/api/mcp".length);
  return `align install --cursor && align login --server ${shq(origin)}`;
}

/** Cursor MCP-only JSON snippet (~/.cursor/mcp.json), or null for an unsafe URL. */
export function cursorMcpJson(url: string): string | null {
  const u = safeMcpUrl(url);
  return u ? JSON.stringify({ mcpServers: { align: { url: u } } }, null, 2) : null;
}

/** Gemini CLI: add Align's OAuth HTTP MCP server; the user then runs /mcp auth align inside Gemini CLI. */
export function geminiCliLine(url: string): string | null {
  const u = safeMcpUrl(url);
  return u ? `gemini mcp add --transport http align ${shq(u)}` : null;
}

/** OpenCode: install local plugin + MCP via align CLI and pair with this server. Its sessions cannot be shared yet, so
 *  no goal, hold or stop reaches them. */
export function opencodeLine(url: string): string | null {
  const u = safeMcpUrl(url);
  if (!u) return null;
  const origin = u.slice(0, -"/api/mcp".length);
  return `align install --opencode && align login --server ${shq(origin)}`;
}

export type HarnessSnippetId = "claude-code" | "codex" | "antigravity" | "cursor" | "gemini-cli" | "opencode";

export interface HarnessSetupSnippet {
  id: HarnessSnippetId;
  label: string;
  line: string | null;
}

/** All 6 first-class coding harnesses in Apps-tab display order (Claude Code and Codex stay first). */
export function harnessSetupSnippets(url: string): HarnessSetupSnippet[] {
  return [
    { id: "claude-code", label: "Claude Code", line: claudeCodeLine(url) },
    { id: "codex", label: "Codex", line: codexLine(url) },
    { id: "antigravity", label: "Antigravity", line: antigravityLine(url) },
    { id: "cursor", label: "Cursor", line: cursorLine(url) },
    { id: "gemini-cli", label: "Gemini CLI", line: geminiCliLine(url) },
    { id: "opencode", label: "OpenCode", line: opencodeLine(url) },
  ];
}

export type EnforcementTier = "hard_fail_closed" | "advisory_hooks" | "mcp_read_only";
export type MeteringFidelity = "exact_tokens" | "plugin_reported" | "partial_unmetered" | "none";

export interface SessionCapabilityInput {
  harness: string;
  enforcement_tier?: EnforcementTier | string | null;
  metering_fidelity?: MeteringFidelity | string | null;
  bypasses_pre_tool?: readonly string[] | null;
  bypasses_pre_tool_json?: string | null;
}

export interface SessionHonesty {
  harness: string;
  enforcementTier: EnforcementTier | null;
  enforcementLabel: string | null;
  enforcementTone: "green" | "amber" | "neutral";
  meteringFidelity: MeteringFidelity | null;
  spendUnmeteredLocally: boolean;
  meteringLabel: string | null;
  bypassesPreTool: string[];
  hostedToolCaveat: string | null;
  canHardStop: boolean;
}

const HARNESS_ALIASES: Record<string, string> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  agy: "antigravity",
  antigravity: "antigravity",
  "antigravity-client": "antigravity",
  cursor: "cursor",
  gemini: "gemini-cli",
  "gemini-cli": "gemini-cli",
  opencode: "opencode",
};

const HARNESS_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  opencode: "OpenCode",
};

const DEFAULT_ENFORCEMENT: Record<string, EnforcementTier> = {
  "claude-code": "hard_fail_closed",
  codex: "hard_fail_closed",
  antigravity: "hard_fail_closed",
  cursor: "hard_fail_closed",
  "gemini-cli": "hard_fail_closed",
  opencode: "hard_fail_closed",
};

const DEFAULT_METERING: Record<string, MeteringFidelity> = {
  "claude-code": "exact_tokens",
  codex: "exact_tokens",
  antigravity: "exact_tokens",
  cursor: "partial_unmetered",
  "gemini-cli": "exact_tokens",
  opencode: "plugin_reported",
};

const ENFORCEMENT_LABELS: Record<EnforcementTier, { label: string; tone: "green" | "amber" | "neutral"; canHardStop: boolean }> = {
  hard_fail_closed: { label: "Align can stop this agent", tone: "green", canHardStop: true },
  advisory_hooks: { label: "Align can't stop this app", tone: "amber", canHardStop: false },
  mcp_read_only: { label: "Align can't stop this app", tone: "neutral", canHardStop: false },
};

function normalizeHarness(harness: string): string {
  const key = (harness ?? "").trim().toLowerCase();
  return HARNESS_ALIASES[key] ?? key;
}

function parseBypasses(input: SessionCapabilityInput, normalizedHarness: string, tier: EnforcementTier | null): string[] {
  if (Array.isArray(input.bypasses_pre_tool)) {
    return input.bypasses_pre_tool.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  }
  if (typeof input.bypasses_pre_tool_json === "string" && input.bypasses_pre_tool_json.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(input.bypasses_pre_tool_json);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
      }
    } catch {
      return [];
    }
  }
  if (input.bypasses_pre_tool == null && input.bypasses_pre_tool_json == null && normalizedHarness === "codex" && tier === "hard_fail_closed") {
    return ["web_search"];
  }
  return [];
}

/** Resolve honest enforcement, hosted-tool bypasses, and local metering state for any session row (including legacy rows). */
export function resolveSessionHonesty(input: SessionCapabilityInput): SessionHonesty {
  const harness = normalizeHarness(input.harness);
  const rawTier = input.enforcement_tier;
  const enforcementTier: EnforcementTier | null =
    rawTier === "hard_fail_closed" || rawTier === "advisory_hooks" || rawTier === "mcp_read_only"
      ? rawTier
      : (DEFAULT_ENFORCEMENT[harness] ?? null);
  const rawMetering = input.metering_fidelity;
  const meteringFidelity: MeteringFidelity | null =
    rawMetering === "exact_tokens" || rawMetering === "plugin_reported" || rawMetering === "partial_unmetered" || rawMetering === "none"
      ? rawMetering
      : (DEFAULT_METERING[harness] ?? null);
  const bypassesPreTool = parseBypasses(input, harness, enforcementTier);
  const tierMeta = enforcementTier ? ENFORCEMENT_LABELS[enforcementTier] : null;
  const spendUnmeteredLocally = meteringFidelity === "partial_unmetered" || meteringFidelity === "none";
  const hostedToolCaveat =
    enforcementTier === "hard_fail_closed" && bypassesPreTool.length > 0
      ? `A stop or a hold can't block ${HARNESS_LABELS[harness] ?? "this app"}'s own hosted tools (${bypassesPreTool.join(", ")}).`
      : null;

  return {
    harness,
    enforcementTier,
    enforcementLabel: tierMeta ? tierMeta.label : null,
    enforcementTone: tierMeta ? tierMeta.tone : "neutral",
    meteringFidelity,
    spendUnmeteredLocally,
    meteringLabel: spendUnmeteredLocally ? `No cost data from ${HARNESS_LABELS[harness] ?? "this app"}` : null,
    bypassesPreTool,
    hostedToolCaveat,
    canHardStop: tierMeta ? tierMeta.canHardStop : true,
  };
}

/** Deduplicate workspace sessions from { mine, all } by session_key while preserving fields from the richer entry. */
export function mergeSessionLists<T extends { session_key: string }>(mine: readonly T[] | null | undefined, all: readonly T[] | null | undefined): T[] {
  const byKey = new Map<string, T>();
  for (const s of all ?? []) byKey.set(s.session_key, s);
  for (const s of mine ?? []) byKey.set(s.session_key, s);
  return [...byKey.values()];
}

/** Footnote for Spend and Home when an app of a workspace session gives Align no token counts, else null. */
export function unmeteredSessionsNote(sessions: readonly SessionCapabilityInput[]): string | null {
  const unmetered = sessions.map((s) => resolveSessionHonesty(s)).filter((h) => h.spendUnmeteredLocally);
  if (unmetered.length === 0) return null;
  const labels = [...new Set(unmetered.map((h) => HARNESS_LABELS[h.harness] ?? (h.harness || "coding app")))];
  const n = unmetered.length;
  return `These costs leave out ${n} ${labels.length === 1 ? `${labels[0]} ` : ""}${n === 1 ? "session" : "sessions"}: Align gets no cost data from ${labels.join(", ")}.`;
}

/** A published align CLI release (LIM-2504): its version and the sha256 of its tarball, from the release workflow's
 *  output (.github/workflows/agent-release.yml) after the founder checks its attestation. */
export interface AgentRelease {
  version: string;
  sha256: string;
}

/** THE SWITCH. null means no release, and the Apps tab keeps its current steps (no step 4), never a link that 404s.
 *  It names release agent-v0.5.0 (https://github.com/liminalworksinc/align/releases/tag/agent-v0.5.0), built
 *  and attested by agent-release run 50431911019 from main 907fac39f8a98c71de5d703b15fc891d7d1b5aaa. A new release
 *  replaces both fields (packages/align-agent/README.md, "Publishing a release"). */
export const AGENT_RELEASE: AgentRelease | null = {
  version: "0.5.0",
  sha256: "c973437eb91307278305120b79dc6243477467d8bacb3ffd542c39ee7aea44e8",
};

export const AGENT_REPO = "https://github.com/liminalworksinc/align";

const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The tarball's file name and pinned URL (never `latest`), or null for a release that isn't well formed. */
export function agentTarball(r: AgentRelease | null): { file: string; url: string } | null {
  if (!r || !VERSION.test(r.version) || !SHA256.test(r.sha256)) return null;
  const file = `liminal-align-agent-${r.version}.tgz`;
  return { file, url: `${AGENT_REPO}/releases/download/agent-v${r.version}/${file}` };
}

/** Where the line installs `align`: the person's own home folder, so no administrator rights or sudo are needed (a
 *  plain `npm install -g` writes to Node's global folder, which the official installer leaves owned by root: EACCES,
 *  first-time tester report). The curl installer puts it there too (scripts/install.sh). The hooks `align install`
 *  writes don't depend on it: they run the copy it makes in ~/.align/bin/current by absolute path
 *  (packages/align-agent/src/install.ts). */
const AGENT_PREFIX = '"$HOME/.local"';
/** `align` is then found in this terminal also where PATH does not have that folder. One already on PATH comes first. */
const FIND_ALIGN = 'PATH="$PATH:$HOME/.local/bin"';

/** Installs the pinned CLI, only when this computer has no `align`: npm refuses to replace the one the curl installer
 *  made (EEXIST). In a folder of its own, since the terminal may stand in the person's project: fetch the tarball, check
 *  its sha256 (the line stops on a mismatch, before npm runs), install that file. */
function installIfMissing(release: AgentRelease | null): string | null {
  const t = agentTarball(release);
  if (!t || !release) return null;
  const verify = `echo '${release.sha256}  ${t.file}' | { if command -v sha256sum >/dev/null 2>&1; then sha256sum -c -; else shasum -a 256 -c -; fi; }`;
  return `{ command -v align >/dev/null 2>&1 || ( cd "$(mktemp -d)" && curl -fsSLO ${t.url} && ${verify} && npm install --global --prefix ${AGENT_PREFIX} ./${t.file} ); }`;
}

/** Pairs this computer with the server at `origin`. Always by address: a bare `align login` goes to the server this
 *  computer used last, or to the hosted one. Null for an address Align couldn't have made. */
export function loginLine(origin: string): string | null {
  return safeMcpUrl(`${origin}/api/mcp`) ? `align login --server ${shq(origin)}` : null;
}

/** The Apps tab's align CLI line: install `align` if it is missing, add the hooks, pair with this server. Null without a
 *  release (or with one that isn't well formed), or for an address Align couldn't have made. */
export function agentInstallLine(url: string, release: AgentRelease | null = AGENT_RELEASE): string | null {
  const u = safeMcpUrl(url);
  const install = installIfMissing(release);
  return u && install ? `${FIND_ALIGN} && ${install} && align install && ${loginLine(u.slice(0, -"/api/mcp".length))}` : null;
}

/** How a workspace or a goal is named on the command line: by its name, or by its id where the name would be read as
 *  something else: another one has it too, it starts with "-" (an option), it is "none" (no goal), or it holds a line
 *  break or a tab, which a terminal acts on when it is pasted. */
export function nameOrId(it: { id: string; name: string }, all: readonly { name: string }[]): string {
  const same = (name: string) => name.toLowerCase() === it.name.toLowerCase();
  const plain = it.name === it.name.trim() && /^[^-\p{C}\p{Zl}\p{Zp}][^\p{C}\p{Zl}\p{Zp}]*$/u.test(it.name) && !same("none");
  return plain && all.filter((o) => same(o.name)).length <= 1 ? it.name : it.id;
}

const share = (workspace: string, goal: string) => `align share --dir --workspace ${shq(workspace)} --goal ${shq(goal)}`;

/** Shares the folder the terminal stands in toward a goal, from a computer that is paired. No --yes: `align` prints the
 *  folder and what it would send, and asks. */
export function shareLine(workspace: string, goal: string): string {
  return `${FIND_ALIGN} && ${share(workspace, goal)}`;
}

/** Whether the server at `url` runs on the computer that opens it: no other computer reaches it there. */
export const onThisComputer = (url: string): boolean => /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(url);

/** The same from a computer that is not paired yet, in one line: pair it with this server, add the hooks, share the
 *  folder. A server on this computer came with `align`; for any other the line installs it first if it is missing. */
export function firstShareLine(url: string, workspace: string, goal: string, release: AgentRelease | null = AGENT_RELEASE): string | null {
  const u = safeMcpUrl(url);
  if (!u) return null;
  const origin = u.slice(0, -"/api/mcp".length);
  const install = onThisComputer(origin) ? null : installIfMissing(release);
  return `${FIND_ALIGN} && ${install ? `${install} && ` : ""}${loginLine(origin)} && align install && ${share(workspace, goal)}`;
}

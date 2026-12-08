// The terminal lines the Apps tab shows (app/app/w/[ws]/apps/view.tsx). A person pastes them into a shell, so nothing
// that comes from the request (the MCP URL, built from the Host header) may reach the shell as code: the URL is checked
// and single-quoted, and no workspace, team or company name goes into either line. The lines only add Align as an MCP
// server; they write no hooks, no settings file and no AGENTS.md rule (goal context inside sessions comes from the
// align CLI, `align install`). scripts/test-paste-lines.mjs runs them in sh, bash and zsh with hostile URLs.
// No imports, so Node runs this file as is in that test.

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

/** OpenCode: install local plugin + MCP via align CLI and pair with this server. */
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
  hard_fail_closed: { label: "Tool gate active", tone: "green", canHardStop: true },
  advisory_hooks: { label: "Context only", tone: "amber", canHardStop: false },
  mcp_read_only: { label: "Read-only MCP", tone: "neutral", canHardStop: false },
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
      ? harness === "codex"
        ? `Codex hosted tools (${bypassesPreTool.join(", ")}) run outside PreToolUse hooks.`
        : `Hosted tools (${bypassesPreTool.join(", ")}) run outside PreToolUse hooks.`
      : null;

  return {
    harness,
    enforcementTier,
    enforcementLabel: tierMeta ? tierMeta.label : null,
    enforcementTone: tierMeta ? tierMeta.tone : "neutral",
    meteringFidelity,
    spendUnmeteredLocally,
    meteringLabel: spendUnmeteredLocally ? "Spend not metered locally" : null,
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

/** Truthful footnote for Spend and Home whenever any workspace session is unmetered locally, else null. */
export function unmeteredSessionsNote(sessions: readonly SessionCapabilityInput[]): string | null {
  const unmetered = sessions.map((s) => resolveSessionHonesty(s)).filter((h) => h.spendUnmeteredLocally);
  if (unmetered.length === 0) return null;
  const labels = [...new Set(unmetered.map((h) => HARNESS_LABELS[h.harness] ?? (h.harness || "coding app")))];
  const n = unmetered.length;
  if (labels.length === 1) {
    return `Spend totals exclude ${n === 1 ? `1 ${labels[0]} session` : `${n} ${labels[0]} sessions`} (spend not metered locally).`;
  }
  return `Spend totals exclude ${n === 1 ? "1 session" : `${n} sessions`} whose spend is not metered locally (${labels.join(", ")}).`;
}

/** A published align CLI release (LIM-2504): its version and the sha256 of its tarball, from the release workflow's
 *  output (.github/workflows/agent-release.yml) after the founder checks its attestation. */
export interface AgentRelease {
  version: string;
  sha256: string;
}

/** THE SWITCH. null means no release, and the Apps tab keeps its current steps (no step 4), never a link that 404s.
 *  It names release agent-v0.3.0 (https://github.com/liminalworksinc/align/releases/tag/agent-v0.3.0), built
 *  and attested by agent-release run 47977616882 from main f488f427b4f8942cb694f1fad454e8316aa260f4. A new release
 *  replaces both fields (packages/align-agent/README.md, "Publishing a release"). */
export const AGENT_RELEASE: AgentRelease | null = {
  version: "0.3.0",
  sha256: "8e82c5c4b773fd19f8fc7f7a1869c35734d9b0a5451ff537fb54d9ea3ac33294",
};

export const AGENT_REPO = "https://github.com/liminalworksinc/align";
/** Where an installed `align` signs in by default (packages/align-agent/src/context.ts HOSTED_SERVER). */
export const HOSTED_ORIGIN = "https://align-pg-draft.fly.dev";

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
 *  first-time tester report). The hooks `align install` writes don't depend on it: they run the copy it makes in
 *  ~/.align/bin/current by absolute path (packages/align-agent/src/install.ts). */
export const AGENT_PREFIX = '"$HOME/.local"';
const ALIGN_BIN = '"$HOME/.local/bin/align"';

/**
 * The Apps tab's align CLI line, or null: no release set (or one that isn't well formed), or a URL Align couldn't
 * have made. Fetch the pinned tarball, check its sha256 (shasum stops the line on a mismatch, before npm runs),
 * install that file into ~/.local, add the hooks, pair: a plain `align login` on the hosted server,
 * `--server '<origin>'` (from the checked MCP URL, single-quoted) elsewhere. `align` is called by its full path, so
 * the line works whether or not ~/.local/bin is on PATH.
 */
export function agentInstallLine(url: string, release: AgentRelease | null = AGENT_RELEASE): string | null {
  const u = safeMcpUrl(url);
  const t = agentTarball(release);
  if (!u || !t || !release) return null;
  const origin = u.slice(0, -"/api/mcp".length);
  const login = `${ALIGN_BIN} install && ${ALIGN_BIN} login${origin === HOSTED_ORIGIN ? "" : ` --server ${shq(origin)}`}`;
  const verify = `echo '${release.sha256}  ${t.file}' | { if command -v sha256sum >/dev/null 2>&1; then sha256sum -c -; else shasum -a 256 -c -; fi; }`;
  return `curl -fsSLO ${t.url} && ${verify} && npm install --global --prefix ${AGENT_PREFIX} ./${t.file} && ${login}`;
}

const CODING_APPS: Record<string, string> = {
  claude: "Claude Code",
  "claude-code": "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  antigravity: "Antigravity",
  "antigravity-client": "Antigravity",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  "gemini-cli": "Gemini CLI",
  opencode: "OpenCode",
  windsurf: "Windsurf",
  copilot: "GitHub Copilot",
};

/** Plain display name for a coding app slug (for example "claude-code" -> "Claude Code"). */
export function formatCodingApp(harness: string): string {
  const key = harness.trim().toLowerCase();
  if (!key) return harness;
  if (CODING_APPS[key]) return CODING_APPS[key];
  return key
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

// Content that came from agent logs, files, or prompts is returned to MCP callers inside an <untrusted-text> envelope,
// so a supervising model reads it as data. A closing tag inside the content is neutralized so it cannot end the envelope.

export function untrusted(source: string, text: string): string {
  const src = source.replace(/["<>&\r\n]/g, "_").slice(0, 120);
  const body = String(text).replace(/<\/?\s*untrusted-text/gi, (m) => m.replace("<", "&lt;"));
  return `<untrusted-text source="${src}">${body}</untrusted-text>`;
}

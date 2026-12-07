export function providerForModel(model: string): string {
  const m = model.toLowerCase();
  if (m.startsWith("claude") || m.includes("anthropic")) return "anthropic";
  if (m.startsWith("gemini") || m.startsWith("models/gemini") || m.includes("google")) return "google";
  if (/^(gpt|o\d|codex|chatgpt|text-embedding)/.test(m) || m.includes("openai")) return "openai";
  return "unknown";
}

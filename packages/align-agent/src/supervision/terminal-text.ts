// The last step before a person's terminal. A prompt, a branch name, a commit message, a file name or a command's
// output can carry terminal codes that fill the clipboard, rename the window or clear and redraw the screen. Every
// command of the `align` program prints through process.stdout and process.stderr, so src/cli.ts puts both through
// terminalText once, and a line of output added later is covered without anyone remembering it.
//
// Two places send terminal codes on purpose: the live screen of `align top`, and Node's own line editor while a
// question waits for an answer. They ask for it with allowTerminalCodes and clean the text they show themselves.
//
// JSON is read by programs, so it keeps every character: the ones a terminal acts on are written as \u escapes.
import { stripUnsafeText } from "./engine/text-checks.ts";

function isJson(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The same JSON, with each character stripUnsafeText would take out or change as its \u escape. */
const escaped = (json: string): string =>
  json.replace(/[^\n -~]/gu, (ch) => (stripUnsafeText(ch, true) === ch ? ch : ch.split("").map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")));

/**
 * Text as it may reach a terminal. Each line is cleaned on its own: an escape sequence without an end takes the text
 * up to the next one with it, and that must never be the lines below. JSON, whole or one value on each line, stays the
 * same data.
 */
export function terminalText(text: string): string {
  if (!/[^\t\n -~]/.test(text)) return text;
  const s = text.replace(/\r\n/g, "\n");
  if (isJson(s)) return escaped(s);
  return s.split("\n").map((line) => (isJson(line) ? escaped(line) : stripUnsafeText(line, true))).join("\n");
}

let codes = 0;
const cleaned = new WeakSet<object>();

/** From now on every text written to these streams goes through terminalText. Bytes (a Buffer) are written as they are. */
export function cleanTerminal(...streams: NodeJS.WritableStream[]): void {
  for (const stream of streams) {
    if (cleaned.has(stream)) continue;
    cleaned.add(stream);
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(typeof chunk === "string" && codes === 0 ? terminalText(chunk) : chunk, ...rest)) as typeof stream.write;
  }
}

/** Let this process send terminal codes until the returned function is called. The caller cleans the text it shows. */
export function allowTerminalCodes(): () => void {
  codes++;
  let open = true;
  return () => {
    if (open) codes--;
    open = false;
  };
}

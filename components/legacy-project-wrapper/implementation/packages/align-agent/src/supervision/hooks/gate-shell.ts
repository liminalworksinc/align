// Deliberately smaller than a shell parser: supported literal words and foreground
// stage separators only. A partial parse never proves that a command is read-only.
export const GATE_SHELL_BYTES = 16 * 1024;
export const GATE_SHELL_STAGES = 64;

type Stage = { argv: string[]; redirect: boolean };
export type ShellClassification =
  | { kind: "read_only" | "not_read_only"; stages: readonly (readonly string[])[] }
  | { kind: "unavailable"; reason: "size" | "stages" | "syntax" };

// Exact option surfaces; no generic short-option bundles or unknown options.
// This describes lexical intent under trusted tool resolution and an external
// read-only sandbox; it never proves runtime effects or makes a command safe.
const specs = new Map<string, readonly string[]>([
  ["ls", ["-a", "-l", "-la", "-al", "-1", "-d", "-h"]],
  ["cat", ["-n", "-b"]],
  ["head", []], ["tail", []], ["wc", ["-l", "-w", "-c", "-m"]],
  ["pwd", ["-L", "-P"]], ["basename", []], ["dirname", []],
  ["grep", ["-n", "-i", "-F", "-E", "-l", "-v", "-c", "-w"]],
  ["rg", ["-n", "-i", "-F", "-l", "-v", "-c", "-w", "--heading", "--line-number", "--files", "--no-heading"]],
]);
const gitReads = new Map<string, readonly string[]>([
  ["status", ["--short", "-s", "--porcelain", "--branch", "-b", "--untracked-files=no"]],
  ["ls-files", ["--cached", "--others", "--exclude-standard"]],
  ["log", ["--oneline", "--no-decorate", "--no-ext-diff", "--no-textconv"]],
  ["rev-parse", ["--show-toplevel", "--verify", "--short", "--is-inside-work-tree"]],
  ["diff", ["--stat", "--name-only", "--name-status", "--cached", "--staged", "--no-ext-diff", "--no-textconv"]],
]);

function options(args: readonly string[], flags: readonly string[], countFlags = false, gitLog = false): boolean {
  let positionalOnly = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (positionalOnly || a === "-" || !a.startsWith("-")) continue;
    if (a === "--") { positionalOnly = true; continue; }
    if (flags.includes(a) || (gitLog && /^-[1-9][0-9]{0,3}$/.test(a))) continue;
    if (countFlags && (a === "-n" || a === "-c") && /^\d{1,7}$/.test(args[i + 1] ?? "")) { i++; continue; }
    return false;
  }
  return true;
}

function readStage({ argv: [command, ...args], redirect }: Stage): boolean {
  if (redirect) return false;
  if (command === "git") {
    const [verb, ...rest] = args[0] === "--no-optional-locks" ? args.slice(1) : args;
    if (verb === "status" && args[0] !== "--no-optional-locks") return false;
    const list = gitReads.get(verb);
    if (!list) return false;
    const endFlags = rest.indexOf("--");
    const flags = endFlags < 0 ? rest : rest.slice(0, endFlags);
    // Require these explicitly so this classifier never assumes Git will not call
    // configured external diff/text conversion helpers on the user's behalf.
    if ((verb === "diff" || verb === "log") && (!flags.includes("--no-ext-diff") || !flags.includes("--no-textconv"))) return false;
    return options(rest, list, false, verb === "log");
  }
  const list = specs.get(command);
  return !!list && options(args, list, command === "head" || command === "tail");
}

export function classifyGateShell(input: string): ShellClassification {
  if (input.length > GATE_SHELL_BYTES || Buffer.byteLength(input) > GATE_SHELL_BYTES) return { kind: "unavailable", reason: "size" };
  const syntax = { kind: "unavailable", reason: "syntax" } as const;
  // Reject control characters other than ordinary shell separators. No expansion,
  // grouping, backgrounding, substitutions, here-docs or shell continuations.
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(input)) return syntax;
  const stages: Stage[] = [];
  let stage: Stage = { argv: [], redirect: false };
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  let redirectPending = false;
  let needsStage = false;
  const endWord = () => {
    if (word === undefined) return;
    if (redirectPending) redirectPending = false;
    else stage.argv.push(word);
    word = undefined;
  };
  const endStage = () => {
    endWord();
    if (!stage.argv.length || redirectPending) return false;
    stages.push(stage);
    stage = { argv: [], redirect: false };
    needsStage = false;
    return true;
  };
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) quote = undefined;
      else if (quote === '"' && '$`\\!'.includes(c)) return syntax;
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { word ??= ""; quote = c; continue; }
    if (c === " " || c === "\t") { endWord(); continue; }
    if (c === "#" && word === undefined) {
      const nl = input.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (";\n|&".includes(c)) {
      if (c === "\n" && !stage.argv.length && word === undefined && !stage.redirect) continue;
      if (c === "&" && input[i + 1] !== "&") return syntax;
      if (c === ";" && [";", "&"].includes(input[i + 1])) return syntax;
      if (!endStage()) return syntax;
      if (stages.length > GATE_SHELL_STAGES) return { kind: "unavailable", reason: "stages" };
      if (c === "&" || c === "|") {
        if (input[i + 1] === c) i++;
        needsStage = true;
      }
      continue;
    }
    if (c === "<" || c === ">") {
      endWord();
      if (redirectPending || !stage.argv.length || (c === "<" && input[i + 1] === "<")) return syntax;
      if (c === ">" && input[i + 1] === ">") i++;
      if (["<", ">", "&", "|", "("].includes(input[i + 1])) return syntax;
      redirectPending = true;
      stage.redirect = true;
      continue;
    }
    if ("$`\\!?*[]{}()~".includes(c)) return syntax;
    word = (word ?? "") + c;
  }
  if (quote) return syntax;
  if ((stage.argv.length || word !== undefined || stage.redirect) && !endStage()) return syntax;
  if (needsStage || !stages.length) return syntax;
  if (stages.length > GATE_SHELL_STAGES) return { kind: "unavailable", reason: "stages" };
  return { kind: stages.every(readStage) ? "read_only" : "not_read_only", stages: stages.map(({ argv }) => argv) };
}

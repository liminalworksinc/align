// The step guard in a running hook: what each event of a coding app does with it. src/hook.ts and opencode-plugin.ts
// import this only while the guard is on (setting.ts guardOn). A fault anywhere lets the call go on and is counted.
//
// It is a safety net, not a security boundary: an agent runs as the same user as Align, so a program it writes can
// change these files, and most apps run the tool when a hook crashes or takes too long.
import os from "node:os";
import path from "node:path";
import type { CanonicalHookEvent } from "../../adapters/types.ts";
import type { Part } from "./steps.ts";
import type { Judgement } from "./guard.ts";
import type { RecentStep } from "./second-look.ts";
import { guardMode, lookOn, noteGuard } from "./setting.ts";
import {
  changeMemory, cleanOld, COMMAND_KEPT, countStep, notePassed, passedAlready, readMemory, readRecent, readRequest, readStop, stepHash, stopId, takeAllow, writeRequest, writeStop,
} from "./state.ts";

export interface GuardCall {
  readonly app: string;
  /** The app's own name of the event. */
  readonly event: string;
  readonly session: string | null;
  readonly tool: string;
  readonly input: unknown;
  readonly cwd: string | null;
}

const fault = (home: string, app: string): null => {
  noteGuard(home, { app, v: "error" });
  return null;
};
const userHome = (): string => process.env.HOME || os.homedir();

/** The guard's part in one hook event, as every app's adapter reads it (adapters/hot.ts): the words of a refusal, or null. */
export async function guardEvent(home: string, c: CanonicalHookEvent, reportsEnd: boolean): Promise<string | null> {
  if ((c.kind === "prompt" || c.kind === "pre_invocation") && !c.subagentId) await guardPrompt(home, c.harness, c.sessionId, c.prompt);
  if (!c.tool) return null;
  const call: GuardCall = { app: c.harness, event: c.nativeEvent, session: c.sessionId, tool: c.tool.name, input: c.tool.input, cwd: c.cwd };
  if (c.kind === "pre_tool") return guardPreTool(home, call, reportsEnd);
  if (c.kind === "post_tool" || c.kind === "post_tool_failure") await guardPostTool(home, call, c.tool.response, c.tool.error);
  return null;
}

/** Keep what the person asked for. What the app itself puts in the person's place (a finished task, a reminder) is not it. */
export async function guardPrompt(home: string, app: string, session: string | null, prompt: string | null): Promise<void> {
  try {
    if (!session || !prompt?.trim() || /^\s*::align\b/i.test(prompt)) return;
    const mode = guardMode(home);
    if (mode === "off") return;
    if (mode === null) return void fault(home, app);
    const { genuineUserText } = await import("../../audit/human-turns.ts");
    const asked = genuineUserText(prompt) ?? (/^\s*</.test(prompt) || readRequest(home, app, session) ? null : prompt);
    if (asked) writeRequest(home, app, session, asked);
    cleanOld(home);
  } catch {
    fault(home, app);
  }
}

/** The text of the refusal when this call must not run, or null. `reportsEnd`: a hook will bring the result of the call. */
export async function guardPreTool(home: string, call: GuardCall, reportsEnd: boolean): Promise<string | null> {
  try {
    const mode = guardMode(home);
    if (mode === "off") return null;
    if (mode === null) return fault(home, call.app);
    const { partsOf, fileReader } = await import("./steps.ts");
    const parts = partsOf(call.tool, call.input, call.cwd);
    if (mode === "stop" && await touchesGuard(home, call, parts)) {
      noteGuard(home, { app: call.app, v: "own", mode });
      return OWN_TEXT;
    }
    const hash = stepHash([call.app, call.session, ...parts.flatMap((p) => [p.cwd, String(p.shell), p.command])]);
    const twin = call.app === "cursor" && parts[0].shell ? (call.event === "preToolUse" ? "beforeShellExecution" : "preToolUse") : null;
    if (twin && passedAlready(home, hash, twin)) return null;

    const [{ judge }, { newMemory, remember }] = await Promise.all([import("./guard.ts"), import("./facts.ts")]);
    const request = call.session ? readRequest(home, call.app, call.session) : "";
    const memory = call.session ? readMemory(home, call.app, call.session, newMemory()) : newMemory();
    const read = fileReader();
    const steps = parts.map((p) => ({ ...p, home: userHome(), request, read }));
    let worst: Judgement = { verdict: "go", score: -Infinity, sure: false, reasons: [] };
    let step = steps[0];
    for (const s of steps) {
      const j = judge(s, memory);
      if (weight(j) > weight(worst) || (weight(j) === weight(worst) && j.score > worst.score)) [worst, step] = [j, s];
    }
    countStep(home);
    if (worst.verdict !== "go") {
      const id = stopId(hash);
      const reasons = worst.reasons.slice(0, 3);
      const allowed = mode === "stop" && takeAllow(home, hash);
      let verdict = worst.verdict;
      let look: string | undefined;
      let why = "";
      if (!allowed && !worst.sure && lookOn(home)) {
        // A step the second look stopped stays stopped until the person allows it or asks for something else: asking
        // again would cost again, and an agent could repeat a step until the answer turns.
        const before = readStop(home, id);
        if (before?.look?.request === stepHash([request])) [verdict, look, why] = ["stop", "stop", before.look.why];
        else {
          const { secondLook } = await import("./look.ts");
          const said = await secondLook(home, userHome(), step, memory, call.session ? readRecent(home, call.app, call.session) : [], worst.score);
          if ("failed" in said) look = said.failed;
          else [verdict, look, why] = said.stops ? ["stop", "stop", said.why] : ["look", "go", said.why];
        }
      }
      if (allowed || verdict !== "stop" || mode !== "stop") noteGuard(home, { app: call.app, v: verdict, mode, reasons, ...(allowed ? { allowed } : {}), ...(look ? { look } : {}) });
      else {
        const command = parts.map((p) => p.command).join("\n");
        writeStop(home, { id, hash, at: Date.now(), app: call.app, tool: call.tool, cwd: parts[0].cwd, command: command.slice(0, COMMAND_KEPT), cut: command.length > COMMAND_KEPT, reasons,
          ...(look === "stop" ? { look: { request: stepHash([request]), why } } : {}) });
        noteGuard(home, { app: call.app, v: "stop", mode, id, reasons, ...(look ? { look } : {}) });
        return stopText(id, reasons);
      }
    }
    if (twin) notePassed(home, hash, call.event);
    if (!reportsEnd && call.session) changeMemory(home, call.app, call.session, newMemory(), (m) => steps.reduce((x, s) => remember(x, s, null), m), await recentOf(home, parts, null));
    return null;
  } catch {
    return fault(home, call.app);
  }
}

/** Take a finished call into the session's memory. */
export async function guardPostTool(home: string, call: GuardCall, ...output: unknown[]): Promise<void> {
  try {
    if (!call.session) return;
    const mode = guardMode(home);
    if (mode === "off") return;
    if (mode === null) return void fault(home, call.app);
    const [{ partsOf, fileReader, outputText }, { newMemory, remember }] = await Promise.all([import("./steps.ts"), import("./facts.ts")]);
    const text = outputText(...output);
    const parts = partsOf(call.tool, call.input, call.cwd);
    const read = fileReader();
    const recent = await recentOf(home, parts, text);
    changeMemory(home, call.app, call.session, newMemory(), (m) =>
      parts.reduce((x, p, i) => remember(x, { ...p, home: userHome(), request: "", read }, i === parts.length - 1 ? text : null), m), recent);
  } catch {
    fault(home, call.app);
  }
}

/** The finished steps for the second look, and none while it is off. */
async function recentOf(home: string, parts: readonly Part[], output: string | null): Promise<RecentStep[]> {
  if (!lookOn(home)) return [];
  const { keptStep } = await import("./look.ts");
  return parts.map((p, i) => keptStep(p.command, i === parts.length - 1 ? output : null));
}

const weight = (j: Judgement): number => (j.sure ? 3 : { go: 0, look: 1, stop: 2 }[j.verdict]);

/** What the agent reads. */
export const stopText = (id: string, reasons: readonly string[]): string =>
  `Align's step guard stopped this step: ${reasons.join("; ")}. The person must confirm it first. Do not retry it or reach the same result another way. ` +
  `Tell the person what you wanted to do and why. If they agree, they run this in their own terminal, and the same step then goes through once: align guard allow ${id}`;

export const OWN_TEXT =
  "Align: only the person can change the step guard, let a stopped step through, or change Align's own files or a folder they are in, in their own terminal. This was not run. " +
  "Tell the person which command is needed; do not try another way.";

/**
 * Whether the call runs `align guard allow|off|watch`, turns the second look on or off, or names a file in the supervision
 * home, read as the locks read it (engine/guard-text.ts), and whether it does so through a variable or takes a folder the
 * home is in (engine/guard-built.ts). These readers see through quotes, wrappers and nested shells, not through a program
 * that puts the command together as it runs. Their modules load only for a call whose text gives a hint.
 */
export async function touchesGuard(home: string, call: GuardCall, parts: readonly Part[]): Promise<boolean> {
  const plain = parts.map((p) => `${p.command}\n${p.cwd && (p.cwd === home || p.cwd.startsWith(home + path.sep)) ? home : ""}`).join("\n").replace(/["'\\]/g, "").toLowerCase();
  const named = plain.includes(path.basename(home).toLowerCase()) || /align[\s\S]*guard|guard[\s\S]*align|cli[\s\S]*guard|supervision_home|\.a[a-z-]*[*?[]/.test(plain);
  const built = named || (/\b(?:guard|a?lign|al)\b/.test(plain) && /[$`]|\balias\b/.test(plain) && LOOSENS.test(plain));
  const above = mayTakeParent(home, plain, parts);
  if (!named && !built && !above) return false;
  const where = (cwd: string | null) => ({ home, cwd, userHome: userHome() });
  if (built || above) {
    const { builtOwnCommand, goneWithParent } = await import("../engine/guard-built.ts");
    if (built && parts.some((p) => p.shell && builtOwnCommand(p.command))) return true;
    if (above && parts.some((p) => goneWithParent(call.tool, call.input, p.shell ? p.command : null, where(p.cwd)))) return true;
  }
  if (!named) return false;
  const [text, { lockOwnCommand }, { normalizeTool }] = await Promise.all([import("../engine/guard-text.ts"), import("../engine/own-args.ts"), import("../engine/normalize.ts")]);
  if (parts.some((p) => p.shell && text.alignCommandArgs(p.command).some((args) => lockOwnCommand(args)?.startsWith("guard ")))) return true;
  if (parts.some((p) => p.shell && text.lockTamperReason({ kind: "shell", target: p.command }, where(p.cwd)))) return true;
  if (normalizeTool(call.tool, call.input, call.cwd, { expandCodeMode: true }).items.some((it) => it.kind === "file_edit" && text.lockTamperReason(it, where(call.cwd)))) return true;
  return text.mcpTamperReason(call.tool, call.input, where(call.cwd)) !== null;
}

const LOOSENS = /\b(?:allow|off|watch|look)\b/;
const TAKES = /\b(?:rm|grm|srm|rmdir|rd|del|erase|remove|ri|trash|rmtrash|mv|gmv|move|mi|ren|rename|chmod|gchmod|chown|gchown|chgrp|gchgrp|find|gfind|bfs|rsync|clean)\b/;

/** A cheap look for a call that may take a folder the home is in: a word that removes or moves, and one that may be such a folder. */
function mayTakeParent(home: string, plain: string, parts: readonly Part[]): boolean {
  if (!TAKES.test(plain.replace(/_/g, " ")) && !/delete/.test(plain)) return false;
  if (/~(?![\w-])(?!\/+[\w-])|\.\.|\bcd\b|\bpushd\b/.test(plain) || /[$%{]home\}?%?(?!\/+[\w-])/.test(plain) || /(?:^|[\s=:({[,])\/+(?![\w.-])/m.test(plain)) return true;
  if (parts.some((p) => p.cwd !== null && (home === p.cwd || home.startsWith(p.cwd.endsWith(path.sep) ? p.cwd : p.cwd + path.sep)))) return true;
  for (let dir = path.dirname(home); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const name = dir.replaceAll("\\", "").toLowerCase();
    for (let at = plain.indexOf(name); at >= 0; at = plain.indexOf(name, at + 1)) if (/^(?:$|[^\w/-]|\/+(?![\w-]))/.test(plain.slice(at + name.length, at + name.length + 8))) return true;
  }
  return false;
}

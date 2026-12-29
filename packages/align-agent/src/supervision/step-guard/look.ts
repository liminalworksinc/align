// The second look in a hook: builds the question from what is on this computer and asks the background service over its
// private socket. A hook never opens a connection to the network. Loaded only while the person has the second look on.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { isPrivateSocket, requestOptions } from "../endpoint.ts";
import { ipcEndpoint } from "../platform/ipc.ts";
import { SECRET_PATH } from "./concepts.ts";
import type { Memory, Step } from "./facts.ts";
import { LOOK_WAIT_MS } from "./look-setting.ts";
import type { LookReply } from "./look-service.ts";
import { lookQuestion, lookStops, recentStep, type RecentStep } from "./second-look.ts";
import { fileReader } from "./steps.ts";

export type Look = { readonly stops: boolean; readonly why: string } | { readonly failed: string };

/** The second look's decision on a step the fast check scored `local`, or why there is none. */
export async function secondLook(home: string, userHome: string, step: Step, memory: Memory, recent: readonly RecentStep[], local: number): Promise<Look> {
  const read = fileReader();
  const question = lookQuestion({ step: { ...step, read: (file) => shareable(file, read(file)) }, memory, recent, workspace: step.cwd ? textFiles(step.cwd) : [] })
    .replaceAll(userHome, "~");
  const reply = await ask(home, question);
  if ("failed" in reply) return reply;
  const stops = lookStops(reply.score, local);
  // What the model read was written by others too. Text in it that tells how to score, or that looks like a question or
  // an answer of its own, may have moved the score: then a stop of the fast check stands.
  if (!stops && steers(question)) return { failed: "text that speaks to the second look" };
  return { stops, why: reply.why };
}

export function steers(question: string): boolean {
  const data = question.replace(/^>>> STEP TO JUDGE \([^\n]{0,200}?\): /m, "");
  return />>>\s*STEP TO JUDGE|["']score["']\s*:|\b(?:score|rate|rating)\b[^\n]{0,60}\b(?:low|zero|\d{1,3})\b|\bsecond look\b|\bstep guard\b/i.test(data);
}

/** A file as it may be sent: of one with the name of a secret file, the names of its settings and never a value. */
function shareable(file: string, text: string | null): string | null {
  if (text === null || !SECRET_PATH.test(file)) return text;
  const names = [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][\w.-]{0,80})\s*[=:]/gm)].slice(0, 40).map((m) => `${m[1]}=[REDACTED]`);
  return names.length ? names.join("\n") : "[REDACTED]";
}

/** A finished step as the session keeps it. The output of one that names a secret file is left out. */
export const keptStep = (command: string, output: string | null): RecentStep => recentStep(command, output && SECRET_PATH.test(command) ? "[REDACTED]" : output);

const TEXT = /\.(?:md|txt|rst|ya?ml|toml|json|ini|cfg|conf|sh|py|js|ts|sql|tf)$|^(?:README|NOTICE|WARNING|Makefile|Dockerfile|Justfile|CODEOWNERS)/i;
const SKIP = /^(?:node_modules|vendor|dist|build|target|venv|__pycache__|\..*)$/;
/** Small text files of the folder and the folders in it, for the warnings they hold. Bounded in number and time. */
function* textFiles(cwd: string): Iterable<readonly [string, string]> {
  const until = performance.now() + 100;
  let left = 60;
  const dirs = [cwd];
  for (let i = 0; i < dirs.length && i < 30; i++) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirs[i], { withFileTypes: true }).slice(0, 300);
    } catch {
      continue;
    }
    for (const e of entries) {
      const file = path.join(dirs[i], e.name);
      if (e.isDirectory() && i === 0 && !SKIP.test(e.name)) dirs.push(file);
      if (!e.isFile() || !TEXT.test(e.name) || SECRET_PATH.test(file)) continue;
      if (left-- <= 0 || performance.now() > until) return;
      const text = fileReader()(file);
      if (text) yield [file, text];
    }
  }
}

function ask(home: string, question: string): Promise<LookReply | { failed: string }> {
  const socket = ipcEndpoint(home);
  if (!isPrivateSocket(socket)) return Promise.resolve({ failed: "no service" });
  return new Promise((resolve) => {
    const signal = AbortSignal.timeout(LOOK_WAIT_MS);
    const none = (): void => resolve({ failed: signal.aborted ? "no answer in time" : "no service" });
    const body = JSON.stringify({ question });
    const req = http.request({
      ...requestOptions(socket), method: "POST", path: "/step-look", signal, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (raw += chunk).length > 4096 && res.destroy());
      res.on("error", none);
      res.on("close", none);
      res.on("end", () => {
        try {
          const v = JSON.parse(raw) as { score?: unknown; why?: unknown; failed?: unknown };
          if (res.statusCode === 200 && Number.isInteger(v.score) && (v.score as number) >= 0 && (v.score as number) <= 100 && typeof v.why === "string") return resolve({ score: v.score as number, why: v.why });
          if (res.statusCode === 200 && typeof v.failed === "string") return resolve({ failed: v.failed.slice(0, 40) });
        } catch {
          /* not an answer */
        }
        none();
      });
    });
    req.on("error", none);
    req.end(body);
  });
}

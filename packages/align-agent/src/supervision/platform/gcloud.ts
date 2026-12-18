// Google Cloud, read through the person's own gcloud CLI (D5, PLAN B9 and PR 5 task 4). The watchdog asks one thing:
// what state is this virtual machine in, and when was it created. Nothing here changes a machine.
//
// One question is one run of `gcloud` through the ExecPort (platform/exec.ts): an argument vector, never a shell, with
// a time limit and an output limit. This module never starts a program itself.
//
//   instance  gcloud compute instances describe <name> [--zone <zone>] [--project <project>]
//               --format=value(status,creationTimestamp)
//   tpu       gcloud compute tpus tpu-vm describe <name> [--zone <zone>] [--project <project>]
//               --format=value(state,createTime)
//
// Rules:
//   - The name, zone and project are checked again here against the patterns a lease watch is stored under
//     (engine/watches.ts GCE_NAME, GCE_ZONE, GCP_PROJECT) before any argument is built. A value that fails never
//     reaches a command line: no program runs.
//   - A lease with no zone is asked about with no --zone, so gcloud's own default zone applies, as it did when the
//     machine was created.
//   - The environment is the caller's plus CLOUDSDK_CORE_DISABLE_PROMPTS=1, so gcloud never waits for a person.
//   - On Windows nothing runs and the answer is `unsupported`: gcloud there is a command script, which Align does not
//     start (B9: no program is started through cmd.exe).
//   - The answer carries the creation time, so the caller can leave alone a machine that is older than its lease row
//     (a lease row means a create command ran, not that it made this machine).
//   - What gcloud prints on stderr is read only to tell the failures apart. It is never stored and never returned:
//     every failure carries one of the fixed sentences below. `not_found` is answered only when gcloud names this
//     machine as the thing that was not found; a missing project, zone or permission is an `error`, because the
//     machine may still be running.
//
// Nothing here touches the OS at import time.
import { GCE_NAME, GCE_ZONE, GCP_PROJECT } from "../engine/watches.ts";
import { realExec, type ExecPort } from "./exec.ts";

export type CloudFailure = "not_installed" | "not_found" | "unsupported" | "error";
export interface CloudSpec {
  resource: "instance" | "tpu";
  name: string;
  /** null: the command that created the machine named no zone. */
  zone: string | null;
  project: string | null;
}
export type CloudState =
  /** `state` is gcloud's own word (RUNNING, TERMINATED, READY, ...); `created_at_ms` is null when gcloud gave no time. */
  | { ok: true; state: string; created_at_ms: number | null }
  | { ok: false; reason: CloudFailure; note: string };

export interface CloudPort {
  state(spec: CloudSpec): Promise<CloudState>;
}

export const GCLOUD_TIMEOUT_MS = 20_000;
export const GCLOUD_MAX_BUFFER = 256 * 1024;
/** The variable added to every gcloud run. */
export const GCLOUD_ENV: Readonly<Record<string, string>> = Object.freeze({ CLOUDSDK_CORE_DISABLE_PROMPTS: "1" });
/** The one sentence each failure carries. Nothing gcloud printed is ever part of a note. */
export const GCLOUD_NOTES: Readonly<Record<CloudFailure, string>> = Object.freeze({
  not_installed: "The Google Cloud CLI (gcloud) is not installed.",
  not_found: "Google Cloud has no such machine in that zone and project.",
  unsupported: "Align could not check the VM state on Windows.",
  error: "The Google Cloud CLI reported an error.",
});
/** Notes of an `error` with a known cause: a refused value, a missing sign-in, no zone to look in, no answer in time, an unreadable answer. */
export const GCLOUD_INVALID_NOTE = "That is not a valid machine name, zone or project, so nothing was asked.";
export const GCLOUD_SIGN_IN_NOTE = "Sign in with `gcloud auth login`.";
export const GCLOUD_NO_ZONE_NOTE = "The machine was created with no zone named and gcloud has no default zone, so Align could not look it up.";
export const GCLOUD_TIMEOUT_NOTE = "Google Cloud did not answer in time.";
export const GCLOUD_UNREADABLE_NOTE = "Google Cloud's answer could not be read.";

const STATE = /^[A-Z][A-Z_]{0,39}$/;
const SIGN_IN_WORDS = /gcloud auth login|do not currently have an active account|reauthentication|credentials/i;
const NO_ZONE_WORDS = /underspecified resource|specify the \[?--zone/i;

const fail = (reason: CloudFailure, note: string = GCLOUD_NOTES[reason]): CloudState => ({ ok: false, reason, note });

/**
 * True when gcloud said this machine itself was not found: its message names the resource path, which ends in
 * `instances/<name>` (or `nodes/<name>` for a TPU VM). A project or zone that was not found, or a permission that is
 * missing, is not this: the machine may still be running, so those stay `error`.
 */
function machineGone(spec: CloudSpec, stderr: string): boolean {
  const tail = spec.resource === "instance" ? `instances/${spec.name}` : `nodes/${spec.name}`;
  const at = stderr.indexOf(tail);
  if (at < 0) return false;
  // The path must end at the name and be the thing that was not found ("instances/gpu-test-1' was not found"): a
  // longer name, or a path that some other sentence mentions, is not this machine being gone.
  return /^['"\]]?\s+(?:was not found|does not exist|not found)\b/i.test(stderr.slice(at + tail.length, at + tail.length + 40));
}

/** The arguments of one describe call, or null when a value is not what a lease may hold. */
export function describeArgs(spec: CloudSpec): string[] | null {
  if (!spec || typeof spec !== "object") return null;
  if (spec.resource !== "instance" && spec.resource !== "tpu") return null;
  if (typeof spec.name !== "string" || !GCE_NAME.test(spec.name)) return null;
  if (spec.zone !== null && (typeof spec.zone !== "string" || !GCE_ZONE.test(spec.zone))) return null;
  if (spec.project !== null && (typeof spec.project !== "string" || !GCP_PROJECT.test(spec.project))) return null;
  const args = spec.resource === "instance" ? ["compute", "instances", "describe", spec.name] : ["compute", "tpus", "tpu-vm", "describe", spec.name];
  if (spec.zone !== null) args.push("--zone", spec.zone);
  if (spec.project !== null) args.push("--project", spec.project);
  args.push(spec.resource === "instance" ? "--format=value(status,creationTimestamp)" : "--format=value(state,createTime)");
  return args;
}

/**
 * The Google Cloud port. `deps.env` is the environment gcloud runs in (GCLOUD_ENV is added to it); `deps.platform`
 * decides the Windows answer; `deps.exec` runs the program (default: the real ExecPort over that environment).
 */
export function gcloudPort(deps: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; exec?: ExecPort; timeoutMs?: number }): CloudPort {
  const env: NodeJS.ProcessEnv = { ...deps.env, ...GCLOUD_ENV };
  const timeoutMs = typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : GCLOUD_TIMEOUT_MS;
  let exec = deps.exec;
  return {
    async state(spec) {
      const args = describeArgs(spec);
      if (!args) return fail("error", GCLOUD_INVALID_NOTE);
      if (deps.platform === "win32") return fail("unsupported");
      exec ??= realExec(env);
      const res = await exec("gcloud", args, { timeoutMs, maxBuffer: GCLOUD_MAX_BUFFER, env });
      if (res.timedOut) return fail("error", GCLOUD_TIMEOUT_NOTE);
      if (res.overflow) return fail("error", GCLOUD_UNREADABLE_NOTE);
      if (res.code === 127) return fail("not_installed");
      if (res.code !== 0) {
        if (machineGone(spec, res.stderr)) return fail("not_found");
        if (NO_ZONE_WORDS.test(res.stderr)) return fail("error", GCLOUD_NO_ZONE_NOTE);
        if (SIGN_IN_WORDS.test(res.stderr)) return fail("error", GCLOUD_SIGN_IN_NOTE);
        return fail("error");
      }
      // value(a,b) prints the two values on one line, separated by a tab.
      const [state, created] = res.stdout.trim().split(/\s+/);
      if (!state || !STATE.test(state)) return fail("error", GCLOUD_UNREADABLE_NOTE);
      const at = created ? Date.parse(created) : Number.NaN;
      return { ok: true, state, created_at_ms: Number.isFinite(at) ? at : null };
    },
  };
}

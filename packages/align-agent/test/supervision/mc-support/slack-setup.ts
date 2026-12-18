// TEST SUPPORT. Set Slack up for a supervision home the way a person does: through `align remote slack setup`
// (remoteCommand), with a signed cli_override confirmation from an approval key in <supervision home>/approvals, so the
// settings file names an approval that a real align-d (startDaemon, the pinned verifier of D33) accepts. Settings
// written with writeSlackConfig alone name no approval, and align-d does not use them. The key is the software key
// test double (v3-support/software-helper.ts, one per home through mission-on.ts testKeyFor): SYNTHETIC, with no
// person and no window. Slack is a scripted fetch that answers the two setup calls; nothing connects to a host.
// Run it before startDaemon: align-d pins the approval key it finds at its start.
import fs from "node:fs";
import path from "node:path";
import { v3ApprovalPort } from "../../../src/supervision/engine/confirm.ts";
import { pinFile, readPinFile } from "../../../src/supervision/engine/lock-watch.ts";
import { readSlackConfig, type SlackConfig } from "../../../src/supervision/remote/config.ts";
import { remoteCommand } from "../../../src/supervision/remote-cli.ts";
import { APP_TOKEN, APPROVER, BOT_TOKEN, CHANNEL, SOCKET_URL, TEAM } from "./fake-slack.ts";
import { testKeyFor } from "./mission-on.ts";

/**
 * Run `align remote slack setup` for this supervision home as the person at a terminal who types both synthetic tokens
 * and approves the window. Returns the settings it saved (they name the approval). Throws when it does not succeed.
 * Unless `pin` is false it also leaves the pin file an align-d that had seen this key would have written.
 */
export async function setUpSlackAsPerson(home: string, o: { approvers?: readonly string[]; channel?: string; team?: string; now?: () => number; pin?: boolean } = {}): Promise<SlackConfig> {
  const now = o.now ?? Date.now;
  const env: NodeJS.ProcessEnv = { HOME: path.dirname(home), ALIGN_HOME: home };
  const port = v3ApprovalPort(env, { helper: testKeyFor(home, now), now, platform: "darwin", io: { err: () => {} } });
  const typed = [APP_TOKEN, BOT_TOKEN];
  const answers: Record<string, unknown> = { "auth.test": { ok: true, team_id: o.team ?? TEAM, user_id: "U0BOT00001" }, "apps.connections.open": { ok: true, url: SOCKET_URL } };
  const doFetch = (async (input: unknown) => {
    const url = String(input);
    const answer = answers[url.slice(url.lastIndexOf("/") + 1)];
    if (answer === undefined) throw new Error(`synthetic Slack: no answer for ${url}`);
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let err = "";
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  let code: number;
  try {
    code = await remoteCommand(["slack", "setup", "--channel", o.channel ?? CHANNEL, "--allow", (o.approvers ?? [APPROVER]).join(",")], env, {
      personPresent: true, approvalPort: port, now, platform: "darwin", fetch: doFetch, prompt: async () => typed.shift() ?? null,
      out: () => {}, err: (s) => void (err += s), health: async () => null,
    });
  } finally {
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
  const read = readSlackConfig(home);
  if (code !== 0 || read.state !== "ok" || !read.cfg.proof_id) throw new Error(`test setup: align remote slack setup did not succeed (exit ${code}): ${err}`);
  // A machine whose align-d already knows this key: without the pin file, an align-d started next pins the key it
  // finds and raises its "An approval key was set up" notice, which is not what a Slack test is about.
  if (o.pin !== false && !readPinFile(home)) fs.writeFileSync(pinFile(home), `${JSON.stringify({ v: 1, device_id: testKeyFor(home, now).deviceId, pinned_at: now() })}\n`, { mode: 0o600 });
  return read.cfg;
}

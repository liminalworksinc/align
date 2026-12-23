// Turn mission mode on for a test the way a person does from PR 3 on (align mission enable, D34): through
// missionCommand, with a signed cli_override confirmation from an approval key in <supervision home>/approvals, so the
// switch names a proof that align-d's check (lock-watch.ts missionModeCheck) verifies. A switch written with
// setMissionMode alone has no proof, and a running align-d reads it as off. The key is the software key test double
// (v3-support/software-helper.ts): a throwaway in-memory P-256 key, SYNTHETIC, one per supervision home, with no person
// and no window involved.
import path from "node:path";
import { v3ApprovalPort, v3ProofVerifier } from "../../../src/supervision/engine/confirm.ts";
import { missionCommand } from "../../../src/supervision/mission-cli.ts";
import { readMissionMode } from "../../../src/supervision/mission-mode.ts";
import { softwareHelper, type SoftwareHelper } from "../v3-support/software-helper.ts";
import { terminalKeyHelper } from "./approval-key.ts";

const KEYS = new Map<string, SoftwareHelper>();

/** The software key double that signs for this supervision home (set up on first use). */
export function testKeyFor(home: string, now: () => number = Date.now): SoftwareHelper {
  let helper = KEYS.get(home);
  if (!helper) KEYS.set(home, (helper = softwareHelper(now)));
  return helper;
}

/**
 * Run `align mission enable` for this supervision home as the person at a terminal who approves the window. Returns
 * the proof id the switch now names. Throws when the command does not succeed. stdout and stdin read as a terminal only
 * while it runs (confirmCli asks requirePersonFor with no override); the env holds no agent marker. With
 * `opts.allowSpawn` it runs `align mission enable --allow-spawn` (D38: the person's opt-in for the spawn rung). With
 * `opts.softwareKey` it sets up a software key and signs with it, as Linux does and as a program can that acts as Linux.
 */
export async function enableMissionAsPerson(home: string, now: () => number = Date.now, opts: { allowSpawn?: boolean; softwareKey?: boolean } = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { HOME: path.dirname(home), ALIGN_HOME: home };
  const port = opts.softwareKey
    ? v3ApprovalPort(env, { helper: terminalKeyHelper(home, { passphrase: "synthetic-passphrase-3", now }), now, platform: "linux", allowSoftwareKey: true, io: { err: () => {} } })
    : v3ApprovalPort(env, { helper: testKeyFor(home, now), now, platform: "darwin", io: { err: () => {} } });
  const verifier = opts.softwareKey ? v3ProofVerifier(home, { now, accepts: () => true }) : null;
  let err = "";
  const before = { out: process.stdout.isTTY, in: process.stdin.isTTY };
  process.stdout.isTTY = true;
  process.stdin.isTTY = true;
  let code: number;
  try {
    code = await missionCommand(opts.allowSpawn ? ["enable", "--allow-spawn"] : ["enable"], env, { personPresent: true, approvalPort: port, ...(verifier ? { verifier } : {}), now, io: { out: () => {}, err: (s) => void (err += s) } });
  } finally {
    verifier?.close();
    process.stdout.isTTY = before.out;
    process.stdin.isTTY = before.in;
  }
  const mode = readMissionMode(home);
  const proof = mode?.proof_id ?? null;
  if (opts.allowSpawn && mode?.allow_spawn !== true) throw new Error(`test setup: align mission enable --allow-spawn did not allow spawning: ${err}`);
  if (code !== 0 || !proof) throw new Error(`test setup: align mission enable did not succeed (exit ${code}): ${err}`);
  return proof;
}

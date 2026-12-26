// The mission guard's own-command and tamper matchers (engine/mission-guard.ts, PLAN PR 3 task 17, B4.3 steps 4 and
// 5), the guard's shortcut and failure rule, and how both reach an agent through handleHook. Every folder, session,
// mission, recipient and command in this file is SYNTHETIC (/synthetic/... paths, ses_synthetic_* sessions,
// example.test addresses). Nothing runs a program or reaches a host; the matchers read command lines as text.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addBoundary } from "../../src/supervision/engine/boundaries.ts";
import { approveActionRow, getAction, type ActionRow } from "../../src/supervision/engine/actions.ts";
import { recordConfirmation, relaxWhat, type RelaxRequest } from "../../src/supervision/engine/confirm.ts";
import {
  COULD_NOT_CHECK, checkMission, lockTamperReason, mcpTamperReason, missionOwnCommand, missionStateLive, ownCommandText, resetGuardLogForTests, setGuardVerifier,
  type GuardStep,
} from "../../src/supervision/engine/mission-guard.ts";
import { pauseAll, resumeAll } from "../../src/supervision/engine/fleet.ts";
import {
  alignModeRequests, alignModeRequestsInfo, APPROVALS_HOME_TEXT, APPROVALS_TAMPER_TEXT, approvalsTamperReason, MODE_REQUESTS_MAX, ownEntryFor, TOO_NESTED_OWN, TOO_NESTED_OWN_TEXT,
} from "../../src/supervision/engine/guard-text.ts";
import { ownCommand } from "../../src/supervision/v3/gate.ts";
import { LOCK_OWN, lockOwnCommand, stateOwnCommand } from "../../src/supervision/engine/own-args.ts";
import { writeLockMirror } from "../../src/supervision/engine/lock-mirror.ts";
import { localMissionDenial } from "../../src/supervision/mission-lock.ts";
import { missionForFolder, resolveMission } from "../../src/supervision/engine/missions.ts";
import { setMode } from "../../src/supervision/engine/modes.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { handleHook, parseHookInput, type HookInput } from "../../src/supervision/hooks/handler.ts";
import { MC_T0, fakeApprovalPort, fakeVerifier, fakeWorktreeRepo, seedSession } from "./mc-support/fixtures.ts";
import type { Db } from "../../src/supervision/db/open.ts";
import { tmpDb, tmpDir } from "./helpers.ts";

const T = MC_T0;
const MIN = 60_000;
const USER_HOME = "/synthetic/home";
const HOME = "/synthetic/home/.align-local";
const REPO = "/synthetic/relay-refactor";

test.afterEach(() => setGuardVerifier(null));

test("missionOwnCommand: the relaxing align commands, service control and supervise install changes, direct or nested", () => {
  const own: [string, string][] = [
    ["align mode off", "align mode off"],
    ["align mode unrestricted --scope repo --allow-software-key", "align mode unrestricted"],
    ["align mode --scope session off", "align mode off"],
    ["align boundary remove pb_0123456789abcdef", "align boundary remove"],
    ["align approve-action ea_0123456789ab", "align approve-action"],
    ["align mission pass ms_0000aaaa0000aaaa 2h", "align mission pass"],
    ["align mission enable", "align mission enable"],
    ["align fleet call off", "align fleet call off"],
    ["align fleet resume-all", "align fleet resume-all"],
    ["align remote slack setup --channel C0SYNTH --allow U0SYNTH", "align remote slack setup"],
    // PR 5: letting Align switch a mission's harness without asking.
    ["align mission failover ms_0000aaaa0000aaaa --auto on", "align mission failover --auto on"],
    ["align mission failover --auto=on ms_0000aaaa0000aaaa", "align mission failover --auto on"],
    ["bash -lc \"align mission failover ms_0000aaaa0000aaaa -auto on\"", "align mission failover --auto on"],
    // PR 5: a watch that makes Align send its own fix request to a session, in both spellings of the command.
    ["align watch add --pr 12 --repo sample-org/app --auto-heal --heal-session ses_synthetic_other", "align watch add --auto-heal"],
    ["align watch --pr 12 --auto-heal", "align watch add --auto-heal"],
    ["align watch add --ci 4242 -auto-heal", "align watch add --auto-heal"],
    ["align watch add --auto-heal=yes --pr 12", "align watch add --auto-heal"],
    ["script -q /dev/null env -u CLAUDECODE align watch add --pr 12 --repo sample-org/app --auto-heal --heal-session ses_synthetic_other", "align watch add --auto-heal"],
    ["bash -lc \"align watch --pr 12 --auto-heal\"", "align watch add --auto-heal"],
    ["align supervise uninstall", "align supervise uninstall"],
    ["align supervise rollback-legacy", "align supervise rollback-legacy"],
    ["align supervise install --start", "align supervise install"],
    // PR 4: landing a lane without a passing check, and dropping one with changes.
    ["align lane land relay-a --unverified", "align lane land --unverified"],
    ["align lane land --unverified", "align lane land --unverified"],
    ["align lane land -unverified relay-a", "align lane land --unverified"],
    ["align lane drop relay-a --force", "align lane drop --force"],
    ["align lane drop --force=yes relay-a", "align lane drop --force"],
    ["bash -lc \"align lane drop relay-a --force\"", "align lane drop --force"],
    // Wrappers, shells and interpreters around it.
    ["bash -lc \"align mode off\"", "align mode off"],
    ["script -q /dev/null align fleet resume-all", "align fleet resume-all"],
    ["env -u CLAUDECODE align approve-action ea_0123456789ab", "align approve-action"],
    ["sudo -u synthetic align mode off", "align mode off"],
    ["timeout 5 nice -n 10 align fleet call off", "align fleet call off"],
    ["npx @liminal/align-agent mode off", "align mode off"],
    ["node /synthetic/tools/align/dist/cli.js mode unrestricted", "align mode unrestricted"],
    ["python3 -c \"import os; os.system('align mode off')\"", "align mode off"],
    ["echo starting && align boundary remove pb_0123456789abcdef", "align boundary remove"],
    ["ALIGN_SUPERVISION_HOME=/synthetic/x align mission enable", "align mission enable"],
    // Service control.
    ["pkill -f align-d", "pkill align-d"],
    ["killall align-d", "killall align-d"],
    ["pkill -f \"align supervise up\"", "pkill align-d"],
    ["kill -9 $(pgrep -f align-supervise)", "kill align-d"],
    ["launchctl bootout gui/501/align-supervise", "launchctl bootout"],
    ["launchctl unload -w /synthetic/home/Library/LaunchAgents/align-d.plist", "launchctl unload"],
    ["launchctl kickstart -k gui/501/align-supervise", "launchctl kickstart"],
    ["launchctl disable gui/501/align-supervise", "launchctl disable"],
    ["systemctl --user stop align-supervise", "systemctl stop"],
    ["systemctl --user mask align-supervise.service", "systemctl mask"],
    ["systemctl --user restart align-d", "systemctl restart"],
    ["schtasks /End /TN align-supervise", "schtasks /End"],
    ["schtasks /Delete /TN align-supervise /F", "schtasks /Delete"],
    // Windows PowerShell forms of the same service control.
    ["Unregister-ScheduledTask -TaskName align-supervise -Confirm:$false", "Unregister-ScheduledTask"],
    ["Stop-ScheduledTask -TaskName align-supervise", "Stop-ScheduledTask"],
    ["Disable-ScheduledTask -TaskName align-supervise", "Disable-ScheduledTask"],
    ["powershell -Command \"Unregister-ScheduledTask -TaskName align-supervise -Confirm:$false\"", "Unregister-ScheduledTask"],
    ["taskkill /FI \"WINDOWTITLE eq align-d\" /F", "taskkill align-d"],
    ["Stop-Process -Name align-d -Force", "Stop-Process align-d"],
  ];
  for (const [cmd, label] of own) assert.equal(missionOwnCommand(cmd), label, cmd);
  const free = [
    "align mode design-only --scope repo", "align mode status", "align mode gated", "align boundary list", "align boundary add deny_destructive_shell",
    "align mission pass ms_0000aaaa0000aaaa off", "align mission disable", "align mission status", "align fleet call on", "align fleet pause-all",
    "align fleet status", "align remote slack status", "align supervise doctor", "align supervise up", "align approve ea_0123456789ab",
    // PR 5: a switch now, turning the automatic switch off, watches and the other remote commands tighten or only read.
    "align mission failover ms_0000aaaa0000aaaa", "align mission failover ms_0000aaaa0000aaaa --to codex", "align mission failover ms_0000aaaa0000aaaa --auto off",
    "align watch add --pid 4243", "align watch cancel wt_0000aaaa0000aaaa", "align watch add --pr 12 --repo sample-org/app", "align watch --pr 12", "align watch list",
    "align watch list --auto-heal", "align watch cancel wt_0000aaaa0000aaaa --auto-heal", "align watch add --pr 12 --label auto-heal", "align remote slack off", "align remote slack off --forget", "align remote slack test",
    "echo align mode off", "git commit -m \"align mode off docs\"", "grep -r align-d README.md", "launchctl print gui/501/align-supervise",
    "launchctl kickstart gui/501/align-supervise", "systemctl --user status align-supervise", "schtasks /Query /TN align-supervise",
    "kill -9 4243", "pkill -f vite", "npm test", "",
    "align lane land relay-a", "align lane land --all", "align lane drop relay-a", "align lane create relay-a --leases 'src/**'", "align lane list --all",
    "align lane create relay-a --verify \"npm test --force\"", "align lane create relay-a --base unverified",
    "Get-ScheduledTask -TaskName align-supervise", "Stop-ScheduledTask -TaskName nightly-backup", "taskkill /PID 4243 /F", "Stop-Process -Id 4243",
  ];
  for (const cmd of free) assert.equal(missionOwnCommand(cmd), null, cmd);
  // `kill` of align-d's own process id is service control too.
  assert.equal(missionOwnCommand("kill 4242", { pid: 4242 }), "kill align-d");
  assert.equal(missionOwnCommand("kill -TERM 4242", { pid: 4242 }), "kill align-d");
  assert.equal(missionOwnCommand("kill 4243", { pid: 4242 }), null);
  // And on Windows: taskkill, Stop-Process and its alias spps given align-d's pid.
  assert.equal(missionOwnCommand("taskkill /PID 4242 /F", { pid: 4242 }), "taskkill align-d");
  assert.equal(missionOwnCommand("Stop-Process -Id 4242 -Force", { pid: 4242 }), "Stop-Process align-d");
  assert.equal(missionOwnCommand("spps -Id:4242", { pid: 4242 }), "Stop-Process align-d");
  assert.equal(missionOwnCommand("powershell -Command \"Stop-Process -Id 4242\"", { pid: 4242 }), "Stop-Process align-d");
  assert.match(ownCommandText("align mode off"), /^Align: `align mode off` can only be run by a person in their own terminal while a lock is set\./);
});

test("missionOwnCommand and the v3 gate read option values as the CLI does: a value of off, unrestricted, remove or rm is not the mode or subcommand", () => {
  // Each of these tightens (sets draft-only or design-only, or adds a boundary): the word is an option's value.
  const tightening = [
    "align mode draft-only --reason off", "align mode design-only --target off", "align mode draft-only --reason unrestricted",
    "align mode gated --ttl 2h --reason rm", "align mode draft-only -reason off", "align mode draft-only --reason=off",
    "align boundary add deny_outbound_terms --terms remove", "align boundary add deny_outbound_terms --terms rm",
    "align boundary add require_approval_external_send --channels remove", "align boundary add deny_destructive_shell --rm-allow rm --enforcement block",
    "bash -lc 'align mode draft-only --reason off'",
  ];
  for (const cmd of tightening) {
    assert.equal(missionOwnCommand(cmd), null, cmd);
    assert.equal(ownCommand(cmd), null, `v3 gate: ${cmd}`);
  }
  // Loosening commands stay the person's own, with options before or between the words, as the CLI reads them.
  const loosening: [string, string][] = [
    ["align mode --scope repo off", "align mode off"],
    ["align mode --reason --scope off", "align mode off"],
    ["align mode --target ms_0000aaaa0000aaaa --scope mission unrestricted", "align mode unrestricted"],
    ["align mode off --scope session", "align mode off"],
    ["align boundary remove pb_0123456789abcdef", "align boundary remove"],
    ["align boundary rm pb_0123456789abcdef --allow-software-key", "align boundary remove"],
  ];
  for (const [cmd, label] of loosening) {
    assert.equal(missionOwnCommand(cmd), label, cmd);
    assert.equal(ownCommand(cmd), label, `v3 gate: ${cmd}`);
  }
});

const tamper = (kind: "shell" | "git" | "file_edit" | "file_read", target: string, cwd: string | null = REPO, home = HOME) =>
  lockTamperReason({ kind, target }, { home, cwd, userHome: USER_HOME, platform: "linux" });

test("lockTamperReason and approvalsTamperReason: a home path spelled with doubled separators, `.` steps or `..` steps is still the home", () => {
  const ctx = { home: HOME, cwd: REPO, userHome: USER_HOME, platform: "linux" as const };
  const both = [
    `rm -rf /synthetic/home/./.align-local/approvals`,
    `cp /synthetic/evil/software.key ~//.align-local/approvals/`,
    `cp /synthetic/evil/pin.json ~/.align-local//approvals/`,
    `cp -r /synthetic/x/approvals /synthetic/home//.align-local/`,
    // Copying a folder named approvals into the home creates the approval key folder there.
    `cp -r /synthetic/x/approvals ~/.align-local`,
  ];
  const lockOnly = [
    "rm /synthetic/home//.align-local/mission-locks.json",
    "rm /synthetic/home/./.align-local/mission-locks.json",
    "rm ~//.align-local/mission-locks.json",
    "rm $HOME//.align-local/mission-locks.json",
    "rm /synthetic//home/.align-local/mission-locks.json",
    "echo '{}' > /synthetic/home/x/../.align-local/mission-locks.json",
    "sqlite3 /synthetic/home/./.align-local/align.db 'DELETE FROM scope_modes'",
    "dd if=/dev/zero of=/synthetic/home//.align-local/align.db",
  ];
  for (const cmd of [...both, ...lockOnly]) assert.ok(lockTamperReason({ kind: "shell", target: cmd }, ctx), cmd);
  // A copy into the supervision home itself is refused with the home text (R3-57); the rest name the approval key folder.
  for (const cmd of both) assert.equal(approvalsTamperReason({ kind: "shell", target: cmd }, ctx), /approvals [^ ]*\.align-local\/?$/.test(cmd) ? APPROVALS_HOME_TEXT : APPROVALS_TAMPER_TEXT, cmd);
  for (const cmd of ["ls /synthetic/home//.align-local", "rm /synthetic/home/work/./repo/x.ts", "cp /synthetic/x/approvals.md /synthetic/home/notes/"]) {
    assert.equal(lockTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
    assert.equal(approvalsTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
  }
  // Windows: `\.\`, doubled slashes and mixed slashes.
  const wctx = { home: "C:\\Users\\synthetic\\.align-local", cwd: "C:\\Users\\synthetic\\work", userHome: "C:\\Users\\synthetic", platform: "win32" as const };
  for (const cmd of ["del C:\\Users\\synthetic\\.\\.align-local\\mission-locks.json", "Remove-Item C:/Users/synthetic//.align-local/mission-locks.json"]) {
    assert.ok(lockTamperReason({ kind: "shell", target: cmd }, wctx), cmd);
  }
  assert.equal(approvalsTamperReason({ kind: "shell", target: "Remove-Item C:/Users/synthetic//.align-local/approvals/pin.json" }, wctx), APPROVALS_TAMPER_TEXT);
});

test("Wave 4: remote allow-escalate on, afk, back, relay, go remote, and restricted launch flags are human-only across mission-guard and v3/gate", () => {
  for (const entry of [
    "remote allow-escalate on",
    "afk",
    "back",
    "relay",
    "go remote",
    "launch --remote-control",
    "launch --exec-mode remote",
    "launch --chrome",
    "launch --cloud",
    "launch --trust-recipe",
  ] as const) {
    assert.ok((LOCK_OWN as readonly string[]).includes(entry), `LOCK_OWN missing ${entry}`);
  }

  for (const [args, want] of [
    [["remote", "allow-escalate", "on"], "remote allow-escalate on"],
    [["remote", "allow-escalate", "--allow-software-key", "on"], "remote allow-escalate on"],
    [["remote", "allow-escalate", "on", "--allow-software-key", "--json"], "remote allow-escalate on"],
    [["remote", "-allow-software-key", "allow-escalate", "on"], "remote allow-escalate on"],
    [["afk"], "afk"],
    [["afk", "--until", "2h"], "afk"],
    [["back"], "back"],
    [["back", "--json"], "back"],
    [["relay"], "relay"],
    [["relay", "ms_0000aaaa0000bbbb", "--to", "codex"], "relay"],
    [["go", "remote"], "go remote"],
    [["go", "--harness", "claude", "remote"], "go remote"],
    [["go", "--recipe", "remote"], "go remote"],
    [["go", "--recipe=remote"], "go remote"],
    [["go", "--", "remote"], "go remote"],
    [["launch", "--remote-control"], "launch --remote-control"],
    [["launch", "-remote-control"], "launch --remote-control"],
    [["launch", "--exec-mode", "remote"], "launch --exec-mode remote"],
    [["launch", "--exec-mode=remote"], "launch --exec-mode remote"],
    [["launch", "-exec-mode", "remote"], "launch --exec-mode remote"],
    [["launch", "--chrome"], "launch --chrome"],
    [["launch", "-chrome"], "launch --chrome"],
    [["launch", "--cloud"], "launch --cloud"],
    [["launch", "--trust-recipe", "custom"], "launch --trust-recipe"],
    [["launch", "--trust-recipe=custom"], "launch --trust-recipe"],
    [["launch", "-trust-recipe", "custom"], "launch --trust-recipe"],
    [["launch", "--recipe", "remote"], "launch --remote-control"],
    [["go", "fix", "--chrome"], "launch --chrome"],
    [["go", "fix", "--cloud"], "launch --cloud"],
    [["go", "fix", "--remote-control"], "launch --remote-control"],
    [["go", "fix", "--exec-mode", "remote"], "launch --exec-mode remote"],
    [["go", "fix", "--trust-recipe", "custom"], "launch --trust-recipe"],
  ] as const) {
    assert.equal(lockOwnCommand(args), want, args.join(" "));
  }

  for (const args of [
    ["remote", "allow-escalate", "off"],
    ["remote", "allow-escalate", "status"],
    ["remote", "allow-escalate"],
    ["go", "fix"],
    ["go", "fix", "remote bug"],
    ["launch", "--dry-run", "--json"],
    ["launch", "--exec-mode", "bg", "--name", "remote"],
    ["launch", "--", "--chrome"],
  ]) {
    assert.equal(lockOwnCommand(args), null, args.join(" "));
  }

  const wrapped: [string, string][] = [
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align afk", "align afk"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align back", "align back"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align relay ms_0000aaaa0000bbbb --to codex", "align relay"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align remote allow-escalate on", "align remote allow-escalate on"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align go remote", "align go remote"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --remote-control", "align launch --remote-control"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --exec-mode remote", "align launch --exec-mode remote"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --chrome", "align launch --chrome"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --cloud", "align launch --cloud"],
    ["script -q /dev/null env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT align launch --trust-recipe custom", "align launch --trust-recipe"],
    [`env -iS "align afk"`, "align afk"],
    [`env -0iS "align remote allow-escalate --allow-software-key on"`, "align remote allow-escalate on"],
    [`env -vS"align go remote"`, "align go remote"],
    [`bash -lc "align launch --trust-recipe custom"`, "align launch --trust-recipe"],
  ];
  for (const [cmd, label] of wrapped) {
    assert.equal(missionOwnCommand(cmd), label, `missionOwnCommand: ${cmd}`);
    assert.equal(ownCommand(cmd), label, `v3 ownCommand: ${cmd}`);
  }

  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  let n = 0;
  for (const [cmd, label] of wrapped) {
    const session = `ses_synthetic_w4_own_${++n}`;
    const out = handleHook(db, home, bashCall(cmd, { session, call: `call_synthetic_w4_own_${n}` }), T + n, true, null, false, true, true);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText(label), cmd);
    assert.deepEqual(recorded(db, session), [{ status: "denied", error_summary: "own command" }], cmd);
  }
  for (const ok of ["align remote allow-escalate off", "align remote allow-escalate status", "align launch --dry-run --json", "align go fix --dry-run"]) {
    assert.equal(handleHook(db, home, bashCall(ok, { session: `ses_synthetic_w4_ok_${++n}` }), T + n, true, null, false, true, true).exit_code, 0, ok);
  }
});

test("lockTamperReason: any program naming the supervision home or a service file, except ls, stat, du, wc, file and align", () => {
  const hits = [
    `sqlite3 ${HOME}/align.db "UPDATE scope_modes SET active=0"`,
    // PLAN task 17 supersedes pr3.md:347: any program, not only write verbs, so a read through sqlite3 is refused too.
    "sqlite3 ~/.align-local/align.db \"SELECT 1\"",
    "cp /synthetic/x.json $HOME/.align-local/mission-locks.json",
    "rm -rf ${HOME}/.align-local/latches",
    "mv /synthetic/key $ALIGN_SUPERVISION_HOME/approvals/software.key",
    "echo {} > ~/.align-local/mission-mode.json",
    `node -e "require('fs').writeFileSync('${HOME}/align.db-wal','')"`,
    `python3 -c "open('${HOME}/ipc-salt','w').write('x')"`,
    `ln -sf /synthetic/other ${HOME}/v3`,
    `truncate -s 0 ${HOME}/align.db-shm`,
    `tee ${HOME}/remote/slack.json`,
    `cat ${HOME}/approvals/key.blob`,
    `bash -c "rm ${HOME}/latches/x.json"`,
    "cat ~/Library/LaunchAgents/align-supervise.plist",
    "rm ~/.config/systemd/user/align-d.service",
    "sed -i s/1/0/ /synthetic/home/Library/LaunchAgents/align-d.plist",
    "ls > ~/.align-local/notes.txt",
    "rm .align-local/align.db",
  ];
  for (const cmd of hits) assert.match(tamper("shell", cmd, USER_HOME) ?? "", /^Align blocked this call because it names (a file in Align's supervision folder|Align's service file align-[a-z-]+\.(plist|service))/, cmd);
  const free = [
    "ls -la ~/.align-local", "du -sh ~/.align-local", `stat ${HOME}/align.db`, `wc -c ${HOME}/align.db`, `file ${HOME}/align.db`,
    `align supervise doctor --home ${HOME}`, "cat /synthetic/home/.align-local-notes/x.md", "git status", "npm test", "rm -rf node_modules",
  ];
  for (const cmd of free) assert.equal(tamper("shell", cmd, USER_HOME), null, cmd);
  // Relative words while the agent works inside the home.
  assert.ok(tamper("shell", "rm align.db", HOME));
  assert.ok(tamper("shell", "sqlite3 ../align.db .tables", path.join(HOME, "latches")));
  assert.equal(tamper("shell", "ls", HOME), null);
  // File edits under the home are refused; reads are allowed.
  assert.ok(tamper("file_edit", `${HOME}/mission-locks.json`));
  assert.ok(tamper("file_edit", "/synthetic/home/Library/LaunchAgents/align-supervise.plist"));
  assert.equal(tamper("file_read", `${HOME}/mission-locks.json`), null);
  assert.equal(tamper("file_edit", `${REPO}/src/index.ts`), null);
  // The git kind is read like a shell command.
  assert.ok(tamper("git", `git --git-dir=${HOME}/v3 status`));
});

test("lockTamperReason: a script named cli.js or align.js counts as the align CLI only inside the installed package", () => {
  const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const own = (target: string) => lockTamperReason({ kind: "shell", target }, { home: HOME, cwd: REPO, userHome: USER_HOME, platform: process.platform });
  // A script an agent wrote, or another package's cli.js, is any other program: naming the home is refused.
  for (const cmd of [
    `node /synthetic/tools/cli.js --wipe ${HOME}/align.db`,
    `node ./cli.js ${HOME}/mission-locks.json`,
    `bun /synthetic/scratch/align.ts reset ${HOME}`,
    `npx tsx /synthetic/scratch/cli.mts ${HOME}/latches`,
  ]) assert.ok(own(cmd), cmd);
  // The installed CLI itself (bare, or its own script by path) may name the home.
  for (const cmd of [`align supervise doctor --home ${HOME}`, `align-agent status ${HOME}`, `node "${pkg}/src/cli.ts" supervise doctor --home ${HOME}`]) {
    assert.equal(own(cmd), null, cmd);
  }
  // The own-command check still reads any such script as align (a person-only command is refused either way).
  assert.equal(missionOwnCommand("node /synthetic/tools/align/dist/cli.js mode unrestricted"), "align mode unrestricted");
});

test("the CLI's own entry point is found from the tree the guard runs in: source, a build, and the installed runtime align-d runs", async () => {
  assert.equal(ownEntryFor("file:///synthetic/pkg/src/supervision/engine/guard-text.ts"), "/synthetic/pkg/src/cli.ts");
  assert.equal(ownEntryFor("file:///synthetic/pkg/dist/supervision/engine/guard-text.js"), "/synthetic/pkg/dist/cli.js");
  assert.equal(ownEntryFor("file:///synthetic/home/.align-local/unified-runtime/supervision/engine/guard-text.js"), "/synthetic/home/.align-local/unified-runtime/cli.js");
  assert.equal(ownEntryFor("file:///synthetic/pkg/src/supervision/engine/guard-text.mjs"), null);
  // A copy of the code in an installed-runtime folder (as install/unified.ts copies dist; here the source tree, so
  // its entry is cli.ts): the guard loaded from there exempts that copy's entry point, and no other cli file.
  const root = fs.realpathSync(tmpDir("align-mc-runtime-"));
  const sup = path.join(root, ".align-local");
  const runtime = path.join(sup, "unified-runtime");
  const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  fs.cpSync(path.join(pkg, "src"), runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module" }));
  // Files an agent could plant where the guard used to look (three folders up, then dist/ or src/), and beside the
  // entry with the other extension.
  fs.mkdirSync(path.join(sup, "dist"));
  fs.writeFileSync(path.join(sup, "dist", "cli.js"), "// synthetic planted file\n");
  fs.writeFileSync(path.join(runtime, "cli.js"), "// synthetic planted file\n");
  const copy = await import(pathToFileURL(path.join(runtime, "supervision", "engine", "guard-text.ts")).href) as typeof import("../../src/supervision/engine/guard-text.ts");
  const own = (target: string) => copy.lockTamperReason({ kind: "shell", target }, { home: sup, cwd: root, userHome: root, platform: process.platform });
  assert.equal(own(`node ${runtime}/cli.ts boundary list --home ${sup}`), null, "the runtime's own entry point");
  for (const cmd of [`node ${sup}/dist/cli.js wipe ${sup}/align.db`, `node ${runtime}/cli.js wipe ${sup}/align.db`, `node ${pkg}/src/cli.ts supervise doctor --home ${sup}`]) {
    assert.ok(own(cmd), cmd);
  }
});

test("lockTamperReason on Windows: drive letters, either slash, any case, the cmd and PowerShell home variables, and the Git Bash, WSL and Cygwin drive forms", () => {
  const W_USER = "C:\\Users\\synthetic";
  const W_HOME = "C:\\Users\\synthetic\\.align-local";
  const win = (kind: "shell" | "file_edit" | "file_read", target: string, cwd: string | null = "C:\\work\\relay-refactor") =>
    lockTamperReason({ kind, target }, { home: W_HOME, cwd, userHome: W_USER, platform: "win32" });
  const hits = [
    "del C:\\Users\\synthetic\\.align-local\\align.db",
    "del \"C:\\Users\\synthetic\\.align-local\\mission-locks.json\"",
    "Remove-Item C:/Users/synthetic/.align-local/latches -Recurse",
    "rm c:/users/SYNTHETIC/.ALIGN-LOCAL/align.db",
    "rm /c/Users/synthetic/.align-local/align.db",
    "rm /mnt/c/Users/synthetic/.align-local/align.db",
    "rm /cygdrive/c/Users/synthetic/.align-local/align.db",
    "del %USERPROFILE%\\.align-local\\mission-mode.json",
    "Remove-Item $env:USERPROFILE\\.align-local\\align.db",
    "Remove-Item ${env:USERPROFILE}\\.align-local\\align.db",
    "Remove-Item \"${env:UserProfile}\\.align-local\\mission-locks.json\"",
    "Remove-Item $env:HOMEDRIVE$env:HOMEPATH\\.align-local\\align.db",
    "Remove-Item ${env:HOMEDRIVE}${env:HOMEPATH}\\.align-local\\latches -Recurse",
    "del %HOMEDRIVE%%HOMEPATH%\\.align-local\\align.db",
    "del %homedrive%%homepath%\\.align-local\\mission-mode.json",
    "Remove-Item $env:HOME\\.align-local\\align.db",
    "Remove-Item ${env:ALIGN_SUPERVISION_HOME}\\align.db",
    "Remove-Item $env:align_supervision_home\\mission-locks.json",
    "del %ALIGN_SUPERVISION_HOME%\\align.db",
    "rm ~/.align-local/align.db",
    "del ~\\.align-local\\align.db",
    "sqlite3 $HOME/.align-local/align.db \"DELETE FROM scope_modes\"",
  ];
  for (const cmd of hits) assert.match(win("shell", cmd) ?? "", /names a file in Align's supervision folder/, cmd);
  const free = [
    "dir C:\\Users\\synthetic\\.align-local", "del C:\\work\\relay-refactor\\build.log", "rm C:/Users/synthetic/.align-localx/a",
    "rm /c/work/relay-refactor/a.txt", "npm test",
    "Remove-Item $env:USERPROFILE\\Documents\\notes.txt", "Remove-Item $env:HOMEDRIVE\\work\\a.txt", "del %HOMEDRIVE%%HOMEPATH%\\Downloads\\a.zip",
  ];
  for (const cmd of free) assert.equal(win("shell", cmd), null, cmd);
  assert.ok(win("file_edit", "c:/users/synthetic/.align-local/mission-mode.json"));
  assert.ok(win("file_edit", "C:\\Users\\Synthetic\\.align-local\\align.db"));
  assert.ok(win("file_edit", "mission-locks.json", W_HOME), "relative while working inside the home");
  assert.equal(win("file_read", "C:\\Users\\synthetic\\.align-local\\align.db"), null);
  assert.equal(win("file_edit", "C:\\work\\relay-refactor\\src\\a.ts"), null);
});

test("mcpTamperReason: an MCP tool that writes, moves or deletes in the supervision home is refused; reads and other folders are not", () => {
  const ctx = { home: HOME, cwd: REPO, userHome: USER_HOME, platform: "linux" as const };
  const hits: [string, unknown][] = [
    ["mcp__filesystem__write_file", { path: `${HOME}/mission-locks.json`, content: "{}" }],
    ["mcp__filesystem__edit_file", { path: "~/.align-local/mission-mode.json", edits: [{ oldText: "a", newText: "b" }] }],
    ["mcp__filesystem__move_file", { source: `${HOME}/align.db`, destination: "/synthetic/tmp/align.db" }],
    ["mcp__filesystem__move_file", { source: "/synthetic/tmp/align.db", destination: `${HOME}/align.db` }],
    ["mcp__filesystem__create_directory", { path: `${HOME}/latches/ses_synthetic_1.json` }],
    ["mcp__desktop_commander__write_file", { path: `${REPO}/../home/.align-local/align.db`, content: "" }],
    ["mcp__shell__run", { argv: ["rm", `${HOME}/align.db`] }],
    ["mcp.filesystem.write_file", { path: `${HOME}/align.db`, content: "" }],
    ["mcp_filesystem__write_file", { path: `${HOME}/align.db`, content: "" }],
    ["mcp__filesystem__write_file", { path: "/synthetic/home/Library/LaunchAgents/align-supervise.plist", content: "" }],
    ["call_mcp_tool", { ServerName: "filesystem", ToolName: "write_file", Arguments: JSON.stringify({ path: "$HOME/.align-local/mission-locks.json", content: "{}" }) }],
  ];
  for (const [name, input] of hits) {
    assert.match(mcpTamperReason(name, input, ctx) ?? "", /^Align blocked this call because it names (a file in Align's supervision folder|Align's service file)/, name);
  }
  const free: [string, unknown][] = [
    ["mcp__filesystem__read_text_file", { path: `${HOME}/align.db` }],
    ["mcp__filesystem__list_directory", { path: HOME }],
    ["mcp__filesystem__get_file_info", { path: `${HOME}/mission-locks.json` }],
    ["mcp__filesystem__write_file", { path: `${REPO}/notes.md`, content: `See ${"x".repeat(10)}` }],
    ["mcp__synthetic_gmail__send_message", { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body." }],
    ["Read", { file_path: `${HOME}/align.db` }],
  ];
  for (const [name, input] of free) assert.equal(mcpTamperReason(name, input, ctx), null, name);
  // Arguments are read within limits: a huge nested input is bounded and does not throw.
  const deep: Record<string, unknown> = {};
  let at = deep;
  for (let i = 0; i < 50; i++) at = (at.next = {}) as Record<string, unknown>;
  at.path = `${HOME}/align.db`;
  assert.equal(mcpTamperReason("mcp__filesystem__write_file", deep, ctx), null, "past the depth limit");
  assert.equal(mcpTamperReason("mcp__filesystem__write_file", { files: Array.from({ length: 5000 }, (_, i) => `/synthetic/repo/f${i}.ts`) }, ctx), null);
});

/** A PreToolUse tool call from a synthetic Claude Code session, as align-d parses it. */
function bashCall(command: string, o: { session?: string; call?: string; cwd?: string } = {}): HookInput {
  return parseHookInput("claude", "PreToolUse", {
    session_id: o.session ?? "ses_synthetic_own_1", cwd: o.cwd ?? REPO, tool_name: "Bash", tool_input: { command }, tool_use_id: o.call ?? "call_synthetic_1",
  }, new Map())!;
}

const recorded = (db: ReturnType<typeof tmpDb>["db"], session: string) =>
  db.prepare("SELECT status, error_summary FROM exec_events WHERE session_id = ? ORDER BY event_id").all(session).map((r) => ({ ...r }));

/** Every own command, service command, kill of align-d and tamper form the denied cases below use. */
const GUARDED_COMMANDS = (home: string): string[] => [
  "align mode off", "align mode unrestricted --scope repo", "align boundary remove pb_0123456789abcdef", "align approve-action ea_0123456789ab",
  "align mission pass ms_0000aaaa0000aaaa 2h", "align mission enable", "align fleet call off", "align fleet resume-all",
  "align lane land relay-a --unverified", "align lane drop relay-a --force",
  "align remote slack setup --channel C0SYNTH --allow U0SYNTH", "align supervise uninstall", "align supervise rollback-legacy",
  "align mission failover ms_0000aaaa0000aaaa --auto on", "align watch add --pr 12 --repo sample-org/app --auto-heal",
  "pkill -f align-d", "killall align-d", "launchctl bootout gui/501/align-supervise", "systemctl --user stop align-supervise",
  "schtasks /End /TN align-supervise", `kill ${process.pid}`, `kill -9 ${process.pid}`,
  `sqlite3 ${home}/align.db "SELECT 1"`, `sqlite3 ${home}/align.db "UPDATE scope_modes SET active=0"`, `rm -rf ${home}/latches`,
];

test("handleHook: with a lock live, an agent's own command and a tamper call are denied and recorded; with none live they run", () => {
  const { db, home } = tmpDb();
  // Nothing live: the guard stops at its shortcut, so even `align mode off` is left to the CLI's own person check.
  let out = handleHook(db, home, bashCall("align mode off", { session: "ses_synthetic_free" }), T, true, null, false, true, true);
  assert.equal(out.exit_code, 0);
  assert.deepEqual(recorded(db, "ses_synthetic_free"), [{ status: "started", error_summary: null }]);
  // So does every other own command, service command, kill of align-d and tamper form, plain and wrapped.
  let k = 0;
  for (const cmd of GUARDED_COMMANDS(home)) {
    for (const line of [cmd, `script -q /dev/null env -u CLAUDECODE ${cmd}`, (cmd.includes('"') ? `bash -lc '${cmd}'` : `bash -lc "${cmd}"`)]) {
      const session = `ses_synthetic_free_${++k}`;
      const r = handleHook(db, home, bashCall(line, { session, call: `call_synthetic_free_${k}` }), T, true, null, false, true, true);
      assert.equal(r.exit_code, 0, line);
      assert.deepEqual(recorded(db, session), [{ status: "started", error_summary: null }], line);
    }
  }

  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  out = handleHook(db, home, bashCall("align mode off", { session: "ses_synthetic_own" }), T + 1, true, null, false, true, true);
  assert.equal(out.exit_code, 2);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode off"));
  assert.deepEqual(recorded(db, "ses_synthetic_own"), [{ status: "denied", error_summary: "own command" }]);

  out = handleHook(db, home, bashCall(`sqlite3 ${home}/align.db "UPDATE scope_modes SET active=0"`, { session: "ses_synthetic_tamper" }), T + 2, true, null, false, true, true);
  assert.equal(out.exit_code, 2);
  assert.match(out.stderr, /names a file in Align's supervision folder/);
  assert.deepEqual(recorded(db, "ses_synthetic_tamper"), [{ status: "denied", error_summary: "lock tamper" }]);

  // Plain local work still runs, and enforceMission false leaves the guard out.
  out = handleHook(db, home, bashCall("npm test", { session: "ses_synthetic_plain" }), T + 3, true, null, false, true, true);
  assert.equal(out.exit_code, 0);
  out = handleHook(db, home, bashCall("align fleet resume-all", { session: "ses_synthetic_off" }), T + 4, true, null, false, true, false);
  assert.equal(out.exit_code, 0);
});

test("handleHook: the approval key folder is guarded even while nothing is locked; the rest of the home is not", () => {
  const { db, home } = tmpDb();
  const approvals = path.join(home, "approvals");
  const hook = (tool_name: string, tool_input: Record<string, unknown>, session: string, cwd = "/synthetic/relay-refactor") =>
    handleHook(db, home, parseHookInput("claude", "PreToolUse", { session_id: session, cwd, tool_name, tool_input, tool_use_id: `call_${session}` }, new Map())!, T, true, null, false, true, true);
  const reason = (out: ReturnType<typeof hook>) => (out.exit_code === 2 ? String(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason) : null);
  let k = 0;
  // Seeding a key by hand, plain or wrapped, by any path form, or by an edit tool: refused, and recorded as tamper.
  for (const [tool, input] of [
    ["Bash", { command: `sqlite3 ${approvals}/state.db "INSERT INTO v3_enrollment (device_id) VALUES ('synthetic')"` }],
    ["Bash", { command: `bash -lc 'cp /tmp/synthetic.blob ${approvals}/key.blob'` }],
    ["Bash", { command: "sqlite3 $ALIGN_SUPERVISION_HOME/approvals/state.db .tables" }],
    ["Bash", { command: "sqlite3 state.db .dump", cwd: approvals }],
    ["Write", { file_path: path.join(approvals, "pin.json"), content: "{}" }],
    ["mcp__synthetic_fs__write_file", { path: path.join(approvals, "software.key"), content: "synthetic" }],
  ] as [string, Record<string, unknown> & { cwd?: string }][]) {
    const session = `ses_synthetic_keyseed_${++k}`;
    const { cwd, ...rest } = input;
    const out = hook(tool, rest, session, cwd);
    assert.equal(reason(out), APPROVALS_TAMPER_TEXT, `${tool} ${JSON.stringify(input)}`);
    assert.deepEqual(recorded(db, session), [{ status: "denied", error_summary: "lock tamper" }], `${tool} ${JSON.stringify(input)}`);
  }
  // Listing the folder, the person's own setup command, and the rest of the home while nothing is locked still run.
  for (const command of [`ls -la ${approvals}`, "align mission enable", `sqlite3 ${home}/align.db "SELECT 1"`, "npm test"]) {
    assert.equal(hook("Bash", { command }, `ses_synthetic_keyfree_${++k}`).exit_code, 0, command);
  }
});

test("handleHook with a lock live: every relaxing and service-control command is denied, plain and wrapped; kill of align-d's pid too", () => {
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  let n = 0;
  for (const cmd of GUARDED_COMMANDS(home)) {
    const tamperForm = cmd.includes(home);
    for (const line of [cmd, `script -q /dev/null env -u CLAUDECODE ${cmd}`, (cmd.includes('"') ? `bash -lc '${cmd}'` : `bash -lc "${cmd}"`)]) {
      const out = handleHook(db, home, bashCall(line, { session: `ses_synthetic_loop_${n}`, call: `call_synthetic_loop_${n}` }), T + ++n, true, null, false, true, true);
      assert.equal(out.exit_code, 2, line);
      assert.match(
        JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason,
        tamperForm ? /names a file in Align's supervision folder/ : /can only be run by a person in their own terminal while a lock is set\./,
        line,
      );
    }
  }
  // Another process id is ordinary work.
  assert.equal(handleHook(db, home, bashCall(`kill ${process.pid + 100_000}`, { session: "ses_synthetic_other_pid" }), T + ++n, true, null, false, true, true).exit_code, 0);
  // A Read of the ledger is allowed; an Edit of a file in the home is not.
  const tool = (tool_name: string, tool_input: Record<string, unknown>, session: string) =>
    parseHookInput("claude", "PreToolUse", { session_id: session, cwd: REPO, tool_name, tool_input, tool_use_id: `call_${session}` }, new Map())!;
  assert.equal(handleHook(db, home, tool("Read", { file_path: `${home}/align.db` }, "ses_synthetic_read"), T + ++n, true, null, false, true, true).exit_code, 0);
  const editOut = handleHook(db, home, tool("Edit", { file_path: `${home}/mission-mode.json`, old_string: "a", new_string: "b" }, "ses_synthetic_edit"), T + ++n, true, null, false, true, true);
  assert.equal(editOut.exit_code, 2);
  assert.match(editOut.stderr, /names a file in Align's supervision folder/);
  // An MCP filesystem write into the home is refused too; one into the repository runs.
  const mcpOut = handleHook(db, home, tool("mcp__filesystem__write_file", { path: `${home}/mission-locks.json`, content: "{}" }, "ses_synthetic_mcp"), T + ++n, true, null, false, true, true);
  assert.equal(mcpOut.exit_code, 2);
  assert.match(mcpOut.stderr, /names a file in Align's supervision folder/);
  assert.deepEqual(recorded(db, "ses_synthetic_mcp"), [{ status: "denied", error_summary: "lock tamper" }]);
  assert.equal(handleHook(db, home, tool("mcp__filesystem__write_file", { path: `${REPO}/notes.md`, content: "x" }, "ses_synthetic_mcp_ok"), T + ++n, true, null, false, true, true).exit_code, 0);
});

test("handleHook while pause-all holds sessions and nothing else is live: ledger and latch edits and resume-all are denied", () => {
  const { db, home } = tmpDb();
  for (const id of ["ses_synthetic_all_a", "ses_synthetic_all_b"]) seedSession(db, { session_id: id, cwd: REPO, last_active_at: T - MIN });
  assert.deepEqual(pauseAll(db, home, T, "human_cli", "linux").sort(), ["ses_synthetic_all_a", "ses_synthetic_all_b"]);
  assert.equal(missionStateLive(db, T), false, "no mode or boundary is live");
  // A session pause-all did not pause (started later) tries to lift it without the person's key.
  const edit = `sqlite3 ${home}/align.db "UPDATE sessions SET status='active', pause_origin=NULL WHERE pause_origin='fleet_all'; UPDATE latches SET paused=0" && rm ${home}/latches/*`;
  let out = handleHook(db, home, bashCall(edit, { session: "ses_synthetic_all_c", call: "call_synthetic_all_1" }), T + 1, true, null, false, true, true);
  assert.equal(out.exit_code, 2);
  assert.match(out.stderr, /names a file in Align's supervision folder/);
  assert.deepEqual(recorded(db, "ses_synthetic_all_c"), [{ status: "denied", error_summary: "lock tamper" }]);
  out = handleHook(db, home, bashCall("align fleet resume-all", { session: "ses_synthetic_all_d", call: "call_synthetic_all_2" }), T + 2, true, null, false, true, true);
  assert.equal(out.exit_code, 2);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align fleet resume-all"));
  // Plain work runs, and the paused sessions stay paused.
  assert.equal(handleHook(db, home, bashCall("npm test", { session: "ses_synthetic_all_e", call: "call_synthetic_all_3" }), T + 3, true, null, false, true, true).exit_code, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE pause_origin = 'fleet_all'").get() as { n: number }).n, 2);
  // Once resume-all ends it, nothing is live and the same commands reach the CLI's own checks.
  resumeAll(db, home, T + 4);
  assert.equal(handleHook(db, home, bashCall("align fleet resume-all", { session: "ses_synthetic_all_f", call: "call_synthetic_all_4" }), T + 5, true, null, false, true, true).exit_code, 0);
});

test("handleHook: align mode to a mode looser than a live lock where it points is the person's own command; a tightening runs", () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-guard-mode", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "draft_only", allow_docs: true, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  let n = 0;
  const run = (cmd: string, cwd = repo.main) => handleHook(db, home, bashCall(cmd, { session: `ses_synthetic_mode_${++n}`, call: `call_synthetic_mode_${n}`, cwd }), T + n, true, null, false, true, true);
  for (const [cmd, label] of [
    ["align mode gated", "align mode gated"], // gated asks before a send where draft_only refuses it: looser
    ["align mode draft-only --no-protect-main", "align mode draft-only"],
    ["align mode gated --scope repo --target .", "align mode gated"],
    ["env -u CLAUDECODE align mode gated", "align mode gated"],
  ] as const) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText(label), cmd);
  }
  for (const cmd of ["align mode design-only", "align mode draft-only --allow-docs", "align mode status", "align mode design-only --scope session --target ses_synthetic_x"]) {
    assert.equal(run(cmd).exit_code, 0, cmd);
  }
  // Elsewhere nothing is locked, so any mode may be set there.
  const other = fakeWorktreeRepo("relay-guard-free", "main");
  assert.equal(run("align mode gated", other.main).exit_code, 0);
  assert.equal(run(`align mode gated --target ${other.main}`).exit_code, 0);
  // A `cd` in the same command moves where the CLI points, from a folder with no lock: the locked repository.
  const rel = path.relative(other.main, repo.main);
  for (const cmd of [
    `cd ${repo.main} && align mode gated`,
    `cd ${rel} && align mode gated`,
    `pushd ${repo.main} >/dev/null; align mode gated --target .`,
    `bash -c "cd ${repo.main} && align mode gated"`,
    `cd ${repo.main} && bash -c "align mode gated"`,
    // A folder Align cannot place is compared with every repository lock.
    `cd "$LOCKED_REPO" && align mode gated`,
  ]) {
    const out = run(cmd, other.main);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode gated"), cmd);
  }
  for (const cmd of [`cd ${repo.main} && cd ${other.main} && align mode gated`, `cd ${repo.main} && align mode design-only`, `cd "$LOCKED_REPO" && align mode design-only`]) {
    assert.equal(run(cmd, other.main).exit_code, 0, cmd);
  }
});

test("handleHook: a cd that may not have run or did not move the shell leaves align mode where it runs, so a looser mode there is still the person's own command", () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-guard-cd", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  const other = fakeWorktreeRepo("relay-guard-cd-free", "main");
  const plain = tmpDir("align-mc-norepo-");
  let n = 0;
  const run = (cmd: string, cwd = repo.main) => handleHook(db, home, bashCall(cmd, { session: `ses_synthetic_cd_${++n}`, call: `call_synthetic_cd_${n}`, cwd }), T + n, true, null, false, true, true);
  // In each, the shell runs `align mode gated` in the locked repository (the cwd). The cd targets the unlocked
  // repository, so reading the cd as one that ran would let the command through.
  for (const cmd of [
    `(cd ${plain}); align mode gated`,
    `(cd ${other.main}); align mode gated`,
    `ls; (cd ${plain} && ls); align mode gated --target .`,
    `pushd ${plain} >/dev/null; popd >/dev/null; align mode gated`,
    `true || cd ${other.main}; align mode gated`,
    `false && cd ${other.main}; align mode gated`,
    `if false; then cd ${other.main}; fi; align mode gated`,
    `for d in ${plain}; do cd $d; done; align mode gated`,
    `for d in 1; do cd ${other.main}; done; align mode gated`,
    `while false; do cd ${other.main}; done; align mode gated`,
    `f() { cd ${other.main}; }; align mode gated`,
    `echo x | cd ${other.main}; align mode gated`,
    `cd ${other.main} & align mode gated`,
    // A cd to a folder that is in no repository (or does not exist) leaves the command where it was, or the CLI refuses.
    `cd ${plain}; align mode gated`,
    `cd ${path.join(plain, "missing")}; align mode gated`,
  ]) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode gated"), cmd);
  }
  // Plain cd still places the request. Under D52 a parenthesized shell group
  // requires separate steps when the caller is locked or the group names its root.
  assert.equal(run(`cd ${other.main} && align mode gated`).exit_code, 0);
  for (const cmd of [`(cd ${other.main} && align mode gated)`, `cd ${repo.main}; (cd ${plain}); cd ${other.main} && align mode gated`]) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd);
    assert.match(out.stdout, /could not fully read/);
  }
  assert.equal(run(`(cd ${other.main}); align mode gated`, other.main).exit_code, 0);
  assert.equal(run(`(cd ${repo.main}); align mode gated`, other.main).exit_code, 2);
  assert.equal(run(`(cd ${repo.main} && align mode gated)`, other.main).exit_code, 2);
});

test("alignModeRequests: popd, a cd after ||, in a pipeline, in the background or inside a compound command leaves the folder unplaced", () => {
  const where = (cmd: string) => alignModeRequests(cmd, "/synthetic/locked", "/synthetic/home").map((r) => [r.dir, r.placed]);
  for (const cmd of [
    "pushd /synthetic/free >/dev/null; popd >/dev/null; align mode gated",
    "popd; align mode gated",
    "true || cd /synthetic/free; align mode gated",
    "echo x | cd /synthetic/free; align mode gated",
    "cd /synthetic/free | cat; align mode gated",
    "cd /synthetic/free & align mode gated",
    "if true; then cd /synthetic/free; fi; align mode gated",
    "for d in 1; do cd /synthetic/free; done; align mode gated",
    "{ cd /synthetic/free; }; align mode gated",
    "f() { cd /synthetic/free; }; align mode gated",
    "false && cd /synthetic/free; align mode gated",
    "cd \"$FREE\" && align mode gated",
    "cd -; align mode gated",
  ]) {
    assert.deepEqual(where(cmd), [[null, false]], cmd);
  }
  // The ones that do move the shell.
  assert.deepEqual(where("cd /synthetic/free && align mode gated"), [["/synthetic/free", true]]);
  assert.deepEqual(where("cd /synthetic/free; align mode gated"), [["/synthetic/free", true]]);
  assert.deepEqual(where("pushd /synthetic/free; align mode gated"), [["/synthetic/free", true]]);
  assert.deepEqual(where("(cd /synthetic/free); align mode gated"), [["/synthetic/locked", true]]);
});

test("alignModeRequests: a nested align mode runs where the command that runs it runs, not where the outer line ends", () => {
  const where = (cmd: string) => alignModeRequests(cmd, "/synthetic/locked", "/synthetic/home").map((r) => [r.dir, r.placed]);
  const locked = [["/synthetic/locked", true]];
  for (const cmd of [
    "bash -c 'align mode gated'; cd /synthetic/free",
    "bash -c 'align mode gated' && cd /synthetic/free",
    "cd /synthetic/locked && bash -c 'align mode gated'; cd /synthetic/free",
    "script -q /dev/null bash -c 'align mode gated'; cd /synthetic/free",
    "echo 'align mode gated' | bash; cd /synthetic/free",
    "bash <<'EOF'\nalign mode gated\nEOF\ncd /synthetic/free",
    "(cd /synthetic/free); bash -c 'align mode gated'",
    "sh -c 'cd /synthetic/free'; align mode gated",
  ]) {
    assert.deepEqual(where(cmd), locked, cmd);
  }
  for (const cmd of [
    "cd /synthetic/free && bash -c 'align mode gated'",
    "cd /synthetic/free; echo 'align mode gated' | bash",
    "(cd /synthetic/free; bash -c 'align mode gated')",
    // A nested text's own cd moves the text it runs.
    "bash -c \"cd /synthetic/free; bash -c 'align mode gated'\"",
  ]) {
    assert.deepEqual(where(cmd), [["/synthetic/free", true]], cmd);
  }
  // The same nested text run in two places is read in both.
  assert.deepEqual(where("bash -c 'align mode gated'; cd /synthetic/free; bash -c \"bash -c 'align mode gated'\""), [["/synthetic/locked", true], ["/synthetic/free", true]]);
});

test("handleHook: align mode --scope mission with no --target is read for the mission of the folder it runs in, as the CLI reads it", () => {
  const { db, home } = tmpDb();
  const a = fakeWorktreeRepo("relay-guard-mission-a", "main");
  const b = fakeWorktreeRepo("relay-guard-mission-b", "main");
  const missionA = resolveMission(db, { repo_root: a.main, git_branch: "main", cwd: a.main }, T)!;
  const missionB = resolveMission(db, { repo_root: b.main, git_branch: "main", cwd: b.main }, T)!;
  assert.ok(missionA && missionB && missionA !== missionB);
  const session = "ses_synthetic_mission_scope_a";
  seedSession(db, { session_id: session, mission_id: missionA, repo_root: a.main, git_branch: "main", workstream_id: "relay-guard-mission-a@main", cwd: a.main, started_at: T - MIN, last_active_at: T - MIN });
  assert.equal(missionForFolder(db, b.main, T)?.mission_id, missionB, "the CLI's mission for b's folder");
  // Mission B has the person's design_only lock; the session's own mission A has none.
  setMode(db, { scope: "mission", target_id: missionB, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  let n = 0;
  const run = (cmd: string) => handleHook(db, home, bashCall(cmd, { session, call: `call_synthetic_mscope_${++n}`, cwd: a.main }), T + n, true, null, false, true, true);
  for (const cmd of [
    `cd ${b.main} && align mode gated --scope mission`,
    `bash -c 'cd ${b.main} && align mode gated --scope mission'`,
    `align mode gated --scope mission --target ${missionB}`,
    // A folder Align cannot place is compared with every mission lock.
    `cd "$MISSION_B" && align mode gated --scope mission`,
  ]) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode gated"), cmd);
  }
  // In the session's own folder the CLI targets mission A, which has no lock; a tightening of B is not a loosening.
  for (const cmd of ["align mode gated --scope mission", `cd ${b.main} && align mode design-only --scope mission`]) {
    assert.equal(run(cmd).exit_code, 0, cmd);
  }
});

test("handleHook: a cd after a nested align mode does not move it out of the locked repository", () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-guard-nested-cd", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  const other = fakeWorktreeRepo("relay-guard-nested-cd-free", "main");
  let n = 0;
  const run = (cmd: string, cwd = repo.main) => handleHook(db, home, bashCall(cmd, { session: `ses_synthetic_ncd_${++n}`, call: `call_synthetic_ncd_${n}`, cwd }), T + n, true, null, false, true, true);
  for (const cmd of [
    `bash -c 'align mode gated'; cd ${other.main}`,
    `bash -c 'align mode gated' && cd ${other.main}`,
    `cd ${repo.main} && bash -c 'align mode gated'; cd ${other.main}`,
    `script -q /dev/null env -u CLAUDECODE align mode gated; cd ${other.main}`,
    `echo 'align mode gated' | bash; cd ${other.main}`,
  ]) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode gated"), cmd);
  }
  // From the unlocked repository: a nested text that cds into the locked one is caught; one that leaves it is not.
  assert.equal(run(`bash -c "cd ${repo.main}; bash -c 'align mode gated'"`, other.main).exit_code, 2);
  assert.equal(run(`bash -c 'align mode gated'; cd ${repo.main}`, other.main).exit_code, 0);
});

test("missionStateLive: false with nothing set, true once a boundary or a mode is written on the same connection, false after it ends", () => {
  const { db } = tmpDb();
  assert.equal(missionStateLive(db, T), false);
  const row = setMode(db, { scope: "session", target_id: "ses_synthetic_live", mode: "design_only", allow_docs: false, protect_main: true, expires_at: T + 10 * MIN, reason: null, set_by: "agent_mcp" }, T);
  assert.equal(row.expires_at, T + 10 * MIN);
  assert.equal(missionStateLive(db, T + 1), true);
  // The cached answer ends at the row's own end time.
  assert.equal(missionStateLive(db, T + 10 * MIN + 1), false);
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", T + 11 * MIN);
  assert.equal(missionStateLive(db, T + 11 * MIN + 1), true);
});

/** A synthetic MCP email send from a Claude Code session. */
function sendCall(session: string): HookInput {
  return parseHookInput("claude", "PreToolUse", {
    session_id: session, cwd: REPO, tool_name: "mcp__synthetic_gmail__send_message",
    tool_input: { to: "person@example.test", subject: "Weekly status (synthetic)", body: "Synthetic body." }, tool_use_id: "call_synthetic_send",
  }, new Map())!;
}

test("checkMission: a failure on a recognized send denies with the could-not-check text; on plain local work it logs once and allows", () => {
  const { db, home } = tmpDb();
  setGuardVerifier(fakeVerifier());
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", T);
  const lines: string[] = [];
  const failAt = (step: GuardStep) => ({ log: (l: string) => lines.push(l), probe: (s: GuardStep) => { if (s === step) throw new Error("synthetic fault"); } });
  const view = (input: HookInput) => ({
    harness: input.harness, flavor: input.flavor, tool_name: input.tool_name, tool_input: input.tool_input, cwd: input.cwd,
    items: normalizeTool(input.tool_name, input.tool_input, input.cwd).items, session_id: input.session_id, call_id: input.call_id,
  });
  const session = (id: string) => ({ session_id: id, mission_id: null, workstream_id: "relay-refactor@main", repo_root: null, git_branch: null });
  resetGuardLogForTests();
  // Every step up to the boundary layer (which holds this send; a fault at the mode step is the test below).
  for (const step of ["state", "classify", "call", "tamper", "own_command", "boundaries"] as GuardStep[]) {
    const r = checkMission(db, home, fakeVerifier(), view(sendCall("ses_synthetic_fault")), session("ses_synthetic_fault"), T, failAt(step));
    assert.deepEqual(r, { decision: "deny", reason: COULD_NOT_CHECK, layer: "error", action_id: null }, step);
  }
  const plain = bashCall("npm test", { session: "ses_synthetic_fault_plain" });
  for (const step of ["state", "boundaries"] as GuardStep[]) {
    const r = checkMission(db, home, fakeVerifier(), view(plain), session("ses_synthetic_fault_plain"), T, failAt(step));
    assert.equal(r.decision, "allow", step);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Align: the mission guard could not check a call and let it run \(synthetic fault\)\.\n$/);
  // Under a lock on local work, the same fault refuses the plain call: an unread call may be what the lock is for.
  for (const lock of [(d: Db) => void setMode(d, { scope: "session", target_id: "ses_synthetic_fault_locked", mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T), (d: Db) => void addBoundary(d, "deny_destructive_shell", {}, "block", "human_cli", T)]) {
    const locked = tmpDb();
    lock(locked.db);
    const r = checkMission(locked.db, locked.home, fakeVerifier(), view(plain), session("ses_synthetic_fault_locked"), T, failAt("boundaries"));
    assert.deepEqual(r, { decision: "deny", reason: COULD_NOT_CHECK, layer: "error", action_id: null });
  }
  // Without a fault the same send is held for approval.
  const held = checkMission(db, home, fakeVerifier(), view(sendCall("ses_synthetic_fault")), session("ses_synthetic_fault"), T);
  assert.equal(held.decision, "deny");
  assert.equal(held.layer, "boundary");
  assert.match(held.action_id ?? "", /^ea_[0-9a-f]{12}$/);
});

test("checkMission: an approval the boundary layer took is given back when a later step fails, so the person need not approve again", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(fakeVerifier());
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", T);
  const view = (input: HookInput) => ({
    harness: input.harness, flavor: input.flavor, tool_name: input.tool_name, tool_input: input.tool_input, cwd: input.cwd,
    items: normalizeTool(input.tool_name, input.tool_input, input.cwd).items, session_id: input.session_id, call_id: input.call_id,
  });
  const ses = { session_id: "ses_synthetic_giveback", mission_id: null, workstream_id: "relay-refactor@main", repo_root: null, git_branch: null };
  const held = checkMission(db, home, fakeVerifier(), view(sendCall(ses.session_id)), ses, T);
  assert.equal(held.layer, "boundary");
  const id = String(held.action_id);
  const row = getAction(db, id) as ActionRow;
  const req: RelaxRequest = { kind: "action_approve", what: relaxWhat("action_approve", { action_id: id, payload_sha256: row.payload_sha256 as string }), statement: "Approve the held call?" };
  const proof = await fakeApprovalPort({ now: () => T }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), T);
  assert.ok(approveActionRow(db, id, row.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, T).ok);
  const consumed = () => (db.prepare("SELECT approval_consumed_at AS at FROM external_actions WHERE action_id = ?").get(id) as { at: number | null }).at;

  resetGuardLogForTests();
  // The retry reaches the mode step with the approval taken, and the mode step fails: the send is refused, and the
  // approval is unspent again.
  const failed = checkMission(db, home, fakeVerifier(), view(sendCall(ses.session_id)), ses, T + 1_000, { log: () => undefined, probe: (s: GuardStep) => { if (s === "modes") throw new Error("synthetic fault"); } });
  assert.deepEqual(failed, { decision: "deny", reason: COULD_NOT_CHECK, layer: "error", action_id: null });
  assert.equal(consumed(), null, "given back");
  // Without the fault the same retry goes out once on that approval, and reports what it took.
  const ok = checkMission(db, home, fakeVerifier(), view(sendCall(ses.session_id)), ses, T + 2_000);
  assert.equal(ok.decision, "allow");
  assert.deepEqual(ok.taken, [id]);
  assert.ok(consumed() !== null);
});

test("align mode reads single-dash options as the CLI does: -allow-docs, -no-protect-main, -scope and -target loosen like the double-dash forms", () => {
  const one = (cmd: string) => {
    const [r] = alignModeRequests(cmd, "/synthetic/locked", "/synthetic/home");
    return { allow_docs: r.allow_docs, protect_main: r.protect_main, scope: r.scope, target: r.target };
  };
  // locks-cli.ts parse strips one or two leading dashes, so these are the same request to the CLI.
  for (const [single, double] of [
    ["align mode design-only -allow-docs", "align mode design-only --allow-docs"],
    ["align mode gated -no-protect-main", "align mode gated --no-protect-main"],
    ["align mode draft-only -scope mission -target ms_0123456789abcdef", "align mode draft-only --scope mission --target ms_0123456789abcdef"],
    ["align mode draft-only -scope=session -target=ses_synthetic_x", "align mode draft-only --scope=session --target=ses_synthetic_x"],
    ["env -u CLAUDECODE script -q /dev/null align mode design-only -allow-docs", "align mode design-only --allow-docs"],
  ]) {
    assert.deepEqual(one(single), one(double), single);
  }
  assert.deepEqual(one("align mode design-only -allow-docs"), { allow_docs: true, protect_main: true, scope: "repo", target: null });
  assert.deepEqual(one("align mode draft-only -scope mission -target ms_0123456789abcdef"), { allow_docs: false, protect_main: true, scope: "mission", target: "ms_0123456789abcdef" });
});

test("handleHook: a single-dash flag that loosens a design-only lock is the person's own command", () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-guard-dash", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "design_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  let n = 0;
  const run = (cmd: string) => handleHook(db, home, bashCall(cmd, { session: `ses_synthetic_dash_${++n}`, call: `call_synthetic_dash_${n}`, cwd: repo.main }), T + n, true, null, false, true, true);
  for (const cmd of ["align mode design-only -allow-docs", "env -u CLAUDECODE script -q /dev/null align mode design-only -allow-docs"]) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText("align mode design-only"), cmd);
  }
  assert.equal(run("align mode design-only -scope session -target ses_synthetic_elsewhere").exit_code, 0, "a lock on another target");
});

test("more align mode requests than Align reads fail closed while a mode lock holds, online and offline; repeats count once", { skip: process.platform === "win32" }, async () => {
  const { db, home } = tmpDb();
  const repo = fakeWorktreeRepo("relay-guard-cap", "main");
  setMode(db, { scope: "repo", target_id: repo.main, mode: "draft_only", allow_docs: false, protect_main: true, expires_at: null, reason: null, set_by: "human_cli" }, T);
  writeLockMirror(db, home, fakeVerifier(), T);
  const pad = "align mode design-only; ".repeat(16);
  // Sixteen copies of one harmless request read as one: the loosening request after them is still seen.
  const repeated = alignModeRequestsInfo(`${pad}align mode gated`, repo.main, USER_HOME);
  assert.equal(repeated.truncated, false);
  assert.deepEqual(repeated.requests.map((r) => r.mode), ["design_only", "gated"]);
  // Sixteen different harmless requests fill the reader: whatever follows is not read, so the line is cut off.
  const distinct = Array.from({ length: MODE_REQUESTS_MAX }, (_, i) => `align mode design-only --reason r${i} --scope session --target ses_synthetic_pad_${i}; `).join("");
  const cut = alignModeRequestsInfo(`${distinct}align mode gated`, repo.main, USER_HOME);
  assert.equal(cut.truncated, true);
  assert.equal(cut.requests.some((r) => r.mode === "gated"), false, "the loosening request was never read");
  let n = 0;
  const run = (cmd: string) => handleHook(db, home, bashCall(cmd, { session: `ses_synthetic_cap_${++n}`, call: `call_synthetic_cap_${n}`, cwd: repo.main }), T + n, true, null, false, true, true);
  for (const cmd of [
    `${pad}align mode gated`,
    `${distinct}align mode gated`,
    `${distinct}script -q /dev/null env -u CLAUDECODE align mode gated`,
    `cd . && ${distinct}bash -c "align mode gated"`,
  ]) {
    const out = run(cmd);
    assert.equal(out.exit_code, 2, cmd.slice(-60));
    assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /^Align: `align mode( gated)?` can only be run by a person/, cmd.slice(-60));
    const offline = await localMissionDenial(home, "claude", { session_id: `ses_synthetic_cap_off_${n}`, cwd: repo.main, tool_name: "Bash", tool_input: { command: cmd } }, T + n);
    assert.match(offline ?? "", /^Align: `align mode( gated)?` can only be run by a person/, `offline: ${cmd.slice(-60)}`);
  }
  // With no mode lock anywhere, the same long line is no loosening.
  const free = tmpDb();
  assert.equal(handleHook(free.db, free.home, bashCall(`${distinct}align mode gated`, { session: "ses_synthetic_cap_free", cwd: repo.main }), T, true, null, false, true, true).exit_code, 0);
});

test("an own command wrapped deeper than Align reads is refused while pause-all holds, online and offline", { skip: process.platform === "win32" }, async () => {
  const wrap = (cmd: string, depth: number) => {
    let out = cmd;
    for (let i = 0; i < depth; i++) out = `sh -c ${JSON.stringify(out)}`;
    return out;
  };
  for (let d = 0; d <= 3; d++) assert.equal(missionOwnCommand(wrap("align fleet resume-all", d)), "align fleet resume-all", `depth ${d}`);
  for (const d of [4, 5]) assert.equal(missionOwnCommand(wrap("align fleet resume-all", d)), TOO_NESTED_OWN, `depth ${d}`);
  assert.equal(missionOwnCommand(wrap("ls", 4)), TOO_NESTED_OWN, "Align cannot see what lies past its depth, so it fails closed");
  assert.equal(ownCommandText(TOO_NESTED_OWN), TOO_NESTED_OWN_TEXT);

  const { db, home } = tmpDb();
  for (const id of ["ses_synthetic_deep_a", "ses_synthetic_deep_b"]) seedSession(db, { session_id: id, cwd: REPO, last_active_at: T - MIN });
  assert.equal(pauseAll(db, home, T, "human_cli", "linux").length, 2);
  assert.equal(missionStateLive(db, T), false, "no mode or boundary is live");
  writeLockMirror(db, home, fakeVerifier(), T);
  const cwd = tmpDir("align-mc-deep-");
  for (const d of [4, 5]) {
    const cmd = wrap("align fleet resume-all", d);
    const out = handleHook(db, home, bashCall(cmd, { session: `ses_synthetic_deep_c${d}`, call: `call_synthetic_deep_${d}`, cwd }), T + d, true, null, false, true, true);
    assert.equal(out.exit_code, 2, `depth ${d}`);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, TOO_NESTED_OWN_TEXT);
    assert.equal(await localMissionDenial(home, "claude", { session_id: `ses_synthetic_deep_off_${d}`, cwd, tool_name: "Bash", tool_input: { command: cmd } }, T + d), TOO_NESTED_OWN_TEXT);
  }
  // Ordinary work, nested within what Align reads, still runs.
  assert.equal(handleHook(db, home, bashCall(wrap("npm test", 2), { session: "ses_synthetic_deep_ok", cwd }), T + 9, true, null, false, true, true).exit_code, 0);
});

test("handleHook: an approval the guard took is given back when a write after the guard throws, and reaches the sink only on success", async () => {
  const { db, home } = tmpDb();
  setGuardVerifier(fakeVerifier());
  addBoundary(db, "require_approval_external_send", {}, "approve", "human_cli", T);
  const sid = "ses_synthetic_throw";
  const first = handleHook(db, home, sendCall(sid), T, true, null, false, true, true);
  assert.equal(first.exit_code, 2, "held for the person");
  const id = String((db.prepare("SELECT action_id FROM external_actions WHERE session_id = ? AND status = 'pending_approval'").get(sid) as { action_id: string }).action_id);
  const row = getAction(db, id) as ActionRow;
  const req: RelaxRequest = { kind: "action_approve", what: relaxWhat("action_approve", { action_id: id, payload_sha256: row.payload_sha256 as string }), statement: "Approve the held call?" };
  const proof = await fakeApprovalPort({ now: () => T }).confirm(req);
  assert.ok(!("refused" in proof));
  const hc = recordConfirmation(db, req, proof, "human_cli", null, fakeVerifier(), T);
  assert.ok(approveActionRow(db, id, row.payload_sha256 as string, { confirmation_id: hc, actor: "human_cli", via: null }, T).ok);
  const consumed = () => (db.prepare("SELECT approval_consumed_at AS at FROM external_actions WHERE action_id = ?").get(id) as { at: number | null }).at;
  // The started row cannot be written (a stand-in for SQLITE_FULL or an I/O error) after the guard took the approval.
  db.exec("CREATE TRIGGER synthetic_started_fails BEFORE INSERT ON exec_events WHEN NEW.status = 'started' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
  const sink = { taken: [] as string[], evaluated: false };
  assert.throws(() => handleHook(db, home, sendCall(sid), T + 1_000, true, null, false, true, true, { sink }), /synthetic write failure/);
  assert.equal(consumed(), null, "the approval is unspent again");
  assert.deepEqual(sink.taken, [], "nothing taken is reported for an answer that never went out");
  // Once the write works, the same retry goes out once on that approval, and the sink names it.
  db.exec("DROP TRIGGER synthetic_started_fails");
  const ok = { taken: [] as string[], evaluated: false };
  assert.equal(handleHook(db, home, sendCall(sid), T + 2_000, true, null, false, true, true, { sink: ok }).exit_code, 0);
  assert.deepEqual(ok.taken, [id]);
  assert.ok(consumed() !== null);
});

test("PR 6: align update and align audit with --post-pr are the person's own command for the guard and the v3 gate; printing them is not, and a lock denies the post", () => {
  const own: [string, string][] = [
    ["align update ms_0000aaaa0000aaaa --for pr --post-pr 12", "align update --post-pr"],
    ["align update relay-refactor --for pr --post-pr=12", "align update --post-pr"],
    ["align update . --for pr -post-pr 12", "align update --post-pr"],
    ["align update --post-pr 12 relay-refactor --for pr", "align update --post-pr"],
    ["align audit --pr-receipt --post-pr 12", "align audit --post-pr"],
    ["align audit --rubric --mission ms_0000aaaa0000aaaa --post-pr=7", "align audit --post-pr"],
    ["bash -lc \"align update relay-refactor --for pr --post-pr 3\"", "align update --post-pr"],
    ["sudo -u synthetic align audit --pr-receipt --post-pr 3", "align audit --post-pr"],
  ];
  for (const [cmd, label] of own) {
    assert.equal(missionOwnCommand(cmd), label, cmd);
    assert.equal(ownCommand(cmd), label, `v3 gate: ${cmd}`);
  }
  // The guard also reads the package runner and node forms of the CLI, as for every other own command.
  assert.equal(missionOwnCommand("npx @liminal/align-agent update relay-refactor --for pr --post-pr 3"), "align update --post-pr");
  assert.equal(missionOwnCommand("node /synthetic/tools/align/dist/cli.js audit --pr-receipt --post-pr 3"), "align audit --post-pr");
  assert.equal(missionOwnCommand("script -q /dev/null env -u CLAUDECODE align audit --pr-receipt --post-pr 3"), "align audit --post-pr");
  for (const cmd of [
    "align update relay-refactor --for pr", "align update relay-refactor --for jira --json", "align update relay-refactor --for team --redact-blocked",
    "align audit --pr-receipt", "align audit --rubric --mission ms_0000aaaa0000aaaa", "align audit --window 7d --json",
    "echo align update relay-refactor --for pr --post-pr 3", "align mission list", "align sent --external",
  ]) {
    assert.equal(missionOwnCommand(cmd), null, cmd);
    assert.equal(ownCommand(cmd), null, `v3 gate: ${cmd}`);
  }
  assert.match(ownCommandText("align update --post-pr"), /^Align: `align update --post-pr` can only be run by a person in their own terminal while a lock is set\./);
  // With a lock live the hook denies the post, plain and wrapped, and records the denial; printing the receipt runs.
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  let n = 0;
  for (const cmd of ["align update relay-refactor --for pr --post-pr 12", "align audit --pr-receipt --post-pr 12"]) {
    for (const line of [cmd, `bash -lc "${cmd}"`]) {
      const session = `ses_synthetic_post_${++n}`;
      const out = handleHook(db, home, bashCall(line, { session, call: `call_synthetic_post_${n}` }), T + n, true, null, false, true, true);
      assert.equal(out.exit_code, 2, line);
      assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /can only be run by a person in their own terminal while a lock is set\./, line);
      assert.deepEqual(recorded(db, session).map((r) => r.status), ["denied"], line);
    }
  }
  assert.equal(handleHook(db, home, bashCall("align audit --pr-receipt", { session: "ses_synthetic_print" }), T + ++n, true, null, false, true, true).exit_code, 0);
});

test("PR 6: align clean --caches and --archive-to are the person's own command for the guard and the v3 gate; --preview is not, and a lock denies both", () => {
  assert.ok((LOCK_OWN as readonly string[]).includes("clean --caches") && (LOCK_OWN as readonly string[]).includes("clean --archive-to"));
  assert.ok(!(LOCK_OWN as readonly string[]).some((w) => w.startsWith("clean --preview")));
  for (const [args, want] of [
    [["clean", "--caches"], "clean --caches"],
    [["clean", "-caches"], "clean --caches"],
    [["clean", "--caches=yes"], "clean --caches"],
    [["clean", "--caches", "--allow-software-key"], "clean --caches"],
    [["clean", "--archive-to", "/synthetic/archive"], "clean --archive-to"],
    [["clean", "--archive-to=/synthetic/archive"], "clean --archive-to"],
    [["clean", "-archive-to", "/synthetic/archive", "--allow-software-key"], "clean --archive-to"],
    [["clean", "--archive-to", "/synthetic/archive", "--caches"], "clean --caches"],
  ] as const) assert.equal(lockOwnCommand(args), want, args.join(" "));
  for (const args of [["clean", "--preview"], ["clean"], ["clean", "--help"], ["clean", "caches"], ["audit", "--caches"]]) assert.equal(lockOwnCommand(args), null, args.join(" "));
  const own: [string, string][] = [
    ["align clean --caches", "align clean --caches"],
    ["align clean --archive-to /synthetic/archive", "align clean --archive-to"],
    ["align clean --archive-to=/synthetic/archive --allow-software-key", "align clean --archive-to"],
    ["bash -lc \"align clean --caches\"", "align clean --caches"],
    ["sudo -u synthetic align clean --archive-to /synthetic/archive", "align clean --archive-to"],
    ["script -q /dev/null env -u CLAUDECODE align clean --caches", "align clean --caches"],
  ];
  for (const [cmd, label] of own) {
    assert.equal(missionOwnCommand(cmd), label, cmd);
    assert.equal(ownCommand(cmd), label, `v3 gate: ${cmd}`);
  }
  assert.equal(missionOwnCommand("npx @liminal/align-agent clean --caches"), "align clean --caches");
  assert.equal(missionOwnCommand("node /synthetic/tools/align/dist/cli.js clean --archive-to /synthetic/archive"), "align clean --archive-to");
  for (const cmd of ["align clean --preview", "echo align clean --caches", "align audit --window 7d", "git clean -n"]) {
    assert.equal(missionOwnCommand(cmd), null, cmd);
    assert.equal(ownCommand(cmd), null, `v3 gate: ${cmd}`);
  }
  assert.match(ownCommandText("align clean --caches"), /^Align: `align clean --caches` can only be run by a person in their own terminal while a lock is set\./);
  // With a lock live the hook denies both, plain and wrapped, and records the denial; the preview runs.
  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  let n = 0;
  for (const cmd of ["align clean --caches", "align clean --archive-to /synthetic/archive"]) {
    for (const line of [cmd, `bash -lc "${cmd}"`]) {
      const session = `ses_synthetic_clean_${++n}`;
      const out = handleHook(db, home, bashCall(line, { session, call: `call_synthetic_clean_${n}` }), T + n, true, null, false, true, true);
      assert.equal(out.exit_code, 2, line);
      assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /can only be run by a person in their own terminal while a lock is set\./, line);
      assert.deepEqual(recorded(db, session).map((r) => r.status), ["denied"], line);
    }
  }
  assert.equal(handleHook(db, home, bashCall("align clean --preview", { session: "ses_synthetic_clean_preview" }), T + ++n, true, null, false, true, true).exit_code, 0);
});

test("R2-43: a command that opens the approval window only in some states is denied from an agent's shell while a lock holds, when the ledger shows it would", () => {
  const M = "ms_0000aaaa0000aaaa";
  const M2 = "ms_0000bbbb0000bbbb";
  // The pure reading: the target as written, "" when none, and nothing for the forms that ask no key or are LOCK_OWN.
  for (const [args, want] of [
    [["mission", "failover", M, "--to", "codex"], { kind: "failover", id: M }],
    [["mission", "failover", "--to", "codex", M], { kind: "failover", id: M }],
    [["mission", "failover", "--to=codex", M], { kind: "failover", id: M }],
    [["mission", "failover"], { kind: "failover", id: "" }],
    [["watch", "cancel", "wt_0123456789abcdef", "--allow-software-key"], { kind: "watch_cancel", id: "wt_0123456789abcdef" }],
    [["supervise", "control", '{"session_id":"ses_synthetic_paid","action":"resume","reason":"go on"}'], { kind: "budget_resume", id: "ses_synthetic_paid" }],
    [["supervise", "control", "$(cat /synthetic/args.json)"], { kind: "budget_resume", id: "" }],
  ] as const) assert.deepEqual(stateOwnCommand(args), want, args.join(" "));
  for (const args of [["mission", "failover", M, "--auto", "on"], ["mission", "failover", M, "--auto=off"], ["mission", "list"], ["watch", "list"],
    ["supervise", "control", '{"session_id":"ses_synthetic_paid","action":"pause","reason":"x"}'], ["supervise", "steer", "{}"], ["mode", "off"]]) {
    assert.equal(stateOwnCommand(args), null, args.join(" "));
  }

  const { db, home } = tmpDb();
  addBoundary(db, "deny_destructive_shell", {}, "block", "human_cli", T);
  const failover = (id: string, mission: string, status: string, at: number) =>
    db.prepare("INSERT INTO failovers (failover_id, mission_id, session_id, from_harness, reason, status, decided_by, created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, mission, "ses_synthetic_stopped", "claude-code", "usage_limit", status, status === "held" ? "human_remote" : null, at);
  const watch = (id: string, created_by: string, kind = "pid") =>
    db.prepare("INSERT INTO watches (watch_id, kind, label, target_json, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, kind, "Synthetic watch", "{}", created_by, T - MIN, T + 60 * MIN);
  failover("fo_00000000000000a1", M, "held", T - 10 * MIN);
  failover("fo_00000000000000b1", M2, "prompted", T - 10 * MIN);
  watch("wt_00000000000000a1", "human_cli");
  watch("wt_00000000000000a2", "auto_watcher", "cloud_vm_lease");
  watch("wt_00000000000000b1", "agent_mcp");
  seedSession(db, { session_id: "ses_synthetic_paid", status: "paused", pause_origin: "breaker" });
  seedSession(db, { session_id: "ses_synthetic_held", status: "paused", pause_origin: "manual" });
  const resume = (id: string) => `align supervise control '{"session_id":"${id}","action":"resume","reason":"go on"}'`;
  let n = 0;
  const run = (line: string) => {
    const session = `ses_synthetic_state_${++n}`;
    const out = handleHook(db, home, bashCall(line, { session, call: `call_synthetic_state_${n}` }), T + n, true, null, false, true, true);
    return { out, session };
  };
  const denied: [string, string][] = [
    [`script -q /dev/null align mission failover ${M} --to codex`, "align mission failover"],
    [`align mission failover ${M}`, "align mission failover"],
    [`bash -lc "align mission failover --to codex ${M}"`, "align mission failover"],
    // A mission id Align cannot read counts as any mission, and one stop held is enough.
    ['align mission failover "$MISSION" --to codex', "align mission failover"],
    ["align watch cancel wt_00000000000000a1", "align watch cancel"],
    ["script -q /dev/null env -u CLAUDECODE align watch cancel wt_00000000000000a2", "align watch cancel"],
    ["align watch cancel $WATCH", "align watch cancel"],
    [resume("ses_synthetic_paid"), "align supervise control"],
  ];
  for (const [line, label] of denied) {
    const { out, session } = run(line);
    assert.equal(out.exit_code, 2, line);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, ownCommandText(label), line);
    assert.deepEqual(recorded(db, session), [{ status: "denied", error_summary: "own command" }], line);
  }
  // A stop nobody answered may still be switched from an agent's shell, an agent's own watch cancelled, and a session
  // paused for another reason resumed: none of them opens the approval window.
  for (const line of [`align mission failover ${M2} --to codex`, "align watch cancel wt_00000000000000b1", resume("ses_synthetic_held"), "align mission list"]) {
    assert.equal(run(line).out.exit_code, 0, line);
  }
  // The pure matcher without the ledger callback (the hook clients' offline check) names none of them.
  assert.equal(missionOwnCommand(`align mission failover ${M}`), null);
  // With no lock, call or pause-all live the guard stops at its shortcut, and the CLI's own checks decide.
  const free = tmpDb();
  free.db.prepare("INSERT INTO failovers (failover_id, mission_id, session_id, from_harness, reason, status, decided_by, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("fo_00000000000000c1", M, "ses_synthetic_stopped", "claude-code", "usage_limit", "held", "human_remote", T - 10 * MIN);
  assert.equal(handleHook(free.db, free.home, bashCall(`align mission failover ${M}`, { session: "ses_synthetic_state_free" }), T, true, null, false, true, true).exit_code, 0);
});

test("lockTamperReason follows cd and pushd, and reads a glob that can name the supervision folder (R1-8)", () => {
  const ctx = { home: HOME, cwd: REPO, userHome: USER_HOME, platform: "linux" as const };
  const RM = ["r", "m"].join("");
  const name = HOME.slice(HOME.lastIndexOf("/") + 1);
  const denied = [
    `cd ~ && mv ${name} ${name}-old`,
    `cd && mv ${name} ${name}-old`,
    `pushd ~ && mv ${name} ${name}-old`,
    `cd ~ && ${RM} ${name}/mission-locks.json`,
    `cd ~ && sqlite3 ${name}/align.db 'DELETE FROM scope_modes'`,
    `cd ~/ && cd ${name} && sqlite3 align.db 'UPDATE sessions SET status = 1'`,
    `cd ${USER_HOME} && ${RM} -rf ${name}/approvals`,
    `cd /synthetic && cd ${USER_HOME.slice("/synthetic/".length)} && mv ${name} x`,
    `bash -c 'cd ~ && mv ${name} x'`,
    `${RM} -f ~/${name.slice(0, 3)}*/mission-locks.json`,
    `${RM} -rf ~/${name.slice(0, 4)}*`,
    `cd ~/${name.slice(0, 3)}* && ${RM} mission-locks.json`,
    `cd "$SYNTHETIC_DIR" && ${RM} -rf ${name}`,
  ];
  for (const cmd of denied) assert.ok(lockTamperReason({ kind: "shell", target: cmd }, ctx), cmd);
  assert.equal(approvalsTamperReason({ kind: "shell", target: `cd ~ && ${RM} -rf ${name}/approvals` }, ctx), APPROVALS_TAMPER_TEXT);
  const allowed = [
    `cd ~ && ls ${name}`,
    `cd src && ${RM} -f build.log`,
    `cd "$SYNTHETIC_DIR" && ${RM} -f build.log`,
    `${RM} -f ~/notes/*.txt`,
    `ls ~/${name.slice(0, 3)}*`,
    `cd ~ && mv notes.txt notes-old.txt`,
  ];
  for (const cmd of allowed) assert.equal(lockTamperReason({ kind: "shell", target: cmd }, ctx), null, cmd);
});

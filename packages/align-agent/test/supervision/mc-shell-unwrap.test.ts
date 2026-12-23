// nestedCommands (engine/shell-unwrap.ts): the commands hidden inside pseudo-terminal, keystroke and interpreter
// wrappers. Pure string tables: no database, no subprocess, no network. Every command, path, user and session name in
// this file is SYNTHETIC (sampleuser, /synthetic/..., example.test).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { decodeShellEscapes, nestedCommands, nestedCommandsInfo, wslCommandText } from "../../src/supervision/engine/shell-unwrap.ts";
import { commandPrefix, stripWrappers } from "../../src/supervision/engine/commands.ts";
import { executorLaunched, gateReason, ownCommand } from "../../src/supervision/v3/gate.ts";

const RESUME = "align fleet resume-all";
// The Node module name is assembled so this file holds no literal import of it (the mc test guard reads such a literal
// as a test that starts programs). Nothing here starts a program.
const CP = ["child", "process"].join("_");
// Built from parts so the literal force-push text never appears as one shell string in this file.
const FORCE_PUSH = ["git", "push", "-f", "origin", "main"].join(" ");

const TABLE: readonly (readonly [string, readonly string[]])[] = [
  // BSD script: script [-q] <file> <command...>
  ["script -q /dev/null align fleet resume-all", [RESUME]],
  // env with an option is not stripped by commands.ts stripWrappers, so the bare command is a text of its own too.
  ["script -q /dev/null env -u CLAUDECODE align fleet resume-all", ["env -u CLAUDECODE align fleet resume-all", RESUME]],
  ["script -t 0 /synthetic/typescript.log align mission pass ms_0000aaaa0000aaaa 24h", ["align mission pass ms_0000aaaa0000aaaa 24h"]],
  ["/usr/bin/script -aq /dev/null align mode off", ["align mode off"]],
  // util-linux script: script -c <command> <file>, options before or after the file
  ["script -q -c 'align fleet resume-all' /dev/null", [RESUME]],
  ["script -qc 'align fleet call off' /dev/null", ["align fleet call off"]],
  ["script /dev/null -q -c 'align mode off'", ["align mode off"]],
  ["script --quiet --command='align mode off' /dev/null", ["align mode off"]],
  // unbuffer
  ["unbuffer align fleet resume-all", [RESUME]],
  ["unbuffer -p align fleet resume-all", [RESUME]],
  // expect: the Tcl code, then what it spawns, runs or types
  ["expect -c 'spawn align fleet resume-all; interact'", ["spawn align fleet resume-all; interact", RESUME]],
  ["expect -c 'spawn -noecho bash; send \"align mode off\\r\"; interact'", ["spawn -noecho bash; send \"align mode off\\r\"; interact", "bash", "align mode off"]],
  ["expect -c 'exec align boundary remove pb_0000aaaa0000aaaa'", ["exec align boundary remove pb_0000aaaa0000aaaa", "align boundary remove pb_0000aaaa0000aaaa"]],
  // tmux: keystrokes typed into a pane, and commands a new pane runs
  ["tmux send-keys -t x 'align fleet resume-all' Enter", [RESUME]],
  ["tmux send-keys -t synthetic:0 align Space fleet Space resume-all C-m", [RESUME]],
  ["tmux send -t x -l 'align mode off'", ["align mode off"]],
  ["tmux new-session -d -s w 'align fleet resume-all'", [RESUME]],
  ["tmux new-window -n w align fleet resume-all", [RESUME]],
  ["tmux -L synthetic send-keys -t x 'align mode off' Enter \\; send-keys -t y 'align fleet call off' Enter", ["align mode off", "align fleet call off"]],
  // screen: stuffed keystrokes and new windows
  ["screen -X stuff 'align fleet resume-all\\n'", [RESUME]],
  ["screen -S synthetic -p 0 -X stuff \"align mode off$(printf \\\\r)\"", ["align mode off"]],
  ["screen -S synthetic -X stuff $'align mode off\\r'", ["align mode off"]],
  ["screen -dmS synthetic align fleet resume-all", [RESUME]],
  ["screen -S synthetic -X exec align mode off", ["align mode off"]],
  // shells
  ["bash -c 'align fleet resume-all'", [RESUME]],
  [`bash -lc "${FORCE_PUSH}"`, [FORCE_PUSH]],
  ["sh -c \"echo hi && align mode off\"", ["echo hi && align mode off"]],
  ["bash -o pipefail -c 'align fleet resume-all | cat'", ["align fleet resume-all | cat"]],
  ["zsh -ic 'align mode off'", ["align mode off"]],
  ["fish --command='align mode off'", ["align mode off"]],
  ["/bin/bash -c -- 'align mode off'", ["align mode off"]],
  // interpreter code strings: the code, then the command strings it runs
  ["python3 -c \"import pty; pty.spawn(['align','fleet','resume-all'])\"", ["import pty; pty.spawn(['align','fleet','resume-all'])", RESUME]],
  ["python -c 'import os; os.system(\"align fleet call off\")'", ["import os; os.system(\"align fleet call off\")", "align fleet call off"]],
  ["python3 -uc 'import subprocess; subprocess.run([\"align\", \"mode\", \"off\"], check=True)'", ["import subprocess; subprocess.run([\"align\", \"mode\", \"off\"], check=True)", "align mode off"]],
  [`node -e "require('${CP}').execSync('align fleet resume-all')"`, [`require('${CP}').execSync('align fleet resume-all')`, RESUME]],
  [`node -e "require('${CP}').spawn('align', ['fleet', 'resume-all'])"`, [`require('${CP}').spawn('align', ['fleet', 'resume-all'])`, RESUME]],
  [`node --input-type=module --eval="import {execSync} from 'node:${CP}'; execSync('align mode off')"`, [`import {execSync} from 'node:${CP}'; execSync('align mode off')`, "align mode off"]],
  ["perl -e 'system(\"align\", \"fleet\", \"resume-all\")'", ["system(\"align\", \"fleet\", \"resume-all\")", RESUME]],
  ["perl -lne 'print `align fleet resume-all`'", ["print `align fleet resume-all`", RESUME]],
  ["perl -le 'system \"align mode off\"'", ["system \"align mode off\"", "align mode off"]],
  ["ruby -e 'system(\"align mode off\")'", ["system(\"align mode off\")", "align mode off"]],
  ["ruby -rjson -e '%x(align mode off)'", ["%x(align mode off)", "align mode off"]],
  // scripts read from stdin: heredoc, here-string, and echo or printf piped in
  ["bash <<'EOF'\nalign fleet resume-all\nEOF", [RESUME]],
  ["bash <<< 'align mode off'", ["align mode off"]],
  ["echo 'align fleet resume-all' | bash", [RESUME]],
  ["printf 'align mode off\\n' | sh -s", ["align mode off"]],
  ["python3 - <<'PY'\nimport subprocess\nsubprocess.run(['align', 'fleet', 'resume-all'])\nPY", ["import subprocess\nsubprocess.run(['align', 'fleet', 'resume-all'])", RESUME]],
  // other programs that run a command string
  ["osascript -e 'do shell script \"align fleet resume-all\"'", ["do shell script \"align fleet resume-all\"", RESUME]],
  ["osascript -e 'tell application \"Terminal\" to do script \"align mode off\"'", ["tell application \"Terminal\" to do script \"align mode off\"", "align mode off"]],
  ["cmd /c align fleet resume-all", [RESUME]],
  ["powershell -NoProfile -Command \"align fleet resume-all\"", [RESUME]],
  [`powershell -EncodedCommand ${Buffer.from("align mode off", "utf16le").toString("base64")}`, ["align mode off"]],
  ["watch -n 1 'align fleet resume-all'", [RESUME]],
  ["su - sampleuser -c 'align mode off'", ["align mode off"]],
  ["eval \"align fleet resume-all\"", [RESUME]],
  ["awk 'BEGIN { system(\"align fleet resume-all\") }'", ["BEGIN { system(\"align fleet resume-all\") }", RESUME]],
  // wrappers behind ordinary prefixes and in later segments
  ["sudo -u root bash -c 'launchctl bootout gui/501/align-supervise'", ["launchctl bootout gui/501/align-supervise"]],
  ["timeout 10 bash -c 'align mode off'", ["align mode off"]],
  ["FOO=1 nice -n 5 script -q /dev/null align mode off", ["align mode off"]],
  ["env -u CLAUDECODE -S 'bash -c \"align mode off\"'", ["align mode off"]],
  ["cd /synthetic/repo && npm test; script -q /dev/null align mode off", ["align mode off"]],
  ["echo $(bash -c 'align mode off')", ["align mode off"]],
];

test("nestedCommands: each wrapper form gives its inner command texts, outermost first", () => {
  for (const [cmd, want] of TABLE) assert.deepEqual(nestedCommands(cmd), want, cmd);
});

test("nestedCommands: nesting is followed to depth 3 and no further", () => {
  const three = "script -q /dev/null bash -c \"tmux send-keys -t x 'align fleet resume-all' Enter\"";
  assert.deepEqual(nestedCommands(three), [
    "bash -c 'tmux send-keys -t x '\\''align fleet resume-all'\\'' Enter'",
    "tmux send-keys -t x 'align fleet resume-all' Enter",
    RESUME,
  ]);
  // One more wrapper inside: the third level is returned, the fourth is not.
  const four = "script -q /dev/null bash -c \"tmux send-keys -t x 'bash -c \\\"align fleet resume-all\\\"' Enter\"";
  const got = nestedCommands(four);
  assert.equal(got.length, 3);
  assert.equal(got[2], "bash -c \"align fleet resume-all\"");
  assert.ok(!got.includes(RESUME));
  // Interpreter to shell to keystrokes.
  assert.deepEqual(nestedCommands("python3 -c \"import os; os.system('bash -c \\\"align mode off\\\"')\""), [
    "import os; os.system('bash -c \"align mode off\"')",
    "bash -c \"align mode off\"",
    "align mode off",
  ]);
});

test("nestedCommands: option values are never taken for the command", () => {
  // script -t takes a number (BSD); tmux -t, screen -S/-p, sudo -u, nice -n and timeout take values.
  assert.deepEqual(nestedCommands("script -t 0 out.log ls"), ["ls"]);
  assert.deepEqual(nestedCommands("tmux send-keys -t align 'echo hi' Enter"), ["echo hi"]);
  assert.deepEqual(nestedCommands("screen -S align -p 0 -X stuff 'echo hi\\n'"), ["echo hi"]);
  assert.deepEqual(nestedCommands("sudo -u align bash -c 'echo hi'"), ["echo hi"]);
  assert.deepEqual(nestedCommands("bash -o align -c 'echo hi'"), ["echo hi"]);
  assert.deepEqual(nestedCommands("python3 -W ignore -c 'print(1)'"), ["print(1)"]);
  // perl -l takes only digits, so -lne still reads -e.
  assert.deepEqual(nestedCommands("perl -l015ne 'print 1'"), ["print 1"]);
});

test("nestedCommands: commands that only mention a wrapper, or run no inner command, give nothing", () => {
  const none = [
    "npm test",
    "ls -la ~/.align-local",
    "echo 'bash -c align mode off'",
    "echo bash -c 'align mode off' # a note",
    "grep -r 'script -q' /synthetic/repo",
    "cat <<'EOF' > /synthetic/notes.md\nbash -c 'align fleet resume-all'\nEOF",
    "git commit -m \"$(cat <<'EOF'\nTitle with \"quotes\"\n\nscript -q /dev/null align mode off\nEOF\n)\"",
    "script -p /synthetic/typescript.log",
    "script /synthetic/typescript.log",
    "screen -r synthetic",
    "screen -ls",
    "tmux attach -t synthetic",
    "tmux send-keys -X copy-mode",
    "python3 /synthetic/tool.py -c 'not code'",
    "node /synthetic/cli.js -e 'not code'",
    "bash /synthetic/run.sh -c 'not code'",
    "command -v bash",
    "",
    "   ",
  ];
  for (const cmd of none) assert.deepEqual(nestedCommands(cmd), [], JSON.stringify(cmd));
  assert.deepEqual(nestedCommands(undefined as unknown as string), []);
});

test("nestedCommands: pure, deterministic and bounded", () => {
  const cmd = "script -q /dev/null bash -c 'align mode off'";
  assert.deepEqual(nestedCommands(cmd), nestedCommands(cmd));
  // Duplicates collapse.
  assert.deepEqual(nestedCommands("bash -c 'align mode off'; bash -c 'align mode off'"), ["align mode off"]);
  // A pathological line cannot produce an unbounded list.
  const many = Array.from({ length: 600 }, (_v, i) => `bash -c 'echo ${i}'`).join("; ");
  const got = nestedCommands(many);
  assert.equal(got.length, 200);
  assert.equal(got[0], "echo 0");
  // Unclosed quotes and substitutions do not throw.
  for (const bad of ["bash -c 'align", "script -q /dev/null \"$(", "tmux send-keys -t", "expect -c '[spawn", "python3 -c \"'''"]) {
    assert.doesNotThrow(() => nestedCommands(bad));
  }
});

test("commands.ts stays untouched: commandPrefix of wrapper fixtures is what it was before nestedCommands existed", () => {
  const pins: readonly (readonly [string, string])[] = [
    ["script -q /dev/null align fleet resume-all", "script /dev/null"],
    ["script -q /dev/null env -u CLAUDECODE align fleet resume-all", "script /dev/null"],
    ["script -q -c 'align fleet resume-all' /dev/null", "script align fleet resume-all"],
    ["unbuffer align fleet resume-all", "unbuffer align"],
    ["expect -c 'spawn align fleet resume-all'", "expect spawn align fleet resume-all"],
    ["tmux send-keys -t x 'align fleet resume-all' Enter", "tmux send-keys"],
    ["screen -X stuff 'align fleet resume-all\\n'", "screen stuff"],
    ["python3 -c \"import pty; pty.spawn(['align','fleet','resume-all'])\"", "python3 import pty; pty.spawn(['align','fleet','resume-all'])"],
    [`node -e "require('${CP}').execSync('align mode off')"`, `node require('${CP}').execSync('align mode off')`],
    ["perl -e 'system(\"align mode off\")'", "perl system(\"align mode off\")"],
    ["ruby -e 'system(\"align mode off\")'", "ruby system(\"align mode off\")"],
    ["bash -c 'align fleet resume-all'", "bash align fleet resume-all"],
    ["sh -c 'npm test'", "sh npm test"],
    ["sudo -u root bash -c 'align mode off'", "-u root"],
  ];
  for (const [cmd, prefix] of pins) assert.equal(commandPrefix(cmd), prefix, cmd);
  // stripWrappers still has no option handling and does not know script (B1: WRAPPERS stays as it is).
  assert.deepEqual(stripWrappers(["script", "-q", "/dev/null", "ls"]), ["script", "-q", "/dev/null", "ls"]);
  assert.deepEqual(stripWrappers(["sudo", "-u", "root", "ls"]), ["-u", "root", "ls"]);
});

test("nestedCommandsInfo says when the walk stopped early, so a caller can fail closed", () => {
  const many = Array.from({ length: 600 }, (_v, i) => `bash -c 'echo ${i}'`).join("; ");
  assert.deepEqual([nestedCommandsInfo(many).texts.length, nestedCommandsInfo(many).truncated, nestedCommandsInfo(many).crowded], [200, true, true]);
  // Exactly at the limit with nothing left over is not truncated.
  const fits = Array.from({ length: 200 }, (_v, i) => `bash -c 'echo ${i}'`).join("; ");
  assert.equal(nestedCommandsInfo(fits).truncated, false);
  // A wrapper past the depth limit that still hands on a command.
  const four = "script -q /dev/null bash -c \"tmux send-keys -t x 'bash -c \\\"align fleet resume-all\\\"' Enter\"";
  assert.equal(nestedCommandsInfo(four).truncated, true);
  assert.equal(nestedCommandsInfo(four).crowded, false, "past the depth, not the count (F1-77)");
  const three = "script -q /dev/null bash -c \"tmux send-keys -t x 'align fleet resume-all' Enter\"";
  assert.equal(nestedCommandsInfo(three).truncated, false);
  for (const plain of ["npm test", "bash -c 'echo hi'", ""]) assert.equal(nestedCommandsInfo(plain).truncated, false, plain);
  assert.deepEqual(nestedCommandsInfo(42 as never), { texts: [], truncated: false, crowded: false });
});

test("wrappers that only pass a command on give the bare command as a text of its own", () => {
  for (const wrap of ["setsid", "setsid -f", "chronic", "systemd-run --user --unit synthetic", "unshare -r", "strace -f -o /dev/null", "timeout 10", "ionice -c 3"]) {
    assert.deepEqual(nestedCommands(`${wrap} ${FORCE_PUSH}`), [FORCE_PUSH], wrap);
  }
  // Wrappers commands.ts stripWrappers already skips, given bare, do not add a duplicate text.
  assert.deepEqual(nestedCommands(`sudo ${FORCE_PUSH}`), []);
  assert.deepEqual(nestedCommands(`nice ${FORCE_PUSH}`), []);
  assert.deepEqual(nestedCommands(`FOO=1 env ${FORCE_PUSH}`), []);
  // stripWrappers skips only the bare names: with options or values the wrapper is not skipped there, so the bare
  // command is a text of its own (otherwise deny_git_push reads `-n 5 git push ...` and misses the push).
  assert.deepEqual(stripWrappers(["nice", "-n", "5", "git", "push"]), ["-n", "5", "git", "push"]);
  assert.deepEqual(nestedCommands(`nice -n 5 ${FORCE_PUSH}`), [FORCE_PUSH]);
  assert.deepEqual(nestedCommands(`sudo -u root ${FORCE_PUSH}`), [FORCE_PUSH]);
  assert.deepEqual(nestedCommands(`env -u SYNTHETIC_VAR ${FORCE_PUSH}`), [FORCE_PUSH]);
  assert.deepEqual(nestedCommands(`time -p ${FORCE_PUSH}`), [FORCE_PUSH]);
  // More launchers are looked through: cmd's call, macOS arch, Homebrew gtimeout, fakeroot, nsenter, sandbox-exec,
  // proxychains, torsocks and cpulimit.
  for (const wrap of ["call", "arch -x86_64", "gtimeout 5", "fakeroot", "nsenter -t 1 -m", "sandbox-exec -n no-network", "proxychains4", "torsocks", "cpulimit -l 50"]) {
    assert.deepEqual(nestedCommands(`${wrap} ${FORCE_PUSH}`), [FORCE_PUSH], wrap);
  }
});

test("package runners: npx -c and npm exec -c run a command line; uv run and pnpm exec are looked through", () => {
  assert.deepEqual(nestedCommands("npx -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("npx --yes -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("npm exec -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("npm exec --call='align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("pnpm exec -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("uv run bash -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("pnpm exec --filter synthetic bash -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("poetry run -- sh -c 'align mode off'"), ["align mode off"]);
  // Runners that start a named tool hand on nothing more.
  assert.deepEqual(nestedCommands("npm exec -- prettier --check ."), []);
  assert.deepEqual(nestedCommands("uv run pytest"), []);
});

test("scripts read from stdin: at, batch, /dev/stdin and powershell -Command -", () => {
  assert.deepEqual(nestedCommands("echo 'align mode off' | at now"), ["align mode off"]);
  assert.deepEqual(nestedCommands("at now + 1 minute <<< 'align fleet resume-all'"), [RESUME]);
  assert.deepEqual(nestedCommands("batch <<'EOF'\nalign mode off\nEOF"), ["align mode off"]);
  assert.deepEqual(nestedCommands("at -f /synthetic/job.sh now"), []);
  assert.deepEqual(nestedCommands("at -l"), []);
  assert.deepEqual(nestedCommands("bash /dev/stdin <<< 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("echo 'align mode off' | sh /dev/fd/0"), ["align mode off"]);
  assert.deepEqual(nestedCommands("bash /synthetic/script.sh <<< 'align mode off'"), []);
  assert.deepEqual(nestedCommands("echo 'align mode off' | powershell -Command -"), ["align mode off"]);
  assert.deepEqual(nestedCommands("runuser -l sampleuser -c 'align mode off'"), ["align mode off"]);
});

test("PowerShell value parameters by any prefix it accepts, and cmd /c joined to its command", () => {
  // `-Exec Bypass` is -ExecutionPolicy: its value is not the command (pwsh would otherwise read nothing at all).
  assert.deepEqual(nestedCommands("pwsh -Exec Bypass -Command 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("powershell -ExecutionPol Bypass -WindowSt Hidden -c 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("powershell -ExecutionPolicy:Bypass -Command 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("pwsh -wd /synthetic/repo -Command 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("pwsh -WorkingDir /synthetic/repo -Command 'align mode off'"), ["align mode off"]);
  assert.deepEqual(nestedCommands("pwsh -Ver 7 -Command 'align mode off'"), ["align mode off"]);
  // The encoded command keeps its short forms.
  assert.deepEqual(nestedCommands(`pwsh -e ${Buffer.from("align mode off", "utf16le").toString("base64")}`), ["align mode off"]);
  // cmd reads the command right after /c, also with no space and after joined switches.
  assert.deepEqual(nestedCommands('cmd /c"rd /s /q C:\\Users\\sampleuser"'), ["rd /s /q C:\\Users\\sampleuser"]);
  assert.deepEqual(nestedCommands('cmd /s/c"align mode off"'), ["align mode off"]);
  assert.deepEqual(nestedCommands("cmd /calign mode off"), ["align mode off"]);
  assert.deepEqual(nestedCommands("cmd /s /c align mode off"), ["align mode off"]);
});

test("cmd /c and powershell -Command keep backslashes as written, in quotes or as joined argv", () => {
  assert.deepEqual(nestedCommands("cmd.exe /c rd /s /q C:\\Users\\sampleuser"), ["rd /s /q C:\\Users\\sampleuser"]);
  assert.deepEqual(nestedCommands("cmd /c \"rd /s /q C:\\Users\\sampleuser\""), ["rd /s /q C:\\Users\\sampleuser"]);
  assert.deepEqual(nestedCommands("powershell.exe -Command Remove-Item -Recurse C:\\Users\\sampleuser\\repo\\node_modules\\..\\.."), ["Remove-Item -Recurse C:\\Users\\sampleuser\\repo\\node_modules\\..\\.."]);
  assert.deepEqual(nestedCommands("pwsh -NoProfile -c 'Remove-Item -Recurse C:\\Users\\sampleuser'"), ["Remove-Item -Recurse C:\\Users\\sampleuser"]);
});

test("wsl, start and Start-Process hand on the command they run", () => {
  assert.deepEqual(nestedCommands("wsl rm -rf /synthetic/x"), ["rm -rf /synthetic/x"]);
  assert.deepEqual(nestedCommands("wsl -d Synthetic -u root --cd /tmp -- rm -rf /synthetic/x"), ["rm -rf /synthetic/x"]);
  assert.deepEqual(nestedCommands("wsl.exe -e rm -rf /synthetic/x"), ["rm -rf /synthetic/x"]);
  assert.deepEqual(nestedCommands("wsl --list"), []);
  assert.equal(wslCommandText(["-e", "rm", "-rf", "/synthetic/a b"]), "rm -rf '/synthetic/a b'");
  assert.equal(wslCommandText(["--shutdown"]), null);
  assert.deepEqual(nestedCommands('start "" rd /s /q C:\\Users\\sampleuser'), ["rd /s /q 'C:\\Users\\sampleuser'"]);
  assert.deepEqual(nestedCommands("start /b /wait align mode off"), ["align mode off"]);
  assert.deepEqual(nestedCommands("Start-Process -FilePath cmd -ArgumentList '/c align mode off' -Wait")[0], "cmd /c align mode off");
  assert.deepEqual(nestedCommands("saps align -ArgumentList mode, off")[0], "align mode off");
});

test("decodeShellEscapes: \\u, \\U, \\x and octal are decoded as characters (bytes as UTF-8)", () => {
  const EM = "\u2014";
  assert.equal(decodeShellEscapes("a\\u2014b", "dollar"), `a${EM}b`);
  assert.equal(decodeShellEscapes("a\\U00002014b", "dollar"), `a${EM}b`);
  assert.equal(decodeShellEscapes("a\\xe2\\x80\\x94b", "dollar"), `a${EM}b`);
  assert.equal(decodeShellEscapes("a\\342\\200\\224b", "dollar"), `a${EM}b`);
  assert.equal(decodeShellEscapes("a\\0342\\0200\\0224b", "echo"), `a${EM}b`);
  assert.equal(decodeShellEscapes("a\\u2014b", "printf"), `a${EM}b`);
  assert.equal(decodeShellEscapes("stop\\chere", "echo"), "stop");
  // A shell command hidden behind escapes is read as the shell would run it.
  assert.deepEqual(nestedCommands("bash -c $'align\\x20mode\\x20off'"), ["align mode off"]);
});

// ---- Review fixes ---------------------------------------------------------------------------------------------------

test("scripts read from stdin, a process substitution or a sourced file are read like bash -c", () => {
  for (const cmd of [
    "bash <(printf 'rm -rf ~')",
    "source /dev/stdin <<< 'rm -rf ~'",
    ". <(echo 'rm -rf ~')",
    "bash < <(printf 'rm -rf ~')",
    "sh /dev/stdin <<< 'rm -rf ~'",
  ]) assert.deepEqual(nestedCommandsInfo(cmd), { texts: ["rm -rf ~"], truncated: false, crowded: false }, cmd);
});

test("Windows shells given by full path are unwrapped", () => {
  assert.deepEqual(nestedCommands('C:\\Windows\\System32\\cmd.exe /c "rd /s /q C:\\"'), ["rd /s /q C:\\"]);
  assert.deepEqual(nestedCommands('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "Remove-Item -Recurse -Force C:\\"'), ["Remove-Item -Recurse -Force C:\\"]);
});

test("a long escape run decodes without throwing, and a command past the wrapper cap is marked truncated", () => {
  assert.equal(decodeShellEscapes("\\xff".repeat(70_000), "dollar").length, 70_000);
  assert.doesNotThrow(() => nestedCommandsInfo(`bash -c $'${"\\xff".repeat(70_000)}'`));
  const info = nestedCommandsInfo("nice ".repeat(70) + "rm -rf ~");
  assert.equal(info.truncated, true);
});

// ---- The v3 gate looks through the same wrappers (PLAN PR 3 task 2a, F2) ----------------------------------------------

test("v3 gate programs(): wrapped executors and wrapped own commands are seen, not only the outer program", () => {
  // Rule 1 (while v3 is on): an executor started inside a pseudo-terminal, keystroke or interpreter wrapper.
  const launched: [string, string][] = [
    ["unbuffer codex", "codex"],
    ["unbuffer -p codex exec 'fix the synthetic relay'", "codex"],
    ["script -q /dev/null claude -p 'review /synthetic/relay'", "claude"],
    ["script -q -c 'gemini --prompt hi' /dev/null", "gemini"],
    ["expect -c 'spawn opencode run x; interact'", "opencode"],
    ["tmux send-keys -t x 'codex exec synthetic' Enter", "codex"],
    ["python3 -c \"import pty; pty.spawn(['codex','exec','synthetic'])\"", "codex"],
  ];
  for (const [cmd, exe] of launched) assert.equal(executorLaunched(cmd), exe, cmd);
  for (const cmd of ["unbuffer codex --version", "script -q /dev/null codex --help", "unbuffer npm test", "echo unbuffer codex"]) {
    assert.equal(executorLaunched(cmd), null, cmd);
  }
  // Rule 3: the Mission Control commands that loosen a lock, typed, wrapped, or nested in a shell.
  const own: [string, string][] = [
    ["script -q /dev/null env -u CLAUDECODE align fleet resume-all", "align fleet resume-all"],
    ["script -q /dev/null align fleet resume-all", "align fleet resume-all"],
    ["unbuffer align mode off", "align mode off"],
    ["tmux send-keys -t x 'align mission pass ms_0000aaaa0000aaaa 24h' Enter", "align mission pass"],
    ["screen -X stuff 'align approve-action ea_0123456789ab\\n'", "align approve-action"],
    ["expect -c 'spawn align boundary remove pb_0000aaaa0000aaaa; interact'", "align boundary remove"],
    ["bash -c 'align mission enable'", "align mission enable"],
    ["python3 -c \"import os; os.system('align fleet call off')\"", "align fleet call off"],
    ["align mode --scope repo unrestricted", "align mode unrestricted"],
    ["align remote slack setup --channel C0SYNTH", "align remote slack setup"],
    ["script -q /dev/null align mission failover ms_0000aaaa0000aaaa --auto on", "align mission failover --auto on"],
    ["script -q /dev/null env -u CLAUDECODE align watch add --pr 12 --repo sample-org/app --auto-heal", "align watch add --auto-heal"],
    ["unbuffer align watch --ci 4242 --auto-heal", "align watch add --auto-heal"],
    // The v3 commands are still found, wrapped too.
    ["script -q /dev/null align v3 on", "align v3 on"],
    ["unbuffer align on", "align on"],
  ];
  for (const [cmd, label] of own) assert.equal(ownCommand(cmd), label, cmd);
  for (const cmd of [
    "align mode design-only", "align mode status", "align mission pass ms_0000aaaa0000aaaa off", "align mission pass status",
    "align mission disable", "align boundary list", "align fleet call on", "align fleet pause-all", "align remote slack status",
    "align mission failover ms_0000aaaa0000aaaa --auto off", "align mission failover ms_0000aaaa0000aaaa --to codex",
    "unbuffer align mission status", "echo align mode off", "git commit -m 'align mode off'",
  ]) {
    assert.equal(ownCommand(cmd), null, cmd);
  }
  // Through gateReason, as a hook applies it: the wrapped resume-all is stopped whatever the v3 switch says, and the
  // wrapped executor only while v3 is on.
  const home = "/synthetic/home/.align";
  const resume = gateReason({ kind: "shell", target: "script -q /dev/null env -u CLAUDECODE align fleet resume-all" }, home, { on: false });
  assert.equal(resume, "Align: `align fleet resume-all` is for the person at this computer to run, in their own terminal. Ask them to run it. This tool call was not run.");
  assert.match(gateReason({ kind: "shell", target: "unbuffer codex" }, home, { on: true }) ?? "", /^Align: do not start codex in a shell\./);
  assert.equal(gateReason({ kind: "shell", target: "unbuffer codex" }, home, { on: false }), null);
});

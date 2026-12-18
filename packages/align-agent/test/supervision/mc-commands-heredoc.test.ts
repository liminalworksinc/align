// stripHeredocs (engine/commands.ts): heredoc bodies are dropped, and the commands after a closed heredoc are kept.
// Pure string tables: no database, no subprocess, no network. Every command, file, folder and home in this file is
// SYNTHETIC (/synthetic/..., notes.txt). Nothing here runs a command or touches a file.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  commandPrefix, HEREDOC_BODIES_MAX, isPollingCommand, isTestCommand, isVerifyCommand, scanHeredocs, shellWriteTargets, stripHeredocs, verifySegment,
} from "../../src/supervision/engine/commands.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, destructiveShell, type DestructiveContext } from "../../src/supervision/engine/destructive.ts";
import { capabilitiesOf, type CapabilityContext } from "../../src/supervision/engine/mode-rules.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const CTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const rules = (cmd: string): string[] => destructiveShell(cmd, CTX).map((h) => h.rule);
const CAP_CTX: CapabilityContext = { session_id: "s-heredoc", cwd: REPO, repo_root: REPO, home: HOME, branch: "feature/relay", platform: "darwin" };
const caps = (cmd: string): string[] => [...capabilitiesOf([{ kind: "shell", target: cmd }], [], CAP_CTX)].sort();

test("a closed heredoc keeps the commands after it", () => {
  const cmd = "cat <<EOF > notes.txt\nhello\nEOF\nnpm test";
  assert.equal(stripHeredocs(cmd), "cat <<HEREDOC > notes.txt\nnpm test");
  assert.equal(isTestCommand(cmd), true, "the probe from the open finding");
  assert.equal(isTestCommand("npm test"), true);
  assert.equal(isVerifyCommand(cmd), true);
  assert.equal(verifySegment(cmd), verifySegment("npm test"));
  // The first command still names the event.
  assert.equal(commandPrefix(cmd), "cat");
});

test("the body of a closed heredoc is never read as a command", () => {
  const cmd = "cat <<EOF > notes.txt\nnpm test\nsleep 5\nEOF\necho done";
  assert.equal(stripHeredocs(cmd), "cat <<HEREDOC > notes.txt\necho done");
  assert.equal(isTestCommand(cmd), false);
  assert.equal(isPollingCommand(cmd), false);
});

test("the forms of an opener: quoted, dashed, spaced, with a pipe after it, and an empty body", () => {
  const table: readonly (readonly [string, string])[] = [
    ["cat <<'EOF' | tee notes.txt\nfoo\nEOF\nsleep 5", "cat <<HEREDOC | tee notes.txt\nsleep 5"],
    ["cat <<\"EOF\"\nfoo\nEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<-EOF\n\tx\n\tEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat << EOF\nx\nEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<EOF\nEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["python3 - <<'PY'\nprint(1)\nPY\nnpm run build && npm test", "python3 - <<HEREDOC\nnpm run build && npm test"],
    // A line that only starts with the delimiter does not close the heredoc.
    ["cat <<EOF\nEOFX\nEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<EOF\nEOF trailing\nnpm test", "cat <<HEREDOC"],
  ];
  for (const [cmd, want] of table) assert.equal(stripHeredocs(cmd), want, JSON.stringify(cmd));
  assert.equal(isPollingCommand(table[0][0]), true, "sleep after a closed heredoc is seen");
});

test("two heredocs: on one line they take their bodies in order, and one after the other both close", () => {
  assert.equal(stripHeredocs("cat <<A <<B\na\nA\nb\nB\nnpm test"), "cat <<HEREDOC <<HEREDOC\nnpm test");
  assert.equal(stripHeredocs("cat <<EOF\none\nEOF\ncat <<EOF\ntwo\nEOF\nnpm test"), "cat <<HEREDOC\ncat <<HEREDOC\nnpm test");
  assert.equal(isTestCommand("cat <<A <<B\na\nA\nb\nB\nnpm test"), true);
  // The first one is never closed: everything after its opener line is its body, and the second opener keeps its place.
  assert.equal(stripHeredocs("cat <<A <<B\na\nb\nB\nnpm test"), "cat <<HEREDOC <<HEREDOC");
});

test("a heredoc with no terminator runs to the end, and the placeholder is not read as an opener again", () => {
  assert.equal(stripHeredocs("cat <<EOF\nbody"), "cat <<HEREDOC");
  assert.equal(stripHeredocs("cat <<EOF > notes.txt\nnpm test\nmore"), "cat <<HEREDOC > notes.txt");
  assert.equal(isTestCommand("cat <<EOF > notes.txt\nnpm test\nmore"), false, "a cut command's body is not a test run");
  // A delimiter named like the placeholder closes like any other.
  assert.equal(stripHeredocs("cat <<HEREDOC\nx\nHEREDOC\nnpm test"), "cat <<HEREDOC\nnpm test");
  // A body line that looks like an opener is body text.
  assert.equal(stripHeredocs("cat <<EOF\nbody <<X\nEOF\nnpm test"), "cat <<HEREDOC\nnpm test");
});

test("a here-string is not a heredoc", () => {
  for (const cmd of ["cat <<< word\nnpm test", "cat <<<word\nnpm test", "grep -c x <<< \"$text\"\nnpm test"]) {
    assert.equal(stripHeredocs(cmd), cmd, JSON.stringify(cmd));
    assert.equal(isTestCommand(cmd), true, JSON.stringify(cmd));
  }
  assert.equal(commandPrefix("cat <<< word\nnpm test"), "cat");
});

test("a command on one line is returned as it is, so its prefix does not change", () => {
  const single = [
    "npm test", "cat <<EOF", "cat <<< word", "cat <<<word", "cat << 'EOF' > notes.txt", "x=$((a << b))", "echo \"a << b\"", "python3 - <<PY",
    "cat <<-EOF | tee notes.txt", "git commit -m \"a <<b\"", "a << b << c", "", "<<", "<<<", "cat <<EOF <<EOF2", "bash -c 'cat <<EOF'", "cat <<HEREDOC",
    "ssh host.example.test 'cat <<EOF'", "cat <<\"EOF\"", "git status && npm test", "cd /synthetic/relay && node --test",
  ];
  for (const cmd of single) assert.equal(stripHeredocs(cmd), cmd, JSON.stringify(cmd));
  // Lines without a heredoc, and an opener on the last line (it has no body), are untouched too.
  for (const cmd of ["echo a\necho b", "echo a\ncat <<EOF", "npm test\n"]) assert.equal(stripHeredocs(cmd), cmd, JSON.stringify(cmd));
  assert.equal(commandPrefix("npm test"), "npm test");
  assert.equal(commandPrefix("cat <<EOF"), "cat");
  assert.equal(commandPrefix("git status && npm test"), "git status");
});

test("the destructive-command reader sees a command after a closed heredoc, and not one inside a body", () => {
  assert.deepEqual(rules("rm -rf ~"), ["rm_recursive_force"]);
  assert.deepEqual(rules("cat <<EOF > notes.txt\nhello\nEOF\nrm -rf ~"), ["rm_recursive_force"]);
  assert.deepEqual(rules("cat <<EOF > notes.txt\nrm -rf ~\nEOF\necho done"), []);
});

test("a file written from a heredoc is still found, with the commands after it", () => {
  const cmd = "cat > notes.txt <<EOF\nhello > other.txt\nEOF\necho done > done.txt";
  assert.deepEqual(shellWriteTargets(cmd, REPO).map((p) => p.split("/").pop()).sort(), ["done.txt", "notes.txt"]);
});

test("the delimiter is the whole word bash reads: dashes, dots, quotes and escapes are part of it, and quote removal applies", () => {
  const table: readonly (readonly [string, string])[] = [
    ["cat > notes.md <<END-NOTES\nrm -rf src\nEND\nEND-NOTES\nnpm test", "cat > notes.md <<HEREDOC\nnpm test"],
    ["cat <<EOF.x\nEOF\nEOF.x\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<'END-OF-FILE'\nx\nEND-OF-FILE\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<\"a b\"\nx\na b\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<\\EOF\nx\nEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<E\"O\"F\nx\nEOF\nnpm test", "cat <<HEREDOC\nnpm test"],
    ["cat <<1\nx\n1\nnpm test", "cat <<HEREDOC\nnpm test"],
    // The word ends at a metacharacter: the rest of the line stays.
    ["cat <<EOF|sh\nx\nEOF\nnpm test", "cat <<HEREDOC|sh\nnpm test"],
    ["x=$(cat <<EOF)\nbody\nEOF\nnpm test", "x=$(cat <<HEREDOC)\nnpm test"],
  ];
  for (const [cmd, want] of table) assert.equal(stripHeredocs(cmd), want, JSON.stringify(cmd));
  assert.equal(isTestCommand("cat > notes.md <<END-NOTES\nhello\nEND-NOTES\nnpm test"), true);
});

test("a << that bash does not read as a heredoc is not one: inside quotes, in a comment, in arithmetic", () => {
  for (const cmd of [
    "echo \"type <<EOF to start\"\nnpm test\nEOF",
    "echo 'a <<EOF'\nnpm test\nEOF",
    "echo hi # see <<EOF\nnpm test\nEOF",
    "echo $((1 << 2))\nnpm test\n2",
    "(( x = 1 << 3 ))\nnpm test\n3",
    // A double-quoted string that runs over lines carries its quote to the next line.
    "echo \"first\n<<EOF\nlast\"\nnpm test\nEOF",
  ]) {
    assert.equal(stripHeredocs(cmd), cmd, JSON.stringify(cmd));
    assert.equal(isTestCommand(cmd), true, JSON.stringify(cmd));
  }
  // ANSI-C quoting: an escaped quote does not end it.
  assert.equal(stripHeredocs("echo $'it\\'s <<EOF'\nnpm test\nEOF"), "echo $'it\\'s <<EOF'\nnpm test\nEOF");
  // Inside a command substitution, even within double quotes, it is one (a commit message written from a heredoc).
  const commit = "git commit -m \"$(cat <<'EOF'\nFix the build\n\nnpm test passes again\nEOF\n)\"\nnpm run lint";
  assert.equal(stripHeredocs(commit), "git commit -m \"$(cat <<HEREDOC\n)\"\nnpm run lint");
  assert.equal(isTestCommand(commit), false, "the message is not a test run");
  // A heredoc inside a backtick substitution reads its body from the backtick's own text only: bash runs the lines
  // after it as commands (`body: command not found`), so they stay.
  assert.equal(stripHeredocs("echo \"`cat <<EOF`\"\nbody\nEOF\nnpm test"), "echo \"`cat <<EOF`\"\nbody\nEOF\nnpm test");
});

test("the destructive-command gate: a dashed, dotted or quoted delimiter, or a quoted <<WORD, hides nothing after it", () => {
  const push = "git push --force origin main";
  assert.deepEqual(rules(push), ["git_force_push_protected"]);
  assert.deepEqual(rules("rm -rf /synthetic/home/relay-refactor/src"), ["rm_recursive_force"]);
  for (const before of [
    "cat > /dev/null <<END-OF-FILE\nx\nEND-OF-FILE\n",
    "cat > /dev/null <<EOF.x\nx\nEOF.x\n",
    "cat > /dev/null <<'END-OF-FILE'\nx\nEND-OF-FILE\n",
    "echo \"type <<EOF to start\"\n",
    "echo 'type <<EOF to start'\n",
    "echo hi # <<EOF\n",
    "echo $((1<<X))\n",
  ]) {
    assert.deepEqual(rules(`${before}rm -rf /synthetic/home/relay-refactor/src`), ["rm_recursive_force"], JSON.stringify(before));
    assert.deepEqual(rules(`${before}${push}`), ["git_force_push_protected"], JSON.stringify(before));
    // With a line after them that looks like the short or the quoted terminator, too.
    for (const end of ["END", "EOF", "X"]) assert.deepEqual(rules(`${before}${push}\n${end}`), ["git_force_push_protected"], JSON.stringify([before, end]));
  }
  // An opener that never finds its terminator: bash reads the rest as its body, and the gate reads it as commands
  // too (fail closed), so a delimiter Align misjudged cannot hide a command.
  assert.deepEqual(rules(`cat > notes.txt <<EOF\nhello\n${push}`), ["git_force_push_protected"]);
  // A closed heredoc's body is still only data.
  assert.deepEqual(rules("cat > notes.txt <<END-NOTES\nrm -rf ~\nEND-NOTES\necho done"), []);
  assert.deepEqual(rules("git commit -m \"$(cat <<'EOF'\nrm -rf ~ is refused now\nEOF\n)\""), []);
});

test("scanHeredocs: the bodies in order, whether one is left open, and keepOpen keeps an open body's lines", () => {
  const none = { expands: [], unread: false, unsure: false };
  assert.deepEqual(scanHeredocs("cat <<A <<B\na1\na2\nA\nb\nB\nnpm test"), { text: "cat <<HEREDOC <<HEREDOC\nnpm test", bodies: ["a1\na2", "b"], open: false, expands: [true, true], unread: false, unsure: false });
  assert.deepEqual(scanHeredocs("cat <<EOF\nbody\nmore"), { text: "cat <<HEREDOC", bodies: ["body\nmore"], open: true, expands: [true], unread: false, unsure: false });
  assert.deepEqual(scanHeredocs("cat <<EOF\nbody\nmore", true), { text: "cat <<HEREDOC\nbody\nmore", bodies: ["body\nmore"], open: true, expands: [true], unread: false, unsure: false });
  assert.deepEqual(scanHeredocs("npm test"), { text: "npm test", bodies: [], open: false, ...none });
  // A quoted or escaped delimiter (any part of it) expands nothing in its body.
  assert.deepEqual(scanHeredocs("cat <<'A' <<\\B <<C <<\"D\" <<E\"\"\na\nA\nb\nB\nc\nC\nd\nD\ne\nE\nnpm test").expands, [false, false, true, false, false]);
  assert.equal(scanHeredocs(`${"cat <<A\nx\nA\n".repeat(20)}npm test`).bodies.length, HEREDOC_BODIES_MAX);
});

test("known limit: a text is stripped once; the remote command of an ssh call is stripped only once, inside its quotes", () => {
  // Stripping the output again reads the placeholder as an opener with no terminator.
  const once = stripHeredocs("cat <<EOF > notes.txt\nhello\nEOF\nnpm test");
  assert.equal(stripHeredocs(once), "cat <<HEREDOC > notes.txt");
  // The heredoc of a multi-line ssh call sits inside quotes, so the outer line keeps it and segmentMatches strips the
  // remote command once: the test run after it is seen.
  assert.equal(isTestCommand("ssh host.example.test 'cat <<EOF > notes.txt\nhello\nEOF\nnpm test'"), true);
  assert.equal(isTestCommand("ssh host.example.test 'cat <<EOF > notes.txt\nnpm test\nEOF'"), false);
  assert.equal(isTestCommand("ssh host.example.test 'npm test'"), true);
});

test("large inputs give the same answers (results only; no clock is read here)", () => {
  const body = "line of body text\n".repeat(20_000);
  assert.equal(stripHeredocs(`cat <<EOF > notes.txt\n${body}EOF\nnpm test`), "cat <<HEREDOC > notes.txt\nnpm test");
  assert.equal(stripHeredocs(`cat <<EOF\n${" ".repeat(60_000)}x\n${body}`), "cat <<HEREDOC");
  const many = `${"<<A ".repeat(2_000)}\n${"A\n".repeat(2_000)}npm test`;
  assert.ok(stripHeredocs(many).endsWith("\nnpm test"));
  assert.equal(stripHeredocs(`cat <<${" ".repeat(60_000)}\nnpm test`), `cat <<${" ".repeat(60_000)}\nnpm test`);
});

// Each input below was run in bash 5.3 with `echo` in place of the command: bash runs the line Align must see. Before
// the fix each one hid `rm -rf ~` from the destructive-command gate (and `touch` or `git commit` from the mode checks).
const BASH_RUNS_IT: readonly (readonly [string, string])[] = [
  // The terminator is a line exactly equal to the delimiter: " EOF" does not end the body, so the second opener is
  // body text and `rm` runs after the real "EOF".
  ["a terminator with a leading blank", "cat <<EOF\n EOF\ncat <<X\nEOF\n@CMD\nX"],
  ["a terminator with a trailing blank", "cat <<EOF\nhi\nEOF \ncat <<X\nEOF\n@CMD\nX"],
  // `<<-` strips leading tabs only, never spaces.
  ["a dashed opener and a terminator after spaces", "cat <<-EOF\nhi\n  EOF\ncat <<X\n\tEOF\n@CMD\nX"],
  // `<<` inside `${...}` or `$[...]` is pattern or arithmetic text, not an opener.
  ["<< inside a ${...} substitution", "x=a; echo ${x/<<EOF/}\n@CMD\nEOF/}"],
  ["<< inside a ${...} pattern removal", "x=${y//<<Z}\n@CMD\nZ}"],
  ["<< after # inside ${...}", "y=${x#<<EOF}\n@CMD\nEOF}"],
  ["<< inside $[...]", "x=1; echo $[x<<EOF]\n@CMD\nEOF]"],
  ["<< inside arithmetic that runs over two lines", "echo $((1 +\n1 <<EOF))\n@CMD\nEOF"],
  // The body starts after the logical line: a continuation backslash or an open quote carries the opener's line on.
  ["a continuation backslash after the opener", "cat <<EOF \\\n; @CMD\nhello\nEOF"],
  ["a continuation backslash with no body after it", "cat <<EOF \\\n; @CMD\nEOF"],
  ["a double quote open across the opener's line", "cat <<EOF; echo \"x\n\"; @CMD\nbody\nEOF"],
  ["a single quote open across the opener's line", "cat <<EOF; echo 'x\n'; @CMD\nbody\nEOF"],
  ["a ${...} open across the opener's line", "cat <<EOF ${x:-\n}; @CMD\nbody\nEOF"],
  // ANSI-C and locale quoting in the delimiter: bash ends the body at EOF.
  ["an ANSI-C quoted delimiter", "cat <<$'EOF'\nhi\nEOF\n@CMD\nEOF"],
  ["a locale quoted delimiter", "cat <<$\"EOF\"\nhi\nEOF\n@CMD\nEOF"],
  // Delimiters Align cannot decode are read fail closed.
  ["an ANSI-C delimiter with an escape (bash reads EOF)", "cat <<$'E\\x4fF'\nhi\nEOF\n@CMD\nE\\x4fF"],
  ["a delimiter continued onto the next line (bash reads EOF)", "cat <<E\\\nOF\nEOF\n@CMD\nE"],
  // bash 5 ends a heredoc inside $(...) or <(...) at a line that starts with the delimiter and has a ")" after it.
  ["EOF) inside a command substitution", "echo $(cat <<EOF\nhi\nEOF)\n@CMD\nEOF"],
  ["EOF) inside a process substitution", "cat <(cat <<EOF\nline\nEOF)\n@CMD\nEOF"],
  // A heredoc inside backticks reads only the backtick's text.
  ["a heredoc inside a backtick substitution", "echo \"`cat <<EOF`\"\n@CMD\nEOF"],
];

test("the destructive-command gate sees a command bash runs after a heredoc opener it reads differently", () => {
  for (const [why, shape] of BASH_RUNS_IT) {
    assert.deepEqual(rules(shape.replace("@CMD", "rm -rf ~")), ["rm_recursive_force"], why);
  }
  // Controls: a real body is still only data, in each of the forms above that has one.
  assert.deepEqual(rules("cat <<EOF \\\n> notes.txt\nrm -rf ~\nEOF\necho done"), []);
  assert.deepEqual(rules("cat <<-EOF\n\trm -rf ~\n\tEOF\necho done"), []);
  assert.deepEqual(rules("cat <<$'EOF'\nrm -rf ~\nEOF\necho done"), []);
  // The heredoc of a `$( )` that closed on its own line: bash 5 reads the next line as its body, but bash 3.2 (macOS's
  // /bin/bash), sh and zsh give it no lines and run that line. The shells disagree, so the reader fails closed (R3-19).
  assert.deepEqual(rules("x=$(cat <<EOF)\nrm -rf ~\nEOF\necho done"), ["rm_recursive_force"]);
  assert.deepEqual(rules("cat <<EOF; echo \"a\nb\"\nrm -rf ~\nEOF\necho done"), []);
});

test("the mode checks see a write or commit bash runs after a heredoc opener", () => {
  assert.deepEqual(caps("touch src/app.ts"), ["edit_code"]);
  assert.ok(caps("git commit -am x").includes("git_local"));
  for (const [why, shape] of BASH_RUNS_IT) {
    assert.ok(caps(shape.replace("@CMD", "touch src/app.ts")).includes("edit_code"), why);
    assert.ok(caps(shape.replace("@CMD", "git commit -am x")).includes("git_local"), why);
  }
  // An opener whose terminator never comes: the mode checks read the lines after it (fail closed), as the
  // destructive gate does.
  assert.ok(caps("cat > notes.txt <<EOF\nhello\ntouch src/app.ts").includes("edit_code"));
  // A closed body is still only data.
  assert.deepEqual(caps("cat > /tmp/notes.txt <<EOF\ntouch src/app.ts\nEOF"), ["run_local"]);
});

test("scanHeredocs reads bodies where bash does: after the logical line, in each substitution's own context", () => {
  // A continuation joins the next line to the opener's line.
  assert.deepEqual(scanHeredocs("cat <<EOF \\\n| sort\nb\na\nEOF\nnpm test"), { text: "cat <<HEREDOC \\\n| sort\nnpm test", bodies: ["b\na"], open: false, expands: [true], unread: false, unsure: false });
  // A continuation inside a comment is no continuation.
  assert.deepEqual(scanHeredocs("cat <<EOF # note \\\nbody\nEOF\nnpm test"), { text: "cat <<HEREDOC # note \\\nnpm test", bodies: ["body"], open: false, expands: [true], unread: false, unsure: false });
  // An opener before a $( that spans lines waits until the substitution closes; one inside it is read at its own line break.
  assert.deepEqual(scanHeredocs("cat <<A $(cat <<B\nbinner\nB\n)\nouter\nA\nnpm test"), { text: "cat <<HEREDOC $(cat <<HEREDOC\n)\nnpm test", bodies: ["binner", "outer"], open: false, expands: [true, true], unread: false, unsure: false });
  // A substitution that closes on the opener's line hands its heredoc to the line, read before the line's own.
  assert.deepEqual(scanHeredocs("cat <<A; x=$(cat <<B)\nfirst\nA\nsecond\nB\nouter\nA\nnpm test"), { text: "cat <<HEREDOC; x=$(cat <<HEREDOC)\nnpm test", bodies: ["first\nA\nsecond", "outer"], open: false, expands: [true, true], unread: false, unsure: true });
  // The commit-message form keeps working, and its last line closes the quotes (keepOpen gives the same text).
  const commit = "git commit -m \"$(cat <<'EOF'\nFix the build\nEOF\n)\"\nnpm test";
  assert.deepEqual(scanHeredocs(commit, true), { text: "git commit -m \"$(cat <<HEREDOC\n)\"\nnpm test", bodies: ["Fix the build"], open: false, expands: [false], unread: false, unsure: false });
  // A process substitution is a context of its own too.
  assert.deepEqual(scanHeredocs("diff <(cat <<EOF\na\nEOF\n) notes.txt\nnpm test").text, "diff <(cat <<HEREDOC\n) notes.txt\nnpm test");
});

test("scanHeredocs fails closed where it cannot read the text the way bash does", () => {
  for (const cmd of ["cat <<$'E\\x4fF'\nhi\nEOF\nnpm test", "cat <<E\\\nOF\nEOF\nnpm test", "cat <<'EOF\nEOF'\nnpm test", "echo $(cat <<EOF\nhi\nEOF)\nnpm test\nEOF"]) {
    const kept = scanHeredocs(cmd, true);
    assert.equal(kept.text, cmd, JSON.stringify(cmd));
    assert.equal(kept.open, true, JSON.stringify(cmd));
    // Without keepOpen the rest is an unterminated body, as before.
    assert.equal(scanHeredocs(cmd).open, true, JSON.stringify(cmd));
  }
  // A quote still open at the end: with keepOpen the text is read as written.
  const cut = "cat <<EOF\nbody\nEOF\necho \"unterminated";
  assert.equal(scanHeredocs(cut, true).text, cut);
  assert.equal(scanHeredocs(cut).text, "cat <<HEREDOC\necho \"unterminated");
});

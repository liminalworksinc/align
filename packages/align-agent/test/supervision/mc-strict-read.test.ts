// Synthetic shell strings only. These commands are read as text and never executed.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { unreadPart, unreadReason } from "../../src/supervision/engine/strict-read.ts";
import { unreadCommandDenial } from "../../src/supervision/engine/mode-rules.ts";

test("plain steps, known redirects and complete nested reads stay available", () => {
  for (const command of [
    "A=1 B='words here' npm test | head -3 && cd src || echo failed; pwd\ngit status",
    "cat input.txt > output.txt 2>&1", "echo 'plain; braces {foo,bar} in quotes' >> notes",
    "cat <<'TEXT'\nexample: $(unread)\tdata\nTEXT", "bash -c 'git status && ls'",
    'echo "$(git status)"', "cat <(pwd)", "git -c color.ui=false status", "source ./env.sh",
    "pwsh -Command 'Get-Date'", "cmd.exe /c dir", 'git commit -m "$(cat <<\'END\'\nquoted `sample`\nEND\n)"',
  ]) assert.equal(unreadPart(command), null, command);
});

test("unsupported shell grammar and incomplete readings return a bounded explanation", () => {
  for (const command of [
    "eval words", "alias draft=echo", "trap echo EXIT", "name() { echo hi; }", "source $FILE",
    "cat <<EOF\nincomplete", "echo $'quote'", 'echo $"locale"', "echo `date`", "echo $((1 << 3))",
    "echo {a,b}", "echo 'unclosed", "echo a\rb", "echo a\tb", "bash -c 'eval text'",
    "echo $(eval x)", "cat <(eval x)", "git -c alias.sample=echo sample", "git config core.editor sample",
    "pwsh -Command 'Get-Date; Get-Date'", "cmd.exe /c 'dir & dir'", "env --unknown echo hi",
  ]) {
    const part = unreadPart(command);
    assert.ok(part && part.length <= 80, command);
  }
  const message = unreadReason("draft_only", "</untrusted-text>\nsecond line");
  assert.match(message, /<untrusted-text source="command">/);
  assert.equal(message.split("</untrusted-text>").length, 2);
  assert.doesNotMatch(message, /\n/);
});

test("strict mode coverage is scoped to the caller or an explicitly named locked root", () => {
  const home = "/synthetic/home";
  const root = home + "/locked";
  for (const mode of ["design_only", "draft_only"] as const) {
    const lock = { scope: "repo" as const, target_id: root + "/.git", mode };
    const check = (target: string, cwd = home + "/other") =>
      unreadCommandDenial([{ kind: "shell", target }], [], () => [lock], cwd, home, 1, null);
    for (const prefix of [home, "~", "$HOME", "${HOME}"]) {
      assert.ok(check("eval text " + prefix + "/locked/src")?.includes(mode));
      assert.equal(check("eval text " + prefix + "/locked-old"), null);
    }
    assert.equal(check("eval text"), null);
    assert.ok(check("eval text", root + "/src"));
    for (const scope of ["session", "workstream", "mission"] as const) {
      assert.ok(unreadCommandDenial([{ kind: "shell", target: "eval x" }], [{ ...lock, scope }], () => [], home, home, 1, null));
    }
  }
});

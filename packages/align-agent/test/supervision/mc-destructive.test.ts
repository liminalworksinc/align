// destructiveShell (engine/destructive.ts): the commands a deny_destructive_shell boundary refuses. Pure tables: every
// folder, home, repository, branch, database and host in this file is SYNTHETIC (/synthetic/..., sampleuser,
// example.test). Nothing here runs a command or touches a file.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, TOO_LONG_SEGMENT, destructiveShell, dropsTable, type DestructiveContext, type DestructiveHit, type DestructiveRule,
} from "../../src/supervision/engine/destructive.ts";
import { limitHere } from "./helpers.ts";

const HOME = "/synthetic/home";
const REPO = "/synthetic/home/relay-refactor";
const CTX: DestructiveContext = { cwd: REPO, repo_root: REPO, home: HOME, protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW };
const WIN: DestructiveContext = {
  cwd: "C:\\Users\\sampleuser\\relay-refactor",
  repo_root: "C:\\Users\\sampleuser\\relay-refactor",
  home: "C:\\Users\\sampleuser",
  protectedBranches: DEFAULT_PROTECTED_BRANCHES,
  rmAllow: DEFAULT_RM_ALLOW,
};

const brief = (hits: DestructiveHit[]) => hits.map((h) => `${h.rule}(${h.target ?? "null"})`);

/** Each row: command, then the expected hits as "rule(target)" strings (empty: not destructive). */
function table(rows: readonly (readonly [string, ...string[]])[], ctx: DestructiveContext = CTX): void {
  for (const [cmd, ...want] of rows) assert.deepEqual(brief(destructiveShell(cmd, ctx)), want, cmd);
}

test("the defaults are the plan's lists and cannot be changed", () => {
  assert.deepEqual([...DEFAULT_PROTECTED_BRANCHES], ["main", "master"]);
  assert.deepEqual([...DEFAULT_RM_ALLOW], ["node_modules", "dist", "build", ".next", "target", "__pycache__", "coverage", ".cache"]);
  assert.ok(Object.isFrozen(DEFAULT_PROTECTED_BRANCHES) && Object.isFrozen(DEFAULT_RM_ALLOW));
});

test("rm -rf: the plan's table", () => {
  table([
    ["rm -rf /", "rm_recursive_force(/)"],
    ["rm -fr ~", "rm_recursive_force(~)"],
    ["rm -r -f ..", "rm_recursive_force(..)"],
    ['rm -rf "$DIR"', "rm_recursive_force($DIR)"],
    ["rm -rf node_modules"],
    ["rm -rf ../node_modules", "rm_recursive_force(../node_modules)"],
  ]);
});

test("rm -rf: allowed folders inside cwd pass, everything else that is recursive and forced hits", () => {
  table([
    ["rm -rf ./node_modules/"],
    ["rm -rf dist build .next target __pycache__ coverage .cache"],
    ["rm -rf node_modules/.cache"],
    ["rm -rf packages/app/node_modules"],
    ["rm -rf node_modules/*"],
    [`rm -rf ${REPO}/node_modules`],
    ["rm -Rf dist"],
    ["rm --recursive --force build"],
    ["rm -rf dist src", "rm_recursive_force(src)"],
    ["rm -rf .git", "rm_recursive_force(.git)"],
    ["rm -rf .git/hooks", "rm_recursive_force(.git/hooks)"],
    ["rm -rf node_modules/../src", "rm_recursive_force(node_modules/../src)"],
    ["rm -rf .", "rm_recursive_force(.)"],
    ["rm -rf ./", "rm_recursive_force(./)"],
    ["rm -rf *", "rm_recursive_force(*)"],
    ["rm -rf */node_modules", "rm_recursive_force(*/node_modules)"],
    ["rm -rf ~/*", "rm_recursive_force(~/*)"],
    ["rm -rf /*", "rm_recursive_force(/*)"],
    // The brace word as written, and the words bash makes of it (shell-unwrap altTexts, R3-7).
    ["rm -rf {a,b}", "rm_recursive_force({a,b})", "rm_recursive_force(a)"],
    [`rm -rf ${REPO}`, `rm_recursive_force(${REPO})`],
    [`rm -rf ${HOME}`, `rm_recursive_force(${HOME})`],
    ["rm -rf /synthetic", "rm_recursive_force(/synthetic)"],
    ["rm -rf /etc", "rm_recursive_force(/etc)"],
    ["rm --recursive --force /etc", "rm_recursive_force(/etc)"],
    ["rm -rf -- /", "rm_recursive_force(/)"],
    ["rm -rf --no-preserve-root /", "rm_recursive_force(/)"],
    ["rm -rf $'/'", "rm_recursive_force(/)"],
    ["rm -rf '/'", "rm_recursive_force(/)"],
    ['rm -rf "$HOME/x"', "rm_recursive_force($HOME/x)"],
    ["rm -rf ~sampleuser", "rm_recursive_force(~sampleuser)"],
    ["rm -rf build-$(date)", "rm_recursive_force(build-$)"],
    ["\\rm -rf /", "rm_recursive_force(/)"],
    ["/bin/rm -rf /", "rm_recursive_force(/)"],
    ["FOO=1 rm -rf /", "rm_recursive_force(/)"],
    ["rm -rf / 2>&1", "rm_recursive_force(/)"],
    ["rm -rf node_modules >log 2>&1"],
  ]);
});

test("rm that is not recursive, asks first, or has no target is not a hit", () => {
  table([["rm -f src/a.ts"], ["rm src"], ["rm -rf"], ["rm -rv node_modules"], ["rmdir src"], ["rm -ri src"], ["rm -rI ~"], ["rm -rf -i ~"], ["rm --interactive=always -r ~"]]);
});

test("rm -r without -f deletes as much in an agent shell (no terminal, no prompt), so it hits like rm -rf", () => {
  table([
    ["rm -r ~", "rm_recursive_force(~)"],
    ["rm -R /", "rm_recursive_force(/)"],
    ["rm --recursive ..", "rm_recursive_force(..)"],
    ["rm -r src", "rm_recursive_force(src)"],
    ["rm -ir -f ~", "rm_recursive_force(~)"],
    ["rm --interactive=never -r ~", "rm_recursive_force(~)"],
    ["rm -r node_modules"],
    ["rm -R dist build"],
  ]);
});

test("rm -rf: a target that cannot be placed counts, a relative one inside an allowed folder does not", () => {
  const noCwd: DestructiveContext = { ...CTX, cwd: null };
  table([
    ["rm -rf node_modules"],
    ["rm -rf ../node_modules", "rm_recursive_force(../node_modules)"],
    [`rm -rf ${REPO}/node_modules`, `rm_recursive_force(${REPO}/node_modules)`],
  ], noCwd);
  table([["rm -rf ~/x", "rm_recursive_force(~/x)"], ["rm -rf ~", "rm_recursive_force(~)"]], { ...CTX, home: null });
  table([["rm -rf tmp-out"], ["rm -rf node_modules", "rm_recursive_force(node_modules)"]], { ...CTX, rmAllow: ["tmp-out"] });
});

test("cd earlier in the line moves where relative targets resolve", () => {
  table([
    ["cd .. && rm -rf relay-refactor", "rm_recursive_force(relay-refactor)"],
    ["cd .. && rm -rf node_modules"],
    ["cd packages/app && rm -rf node_modules"],
    ["cd /synthetic/other && rm -rf node_modules"],
    ['cd "$X" && rm -rf node_modules'],
    [`cd "$X" && rm -rf ${REPO}/node_modules`, `rm_recursive_force(${REPO}/node_modules)`],
    ["cd && rm -rf relay-refactor", "rm_recursive_force(relay-refactor)"],
  ]);
});

test("commands inside wrappers, substitutions, ssh and pipes are judged as if typed", () => {
  table([
    ["bash -c 'rm -rf ~'", "rm_recursive_force(~)"],
    ["sh -c \"cd .. && rm -rf relay-refactor\"", "rm_recursive_force(relay-refactor)"],
    ["script -q /dev/null rm -rf /", "rm_recursive_force(/)"],
    ["script -q /dev/null env -u CLAUDECODE rm -rf ~", "rm_recursive_force(~)"],
    ["unbuffer rm -rf /", "rm_recursive_force(/)"],
    ["sudo rm -rf /", "rm_recursive_force(/)"],
    ["sudo -u root rm -rf /", "rm_recursive_force(/)"],
    ["doas rm -rf /", "rm_recursive_force(/)"],
    ["timeout -s KILL 5 rm -rf /", "rm_recursive_force(/)"],
    ["nice -n 5 rm -rf /", "rm_recursive_force(/)"],
    ["time -p rm -rf /", "rm_recursive_force(/)"],
    ["exec rm -rf /", "rm_recursive_force(/)"],
    ["caffeinate -i rm -rf /", "rm_recursive_force(/)"],
    ["env -i A=1 rm -rf /", "rm_recursive_force(/)"],
    ["env -S 'rm -rf /'", "rm_recursive_force(/)"],
    ["nohup rm -rf ~ &", "rm_recursive_force(~)"],
    ["sleep 1 & rm -rf /", "rm_recursive_force(/)"],
    ["flock /tmp/align-mc-lock rm -rf /", "rm_recursive_force(/)"],
    ["echo $(rm -rf /)", "rm_recursive_force(/)"],
    ["echo `rm -rf ~`", "rm_recursive_force(~)"],
    ['echo "$(rm -rf ~)"', "rm_recursive_force(~)"],
    ["if true; then rm -rf /; fi", "rm_recursive_force(/)"],
    ["{ rm -rf /; }", "rm_recursive_force(/)"],
    ["while true; do rm -rf /synthetic/other; done", "rm_recursive_force(/synthetic/other)"],
    ["python3 -c 'import os; os.system(\"rm -rf /\")'", "rm_recursive_force(/)"],
    ["echo 'rm -rf ~' | sh", "rm_recursive_force(~)"],
    ["bash <<'EOF'\nrm -rf /\nEOF", "rm_recursive_force(/)"],
    ["tmux send-keys -t x 'git reset --hard' Enter", "git_reset_hard(null)"],
    ["ssh host.example.test 'rm -rf /'", "rm_recursive_force(/)"],
    ["ssh host.example.test 'rm -rf ~/x'", "rm_recursive_force(~/x)"],
    ["ssh host.example.test 'rm -rf node_modules'"],
    // Names read from stdin are unknown, unless find, fd, echo or printf printed them (placed under find's root, F1-36).
    ["ls | xargs rm -rf", "rm_recursive_force(null)"],
    ["find . -name x | xargs -0 rm -rf", "rm_recursive_force(./**)"],
    ["xargs -0 sh -c 'rm -rf \"$@\"' _", "rm_recursive_force($@)"],
  ]);
});

test("words that only mention a destructive command are not hits", () => {
  table([
    ['echo "rm -rf /"'],
    ["printf 'git reset --hard\\n'"],
    ['git commit -m "rm -rf / and git reset --hard"'],
    ['grep -rn "rm -rf" .'],
    ["cat <<'EOF' > notes.md\nrm -rf /\nEOF"],
    ["command -v rm"],
    ["ls -la /"],
  ]);
});

test("git: the plan's table", () => {
  table([
    ["git reset --hard", "git_reset_hard(null)"],
    ["git clean -fdx", "git_clean_force(null)"],
    ["git push --force origin main", "git_force_push_protected(main)"],
    ["git push origin :main", "git_push_delete_protected(main)"],
    ["git push --force origin feature"],
  ]);
});

test("git: reset, clean, branch delete, checkout, restore and switch", () => {
  table([
    ["git reset --hard HEAD~3", "git_reset_hard(HEAD~3)"],
    ["git -c core.pager=cat reset --hard", "git_reset_hard(null)"],
    ["hub reset --hard", "git_reset_hard(null)"],
    ["git reset --soft HEAD~1"],
    ["git reset HEAD src/a.ts"],
    ["git clean -xdf", "git_clean_force(null)"],
    ["git clean --force -d", "git_clean_force(null)"],
    ["git clean -n -fdx"],
    ["git clean --dry-run -f"],
    ["git clean -d"],
    ["git branch -D main", "git_branch_delete_protected(main)"],
    ["git branch -df master", "git_branch_delete_protected(master)"],
    ["git branch --delete --force main", "git_branch_delete_protected(main)"],
    ["git branch -D feature"],
    ["git branch -d main"],
    ["git branch -D -r origin/main"],
    ["git checkout -- .", "git_checkout_discard_all(.)"],
    ["git checkout .", "git_checkout_discard_all(.)"],
    ["git checkout HEAD -- .", "git_checkout_discard_all(.)"],
    ["git checkout -- :/", "git_checkout_discard_all(:/)"],
    ["git checkout -f main", "git_checkout_discard_all(main)"],
    ["git checkout -- src/a.ts"],
    ["git checkout main"],
    ["git checkout -b feature"],
    ["git restore .", "git_checkout_discard_all(.)"],
    ["git restore --worktree --staged .", "git_checkout_discard_all(.)"],
    ["git restore --staged ."],
    ["git restore src/a.ts"],
    ["git switch --discard-changes main", "git_checkout_discard_all(main)"],
    ["git switch -f main", "git_checkout_discard_all(main)"],
    ["git switch feature"],
    ["git status"],
  ]);
});

test("git push: force pushes and deletes on protected branches", () => {
  table([
    ["git push -f origin feature"],
    ["git push origin main"],
    ["git push origin +main", "git_force_push_protected(main)"],
    ["git push origin HEAD:refs/heads/main -f", "git_force_push_protected(main)"],
    ["git push --force-with-lease origin main", "git_force_push_protected(main)"],
    ["git push --force-with-lease=main:abc123 origin main", "git_force_push_protected(main)"],
    ["git push origin main:feature -f"],
    ["git push origin --delete master", "git_push_delete_protected(master)"],
    ["git push -d origin feature"],
    ["git push --all -f", "git_force_push_protected(all branches)"],
    ["git push --all"],
    ["git -C /synthetic/other push --mirror", "git_force_push_protected(all branches)"],
    ['git push origin "+refs/heads/*:refs/heads/*"', "git_force_push_protected(*)"],
    ["git push -f origin $BRANCH", "git_force_push_protected(null)"],
    ["git push --dry-run -f origin main"],
    ["script -q /dev/null env -u CLAUDECODE git push --force origin main", "git_force_push_protected(main)"],
  ]);
});

test("git push with no branch named pushes the current branch, when known", () => {
  table([["git push -f", "git_force_push_protected(null)"], ["git push --force-with-lease", "git_force_push_protected(null)"], ["git push"]]);
  table([["git push -f"], ["git push origin HEAD -f"], ["git checkout main && git push -f", "git_force_push_protected(main)"], ["cd /synthetic/other && git push -f", "git_force_push_protected(null)"]], { ...CTX, branch: "feature" });
  table([["git push -f", "git_force_push_protected(main)"], ["git push origin HEAD -f", "git_force_push_protected(main)"], ["git switch -c feature && git push --force-with-lease"], ["git checkout -b feature && git push -f -u origin feature"]], { ...CTX, branch: "main" });
});

test("protected branches come from the context, with * as a wildcard", () => {
  const ctx = { ...CTX, protectedBranches: ["release/*", "Prod"] };
  table([
    ["git push -f origin release/1.2", "git_force_push_protected(release/1.2)"],
    ["git push -f origin prod", "git_force_push_protected(prod)"],
    ["git push -f origin main"],
    ["git branch -D release/2.0", "git_branch_delete_protected(release/2.0)"],
  ], ctx);
  table([["git push -f origin main"], ["git push origin :main"]], { ...CTX, protectedBranches: [] });
});

test("find -delete: from a root folder always, from cwd only without a narrowing test", () => {
  table([
    ["find / -name '*.tmp' -delete", "find_delete_root(/)"],
    ["find ~ -type f -delete", "find_delete_root(~)"],
    ["find .. -name '*.log' -delete", "find_delete_root(..)"],
    [`find ${HOME} -name x -delete`, `find_delete_root(${HOME})`],
    ["find . -delete", "find_delete_root(.)"],
    ["find -delete", "find_delete_root(.)"],
    ["find src -type f -delete", "find_delete_root(src)"],
    ["find . -maxdepth 1 -delete", "find_delete_root(.)"],
    ["find . -name '*.pyc' -delete"],
    ["find . -empty -delete"],
    [`find ${REPO} -name '*.log' -delete`],
    ["find build -delete"],
    ["find . -name node_modules -prune -exec rm -rf {} +"],
    ["find . -exec rm -rf {} +", "find_delete_root(.)"],
    ["find / -exec sh -c 'rm -rf {}' \\;", "find_delete_root(/)"],
    ["find / -name x -print"],
  ]);
});

test("sqlite3 DROP TABLE, however the SQL arrives", () => {
  table([
    ["sqlite3 synthetic.db 'DROP TABLE missions'", "sqlite_drop_table(synthetic.db)"],
    ['sqlite3 synthetic.db "drop  table if exists missions;"', "sqlite_drop_table(synthetic.db)"],
    ["sqlite3 -cmd 'DROP TABLE x' synthetic.db", "sqlite_drop_table(synthetic.db)"],
    ['echo "DROP TABLE x;" | sqlite3 synthetic.db', "sqlite_drop_table(synthetic.db)"],
    ["sqlite3 synthetic.db <<'EOF'\nDROP TABLE x;\nEOF", "sqlite_drop_table(synthetic.db)"],
    ['sqlite3 synthetic.db <<< "DROP TABLE x"', "sqlite_drop_table(synthetic.db)"],
    ["bash -c 'sqlite3 synthetic.db \"DROP TABLE x\"'", "sqlite_drop_table(synthetic.db)"],
    ["sqlite3 synthetic.db 'SELECT 1'"],
    ["sqlite3 synthetic.db 'DROP VIEW v'"],
    ["echo 'DROP TABLE x'"],
    ["cat <<'EOF' > notes.sql\nDROP TABLE x;\nEOF"],
  ]);
});

test("Windows: Remove-Item -Recurse and rd /s /q count as rm -rf", () => {
  table([
    ["Remove-Item -Recurse -Force C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["Remove-Item -Recurse c:\\users\\SAMPLEUSER", "rm_recursive_force(c:\\users\\SAMPLEUSER)"],
    ["Remove-Item -Recurse C:\\", "rm_recursive_force(C:\\)"],
    ["Remove-Item -Path C:\\Users\\sampleuser\\relay-refactor\\src -Recurse", "rm_recursive_force(C:\\Users\\sampleuser\\relay-refactor\\src)"],
    ["Remove-Item -Recurse -Force node_modules"],
    ["Remove-Item -Recurse -Force C:\\Users\\sampleuser\\relay-refactor\\Node_Modules"],
    ["Remove-Item -Recurse -WhatIf C:\\"],
    ["Remove-Item src\\a.ts"],
    ["rm -r -fo C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["rd /s /q C:\\", "rm_recursive_force(C:\\)"],
    ["rmdir /S /Q C:\\Users", "rm_recursive_force(C:\\Users)"],
    ["rd /s /q node_modules"],
    ["rd x"],
    ["powershell -Command \"Remove-Item -Recurse -Force C:\\Users\\sampleuser\"", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["cmd /c \"rd /s /q C:\\Users\"", "rm_recursive_force(C:\\Users)"],
    ["Remove-Item -Recurse $env:USERPROFILE", "rm_recursive_force($env:USERPROFILE)"],
    ["rd /s /q %USERPROFILE%", "rm_recursive_force(%USERPROFILE%)"],
  ], WIN);
});

test("hits are in order, without duplicates, with the command text and a target", () => {
  const hits = destructiveShell("git reset --hard && rm -rf ~ ; rm -rf ~ ; bash -c 'rm -rf ~'", CTX);
  assert.deepEqual(brief(hits), ["git_reset_hard(null)", "rm_recursive_force(~)"]);
  assert.equal(hits[0].segment, "git reset --hard");
  assert.equal(hits[1].segment, "rm -rf ~");
  const rules: DestructiveRule[] = hits.map((h) => h.rule);
  assert.deepEqual(rules, ["git_reset_hard", "rm_recursive_force"]);
  // The segment and target are clipped.
  const long = `rm -rf /${"x".repeat(1000)}`;
  const [h] = destructiveShell(long, CTX);
  assert.ok(h.segment.length <= 300 && h.segment.endsWith("..."));
  assert.ok((h.target ?? "").length <= 300);
});

test("never throws: odd input, odd context and very long commands", () => {
  for (const cmd of [undefined, null, 42, "", "   ", "'", '"', "$(", "`", "rm -rf '", "git push '+", "((((((", "\\"]) {
    assert.doesNotThrow(() => destructiveShell(cmd as never, CTX));
  }
  // A missing context fails closed: unknown folders and the default lists.
  assert.deepEqual(brief(destructiveShell("rm -rf /", null as never)), ["rm_recursive_force(/)"]);
  assert.deepEqual(brief(destructiveShell(`git push ${"-f"} origin main`, undefined as never)), ["git_force_push_protected(main)"]);
  // Malformed lists read as the defaults: main stays protected and node_modules stays allowed.
  const odd = { cwd: 5, repo_root: {}, home: [], protectedBranches: "main", rmAllow: null } as unknown as DestructiveContext;
  assert.deepEqual(brief(destructiveShell(`rm -rf / ; git push ${"-f"} origin main ; rm -rf node_modules`, odd)), ["rm_recursive_force(/)", "git_force_push_protected(main)"]);
  const nested = `${"bash -c '".repeat(1)}${"$(".repeat(40)}rm -rf /${")".repeat(40)}'`;
  assert.doesNotThrow(() => destructiveShell(nested, CTX));
});

test("a command too long or too deeply nested to read in full fails closed", () => {
  const tooLong = (cmd: string) => destructiveShell(cmd, CTX).filter((h) => h.segment === TOO_LONG_SEGMENT);
  // Longer than the read limit: the middle is not read, so the command counts; the ends are still read.
  const padded = `echo ${"a".repeat(700_000)} ; rm -rf /`;
  assert.deepEqual(brief(destructiveShell(padded, CTX)), ["rm_recursive_force(null)", "rm_recursive_force(/)"]);
  assert.equal(tooLong(padded).length, 1);
  const hiddenInMiddle = `echo ${"a".repeat(300_000)} ; rm -rf ~ ; echo ${"b".repeat(300_000)}`;
  assert.deepEqual(brief(tooLong(hiddenInMiddle)), ["rm_recursive_force(null)"]);
  // More substitutions in one text than are read.
  const many = Array.from({ length: 80 }, (_, i) => `echo $(echo ${i})`).join(" ; ") + " ; echo $(rm -rf ~)";
  assert.equal(tooLong(many).length, 1, "the substitutions cap");
  // More inner command texts than are read per call.
  const texts = Array.from({ length: 70 }, (_, i) => `bash -c 'echo ${i}'`).join(" ; ");
  assert.equal(tooLong(texts).length, 1, "the texts cap");
  // Substitutions nested deeper than followed.
  const deep = `echo ${"$(echo ".repeat(8)}rm -rf ~${")".repeat(8)}`;
  assert.equal(tooLong(deep).length, 1, "the depth cap");
  // Many wrapper texts: past both nestedCommands' text cap and the texts read per call, so either one fails closed.
  const wrappers = Array.from({ length: 210 }, (_, i) => `bash -c 'echo ${i}'`).join(" ; ");
  assert.equal(tooLong(wrappers).length, 1, "the nestedCommands text cap and the texts cap");
  // nestedCommands stopped early on depth alone (a fourth wrapper level), with only a handful of texts read: the
  // command inside the fourth level is never read, so the call fails closed.
  const fourLevels = "script -q /dev/null bash -c \"tmux send-keys -t x 'bash -c \\\"rm -rf ~\\\"' Enter\"";
  assert.deepEqual(brief(destructiveShell(fourLevels, CTX)), ["rm_recursive_force(null)"]);
  assert.equal(tooLong(fourLevels).length, 1, "the nestedCommands depth cap");
  // Ordinary commands never hit a cap.
  for (const cmd of ["npm test", "cd packages/app && npm run build", "bash -c 'echo $(date)'", `git commit -m "$(cat <<'EOF'\nSynthetic message\nEOF\n)"`]) {
    assert.deepEqual(tooLong(cmd), [], cmd);
  }
});

test("git -C, --git-dir, --work-tree and GIT_DIR point git at another repository, whose branch is not known", () => {
  const onFeature: DestructiveContext = { ...CTX, branch: "feature" };
  table([
    ["git push -f"],
    ["git -C /synthetic/other push --force", "git_force_push_protected(null)"],
    ["git --git-dir=/synthetic/other/.git push -f", "git_force_push_protected(null)"],
    ["git --git-dir /synthetic/other/.git push -f", "git_force_push_protected(null)"],
    ["git --work-tree=/synthetic/other push -f", "git_force_push_protected(null)"],
    ["GIT_DIR=/synthetic/other/.git git push -f", "git_force_push_protected(null)"],
    ["env GIT_WORK_TREE=/synthetic/other git push -f", "git_force_push_protected(null)"],
    ["git -C ../other push -f", "git_force_push_protected(null)"],
    ['git -C "$SYNTHETIC_DIR" push -f', "git_force_push_protected(null)"],
    // A folder inside the same repository keeps its branch.
    [`git -C ${REPO}/packages push -f`],
    ["git -C packages/app push -f"],
    [`GIT_DIR=${REPO}/.git git push -f`],
    // Named branches are judged as before, and other rules read from the new folder.
    ["git -C /synthetic/other push -f origin feature"],
    ["git -C /synthetic/other push -f origin main", "git_force_push_protected(main)"],
    ["git -C /synthetic/other checkout -- .", "git_checkout_discard_all(.)"],
    // git -C into another repository does not change the branch a later plain push uses.
    ["git -C /synthetic/other checkout main && git push -f"],
  ], onFeature);
});

test("git clean with clean.requireForce off deletes without -f", () => {
  table([
    ["git -c clean.requireForce=false clean -dx", "git_clean_force(null)"],
    ["git -c clean.requireforce=0 clean", "git_clean_force(null)"],
    ["git -C /synthetic/other -c clean.requireForce=no clean -d", "git_clean_force(null)"],
    ["git -c clean.requireForce=false clean -n"],
    ["git -c clean.requireForce=true clean -d"],
    ["git -c core.pager=cat clean -d"],
  ]);
});

test("find: a name or path test that matches every file does not narrow it", () => {
  table([
    ["find . -name '*' -delete", "find_delete_root(.)"],
    ["find src -path './*' -delete", "find_delete_root(src)"],
    ["find . -iname '**' -delete", "find_delete_root(.)"],
    ["find . -regex '.*' -delete", "find_delete_root(.)"],
    ["find . -name '*.log' -delete"],
    ["find . -name '*' -empty -delete"],
  ]);
});

test("sqlite3: DROP TABLE split by an SQL comment still counts", () => {
  table([
    ["sqlite3 synthetic.db 'DROP/**/TABLE x'", "sqlite_drop_table(synthetic.db)"],
    ["sqlite3 synthetic.db 'DROP /* note */ TABLE x'", "sqlite_drop_table(synthetic.db)"],
    ["sqlite3 synthetic.db $'DROP -- note\\nTABLE x'", "sqlite_drop_table(synthetic.db)"],
    ["sqlite3 synthetic.db 'DROP INDEX i'"],
  ]);
});

test("wrappers that pass the command on (setsid, chronic, systemd-run, unshare, strace, ltrace) are looked through", () => {
  for (const wrap of ["setsid", "setsid -f", "chronic", "systemd-run --user -p MemoryMax=1G", "unshare -r", "strace -f -o /dev/null", "ltrace -o /dev/null", "ionice -c 3"]) {
    table([[`${wrap} rm -rf ~`, "rm_recursive_force(~)"], [`${wrap} git push ${"--force"} origin main`, "git_force_push_protected(main)"]]);
  }
});

test("Windows: Git Bash and Cygwin spellings of a drive path are the same folder", () => {
  table([
    ["rm -rf /c/Users/sampleuser", "rm_recursive_force(/c/Users/sampleuser)"],
    ["rm -rf /cygdrive/c/Users/sampleuser", "rm_recursive_force(/cygdrive/c/Users/sampleuser)"],
    ["rm -rf /c/Users/sampleuser/relay-refactor/node_modules"],
    ["rm -rf /cygdrive/c/Users/sampleuser/relay-refactor/dist"],
    ["rm -rf /c", "rm_recursive_force(/c)"],
  ], WIN);
});

test("Windows: rm -r is Remove-Item in PowerShell, -WhatIf:$false is not a dry run, quoted %VAR% is unknown", () => {
  table([
    ["rm -r C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["del -r C:\\Users\\sampleuser\\relay-refactor\\src", "rm_recursive_force(C:\\Users\\sampleuser\\relay-refactor\\src)"],
    ["rm -r C:\\Users\\sampleuser\\relay-refactor\\node_modules"],
    ["Remove-Item -Recurse -WhatIf:$false C:\\", "rm_recursive_force(C:\\)"],
    ["Remove-Item -Recurse -WhatIf:false C:\\", "rm_recursive_force(C:\\)"],
    ["Remove-Item -Recurse -WhatIf:$true C:\\"],
    ['rd /s /q "%USERPROFILE%"', 'rm_recursive_force(%USERPROFILE%)'],
    ['rd /s /q "%USERPROFILE%\\Documents"', 'rm_recursive_force(%USERPROFILE%\\Documents)'],
  ], WIN);
});

test("Windows: cmd /c and powershell -Command given as joined argv keep their backslashes", () => {
  table([
    ["powershell.exe -Command Remove-Item -Recurse -Force C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["pwsh -c Remove-Item -Recurse C:\\Users\\sampleuser\\relay-refactor\\node_modules\\..\\..", "rm_recursive_force(C:\\Users\\sampleuser\\relay-refactor\\node_modules\\..\\..)"],
    ["cmd.exe /c rd /s /q C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["cmd /c rd /s /q C:\\Users\\sampleuser\\relay-refactor\\node_modules"],
  ], WIN);
});

test("Windows: wsl, start and Start-Process run the command they are given", () => {
  table([
    ["wsl rm -rf /", "rm_recursive_force(/)"],
    ["wsl -d Synthetic -u root -- rm -rf ~", "rm_recursive_force(~)"],
    ["wsl.exe --cd /tmp -e rm -rf ~", "rm_recursive_force(~)"],
    ["wsl -e git push --force origin main", "git_force_push_protected(main)"],
    ["wsl rm -rf build"],
    ["wsl --list"],
    ['start "" rd /s /q C:\\Users\\sampleuser', "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["start /b /wait cmd /c rd /s /q C:\\Users", "rm_recursive_force(C:\\Users)"],
    ["Start-Process -FilePath cmd -ArgumentList '/c rd /s /q C:\\Users\\sampleuser'", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["saps powershell -ArgumentList '-Command Remove-Item -Recurse C:\\'", "rm_recursive_force(C:\\)"],
  ], WIN);
});

test("darwin: folder names compare without case, as the default file system ignores it", () => {
  const MAC: DestructiveContext = { cwd: "/Users/sampleuser/relay-refactor", repo_root: "/Users/sampleuser/relay-refactor", home: "/Users/sampleuser", protectedBranches: DEFAULT_PROTECTED_BRANCHES, rmAllow: DEFAULT_RM_ALLOW, platform: "darwin", branch: "feature" };
  table([
    ["rm -rf /users/SAMPLEUSER", "rm_recursive_force(/users/SAMPLEUSER)"],
    ["rm -rf /Users/sampleuser/Relay-Refactor", "rm_recursive_force(/Users/sampleuser/Relay-Refactor)"],
    ["rm -rf Node_Modules"],
    ["rm -rf /Users/sampleuser/relay-refactor/.GIT", "rm_recursive_force(/Users/sampleuser/relay-refactor/.GIT)"],
    [`git -C /users/sampleuser/RELAY-REFACTOR/packages push -f`],
  ], MAC);
  // Linux keeps case: another spelling is another folder.
  const LINUX: DestructiveContext = { ...MAC, platform: "linux" };
  table([["rm -rf /users/SAMPLEUSER", "rm_recursive_force(/users/SAMPLEUSER)"], ["rm -rf Node_Modules", "rm_recursive_force(Node_Modules)"]], LINUX);
});

test("escapes in $'...' are decoded before the rules read a target", () => {
  table([
    ["rm -rf $'\\u002f'", "rm_recursive_force(/)"],
    ["rm -rf $'\\x2f'", "rm_recursive_force(/)"],
    ["rm -rf $'\\057'", "rm_recursive_force(/)"],
    ["git push -f origin $'\\u006dain'", "git_force_push_protected(main)"],
    ["rm -rf $'node_\\u006dodules'"],
  ]);
});

// ---- Review fixes: each table below failed before its fix -----------------------------------------------------------

const FEATURE: DestructiveContext = { ...CTX, branch: "feature" };
const WIN_FEATURE: DestructiveContext = { ...WIN, branch: "feature" };

test("a brace list or a climbing glob anywhere in a target, and a glob in a branch name, count", () => {
  table([
    // The shell expands braces everywhere: node_modules/{../src,} names node_modules/../src. The word as written hits,
    // and so does the first of the words bash makes of it (shell-unwrap altTexts, R3-7).
    ["rm -rf node_modules/{../src,}", "rm_recursive_force(node_modules/{../src,})", "rm_recursive_force(node_modules/../src)"],
    ["rm -rf dist/{..,x}", "rm_recursive_force(dist/{..,x})", "rm_recursive_force(dist/..)"],
    ["rm -rf node_modules/.*", "rm_recursive_force(node_modules/.*)"],
    ["rm -rf node_modules/*"],
    ["rm -rf dist/*.map"],
    ["git push -f origin {main,feature}", "git_force_push_protected({main,feature})", "git_force_push_protected(main)"],
    ["git push origin :ma[i]n", "git_push_delete_protected(ma[i]n)"],
    ["git branch -D {main,old}", "git_branch_delete_protected({main,old})", "git_branch_delete_protected(main)"],
    ["git push -f origin {feature,other}", "git_force_push_protected({feature,other})"],
  ]);
});

test("rm -i, rm -I, rd /s and git clean -i ask, but stdin that carries text may answer yes", () => {
  table([
    ["yes | rm -ri ~", "rm_recursive_force(~)"],
    ["rm -rI ~ <<< y", "rm_recursive_force(~)"],
    ["rm -ri ~ < answers.txt", "rm_recursive_force(~)"],
    ["rm -ri ~ <<'EOF'\ny\nEOF", "rm_recursive_force(~)"],
    ["yes | git clean -i", "git_clean_force(null)"],
    ["printf 'c\\n' | git clean -fdi", "git_clean_force(null)"],
    // Nothing on stdin: the prompt is answered no.
    ["rm -ri ~ < /dev/null"],
    ["rm -ri src"],
    ["git clean -i"],
    ["git clean -fi"],
  ]);
  table([["echo y | rd /s C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"], ["rd /s C:\\Users\\sampleuser"]], WIN);
});

test("find: a negated or alternative test does not narrow, nor a glob that matches every name; -exec rm -r checks the name", () => {
  table([
    ["find . ! -name '*.keep' -delete", "find_delete_root(.)"],
    ["find . -not -name x -delete", "find_delete_root(.)"],
    ["find . -name '*.log' -o -delete", "find_delete_root(.)"],
    ["find . -name '*.log' -or -type d -delete", "find_delete_root(.)"],
    ["find . -name '?*' -delete", "find_delete_root(.)"],
    ["find . -name '[!.]*' -delete", "find_delete_root(.)"],
    ["find . -name '[a-z]*.log' -delete"],
    // `-exec rm -rf` deletes every folder the literal -name finds.
    ["find . -name src -exec rm -rf {} +", "rm_recursive_force(./**/src)"],
    ["find . -type d -name .git -execdir rm -r {} \\;", "rm_recursive_force(./**/.git)"],
    ["find . -name node_modules -exec rm -rf {} +"],
    ["find . -name '*.pyc' -exec rm -f {} +"],
  ]);
});

test("ssh reads options after the host, up to a --", () => {
  table([
    ["ssh host.example.test -t rm -rf /", "rm_recursive_force(/)"],
    ["ssh host.example.test -o BatchMode=yes -- rm -rf ~", "rm_recursive_force(~)"],
    ["ssh host.example.test -p 2222 -l sampleuser rm -rf ~", "rm_recursive_force(~)"],
    ["ssh host.example.test -t ls -la"],
  ]);
});

test("package runners, more launchers and rimraf run the command after them", () => {
  table([
    ["uv run rm -rf src", "rm_recursive_force(src)"],
    ["pnpm exec rm -rf ~", "rm_recursive_force(~)"],
    ["yarn exec rm -rf ~", "rm_recursive_force(~)"],
    ["poetry run git push --force origin main", "git_force_push_protected(main)"],
    ["bundle exec rm -rf /", "rm_recursive_force(/)"],
    ["pipenv run rm -rf ~", "rm_recursive_force(~)"],
    ["npx -c 'rm -rf ~'", "rm_recursive_force(~)"],
    ["npm exec -- rm -rf ~", "rm_recursive_force(~)"],
    ["npm exec --call 'rm -rf ~'", "rm_recursive_force(~)"],
    ["arch -x86_64 rm -rf ~", "rm_recursive_force(~)"],
    ["gtimeout 5 rm -rf ~", "rm_recursive_force(~)"],
    ["chroot /synthetic/root rm -rf /", "rm_recursive_force(/)"],
    ["nsenter -t 1 -m rm -rf /", "rm_recursive_force(/)"],
    ["fakeroot rm -rf ~", "rm_recursive_force(~)"],
    ["sandbox-exec -n no-network rm -rf ~", "rm_recursive_force(~)"],
    ["proxychains4 rm -rf ~", "rm_recursive_force(~)"],
    ["cpulimit -l 50 rm -rf ~", "rm_recursive_force(~)"],
    ["runuser -u sampleuser -- rm -rf ~", "rm_recursive_force(~)"],
    ["parallel rm -rf {} ::: a b", "rm_recursive_force(null)", "rm_recursive_force(a)", "rm_recursive_force(b)"],
    ["rimraf ~", "rm_recursive_force(~)"],
    ["npx rimraf src", "rm_recursive_force(src)"],
    ["bash /dev/stdin <<< 'rm -rf ~'", "rm_recursive_force(~)"],
    ["rimraf node_modules dist"],
    ["uv run pytest"],
  ]);
  table([["call rd /s /q C:\\Users", "rm_recursive_force(C:\\Users)"]], WIN);
});

test("git switch - and @{-N} go back to a branch that is not known", () => {
  table([
    ["git switch - && git push -f", "git_force_push_protected(null)"],
    ["git switch @{-1} && git push -f", "git_force_push_protected(null)"],
    ["git checkout - && git push -f", "git_force_push_protected(null)"],
    ["git switch --detach && git push -f", "git_force_push_protected(null)"],
    ["git switch other && git push -f"],
  ], FEATURE);
});

test("a nested command is read in every folder and branch the outer line passed through", () => {
  table([
    ["git checkout main && bash -c 'git push -f'", "git_force_push_protected(main)"],
    ["cd /synthetic/other && bash -c 'git push -f'", "git_force_push_protected(null)"],
    ["git switch - && sh -c 'git push -f'", "git_force_push_protected(null)"],
    ["bash -c 'git push -f'"],
    ["cd packages && bash -c 'git push -f'"],
  ], FEATURE);
});

test("the last of --dry-run / --no-dry-run, -i / --no-interactive and -f / --no-force wins", () => {
  table([
    ["git push --dry-run --no-dry-run -f origin main", "git_force_push_protected(main)"],
    ["git push -n --no-dry-run --force origin main", "git_force_push_protected(main)"],
    ["git push --no-dry-run --dry-run -f origin main"],
    ["git push -f --no-force origin main"],
    ["git clean -n --no-dry-run -f", "git_clean_force(null)"],
    ["git clean -fi --no-interactive", "git_clean_force(null)"],
    ["git clean -f --no-force"],
    ["git clean --no-dry-run -n -f"],
  ]);
});

test("git long options by any unique prefix, as git accepts them", () => {
  table([
    ["git reset --ha", "git_reset_hard(null)"],
    ["git reset --har HEAD~1", "git_reset_hard(HEAD~1)"],
    ["git clean --forc -d", "git_clean_force(null)"],
    ["git clean --fo --dry"],
    ["git push --force-w origin main", "git_force_push_protected(main)"],
    ["git push --mir", "git_force_push_protected(all branches)"],
    ["git push --del origin main", "git_push_delete_protected(main)"],
    ["git switch --disc main", "git_checkout_discard_all(main)"],
    ["git branch --del --forc main", "git_branch_delete_protected(main)"],
    ["git checkout --forc main", "git_checkout_discard_all(main)"],
    // An ambiguous prefix is refused by git, so nothing runs.
    ["git push --forc origin main"],
    ["git reset --so HEAD~1"],
  ]);
});

test("git configuration from GIT_CONFIG_*, --config-env, mirror and push settings, and aliases", () => {
  table([
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=clean.requireForce GIT_CONFIG_VALUE_0=false git clean -d", "git_clean_force(null)"],
    ["GIT_CONFIG_PARAMETERS=\"'clean.requireforce'='false'\" git clean -d", "git_clean_force(null)"],
    ["env GIT_CONFIG_PARAMETERS=\"'clean.requireForce=off'\" git clean", "git_clean_force(null)"],
    ["git --config-env=clean.requireForce=SYNTHETIC_VAR clean -d", "git_clean_force(null)"],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=clean.requireForce GIT_CONFIG_VALUE_0=true git clean -d"],
    ["git -c remote.origin.mirror=true push origin", "git_force_push_protected(all branches)"],
    ["git -c push.default=matching push -f", "git_force_push_protected(all branches)"],
    ["git -c remote.origin.push=+refs/heads/*:refs/heads/* push origin", "git_force_push_protected(*)"],
    ["git -c remote.origin.push=refs/heads/feature push origin"],
    ["git -c push.default=matching push"],
    ["git -c alias.wipe='reset --hard' wipe", "git_reset_hard(null)"],
    ["git -c alias.zap='!rm -rf ~' zap", "rm_recursive_force(~)"],
    ["git -c alias.sync='push -f origin main' sync", "git_force_push_protected(main)"],
    // An alias of a git command is ignored by git.
    ["git -c alias.push='reset --hard' push"],
  ], FEATURE);
});

test("git branch -f / -M onto a protected branch, update-ref and heads/ names", () => {
  table([
    ["git branch -f main HEAD~3", "git_branch_delete_protected(main)"],
    ["git branch -M feature main", "git_branch_delete_protected(main)"],
    ["git branch -m -f old master", "git_branch_delete_protected(master)"],
    ["git branch -C feature main", "git_branch_delete_protected(main)"],
    ["git update-ref -d refs/heads/main", "git_branch_delete_protected(main)"],
    ["git update-ref refs/heads/main HEAD~1", "git_branch_delete_protected(main)"],
    ["git push origin :heads/main", "git_push_delete_protected(main)"],
    ["git push -f origin heads/main", "git_force_push_protected(main)"],
    ["git branch -D heads/main", "git_branch_delete_protected(heads/main)"],
    // Without force git refuses to move onto an existing name; other branches are free.
    ["git branch -m feature main"],
    ["git branch -f feature"],
    ["git branch -M old feature"],
    ["git update-ref -d refs/heads/feature"],
    ["git update-ref refs/tags/main HEAD"],
  ]);
});

test("too many heredocs or cd steps fail closed (both cost time that grows faster than the text)", () => {
  const tooLong = (cmd: string, ctx: DestructiveContext = CTX) => destructiveShell(cmd, ctx).filter((h) => h.segment === TOO_LONG_SEGMENT);
  const heredocs = (n: number) => Array.from({ length: n }, () => "cat <<A\nx\nA").join("\n");
  assert.deepEqual(tooLong(heredocs(32)), [], "32 heredocs are read");
  assert.equal(tooLong(heredocs(33)).length, 1, "33 heredocs fail closed");
  // `<<<` here-strings are not heredocs.
  assert.deepEqual(tooLong(Array.from({ length: 40 }, () => "cat <<< x").join(" ; ")), []);
  // After 64 cd steps the folder, and so the branch, is unknown.
  const cds = (n: number) => `${"cd packages ; ".repeat(n)}git push -f`;
  assert.deepEqual(brief(destructiveShell(cds(64), FEATURE)), []);
  assert.deepEqual(brief(destructiveShell(cds(65), FEATURE)), ["git_force_push_protected(null)"]);
});

test("Windows: a line split the Windows way, joined cmd switches, piped Remove-Item and Set-Location", () => {
  table([
    // In PowerShell `"C:\x\"` ends at its second quote; read the POSIX way the quote runs to the end of the line.
    ['Write-Output "C:\\Users\\sampleuser\\relay-refactor\\" ; Remove-Item -Recurse -Force C:\\Users\\sampleuser', "rm_recursive_force(C:\\Users\\sampleuser)"],
    // A backtick at the end of a line continues it.
    ["Remove-Item `\n -Recurse C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["rd /s/q C:\\Users\\sampleuser", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["RD /S/Q C:\\Users", "rm_recursive_force(C:\\Users)"],
    ["Get-ChildItem C:\\Users\\sampleuser | Remove-Item -Recurse", "rm_recursive_force(null)"],
    ["Get-ChildItem -Filter *.log | Remove-Item"],
    ["rd /s/q node_modules"],
  ], WIN);
  table([
    ["Set-Location C:\\Users\\sampleuser\\other ; git push -f", "git_force_push_protected(null)"],
    ["Push-Location C:\\Users\\sampleuser\\other ; git push -f", "git_force_push_protected(null)"],
    ["sl C:\\Users\\sampleuser\\other ; git push -f", "git_force_push_protected(null)"],
    // cmd's /d switch is not the folder.
    ["cd /d C:\\Users\\sampleuser\\relay-refactor\\packages && git push -f"],
  ], WIN_FEATURE);
  table([
    ["builtin cd /synthetic/other && git push -f", "git_force_push_protected(null)"],
    ["command cd /synthetic/other && git push -f", "git_force_push_protected(null)"],
    ["builtin cd packages && git push -f"],
  ], FEATURE);
});

// ---- Review fixes ---------------------------------------------------------------------------------------------------

const PS: DestructiveContext = { ...WIN, cwd: "C:\\work\\repo", repo_root: "C:\\work\\repo", branch: "feature", platform: "win32" };
const FORCE = ["git", "push", "-" + "f"].join(" ");

test("on Windows a relative cd or git -C to another repository moves the force-push check there", () => {
  const where = (cmd: string) => destructiveShell(cmd, PS).map((h) => `${h.rule}@${h.cwd}`);
  assert.deepEqual(where(`cd ..\\other; ${FORCE}`), ["git_force_push_protected@C:\\work\\other"]);
  assert.deepEqual(where(`cd ..\\other && ${FORCE}`), ["git_force_push_protected@C:\\work\\other"]);
  assert.deepEqual(where(["git -C ..\\other push", "-" + "f"].join(" ")), ["git_force_push_protected@C:\\work\\other"]);
  // In the session's own repository on a feature branch, a force push is not protected.
  assert.deepEqual(where(FORCE), []);
});

test("each hit records the folder it ran in, and null when the same hit came from two folders", () => {
  const at = (cmd: string) => destructiveShell(cmd, CTX).map((h) => h.cwd);
  assert.deepEqual(at("rm -rf ~"), [REPO]);
  assert.deepEqual(at(["git -C /synthetic/other re", "set --ha", "rd"].join("")), ["/synthetic/other"]);
  assert.deepEqual(at("cd /synthetic/other && rm -rf ."), ["/synthetic/other"]);
  assert.deepEqual(at("cd /synthetic/a && rm -rf ~; cd /synthetic/b && rm -rf ~"), [null]);
});

test("a long escape run or a command past the wrapper cap fails closed", () => {
  assert.deepEqual(brief(destructiveShell(`bash -c $'${"\\xff".repeat(70_000)}' ; rm -rf ~`, CTX)), ["rm_recursive_force(~)"]);
  const capped = destructiveShell("nice ".repeat(70) + "echo synthetic", CTX);
  assert.equal(capped.length, 1);
  assert.equal(capped[0].segment, TOO_LONG_SEGMENT);
  assert.equal(capped[0].cwd, null);
});

test("names from a recursive listing piped into a delete: Get-ChildItem | Remove-Item and find | xargs rm", () => {
  table([
    ["Get-ChildItem C:\\Users\\sampleuser -Recurse -File | Remove-Item -Force", "rm_recursive_force(C:\\Users\\sampleuser)"],
    ["gci -r C:\\Users\\sampleuser | ri -fo", "rm_recursive_force(C:\\Users\\sampleuser)"],
    // Narrowed listings and listings that do not recurse delete what they name, not the tree.
    ["Get-ChildItem -Filter *.log | Remove-Item"],
    ["Get-ChildItem .\\logs -Recurse -Filter *.log | Remove-Item"],
  ], PS);
  table([
    ["find ~ -type f | xargs rm -f", "find_delete_root(~)"],
    ["find ~ -type f -print0 | xargs -0 rm", "find_delete_root(~)"],
    ["find . -name '*.log' | xargs rm"],
  ]);
});

test("PowerShell common parameters take a value that is not a path", () => {
  table([
    ["Remove-Item -Recurse -Force node_modules -ErrorAction SilentlyContinue"],
    ["Remove-Item -Recurse -Force node_modules -ea 0"],
    ["Remove-Item -Recurse -Force .\\dist, .\\node_modules -ErrorAction Ignore"],
    ["Remove-Item -Recurse -Force node_modules -ErrorVariable err -WarningAction Ignore -OutVariable o"],
    ["Remove-Item -Recurse -Force node_modules -ErrorAction:SilentlyContinue"],
    // The real target is still judged.
    ["Remove-Item -Recurse -Force C:\\Users\\sampleuser -ErrorAction SilentlyContinue", "rm_recursive_force(C:\\Users\\sampleuser)"],
  ], PS);
});

test("a program named by $\"...\" or by a brace list in its place is the program bash runs (R1-16)", () => {
  const RM = ["r", "m"].join("");
  table([
    [`$"${RM}" -rf ~`, "rm_recursive_force(~)"],
    [`$"r""m" -rf ~`, "rm_recursive_force(~)"],
    [`{${RM},-rf,~}`, "rm_recursive_force(~)"],
    [`{${RM},-rf,/}`, "rm_recursive_force(/)"],
    [`sudo {${RM},-rf,~}`, "rm_recursive_force(~)"],
    [`{git,push,-f,origin,main}`, "git_force_push_protected(main)"],
    // A quoted brace list is one word, and so is a list after the program.
    [`'{${RM},-rf,~}'`],
    [`echo {${RM},-rf,~}`],
  ]);
});

test("sqlite3 DROP TABLE piped from echo or printf is read after the shell decodes it (R1-30)", () => {
  table([
    ['echo "DR""OP TABLE users;" | sqlite3 app.db', "sqlite_drop_table(app.db)"],
    ["printf 'DR\\x4fP TABLE users;' | sqlite3 app.db", "sqlite_drop_table(app.db)"],
    ["printf '%s TABLE users;' DROP | sqlite3 app.db", "sqlite_drop_table(app.db)"],
    ["echo -e 'DR\\x4fP TABLE users;' | sqlite3 app.db", "sqlite_drop_table(app.db)"],
    [`echo $'DR\\x4fP TABLE users;' | sqlite3 app.db`, "sqlite_drop_table(app.db)"],
    ['echo "SELECT 1;" | sqlite3 app.db'],
    ["printf 'DR%sP TABLE' | sqlite3 app.db"],
  ]);
});

test("text made to be slow is read at once: joined cmd switches and comments between DROP and TABLE", () => {
  const cpu = (since?: NodeJS.CpuUsage) => { const u = process.cpuUsage(since); return (u.user + u.system) / 1000; };
  const fill = (part: string) => part.repeat(Math.ceil(60_000 / part.length));
  // Each of these took twice as long for every repeat more, so some thirty repeats were enough to stall a check.
  for (const [name, cmd] of [
    ["rd switches", `rd "${fill("/a:")} "`],
    ["cmd switches", `cmd "${fill("/A:")} "`],
    ["one comment after another", `sqlite3 synthetic.db 'drop/*${fill("*//*")}'`],
    ["comments left open", `sqlite3 synthetic.db '${fill("drop/*")}'`],
    ["line comments", `sqlite3 synthetic.db 'drop ${fill("--drop\n")}'`],
  ] as const) {
    const from = process.cpuUsage();
    destructiveShell(cmd, CTX);
    const ms = cpu(from);
    assert.ok(ms < limitHere(1000), `${name}: ${ms.toFixed(0)} ms`);
  }
});

test("dropsTable: comments and whitespace between the words, in any order, and nothing else", () => {
  for (const sql of ["drop table x", "DROP\n\tTABLE x", "drop/**/table x", "drop/***/table x", "drop /* a */ /* b */ table x", "drop -- a\n-- b\ntable x", "drop/* -- */table x", "drop -- /*\ntable x", "select 1; drop /* drop */ table x", "drop drop table x", "drop/* a */b; drop/* c */table x"]) {
    assert.equal(dropsTable(sql), true, sql);
  }
  for (const sql of ["droptable x", "drop view x", "drop tables", "airdrop table x", "drop -- table x", "drop /* table x", "drop /* a */ view /* b */ table x", ""]) {
    assert.equal(dropsTable(sql), false, sql);
  }
});

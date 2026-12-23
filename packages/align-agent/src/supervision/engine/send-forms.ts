// The sends the person can approve from a shell: one row per form, with its exact subcommand, every flag Align knows and
// the part of the approval screen each fills. readSend reads a command line against them. A line that is anything else
// (an unknown flag, a repeated one, text the shell fills in, a second command) is refused with how to write it. Pure.

/** Why a send is refused instead of held, and how to write it. */
export class Unclear extends Error {
  readonly why: string;
  readonly how: string;
  constructor(why: string, how: string) {
    super(why);
    this.why = why;
    this.how = how;
  }
}

/** Told with a send in no form of the table. */
export const FORMS_TEXT =
  "Align can hold these, each as one plain command: git push REMOTE BRANCH; gh pr comment, create, edit, review, merge or close; gh issue comment, create, edit or close; gh release create TAG; gh api PATH with -f or -F fields; curl with one address and one body; npm publish in the package's folder; scp or rsync of named files to HOST:PATH. Write it as one of those, or ask the person to run it.";
const WRITE_TEXT =
  "Write the text in the command itself in single quotes (an apostrophe inside is written '\\''), or put it in a file first, in a call of its own, and name that file, for example --body-file notes.md.";
const OR_ASK = "Or ask the person to run it.";
/** Told when the shell would fill in a token or an address: the way out never puts a credential in the command. */
const CREDENTIAL_TEXT =
  "Do not write a token or a password in the command. For GitHub use gh, which signs in by itself, for example gh api --method POST repos/OWNER/NAME/issues/7/comments -f 'body=TEXT'. For any other service ask the person to run the command.";
const ONE_COMMAND = "Make the send one plain command in a call of its own, with nothing before it but cd FOLDER && and nothing after it.";
const QUOTE_IT = "Put that word in single quotes.";

/**
 * What a flag takes: nothing (`on` is shown, `quiet` changes only what is printed here; `quiet=` has a value), text, a
 * file, curl data (text, or @ and a file), or one word. `*` after it: the flag may be given several times. Then its
 * name on the screen.
 */
type Takes = "on" | "quiet" | "quiet=" | "text" | "file" | "data" | "word";
interface Flag { readonly name: string; readonly takes: Takes; readonly many: boolean; readonly label: string }

export type FormKind = "git_push" | "gh" | "gh_api" | "curl" | "npm_publish" | "copy";
interface Form {
  readonly words: string;
  readonly kind: FormKind;
  /** The fewest and the most words besides the flags. */
  readonly operands: readonly [number, number];
  readonly flags: ReadonlyMap<string, Flag>;
  /** Exactly one flag of each group is given (by the group's first names), or at most one when it ends in "?". */
  readonly oneOf: readonly string[];
  /** One form that Align holds, for the refusal. */
  readonly write: string;
}

/** What to do instead of a flag Align does not hold, by the form's words and the flag's names. */
const INSTEAD: readonly (readonly [string, RegExp, string])[] = [
  ["scp rsync", /^(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)$/, "Align holds no whole folder: name each file, at most 20, for example scp a.txt b.txt HOST:PATH."],
  ["curl", /^(?:-F.*|--form(?:-string)?)$/, "Align does not hold a multipart form: if the service takes the file as the whole body, use --data-binary @FILE."],
  ["curl", /^(?:-T.*|--upload-file)$/, "To upload one file use curl -X PUT --data-binary @FILE 'https://HOST/PATH'."],
  ["git push", /^(?:--tags|--follow-tags|--all|--branches|--mirror)$/, "Push each branch or tag in a call of its own: git push origin BRANCH, and for a tag git push origin refs/tags/v1:refs/tags/v1."],
];

function form(words: string, kind: FormKind, operands: readonly [number, number], flags: Readonly<Record<string, string>>, oneOf: readonly string[], write: string): Form {
  const map = new Map<string, Flag>();
  for (const [names, spec] of Object.entries(flags)) {
    const at = spec.indexOf(" ");
    const kindOf = at < 0 ? spec : spec.slice(0, at);
    const many = kindOf.endsWith("*");
    const all = names.split(" ");
    const flag: Flag = { name: all[0], takes: (many ? kindOf.slice(0, -1) : kindOf) as Takes, many, label: at < 0 ? all[all.length - 1] : spec.slice(at + 1) };
    for (const n of all) map.set(n, flag);
  }
  return { words, kind, operands, flags: map, oneOf, write };
}

const REPO = { "--repo -R": "word" };
const BODY = { "--body -b": "text Body", "--body-file -F": "file Body" };
const TITLE = { "--title -t": "text Title" };
const PEOPLE = { "--assignee -a": "word* Assignee", "--label -l": "word* Label", "--milestone -m": "word Milestone", "--project -p": "word* Project" };
const EDITS = {
  "--add-assignee": "word* Add assignee", "--remove-assignee": "word* Remove assignee", "--add-label": "word* Add label", "--remove-label": "word* Remove label",
  "--add-project": "word* Add project", "--remove-project": "word* Remove project", "--milestone -m": "word Milestone",
};

export const FORMS: readonly Form[] = [
  form("git push", "git_push", [2, 2], {
    "--force -f": "on", "--force-with-lease": "on", "--delete -d": "on", "--dry-run -n": "on", "--no-verify": "on",
    "--set-upstream -u": "quiet", "--atomic": "quiet", "--quiet -q": "quiet", "--verbose -v": "quiet", "--porcelain": "quiet", "--progress": "quiet",
    "--no-follow-tags": "quiet", "--no-recurse-submodules": "quiet",
  }, ["--force --force-with-lease --delete ?"], "git push origin BRANCH"),
  form("gh pr comment", "gh", [1, 1], { ...BODY, ...REPO }, ["--body --body-file"], "gh pr comment 7 --body 'TEXT' --repo OWNER/NAME"),
  form("gh pr create", "gh", [0, 0], {
    ...TITLE, ...BODY, ...REPO, ...PEOPLE, "--base -B": "word Into branch", "--head -H": "word From branch", "--reviewer -r": "word* Reviewer", "--draft -d": "on", "--no-maintainer-edit": "on",
  }, ["--title", "--body --body-file", "--base", "--head"], "gh pr create --title 'TITLE' --body 'TEXT' --base main --head BRANCH"),
  form("gh pr edit", "gh", [1, 1], { ...TITLE, ...BODY, ...REPO, ...EDITS, "--base -B": "word Into branch", "--add-reviewer": "word* Add reviewer", "--remove-reviewer": "word* Remove reviewer" },
    ["--body --body-file ?"], "gh pr edit 7 --title 'TITLE'"),
  form("gh pr review", "gh", [1, 1], { ...BODY, ...REPO, "--approve -a": "on", "--request-changes -r": "on", "--comment -c": "on" },
    ["--approve --request-changes --comment", "--body --body-file ?"], "gh pr review 7 --comment --body 'TEXT'"),
  form("gh pr merge", "gh", [1, 1], {
    ...BODY, ...REPO, "--merge -m": "on", "--squash -s": "on", "--rebase -r": "on", "--delete-branch -d": "on", "--admin": "on", "--subject -t": "text Title", "--match-head-commit": "word Commit",
  }, ["--merge --squash --rebase", "--match-head-commit", "--body --body-file ?"], "gh pr merge 7 --squash --match-head-commit COMMIT (all 40 characters, from gh pr view 7 --json headRefOid)"),
  form("gh pr close", "gh", [1, 1], { ...REPO, "--comment -c": "text Comment", "--delete-branch -d": "on" }, [], "gh pr close 7 --comment 'TEXT'"),
  form("gh issue comment", "gh", [1, 1], { ...BODY, ...REPO }, ["--body --body-file"], "gh issue comment 7 --body 'TEXT' --repo OWNER/NAME"),
  form("gh issue create", "gh", [0, 0], { ...TITLE, ...BODY, ...REPO, ...PEOPLE }, ["--title", "--body --body-file"], "gh issue create --title 'TITLE' --body 'TEXT'"),
  form("gh issue edit", "gh", [1, 1], { ...TITLE, ...BODY, ...REPO, ...EDITS }, ["--body --body-file ?"], "gh issue edit 7 --title 'TITLE'"),
  form("gh issue close", "gh", [1, 1], { ...REPO, "--comment -c": "text Comment", "--reason -r": "word Reason" }, [], "gh issue close 7 --comment 'TEXT'"),
  form("gh release create", "gh", [1, 21], {
    ...REPO, ...TITLE, "--notes -n": "text Notes", "--notes-file -F": "file Notes", "--target": "word Commit if the tag is new", "--verify-tag": "on", "--draft -d": "on", "--prerelease -p": "on",
  }, ["--notes --notes-file", "--target --verify-tag"], "gh release create v1.2.0 --verify-tag --notes 'TEXT' FILE (or --target COMMIT, all 40 characters, for a new tag)"),
  form("gh api", "gh_api", [1, 1], {
    "--method -X": "word", "--raw-field -f": "text* Field", "--field -F": "text* Field", "--header -H": "text* Header", "--hostname": "word", "--jq -q": "quiet=", "--silent": "quiet", "--include -i": "quiet",
  }, [], "gh api --method POST repos/OWNER/NAME/issues/7/comments -f 'body=TEXT'"),
  form("curl", "curl", [1, 1], {
    "-q --disable": "quiet", "-X --request": "word", "-H --header": "text* Header", "-d --data --data-ascii": "data Body", "--data-binary": "data Body", "--json": "data Body", "--data-raw": "text Body",
    "-s --silent": "quiet", "-S --show-error": "quiet", "-f --fail": "quiet", "-i --include": "quiet", "-v --verbose": "quiet", "-m --max-time": "quiet=", "-o --output": "quiet=", "-w --write-out": "quiet=",
  }, ["-d --data-binary --json --data-raw ?"], "curl -X POST -H 'Content-Type: application/json' --data 'TEXT' 'https://HOST/PATH'"),
  form("npm publish", "npm_publish", [0, 0], { "--access": "word Access", "--tag": "word Tag", "--ignore-scripts": "on" }, [], "npm publish --access public"),
  form("scp", "copy", [2, 21], { "-P": "word Port", "-i": "word Key file", "-p": "quiet", "-q": "quiet", "-C": "quiet" }, [], "scp FILE HOST:PATH"),
  form("rsync", "copy", [2, 21], {
    "-a --archive": "quiet", "-v --verbose": "quiet", "-z --compress": "quiet", "-t --times": "quiet", "-q --quiet": "quiet", "--progress": "quiet", "--stats": "quiet",
  }, [], "rsync -a FILE HOST:PATH"),
];

/** One flag of a send as given. */
export interface GivenFlag { readonly name: string; readonly takes: Takes; readonly label: string; readonly value: string }

/** A command line read against the table. */
export interface ReadForm {
  readonly form: Form;
  /** The folders leading `cd FOLDER &&` steps name, and the one `git -C` names. */
  readonly cds: readonly string[];
  readonly chdir: string | null;
  /** The word right after the subcommand (curl reads -q only there). */
  readonly first: string | null;
  readonly operands: readonly string[];
  readonly flags: readonly GivenFlag[];
}

/** The refusal of text the shell fills in at `i`. A token, a header or part of an address gets no advice to write it out. */
function filledIn(line: string, i: number): Unclear {
  const text = line.slice(i, i + 80).split("\n")[0];
  const before = line.slice(Math.max(0, i - 300), i);
  const secret = /token|secret|passw|pwd|auth(?!or)|cred|key|cookie|bearer|session/i;
  const name = /^\$\{?\w+|^(?:\$\(|`)[^)`]*/.exec(text)?.[0] ?? "";
  const web = /^\s*(?:cd [^&]*&& *)?(?:curl|gh api)\b/.test(line.slice(0, 300));
  const kept = secret.test(name) || /(?:authorization|cookie|bearer|basic)[: ]+$/i.test(before)
    || (web && /(?:^|\s)(?:-H|--header|-u|--user|-b|--cookie|--oauth2-bearer)[ =]*(?:"[^"]*|'[^']*|[^\s"']*)$|https?:\/\/[^\s"']*$/i.test(before));
  return new Unclear(`it holds ${cut(line.slice(i, i + 24).split("\n")[0])}, which the shell fills in only when the command runs`, kept ? CREDENTIAL_TEXT : WRITE_TEXT);
}

/** A word of the line; `tilde` when the shell reads its first `~/` as the home folder. */
interface Word { readonly text: string; readonly tilde: boolean }

const PLAIN = /[A-Za-z0-9_./:@%+,=-]/;
const cut = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/** The line's words and operators, or a refusal for anything the shell would change, expand or run besides. */
function tokens(line: string): (Word | "&&" | "|" | "2>&1")[] {
  const out: (Word | "&&" | "|" | "2>&1")[] = [];
  let word: string | null = null;
  let tilde = false;
  const end = (): void => {
    if (word !== null) out.push({ text: word, tilde });
    word = null;
    tilde = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === " " || c === "\t") end();
    else if (c === "'") {
      const close = line.indexOf("'", i + 1);
      if (close < 0) throw new Unclear("it has a quote that is not closed", ONE_COMMAND);
      word = (word ?? "") + line.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      let text = "";
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "$" || line[i] === "`") throw filledIn(line, i);
        if (line[i] === "\\" && /["\\$`\n]/.test(line[i + 1] ?? "")) {
          i++;
          if (line[i] !== "\n") text += line[i];
        } else text += line[i];
      }
      if (i >= line.length) throw new Unclear("it has a quote that is not closed", ONE_COMMAND);
      word = (word ?? "") + text;
    } else if (c === "\\" && line[i + 1] === "\n") i++;
    else if (c === "\\" && (line[i + 1] === "'" || line[i + 1] === '"')) word = (word ?? "") + line[++i];
    else if (c === "~" && word === null && line[i + 1] === "/") {
      word = "~";
      tilde = true;
    } else if (PLAIN.test(c)) {
      if (c === "=" && word === null) throw new Unclear("a word starts with =, which some shells read as a program", QUOTE_IT);
      word = (word ?? "") + c;
    } else if (word === null && line.startsWith("&&", i)) out.push((i++, "&&"));
    else if (word === null && c === "|" && !/[|&]/.test(line[i + 1] ?? "")) out.push("|");
    else if (word === "2" && line.startsWith(">&1", i) && !PLAIN.test(line[i + 3] ?? " ")) {
      word = null;
      out.push("2>&1");
      i += 2;
    } else if (c === "$" || c === "`") throw filledIn(line, i);
    else if (/[;&|\n]/.test(c)) throw new Unclear("the same call also runs another command, which can change what is sent or where", ONE_COMMAND);
    else if (/[<>]/.test(c)) throw new Unclear("it reads from or writes to a file or a program through the shell", `${WRITE_TEXT} Leave out < and >.`);
    else if (/[*?[\]{}]/.test(c)) throw new Unclear(`it has ${c} outside quotes, which the shell may turn into other words`, `Name each file, and put an address or text in single quotes.`);
    else throw new Unclear(`it has ${/[!-~]/.test(c) ? c : "a character"} outside quotes that Align does not read in a send`, QUOTE_IT);
  }
  end();
  return out;
}

/** The one command of the line and the folders leading cd steps name. */
function commandOf(line: string, home: string | null): { cds: string[]; words: string[] } {
  const all = tokens(line.trim());
  const isWord = (t: (typeof all)[number] | undefined): t is Word => typeof t === "object";
  const text = (w: Word): string => {
    if (!w.tilde) return w.text;
    if (home === null) throw new Unclear("Align does not know the home folder ~ stands for", "Write the full path.");
    return home + w.text.slice(1);
  };
  const cds: string[] = [];
  let i = 0;
  for (let w = all[0]; isWord(w) && w.text === "cd"; w = all[i]) {
    const to = all[i + 1];
    if (!isWord(to) || all[i + 2] !== "&&" || /^(?:-|$)/.test(to.text) || cds.length >= 4) throw new Unclear("Align cannot tell which folder it runs in", "Start with cd and a plain folder, for example cd /full/path && git push origin BRANCH.");
    cds.push(text(to));
    i += 3;
  }
  const words: string[] = [];
  for (; isWord(all[i]); i++) words.push(text(all[i] as Word));
  if (all[i] === "2>&1") i++;
  if (all[i] === "|") {
    const rest = all.slice(i + 1);
    const show = rest.every(isWord) ? rest.map((w) => (w as Word).text).join(" ") : "";
    if (!/^(?:cat|(?:head|tail)(?: -n \d+| -n\d+| -\d+)?)$/.test(show)) throw new Unclear("it pipes its output to another command", ONE_COMMAND);
    i = all.length;
  }
  if (i < all.length) throw new Unclear("the same call also runs another command, which can change what is sent or where", ONE_COMMAND);
  return { cds, words };
}

/** How to write what a flag Align does not know was for, or null. */
function instead(f: Form, name: string): string | null {
  const known = INSTEAD.find(([words, flag]) => (words === f.words || (f.kind === "copy" && words.split(" ").includes(f.words))) && flag.test(name));
  if (known) return known[2];
  const letters = /^-[A-Za-z]{2,8}$/.test(name) ? [...name.slice(1)].map((c) => `-${c}`) : [];
  return letters.length && letters.every((l) => /^(?:on|quiet)$/.test(f.flags.get(l)?.takes ?? "")) ? `Give each flag on its own: ${letters.join(" ")} instead of ${name}.` : null;
}

/** Read a command line as one send of the table, or throw Unclear with why not and how to write it. */
export function readSend(line: string, home: string | null): ReadForm {
  const { cds, words } = commandOf(line, home);
  if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[0] ?? "")) {
    throw new Unclear(`it sets ${cut(words[0].split("=")[0])} for itself, which can change what it sends or where`, "Leave that variable out. For another folder use cd with a full path, and for another host --repo HOST/OWNER/NAME.");
  }
  let chdir: string | null = null;
  if (words[0] === "git" && words[1] === "-C" && words.length > 3) {
    chdir = words[2];
    words.splice(1, 2);
  }
  const f = FORMS.find((x) => x.words.split(" ").every((w, i) => words[i] === w));
  if (!f) {
    const near = FORMS.find((x) => x.words.split(" ")[0] === words[0]);
    const what = words.slice(0, near ? 3 : 1).map(cut).join(" ") || "it";
    throw new Unclear(`${what} is not a send Align reads in full`, FORMS_TEXT);
  }
  const how = `Write it like this: ${f.write}.`;
  const operands: string[] = [];
  const flags: GivenFlag[] = [];
  const args = words.slice(f.words.split(" ").length);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-" || !a.startsWith("-")) {
      operands.push(a);
      continue;
    }
    // curl has no --name=value; every other program of the table reads it as the flag and its value.
    const eq = f.kind !== "curl" && a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const flag = f.flags.get(name);
    if (!flag) throw new Unclear(`Align does not know what ${cut(name)} does to ${f.words}`, `${instead(f, name) ?? `${how} Give each flag on its own with its value as the next word.`} ${OR_ASK}`);
    // scp and macOS's rsync stop reading options at the first file: a later one would name a file or a host.
    if (f.kind === "copy" && operands.length) throw new Unclear(`${cut(name)} comes after a file, where ${f.words} may read it as another file`, `Put every option before the first file. ${how}`);
    if (!flag.many && flags.some((g) => g.name === flag.name)) throw new Unclear(`it gives ${cut(name)} more than once`, how);
    const bare = flag.takes === "on" || flag.takes === "quiet";
    if (bare ? eq > 0 : eq < 0 && i + 1 >= args.length) throw new Unclear(`${cut(name)} ${bare ? "takes no value" : "has no value"}`, how);
    const value = bare ? "" : eq > 0 ? a.slice(eq + 1) : args[++i];
    if (value.startsWith("-") && flag.takes !== "text" && flag.takes !== "data") throw new Unclear(`the value of ${cut(name)} starts with -`, how);
    flags.push({ name: flag.name, takes: flag.takes, label: flag.label, value });
  }
  if (operands.length < f.operands[0] || operands.length > f.operands[1]) {
    throw new Unclear(operands.length < f.operands[0] ? `${f.words} does not say everything it sends or where` : `it gives ${f.words} more than Align reads`, how);
  }
  for (const group of f.oneOf) {
    const names = group.split(" ").filter((n) => n !== "?");
    const n = flags.filter((g) => names.includes(g.name)).length;
    if (n > 1 || (n === 0 && !group.endsWith("?"))) throw new Unclear(n ? `it gives more than one of ${names.join(", ")}` : `it does not give ${names.join(" or ")}`, how);
  }
  return { form: f, cds, chdir, first: args[0] ?? null, operands, flags };
}

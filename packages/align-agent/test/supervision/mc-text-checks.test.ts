// Text checks (engine/text-checks.ts): secrets, local home paths, terms, dashes and the remote scrub. Pure tables, no
// database, no network. Every token, address, user name, path and company name here is SYNTHETIC (sampleuser,
// example.test, "Synthetic Corp"); token-shaped strings are assembled from parts so no file holds a literal one.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lookAlikeFold } from "../../src/supervision/confusables.ts";
import {
  NON_SECRET_KINDS, SCAN_MAX_CHARS, SOFT_SECRET_KINDS, countEmDashes, findLocalPaths, maskUser, pathContext,
  redactSecrets, replaceEmDashes, scanSecrets, scrubForRemote, stripUnsafeText, termMatcher, type PathContext,
} from "../../src/supervision/engine/text-checks.ts";

const EM = "\u2014";
const EN = "\u2013";
const GH_TOKEN = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const DRIVE_ID = ["1aB2cD3eF4gH5iJ6kL7m", "N8oP9qR0sT1uV2wX3yZ4aB5c"].join("");
const MAC: PathContext = { platform: "darwin", home: "/Users/sampleuser", username: "sampleuser" };
const WIN: PathContext = { platform: "win32", home: "C:\\Users\\sampleuser", username: "sampleuser" };

test("scanSecrets: a token is hard, an email is never a secret, a Drive-like id is soft", () => {
  assert.equal(GH_TOKEN.length, 40);
  const token = scanSecrets(GH_TOKEN);
  assert.equal(token.hard, 1);
  assert.equal(token.soft, 0, "the token's own randomness is not counted again as soft");
  assert.deepEqual(token.kinds, { github_token: 1 });
  assert.equal(token.truncated, false);

  const email = scanSecrets("write to person@example.test today");
  assert.equal(email.hard, 0);
  assert.equal(email.soft, 0);
  assert.equal(email.kinds.email, 1, "emails are still reported");

  assert.equal(DRIVE_ID.length, 44);
  const drive = scanSecrets(`https://docs.example.test/document/d/${DRIVE_ID}/edit`);
  assert.equal(drive.hard, 0);
  assert.equal(drive.soft, 1);

  assert.equal(scanSecrets("plain words and a path src/engine/text-checks.ts").hard, 0);
  assert.ok(NON_SECRET_KINDS.has("email") && NON_SECRET_KINDS.size === 1);
  assert.ok(SOFT_SECRET_KINDS.has("high_entropy") && SOFT_SECRET_KINDS.size === 1);
});

test("scanSecrets: never returns secret text, never throws, and scans at most 64 KB", () => {
  const scan = scanSecrets(`token ${GH_TOKEN} and more`);
  assert.ok(!JSON.stringify(scan).includes(GH_TOKEN.slice(4)), "no part of the token comes back");
  for (const odd of [undefined, null, 42, {}] as unknown[]) assert.doesNotThrow(() => scanSecrets(odd as string));

  assert.equal(SCAN_MAX_CHARS, 64 * 1024);
  const big = "word ".repeat(SCAN_MAX_CHARS / 5 + 10);
  assert.ok(big.length > SCAN_MAX_CHARS);
  assert.equal(scanSecrets(big).truncated, true);
  assert.equal(scanSecrets("x".repeat(SCAN_MAX_CHARS)).truncated, false, "exactly the limit is scanned whole");
  // A token past the limit is not seen; truncated tells the caller so.
  const late = `${"a ".repeat(SCAN_MAX_CHARS / 2)} ${GH_TOKEN}`;
  assert.deepEqual([scanSecrets(late).hard, scanSecrets(late).truncated], [0, true]);
  assert.equal(scanSecrets(late, { maxChars: late.length }).hard, 1, "a larger cap scans further");
  assert.equal(scanSecrets(GH_TOKEN, { maxChars: 10 }).truncated, true);
});

test("pathContext: home from HOME, USERPROFILE first on Windows, the user name only under a users root", () => {
  assert.deepEqual(pathContext({ HOME: "/Users/sampleuser" }, "darwin"), MAC);
  assert.deepEqual(pathContext({ HOME: "/home/sampleuser/" }, "linux"), { platform: "linux", home: "/home/sampleuser/", username: "sampleuser" });
  assert.deepEqual(pathContext({ USERPROFILE: "C:\\Users\\sampleuser", HOME: "/c/elsewhere" }, "win32"), WIN);
  assert.deepEqual(pathContext({ HOME: "/synthetic/tmp/home" }, "linux"), { platform: "linux", home: "/synthetic/tmp/home", username: null });
  assert.deepEqual(pathContext({}, "linux"), { platform: "linux", home: null, username: null });
  // The default reads this process's env: the hermetic temporary HOME, never the real account.
  assert.equal(pathContext().home, process.env.HOME ?? process.env.USERPROFILE ?? null);
});

test("findLocalPaths: macOS, Linux, WSL and Windows home paths are found with the user name masked", () => {
  assert.deepEqual(findLocalPaths("see /Users/sampleuser/x", MAC), ["/Users/<name>/x"]);
  assert.deepEqual(findLocalPaths("see C:\\Users\\sampleuser\\x", WIN), ["C:\\Users\\<name>\\x"]);
  assert.deepEqual(findLocalPaths("see /mnt/c/Users/sampleuser/x", WIN), ["/mnt/c/Users/<name>/x"]);
  assert.deepEqual(findLocalPaths("logs in /home/sampleuser/.cache/run.log, then C:/Users/sampleuser/y.txt.", MAC), [
    "/home/<name>/.cache/run.log",
    "C:/Users/<name>/y.txt",
  ]);
  // JSON-escaped Windows paths and file URLs.
  assert.deepEqual(findLocalPaths('{"cwd":"C:\\\\Users\\\\sampleuser\\\\repo"} file:///Users/sampleuser/a.md', MAC), [
    "C:\\\\Users\\\\<name>\\\\repo",
    "/Users/<name>/a.md",
  ]);
  // Placeholders, shared accounts, relative and nested look-alikes are not paths of a user.
  assert.deepEqual(findLocalPaths("/Users/Shared/x /Users/$USER/x /Users/<name>/x ~/x C:\\Users\\Public\\x /srv/data/Users/sampleuser/x", MAC), []);
  // A home outside the users roots is found from the context and shown as ~.
  const tmpCtx: PathContext = { platform: "linux", home: "/synthetic/tmp/home", username: null };
  assert.deepEqual(findLocalPaths("cd /synthetic/tmp/home/proj; ls /synthetic/tmp/homeless", tmpCtx), ["~/proj"]);
  assert.deepEqual(findLocalPaths("", MAC), []);
  // Duplicates collapse.
  assert.deepEqual(findLocalPaths("/Users/sampleuser/x and /Users/sampleuser/x", MAC), ["/Users/<name>/x"]);
});

test("maskUser: only the user name after a users root changes", () => {
  assert.equal(maskUser("/Users/sampleuser/a/b"), "/Users/<name>/a/b");
  assert.equal(maskUser("C:\\Users\\sampleuser\\a"), "C:\\Users\\<name>\\a");
  assert.equal(maskUser("/mnt/d/Users/sampleuser"), "/mnt/d/Users/<name>");
  assert.equal(maskUser("/opt/synthetic/x"), "/opt/synthetic/x");
});

test("countEmDashes counts U+2014 only unless en dashes are asked for", () => {
  assert.equal(countEmDashes(`a${EM}b`), 1);
  assert.equal(countEmDashes(`2019${EN}2020`), 0);
  assert.equal(countEmDashes(`a${EM}b ${EN} c ${EM}`, { enDash: true }), 3);
  assert.equal(countEmDashes(""), 0);
});

test("replaceEmDashes: commas between words, a hyphen in a range, and no dash left", () => {
  const table: readonly (readonly [string, string])[] = [
    [`a${EM}b`, "a, b"],
    [`a ${EM} b`, "a, b"],
    [`a${EN}b`, "a, b"],
    [`2019${EN}2020`, "2019-2020"],
    [`pages 3 ${EN} 5`, "pages 3-5"],
    [`${EM} first item`, "- first item"],
    [`He said${EM}`, "He said"],
    [`x,${EM}y`, "x, y"],
    [`a${EM}${EM}b`, "a, b"],
    ["no dashes - here", "no dashes - here"],
  ];
  for (const [input, want] of table) {
    const got = replaceEmDashes(input);
    assert.equal(got, want, JSON.stringify(input));
    assert.equal(countEmDashes(got, { enDash: true }), 0);
  }
});

test("termMatcher: folded, whitespace-collapsed, whole words, configured spelling returned", () => {
  const m = termMatcher(["Synthetic Corp"]);
  assert.deepEqual(m.match("at synthetic  corp today"), ["Synthetic Corp"]);
  assert.deepEqual(m.match("syntheticcorp"), []);
  assert.deepEqual(m.match("Synthetic Corporation"), []);
  assert.deepEqual(m.match("SYNTHÉTIC\nCORP."), ["Synthetic Corp"], "accents, case and line breaks fold away");
  const many = termMatcher(["Synthetic Corp", "synthetic corp", "", "  ", "Ｅxample Labs", "Project Q"]);
  assert.deepEqual(many.terms, ["Synthetic Corp", "Ｅxample Labs", "Project Q"], "empty and duplicate terms are dropped");
  assert.deepEqual(many.match("example labs and project q"), ["Ｅxample Labs", "Project Q"]);
  assert.deepEqual(many.match("project questions"), []);
  assert.deepEqual(termMatcher([]).match("anything"), []);
  // Regular expression characters in a term are literal.
  assert.deepEqual(termMatcher(["a.b (c)"]).match("see a.b (c) now"), ["a.b (c)"]);
  assert.deepEqual(termMatcher(["a.b"]).match("axb"), []);
});

test("scrubForRemote: controls and bidi removed, paths masked, secrets redacted, dashes replaced, clipped", () => {
  const raw = `Hi\x1b[31m red\x1b[0m \u202eflip\u200b /Users/sampleuser/repo and /home/otheruser/x token ${GH_TOKEN} ${EM} done\r\nnext\x07`;
  const out = scrubForRemote(raw, 500, MAC);
  assert.ok(!out.includes(GH_TOKEN));
  assert.ok(!out.includes("sampleuser") && !out.includes("otheruser"));
  assert.ok(out.includes("~/repo") && out.includes("/home/<name>/x"));
  assert.equal(countEmDashes(out), 0);
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f\u202e\u200b]/.test(out), JSON.stringify(out));
  assert.ok(out.includes("done\nnext"));
  // Clipping marks the cut and never splits a surrogate pair.
  assert.equal(scrubForRemote("a".repeat(50), 10), "aaaaaaa...");
  assert.equal(scrubForRemote("abc", 2), "ab");
  assert.equal(scrubForRemote("\ud83d\ude00".repeat(10), 6), "\ud83d\ude00...");
  assert.equal(scrubForRemote("short", 100), "short");
  assert.equal(scrubForRemote(undefined as unknown as string, 10), "");
});

test("findLocalPaths: the person's own home is found even when its account name is a placeholder", () => {
  const userCtx: PathContext = { platform: "linux", home: "/home/user", username: "user" };
  assert.deepEqual(findLocalPaths("notes in /home/user/secret-project/notes.txt", userCtx), ["/home/<name>/secret-project/notes.txt"]);
  // A documentation example with the same placeholder is still not a path when the person's home is elsewhere.
  const LINUX: PathContext = { platform: "linux", home: "/home/sampleuser", username: "sampleuser" };
  assert.deepEqual(findLocalPaths("see /home/user/x", LINUX), []);
  // On Linux the comparison keeps case; on macOS and Windows it folds case.
  assert.deepEqual(findLocalPaths("see /home/User/x", userCtx), []);
  const macUser: PathContext = { platform: "darwin", home: "/Users/User", username: "User" };
  assert.deepEqual(findLocalPaths("see /Users/user/x", macUser), ["/Users/<name>/x"]);
  // The text sent off the machine masks that home too.
  assert.ok(!scrubForRemote("open /home/user/secret-project/a.md", 200, userCtx).includes("/home/user/"));
});

test("findLocalPaths and maskUser: Git Bash, Cygwin and lower-case macOS home paths", () => {
  const gitBash: PathContext = { platform: "win32", home: "C:\\Users\\sampleuser", username: "sampleuser" };
  assert.deepEqual(findLocalPaths("see /c/Users/sampleuser/repo/a.txt", gitBash), ["/c/Users/<name>/repo/a.txt"]);
  assert.deepEqual(findLocalPaths("see /cygdrive/d/Users/sampleuser/x", gitBash), ["/cygdrive/d/Users/<name>/x"]);
  assert.equal(maskUser("/c/Users/sampleuser/a"), "/c/Users/<name>/a");
  assert.equal(maskUser("/cygdrive/c/Users/sampleuser"), "/cygdrive/c/Users/<name>");
  // A home written in the Git Bash form gives the user name too.
  assert.deepEqual(pathContext({ HOME: "/c/Users/sampleuser" }, "linux").username, "sampleuser");
  // The default macOS file system ignores case: the person's own /users/<name> is the same folder, and is found.
  assert.deepEqual(findLocalPaths("see /users/sampleuser/x", MAC), ["/users/<name>/x"]);
  assert.ok(!scrubForRemote("open /USERS/sampleuser/a", 200, MAC).includes("sampleuser"));
  // A bare lower-case /users/ or /home/ is a web route far more often than a folder: without the context it stays.
  assert.equal(maskUser("/USERS/sampleuser/a"), "/USERS/sampleuser/a");
  const LINUX: PathContext = { platform: "linux", home: "/home/sampleuser", username: "sampleuser" };
  assert.deepEqual(findLocalPaths("GET /users/me and /users/42/settings", MAC), []);
  assert.deepEqual(findLocalPaths("GET /users/me and /users/42/settings", LINUX), []);
  // Look-alikes inside a longer path are still not a users root.
  assert.deepEqual(findLocalPaths("/srv/c/Users/sampleuser/x /data/cygdrive/c/Users/sampleuser/x", MAC), []);
});

test("termMatcher: hyphens, underscores, invisible characters and lookalike letters do not hide a term", () => {
  const m = termMatcher(["Synthetic Corp"]);
  const hits = [
    "Synthetic-Corp",
    "synthetic_corp",
    "Synthetic.Corp",
    "Synthetic / Corp",
    "Syn\u200bthetic Corp",
    "Syn\u00adthetic Corp",
    "Synthetic\u2060 Corp",
    "\u0405ynthetic Corp",
    "Synth\u0435tic C\u043erp",
    "Synthetic \u0421orp",
    "Synthetic C\u03bfrp",
    "SYNTHETIC\u2011CORP",
  ];
  for (const text of hits) assert.deepEqual(m.match(text), ["Synthetic Corp"], JSON.stringify(text));
  for (const text of ["syntheticcorp", "syntheticcorporation", "Synthetic Corporation", "asynthetic corp", "Synthetic Corpus"]) {
    assert.deepEqual(m.match(text), [], JSON.stringify(text));
  }
  // A term written with a hyphen matches the spaced form too.
  assert.deepEqual(termMatcher(["Synthetic-Corp"]).match("synthetic corp"), ["Synthetic-Corp"]);
});

test("stripUnsafeText: escape sequences, bidi, zero-width and control characters go before any scrub", () => {
  assert.equal(stripUnsafeText("a\x1b[32mb\x1b[0m\u202ec\u200bd\x00e\r\nf", true), "abcde\nf");
  assert.equal(stripUnsafeText("a\tb\nc\x01d", false), "a b cd");
  assert.equal(stripUnsafeText(undefined, true), "");
});

test("maskUser and findLocalPaths: a Windows profile name with spaces is masked whole", () => {
  // Before the fix only the first word was masked, so "Sample" left the machine as part of the path.
  assert.equal(maskUser("C:\\Users\\Sample User\\Documents\\notes.txt"), "C:\\Users\\<name>\\Documents\\notes.txt");
  assert.equal(maskUser("C:/Users/Sample Middle User/x"), "C:/Users/<name>/x");
  assert.equal(maskUser("/mnt/c/Users/Sample User/repo"), "/mnt/c/Users/<name>/repo");
  assert.equal(maskUser("/c/Users/Sample User/repo"), "/c/Users/<name>/repo");
  assert.deepEqual(findLocalPaths("logs in C:\\Users\\Sample User\\AppData\\run.log today", WIN), ["C:\\Users\\<name>\\AppData\\run.log"]);
  assert.ok(!scrubForRemote("open C:\\Users\\Sample User\\AppData\\run.log", 200, WIN).includes("Sample"));
  // In prose a name followed by a space and more words is still only the first word.
  assert.equal(maskUser("ask C:\\Users\\sampleuser about it"), "ask C:\\Users\\<name> about it");
  // Placeholder accounts with spaces stay as written.
  assert.deepEqual(findLocalPaths("C:\\Users\\Default User\\x C:\\Users\\All Users\\y", WIN), []);
});

test("maskUser and findLocalPaths: WSL files seen from Windows, and Users in any case under WSL and Git Bash", () => {
  assert.equal(maskUser("\\\\wsl.localhost\\Ubuntu\\home\\sampleuser\\repo"), "\\\\wsl.localhost\\Ubuntu\\home\\<name>\\repo");
  assert.equal(maskUser("\\\\wsl$\\Ubuntu-22.04\\home\\sampleuser\\x"), "\\\\wsl$\\Ubuntu-22.04\\home\\<name>\\x");
  assert.equal(maskUser("//wsl.localhost/Ubuntu/home/sampleuser/x"), "//wsl.localhost/Ubuntu/home/<name>/x");
  assert.deepEqual(findLocalPaths("see \\\\WSL.localhost\\Ubuntu\\home\\sampleuser\\a.md", WIN), ["\\\\WSL.localhost\\Ubuntu\\home\\<name>\\a.md"]);
  // Doubled backslashes, as in JSON.
  assert.deepEqual(findLocalPaths('{"cwd":"\\\\\\\\wsl$\\\\Ubuntu\\\\home\\\\sampleuser\\\\repo"}', WIN), ["\\\\\\\\wsl$\\\\Ubuntu\\\\home\\\\<name>\\\\repo"]);
  assert.equal(maskUser("/mnt/c/USERS/sampleuser/x"), "/mnt/c/USERS/<name>/x");
  assert.equal(maskUser("/c/USERS/sampleuser/x"), "/c/USERS/<name>/x");
  assert.equal(maskUser("/cygdrive/c/uSeRs/sampleuser"), "/cygdrive/c/uSeRs/<name>");
});

// Token shapes the scrub.ts patterns do not know (Hugging Face, SendGrid, a Slack webhook), assembled from parts.
const HF_TOKEN = ["hf", "_", "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx"].join("");
const SG_KEY = ["SG", ".", "Ab1Cd2Ef3Gh4Ij5Kl6", ".", "Mn7Op8Qr9St0Uv1Wx2Yz3"].join("");
const WEBHOOK = ["https://hooks.", "slack.com/services/", "T0SYNTH01/B0SYNTH02/", "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8"].join("");

test("redactSecrets: every hard kind the scanner knows is redacted, emails, ids and check labels stay", () => {
  for (const secret of [HF_TOKEN, SG_KEY, WEBHOOK, GH_TOKEN]) {
    const out = redactSecrets(`send ${secret} now`);
    assert.ok(!out.includes(secret), out);
    assert.match(out, /\[REDACTED\]/);
    assert.ok(scanSecrets(secret).hard >= 1, secret);
  }
  assert.equal(redactSecrets("to person@example.test about doc " + DRIVE_ID), "to person@example.test about doc " + DRIVE_ID);
  assert.equal(redactSecrets("secrets: pass"), "secrets: pass");
  assert.equal(redactSecrets(""), "");
});

test("scanSecrets and stripUnsafeText: soft hyphens, tag characters and line separators do not hide a token", () => {
  const split = (t: string, ch: string) => `${t.slice(0, 8)}${ch}${t.slice(8)}`;
  for (const ch of ["\u00ad", "\u{e0041}", "\u200b", "\u2060"]) {
    assert.equal(scanSecrets(`key ${split(GH_TOKEN, ch)}`).hard, 1, JSON.stringify(ch));
    assert.equal(stripUnsafeText(split(GH_TOKEN, ch), false), GH_TOKEN, JSON.stringify(ch));
  }
  assert.equal(stripUnsafeText("a\u2028b\u2029c", true), "a\nb\nc");
  // A home path split by a zero-width character is still found.
  assert.deepEqual(findLocalPaths("see /Users/sample\u200buser/x", { platform: "linux", home: "/home/other", username: "other" }), ["/Users/<name>/x"]);
});

test("countEmDashes and replaceEmDashes: lookalikes, HTML entities and JSON escapes count as em dashes", () => {
  for (const form of ["\u2015", "\u2e3a", "\u2e3b", "\ufe58", "&mdash;", "&#8212;", "&#x2014;", "&#X2014;", "\\u2014"]) {
    assert.equal(countEmDashes(`a ${form} b`), 1, form);
    assert.equal(countEmDashes(replaceEmDashes(`a ${form} b`)), 0, form);
  }
  assert.equal(countEmDashes("a &ndash; b"), 0);
  assert.equal(countEmDashes("a &ndash; b", { enDash: true }), 1);
});

test("findLocalPaths: JSON-escaped and percent-encoded separators still show a home path", () => {
  const LINUX: PathContext = { platform: "linux", home: "/home/other", username: "other" };
  assert.deepEqual(findLocalPaths('{"cwd":"\\/Users\\/sampleuser\\/repo"}', LINUX), ["\\/Users\\/<name>\\/repo"]);
  assert.deepEqual(findLocalPaths("file=%2Fhome%2Fsampleuser%2Fnotes.txt", LINUX), ["%2Fhome%2F<name>"]);
});

test("termMatcher folds look-alike letters through the one table in confusables.ts, including the ones only it knew", () => {
  // Cyrillic straight u (capital and small) and shha were in the old text-checks table; they now live in confusables.ts.
  assert.equal(lookAlikeFold("\u04ae\u04af\u04bb"), "yyh");
  const m = termMatcher(["Synthetic Corp", "Hy"]);
  assert.deepEqual(m.match("at \u0405\u04af\u043fthetic C\u043erp today"), ["Synthetic Corp"]);
  assert.deepEqual(m.match("\u04bb\u04ae said so"), ["Hy"]);
  // Zero-width and bidi characters inside a word are still ignored, and spacing still collapses.
  assert.deepEqual(m.match("Syn\u200bthe\u200etic \u3000 Corp"), ["Synthetic Corp"]);
  assert.deepEqual(m.match("syntheticcorp"), []);
});

test("no source file holds a character that shows nothing: the invisible sets in a regular expression are written as \\u escapes", () => {
  // A raw variation selector, byte order mark or zero-width character cannot be seen in review, and an editor or
  // formatter may drop it: /^<BOM>/ would become /^/, and a set of invisible characters would quietly lose some.
  const SHOWS_NOTHING = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\u3164\uffa0\u115f\u1160\u17b4\u17b5\u034f\ufe00-\ufe0f\u{E0100}-\u{E01EF}]/u;
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const hits: string[] = [];
  let files = 0;
  for (const rel of fs.readdirSync(src, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts")) continue;
    files++;
    const lines = fs.readFileSync(path.join(src, rel), "utf8").split("\n");
    lines.forEach((line, i) => {
      const m = SHOWS_NOTHING.exec(line);
      if (m) hits.push(`${rel}:${i + 1} U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
    });
  }
  assert.ok(files > 100, `read the source tree (${files} files)`);
  assert.deepEqual(hits, []);
});

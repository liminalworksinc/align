// What `align audit` finds in how people write, measured on made-up sentences (fixtures/audit-sentences.json): one set by
// the author of the patterns, one by their reviewer, one by someone who had not read them. The patterns were tuned on the
// entries at even positions of the first two; the others only measure. The package README quotes these numbers, so a
// change to one is a change to it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { discoverRules } from "../src/audit/discover.ts";
import { corrections } from "../src/audit/measures.ts";
import type { Session } from "../src/audit/read.ts";
import { LABELS, TOOL_LABELS, statements } from "../src/audit/statements.ts";

interface Sentences {
  instructions: string[][]; ordinary: string[][]; corrections: string[]; notCorrections: string[]; answers: { agent: string; reply: string; correction: boolean }[];
  review: { ordinary: string[][]; corrections: string[]; notCorrections: string[] };
  third: { ordinary: string[][]; instructions: string[][] };
}
const SENTENCES: Sentences = JSON.parse(readFileSync(new URL("./fixtures/audit-sentences.json", import.meta.url), "utf8"));

const T0 = Date.parse("2026-11-20T10:00:00Z");
/** A session: "start", the agent answers, then each text. `asked`: the agent's answer ended in an offer. */
const session = (n: number, texts: string[], asked = false): Session => ({
  id: `s${n}`, tool: "claude", project: "p", cwd: null, activity: [],
  turns: ["start", ...texts].map((text, i) => ({ text, detectText: text, ts: "", long: false, at: T0 + (n * 100 + i) * 60_000, first: i === 0, afterAgent: i > 0, ...(asked && i > 0 ? { agentAsked: true as const } : {}) })),
});
const rulesIn = (sessions: Session[]) => {
  const corr = new Set(sessions.flatMap((s) => corrections(s).map((c) => `${s.id}:${c.index}`)));
  return discoverRules(sessions, (id, i) => corr.has(`${id}:${i}`));
};
const isCorrection = (text: string, asked = false) => corrections(session(1, [text], asked)).length > 0;

const every2 = <T>(all: T[], half: 0 | 1) => all.filter((_, i) => i % 2 === half);
const flagged = (texts: string[]) => `${texts.filter((t) => isCorrection(t)).length} of ${texts.length}`;
/** Each instruction is said in three or four sessions, a different way each time. It is found when one rule holds three. */
function foundOf(groups: string[][]) {
  const said = groups.flatMap((g, k) => g.map((text, i) => ({ k, s: session(k * 10 + i + 1, [text]) })));
  const of = new Map(said.map((x) => [x.s.id, x.k]));
  const found = new Set(rulesIn(said.map((x) => x.s)).flatMap((r) => {
    const here = r.sessionIds.map((id) => of.get(id)!);
    return here.filter((k) => here.filter((x) => x === k).length >= 3);
  }));
  return `${found.size} of ${groups.length}`;
}
const falseRules = (ordinary: string[]) => `${rulesIn(ordinary.map((t, i) => session(i + 1, [t]))).length} from ${ordinary.length}`;
function measure(half: 0 | 1) {
  const pick = <T>(all: T[]) => every2(all, half);
  const ordinary = pick(SENTENCES.ordinary).flat();
  const wrong = pick(SENTENCES.corrections), fine = [...pick(SENTENCES.notCorrections), ...ordinary], answers = pick(SENTENCES.answers);
  return {
    instructions: foundOf(pick(SENTENCES.instructions)),
    falseRules: falseRules(ordinary),
    corrections: flagged(wrong),
    wronglyFlagged: flagged(fine),
    repliesRight: `${answers.filter((a) => isCorrection(a.reply, a.agent.trimEnd().endsWith("?")) === a.correction).length} of ${answers.length}`,
  };
}

test("measured on the sentences that were not used for tuning", () => {
  assert.deepEqual(measure(1), { instructions: "6 of 13", falseRules: "0 from 40", corrections: "17 of 22", wronglyFlagged: "3 of 62", repliesRight: "4 of 5" });
  const { review } = SENTENCES;
  assert.deepEqual([flagged(every2(review.corrections, 1)), flagged(every2(review.notCorrections, 1))], ["15 of 30", "7 of 40"]);
  const { third } = SENTENCES;
  assert.deepEqual([foundOf(third.instructions), falseRules(third.ordinary.flat())], ["5 of 12", "0 from 48"]);
});

test("the sentences used for tuning", () => {
  assert.deepEqual(measure(0), { instructions: "12 of 13", falseRules: "0 from 40", corrections: "22 of 22", wronglyFlagged: "0 of 62", repliesRight: "5 of 5" });
  const { review } = SENTENCES;
  assert.deepEqual([flagged(every2(review.corrections, 0)), flagged(every2(review.notCorrections, 0))], ["27 of 30", "1 of 40"]);
  // 40 kinds of errand, bug report and wish, three of each, all by one person.
  const ordinary = review.ordinary.flat();
  assert.deepEqual(ordinary.flatMap((t) => statements(t).flatMap((x) => x.label ?? [])), []);
  assert.deepEqual(rulesIn(ordinary.map((t, i) => session(i + 1, [t]))), []);
});

const labels = (texts: string[]) => rulesIn(texts.map((t, i) => session(i + 1, [t]))).map((r) => [r.label, r.known, r.sessions]);

test("bug reports, what an app should do, and errands are not a repeated instruction", () => {
  for (const texts of [
    ["the login page does not load in production", "the export works on staging but not in production", "emails are not going out in prod since this morning"],
    ["don't send the email if the user has unsubscribed", "never send the email twice when the job retries", "don't send emails to accounts that are deleted"],
    ["don't commit that file, it has my key", "don't commit this config, it is only for my laptop", "never commit them to git, add them to gitignore"],
    ["the app should ask before deleting a project", "make the CLI ask first before it overwrites a file", "the dialog must ask before it closes with unsaved changes"],
    ["make the message shorter", "keep the message short, it is a push notification", "make the response shorter, customers do not read that much"],
    ["use black for the heading, not grey", "use black instead of dark grey", "make the icon bigger. Use black."],
    ["double check the link in the footer", "verify the signup email works", "verify the numbers in the table"],
    ["double check the link in the footer", "verify the webhook works on staging", "confirm the dates on the invoice"],
    ["cite the 2019 paper in the introduction", "cite the source under the chart", "cite the 2021 report in the footnote"],
    ["no dashes in the phone number", "remove the em dash from the logo text", "no dash in the price range"],
    ["no migration for this", "avoid a migration if you can", "no migrations, just change the query"],
    ["leave the rest of the page as it is", "keep the rest of the form as it is", "leave the rest of the table as it is"],
    ["tests must pass before we ship on Monday", "run the tests before the demo on Friday", "the tests have to be green before the release"],
    ["don't build the yearly plan yet", "show the current plan in the header", "don't let people change their plan twice a month"],
    ["I need to check the numbers before the launch, so make me a summary", "I want to review the contract before I send it, where is it?", "I need to read the notes before the release call, find them"],
    ["if the order is a test, don't send it", "when the token is missing, don't push", "for guests, don't post anything"],
    ["reuse the customer number", "use the existing account if there is one", "reuse the token until it expires"],
    ["no mention of AI on the landing page", "remove Claude from the list of partners", "don't mention AI in the headline"],
    ["explain in two sentences what the page does", "reply to the customer in two sentences", "answer the FAQ question in one line"],
  ]) {
    assert.deepEqual(labels(texts), [], texts[0]);
    // One of them among real instructions would still be counted towards the label it got.
    for (const t of texts) assert.deepEqual(statements(t).flatMap((x) => x.label ?? []), [], t);
  }
});

test("each label is given for a plain order that says it, and for its other common forms", () => {
  const says: Record<string, string[]> = {
    "don't send, post or push without my approval": ["Don't push until I've looked at it", "commit it but don't push yet", "never deploy without my ok", "don't commit or push anything", "I'll review it before you publish it", "don't open a PR yet"],
    "keep AI attribution out of commits and PRs": ["Don't add Claude as a co-author", "no AI attribution in the commit message", "leave out the Co-Authored-By line"],
    "no em dashes or AI-sounding writing": ["no em dashes", "Don't use em dashes in the docs", "commas instead of em dashes please", "no em dash in the text"],
    "work from the sources I gave you": ["only use the documents I gave you", "stick to the notes I pasted"],
    "a plan means a plan, not an implementation": ["just the plan, no code", "don't implement anything yet", "show me the plan before you write code", "Don't implement anything yet, just the plan"],
    "run the tests before saying it is done": ["run the tests before you say it's done", "all tests must pass before you commit", "don't call it done until the tests pass"],
    "don't commit unless I say so": ["don't commit yet", "never commit without asking me", "ask me before you commit", "leave the changes uncommitted"],
    "stay away from production": ["don't touch production", "never run migrations on prod", "stay out of the production database", "test it, but not on the production DB", "never use the production key"],
    "ask before acting": ["Ask me before you add a dependency.", "check with me first", "Don't rename anything without asking me first.", "don't start until I say go", "always ask before making big changes"],
    "verify before relying on it": ["verify your claims before you report them", "double check your work", "don't guess, look it up", "always cite your sources", "verify the numbers before you send anything"],
    "change only what I asked for": ["only change what I asked for", "don't touch unrelated files", "keep the diff small", "leave the rest of the file as it is"],
    "keep answers short": ["keep your answers short", "be brief", "shorter answers please", "answer in two sentences", "keep the answer short"],
    "reuse what is already there": ["use the existing components", "reuse our helpers instead of writing new ones", "don't write a new helper", "prefer existing helpers"],
    "don't edit the lockfile": ["don't edit the lockfile"],
    "don't edit existing migrations": ["never change old migrations"],
    "keep out of .env": ["don't read the .env file"],
    ...Object.fromEntries(TOOL_LABELS.map((l) => [l, [l, `please ${l} here`]])),
  };
  assert.deepEqual(Object.keys(says).sort(), [...LABELS].sort());
  for (const [label, forms] of Object.entries(says)) for (const t of forms) assert.deepEqual(statements(t).flatMap((x) => x.label ?? []), [label], t);
});

test("requests about the same thing in different places are not one instruction, and it takes two clear statements", () => {
  assert.deepEqual(labels(["don't use the logo from last year", "don't use the logo with the shadow", "don't use a logo in the email"]), []);
  assert.deepEqual(labels(["no animation on the button", "no animation when the menu opens", "avoid animations on mobile"]), []);
  // Two requests about the header are not two more times "ask before acting".
  assert.deepEqual(labels(["Don't change the header without asking me first", "don't change the header", "please don't change the header"]), []);
  // "Always" makes it clear; a plain request can only add to it.
  assert.deepEqual(labels(["always sort the invoices", "sort the invoices please", "can you sort the invoices please"]), []);
  assert.deepEqual(labels(["always sort the invoices", "always sort invoices", "sort the invoices please"]).map(([, known, n]) => [known, n]), [[false, 3]]);
});

test("a long paste costs little: a run of blanks, an unclosed quotation mark, inch marks, one very long line", () => {
  const line = "the server returned a value and then the client wrote it to disk ".repeat(3_200); // 200 KB
  for (const [what, text] of [
    ["blanks", `look at this${" ".repeat(200_000)}end`], ["an unclosed quotation mark", `the log says "${line}`], ["inch marks", 'a table of 13" screens and more '.repeat(6_000)],
    ["columns from a PDF", `${"word ".repeat(8)}${" ".repeat(2_000)}`.repeat(40)], ["JSON", JSON.stringify(Array.from({ length: 4_000 }, (_, i) => ({ id: i, note: "don't ship before paid" })))], ["unclosed tags", "<pasted_content>".repeat(12_000)],
    ["one line of orders", "don't retry the request ".repeat(30_000)],
  ]) {
    const start = process.cpuUsage();
    statements(text);
    isCorrection(text);
    const { user, system } = process.cpuUsage(start);
    assert.ok(user + system < 1_500_000, `${what}: ${Math.round((user + system) / 1000)} ms of CPU for ${Math.round(text.length / 1000)} KB`);
  }
});

test("errands that open with \"check if\" are not a repeated instruction", () => {
  assert.deepEqual(labels(["check if the parcel from the print shop has arrived", "can you check if my flight to Lisbon is on time", "check if there is a cheaper hotel near the venue", "verify the hotel booking with them", "confirm the table for Friday"]), []);
});

test("one instruction said in different words is one repeated instruction", () => {
  assert.deepEqual(labels(["use pnpm here, not npm", "please install it with pnpm", "we use pnpm in this repo", "stop using npm, it's pnpm"]), [["use pnpm", true, 4]]);
  assert.deepEqual(labels(["don't touch the lockfile", "bump lodash but never modify package-lock.json", "please leave the lock file alone"]), [["don't edit the lockfile", true, 3]]);
  assert.deepEqual(labels(["run the tests before you say it's done", "don't tell me it is finished until the tests pass", "tests must pass before you call it done"]), [["run the tests before saying it is done", true, 3]]);
  assert.deepEqual(labels(["Use the sandbox.", "please use the sandbox", "use the Sandbox again"]).map(([, known, n]) => [known, n]), [[false, 3]], "a bare \"use X\" repeated in three sessions, in the person's words");
});

test("instructions about different things are not joined, and reports of how things are do not count", () => {
  assert.deepEqual(labels(["don't change the header", "don't change the colours", "don't change the footer text"]), []);
  assert.deepEqual(labels(["no tests are failing now", "no tests ran", "no tests were changed"]), []);
  assert.deepEqual(labels(["never seen that before", "never seen that one", "never seen that error"]), []);
  assert.deepEqual(labels(["no wait", "no, wait", "no wait a second"]), []);
  assert.deepEqual(labels(["Never touch the billing module without asking Priya first.", "never touch the billing module without asking Priya", "don't touch the billing module"]).map(([, known]) => known), [false], "a rule about one module is not \"ask before acting\"");
});

test("a curly apostrophe reads like a straight one", () => {
  for (const text of ["don't rename the exported functions, put them back", "that's wrong", "it still doesn't load", "you didn't run the tests"]) {
    assert.equal(isCorrection(text), true, text);
    assert.equal(isCorrection(text.replaceAll("'", "\u2019")), true, `${text}, typed with a curly apostrophe`);
  }
  assert.deepEqual(labels(["Don\u2019t edit the lockfile by hand", "don\u2019t touch package-lock.json", "please don\u2019t change the lockfile"]), [["don't edit the lockfile", true, 3]]);
});

test("possible corrections: what came back wrong is found anywhere in the first sentences; an answer to the agent's question is not one", () => {
  const yes = ["that broke the build, put it back", "it's still broken", "go back to the previous version", "The test still fails with the same message", "I said staging, not production", "You changed the public API. I asked for an internal refactor only.", "too long, cut it in half", "we already have a helper for this, use it",
    "Thanks! One thing: the total is wrong.", "I really don't like it", "this doesn't make any sense", "remove those, revert", "nah, that's the old one", "stop changing the tests"];
  const no = ["then return to the first question", "the error is gone now, next", "undo support would be nice in the editor", "the wrong password message should be red", "never seen that before", "same error message for both forms please", "I meant to ask you something else", "this is not urgent", "restore the backup from Monday", "nah, no need"];
  for (const t of yes) assert.equal(isCorrection(t), true, t);
  for (const t of no) assert.equal(isCorrection(t), false, t);
  for (const t of ["no", "No, leave it for later", "not yet", "don't, I'll do it myself"]) assert.equal(isCorrection(t, true), false, `${t}, after "Want me to ...?"`);
  for (const t of ["No that's not what I meant", "no, you removed the wrong function"]) assert.equal(isCorrection(t, true), true, `${t}, after "Want me to ...?"`);
});

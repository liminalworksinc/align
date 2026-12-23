// Human-voice hygiene (engine/human-voice.ts, PLAN PR 6 task 1). Pure functions only: no database, no child process,
// no network. Every repo, mission, person, path, term and payload in this file is SYNTHETIC (example.test addresses,
// /synthetic/... folders, the sampleuser and otheruser accounts, the terms "Synthetic Codename" and "Example Corp",
// and planted secrets assembled at run time by v3-corpus/planted.ts).
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { termMatcher } from "../../src/supervision/engine/text-checks.ts";
import {
  finalCheck, harnessLabel, homeRelative, humanVoice, INTERNAL_TERMS, maskRecipient, plainAgentText, repoRelative, stripControls,
  type HygieneOptions, type UpdateAudience,
} from "../../src/supervision/engine/human-voice.ts";
import { plantedCorpus } from "./v3-corpus/planted.ts";

const AUDIENCES: readonly UpdateAudience[] = ["cofounder", "team", "pr", "jira"];
const opts = (over: Partial<HygieneOptions> = {}): HygieneOptions => ({
  audience: "cofounder", home: "/Users/sampleuser", platform: "darwin", stripTerms: [], blocked: null, redactBlocked: false, ...over,
});

// One sample per INTERNAL_TERMS entry, in the same order.
const HEX40 = "0123456789abcdef0123456789abcdef01234567";
const SAMPLES = [
  "workstream_id", "workstreams", "workstream", "exec_spans", "exec_events", "span_id", "session_id", "mission_id", "schema_version",
  "capture_tier", "stopContinue", "pre_tool", "post_tool", "align-d", "HandoffPacketV1", "source_verified", "agent_reported", "MCP",
  "1b4e28ba-2fa1-11d2-883f-0016d3cca427", HEX40, "ms_0123456789abcdef", "abc1234",
];

test("INTERNAL_TERMS: one sample per entry, and only the hash and id entries are kept, for pr and jira", () => {
  assert.equal(SAMPLES.length, INTERNAL_TERMS.length);
  INTERNAL_TERMS.forEach((t, i) => {
    assert.notEqual(SAMPLES[i].search(t.match), -1, `sample ${SAMPLES[i]} matches entry ${i}`);
    if (t.keepFor) assert.deepEqual([...t.keepFor].sort(), ["jira", "pr"], `entry ${i} keeps for pr and jira only`);
  });
  const kept = INTERNAL_TERMS.map((t, i) => (t.keepFor ? SAMPLES[i] : null)).filter(Boolean);
  assert.deepEqual(kept, [HEX40, "ms_0123456789abcdef", "abc1234"]);
});

for (const audience of AUDIENCES) {
  test(`humanVoice and finalCheck over every INTERNAL_TERMS entry for --for ${audience}`, () => {
    const o = opts({ audience });
    INTERNAL_TERMS.forEach((t, i) => {
      const raw = `See ${SAMPLES[i]} now.`;
      const keep = !!t.keepFor?.includes(audience);
      const out = humanVoice(raw, o);
      if (keep) {
        assert.equal(out.text, raw, `${audience} keeps ${SAMPLES[i]}`);
        assert.equal(out.counts.internal, 0);
        assert.deepEqual(finalCheck(raw, o), [], `${audience}: a kept ${SAMPLES[i]} is not a violation`);
      } else {
        assert.ok(!out.text.includes(SAMPLES[i]), `${audience} drops ${SAMPLES[i]}: ${out.text}`);
        assert.equal(out.counts.internal, 1);
        assert.deepEqual(finalCheck(raw, o), ["internal term"], `${audience}: ${SAMPLES[i]} left in is a violation`);
        assert.deepEqual(finalCheck(out.text, o), [], `${audience}: the cleaned text passes (${out.text})`);
      }
    });
  });
}

test("internal terms read as plain words, and a removed id leaves no doubled space and no word left hanging", () => {
  const out = humanVoice("The align-d service wrote exec_spans for workstream relay@main (ms_0123456789abcdef) at abc1234 .", opts());
  assert.equal(out.text, "Align's background service wrote work records for folder relay@main.");
  // "the" before it and "service" or "daemon" after it are part of the one phrase.
  assert.equal(humanVoice("The align-d service restarted twice.", opts()).text, "Align's background service restarted twice.");
  assert.equal(humanVoice("Then the align-d daemon restarted.", opts()).text, "Then Align's background service restarted.");
  assert.equal(humanVoice("align-d restarted.", opts()).text, "Align's background service restarted.");
  // A removed id at the end of a sentence takes the preposition before it along; one inside a sentence does not.
  assert.equal(humanVoice("Landed in abc1234.", opts()).text, "Landed.");
  assert.equal(humanVoice("Tests passed at abc1234, then landed.", opts()).text, "Tests passed, then landed.");
  assert.equal(humanVoice("Shipped for SampleCo.", opts({ stripTerms: ["SampleCo"] })).text, "Shipped.");
  // A NUL in the input is removed in step 1, so it never counts as a removal.
  assert.equal(humanVoice("Look at\u0000.", opts()).text, "Look at.");
  // The pr audience keeps ids, so nothing is removed there.
  assert.equal(humanVoice("Landed in abc1234.", opts({ audience: "pr" })).text, "Landed in abc1234.");
  assert.equal(humanVoice("Use the MCP server, not MCP.", opts()).text, "Use the tool server, not tool server.");
  // `workstream` never matches inside `workstream_id`, and a 40-hex hash is never cut to a short id.
  assert.equal(humanVoice("workstream_id", opts()).text, "folder and branch");
  assert.equal(humanVoice(`commit ${HEX40} landed`, opts()).text, "commit landed");
});

test("maskRecipient keeps the first letter of each address and leaves scp remotes alone", () => {
  assert.equal(maskRecipient("person@example.test"), "p***@example.test");
  assert.equal(maskRecipient("to person@example.test and other.person+tag@mail.example.test"), "to p***@example.test and o***@mail.example.test");
  assert.equal(maskRecipient("git@github.example.test:org/repo"), "git@github.example.test:org/repo");
  assert.equal(maskRecipient("#general"), "#general");
});

test("stripControls removes an OSC 52 clipboard write, bidi overrides, U+2028, C0 and C1 controls; keeps tabs and newlines", () => {
  assert.equal(stripControls("a\x1b]52;c;c3ludGhldGlj\x07b"), "ab");
  assert.equal(stripControls("left\u202eright"), "leftright");
  assert.equal(stripControls("one\u2028two"), "one\ntwo");
  assert.equal(stripControls("\x1b[31mred\x1b[0m\x00\x9b\u2066x\u2069\ttab\nline"), "redx\ttab\nline");
  const out = humanVoice("a\x1b]52;c;c3ludGhldGlj\x07b \u202eend", opts());
  assert.equal(out.text, "ab end");
  assert.ok(out.counts.controls > 0);
});

test("harnessLabel names the six harnesses as people say them, and an unknown id as plain characters", () => {
  assert.deepEqual(
    ["claude-code", "codex", "antigravity", "cursor", "gemini-cli", "opencode"].map(harnessLabel),
    ["Claude Code", "Codex", "Antigravity", "Cursor", "Gemini CLI", "OpenCode"],
  );
  assert.equal(harnessLabel("synthetic harness!"), "syntheticharness");
});

test("homeRelative on darwin, linux, win32 and WSL", () => {
  assert.equal(homeRelative("/Users/sampleuser/repo/a.ts", "/Users/sampleuser", "darwin"), "~/repo/a.ts");
  assert.equal(homeRelative("see /users/SampleUser/x.", "/Users/sampleuser", "darwin"), "see ~/x.");
  assert.equal(homeRelative("/home/sampleuser/a and /home/sampleuser", "/home/sampleuser", "linux"), "~/a and ~");
  assert.equal(homeRelative("/home/SampleUser/a", "/home/sampleuser", "linux"), "/home/SampleUser/a", "linux paths keep their case");
  assert.equal(homeRelative("/home/sampleuser2/a", "/home/sampleuser", "linux"), "/home/sampleuser2/a", "a longer name is another folder");
  assert.equal(homeRelative("C:\\Users\\sampleuser\\repo\\a.ts", "C:\\Users\\sampleuser", "win32"), "~\\repo\\a.ts");
  assert.equal(homeRelative("c:/users/SAMPLEUSER/x", "C:\\Users\\sampleuser", "win32"), "~/x");
  assert.equal(homeRelative('{"p":"C:\\\\Users\\\\sampleuser\\\\a"}', "C:\\Users\\sampleuser", "win32"), '{"p":"~\\\\a"}');
  assert.equal(homeRelative("/mnt/c/Users/sampleuser/repo/a.ts", "/mnt/c/Users/sampleuser", "linux"), "~/repo/a.ts");
  assert.equal(homeRelative("/Users/sampleuser/a", null, "darwin"), "/Users/sampleuser/a");
  assert.equal(homeRelative("/a/b", "/", "linux"), "/a/b", "a root folder is never a home");
});

test("repoRelative: inside, outside, the root itself, a sibling with the same prefix, win32 case and drives", () => {
  assert.equal(repoRelative("/synthetic/relay-refactor/src/a.ts", "/synthetic/relay-refactor", "linux"), "src/a.ts");
  assert.equal(repoRelative("/synthetic/elsewhere/a.ts", "/synthetic/relay-refactor", "linux"), null);
  assert.equal(repoRelative("/synthetic/relay-refactor", "/synthetic/relay-refactor", "linux"), null);
  assert.equal(repoRelative("/synthetic/relay-refactor-old/a.ts", "/synthetic/relay-refactor", "darwin"), null);
  assert.equal(repoRelative("C:\\Users\\sampleuser\\repo\\src\\a.ts", "C:\\Users\\sampleuser\\repo", "win32"), "src\\a.ts");
  assert.equal(repoRelative("c:\\users\\sampleuser\\REPO\\src\\a.ts", "C:\\Users\\sampleuser\\repo", "win32"), "src\\a.ts");
  assert.equal(repoRelative("D:\\repo\\a.ts", "C:\\Users\\sampleuser\\repo", "win32"), null);
  assert.equal(repoRelative("src/a.ts", "/synthetic/relay-refactor", "linux"), "src/a.ts");
  assert.equal(repoRelative("../a.ts", "/synthetic/relay-refactor", "linux"), null);
  assert.equal(repoRelative("/synthetic/relay-refactor/a.ts", null, "linux"), null);
});

test("dashes: a spaced em dash becomes a comma, an en dash range becomes a hyphen", () => {
  const out = humanVoice("Relay retries \u2014 now bounded. Pages 3\u20135.", opts());
  assert.equal(out.text, "Relay retries, now bounded. Pages 3-5.");
  assert.equal(out.counts.dashes, 2);
  assert.deepEqual(finalCheck("a \u2014 b", opts()), ["em dash"]);
  assert.deepEqual(finalCheck("3\u20135", opts()), ["en dash"]);
});

test("strip_terms from updates.json are removed as whole words, any case, accents or spacing", () => {
  const o = opts({ stripTerms: ["Synthetic Codename"] });
  assert.equal(humanVoice("The Synthetic Codename rollout is done.", o).text, "The rollout is done.");
  assert.equal(humanVoice("synthetic-codename, SYNTHETIC  CODENAME and Synth\u00e9tic Code\u00adname.", o).text, ", and.");
  assert.equal(humanVoice("SyntheticCodenameX stays.", o).text, "SyntheticCodenameX stays.");
  assert.deepEqual(finalCheck("The Synthetic Codename rollout.", o), ["internal term"]);
  assert.equal(humanVoice("The Synthetic Codename rollout.", o).counts.internal, 1);
});

test("paths: the person's home becomes ~ and any other person's home becomes <local path>, on every platform", () => {
  const darwin = humanVoice("Edited /Users/sampleuser/repo/a.ts and /Users/otheruser/x/b.ts.", opts());
  assert.equal(darwin.text, "Edited ~/repo/a.ts and <local path>.");
  assert.equal(darwin.counts.paths, 2);
  const linux = humanVoice("Read /home/otheruser/notes.txt", opts({ home: "/home/sampleuser", platform: "linux" }));
  assert.equal(linux.text, "Read <local path>");
  const win = humanVoice("Edited C:\\Users\\sampleuser\\repo\\src\\a.ts and C:\\Users\\otheruser\\b.ts", opts({ home: "C:\\Users\\sampleuser", platform: "win32" }));
  assert.equal(win.text, "Edited ~\\repo\\src\\a.ts and <local path>");
  const wsl = humanVoice("Copied /mnt/c/Users/otheruser/a.txt", opts({ home: "/home/sampleuser", platform: "linux" }));
  assert.equal(wsl.text, "Copied <local path>");
  for (const raw of ["/Users/otheruser/x", "C:\\Users\\otheruser\\x", "/mnt/c/Users/otheruser/x", "/home/otheruser/x"]) {
    assert.deepEqual(finalCheck(raw, opts()), ["absolute home path"], raw);
    assert.deepEqual(finalCheck(humanVoice(raw, opts()).text, opts()), [], raw);
  }
});

test("secrets are redacted after email addresses are masked, so an address keeps its meaning", () => {
  const planted = plantedCorpus().find((c) => c.id.startsWith("anthropic-"))!;
  const out = humanVoice(`Sent to person@example.test with ${planted.fragment} attached.`, opts());
  assert.ok(out.text.includes("p***@example.test"), out.text);
  for (const s of planted.secrets) assert.ok(!out.text.includes(s), "the planted secret is gone");
  assert.ok(out.counts.secrets >= 1);
  assert.deepEqual(finalCheck(`key ${planted.fragment}`, opts()), ["secret"]);
  assert.deepEqual(finalCheck(out.text, opts()), []);
});

test("blocked terms: reported (matched terms only) and left in place, or replaced by [removed] with --redact-blocked", () => {
  const blocked = termMatcher(["Example Corp", "Other Synthetic Term"]);
  const raw = "Shipped the relay for example  corp today.";
  const out = humanVoice(raw, opts({ blocked }));
  assert.deepEqual(out.blocked, ["Example Corp"]);
  assert.equal(out.text, raw);
  assert.deepEqual(finalCheck(out.text, opts({ blocked })), ["blocked term"]);
  const red = humanVoice(raw, opts({ blocked, redactBlocked: true }));
  assert.equal(red.text, "Shipped the relay for [removed] today.");
  assert.deepEqual(red.blocked, ["Example Corp"]);
  assert.deepEqual(finalCheck(red.text, opts({ blocked })), []);
});

test("finalCheck names each kind of violation once, in a fixed order, and never quotes the text", () => {
  const blocked = termMatcher(["Example Corp"]);
  const planted = plantedCorpus().find((c) => c.id.startsWith("anthropic-"))!;
  const raw = `Example Corp \u2014 3\u20135 exec_spans /Users/otheruser/a ${planted.fragment} \x1b[31m`;
  const v = finalCheck(raw, opts({ blocked }));
  assert.deepEqual(v, ["em dash", "en dash", "internal term", "blocked term", "absolute home path", "secret", "control character"]);
  assert.ok(!v.join(" ").includes("Example Corp"));
  assert.deepEqual(finalCheck("Relay retries are bounded; npm test passed.", opts({ blocked })), []);
});

test("plainAgentText: links and images keep their words, HTML and escapes go, emoji go, secrets are scrubbed, text is clipped", () => {
  const planted = plantedCorpus().find((c) => c.id.startsWith("anthropic-"))!;
  const t = plainAgentText(`Done \u2705 see [the notes](https://example.test/x) ![chart](https://example.test/c.png) <b>bold</b> \x1b[31m${planted.fragment}\n\nnext`, 400);
  assert.ok(!t.includes("]("), t);
  assert.ok(!t.includes("\x1b"));
  assert.ok(!t.includes("<b>"));
  assert.ok(!/\p{Extended_Pictographic}/u.test(t));
  for (const s of planted.secrets) assert.ok(!t.includes(s));
  assert.ok(t.startsWith("Done see the notes chart bold"), t);
  assert.ok(!t.includes("\n"));
  const long = plainAgentText("word ".repeat(100), 20);
  assert.ok(long.length <= 20 && long.endsWith("..."), long);
  assert.equal(plainAgentText("[a [b]](https://example.test)", 100).includes("]("), false);
});

test("humanVoice is deterministic and idempotent on its own output", () => {
  const o = opts({ stripTerms: ["Synthetic Codename"], blocked: termMatcher(["Example Corp"]), redactBlocked: true });
  const raw = "Synthetic Codename for Example Corp \u2014 /Users/otheruser/a at abc1234, person@example.test.";
  const a = humanVoice(raw, o);
  const b = humanVoice(raw, o);
  assert.deepEqual(a, b);
  assert.equal(humanVoice(a.text, o).text, a.text);
  assert.deepEqual(finalCheck(a.text, o), []);
});

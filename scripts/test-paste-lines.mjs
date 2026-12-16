#!/usr/bin/env node
// The Apps tab's terminal lines (lib/paste-lines.ts) run in sh, bash and zsh (each one installed here): only the URL
// reaches `claude` and `codex` (stubs that record their arguments), nothing a request controls runs as shell, and the
// lines write no file (no hooks, no settings, no AGENTS.md). Hostile strings go through shq() in every shell and come
// back byte for byte. No server.
// Usage: node scripts/test-paste-lines.mjs   (from the implementation directory)
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  AGENT_RELEASE,
  AGENT_REPO,
  agentInstallLine,
  agentTarball,
  antigravityLine,
  claudeCodeLine,
  codexLine,
  cursorLine,
  cursorMcpJson,
  geminiCliLine,
  harnessSetupSnippets,
  HOSTED_ORIGIN,
  mergeSessionLists,
  opencodeLine,
  resolveSessionHonesty,
  safeMcpUrl,
  shq,
  unmeteredSessionsNote,
} from "../lib/paste-lines.ts";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${String(detail).slice(0, 400)}`}`);
}

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/zsh"].filter((s) => existsSync(s));
const URL = "http://127.0.0.1:3331/api/mcp";
const HOSTILE = [
  `Acme"; touch PWNED_dq; echo "`,
  "$(touch PWNED_sub)",
  "`touch PWNED_bt`",
  "'; touch PWNED_sq; '",
  "Robert'); touch PWNED_paren #",
  "x\ntouch PWNED_nl\n",
  "!! !$ ${IFS} $HOME \\ %s %n %%",
  "‮maN‬ ​; touch PWNED_bidi",
  "A".repeat(500) + "; touch PWNED_long",
  "",
];

function sandbox() {
  const root = mkdtempSync(path.join(tmpdir(), "align-paste-"));
  const bin = path.join(root, "bin");
  const work = path.join(root, "work");
  mkdirSync(bin);
  mkdirSync(work);
  for (const name of ["codex", "claude", "align", "gemini"]) {
    const f = path.join(bin, name);
    // Each call appends its arguments, one per line, then a separator, outside the work folder.
    writeFileSync(f, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${bin}/${name}.args"\necho --- >> "${bin}/${name}.args"\n`);
    chmodSync(f, 0o755);
  }
  return { root, bin, work };
}

function run(shell, line, box) {
  const env = { PATH: `${box.bin}:${process.env.PATH}`, HOME: box.root, CODEX_HOME: path.join(box.root, ".codex"), LANG: "C.UTF-8" };
  const args = shell.endsWith("zsh") ? ["-f", "-c", line] : ["-c", line];
  return execFileSync(shell, args, { cwd: box.work, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

/** Every file under dir, recursively. */
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const pwned = (box) => walk(box.root).filter((f) => /PWNED/.test(path.basename(f)));
const argsOf = (box, name) => {
  const f = path.join(box.bin, `${name}.args`);
  return existsSync(f) ? readFileSync(f, "utf8").split("---\n").filter(Boolean).map((c) => c.replace(/\n$/, "").split("\n")) : [];
};

// ---- URLs ----
for (const good of [URL, "https://align-test.fly.dev/api/mcp", "http://[::1]:3000/api/mcp", "http://localhost:3000/api/mcp", "http://invalid.invalid/api/mcp"]) {
  const origin = good.slice(0, -"/api/mcp".length);
  const allSix = [claudeCodeLine(good), codexLine(good), antigravityLine(good), cursorLine(good), geminiCliLine(good), opencodeLine(good)];
  check(
    `a URL Align makes is accepted, single-quoted with no double quotes in all 6 harness lines: ${good}`,
    safeMcpUrl(good) === good &&
      claudeCodeLine(good) === `claude mcp add --transport http --scope user align '${good}'; claude mcp login align` &&
      codexLine(good) === `codex mcp add align --url '${good}'` &&
      antigravityLine(good) === `align install --antigravity && align login --server '${origin}'` &&
      cursorLine(good) === `align install --cursor && align login --server '${origin}'` &&
      geminiCliLine(good) === `gemini mcp add --transport http align '${good}'` &&
      opencodeLine(good) === `align install --opencode && align login --server '${origin}'` &&
      JSON.parse(cursorMcpJson(good) ?? "{}")?.mcpServers?.align?.url === good &&
      allSix.every((line) => typeof line === "string" && !line.includes('"')),
    JSON.stringify(allSix),
  );
}
for (const bad of [
  "https://a.example/api/mcp'; touch PWNED; '",
  "https://a.example/api/mcp$(touch PWNED)",
  "https://a.example/api/mcp`id`",
  "https://a.example/api/mcp\ntouch PWNED",
  "https://a.example/api/mcp; touch PWNED",
  "https://a.example/other",
  "javascript:alert(1)//api/mcp",
  "https://user:pw@a.example/api/mcp",
  "http://127.0.0.1:3100;touch${IFS}x/api/mcp",
])
  check(
    `a URL Align couldn't have made shows no command for any of the 6 harnesses: ${JSON.stringify(bad)}`,
    safeMcpUrl(bad) === null &&
      codexLine(bad) === null &&
      claudeCodeLine(bad) === null &&
      antigravityLine(bad) === null &&
      cursorLine(bad) === null &&
      cursorMcpJson(bad) === null &&
      geminiCliLine(bad) === null &&
      opencodeLine(bad) === null,
  );

const snippets = harnessSetupSnippets(URL);
check(
  "harnessSetupSnippets returns all 6 harnesses with Claude Code and Codex first",
  snippets.length === 6 &&
    JSON.stringify(snippets.map((s) => s.id)) === JSON.stringify(["claude-code", "codex", "antigravity", "cursor", "gemini-cli", "opencode"]) &&
    snippets.every((s) => typeof s.line === "string" && !s.line.includes('"')),
  JSON.stringify(snippets),
);

// ---- the Apps tab passes only the URL; the builders take nothing else ----
const view = readFileSync(path.join(process.cwd(), "app/app/w/[ws]/apps/view.tsx"), "utf8")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");
const calls = view.match(/harnessSetupSnippets\([^)]*\)/g) ?? [];
check(
  "the Apps tab calls harnessSetupSnippets once with only the URL; each line builder takes one parameter; no workspace or company name reaches them",
  codexLine.length === 1 &&
    claudeCodeLine.length === 1 &&
    antigravityLine.length === 1 &&
    cursorLine.length === 1 &&
    geminiCliLine.length === 1 &&
    opencodeLine.length === 1 &&
    calls.length === 1 &&
    calls[0] === "harnessSetupSnippets(apps.data.url)" &&
    !/company/i.test(view),
  calls.join(" "),
);
check(
  "the Apps tab includes the Enforcement by connection type panel without extra tables, em dashes, or forbidden words",
  view.includes('title="Enforcement by connection type"') &&
    view.includes("data-enforcement-panel") &&
    view.includes("web_search") &&
    view.includes("Spend not metered locally") &&
    (view.match(/<thead\b/g) ?? []).length === 1 &&
    !/\u2014/.test(view) &&
    !/\b(working|stuck|blocked|diverged)\b/i.test(view) &&
    !/current plan|delivery receipt/i.test(view),
);
// The align CLI line (LIM-2504). The switch: no release is set in the committed file, so there is no line and the
// Apps tab keeps its current step 3 text (PR 68's, byte for byte) with no step 4: never a link that 404s. With a
// release: a pinned, versioned URL (never `latest`) and a sha256 check before npm installs the file. Plain `align
// login` on the hosted server, `--server '<origin>'` anywhere else, nothing for a URL Align couldn't have made.
const BYTES = "pretend tarball bytes\n";
const REL = { version: "0.2.0", sha256: createHash("sha256").update(BYTES).digest("hex") };
const PINNED = `${AGENT_REPO}/releases/download/agent-v0.2.0/liminal-align-agent-0.2.0.tgz`;
// Without a release, step 4 ("Check that it worked") ends with this pointer to the align CLI; with one, step 5 shows the line.
const NO_RELEASE_CLI = `For goal context inside Claude Code and Codex sessions, install the align CLI (<code className="font-mono text-[13px]">align login</code>, <code className="font-mono text-[13px]">align install</code>).`;
// The no-administrator install (first-time tester report: `npm install -g` failed with EACCES): into ~/.local, then
// align by its full path.
const LOCAL = `npm install --global --prefix "$HOME/.local" ./liminal-align-agent-0.2.0.tgz && "$HOME/.local/bin/align" install && "$HOME/.local/bin/align" login`;
// The published release (https://github.com/liminalworksinc/align/releases/tag/agent-v0.3.0): its asset's
// sha256 as checked against the downloaded asset and its build attestation.
const PUBLISHED = { version: "0.3.0", sha256: "8e82c5c4b773fd19f8fc7f7a1869c35734d9b0a5451ff537fb54d9ea3ac33294" };
const PUBLISHED_LOCAL = `npm install --global --prefix "$HOME/.local" ./liminal-align-agent-0.3.0.tgz && "$HOME/.local/bin/align" install && "$HOME/.local/bin/align" login`;
const portableVerify = (sha, file) => `echo '${sha}  ${file}' | { if command -v sha256sum >/dev/null 2>&1; then sha256sum -c -; else shasum -a 256 -c -; fi; }`;
check(
  "the align CLI switch names the published release agent-v0.3.0: the Apps tab line pins its URL and checksum and installs into ~/.local (no administrator rights); the view says what the approval page asks and how to check it worked, points at the align CLI when there is no line, and shows step 5 only with one",
  JSON.stringify(AGENT_RELEASE) === JSON.stringify(PUBLISHED) &&
    agentInstallLine(URL) === `curl -fsSLO ${AGENT_REPO}/releases/download/agent-v0.3.0/liminal-align-agent-0.3.0.tgz && ${portableVerify(PUBLISHED.sha256, "liminal-align-agent-0.3.0.tgz")} && ${PUBLISHED_LOCAL} --server 'http://127.0.0.1:3331'` &&
    agentInstallLine(`${HOSTED_ORIGIN}/api/mcp`)?.endsWith(`&& "$HOME/.local/bin/align" install && "$HOME/.local/bin/align" login`) === true &&
    !/ -g |sudo/.test(agentInstallLine(URL) ?? "sudo") &&
    agentInstallLine(URL, null) === null &&
    view.includes("press <strong>Allow access</strong> (Claude Code also asks to add evidence links") && view.includes('<Step n={4} title="Check that it worked">') && view.includes("Use align to list my goals.") && view.includes("Last read the goals") &&
    view.includes(`{agentInstallLine(apps.data.url) === null && (\n                    <p className="mt-2 text-[14px] text-(--text-2)">\n                      ${NO_RELEASE_CLI}`) &&
    view.includes("{agentInstallLine(apps.data.url) !== null && (\n                  <Step n={5}") &&
    !/git clone|npm ci/.test(view),
);
const rel = agentInstallLine(URL, REL);
check(
  "with a release: the pinned versioned URL, a portable sha256 check that runs before npm, npm installs the checked file, and never `latest`",
  rel === `curl -fsSLO ${PINNED} && ${portableVerify(REL.sha256, "liminal-align-agent-0.2.0.tgz")} && ${LOCAL} --server 'http://127.0.0.1:3331'` &&
    !/latest/.test(rel) && agentTarball(REL)?.url === PINNED,
  rel,
);
check(
  "a release that isn't well formed (version or sha256) gives no line, so the view falls back to the current step 3 text",
  [{ version: "0.2", sha256: REL.sha256 }, { version: "0.2.0;x", sha256: REL.sha256 }, { version: "0.2.0", sha256: "abc" }, { version: "0.2.0", sha256: REL.sha256.toUpperCase() }].every((r) => agentInstallLine(URL, r) === null),
);
check(
  "with a release on the hosted server the line ends with a plain align login; a bad URL gives no line",
  agentInstallLine(`${HOSTED_ORIGIN}/api/mcp`, REL)?.endsWith(`&& "$HOME/.local/bin/align" install && "$HOME/.local/bin/align" login`) === true && agentInstallLine("http://evil.test/api/mcp; touch x", REL) === null,
);
check(
  "the 6 harness lines carry no hooks files, settings files, redirections, or inline scripts",
  ![claudeCodeLine(URL), codexLine(URL), antigravityLine(URL), cursorLine(URL), geminiCliLine(URL), opencodeLine(URL)].some((l) => /AGENTS|hooks|settings|node -e|printf|>>/.test(l ?? "")),
  claudeCodeLine(URL),
);

// ---- Honest enforcement, bypass disclosure, and unmetered spend helpers ----
{
  const claudeLegacy = resolveSessionHonesty({ harness: "claude-code" });
  const codexLegacy = resolveSessionHonesty({ harness: "codex" });
  const cursorLegacy = resolveSessionHonesty({ harness: "cursor" });
  const agyAlias = resolveSessionHonesty({ harness: "agy" });
  const geminiAlias = resolveSessionHonesty({ harness: "gemini" });
  const advisory = resolveSessionHonesty({ harness: "claude-code", enforcement_tier: "advisory_hooks", metering_fidelity: "exact_tokens" });
  const mcpOnly = resolveSessionHonesty({ harness: "cursor", enforcement_tier: "mcp_read_only", metering_fidelity: "none" });
  const jsonBypass = resolveSessionHonesty({ harness: "codex", enforcement_tier: "hard_fail_closed", bypasses_pre_tool_json: '["web_search","code_interpreter"]' });
  const badJsonBypass = resolveSessionHonesty({ harness: "codex", enforcement_tier: "hard_fail_closed", bypasses_pre_tool_json: "{not-json" });
  const explicitEmptyBypass = resolveSessionHonesty({ harness: "codex", enforcement_tier: "hard_fail_closed", bypasses_pre_tool: [] });
  const unknownLegacy = resolveSessionHonesty({ harness: "unknown-tool" });

  check(
    "resolveSessionHonesty maps enforcement tiers to crisp honest labels and stop capability",
    claudeLegacy.enforcementLabel === "Tool gate active" &&
      claudeLegacy.canHardStop === true &&
      advisory.enforcementLabel === "Context only" &&
      advisory.canHardStop === false &&
      mcpOnly.enforcementLabel === "Read-only MCP" &&
      mcpOnly.canHardStop === false &&
      agyAlias.harness === "antigravity" &&
      agyAlias.enforcementLabel === "Tool gate active" &&
      geminiAlias.harness === "gemini-cli" &&
      geminiAlias.enforcementLabel === "Tool gate active" &&
      unknownLegacy.enforcementLabel === null &&
      unknownLegacy.spendUnmeteredLocally === false,
    JSON.stringify({ claudeLegacy, advisory, mcpOnly, unknownLegacy }),
  );
  check(
    "resolveSessionHonesty discloses Codex web_search caveat and handles array, JSON string, malformed JSON, and explicit empty bypass lists safely",
    codexLegacy.bypassesPreTool.includes("web_search") &&
      /web_search/.test(codexLegacy.hostedToolCaveat ?? "") &&
      JSON.stringify(jsonBypass.bypassesPreTool) === JSON.stringify(["web_search", "code_interpreter"]) &&
      badJsonBypass.hostedToolCaveat === null &&
      explicitEmptyBypass.hostedToolCaveat === null &&
      claudeLegacy.hostedToolCaveat === null,
    JSON.stringify({ codexLegacy, jsonBypass, badJsonBypass, explicitEmptyBypass }),
  );
  check(
    "resolveSessionHonesty flags partial_unmetered and none as Spend not metered locally (never $0.00)",
    cursorLegacy.spendUnmeteredLocally === true &&
      cursorLegacy.meteringLabel === "Spend not metered locally" &&
      mcpOnly.spendUnmeteredLocally === true &&
      mcpOnly.meteringLabel === "Spend not metered locally" &&
      claudeLegacy.spendUnmeteredLocally === false &&
      claudeLegacy.meteringLabel === null,
    JSON.stringify({ cursorLegacy, mcpOnly, claudeLegacy }),
  );
  const merged = mergeSessionLists(
    [{ session_key: "s1", harness: "cursor", metering_fidelity: "partial_unmetered" }, { session_key: "s2", harness: "claude-code" }],
    [{ session_key: "s1", harness: "cursor" }, { session_key: "s3", harness: "codex" }],
  );
  check(
    "mergeSessionLists deduplicates mine + all and unmeteredSessionsNote produces truthful footnotes only when unmetered sessions exist",
    merged.length === 3 &&
      unmeteredSessionsNote([{ harness: "claude-code" }, { harness: "codex" }]) === null &&
      unmeteredSessionsNote(merged) === "Spend totals exclude 1 Cursor session (spend not metered locally)." &&
      unmeteredSessionsNote([{ harness: "cursor" }, { harness: "cursor" }]) === "Spend totals exclude 2 Cursor sessions (spend not metered locally)." &&
      unmeteredSessionsNote([{ harness: "cursor" }, { harness: "gemini-cli", metering_fidelity: "none" }]) ===
        "Spend totals exclude 2 sessions whose spend is not metered locally (Cursor, Gemini CLI).",
    JSON.stringify({ mergedCount: merged.length, note: unmeteredSessionsNote(merged) }),
  );
}

// ---- in every shell: each of the 5 harness lines runs twice, only the URL/origin reaches its stub, nothing else runs or is written ----
for (const shell of SHELLS) {
  const box = sandbox();
  try {
    const origin = URL.slice(0, -"/api/mcp".length);
    for (let i = 0; i < 2; i++) {
      run(shell, claudeCodeLine(URL), box);
      run(shell, codexLine(URL), box);
      run(shell, antigravityLine(URL), box);
      run(shell, cursorLine(URL), box);
      run(shell, geminiCliLine(URL), box);
      run(shell, opencodeLine(URL), box);
    }
    const cl = argsOf(box, "claude");
    const cx = argsOf(box, "codex");
    const al = argsOf(box, "align");
    const gm = argsOf(box, "gemini");
    const written = walk(box.root).filter((f) => !f.startsWith(box.bin + path.sep));
    check(
      `${path.basename(shell)}: all 6 harness lines pass only expected single-quoted URL/origin args to claude, codex, align, and gemini stubs twice; no file is written`,
      pwned(box).length === 0 &&
        written.length === 0 &&
        cl.length === 4 &&
        [0, 2].every((i) => JSON.stringify(cl[i]) === JSON.stringify(["mcp", "add", "--transport", "http", "--scope", "user", "align", URL]) && JSON.stringify(cl[i + 1]) === JSON.stringify(["mcp", "login", "align"])) &&
        cx.length === 2 &&
        cx.every((c) => JSON.stringify(c) === JSON.stringify(["mcp", "add", "align", "--url", URL])) &&
        al.length === 12 &&
        [0, 6].every(
          (i) =>
            JSON.stringify(al[i]) === JSON.stringify(["install", "--antigravity"]) &&
            JSON.stringify(al[i + 1]) === JSON.stringify(["login", "--server", origin]) &&
            JSON.stringify(al[i + 2]) === JSON.stringify(["install", "--cursor"]) &&
            JSON.stringify(al[i + 3]) === JSON.stringify(["login", "--server", origin]) &&
            JSON.stringify(al[i + 4]) === JSON.stringify(["install", "--opencode"]) &&
            JSON.stringify(al[i + 5]) === JSON.stringify(["login", "--server", origin]),
        ) &&
        gm.length === 2 &&
        gm.every((g) => JSON.stringify(g) === JSON.stringify(["mcp", "add", "--transport", "http", "align", URL])),
      `written=${JSON.stringify(written)} claude=${JSON.stringify(cl)} codex=${JSON.stringify(cx)} align=${JSON.stringify(al)} gemini=${JSON.stringify(gm)}`,
    );
    // shq: hostile strings come back exactly, and nothing runs.
    const wrong = HOSTILE.filter((h) => run(shell, `printf '%s' ${shq(h)}`, box) !== h);
    check(`${path.basename(shell)}: shq() keeps ${HOSTILE.length} hostile strings whole (quotes, $(), backticks, newlines, !, bidi) and runs none of them`, wrong.length === 0 && pwned(box).length === 0, JSON.stringify(wrong));
  } catch (e) {
    check(`${path.basename(shell)} lines ran`, false, e.stderr?.toString() || e.message);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
}
// ---- the release line in every shell: curl, npm and align are stubs; shasum is the real one ----
for (const shell of SHELLS) {
  for (const [label, sha, expectInstall] of [["matching checksum", REL.sha256, true], ["tampered tarball (checksum differs)", createHash("sha256").update("other bytes").digest("hex"), false]]) {
    const box = sandbox();
    try {
      // npm records its arguments and, as a real install into --prefix does, puts an align stub in <prefix>/bin; align
      // is never on PATH, so the line must call it by its full path under $HOME/.local.
      const alignStub = `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${box.bin}/align.args"\necho --- >> "${box.bin}/align.args"\n`;
      writeFileSync(
        path.join(box.bin, "npm"),
        `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${box.bin}/npm.args"\necho --- >> "${box.bin}/npm.args"\nmkdir -p "$HOME/.local/bin"\nprintf '%s' ${shq(alignStub)} > "$HOME/.local/bin/align"\nchmod 755 "$HOME/.local/bin/align"\n`,
      );
      chmodSync(path.join(box.bin, "npm"), 0o755);
      // curl -fsSLO <url>: writes the URL's last segment into the current folder.
      writeFileSync(path.join(box.bin, "curl"), `#!/bin/sh\nfor a in "$@"; do u="$a"; done\nprintf '%s' ${shq(BYTES)} > "\${u##*/}"\n`);
      chmodSync(path.join(box.bin, "curl"), 0o755);
      const line = agentInstallLine(URL, { version: "0.2.0", sha256: sha });
      let failedLine = false;
      try {
        run(shell, line, box);
      } catch {
        failedLine = true;
      }
      const npm = argsOf(box, "npm");
      const al = argsOf(box, "align");
      check(
        `${path.basename(shell)}: release line with a ${label}: ${expectInstall ? "npm installs ./liminal-align-agent-0.2.0.tgz into $HOME/.local (no administrator rights), then $HOME/.local/bin/align install and login --server" : "the line stops at shasum; npm and align never run"}`,
        expectInstall
          ? !failedLine && JSON.stringify(npm) === JSON.stringify([["install", "--global", "--prefix", path.join(box.root, ".local"), "./liminal-align-agent-0.2.0.tgz"]]) && JSON.stringify(al) === JSON.stringify([["install"], ["login", "--server", "http://127.0.0.1:3331"]])
          : failedLine && npm.length === 0 && al.length === 0,
        `failed=${failedLine} npm=${JSON.stringify(npm)} align=${JSON.stringify(al)}`,
      );
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  }
}
check(`at least sh and bash were tried (${SHELLS.join(", ")})`, SHELLS.length >= 2, SHELLS.join(","));

console.log(`\ntest-paste-lines: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

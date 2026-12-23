import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cmdAsk, parseAskArgs, prepareLocalHandoffBundle } from "../../src/commands/ask.ts";
import { UsageError } from "../../src/commands/common.ts";
import type { Ctx } from "../../src/context.ts";
import { v3Command } from "../../src/supervision/v3/cli.ts";
import { readExactBlob, recordTransfer } from "../../src/supervision/v3/receipts.ts";
import {
  buildShareCardFromDb,
  formatBranchShareCard,
  formatKeyFingerprint,
  formatShareCard,
  inferProviderLabel,
} from "../../src/supervision/v3/share-card.ts";
import { openV3Store } from "../../src/supervision/v3/store.ts";
import { ensureApprovalKey, openRelay, turnOn } from "../../src/supervision/v3/relay.ts";
import { FakeRelayServer } from "./v3-support/relay-server.ts";
import { makeStack, stopStacks, storedBlobs } from "./v3-support/stack.ts";
import { VERSION } from "../../src/version.ts";

after(stopStacks);

const DIGEST_A = createHash("sha256").update("clean-payload-a").digest("hex");
const DIGEST_B = createHash("sha256").update("clean-payload-b").digest("hex");
const KEY_FP = "8a1f920b73c41e5566778899aabb4d2c";

test("formatShareCard produces clean copy-ready Markdown with zero em dashes", () => {
  const card = formatShareCard({
    transfer: {
      ts: Date.UTC(2026, 11, 7, 14, 55, 0),
      direction: "to_provider",
      destination: "https://api.anthropic.com/v1/messages",
      model: "claude-sonnet-4-5",
      bytes: 14280,
      sha256: DIGEST_A,
      redactions: 2,
      outcome: "sent",
      costMicros: 42_000,
    },
    action: "change",
    sandboxTier: "sealed_container",
    approvalAssurance: "touch-id",
    keyFingerprint: KEY_FP,
    undoable: true,
  });

  assert.match(card, /^<!-- align-receipt:v1 -->/);
  assert.match(card, /\*\*Align Safety Receipt\*\* \| Verified locally/);
  assert.match(card, /Sealed no-network container/);
  assert.match(card, /Touch ID \(Secure Enclave\) \(`key: 8a1f\.\.\.4d2c`\)/);
  assert.match(card, /2 secrets redacted locally/);
  assert.match(card, new RegExp(`SHA-256 \`${DIGEST_A.slice(0, 8)}\\.\\.\\.${DIGEST_A.slice(-4)}\``));
  assert.match(card, /Anthropic \/ `claude-sonnet-4-5` \(14,280 bytes, \$0\.04\)/);
  assert.match(card, /undoable via `align undo`/);
  assert.match(card, new RegExp(`\`${DIGEST_A}\``));
  assert.equal(card.includes("\u2014"), false, "must never contain an em dash");
  assert.equal(card.includes("\u2013"), false, "must never contain an en dash");
});

test("formatShareCard reflects honest non-conflated assurance and sandbox tiers", () => {
  const worktreeCard = formatShareCard({
    transfer: {
      ts: Date.UTC(2026, 11, 7, 15, 0, 0),
      direction: "to_provider",
      destination: "http://127.0.0.1:11434/v1/chat/completions",
      model: "qwen2.5-coder:32b",
      bytes: 2048,
      sha256: DIGEST_B,
      redactions: 0,
      outcome: "sent",
      costMicros: 0,
    },
    action: "review",
    sandboxTier: "patch_worktree",
    approvalAssurance: "software-key",
    keyFingerprint: KEY_FP,
  });

  assert.match(worktreeCard, /Isolated git worktree \(zero-Docker\)/);
  assert.match(worktreeCard, /Software key \(TTY confirmation\)/);
  assert.doesNotMatch(worktreeCard, /Touch ID/);
  assert.match(worktreeCard, /Local \/ `qwen2\.5-coder:32b` \(2,048 bytes, \$0\.00 \(local\)\)/);

  const passkeyCard = formatShareCard({
    transfer: {
      ts: Date.UTC(2026, 11, 7, 15, 5, 0),
      direction: "to_provider",
      destination: "https://api.openai.com/v1/responses",
      model: "gpt-5.4",
      bytes: 512,
      sha256: DIGEST_A,
      redactions: 1,
      outcome: "sent",
      costMicros: null,
    },
    action: "review",
    sandboxTier: "none",
    approvalAssurance: "passkey",
  });

  assert.match(passkeyCard, /Passkey \(WebAuthn UV\)/);
  assert.match(passkeyCard, /1 secret redacted locally/);
  assert.match(passkeyCard, /unmetered/);
});

test("formatShareCard strips secrets, local paths, emails, and injection from all untrusted fields", () => {
  const fakeSecret = "sk-proj-abc1234567890SECRETTOKENVALUE9999";
  const fakeGhToken = "ghp_1234567890abcdefghijklmnopQRSTUV";
  const fakeAwsKey = "AKIAIOSFODNN7EXAMPLE";
  const fakeLocalPath = path.posix.join("/", "Users", "devperson", "private-monorepo", "src", "auth.ts");
  const fakeWinPath = ["C:", "Users", "devperson", "secrets", ".env"].join("\\");
  const fakeEmail = "alice@secretcorp.internal";

  const card = formatShareCard({
    transfer: {
      ts: Date.UTC(2026, 11, 7, 15, 10, 0),
      direction: "to_provider",
      destination: `https://user:${fakeSecret}@example.com/path?token=${fakeGhToken}`,
      model: `${fakeLocalPath} ${fakeAwsKey}`,
      bytes: 4096,
      sha256: DIGEST_A,
      redactions: 3,
      outcome: "sent",
      costMicros: 1500,
    },
    providerLabel: `Provider ${fakeEmail} \u2014 ${fakeWinPath}`,
    keyFingerprint: fakeSecret,
    action: "review",
    sandboxTier: "patch_worktree",
    approvalAssurance: "touch-id",
  });

  for (const forbidden of [
    fakeSecret,
    fakeGhToken,
    fakeAwsKey,
    fakeLocalPath,
    fakeWinPath,
    fakeEmail,
    path.posix.join("/", "Users", ""),
    ["C:", "Users", ""].join("\\"),
    "\u2014",
  ]) {
    assert.equal(card.includes(forbidden), false, `card leaked forbidden token: ${forbidden}`);
  }
  assert.match(card, /`unspecified`/);
  assert.equal(formatKeyFingerprint(fakeSecret), null);
  assert.equal(inferProviderLabel(`file://${fakeLocalPath}`), "External provider");
});

test("formatBranchShareCard aggregates multiple transfers and sanitizes branch names", () => {
  const dirtyBranch = formatBranchShareCard(
    [
      {
        transfer: {
          ts: Date.UTC(2026, 11, 7, 15, 0, 0),
          direction: "to_provider",
          destination: "https://api.anthropic.com/v1/messages",
          model: "claude-sonnet-4-5",
          bytes: 1000,
          sha256: DIGEST_A,
          redactions: 1,
          outcome: "sent",
          costMicros: 20_000,
        },
        action: "review",
        sandboxTier: "patch_worktree",
        approvalAssurance: "touch-id",
        keyFingerprint: KEY_FP,
      },
      {
        transfer: {
          ts: Date.UTC(2026, 11, 7, 15, 2, 0),
          direction: "to_provider",
          destination: "https://api.openai.com/v1/responses",
          model: "gpt-5.4",
          bytes: 2500,
          sha256: DIGEST_B,
          redactions: 2,
          outcome: "sent",
          costMicros: 30_000,
        },
        action: "change",
        sandboxTier: "sealed_container",
        approvalAssurance: "touch-id",
        keyFingerprint: KEY_FP,
      },
    ],
    { branchName: path.posix.join("/", "Users", "alice", "secret-branch") },
  );

  assert.match(dirtyBranch, /2 transfers \| 3,500 bytes \| 3 secrets redacted locally \| \$0\.05/);
  assert.match(dirtyBranch, /Anthropic, OpenAI/);
  assert.equal(dirtyBranch.includes(path.posix.join("/", "Users", "")), false);
  assert.equal(dirtyBranch.includes("\u2014"), false);
});

test("buildShareCardFromDb reads only metadata and never leaks blob contents or repo paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-share-card-"));
  try {
    const db = openV3Store(tmp);
    try {
      const secretSource = "const API_KEY = 'sk-proj-TOPSECRET999999999';\nexport function secretLogin() { return 42; }\n";
      const secretBytes = Buffer.from(secretSource, "utf8");
      const sha = createHash("sha256").update(secretBytes).digest("hex");

      db.prepare("INSERT INTO v3_enrollment(device_id, public_key, enrolled_at) VALUES (?, ?, ?)").run(
        KEY_FP,
        "A".repeat(88),
        Date.UTC(2026, 11, 1),
      );
      db.prepare(
        `INSERT INTO v3_conversations(id, rule_id, repo_id, harness, session, kind, opened_at, expires_at, last_at, turns, max_turns, state, history)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "conv_1",
        "rule_1",
        "repo_1",
        "claude-code",
        "sess_1",
        "change",
        Date.UTC(2026, 11, 7, 14, 0, 0),
        Date.UTC(2026, 11, 7, 15, 0, 0),
        Date.UTC(2026, 11, 7, 14, 5, 0),
        1,
        10,
        "open",
        JSON.stringify([{ role: "user", text: "TOP SECRET PROMPT NEVER LEAK", sha256: sha }]),
      );
      const fakeRepoRoot = path.posix.join("/", "Users", "alice", "private-company", "payments");
      db.prepare(
        `INSERT INTO v3_undo(id, repo_root, conversation_id, created_at, files, reverse_blob, state)
         VALUES (?, ?, ?, ?, ?, ?, 'applied')`,
      ).run(
        "undo_1",
        fakeRepoRoot,
        "conv_1",
        Date.UTC(2026, 11, 7, 14, 5, 0),
        JSON.stringify(["src/payments.ts"]),
        sha,
      );

      recordTransfer(
        db,
        tmp,
        {
          grantId: "grant_1",
          ruleId: "rule_1",
          conversationId: "conv_1",
          turn: 1,
          step: 1,
          direction: "to_provider",
          destination: "https://api.anthropic.com/v1/messages",
          model: "claude-sonnet-4-5",
          redactions: 4,
          outcome: "sent",
          inputTokens: 1200,
          outputTokens: 350,
          costMicros: 12_500,
        },
        secretBytes,
        Date.UTC(2026, 11, 7, 14, 5, 0),
      );

      const card = buildShareCardFromDb(db, { sha256Prefix: sha.slice(0, 8) });
      assert.ok(card, "expected share card from DB");
      assert.match(card, /4 secrets redacted locally/);
      assert.match(card, /8a1f\.\.\.4d2c/);
      assert.match(card, /undoable via `align undo`/);
      assert.match(card, new RegExp(sha));

      // Strict zero-code, zero-prompt, zero-local-path assertions.
      for (const leaked of [
        "secretLogin",
        "sk-proj-TOPSECRET999999999",
        "TOP SECRET PROMPT",
        path.posix.join("/", "Users", "alice"),
        "private-company",
        "src/payments.ts",
      ]) {
        assert.equal(card.includes(leaked), false, `DB share card leaked: ${leaked}`);
      }
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("`align ask --files a b` is refused with the form that takes both files, so no file is dropped unnoticed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "align-ask-files-"));
  try {
    for (const name of ["a.ts", "b.ts", "$(touch c).ts", "LICENSE"]) fs.writeFileSync(path.join(dir, name), "export {};\n");
    fs.mkdirSync(path.join(dir, "docs"));
    const parse = (...rest: string[]) => parseAskArgs(["bo@example.invalid", "--cwd", dir, ...rest]);
    const named = (err: unknown): boolean => err instanceof UsageError &&
      /^"b\.ts" is a file, and it was given without --files, .* give each file its own flag: --files a\.ts --files b\.ts\. /.test(err.message);
    assert.throws(() => parse("--files", "a.ts", "b.ts", "Please review both"), named);
    assert.throws(() => parse("--files", "a.ts", "Please review both", "b.ts"), named);
    assert.throws(() => parse("--files", "a.ts", "b.ts", "$(touch c).ts", "Please review all"), /: --files a\.ts --files b\.ts --files '\$\(touch c\)\.ts'\. /, "every one of them, quoted for a shell");
    assert.throws(() => parse("Please", "review", "a.ts"), /To only name it in the summary, put the whole summary in quotes and write more than the name\./);
    assert.throws(() => parse("--files", "a.ts", "LICENSE"), /"LICENSE" is a file, and it was given without --files/);
    assert.throws(() => parse("--files", "a.ts", "docs", "Please review"), /"docs" is a folder, .* A folder cannot be attached\. Give each file in it its own --files\. /);
    for (const typo of ["bb.ts", "src/b", ".env"]) {
      assert.throws(() => parse("--files", "a.ts", typo, "Please review"), (err: unknown) => err instanceof UsageError &&
        err.message.startsWith(`"${typo}" looks like a file, but there is none with that name here, and it was given without --files, `));
    }
    assert.throws(() => parse("--files", "a.ts", ""), /Provide a short summary/);

    const both = parse("--files", "a.ts", "--files", "b.ts", "Please review both");
    assert.deepEqual([both.files, both.summary], [["a.ts", "b.ts"], "Please review both"]);
    assert.equal(parse("--files", "a.ts", "Compare it with b.ts").summary, "Compare it with b.ts", "a quoted summary may name a file");
    assert.equal(parse("Please", "review", "docs").summary, "Please review docs", "words without quotes still make a summary");
    assert.equal(parse("Please", "try", "Node.js").summary, "Please try Node.js", "nobody asked to attach a file");
    assert.equal(parse("--files", "a.ts", "Please", "review", "v1.2.").summary, "Please review v1.2.");
    assert.equal(parse("--message", "LICENSE").summary, "LICENSE", "a message of one word may be the name of a file");
    assert.equal(parse("--message", "\u3042".repeat(200)).summary.length, 200, "a summary that is too long for a file name is still a summary");
    assert.throws(() => parse("x".repeat(300)), /Summary must be at most 200 characters\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cmdAsk waits for the sender's approval, then stores the redacted blob locally and sends metadata only", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-ask-cmd-"));
  try {
    const alignHome = path.join(tmp, "home");
    const stack = await makeStack(tmp);
    const v3Dir = stack.home;
    const server = new FakeRelayServer(() => Date.now());
    server.addUser("u_ann", "Ann Lee", "ann@example.invalid");
    server.addWorkspace("ws_test123", "Acme", ["u_ann"]);
    server.addDevice("d_ann", "u_ann", ["ws_test123"]);
    const relay = openRelay(stack.rt, server.wire("d_ann"), { server: "https://align.test", workspaces: () => [{ id: "ws_test123", name: "Acme" }] });
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(alignHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    // Seed minimal cached workspace metadata (`me.json`) for resolveWorkspace.
    fs.writeFileSync(
      path.join(alignHome, "me.json"),
      JSON.stringify({
        fetched_at: new Date().toISOString(),
        workspaces: [{ id: "ws_test123", name: "Acme", role: "member", teams: [] }],
      }),
    );

    const rawSecret = "ghp_99887766554433221100aabbccddeeffGGHH";
    fs.writeFileSync(path.join(repoDir, "auth.ts"), `export const token = "${rawSecret}";\nexport const ok = true;\n`);

    const parsed = parseAskArgs(["@bob@acme.com", "--change", "--files", "auth.ts", "--cwd", repoDir, "add rate limit"]);
    assert.equal(parsed.recipientEmail, "bob@acme.com");
    assert.equal(parsed.action, "change");

    const bundle = prepareLocalHandoffBundle(parsed);
    assert.ok(bundle.redactions >= 1, "expected secret to be redacted locally");
    assert.equal(bundle.payloadBytes.toString("utf8").includes(rawSecret), false, "redacted bundle must not contain raw secret");

    const sentPayloads: Record<string, unknown>[] = [];
    const lines: string[] = [];
    const fakeCtx = { home: alignHome, log: () => undefined } as unknown as Ctx;

    const argv = ["bob@acme.com", "--change", "--files", "auth.ts", "--cwd", repoDir, "add rate limit"];
    // Nothing is stored, recorded or sent until the person says yes: no key, no registered key, a closed window, a pause.
    const refusedAsk = async (why: RegExp) => {
      await assert.rejects(cmdAsk(fakeCtx, argv, { relay, postInvite: async () => assert.fail("nothing is sent without approval") }), why);
      assert.equal(storedBlobs(v3Dir).length, 0);
      assert.equal((stack.rt.db.prepare("SELECT COUNT(*) AS n FROM v3_outbox").get() as { n: number }).n, 0);
    };
    await refusedAsk(/approval key is not registered/);
    const asked = await turnOn(relay);
    assert.ok(!asked.registered);
    server.browser("u_ann").confirmKey(asked.code);
    await ensureApprovalKey(relay);
    stack.helper.script("cancel");
    await refusedAsk(/./);
    stack.helper.script("always");
    await refusedAsk(/./);
    assert.deepEqual([...stack.helper.calls.at(-1)!.choices], ["once"]);

    const created = await cmdAsk(
      fakeCtx,
      ["bob@acme.com", "--change", "--files", "auth.ts", "--cwd", repoDir, "add rate limit"],
      {
        now: () => Date.UTC(2026, 11, 7, 16, 0, 0),
        relay,
        writeOut: (line) => lines.push(line),
        postInvite: async (_wsId, payload) => {
          sentPayloads.push(payload);
          return {
            status: 201,
            serverOrigin: "https://app.align.dev",
            json: {
              id: "hi_test1",
              invite_id: "inv_test1",
              workspace_id: payload.workspace_id,
              correlation_id: payload.correlation_id,
              action: payload.action,
              summary: payload.summary,
              payload_digest: payload.payload_digest,
              payload_bytes: payload.payload_bytes,
              expires_at: payload.expires_at,
              created_at: Date.UTC(2026, 11, 7, 16, 0, 0),
              token: "T".repeat(43),
              path: `/app/h/${"T".repeat(43)}`,
            },
          };
        },
      },
    );

    assert.equal(sentPayloads.length, 1);
    const wire = sentPayloads[0]!;
    // Zero code bytes sent on the wire!
    assert.equal("payload" in wire, false);
    assert.equal("content" in wire, false);
    assert.equal("files" in wire, false);
    assert.equal(JSON.stringify(wire).includes(rawSecret), false);
    assert.equal(JSON.stringify(wire).includes("export const ok"), false);
    assert.equal(wire.payload_digest, bundle.payloadDigest);
    assert.equal(wire.payload_bytes, bundle.payloadBytes.byteLength);

    // Exact redacted blob stored locally under <v3Dir>/blobs/<sha256>.
    const stored = readExactBlob(v3Dir, created.payload_digest);
    assert.ok(stored, "expected redacted blob to be stored locally");
    assert.equal(stored.equals(bundle.payloadBytes), true);

    // Matching v3_outbox + v3_relay_out row written keyed by correlation_id for automatic daemon upload.
    const checkDb = openV3Store(v3Dir);
    try {
      const outRow = checkDb.prepare("SELECT id, workspace, recipient, sha256, byte_length, state FROM v3_outbox WHERE id = ?").get(created.correlation_id) as Record<string, unknown> | undefined;
      assert.ok(outRow, "expected v3_outbox row keyed by correlation_id");
      assert.equal(outRow.workspace, "ws_test123");
      assert.equal(outRow.recipient, "invite:bob@acme.com");
      assert.equal(outRow.sha256, created.payload_digest);
      assert.equal(outRow.byte_length, created.payload_bytes);
      assert.equal(outRow.state, "pending_consent");
      const relayOut = checkDb.prepare("SELECT rule_id, harness, recipient_label FROM v3_relay_out WHERE id = ?").get(created.correlation_id) as Record<string, unknown> | undefined;
      assert.ok(relayOut, "expected v3_relay_out row keyed by correlation_id");
      assert.notEqual(relayOut.rule_id, "browser", "the upload goes out under the approval, not as if a browser had allowed it");
      assert.ok((wire.signed as { signature: string }).signature);
      assert.match(stack.helper.calls.at(-1)!.statement, /^You may send requests to bob@acme\.com, by invite link/);
      assert.equal(relayOut.recipient_label, "bob@acme.com");
    } finally {
      checkDb.close();
    }

    // Path safety: deny-listed .env, binary files, and intermediate directory symlinks escaping cwd are rejected.
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=123\n");
    assert.throws(() => prepareLocalHandoffBundle({ action: "review", summary: "check", files: [".env"], cwd: repoDir }), /secrets by convention/);
    fs.writeFileSync(path.join(repoDir, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    assert.throws(() => prepareLocalHandoffBundle({ action: "review", summary: "check", files: ["image.bin"], cwd: repoDir }), /Binary files/);
    const outsideDir = path.join(tmp, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "escape.txt"), "outside\n");
    fs.symlinkSync(outsideDir, path.join(repoDir, "linked-dir"));
    assert.throws(() => prepareLocalHandoffBundle({ action: "review", summary: "check", files: ["linked-dir/escape.txt"], cwd: repoDir }), /inside the current folder/);

    // Names the approval window could not show as one plain line are refused. Ordinary non-English names are not.
    fs.mkdirSync(path.join(repoDir, "two\nlines"));
    for (const name of ["a.ts\nb.ts", "a\tb.ts", "a\u202eb.ts", "a\u2028b.ts", "two\nlines/plain.ts"]) {
      fs.writeFileSync(path.join(repoDir, name), "x\n");
      assert.throws(() => prepareLocalHandoffBundle({ action: "review", summary: "check", files: [name], cwd: repoDir }),
        (error: Error) => /hidden character/.test(error.message) && !/[\n\t\u2028\u202e]/.test(error.message), JSON.stringify(name));
    }
    fs.writeFileSync(path.join(repoDir, "r\u00e9sum\u00e9 notes.md"), "x\n");
    assert.equal(prepareLocalHandoffBundle({ action: "review", summary: "check", files: ["r\u00e9sum\u00e9 notes.md"], cwd: repoDir }).fileCount, 1);

    const rendered = lines.join("\n");
    assert.match(rendered, /https:\/\/app\.align\.dev\/app\/h\/T{43}/);
    assert.equal(rendered.includes("\u2014"), false);
    // `align handoff` is the mission handoff now: align ask's own messages call its result a shareable link.
    assert.match(rendered, /^Shareable link ready\. The Align server has the summary now, and anyone who has the link can read it\. The files stay/);
    assert.doesNotMatch(rendered, /handoff/i);
    const big = "relay notes line\n".repeat(20_000);
    fs.writeFileSync(path.join(repoDir, "big.log"), big);
    assert.throws(() => prepareLocalHandoffBundle({ action: "review", summary: "check", files: ["big.log"], cwd: repoDir }), (err: Error) =>
      /^File exceeds the maximum size for a shared link \(\d+ bytes\): big\.log$/.test(err.message) && !/handoff/i.test(err.message));
    const half = big.slice(0, Math.floor(big.length * 0.6));
    fs.writeFileSync(path.join(repoDir, "part-a.log"), half);
    fs.writeFileSync(path.join(repoDir, "part-b.log"), half);
    assert.throws(() => prepareLocalHandoffBundle({ action: "review", summary: "check", files: ["part-a.log", "part-b.log"], cwd: repoDir }), (err: Error) =>
      /^The redacted files and summary for the link must be between 1 and \d+ bytes/.test(err.message) && !/handoff/i.test(err.message));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI `align sent --share-card [sha256]` and `--branch` emit zero-code PR safety cards", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-cli-share-card-"));
  try {
    const supHome = path.join(tmp, "sup");
    const v3Dir = path.join(supHome, "v3");
    const db = openV3Store(v3Dir);
    let shaA = "";
    let shaB = "";
    try {
      const secretPayloadA = Buffer.from("const secretA = 'sk-proj-NEVERLEAK111111111';\n", "utf8");
      const secretPayloadB = Buffer.from("const secretB = 'ghp_NEVERLEAK222222222222222222222222';\n", "utf8");
      shaA = createHash("sha256").update(secretPayloadA).digest("hex");
      shaB = createHash("sha256").update(secretPayloadB).digest("hex");

      db.prepare("INSERT INTO v3_enrollment(device_id, public_key, enrolled_at) VALUES (?, ?, ?)").run(
        KEY_FP,
        "A".repeat(88),
        Date.UTC(2026, 11, 1),
      );
      recordTransfer(
        db,
        v3Dir,
        {
          grantId: "g1",
          ruleId: "r1",
          conversationId: "c1",
          turn: 1,
          step: 1,
          direction: "to_provider",
          destination: "https://api.anthropic.com/v1/messages",
          model: "claude-sonnet-4-5",
          redactions: 2,
          outcome: "sent",
          inputTokens: 800,
          outputTokens: 200,
          costMicros: 15_000,
        },
        secretPayloadA,
        Date.UTC(2026, 11, 7, 14, 0, 0),
      );
      recordTransfer(
        db,
        v3Dir,
        {
          grantId: "g2",
          ruleId: "r1",
          conversationId: "c2",
          turn: 1,
          step: 1,
          direction: "to_provider",
          destination: "https://api.openai.com/v1/responses",
          model: "gpt-5.4",
          redactions: 1,
          outcome: "sent",
          inputTokens: 600,
          outputTokens: 150,
          costMicros: 10_000,
        },
        secretPayloadB,
        Date.UTC(2026, 11, 7, 14, 10, 0),
      );
    } finally {
      db.close();
    }

    const env = { ...process.env, ALIGN_HOME: supHome };
    const runV3 = async (...args: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await v3Command(args, env, {
        out: (t) => stdout.push(t),
        err: (t) => stderr.push(t),
      });
      return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    };

    // Latest transfer card (no sha256 prefix).
    const latest = await runV3("sent", "--share-card");
    assert.equal(latest.code, 0, latest.stderr);
    assert.match(latest.stdout, /^<!-- align-receipt:v1 -->/);
    assert.match(latest.stdout, new RegExp(shaB));
    assert.equal(latest.stdout.includes("NEVERLEAK"), false);
    assert.equal(latest.stdout.includes("\u2014"), false);

    // Specific transfer by sha256 prefix.
    const byPrefix = await runV3("sent", "--share-card", shaA.slice(0, 8));
    assert.equal(byPrefix.code, 0, byPrefix.stderr);
    assert.match(byPrefix.stdout, new RegExp(shaA));
    assert.match(byPrefix.stdout, /2 secrets redacted locally/);
    assert.match(byPrefix.stdout, /Anthropic \/ `claude-sonnet-4-5`/);

    // Branch summary card.
    const branch = await runV3("sent", "--share-card", "--branch", "feat/rate-limit");
    assert.equal(branch.code, 0, branch.stderr);
    assert.match(branch.stdout, /Branch `feat\/rate-limit`/);
    assert.match(branch.stdout, /2 transfers/);
    assert.match(branch.stdout, /3 secrets redacted locally/);

    // JSON wrapper output.
    const asJson = await runV3("sent", "--share-card", shaA.slice(0, 8), "--json");
    assert.equal(asJson.code, 0, asJson.stderr);
    const parsedJson = JSON.parse(asJson.stdout) as { markdown: string };
    assert.match(parsedJson.markdown, /^<!-- align-receipt:v1 -->/);

    // Non-matching prefix exits 1.
    const missing = await runV3("sent", "--share-card", "deadbeef");
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /No transfer matches sha256 prefix/);

    // Mutually exclusive --show and --share-card exits 2.
    const conflict = await runV3("sent", "--share-card", "--show", shaA);
    assert.equal(conflict.code, 2);
    assert.match(conflict.stderr, /either --show or --share-card/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("top-level CLI wires `align ask`, lists `ask` and `--share-card` in help, and reports synced version", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-cli-top-"));
  try {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli.ts");
    const env = {
      ...process.env,
      HOME: tmp,
      ALIGN_HOME: path.join(tmp, ".align"),
      ALIGN_SUPERVISION_HOME: path.join(tmp, ".align-local"),
    };
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 15_000 });

    const ver = run("--version");
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(ver.stdout.trim(), VERSION);
    assert.equal(VERSION, JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);

    const help = run("--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /align ask <email>/);
    assert.match(help.stdout, /align sent --share-card/);
    assert.equal(help.stdout.includes("\u2014"), false);

    const askHelp = run("ask", "--help");
    assert.equal(askHelp.status, 0, askHelp.stderr);
    assert.match(askHelp.stdout, /align ask <email>.* \[--files <path> --files <path>\.\.\.\] <summary>/);
    assert.match(askHelp.stdout, /\/app\/h\/<token>/);

    // Top-level `align ask` with invalid args hits cmdAsk usage error (exit 2), not "unknown command".
    const badAsk = run("ask", "not-an-email");
    assert.equal(badAsk.status, 2);
    assert.match(badAsk.stderr, /Usage: align ask <email>/);
    assert.doesNotMatch(badAsk.stderr, /unknown command/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

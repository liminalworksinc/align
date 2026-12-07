import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cmdAsk, parseAskArgs, prepareLocalHandoffBundle } from "../../src/commands/ask.ts";
import type { Ctx } from "../../src/context.ts";
import { readExactBlob, recordTransfer } from "../../src/supervision/v3/receipts.ts";
import {
  buildShareCardFromDb,
  formatBranchShareCard,
  formatKeyFingerprint,
  formatShareCard,
  inferProviderLabel,
} from "../../src/supervision/v3/share-card.ts";
import { openV3Store } from "../../src/supervision/v3/store.ts";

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

test("cmdAsk redacts files locally, stores blob locally, and sends metadata only", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "align-ask-cmd-"));
  try {
    const alignHome = path.join(tmp, "home");
    const v3Dir = path.join(tmp, "v3");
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

    const created = await cmdAsk(
      fakeCtx,
      ["bob@acme.com", "--change", "--files", "auth.ts", "--cwd", repoDir, "add rate limit"],
      {
        now: () => Date.UTC(2026, 11, 7, 16, 0, 0),
        v3Dir,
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

    const rendered = lines.join("\n");
    assert.match(rendered, /0 bytes uploaded yet/);
    assert.match(rendered, /https:\/\/app\.align\.dev\/app\/h\/T{43}/);
    assert.equal(rendered.includes("\u2014"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

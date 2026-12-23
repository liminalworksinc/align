// `align ask`: makes a link to a review, a change or a message for one person (/app/h/<token>).
//
// Builds a local redacted bundle, hashes it with SHA-256, stores the exact redacted bytes locally under
// <v3Home>/blobs/<sha256>, and posts the summary, the kind, the size and the hash to
// POST /api/v2/v3/relay/handoff-invites. The summary is readable by anyone who has the link, and for a request with no
// files it is all the text there is. The background service uploads the bundle once the recipient accepts, so the
// person at this computer approves the invite first. Until they do, nothing is stored and nothing about it is sent.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { api, loadCredentials } from "../api.ts";
import type { Ctx } from "../context.ts";
import { loadMe, resolveWorkspace } from "../goals.ts";
import { supervisionEnv } from "../supervision/cli.ts";
import { redactForEgress } from "../supervision/v3/redact.ts";
import { storeExactBlob } from "../supervision/v3/receipts.ts";
import { openPairedRelay, readRelayLink } from "../supervision/v3/relay-host.ts";
import { shellWord } from "../supervision/v3/relay.ts";
import type { Relay } from "../supervision/v3/relay.ts";
import { approveInvite } from "../supervision/v3/relay/invites.ts";
import { createRuntime } from "../supervision/v3/runtime.ts";
import { v3Home } from "../supervision/v3/config.ts";
import { isBinary, isDenyListed } from "../supervision/v3/snapshot.ts";
import { ensureRelayTables, v3Tx } from "../supervision/v3/store.ts";
import { V3Refusal } from "../supervision/v3/types.ts";
import type { SignedDecision } from "../supervision/v3/types.ts";
import { needLogin, out, unknownWorkspace, UsageError } from "./common.ts";

export type HandoffInviteAction = "review" | "change" | "message";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_SUMMARY_CHARS = 200;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_HOURS = 72;
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

export interface ParsedAskArgs {
  readonly recipientEmail: string;
  readonly action: HandoffInviteAction;
  readonly summary: string;
  readonly workspace?: string;
  readonly files: readonly string[];
  readonly hours: number;
  readonly cwd: string;
  readonly json: boolean;
}

export interface LocalPreparedHandoff {
  readonly payloadBytes: Buffer;
  readonly payloadDigest: string;
  readonly redactedSummary: string;
  readonly redactions: number;
  readonly fileCount: number;
  readonly files: readonly string[];
}

export interface HandoffInviteCreated {
  readonly id: string;
  readonly invite_id: string;
  readonly workspace_id: string;
  readonly correlation_id: string;
  readonly action: HandoffInviteAction;
  readonly summary: string;
  readonly payload_digest: string;
  readonly payload_bytes: number;
  readonly expires_at: number;
  readonly created_at: number;
  readonly token: string;
  readonly path: string;
}

export interface AskCommandDeps {
  readonly now?: () => number;
  /** The relay of this computer, for tests. */
  readonly relay?: Relay;
  readonly writeOut?: (line: string) => void;
  readonly postInvite?: (
    workspaceId: string,
    payload: {
      workspace_id: string;
      recipient_email: string;
      action: HandoffInviteAction;
      summary: string;
      payload_digest: string;
      payload_bytes: number;
      expires_at: number;
      correlation_id: string;
      signed: SignedDecision;
    },
  ) => Promise<{ status: number; json: unknown; serverOrigin?: string }>;
}

/**
 * `--files a b "text"` attaches a alone. The person meant b too, so nothing is guessed and nothing is sent. With --files
 * the same goes for a folder and for a name that is not there. A summary that is one word, without --files, is only that.
 */
function checkNoFileLeftOut(words: readonly string[], files: readonly string[] | undefined, cwd: string): void {
  if (!files && words.length < 2) return;
  const isA = (kind: "isFile" | "isDirectory") => (word: string): boolean => {
    try { return word.trim() !== "" && fs.statSync(path.resolve(cwd, word))[kind](); } catch { return false; /* nothing there, or too long for a name */ }
  };
  const extra = words.filter(isA("isFile"));
  const folder = files && words.find(isA("isDirectory"));
  const missing = files && words.find(word => !/\s/.test(word) && (word.includes("/") || /\.[a-z][a-z0-9]{0,7}$/i.test(word)) && !isA("isFile")(word) && !isA("isDirectory")(word));
  const what = extra.length > 0 ? `${JSON.stringify(extra[0])} is a file` : folder !== undefined ? `${JSON.stringify(folder)} is a folder`
    : missing !== undefined ? `${JSON.stringify(missing)} looks like a file, but there is none with that name here` : null;
  if (what === null) return;
  const attach = extra.length > 0 ? `To attach it, give each file its own flag: ${[...(files ?? []), ...extra].map(one => `--files ${shellWord(one)}`).join(" ")}.`
    : folder !== undefined ? "A folder cannot be attached. Give each file in it its own --files." : "To attach a file, check its name and give it its own --files.";
  throw new UsageError(`${what}, and it was given without --files, so it would have become part of the summary. ${attach} ` +
    "To only name it in the summary, put the whole summary in quotes and write more than the name.");
}

export function parseAskArgs(argv: string[], defaultCwd = process.cwd()): ParsedAskArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      change: { type: "boolean" },
      message: { type: "boolean" },
      workspace: { type: "string" },
      files: { type: "string", multiple: true },
      hours: { type: "string" },
      cwd: { type: "string" },
      json: { type: "boolean" },
    },
  });

  if (values.change && values.message) {
    throw new UsageError("Choose either --change or --message, not both.");
  }
  const recipientRaw = (positionals[0] ?? "").trim();
  const recipientEmail = recipientRaw.replace(/^@/, "").toLowerCase();
  if (!EMAIL_RE.test(recipientEmail)) {
    throw new UsageError("Usage: align ask <email> [--change | --message] [--workspace <name|id>] [--files <path> --files <path>...] <summary>");
  }

  const cwd = path.resolve(values.cwd ?? defaultCwd);
  checkNoFileLeftOut(positionals.slice(1), values.files, cwd);

  const summaryRaw = positionals.slice(1).join(" ").replace(CONTROL_OR_BIDI, " ").trim();
  if (!summaryRaw) {
    throw new UsageError("Provide a short summary for your teammate (up to 200 characters).");
  }
  if (summaryRaw.length > MAX_SUMMARY_CHARS) {
    throw new UsageError(`Summary must be at most ${MAX_SUMMARY_CHARS} characters.`);
  }

  let hours = MAX_HOURS;
  if (values.hours !== undefined) {
    const parsed = Number(values.hours);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_HOURS) {
      throw new UsageError(`--hours must be a whole number between 1 and ${MAX_HOURS}.`);
    }
    hours = parsed;
  }

  const action: HandoffInviteAction = values.change ? "change" : values.message ? "message" : "review";
  return {
    recipientEmail,
    action,
    summary: summaryRaw,
    workspace: values.workspace,
    files: values.files ?? [],
    hours,
    cwd,
    json: Boolean(values.json),
  };
}

/**
 * Prepare and locally redact the handoff bundle before hashing.
 * Returns the exact UTF-8 bytes, SHA-256 digest, and local secret redaction count.
 */
export function prepareLocalHandoffBundle(parsed: Pick<ParsedAskArgs, "action" | "summary" | "files" | "cwd">): LocalPreparedHandoff {
  const sections: string[] = [];
  let redactions = 0;
  const files: string[] = [];

  const redactedSummary = redactForEgress(parsed.summary);
  redactions += redactedSummary.count;
  sections.push(`# Align Handoff (${parsed.action})\n\n${redactedSummary.text}`);

  const canonicalCwd = fs.realpathSync(parsed.cwd);

  for (const rel of parsed.files) {
    const resolved = path.resolve(parsed.cwd, rel);
    const relative = path.relative(parsed.cwd, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new UsageError(`File must be inside the current folder: ${rel}`);
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      throw new UsageError(`File not found: ${rel}`);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new UsageError(`Only regular files can be attached: ${rel}`);
    }
    let canonicalFile: string;
    try {
      canonicalFile = fs.realpathSync(resolved);
    } catch {
      throw new UsageError(`File not found: ${rel}`);
    }
    const canonicalRelative = path.relative(canonicalCwd, canonicalFile);
    if (!canonicalRelative || canonicalRelative.startsWith("..") || path.isAbsolute(canonicalRelative)) {
      throw new UsageError(`File must be inside the current folder: ${rel}`);
    }
    const relPosix = canonicalRelative.split(path.sep).join("/");
    // The approval window lists the names, so each one must read as plain text on one line.
    if (relPosix.search(CONTROL_OR_BIDI) !== -1) {
      throw new UsageError(`Rename this file to attach it. Its name or folder has a line break or another hidden character: ${JSON.stringify(relPosix.replace(CONTROL_OR_BIDI, " "))}`);
    }
    if (isDenyListed(relPosix)) {
      throw new UsageError(`File cannot be attached because it holds secrets by convention: ${rel}`);
    }
    if (stat.size > MAX_PAYLOAD_BYTES) {
      throw new UsageError(`File exceeds the maximum size for a shared link (${MAX_PAYLOAD_BYTES} bytes): ${rel}`);
    }
    const rawBytes = fs.readFileSync(canonicalFile);
    if (isBinary(rawBytes)) {
      throw new UsageError(`Binary files cannot be attached: ${rel}`);
    }
    const raw = rawBytes.toString("utf8");
    const clean = redactForEgress(raw);
    redactions += clean.count;
    files.push(relPosix);
    sections.push(`\n--- file: ${relPosix} ---\n${clean.text}`);
  }

  const bodyText = sections.join("\n");
  const payloadBytes = Buffer.from(bodyText, "utf8");
  if (payloadBytes.byteLength < 1 || payloadBytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new UsageError(`The redacted files and summary for the link must be between 1 and ${MAX_PAYLOAD_BYTES} bytes (got ${payloadBytes.byteLength}).`);
  }

  const payloadDigest = createHash("sha256").update(payloadBytes).digest("hex");
  return { payloadBytes, payloadDigest, redactedSummary: redactedSummary.text, redactions, fileCount: files.length, files };
}

function resolveTargetWorkspace(ctx: Ctx, ref: string | undefined): { id: string; name: string } {
  const me = loadMe(ctx.home);
  if (!me || !me.workspaces.length) {
    throw new UsageError("No cached workspace found. Run `align login` first.");
  }
  if (!ref) {
    if (me.workspaces.length === 1) return { id: me.workspaces[0]!.id, name: me.workspaces[0]!.name };
    throw new UsageError("Multiple workspaces available. Pass --workspace <name|id>.");
  }
  const found = resolveWorkspace(ctx.home, ref);
  if (!found) throw unknownWorkspace(ctx, ref);
  return { id: found.id, name: found.name };
}

/** The relay of this computer, where the approval window and the record of what was sent are. */
function pairedRelay(): Relay {
  const env = supervisionEnv(process.env);
  const home = v3Home(env);
  const link = fs.existsSync(path.join(home, "state.db")) ? readRelayLink(home) : null;
  const relay = link ? openPairedRelay(createRuntime({ env, notify: () => {} }), link) : null;
  if (!relay) throw new UsageError("Requests between people are not set up on this computer. Run `align on`, then ask again.");
  return relay;
}

/**
 * Make a link for one person (/app/h/<token>).
 * The server gets the summary, the kind, the SHA-256 digest, the byte count and the deadline now, and the files later.
 */
export async function cmdAsk(ctx: Ctx, argv: string[], deps: AskCommandDeps = {}): Promise<HandoffInviteCreated> {
  const parsed = parseAskArgs(argv);
  const now = (deps.now ?? Date.now)();
  const write = deps.writeOut ?? out;

  const ws = resolveTargetWorkspace(ctx, parsed.workspace);
  const bundle = prepareLocalHandoffBundle(parsed);

  const expiresAt = now + parsed.hours * 3_600_000;
  const correlationId = randomBytes(18).toString("base64url");
  if (!deps.postInvite) await needLogin(ctx);

  const relay = deps.relay ?? pairedRelay();
  let approval: Awaited<ReturnType<typeof approveInvite>>;
  try {
    approval = await approveInvite(relay, {
      workspace: ws.id, email: parsed.recipientEmail, id: correlationId, action: parsed.action,
      digest: bundle.payloadDigest, bytes: bundle.payloadBytes.byteLength, summary: bundle.redactedSummary, files: bundle.files,
      text: bundle.payloadBytes.toString("utf8"),
    });
  } catch (error) {
    if (error instanceof V3Refusal) throw new Error(`${error.message} ${error.next}`);
    throw error;
  }

  // Store exact redacted bytes strictly on this machine under supervision v3 home, keyed by SHA-256.
  if (!storeExactBlob(relay.rt.cfg.home, bundle.payloadDigest, bundle.payloadBytes)) {
    throw new Error("Could not store local redacted handoff bundle.");
  }

  const metadataBody = {
    workspace_id: ws.id,
    recipient_email: parsed.recipientEmail,
    action: parsed.action,
    summary: bundle.redactedSummary,
    payload_digest: bundle.payloadDigest,
    payload_bytes: bundle.payloadBytes.byteLength,
    expires_at: expiresAt,
    correlation_id: correlationId,
    signed: approval.signed,
  };

  let status: number;
  let json: unknown;
  let serverOrigin = "";

  if (deps.postInvite) {
    const res = await deps.postInvite(ws.id, metadataBody);
    status = res.status;
    json = res.json;
    serverOrigin = res.serverOrigin ?? "";
  } else {
    const creds = loadCredentials(ctx.home);
    serverOrigin = creds?.server_url?.replace(/\/$/, "") ?? "";
    const res = await api(ctx, "POST", "/api/v2/v3/relay/handoff-invites", { body: metadataBody });
    status = res.status;
    json = res.json;
  }

  if (status !== 201 || typeof json !== "object" || json === null) {
    const errObj = json as { message?: string; error?: string } | null;
    throw new Error(errObj?.message ?? errObj?.error ?? `Could not create the shareable link (${status}).`);
  }

  const created = json as HandoffInviteCreated;
  const shareUrl = serverOrigin ? `${serverOrigin}${created.path}` : created.path;

  // Record the pending handoff in the supervision v3 SQLite store keyed by correlation_id so the
  // daemon poller (`relay/handoffs.ts` noteSent + upload) uploads the verified redacted blob
  // automatically once the recipient accepts /app/h/<token>, and retention sweeps preserve the blob.
  // What is recorded is what was approved here, not what the server answered.
  const db = relay.rt.db;
  ensureRelayTables(db);
  const createdAt = Number.isSafeInteger(created.created_at) ? created.created_at : now;
  const recorded = v3Tx(
    db,
    () => {
      db.prepare(
        `INSERT INTO v3_outbox(id, workspace, recipient, action, summary, sha256, byte_length, reply_to, remote_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending_consent', ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(
        correlationId,
        ws.id,
        `invite:${parsed.recipientEmail}`,
        parsed.action,
        bundle.redactedSummary,
        bundle.payloadDigest,
        bundle.payloadBytes.byteLength,
        createdAt,
        createdAt,
      );
      db.prepare(
        `INSERT INTO v3_relay_out(id, rule_id, harness, session, recipient_label, workspace_label, redactions, expires_at, note)
         VALUES (?, ?, 'cli', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(
        correlationId,
        approval.ruleId,
        created.id,
        parsed.recipientEmail,
        `${ws.name} [${ws.id}]`,
        bundle.redactions,
        expiresAt,
        "Invite link created. Waiting for recipient to accept.",
      );
      return true;
    },
    false,
  );
  if (!recorded) {
    throw new Error("Handoff invite was created on the server, but Align could not record it locally in the supervision store.");
  }

  if (parsed.json) {
    write(
      JSON.stringify(
        {
          ...created,
          request_id: correlationId,
          url: shareUrl,
          redactions: bundle.redactions,
          bytes_uploaded: 0,
        },
        null,
        2,
      ),
    );
  } else {
    write(`Shareable link ready. ${bundle.fileCount
      ? "The Align server has the summary now, and anyone who has the link can read it. The files stay on this computer until the link is accepted."
      : "The Align server has the text now, and anyone who has the link can read it."}`);
    write(`  Workspace: ${ws.name} (${ws.id})`);
    write(`  Recipient: ${parsed.recipientEmail}`);
    write(`  Action:    ${created.action}`);
    write(`  Size:      ${created.payload_bytes} bytes`);
    write(`  Redacted:  ${bundle.redactions} ${bundle.redactions === 1 ? "secret" : "secrets"} removed locally`);
    write(`  SHA-256:   ${created.payload_digest.slice(0, 12)}`);
    write(`  Share:     ${shareUrl}`);
    write(`To take the link back: align withdraw ${correlationId}`);
  }

  return created;
}

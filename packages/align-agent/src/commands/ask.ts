// `align ask`: modular CLI helper for creating zero-bytes-at-rest shareable handoff invites (/app/h/<token>).
//
// Builds a local redacted bundle, hashes it with SHA-256, stores the exact redacted bytes locally under
// <v3Home>/blobs/<sha256> (never uploading code bytes to the server), and posts metadata ONLY to
// POST /api/v2/v3/relay/handoff-invites.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { api, loadCredentials } from "../api.ts";
import type { Ctx } from "../context.ts";
import { loadMe, resolveWorkspace } from "../goals.ts";
import { v3Home } from "../supervision/v3/config.ts";
import { redactForEgress } from "../supervision/v3/redact.ts";
import { storeExactBlob } from "../supervision/v3/receipts.ts";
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
  readonly v3Dir?: string;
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
    },
  ) => Promise<{ status: number; json: unknown; serverOrigin?: string }>;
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
    throw new UsageError("Usage: align ask <email> [--change | --message] [--workspace <name|id>] [--files <path>...] <summary>");
  }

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
    cwd: path.resolve(values.cwd ?? defaultCwd),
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
  let fileCount = 0;

  const redactedSummary = redactForEgress(parsed.summary);
  redactions += redactedSummary.count;
  sections.push(`# Align Handoff (${parsed.action})\n\n${redactedSummary.text}`);

  for (const rel of parsed.files) {
    const resolved = path.resolve(parsed.cwd, rel);
    const relative = path.relative(parsed.cwd, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new UsageError(`File must be inside the current folder: ${rel}`);
    }
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new UsageError(`Only regular files can be attached: ${rel}`);
    }
    const raw = fs.readFileSync(resolved, "utf8");
    const clean = redactForEgress(raw);
    redactions += clean.count;
    fileCount += 1;
    sections.push(`\n--- file: ${relative.split(path.sep).join("/")} ---\n${clean.text}`);
  }

  const bodyText = sections.join("\n");
  const payloadBytes = Buffer.from(bodyText, "utf8");
  if (payloadBytes.byteLength < 1 || payloadBytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new UsageError(`Redacted handoff bundle must be between 1 and ${MAX_PAYLOAD_BYTES} bytes (got ${payloadBytes.byteLength}).`);
  }

  const payloadDigest = createHash("sha256").update(payloadBytes).digest("hex");
  return { payloadBytes, payloadDigest, redactedSummary: redactedSummary.text, redactions, fileCount };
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

/**
 * Create a zero-bytes-at-rest shareable handoff invite (/app/h/<token>).
 * Only metadata (summary, action, SHA-256 digest, byte count, expiry) is transmitted to the server.
 */
export async function cmdAsk(ctx: Ctx, argv: string[], deps: AskCommandDeps = {}): Promise<HandoffInviteCreated> {
  const parsed = parseAskArgs(argv);
  const now = (deps.now ?? Date.now)();
  const write = deps.writeOut ?? out;

  const ws = resolveTargetWorkspace(ctx, parsed.workspace);
  const bundle = prepareLocalHandoffBundle(parsed);

  // Store exact redacted bytes strictly on this machine, keyed by SHA-256.
  const localV3Home = deps.v3Dir ?? v3Home();
  if (!storeExactBlob(localV3Home, bundle.payloadDigest, bundle.payloadBytes)) {
    throw new Error("Could not store local redacted handoff bundle.");
  }

  const expiresAt = now + parsed.hours * 3_600_000;
  const correlationId = randomBytes(18).toString("base64url");
  const metadataBody = {
    workspace_id: ws.id,
    recipient_email: parsed.recipientEmail,
    action: parsed.action,
    summary: bundle.redactedSummary,
    payload_digest: bundle.payloadDigest,
    payload_bytes: bundle.payloadBytes.byteLength,
    expires_at: expiresAt,
    correlation_id: correlationId,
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
    await needLogin(ctx);
    const creds = loadCredentials(ctx.home);
    serverOrigin = creds?.server_url?.replace(/\/$/, "") ?? "";
    const res = await api(ctx, "POST", "/api/v2/v3/relay/handoff-invites", { body: metadataBody });
    status = res.status;
    json = res.json;
  }

  if (status !== 201 || typeof json !== "object" || json === null) {
    const errObj = json as { message?: string; error?: string } | null;
    throw new Error(errObj?.message ?? errObj?.error ?? `Could not create handoff invite (${status}).`);
  }

  const created = json as HandoffInviteCreated;
  const shareUrl = serverOrigin ? `${serverOrigin}${created.path}` : created.path;

  if (parsed.json) {
    write(
      JSON.stringify(
        {
          ...created,
          url: shareUrl,
          redactions: bundle.redactions,
          bytes_uploaded: 0,
        },
        null,
        2,
      ),
    );
  } else {
    write(`Handoff ready (0 bytes uploaded yet).`);
    write(`  Workspace: ${ws.name} (${ws.id})`);
    write(`  Recipient: ${parsed.recipientEmail}`);
    write(`  Action:    ${created.action}`);
    write(`  Size:      ${created.payload_bytes} bytes`);
    write(`  Redacted:  ${bundle.redactions} ${bundle.redactions === 1 ? "secret" : "secrets"} removed locally`);
    write(`  SHA-256:   ${created.payload_digest.slice(0, 12)}`);
    write(`  Share:     ${shareUrl}`);
  }

  return created;
}

// The Slack settings of a supervision home (PLAN PR 5 task 9, B6): `<home>/remote/slack.json`, mode 0600, in a folder
// of mode 0700. The file holds the two Slack tokens of the person's own Slack app, the workspace and channel cards go
// to, and the ids of the people whose button presses count.
//
// Reading is strict: the folder and the file must be private to this user (platform/private-file.ts; on Windows the
// type and size only, privacy comes from the ACL of the Align home), the file at most 64 KB, opened without following
// a link, and checked again on the open descriptor, so a file swapped between the check and the read is not read. A file
// that fails any check, or is not in the expected shape, reads as "bad" and no transport is built from it. Nothing in
// a "bad" answer carries text from the file.
//
// The tokens never leave this module's callers: nothing here logs, and the reasons below are fixed sentences.
//
// The file is not trusted because it is private: any program running as this user can write it. What align-d trusts
// is the person's signed setup confirmation (PLAN B10 rule 5, D34 remote_setup). `align remote slack setup` asks for
// one that covers the workspace, the channel, the approvers and both tokens (slackSetupSha256), and writes its id here
// as `proof_id`. align-d uses the settings only while that confirmation verifies for exactly what the file holds
// (workers/watchdog.ts remoteSetupConfirmed): an edited file, or one with no proof, connects nothing and lets nobody
// decide from Slack.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir, writeJsonAtomic } from "../../shared/fsx.ts";
import type { Db } from "../db/open.ts";
import {
  confirmationCovers,
  newestBoundConfirmationWithPrefix,
  relaxWhat,
  type ProofVerifier,
  type RelaxRequest,
} from "../engine/confirm.ts";
import { layout } from "../paths.ts";
import { isPrivateDirStat, isPrivateFileStat } from "../platform/private-file.ts";

export interface SlackConfig {
  v: 1;
  /** False keeps the settings and turns the transport off (`align remote slack off`). */
  enabled: boolean;
  /** The app-level token (xapp-...) that opens the Socket Mode connection. */
  app_token: string;
  /** The bot token (xoxb-...) that posts and updates messages. */
  bot_token: string;
  team_id: string;
  channel_id: string;
  /** The Slack user ids whose button presses count. Empty: alerts only, nobody can decide from Slack. */
  allowed_user_ids: string[];
  created_at: number;
  /**
   * The id ("hc_" + 16 hex) of the person's setup confirmation for exactly these settings, or null for a file that
   * has none (written by something other than setup, or turned off). Without one that verifies, align-d does not use
   * the settings.
   */
  proof_id: string | null;
  /**
   * Opt-in flag allowing an allowlisted Slack user to escalate a stuck local background worker into Remote Control
   * (OFF by default). Turning it on requires a signed human confirmation (`remote_escalate_proof_id`); outbound
   * sends are still never approved via remote escalation.
   */
  allow_remote_escalate?: boolean;
  /**
   * The id ("hc_" + 16 hex) of the person's signed confirmation enabling `allow_remote_escalate`, verified on read.
   */
  remote_escalate_proof_id?: string | null;
}

export const APP_TOKEN = /^xapp-[A-Za-z0-9-]{10,300}$/;
export const BOT_TOKEN = /^xoxb-[A-Za-z0-9-]{10,300}$/;
export const CHANNEL_ID = /^[CDG][A-Z0-9]{6,20}$/;
export const USER_ID = /^[UW][A-Z0-9]{6,20}$/;
export const TEAM_ID = /^T[A-Z0-9]{6,20}$/;
const PROOF_ID = /^hc_[0-9a-f]{16}$/;
/** The cli_override command name a setup confirmation carries (D34). */
export const SLACK_SETUP_COMMAND = "remote_setup";

/** The largest settings file that is read. */
export const SLACK_CONFIG_MAX_BYTES = 64 * 1024;
/** At most this many approvers. */
export const SLACK_APPROVERS_MAX = 50;

export const SLACK_CONFIG_NOT_PRIVATE_TEXT = "The Slack settings file is not a private file of this user, so Align did not read it. Run `align remote slack setup` again.";
export const SLACK_CONFIG_UNREADABLE_TEXT = "Align could not read the Slack settings file.";
export const SLACK_CONFIG_INVALID_TEXT = "The Slack settings file is not in the expected form. Run `align remote slack setup` again.";
/** The reason align-d gives for settings whose setup confirmation is missing or does not cover what the file holds. */
export const SLACK_SETUP_UNCONFIRMED_TEXT = "The Slack settings on this computer are not the ones you confirmed with your approval key, so Align is not using Slack. Run `align remote slack setup` again.";

/** What a setup confirmation is spent on (human_confirmations.bound_to): the command and the channel. */
export function slackSetupBinding(channel_id: string): string {
  return `${SLACK_SETUP_COMMAND}:${channel_id}`;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * The SHA-256 a setup confirmation signs: the workspace, the channel, the approvers (sorted, each once) and a hash of
 * each token. Everything align-d acts on is in it, so a change to any of them needs a new confirmation; `enabled` and
 * `created_at` are not (turning Slack off needs nobody). The tokens enter only as their own hashes.
 */
export function slackSetupSha256(cfg: Pick<SlackConfig, "team_id" | "channel_id" | "allowed_user_ids" | "app_token" | "bot_token">): string {
  const approvers = [...new Set(cfg.allowed_user_ids)].sort();
  return sha256(["align-slack-setup-v1", cfg.team_id, cfg.channel_id, approvers.join(","), sha256(cfg.app_token), sha256(cfg.bot_token)].join("\n"));
}

/** Prefix for `human_confirmations.bound_to` when confirming opt-in Slack Remote Control escalation. */
export const REMOTE_ESCALATE_BINDING_PREFIX = "remote_escalate:";

/** Binding key for an `allow_remote_escalate` confirmation (distinct from `remote_setup:<channel>`). */
export function remoteEscalateBinding(channel_id: string): string {
  return `${REMOTE_ESCALATE_BINDING_PREFIX}${channel_id}`;
}

/**
 * The SHA-256 signed when a human opts in to `allow_remote_escalate`: covers workspace, channel, sorted allowlisted
 * Slack users, and the active Slack setup `proof_id` so tampering with approvers or running a fresh `slack setup`
 * invalidates any previous escalation authorization.
 */
export function remoteEscalateSha256(cfg: Pick<SlackConfig, "team_id" | "channel_id" | "allowed_user_ids" | "proof_id">): string {
  const approvers = [...new Set(cfg.allowed_user_ids)].sort();
  return sha256([
    "align-remote-escalate-v2",
    cfg.team_id,
    cfg.channel_id,
    approvers.join(","),
    cfg.proof_id ?? "",
    "allow_remote_escalate=true",
  ].join("\n"));
}

/** The confirmation request shown when enabling `allow_remote_escalate` locally via Touch ID or Ed25519 TTY key. */
export function remoteEscalateRequest(cfg: Pick<SlackConfig, "team_id" | "channel_id" | "allowed_user_ids" | "proof_id">): RelaxRequest {
  const who = [...new Set(cfg.allowed_user_ids)].sort();
  return {
    kind: "cli_override",
    what: relaxWhat("cli_override", {
      command: SLACK_SETUP_COMMAND,
      target: remoteEscalateBinding(cfg.channel_id),
      sha256: remoteEscalateSha256(cfg),
    }),
    statement: `Allow Remote Control escalation from Slack workspace ${cfg.team_id} (channel ${cfg.channel_id})? `
      + `${who.length === 1 ? "This Slack user" : "These Slack users"} can then start Remote Control on a stuck mission from Slack: ${who.join(", ")}. `
      + "Mission Control locks stay active and outbound sends still require approval on your computer.",
  };
}

/** True when `allow_remote_escalate` is set on the config object (OFF by default). */
export function isRemoteEscalateEnabled(cfg: Pick<SlackConfig, "allow_remote_escalate"> | null | undefined): boolean {
  return cfg?.allow_remote_escalate === true;
}

/**
 * Verify on read (PLAN B10 rule 5): `allow_remote_escalate` takes effect only when the config is enabled, has an
 * active setup `proof_id`, the flag is true, and `remote_escalate_proof_id` is the newest bound confirmation under
 * `remote_escalate:` whose signature verifies for this workspace, channel, approver list, and setup `proof_id`.
 * Never throws.
 */
export function remoteEscalateConfirmed(
  db: Db,
  verifier: ProofVerifier | null,
  cfg: SlackConfig | null | undefined,
): boolean {
  if (!verifier || !cfg || !cfg.enabled || !cfg.proof_id || cfg.allow_remote_escalate !== true || !cfg.remote_escalate_proof_id) return false;
  try {
    if (!db.isOpen) return false;
    const newest = newestBoundConfirmationWithPrefix(db, "cli_override", REMOTE_ESCALATE_BINDING_PREFIX);
    if (newest !== cfg.remote_escalate_proof_id) return false;
    const expectedTarget = remoteEscalateBinding(cfg.channel_id);
    const expectedSha = remoteEscalateSha256(cfg);
    return confirmationCovers(db, verifier, cfg.remote_escalate_proof_id, "cli_override", (w) => {
      const o = w as { command?: unknown; target?: unknown; sha256?: unknown };
      return o.command === SLACK_SETUP_COMMAND && o.target === expectedTarget && o.sha256 === expectedSha;
    });
  } catch {
    return false;
  }
}

/** `<home>/remote`: created with mode 0700 by writeSlackConfig. The path is paths.ts `layout(home).remote`. */
export function remoteDir(home: string): string {
  return layout(home).remote;
}

/** `<home>/remote/slack.json`: written with mode 0600. */
export function slackConfigFile(home: string): string {
  return path.join(remoteDir(home), "slack.json");
}

const KEYS: ReadonlySet<string> = new Set([
  "v", "enabled", "app_token", "bot_token", "team_id", "channel_id", "allowed_user_ids", "created_at", "proof_id",
  "allow_remote_escalate", "remote_escalate_proof_id",
]);

/**
 * Exactly the SlackConfig shape: every field present and well formed, no other field, no repeated approver. Only
 * `proof_id`, `allow_remote_escalate`, and `remote_escalate_proof_id` may be left out (`proof_id` reads as null;
 * `allow_remote_escalate` defaults to off).
 */
export function validSlackConfig(v: unknown): v is SlackConfig {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const c = v as Record<string, unknown>;
  for (const k of Object.keys(c)) if (!KEYS.has(k)) return false;
  if (c.v !== 1 || typeof c.enabled !== "boolean") return false;
  if (typeof c.app_token !== "string" || !APP_TOKEN.test(c.app_token)) return false;
  if (typeof c.bot_token !== "string" || !BOT_TOKEN.test(c.bot_token)) return false;
  if (typeof c.team_id !== "string" || !TEAM_ID.test(c.team_id)) return false;
  if (typeof c.channel_id !== "string" || !CHANNEL_ID.test(c.channel_id)) return false;
  if (typeof c.created_at !== "number" || !Number.isSafeInteger(c.created_at) || c.created_at < 0) return false;
  if (c.proof_id !== undefined && c.proof_id !== null && !(typeof c.proof_id === "string" && PROOF_ID.test(c.proof_id))) return false;
  if (c.allow_remote_escalate !== undefined && typeof c.allow_remote_escalate !== "boolean") return false;
  if (
    c.remote_escalate_proof_id !== undefined &&
    c.remote_escalate_proof_id !== null &&
    !(typeof c.remote_escalate_proof_id === "string" && PROOF_ID.test(c.remote_escalate_proof_id))
  ) {
    return false;
  }
  const users = c.allowed_user_ids;
  if (!Array.isArray(users) || users.length > SLACK_APPROVERS_MAX) return false;
  if (!users.every((u) => typeof u === "string" && USER_ID.test(u))) return false;
  return new Set(users).size === users.length;
}

export type SlackConfigRead =
  | { state: "absent"; key: string }
  | { state: "ok"; cfg: SlackConfig; mtimeMs: number; key: string }
  | { state: "bad"; why: string; key: string };

/** What identifies one version of the file: a rewrite changes the inode, an edit in place the times or the size. */
function statKey(st: fs.Stats): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

/**
 * Read `<home>/remote/slack.json`. "absent" when there is no file; "bad" with a fixed sentence when the folder or the
 * file is not private to this user, is a link, is larger than 64 KB, cannot be read, or is not a SlackConfig; else "ok"
 * with the settings and the file's modification time. `key` changes whenever the file does (it holds no file text).
 */
export function readSlackConfig(home: string, platform: NodeJS.Platform = process.platform): SlackConfigRead {
  const file = slackConfigFile(home);
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    return { state: "bad", why: SLACK_CONFIG_UNREADABLE_TEXT, key: "unreadable" };
  }
  if (!st) return { state: "absent", key: "absent" };
  const key = statKey(st);
  let dir: fs.Stats | undefined;
  try {
    dir = fs.lstatSync(remoteDir(home), { throwIfNoEntry: false });
  } catch {
    dir = undefined;
  }
  if (!isPrivateDirStat(dir, platform) || !isPrivateFileStat(st, platform, SLACK_CONFIG_MAX_BYTES)) return { state: "bad", why: SLACK_CONFIG_NOT_PRIVATE_TEXT, key };
  let text: string;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    // The file that was checked is the file that is read.
    if (!isPrivateFileStat(opened, platform, SLACK_CONFIG_MAX_BYTES) || opened.ino !== st.ino || opened.dev !== st.dev) return { state: "bad", why: SLACK_CONFIG_NOT_PRIVATE_TEXT, key };
    const buf = Buffer.alloc(SLACK_CONFIG_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const got = fs.readSync(fd, buf, n, buf.length - n, n);
      if (got <= 0) break;
      n += got;
      if (n >= buf.length) break;
    }
    if (n > SLACK_CONFIG_MAX_BYTES) return { state: "bad", why: SLACK_CONFIG_NOT_PRIVATE_TEXT, key };
    text = buf.subarray(0, n).toString("utf8");
  } catch {
    return { state: "bad", why: SLACK_CONFIG_UNREADABLE_TEXT, key };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* nothing more to do with a descriptor that will not close */
      }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "bad", why: SLACK_CONFIG_INVALID_TEXT, key };
  }
  if (!validSlackConfig(parsed)) return { state: "bad", why: SLACK_CONFIG_INVALID_TEXT, key };
  return { state: "ok", cfg: { ...parsed, proof_id: parsed.proof_id ?? null }, mtimeMs: st.mtimeMs, key };
}

/**
 * Write the settings: the folder is made (or tightened to) 0700 and the file is replaced atomically with mode 0600.
 * Throws a TypeError for settings that are not a SlackConfig, and an Error when `<home>/remote` exists and is not a
 * folder (a link is not followed). Nothing is written then.
 */
export function writeSlackConfig(home: string, cfg: SlackConfig): void {
  if (!validSlackConfig(cfg)) throw new TypeError("The Slack settings are not valid.");
  const dir = remoteDir(home);
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error("Align will not write the Slack settings: the remote folder of its home is not a folder.");
  ensurePrivateDir(dir);
  const { v, enabled, app_token, bot_token, team_id, channel_id, allowed_user_ids, created_at } = cfg;
  const payload: SlackConfig = {
    v,
    enabled,
    app_token,
    bot_token,
    team_id,
    channel_id,
    allowed_user_ids: [...allowed_user_ids],
    created_at,
    proof_id: cfg.proof_id ?? null,
    ...(cfg.allow_remote_escalate !== undefined ? { allow_remote_escalate: cfg.allow_remote_escalate } : {}),
    ...(cfg.remote_escalate_proof_id !== undefined ? { remote_escalate_proof_id: cfg.remote_escalate_proof_id } : {}),
  };
  writeJsonAtomic(slackConfigFile(home), payload, 0o600);
}

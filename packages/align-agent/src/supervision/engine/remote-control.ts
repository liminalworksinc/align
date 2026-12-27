// Remote Control URL/QR Bridge (Governed Launch PR 3, Spec Section 3 Pillar 2).
//
// Parses and strictly validates Remote Control URLs emitted by `claude --remote-control` and `codex remote-control`,
// keeps active URLs strictly in process memory (`RemoteUrlRegistry`, never persisted to SQLite, server sync, or
// shared logs; `launches.remote_url_expires_at` holds only the expiry timestamp), and provides local preflight checks
// (`preflightRemoteControl`) that warn when `ANTHROPIC_API_KEY` or `ANTHROPIC_BASE_URL` blocks `claude.ai` Remote
// Control.
//
// Security invariants:
//   - Strict origin validation: only `https://claude.ai/...`, `https://chatgpt.com/...`, or an explicitly configured
//     HTTPS/WSS Codex remote endpoint. Rejects `javascript:`, `file:`, `data:`, `http:`, `ws:`, credentials in URL,
//     non-default ports (unless explicitly configured), control characters, and arbitrary hosts.
//   - Never writes any Remote Control URL into SQLite, lock mirrors, or shared logs.
//   - Agents (`agent_cli`, `agent_mcp`, `auto_policy`) can never self-arm or launch Remote Control.
import type { Db } from "../db/open.ts";
import { updateLaunch } from "./launch.ts";
import { normalizeHarness } from "./missions.ts";

export type RemoteControlHarness = "claude-code" | "codex";
export type RemoteControlErrorCode = "untrusted_url" | "unsupported_harness" | "human_only" | "invalid_ttl";

export class RemoteControlError extends Error {
  readonly code: RemoteControlErrorCode;
  constructor(code: RemoteControlErrorCode, message: string) {
    super(message);
    this.name = "RemoteControlError";
    this.code = code;
  }
}

/** Default TTL for an in-memory Remote Control URL entry (4 hours). */
export const DEFAULT_REMOTE_URL_TTL_MS = 4 * 60 * 60_000;
/** Maximum TTL allowed for an in-memory Remote Control URL entry (24 hours). */
export const MAX_REMOTE_URL_TTL_MS = 24 * 60 * 60_000;
/** Maximum accepted URL length. */
export const REMOTE_URL_MAX_CHARS = 2048;
/** Maximum number of entries kept in one RemoteUrlRegistry instance. */
const REGISTRY_MAX_ENTRIES = 500;

/** Environment variable naming optional comma-separated trusted Codex HTTPS/WSS remote endpoints. */
export const CODEX_REMOTE_ENDPOINTS_ENV = "ALIGN_CODEX_REMOTE_ENDPOINTS";

const CLAUDE_HOST = "claude.ai";
const CHATGPT_HOST = "chatgpt.com";
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const ANSI_CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_LINK = /\u001b\]8;;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_OSC_ANY = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

const HUMAN_REMOTE_ACTORS: ReadonlySet<string> = new Set(["human_cli", "human_ui"]);

export interface ValidateRemoteUrlOptions {
  /** Restrict validation to a single harness (`claude-code` or `codex`), or allow either when omitted. */
  readonly harness?: string | null;
  /** Explicitly configured trusted HTTPS/WSS Codex remote endpoint URLs or origins. */
  readonly allowedEndpoints?: readonly string[];
  /** Optional env to read ALIGN_CODEX_REMOTE_ENDPOINTS from when allowedEndpoints is omitted. */
  readonly env?: NodeJS.ProcessEnv;
}

export interface ValidatedRemoteUrl {
  readonly ok: true;
  readonly url: string;
  readonly origin: string;
  readonly protocol: "https:" | "wss:";
  readonly host: string;
  readonly harness: RemoteControlHarness;
}

export interface RejectedRemoteUrl {
  readonly ok: false;
  readonly reason: string;
}

export type RemoteUrlValidation = ValidatedRemoteUrl | RejectedRemoteUrl;

interface ParsedEndpoint {
  readonly protocol: "https:" | "wss:";
  readonly hostname: string;
  readonly port: string;
  readonly basePath: string;
}

function effectivePort(u: URL): string {
  if (u.port) return u.port;
  return u.protocol === "https:" || u.protocol === "wss:" ? "443" : "";
}

/** Parse one explicitly configured Codex HTTPS/WSS remote endpoint. Returns null if unsafe or malformed. */
export function parseConfiguredEndpoint(raw: unknown): ParsedEndpoint | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > REMOTE_URL_MAX_CHARS || CONTROL_CHARS.test(s) || /\s/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "wss:") return null;
  if (u.username || u.password) return null;
  const hostname = u.hostname.toLowerCase();
  if (!hostname || hostname.includes("..")) return null;
  const basePath = u.pathname === "/" ? "/" : u.pathname.replace(/\/+$/, "");
  return { protocol: u.protocol, hostname, port: effectivePort(u), basePath };
}

/** Read configured Codex remote endpoints from explicit options or env. */
export function configuredCodexEndpoints(opts?: ValidateRemoteUrlOptions): ParsedEndpoint[] {
  const rawList: string[] = [];
  if (opts?.allowedEndpoints) {
    for (const item of opts.allowedEndpoints) rawList.push(item);
  } else if (opts?.env?.[CODEX_REMOTE_ENDPOINTS_ENV]) {
    for (const item of String(opts.env[CODEX_REMOTE_ENDPOINTS_ENV]).split(",")) {
      if (item.trim()) rawList.push(item.trim());
    }
  }
  const out: ParsedEndpoint[] = [];
  for (const item of rawList) {
    const parsed = parseConfiguredEndpoint(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function pathWithinBase(pathname: string, basePath: string): boolean {
  if (basePath === "/") return true;
  return pathname === basePath || pathname.startsWith(`${basePath}/`);
}

/**
 * Strictly validate a Remote Control URL against trusted vendor origins (`https://claude.ai/...`,
 * `https://chatgpt.com/...`, or an explicitly configured HTTPS/WSS Codex remote endpoint).
 * Rejects `javascript:`, `file:`, `data:`, `http:`, `ws:`, userinfo credentials, control characters, and
 * arbitrary or lookalike hosts.
 */
export function validateRemoteControlUrl(raw: unknown, opts: ValidateRemoteUrlOptions = {}): RemoteUrlValidation {
  if (typeof raw !== "string") return { ok: false, reason: "Remote Control URL must be a string." };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > REMOTE_URL_MAX_CHARS) {
    return { ok: false, reason: "Remote Control URL is empty or exceeds the maximum length." };
  }
  if (CONTROL_CHARS.test(trimmed) || /\s/.test(trimmed)) {
    return { ok: false, reason: "Remote Control URL contains control characters or whitespace." };
  }
  // Reject schemes like javascript:, file:, data:, http:, ws: immediately before URL parsing.
  if (!/^(?:https|wss):\/\//i.test(trimmed)) {
    return { ok: false, reason: "Remote Control URL must use https:// (or wss:// for a configured Codex endpoint)." };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Remote Control URL could not be parsed." };
  }
  if (u.protocol !== "https:" && u.protocol !== "wss:") {
    return { ok: false, reason: `Remote Control URL scheme "${u.protocol}" is not allowed.` };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "Remote Control URL must not embed username or password credentials." };
  }

  let wantedHarness: RemoteControlHarness | null = null;
  if (opts.harness) {
    const norm = normalizeHarness(opts.harness);
    if (norm !== "claude-code" && norm !== "codex") {
      return { ok: false, reason: `Unsupported harness "${String(opts.harness).slice(0, 40)}" for Remote Control.` };
    }
    wantedHarness = norm;
  }

  const host = u.hostname.toLowerCase();
  const port = effectivePort(u);

  // 1. Built-in Claude Code Remote Control origin: https://claude.ai/<path>
  if (u.protocol === "https:" && host === CLAUDE_HOST && port === "443") {
    if (wantedHarness && wantedHarness !== "claude-code") {
      return { ok: false, reason: "claude.ai Remote Control URL does not match requested harness codex." };
    }
    if (u.pathname.length <= 1) {
      return { ok: false, reason: "claude.ai Remote Control URL must include a session path." };
    }
    return { ok: true, url: u.href, origin: u.origin, protocol: "https:", host, harness: "claude-code" };
  }

  // 2. Built-in Codex Remote Control origin: https://chatgpt.com/<path>
  if (u.protocol === "https:" && host === CHATGPT_HOST && port === "443") {
    if (wantedHarness && wantedHarness !== "codex") {
      return { ok: false, reason: "chatgpt.com Remote Control URL does not match requested harness claude-code." };
    }
    if (u.pathname.length <= 1) {
      return { ok: false, reason: "chatgpt.com Remote Control URL must include a session path." };
    }
    return { ok: true, url: u.href, origin: u.origin, protocol: "https:", host, harness: "codex" };
  }

  // 3. Explicitly configured HTTPS or WSS Codex remote endpoint
  if (wantedHarness === null || wantedHarness === "codex") {
    const endpoints = configuredCodexEndpoints(opts);
    for (const ep of endpoints) {
      if (u.protocol === ep.protocol && host === ep.hostname && port === ep.port && pathWithinBase(u.pathname, ep.basePath)) {
        return { ok: true, url: u.href, origin: `${u.protocol}//${u.host}`, protocol: u.protocol, host, harness: "codex" };
      }
    }
  }

  return { ok: false, reason: `Remote Control URL host "${host}" is not a trusted vendor or configured endpoint.` };
}

/**
 * Strip terminal ANSI escapes from stdout/stderr text while preserving URLs inside OSC 8 hyperlinks as standalone
 * tokens so a nested untrusted URL can never smuggle a trusted substring.
 */
function stripAnsiForUrlScan(text: string): string {
  // Replace OSC 8 link openers with their URI separated by spaces so standalone validation sees the full token.
  const osc8Expanded = text.replace(ANSI_OSC_LINK, (seq) => {
    const inner = seq.replace(/^\u001b\]8;;/, "").replace(/(?:\u0007|\u001b\\)$/, "");
    return inner ? ` ${inner} ` : " ";
  });
  return osc8Expanded.replace(ANSI_OSC_ANY, " ").replace(ANSI_CSI, "");
}

/**
 * Extract the first strictly validated Remote Control URL from `claude --remote-control` or `codex remote-control`
 * output text. Splits on whitespace and quoting delimiters so an untrusted URL like
 * `https://evil.test/?next=https://claude.ai/code/1` is evaluated as one token and rejected.
 */
export function extractRemoteControlUrl(output: string, opts: ValidateRemoteUrlOptions = {}): ValidatedRemoteUrl | null {
  if (typeof output !== "string" || !output) return null;
  const cleaned = stripAnsiForUrlScan(output);
  // Split on whitespace, quotes, angle brackets, and ASCII control chars so each URL token stays whole.
  const tokens = cleaned.split(/[\s"'<>`\u0000-\u001f\u007f]+/);
  for (const rawTok of tokens) {
    if (!rawTok) continue;
    // Strip harmless surrounding punctuation like `(https://claude.ai/code/123).` or `[https://claude.ai/code/123]`.
    const candidate = rawTok.replace(/^[([{"']+/, "").replace(/[.,;:!?)\]}"']+$/, "");
    if (!candidate) continue;
    // Only inspect tokens that start with a scheme; never extract a substring embedded inside another URL.
    if (!/^(?:https|wss):\/\//i.test(candidate)) continue;
    const res = validateRemoteControlUrl(candidate, opts);
    if (res.ok) return res;
  }
  return null;
}

// ---- Preflight check -----------------------------------------------------------------------------------------------

export interface RemoteControlPreflight {
  readonly ok: boolean;
  readonly harness: RemoteControlHarness | null;
  readonly warnings: readonly string[];
  readonly blockers: readonly string[];
  readonly eligibility_hint: string;
}

export interface PreflightOptions {
  readonly platform?: NodeJS.Platform;
  readonly allowedEndpoints?: readonly string[];
}

/**
 * Fast local preflight before launching Remote Control.
 * - For Claude Code: warns when `ANTHROPIC_API_KEY` or `ANTHROPIC_BASE_URL` is set in `env` (which blocks
 *   `claude.ai` Remote Control subscription routing) and notes `claude doctor` eligibility verification.
 * - For Codex: validates optional `ALIGN_CODEX_REMOTE_ENDPOINTS` entries and notes `codex remote-control` eligibility.
 * - Rejects unsupported harnesses honestly rather than silently dropping Remote Control.
 */
export function preflightRemoteControl(
  harness: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: PreflightOptions = {},
): RemoteControlPreflight {
  const norm = normalizeHarness(harness);
  if (norm !== "claude-code" && norm !== "codex") {
    return {
      ok: false,
      harness: null,
      warnings: [],
      blockers: [
        `Harness "${String(harness ?? "").slice(0, 40)}" does not support Remote Control. Use claude (claude-code) or codex.`,
      ],
      eligibility_hint: "Remote Control is available for Claude Code (`claude --remote-control`) and Codex (`codex remote-control`).",
    };
  }

  const warnings: string[] = [];
  const blockers: string[] = [];
  const platform = opts.platform ?? process.platform;

  if (norm === "claude-code") {
    const hasApiKey = typeof env?.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim().length > 0;
    const hasBaseUrl = typeof env?.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim().length > 0;
    if (hasApiKey && hasBaseUrl) {
      warnings.push(
        "ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL are set in this environment, which blocks claude.ai Remote Control. Unset both for the Remote Control launch and run `claude doctor` to check eligibility.",
      );
    } else if (hasApiKey) {
      warnings.push(
        "ANTHROPIC_API_KEY is set in this environment, which blocks claude.ai Remote Control. Unset ANTHROPIC_API_KEY for the Remote Control launch and run `claude doctor` to check eligibility.",
      );
    } else if (hasBaseUrl) {
      warnings.push(
        "ANTHROPIC_BASE_URL is set in this environment, which blocks claude.ai Remote Control. Unset ANTHROPIC_BASE_URL for the Remote Control launch and run `claude doctor` to check eligibility.",
      );
    }
    if (platform === "win32") {
      warnings.push(
        "On Windows, Align does not have a local approval key yet; actions requiring signed human confirmation are blocked until Windows approval key support ships.",
      );
    }
    return {
      ok: true,
      harness: "claude-code",
      warnings,
      blockers,
      eligibility_hint: "If Remote Control fails to connect, run `claude doctor` to verify your claude.ai login and Remote Control eligibility.",
    };
  }

  // Codex preflight
  const rawEndpoints = opts.allowedEndpoints ?? (env?.[CODEX_REMOTE_ENDPOINTS_ENV] ? String(env[CODEX_REMOTE_ENDPOINTS_ENV]).split(",").map((s) => s.trim()).filter(Boolean) : []);
  for (const raw of rawEndpoints) {
    if (!parseConfiguredEndpoint(raw)) {
      warnings.push(`Ignoring invalid configured Codex remote endpoint "${raw.slice(0, 60)}" (must be https:// or wss:// without credentials).`);
    }
  }
  if (platform === "win32") {
    warnings.push(
      "On Windows, Align does not have a local approval key yet; actions requiring signed human confirmation are blocked until Windows approval key support ships.",
    );
  }
  return {
    ok: true,
    harness: "codex",
    warnings,
    blockers,
    eligibility_hint: "Run `codex remote-control --help` or check Codex login status if Remote Control fails to connect.",
  };
}

/** Guard ensuring only a human (human_cli or human_ui) can locally launch or arm Remote Control. */
export function assertHumanRemoteControl(actor: string | null | undefined, action = "Remote Control"): void {
  if (typeof actor !== "string" || !HUMAN_REMOTE_ACTORS.has(actor)) {
    throw new RemoteControlError(
      "human_only",
      `${action} can only be started by a human (human_cli or human_ui), never by an agent.`,
    );
  }
}

// ---- In-memory-only Remote Control URL Registry --------------------------------------------------------------------

export interface RemoteControlEntry {
  readonly launch_id: string;
  readonly mission_id: string | null;
  readonly session_id: string | null;
  readonly harness: RemoteControlHarness;
  readonly url: string;
  readonly origin: string;
  readonly created_at: number;
  readonly expires_at: number;
}

export interface RegisterRemoteUrlInput {
  readonly launch_id: string;
  readonly mission_id?: string | null;
  readonly session_id?: string | null;
  readonly harness?: string | null;
  readonly url: string;
  readonly ttl_ms?: number;
  readonly allowedEndpoints?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /** Optional DB to record ONLY `launches.remote_url_expires_at` (never the URL itself). */
  readonly db?: Db | null;
}

/**
 * In-memory registry of active Remote Control URLs, keyed by `launch_id` and indexed by `mission_id` with TTL.
 * Active URLs live strictly in process RAM and are NEVER written to SQLite, server sync payloads, or shared logs.
 * When `db` is supplied on `register`, only the numeric expiry timestamp (`launches.remote_url_expires_at`) is stored.
 */
export class RemoteUrlRegistry {
  private readonly byLaunch = new Map<string, RemoteControlEntry>();

  register(input: RegisterRemoteUrlInput, now = Date.now()): RemoteControlEntry {
    if (typeof input.launch_id !== "string" || !input.launch_id.trim()) {
      throw new RemoteControlError("untrusted_url", "A launch_id is required to register a Remote Control URL.");
    }
    const validated = validateRemoteControlUrl(input.url, {
      harness: input.harness,
      allowedEndpoints: input.allowedEndpoints,
      env: input.env,
    });
    if (!validated.ok) {
      throw new RemoteControlError("untrusted_url", validated.reason);
    }
    const ttl = input.ttl_ms ?? DEFAULT_REMOTE_URL_TTL_MS;
    if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_REMOTE_URL_TTL_MS) {
      throw new RemoteControlError("invalid_ttl", `Remote Control URL TTL must be between 1 ms and ${MAX_REMOTE_URL_TTL_MS} ms.`);
    }
    this.prune(now);
    const created_at = Math.floor(now);
    const expires_at = Math.floor(now + ttl);
    const entry: RemoteControlEntry = Object.freeze({
      launch_id: input.launch_id,
      mission_id: input.mission_id ?? null,
      session_id: input.session_id ?? null,
      harness: validated.harness,
      url: validated.url,
      origin: validated.origin,
      created_at,
      expires_at,
    });
    if (this.byLaunch.size >= REGISTRY_MAX_ENTRIES && !this.byLaunch.has(entry.launch_id)) {
      const oldestKey = this.byLaunch.keys().next().value;
      if (oldestKey !== undefined) this.byLaunch.delete(oldestKey);
    }
    this.byLaunch.set(entry.launch_id, entry);
    // Persist ONLY the expiry timestamp in SQLite `launches.remote_url_expires_at`; never the URL itself.
    if (input.db) {
      updateLaunch(input.db, entry.launch_id, { remote_url_expires_at: entry.expires_at });
    }
    return entry;
  }

  getByLaunch(launch_id: string, now = Date.now()): RemoteControlEntry | null {
    const entry = this.byLaunch.get(launch_id);
    if (!entry) return null;
    if (entry.expires_at <= now) {
      this.byLaunch.delete(launch_id);
      return null;
    }
    return entry;
  }

  getByMission(mission_id: string, now = Date.now()): RemoteControlEntry | null {
    if (!mission_id) return null;
    let best: RemoteControlEntry | null = null;
    for (const [id, entry] of this.byLaunch.entries()) {
      if (entry.expires_at <= now) {
        this.byLaunch.delete(id);
        continue;
      }
      if (entry.mission_id !== mission_id) continue;
      if (!best || entry.created_at > best.created_at) best = entry;
    }
    return best;
  }

  listActive(now = Date.now()): RemoteControlEntry[] {
    this.prune(now);
    return [...this.byLaunch.values()].sort((a, b) => b.created_at - a.created_at);
  }

  revoke(launch_id: string): boolean {
    return this.byLaunch.delete(launch_id);
  }

  revokeMission(mission_id: string): number {
    let removed = 0;
    for (const [id, entry] of this.byLaunch.entries()) {
      if (entry.mission_id === mission_id) {
        this.byLaunch.delete(id);
        removed++;
      }
    }
    return removed;
  }

  prune(now = Date.now()): number {
    let removed = 0;
    for (const [id, entry] of this.byLaunch.entries()) {
      if (entry.expires_at <= now) {
        this.byLaunch.delete(id);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.byLaunch.clear();
  }

  get size(): number {
    return this.byLaunch.size;
  }
}

/** Process-local in-memory registry shared by daemon/UI/Slack helpers within the same process. */
export const remoteUrlRegistry = new RemoteUrlRegistry();

/** Format a human-readable terminal snippet for a live Remote Control URL (zero em dashes). */
export function formatRemoteControlSummary(entry: Pick<RemoteControlEntry, "harness" | "url" | "expires_at" | "mission_id">): string {
  const label = entry.harness === "claude-code" ? "Claude Code" : "Codex";
  const expIso = new Date(entry.expires_at).toISOString().slice(0, 16).replace("T", " ");
  const lines = [
    `${label} Remote Control ready${entry.mission_id ? ` for mission ${entry.mission_id}` : ""}`,
    `  URL: ${entry.url}`,
    `  Expires: ${expIso} UTC (stored in memory only; outbound send approvals stay local)`,
  ];
  return lines.join("\n");
}
